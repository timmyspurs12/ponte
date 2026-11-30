/**
 * Phase 2D.2.5B (follow-up): safe single-shot rewrap worker lifecycle tests.
 *
 * These tests exercise the pure control-flow orchestration in
 * `src/server/rewrap/lifecycle.ts` — shutdown gating, bounded drain, drain
 * timer storage/cleanup, per-record failure isolation, final-record
 * shutdown/status correctness, and exit-code semantics — WITHOUT a database
 * or KMS. The per-record work is injected via `processRecord`, and the clock
 * is a deterministic `FakeTimer`, so the bounded-drain race and its cleanup
 * are fully controllable.
 *
 * Covered:
 * - shutdown before the first record (no record starts); timer cleaned up.
 * - shutdown while a record is executing; the record drains and settles.
 * - single-record batch: shutdown while the record is running.
 * - the record settling before the drain deadline (final-record correctness).
 * - no subsequent record starts after shutdown.
 * - timer cleanup after early completion (drain timer cleared, not pending).
 * - drain expiry → timeout, never a false "cancelled" claim; timer cleared.
 * - record failure → batch continues; exit code reflects partial failure.
 * - safe re-invocation semantics: `already_applied` is a terminal success.
 * - structured summary output (JSON, no key material).
 *
 * Note on the CLI/pool cleanup: the CLI (`scripts/rewrap-worker.ts`) runs
 * `pool.end()` in its `finally` block after `runRewrapBatch` resolves. The
 * worker is dormant without an approved KMS configuration (which is never
 * configured in tests or this repo), so the CLI cannot be driven through the
 * batch as a subprocess without production KMS. These tests therefore verify
 * the lifecycle boundary the CLI relies on: the batch clears the drain timer
 * on every exit path, so a pending deadline cannot keep the process alive and
 * block the `pool.end()` cleanup / process exit.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  RewrapShutdownController,
  errorMessage,
  formatRewrapBatchSummary,
  rewrapBatchExitCode,
  runRewrapBatch,
  type RewrapProcessRecord,
  type RewrapRecordOutcome,
  type RewrapTimer,
} from "../src/server/rewrap/lifecycle";

/** A controllable, deterministic timer for the bounded-drain race. */
class FakeTimer implements RewrapTimer {
  private current = 1_000_000;
  private timers: { at: number; handler: () => void; id: number }[] = [];
  private nextId = 1;

  now(): number {
    return this.current;
  }

  setTimeout(handler: () => void, timeoutMs: number): NodeJS.Timeout {
    const id = this.nextId++;
    this.timers.push({ at: this.current + timeoutMs, handler, id });
    return { _id: id } as unknown as NodeJS.Timeout;
  }

  clearTimeout(handle: NodeJS.Timeout): void {
    const id = (handle as unknown as { _id: number })._id;
    this.timers = this.timers.filter((t) => t.id !== id);
  }

  /** Advance the clock by `ms`, firing timers whose deadline is reached. */
  advance(ms: number): void {
    const target = this.current + ms;
    while (true) {
      const due = this.timers
        .filter((t) => t.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) {
        break;
      }
      this.timers = this.timers.filter((t) => t.id !== due.id);
      this.current = due.at;
      due.handler();
    }
    this.current = target;
  }

  pending(): number {
    return this.timers.length;
  }
}

/** Flush pending microtasks so an async batch can progress. */
const flush = (): Promise<void> =>
  new Promise<void>((resolve) => setImmediate(resolve));

function deferredOutcome(): {
  promise: Promise<RewrapRecordOutcome>;
  resolve: (outcome: RewrapRecordOutcome) => void;
} {
  let resolve!: (outcome: RewrapRecordOutcome) => void;
  const promise = new Promise<RewrapRecordOutcome>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("rewrap worker lifecycle", () => {
  test("shutdown before the first record skips every record and clears the timer", async () => {
    const timer = new FakeTimer();
    const shutdown = new RewrapShutdownController(timer, 1_000);
    shutdown.request();

    const calls: string[] = [];
    const processRecord: RewrapProcessRecord = async (id) => {
      calls.push(id);
      return { evidenceRecordId: id, status: "succeeded" };
    };

    const batch = await runRewrapBatch({
      evidenceRecordIds: ["rec-1", "rec-2", "rec-3"],
      shutdown,
      processRecord,
    });

    assert.equal(calls.length, 0, "no record should start after shutdown");
    assert.equal(batch.status, "interrupted");
    assert.equal(batch.skipped, 3);
    assert.equal(batch.succeeded, 0);
    assert.equal(batch.failed, 0);
    assert.equal(batch.timedOut, 0);
    assert.equal(batch.shutdownRequested, true);
    for (const outcome of batch.outcomes) {
      assert.equal(outcome.status, "skipped");
      assert.equal(outcome.reason, "SHUTDOWN_REQUESTED");
    }
    assert.equal(rewrapBatchExitCode(batch), 1);
    // Timer cleanup: the deadline is no longer needed once the batch is done.
    assert.equal(shutdown.drainPending, false);
    assert.equal(timer.pending(), 0);
  });

  test("all records succeed → completed, exit code 0", async () => {
    const timer = new FakeTimer();
    const shutdown = new RewrapShutdownController(timer, 1_000);
    const processRecord: RewrapProcessRecord = async (id) => ({
      evidenceRecordId: id,
      status: "succeeded",
    });

    const batch = await runRewrapBatch({
      evidenceRecordIds: ["rec-1", "rec-2"],
      shutdown,
      processRecord,
    });

    assert.equal(batch.status, "completed");
    assert.equal(batch.succeeded, 2);
    assert.equal(batch.failed, 0);
    assert.equal(batch.skipped, 0);
    assert.equal(batch.shutdownRequested, false);
    assert.equal(rewrapBatchExitCode(batch), 0);
    assert.equal(shutdown.drainPending, false);
  });

  test("already_applied is a terminal success and does not fail the batch", async () => {
    const timer = new FakeTimer();
    const shutdown = new RewrapShutdownController(timer, 1_000);
    const processRecord: RewrapProcessRecord = async (id) => ({
      evidenceRecordId: id,
      status: "already_applied",
    });

    const batch = await runRewrapBatch({
      evidenceRecordIds: ["rec-1"],
      shutdown,
      processRecord,
    });

    assert.equal(batch.status, "completed");
    assert.equal(batch.alreadyApplied, 1);
    assert.equal(batch.failed, 0);
    assert.equal(rewrapBatchExitCode(batch), 0);
  });

  test("a record failure is isolated and the batch continues", async () => {
    const timer = new FakeTimer();
    const shutdown = new RewrapShutdownController(timer, 1_000);
    const calls: string[] = [];
    const processRecord: RewrapProcessRecord = async (id) => {
      calls.push(id);
      if (id === "rec-1") {
        throw new Error("provider rejected the rewrap");
      }
      return { evidenceRecordId: id, status: "succeeded" };
    };

    const batch = await runRewrapBatch({
      evidenceRecordIds: ["rec-1", "rec-2", "rec-3"],
      shutdown,
      processRecord,
    });

    // The failure did not stop the batch: rec-2 and rec-3 still ran.
    assert.deepEqual(calls, ["rec-1", "rec-2", "rec-3"]);
    assert.equal(batch.status, "failed");
    assert.equal(batch.failed, 1);
    assert.equal(batch.succeeded, 2);
    assert.equal(batch.outcomes[0].status, "failed");
    assert.equal(batch.outcomes[0].reason, "ERROR");
    assert.equal(batch.outcomes[1].status, "succeeded");
    assert.equal(batch.outcomes[2].status, "succeeded");
    assert.equal(rewrapBatchExitCode(batch), 1);
  });

  test("shutdown during a record drains and settles before the deadline", async () => {
    const timer = new FakeTimer();
    const shutdown = new RewrapShutdownController(timer, 1_000);
    const calls: string[] = [];
    const first = deferredOutcome();
    const processRecord: RewrapProcessRecord = async (id) => {
      calls.push(id);
      if (id === "rec-1") {
        return first.promise;
      }
      return { evidenceRecordId: id, status: "succeeded" };
    };

    const batchPromise = runRewrapBatch({
      evidenceRecordIds: ["rec-1", "rec-2"],
      shutdown,
      processRecord,
    });

    // The batch has started rec-1 and is awaiting it.
    await flush();
    assert.deepEqual(calls, ["rec-1"]);

    // Shutdown arrives while rec-1 is in flight; the drain timer is scheduled.
    shutdown.request();
    assert.equal(shutdown.drainPending, true, "drain timer should be scheduled");
    assert.equal(timer.pending(), 1);

    // The record settles before the drain deadline elapses.
    first.resolve({ evidenceRecordId: "rec-1", status: "succeeded" });

    const batch = await batchPromise;
    assert.equal(batch.outcomes[0].status, "succeeded");
    assert.equal(batch.outcomes[1].status, "skipped", "no record after shutdown");
    assert.equal(calls.length, 1, "rec-2 must not start after shutdown");
    assert.equal(batch.status, "interrupted");
    assert.equal(batch.shutdownRequested, true);
    assert.equal(batch.succeeded, 1);
    assert.equal(batch.skipped, 1);
    assert.equal(rewrapBatchExitCode(batch), 1);
    // Timer cleanup after early completion.
    assert.equal(shutdown.drainPending, false);
    assert.equal(timer.pending(), 0);
  });

  test("drain deadline expires → timeout, never a false cancelled claim, timer cleared", async () => {
    const timer = new FakeTimer();
    const shutdown = new RewrapShutdownController(timer, 1_000);
    const calls: string[] = [];
    const first = deferredOutcome();
    const processRecord: RewrapProcessRecord = async (id) => {
      calls.push(id);
      if (id === "rec-1") {
        return first.promise;
      }
      return { evidenceRecordId: id, status: "succeeded" };
    };

    const batchPromise = runRewrapBatch({
      evidenceRecordIds: ["rec-1", "rec-2"],
      shutdown,
      processRecord,
    });

    await flush();
    assert.deepEqual(calls, ["rec-1"]);

    shutdown.request();
    // Let the drain deadline elapse: the in-flight record has not settled.
    timer.advance(1_000);

    // The record settles only AFTER the drain fired — its outcome must be
    // reported as unknown (timeout), not as a false success/cancel.
    first.resolve({ evidenceRecordId: "rec-1", status: "succeeded" });

    const batch = await batchPromise;
    assert.equal(batch.outcomes[0].status, "timeout");
    assert.equal(batch.outcomes[0].reason, "DRAIN_DEADLINE_EXPIRED");
    assert.equal(
      batch.outcomes[0].status,
      "timeout",
      "must not claim the in-flight operation was cancelled",
    );
    assert.notEqual(batch.outcomes[0].status, "succeeded");
    assert.notEqual(batch.outcomes[0].status, "failed");
    assert.equal(batch.timedOut, 1);
    assert.equal(batch.outcomes[1].status, "skipped");
    assert.equal(calls.length, 1, "rec-2 must not start after a drain timeout");
    assert.equal(batch.status, "interrupted");
    assert.equal(rewrapBatchExitCode(batch), 1);
    // The fired drain timer is cleared so it cannot keep the process alive.
    assert.equal(shutdown.drainPending, false);
    assert.equal(timer.pending(), 0);
  });

  test("a record that rejects during the drain is reported as failed, not timeout", async () => {
    const timer = new FakeTimer();
    const shutdown = new RewrapShutdownController(timer, 1_000);
    let rejectFirst!: (error: unknown) => void;
    const first = new Promise<RewrapRecordOutcome>((_res, rej) => {
      rejectFirst = rej;
    });
    const processRecord: RewrapProcessRecord = async (id) => {
      if (id === "rec-1") {
        return first;
      }
      return { evidenceRecordId: id, status: "succeeded" };
    };

    const batchPromise = runRewrapBatch({
      evidenceRecordIds: ["rec-1"],
      shutdown,
      processRecord,
    });

    await flush();
    shutdown.request();
    // Reject before the drain elapses: the record settled (as a failure).
    rejectFirst(new Error("kms call failed"));

    const batch = await batchPromise;
    // The record itself settled as a failure (not a timeout) — that is the
    // point of this test. The batch status is `interrupted` because a
    // shutdown was received during the run (finding 3: shutdown received →
    // interrupted, even when a record also failed).
    assert.equal(batch.outcomes[0].status, "failed");
    assert.equal(batch.outcomes[0].reason, "ERROR");
    assert.equal(batch.timedOut, 0);
    assert.equal(batch.failed, 1);
    assert.equal(batch.shutdownRequested, true);
    assert.equal(batch.status, "interrupted");
    assert.equal(rewrapBatchExitCode(batch), 1);
    assert.equal(shutdown.drainPending, false);
  });

  test("single-record batch: shutdown while the record is running sets up the drain", async () => {
    const timer = new FakeTimer();
    const shutdown = new RewrapShutdownController(timer, 1_000);
    const calls: string[] = [];
    const first = deferredOutcome();
    const processRecord: RewrapProcessRecord = async (id) => {
      calls.push(id);
      return first.promise;
    };

    const batchPromise = runRewrapBatch({
      evidenceRecordIds: ["rec-1"],
      shutdown,
      processRecord,
    });

    // The batch has started the single record and is awaiting it.
    await flush();
    assert.deepEqual(calls, ["rec-1"]);

    // Shutdown arrives while the record is in flight.
    shutdown.request();
    assert.equal(shutdown.drainPending, true, "drain scheduled for the in-flight record");
    assert.equal(timer.pending(), 1);

    // The record settles before the deadline.
    first.resolve({ evidenceRecordId: "rec-1", status: "succeeded" });

    const batch = await batchPromise;
    assert.equal(batch.outcomes[0].status, "succeeded");
    assert.equal(batch.shutdownRequested, true);
    assert.equal(timer.pending(), 0);
  });

  test("single-record: record settles before the deadline → succeeded, interrupted, exit 1", async () => {
    // Final-record correctness: a shutdown received during the final (only)
    // record, which then settles successfully before the deadline, must still
    // report shutdownRequested=true and status=interrupted (exit 1) — the run
    // was interrupted by operator action, not completed cleanly.
    const timer = new FakeTimer();
    const shutdown = new RewrapShutdownController(timer, 1_000);
    const first = deferredOutcome();
    const processRecord: RewrapProcessRecord = async (id) =>
      id === "rec-1" ? first.promise : Promise.reject(new Error("unreachable"));

    const batchPromise = runRewrapBatch({
      evidenceRecordIds: ["rec-1"],
      shutdown,
      processRecord,
    });

    await flush();
    shutdown.request();
    first.resolve({ evidenceRecordId: "rec-1", status: "succeeded" });

    const batch = await batchPromise;
    assert.equal(batch.outcomes[0].status, "succeeded");
    assert.equal(batch.succeeded, 1);
    assert.equal(batch.failed, 0);
    assert.equal(batch.skipped, 0);
    assert.equal(batch.timedOut, 0);
    // The signal was received even though the record succeeded.
    assert.equal(batch.shutdownRequested, true);
    // ...so the status is interrupted, not completed, and the exit code is 1.
    assert.equal(batch.status, "interrupted");
    assert.equal(rewrapBatchExitCode(batch), 1);
  });

  test("timer cleanup after early completion: no pending drain timer remains", async () => {
    // The batch completes before the drain deadline; the drain timer must be
    // cleared (not left pending) so it cannot keep the process alive and block
    // the CLI's pool.end() cleanup / process exit.
    const timer = new FakeTimer();
    const shutdown = new RewrapShutdownController(timer, 10_000);
    const first = deferredOutcome();
    const processRecord: RewrapProcessRecord = async (id) =>
      id === "rec-1" ? first.promise : Promise.reject(new Error("unreachable"));

    const batchPromise = runRewrapBatch({
      evidenceRecordIds: ["rec-1"],
      shutdown,
      processRecord,
    });

    await flush();
    shutdown.request();
    assert.equal(shutdown.drainPending, true);
    // Settle well before the 10s deadline (early completion).
    first.resolve({ evidenceRecordId: "rec-1", status: "succeeded" });

    const batch = await batchPromise;
    assert.equal(batch.status, "interrupted");
    // Prompt cleanup: the deadline is released as soon as the batch resolves.
    assert.equal(shutdown.drainPending, false);
    assert.equal(timer.pending(), 0);
  });

  test("request() is idempotent and schedules the drain only once", () => {
    const timer = new FakeTimer();
    const shutdown = new RewrapShutdownController(timer, 1_000);
    shutdown.request();
    shutdown.request();
    shutdown.request();
    assert.equal(timer.pending(), 1, "drain timer scheduled exactly once");
    assert.equal(shutdown.drainPending, true);
    assert.equal(shutdown.requested, true);
  });

  test("clearDrain() is idempotent and releases the pending timer", () => {
    const timer = new FakeTimer();
    const shutdown = new RewrapShutdownController(timer, 1_000);
    shutdown.request();
    assert.equal(shutdown.drainPending, true);
    shutdown.clearDrain();
    assert.equal(shutdown.drainPending, false);
    assert.equal(timer.pending(), 0);
    // Clearing again is a safe no-op.
    shutdown.clearDrain();
    assert.equal(shutdown.drainPending, false);
    assert.equal(timer.pending(), 0);
  });

  test("formatRewrapBatchSummary is structured JSON with no key material", () => {
    const timer = new FakeTimer();
    const shutdown = new RewrapShutdownController(timer, 1_000);
    const batch = {
      status: "interrupted" as const,
      requested: 2,
      succeeded: 1,
      alreadyApplied: 0,
      failed: 0,
      skipped: 1,
      timedOut: 0,
      shutdownRequested: true,
      outcomes: [],
    };
    const summary = formatRewrapBatchSummary(batch);
    const parsed = JSON.parse(summary) as Record<string, unknown>;
    assert.equal(parsed.event, "rewrap-batch");
    assert.equal(parsed.status, "interrupted");
    assert.equal(parsed.requested, 2);
    assert.equal(parsed.succeeded, 1);
    assert.equal(parsed.skipped, 1);
    assert.equal(parsed.shutdown_requested, true);
    // The summary carries only counts and a status — no per-record detail,
    // no credentials, no key material.
    assert.equal(parsed.outcomes, undefined);
  });

  test("errorMessage is bounded and key-material-free", () => {
    const long = "x".repeat(500);
    const bounded = errorMessage(new Error(long));
    assert.ok(bounded.length <= 240);
    assert.ok(bounded.endsWith("..."));
    assert.equal(errorMessage(new Error("short error")), "short error");
    assert.equal(errorMessage("a string"), "a string");
    assert.equal(errorMessage(42), "42");
  });
});
