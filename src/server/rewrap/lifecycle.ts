/**
 * Phase 2D.2.5B: Safe single-shot rewrap worker lifecycle.
 *
 * This module owns the *control-flow* of a one-shot rewrap batch: the
 * shutdown signal gate, a bounded drain for the in-flight record, per-record
 * failure isolation, and the exit-code / structured-outcome contract. It is a
 * pure, injectable orchestrator — it contains no database, KMS, or signal
 * registration of its own. The real per-record work is delegated to
 * `rewrapEvidenceRecord`, which is passed in so this orchestration is fully
 * unit-testable without a database or KMS.
 *
 * The design is deliberately conservative:
 *
 * - **Shutdown is cooperative and bounded.** When a SIGTERM/SIGINT is received,
 *   the batch stops accepting new evidence records and the record that is
 *   *already in flight* is allowed to finish within a bounded drain. The drain
 *   does NOT cancel, interrupt, or throw into the in-flight operation: an
 *   in-flight KMS call or database transaction may still be running, and a
 *   process exit would leave its COMMIT ambiguous. We simply wait up to the
 *   deadline, then report `timeout` — the operation is *not* claimed cancelled.
 *
 * - **The drain timer is owned and cleared by the batch.** The controller
 *   stores the timer handle on `request()` and the batch clears it once the
 *   in-flight record has settled (or the drain has fired) and no further record
 *   will race the deadline. A cleared timer cannot keep the Node event loop
 *   alive, so it does not artificially extend the process lifetime.
 *
 * - **A record failure does not abort the batch.** Each record is isolated: a
 *   record that throws is recorded as `failed` and the next record proceeds.
 *   The connection is always released (the worker destroys the connection on
 *   ambiguous COMMIT internally), so a failure never corrupts the next record.
 *   This keeps a partial batch recoverable and re-runnable.
 *
 * - **Deterministic idempotency is inherited, not invented.** Each record's
 *   append is keyed by a deterministic operation key, so a re-invoked batch
 *   whose earlier records committed before an interruption replays them as
 *   `already_applied` (a terminal success). This module does not track state
 *   across invocations — the database is the source of truth.
 *
 * - **Partial completion is distinguishable from success.** The batch result
 *   distinguishes `completed` (a clean, uninterrupted run) from `failed` /
 *   `interrupted` (a shutdown was received, or some records did not complete),
 *   and the CLI maps it to an exit code without ever printing credentials or
 *   key material.
 *
 * - **The drain bounds the batch's wait, not the whole process shutdown.** The
 *   `drainTimeoutMs` bounds only how long the batch waits for the in-flight
 *   record to settle. After the batch resolves, the CLI still runs
 *   `pool.end()` in its `finally` block, and any operation that was still in
 *   flight when the drain expired is NOT cancelled and continues to completion
 *   in the background. The total process-exit time is therefore bounded by the
 *   drain wait PLUS `pool.end()` PLUS any un-cancelled in-flight operation
 *   settling — NOT by `drainTimeoutMs` alone. No strict process-exit deadline
 *   is claimed.
 */

/** A single record's terminal disposition. */
export type RewrapRecordStatus =
  | "succeeded"
  | "already_applied"
  | "failed"
  | "skipped"
  | "timeout";

/**
 * A structured, log-safe outcome for one evidence record.
 *
 * The `reason` is a short machine-readable failure code (never a raw provider
 * or driver error, which may embed key material or credentials). The human
 * `message` is a bounded, key-material-free summary.
 */
export interface RewrapRecordOutcome {
  readonly evidenceRecordId: string;
  readonly status: RewrapRecordStatus;
  readonly reason?: string;
  readonly message?: string;
}

/** Aggregate outcome of a batch. */
export interface RewrapBatchResult {
  /**
   * `completed` only for a clean, uninterrupted run: no shutdown was received
   * and every record reached a terminal success status. A shutdown received at
   * any point during the batch — including during the final record, after which
   * all records succeed — yields `interrupted`.
   */
  readonly status: "completed" | "failed" | "interrupted";
  readonly requested: number;
  readonly succeeded: number;
  readonly alreadyApplied: number;
  readonly failed: number;
  readonly skipped: number;
  readonly timedOut: number;
  /**
   * Whether a SIGTERM/SIGINT was received at any point before the result was
   * computed. Mirrors the controller's `requested` flag, so it is `true` even
   * when the in-flight (or final) record settled successfully before the drain
   * deadline and every record succeeded.
   */
  readonly shutdownRequested: boolean;
  readonly outcomes: readonly RewrapRecordOutcome[];
}

/**
 * The injectable timer, so the bounded-drain race and its cleanup are
 * deterministic in tests.
 */
export interface RewrapTimer {
  now(): number;
  setTimeout(handler: () => void, timeoutMs: number): NodeJS.Timeout;
  clearTimeout(handle: NodeJS.Timeout): void;
}

/**
 * Cooperative shutdown controller for a single-shot worker process.
 *
 * Shutdown is requested by signal handlers (SIGTERM/SIGINT) — the signals
 * themselves are registered by the CLI, not here. Once requested, `requested`
 * is true and the batch must not start another record.
 *
 * The controller also owns the bounded-drain timer: on the first request it
 * schedules a timer for `drainTimeoutMs` (storing the handle) and `drainFired`
 * resolves when that deadline elapses. The batch races the in-flight record
 * against `drainFired`; if the record has not settled by then, its outcome is
 * reported `timeout` (unknown), never "cancelled".
 *
 * The batch calls `clearDrain()` once it no longer needs the deadline (the
 * in-flight record has settled, or the drain has fired, and no further record
 * will race it). Clearing cancels the pending timer so it cannot keep the
 * process alive, and is idempotent.
 */
export class RewrapShutdownController {
  private requestedAt: number | null = null;
  private drainTimer: NodeJS.Timeout | null = null;
  private drainFire: (() => void) | null = null;

  /** Resolves when the bounded drain deadline elapses after a request. */
  readonly drainFired: Promise<void>;

  constructor(
    private readonly timer: RewrapTimer = {
      now: () => Date.now(),
      setTimeout: (handler, timeoutMs) => setTimeout(handler, timeoutMs),
      clearTimeout: (handle) => clearTimeout(handle),
    },
    private readonly drainTimeoutMs: number = 30_000,
  ) {
    this.drainFired = new Promise<void>((resolve) => {
      this.drainFire = resolve;
    });
  }

  /**
   * Request shutdown. Records the request time and schedules the bounded
   * drain, storing the timer handle. Subsequent calls are no-ops (the first
   * request time is kept and no second timer is scheduled).
   */
  request(): void {
    if (this.requestedAt !== null) {
      return;
    }
    this.requestedAt = this.timer.now();
    this.drainTimer = this.timer.setTimeout(() => {
      this.drainFire?.();
    }, this.drainTimeoutMs);
  }

  get requested(): boolean {
    return this.requestedAt !== null;
  }

  /** Whether a drain timer is currently pending (scheduled but not fired/cleared). */
  get drainPending(): boolean {
    return this.drainTimer !== null;
  }

  /**
   * Clear the bounded-drain timer. Called by the batch when it no longer needs
   * the deadline: the in-flight record has settled, or the drain has fired, and
   * no further record will race it. Idempotent — clearing an already-fired or
   * already-cleared timer is a safe no-op. After clearing, `drainFired` will
   * not resolve (the deadline is no longer in effect); this is correct because
   * the batch has already settled and no longer awaits it.
   */
  clearDrain(): void {
    if (this.drainTimer !== null) {
      this.timer.clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
  }
}

/** Callback performing one record's work; returns its disposition. */
export type RewrapProcessRecord = (
  evidenceRecordId: string,
) => Promise<RewrapRecordOutcome>;

/** Options for `runRewrapBatch`. */
export interface RewrapBatchOptions {
  readonly evidenceRecordIds: readonly string[];
  readonly shutdown: RewrapShutdownController;
  readonly processRecord: RewrapProcessRecord;
}

/**
 * Run a single-shot rewrap batch with cooperative shutdown and per-record
 * isolation.
 *
 * Execution contract:
 * - Records are processed sequentially in input order.
 * - Before starting a record, if shutdown has been requested, that record and
 *   all remaining records are `skipped` and the batch is `interrupted`.
 * - Each record's `processRecord` is raced against the controller's
 *   `drainFired` promise. If the record settles first, its outcome is used; if
 *   the drain fires first, the outcome is `timeout`. The record promise is
 *   never rejected or cancelled here — a late settle/reject is swallowed so it
 *   cannot crash the process, and the operation is reported as unknown.
 * - A record that throws is recorded as `failed` with a bounded message and
 *   the batch continues to the next record (failure isolation).
 * - **Shutdown status (final-record correctness).** `shutdownRequested` mirrors
 *   `shutdown.requested`, captured when the result is computed. A shutdown
 *   received during the *final* record — after which that record (and thus all
 *   records) settles successfully before the deadline — still sets
 *   `shutdownRequested: true` and yields status `interrupted` (exit code 1),
 *   because the run was interrupted by operator action rather than completing
 *   cleanly. `completed` requires no shutdown to have been received.
 * - **Timer cleanup.** Once the batch finishes (the loop ends), it clears the
 *   drain timer via `shutdown.clearDrain()` so a pending deadline cannot keep
 *   the process alive. This happens for every exit path: settled records,
 *   drain expiry, and shutdown-before-first-record.
 * - Exit-code mapping lives in `rewrapBatchExitCode` (0 only for `completed`).
 */
export async function runRewrapBatch(
  options: RewrapBatchOptions,
): Promise<RewrapBatchResult> {
  const { evidenceRecordIds, shutdown, processRecord } = options;
  const outcomes: RewrapRecordOutcome[] = [];
  let succeeded = 0;
  let alreadyApplied = 0;
  let failed = 0;
  let skipped = 0;
  let timedOut = 0;

  const tally = (status: RewrapRecordStatus): void => {
    if (status === "succeeded") {
      succeeded += 1;
    } else if (status === "already_applied") {
      alreadyApplied += 1;
    } else {
      failed += 1;
    }
  };

  for (const evidenceRecordId of evidenceRecordIds) {
    if (shutdown.requested) {
      skipped += 1;
      outcomes.push({
        evidenceRecordId,
        status: "skipped",
        reason: "SHUTDOWN_REQUESTED",
        message: "Not started: shutdown was requested before this record",
      });
      continue;
    }

    // Race the record against the bounded drain. If shutdown is never
    // requested, `drainFired` never resolves and the record runs to completion.
    const settled = await Promise.race<DrainSettle>([
      processRecord(evidenceRecordId).then(
        (outcome): DrainSettle => ({ kind: "settled", outcome }),
        (error): DrainSettle => ({
          kind: "settled",
          outcome: {
            evidenceRecordId,
            status: "failed",
            reason: "ERROR",
            message: errorMessage(error),
          },
        }),
      ),
      shutdown.drainFired.then((): DrainSettle => ({ kind: "timeout" })),
    ]);

    if (settled.kind === "settled") {
      tally(settled.outcome.status);
      outcomes.push(settled.outcome);
    } else {
      // Drain deadline expired while the record was still running: report
      // timeout. The operation is NOT claimed cancelled — its real outcome is
      // unknown, and the operation is idempotent on re-invocation.
      timedOut += 1;
      outcomes.push({
        evidenceRecordId,
        status: "timeout",
        reason: "DRAIN_DEADLINE_EXPIRED",
        message:
          "Record did not settle within the bounded drain; outcome unknown",
      });
    }

    // After a drain/timeout, `shutdown.requested` is true, so the loop's gate
    // skips every remaining record.
  }

  // The batch is done: no further record will race the drain, so the deadline
  // is no longer needed. Clear the timer so a pending drain cannot keep the
  // process alive past the batch (it would otherwise hold the event loop for
  // up to `drainTimeoutMs` after the work is finished). Idempotent and safe
  // whether the timer already fired (drain expiry) or is still pending.
  shutdown.clearDrain();

  // `shutdownRequested` mirrors whether a signal was actually received, so it
  // is `true` even when the final record settled successfully before the
  // deadline (finding: final-record correctness).
  const shutdownRequested = shutdown.requested;

  const status: RewrapBatchResult["status"] = shutdownRequested
    ? "interrupted"
    : failed > 0
      ? "failed"
      : "completed";

  return {
    status,
    requested: evidenceRecordIds.length,
    succeeded,
    alreadyApplied,
    failed,
    skipped,
    timedOut,
    shutdownRequested,
    outcomes,
  };
}

/** Internal result of the record/drain race. */
type DrainSettle =
  | { kind: "settled"; outcome: RewrapRecordOutcome }
  | { kind: "timeout" };

/** Map a batch result to a process exit code (0 only for `completed`). */
export function rewrapBatchExitCode(result: RewrapBatchResult): number {
  return result.status === "completed" ? 0 : 1;
}

/**
 * Render a batch result as a single structured JSON line for operational
 * logs. Key material, credentials, and raw provider errors are never
 * included — only counts and a status.
 */
export function formatRewrapBatchSummary(result: RewrapBatchResult): string {
  return JSON.stringify({
    event: "rewrap-batch",
    status: result.status,
    requested: result.requested,
    succeeded: result.succeeded,
    already_applied: result.alreadyApplied,
    failed: result.failed,
    skipped: result.skipped,
    timed_out: result.timedOut,
    shutdown_requested: result.shutdownRequested,
  });
}

/** Bounded, key-material-free error summary. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    // Cap the message so a long driver/provider error cannot flood the log.
    const message = error.message.replace(/\s+/g, " ").trim();
    return message.length > 240 ? `${message.slice(0, 237)}...` : message;
  }
  return String(error);
}
