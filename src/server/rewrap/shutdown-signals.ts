/**
 * Phase 2D.2.5B (final closure): cooperative shutdown signal registration.
 *
 * This module owns the small, process-facing piece of the rewrap worker's
 * shutdown machinery that deliberately lives outside the pure lifecycle
 * orchestrator (`lifecycle.ts`): registering SIGTERM/SIGINT handlers and,
 * crucially, returning a cleanup function that removes them.
 *
 * Why the cleanup matters: the CLI registers these handlers around the batch
 * and must remove them once batch processing finishes. Otherwise a signal
 * arriving while the CLI awaits `pool.end()` in its `finally` block would
 * invoke `shutdown.request()` AFTER `runRewrapBatch` had already cleared its
 * original drain timer — scheduling a brand-new drain timer that nothing
 * would ever clear, holding the process (and its `pool.end()`) alive for up
 * to the drain deadline for no reason.
 *
 * The registration helper is generic: it invokes the supplied callback with
 * the signal name on receipt and returns an idempotent cleanup function that
 * removes every registered listener. The cleanup is safe to call on every
 * path (normal completion, error, startup failure) and multiple times.
 */

/** The signals that request a cooperative shutdown, in registration order. */
export const REWRAP_SHUTDOWN_SIGNALS = ["SIGTERM", "SIGINT"] as const;

/**
 * Register cooperative SIGTERM/SIGINT handlers and return an idempotent
 * cleanup function.
 *
 * `process.once()` is used so each signal fires its handler exactly once.
 * The returned cleanup removes both listeners (whether or not they already
 * fired) and is a safe no-op when called more than once, so the CLI can call
 * it on every exit path — after the batch completes, on error, and in the
 * `finally` block before `pool.end()`. After cleanup, a signal arriving is
 * no longer observed by this helper, so it cannot schedule a new drain
 * timer through the supplied callback.
 */
export function registerShutdownSignals(
  onSignal: (signal: NodeJS.Signals) => void,
  signals: readonly NodeJS.Signals[] = REWRAP_SHUTDOWN_SIGNALS,
): () => void {
  let disposed = false;
  const listeners = new Map<NodeJS.Signals, () => void>();

  for (const signal of signals) {
    const listener = (): void => {
      onSignal(signal);
    };
    listeners.set(signal, listener);
    process.once(signal, listener);
  }

  return () => {
    if (disposed) {
      return;
    }
    disposed = true;
    for (const [signal, listener] of listeners) {
      process.removeListener(signal, listener);
    }
    listeners.clear();
  };
}
