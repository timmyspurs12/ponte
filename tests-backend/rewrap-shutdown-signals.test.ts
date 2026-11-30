/**
 * Phase 2D.2.5B (final closure): shutdown signal-handler cleanup tests.
 *
 * These tests cover the process-facing signal registration in
 * `src/server/rewrap/shutdown-signals.ts` as used by the rewrap worker CLI:
 *
 * - SIGTERM during an active batch still requests shutdown.
 * - SIGINT during an active batch still requests shutdown.
 * - Both handlers are removed after batch completion.
 * - A signal during pool cleanup (after cleanup) cannot schedule a new drain
 *   timer (the exact defect this closure fixes).
 * - The cleanup function is idempotent.
 *
 * The signal surface is exercised against a deterministic fake signal bus
 * (`process.once` / `process.removeListener` are temporarily patched and
 * restored), so no real SIGTERM/SIGINT is delivered and the test runner's own
 * signal handling is untouched. The shutdown controller is the real
 * `RewrapShutdownController` driven by a `FakeTimer`, so "a drain timer was
 * scheduled / was not scheduled" is asserted directly.
 */

import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  RewrapShutdownController,
  type RewrapTimer,
} from "../src/server/rewrap/lifecycle";
import {
  registerShutdownSignals,
  REWRAP_SHUTDOWN_SIGNALS,
} from "../src/server/rewrap/shutdown-signals";

/** A controllable, deterministic timer mirroring the lifecycle test harness. */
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

  pending(): number {
    return this.timers.length;
  }
}

/** The fake signal bus installed over `process` for the duration of a test. */
interface SignalBus {
  handlers: Map<string, Set<() => void>>;
  emit: (signal: NodeJS.Signals) => void;
}

const originalOnce = process.once.bind(process);
const originalRemoveListener = process.removeListener.bind(process);

function installFakeSignalBus(): SignalBus {
  const handlers = new Map<string, Set<() => void>>();
  const bus: SignalBus = {
    handlers,
    emit: (signal) => {
      // Mirror process.once semantics: a fired listener is removed.
      const set = handlers.get(signal);
      if (!set) {
        return;
      }
      for (const handler of [...set]) {
        set.delete(handler);
        handler();
      }
    },
  };
  process.once = ((signal: NodeJS.Signals, handler: () => void): void => {
    const set = handlers.get(signal) ?? new Set();
    set.add(handler);
    handlers.set(signal, set);
  }) as unknown as typeof process.once;
  process.removeListener = ((
    signal: NodeJS.Signals,
    handler: () => void,
  ): void => {
    handlers.get(signal)?.delete(handler);
  }) as unknown as typeof process.removeListener;
  return bus;
}

function restoreSignalBus(): void {
  process.once = originalOnce;
  process.removeListener = originalRemoveListener;
}

describe("rewrap worker shutdown signal registration", () => {
  let bus: SignalBus;

  beforeEach(() => {
    bus = installFakeSignalBus();
  });

  afterEach(() => {
    restoreSignalBus();
  });

  test("SIGTERM during an active batch still requests shutdown", () => {
    const timer = new FakeTimer();
    const shutdown = new RewrapShutdownController(timer, 1_000);
    const received: NodeJS.Signals[] = [];

    const removeShutdownSignals = registerShutdownSignals((signal) => {
      received.push(signal);
      shutdown.request();
    });

    // The batch is still running: handlers are registered and cooperative.
    bus.emit("SIGTERM");

    assert.deepEqual(received, ["SIGTERM"]);
    assert.equal(shutdown.requested, true);
    assert.equal(shutdown.drainPending, true);
    assert.equal(timer.pending(), 1, "the bounded drain timer is scheduled");

    removeShutdownSignals();
  });

  test("SIGINT during an active batch still requests shutdown", () => {
    const timer = new FakeTimer();
    const shutdown = new RewrapShutdownController(timer, 1_000);
    const received: NodeJS.Signals[] = [];

    const removeShutdownSignals = registerShutdownSignals((signal) => {
      received.push(signal);
      shutdown.request();
    });

    bus.emit("SIGINT");

    assert.deepEqual(received, ["SIGINT"]);
    assert.equal(shutdown.requested, true);
    assert.equal(shutdown.drainPending, true);
    assert.equal(timer.pending(), 1, "the bounded drain timer is scheduled");

    removeShutdownSignals();
  });

  test("both handlers are removed after batch completion", () => {
    const removeShutdownSignals = registerShutdownSignals(() => {});

    assert.equal(bus.handlers.get("SIGTERM")?.size, 1);
    assert.equal(bus.handlers.get("SIGINT")?.size, 1);

    // The batch finished: the CLI removes the handlers immediately.
    removeShutdownSignals();

    assert.equal(bus.handlers.get("SIGTERM")?.size ?? 0, 0);
    assert.equal(bus.handlers.get("SIGINT")?.size ?? 0, 0);
  });

  test("a signal during pool cleanup cannot schedule a new drain timer", () => {
    const timer = new FakeTimer();
    const shutdown = new RewrapShutdownController(timer, 1_000);
    const received: NodeJS.Signals[] = [];

    const removeShutdownSignals = registerShutdownSignals((signal) => {
      received.push(signal);
      shutdown.request();
    });

    // The batch completed without any signal: no drain timer was ever
    // scheduled and none is pending.
    assert.equal(shutdown.requested, false);
    assert.equal(timer.pending(), 0);

    // Batch processing is done and the CLI removed the handlers before its
    // pool.end() cleanup. A signal arriving now (during pool cleanup) must
    // not be observed and must NOT schedule a new drain timer.
    removeShutdownSignals();
    bus.emit("SIGTERM");
    bus.emit("SIGINT");

    assert.deepEqual(received, [], "no signal is observed after cleanup");
    assert.equal(shutdown.requested, false);
    assert.equal(shutdown.drainPending, false);
    assert.equal(timer.pending(), 0, "no new drain timer is scheduled");
  });

  test("cleanup is idempotent and safe after a fired signal", () => {
    const timer = new FakeTimer();
    const shutdown = new RewrapShutdownController(timer, 1_000);
    const received: NodeJS.Signals[] = [];

    const removeShutdownSignals = registerShutdownSignals((signal) => {
      received.push(signal);
      shutdown.request();
    });

    // SIGTERM fires (its once-listener is removed by the bus); SIGINT is
    // still registered.
    bus.emit("SIGTERM");
    assert.deepEqual(received, ["SIGTERM"]);

    // Calling cleanup multiple times — including after a signal already
    // fired — must not throw and must leave no handlers behind.
    assert.doesNotThrow(() => removeShutdownSignals());
    assert.doesNotThrow(() => removeShutdownSignals());

    assert.equal(bus.handlers.get("SIGTERM")?.size ?? 0, 0);
    assert.equal(bus.handlers.get("SIGINT")?.size ?? 0, 0);

    // Nothing further can be observed or scheduled. (The original drain
    // timer from the SIGTERM request is still pending — in the real CLI the
    // batch clears it via `clearDrain()` when the batch ends; what matters
    // here is that the post-cleanup SIGINT adds nothing.)
    bus.emit("SIGINT");
    assert.deepEqual(received, ["SIGTERM"]);
    assert.equal(
      timer.pending(),
      1,
      "the post-cleanup signal scheduled no new drain timer",
    );
  });

  test("the default signal set is exactly SIGTERM and SIGINT", () => {
    assert.deepEqual(
      [...REWRAP_SHUTDOWN_SIGNALS],
      ["SIGTERM", "SIGINT"],
    );
  });
});
