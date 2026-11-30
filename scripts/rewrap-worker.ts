/**
 * Phase 2D.2.3 / 2D.2.5B: the separate DEK-rewrap worker entrypoint.
 *
 * Runs as a dedicated process with its OWN database connection
 * (`PONTE_REWRAP_DATABASE_URL`). The web application's `DATABASE_URL` is
 * never read or consulted by this process. The connected principal must be
 * `ponte_rewrap_operator`; startup verifies the identity and fails closed on
 * any mismatch.
 *
 * Usage:
 *
 *   npm run db:rewrap-worker -- <evidence-record-id> [<evidence-record-id>...]
 *
 * Each evidence record id is an explicitly authorized work item: the worker
 * does NOT decide business eligibility. The database's `business_id` binding
 * is enforced separately by the append function.
 *
 * The worker stays DORMANT when the approved KMS configuration is absent:
 * startup reports `CONFIG_MISSING` and performs no operation, and missing
 * configuration continues to fail closed.
 *
 * Phase 2D.2.5B lifecycle (this file is a SINGLE-SHOT, CLI-ONLY worker — no
 * HTTP server, queue, scheduler, or polling):
 * - SIGTERM/SIGINT request a cooperative shutdown: the batch stops starting new
 *   records and the in-flight record is bounded by a drain deadline. The
 *   in-flight operation is never cancelled — its outcome is reported honestly
 *   (`succeeded` / `failed` / `timeout` with an unknown outcome), never a false
 *   "cancelled" claim.
 * - The signal handlers are removed as soon as batch processing finishes (and
 *   on every startup/error cleanup path), so a signal arriving while the CLI
 *   awaits `pool.end()` cannot schedule a new drain timer after the batch has
 *   already cleared its own.
 * - A record failure is isolated: the batch records `failed` and continues to
 *   the next record.
 * - The process exit code reflects the real batch outcome (0 only when every
 *   record reached a terminal success status). Output is structured and never
 *   logs credentials, plaintext DEKs, wrapped DEKs, or raw provider responses.
 */

import { Pool } from "pg";
import {
  assertRewrapWorkerIdentity,
  createRewrapWorkerDekRewrapper,
  rewrapEvidenceRecord,
  resolveRewrapWorkerConnectionConfig,
  resolveRewrapWorkerDatabaseUrl,
  RewrapWorkerError,
  isRewrapWorkerEnabled,
} from "../src/server/rewrap/worker";
import {
  RewrapShutdownController,
  formatRewrapBatchSummary,
  rewrapBatchExitCode,
  runRewrapBatch,
  type RewrapBatchResult,
  type RewrapRecordStatus,
  type RewrapTimer,
} from "../src/server/rewrap/lifecycle";
import { registerShutdownSignals } from "../src/server/rewrap/shutdown-signals";

/**
 * Bounded-execution tunables. These only make the worker *fail fast* on a
 * truly hung connection or query; they never truncate a transaction in a way
 * that would compromise correctness — the append is a single
 * append-in-transaction statement guarded by a per-record advisory lock, so a
 * statement_timeout aborts the whole transaction atomically (no partial write)
 * and idempotent re-invocation replays it.
 */
const CONNECTION_TIMEOUT_MS = Number(
  process.env.PONTE_REWRAP_CONNECTION_TIMEOUT_MS ?? 30_000,
);
const STATEMENT_TIMEOUT_MS = Number(
  process.env.PONTE_REWRAP_STATEMENT_TIMEOUT_MS ?? 120_000,
);
/**
 * Bounded drain for the in-flight record after a shutdown signal.
 *
 * This bounds ONLY the batch's wait for the in-flight record to settle — not
 * the complete process shutdown. After the batch resolves, this process still
 * runs `pool.end()` in its `finally` block, and any operation still in flight
 * when the drain expired is NOT cancelled and continues to completion in the
 * background. Total process-exit time is therefore the drain wait PLUS
 * `pool.end()` PLUS any un-cancelled in-flight operation settling — NOT
 * `DRAIN_TIMEOUT_MS` alone. No strict process-exit deadline is claimed.
 */
const DRAIN_TIMEOUT_MS = Number(
  process.env.PONTE_REWRAP_DRAIN_TIMEOUT_MS ?? 30_000,
);

/** Real-time timer for the production worker. */
const realTimer: RewrapTimer = {
  now: () => Date.now(),
  setTimeout: (handler, timeoutMs) => setTimeout(handler, timeoutMs),
  clearTimeout: (handle) => clearTimeout(handle),
};

async function main(): Promise<void> {
  let connectionString: string;
  try {
    connectionString = resolveRewrapWorkerDatabaseUrl();
  } catch (error) {
    if (error instanceof RewrapWorkerError) {
      console.error(`Rewrap worker refused: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  if (!isRewrapWorkerEnabled()) {
    console.error(
      "Rewrap worker dormant: approved KMS configuration is absent (CONFIG_MISSING).",
    );
    process.exitCode = 1;
    return;
  }

  const evidenceRecordIds = process.argv.slice(2);
  if (evidenceRecordIds.length === 0) {
    console.error(
      "Rewrap worker refused: no evidence record ids supplied. Each id must come from explicitly authorized input.",
    );
    process.exitCode = 1;
    return;
  }

  // Resolve the TLS-enforced Pool configuration. The connection string is
  // parsed and validated by the fail-closed TLS policy: sslmode must be
  // verify-full, rejectUnauthorized is always true, and the ssl config is
  // returned as an explicit Pool parameter (not via connectionString) so
  // URL query parameters cannot silently override the approved SSL policy.
  const poolConfig = resolveRewrapWorkerConnectionConfig(connectionString);
  // The worker holds at most one connection at a time (single-shot, records
  // processed sequentially). max: 1 prevents connection-pool amplification
  // and makes the bounded-drain accounting deterministic.
  const pool = new Pool({
    ...poolConfig,
    max: 1,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
  });

  const shutdown = new RewrapShutdownController(realTimer, DRAIN_TIMEOUT_MS);
  // Cooperative, non-default handlers: request a drain instead of dying
  // mid-record and leaving an in-flight COMMIT ambiguous. The handler never
  // calls process.exit; the batch's bounded drain decides when to stop. The
  // registration returns an idempotent cleanup function; it is invoked on
  // every exit path (below) so the handlers are removed once batch processing
  // finishes and cannot schedule a new drain timer during the `pool.end()`
  // cleanup in the `finally` block.
  const removeShutdownSignals = registerShutdownSignals((signal) => {
    shutdown.request();
    console.error(
      `rewrap-worker: ${signal} received; draining the in-flight record and stopping`,
    );
  });

  try {
    // Startup identity gate: the whole privilege boundary of the worker.
    await assertRewrapWorkerIdentity(pool);
    const rewrapper = createRewrapWorkerDekRewrapper();

    const processRecord = async (evidenceRecordId: string) => {
      const outcome = await rewrapEvidenceRecord(
        { pool, rewrapper },
        evidenceRecordId,
      );
      return {
        evidenceRecordId,
        // Map the append outcome to the lifecycle status vocabulary.
        status: (
          outcome.outcome === "applied" ? "succeeded" : "already_applied"
        ) as RewrapRecordStatus,
      };
    };

    const batch: RewrapBatchResult = await runRewrapBatch({
      evidenceRecordIds,
      shutdown,
      processRecord,
    });

    // The batch is done: no further record will race the drain. Remove the
    // signal handlers immediately, before any remaining CLI work (outcome
    // printing, exit-code assignment) or the `pool.end()` cleanup, so a
    // signal arriving after this point cannot call `shutdown.request()` and
    // schedule a new drain timer that nothing would clear.
    removeShutdownSignals();

    for (const outcome of batch.outcomes) {
      console.log(`rewrap ${outcome.evidenceRecordId}: ${outcome.status}`);
    }
    console.log(formatRewrapBatchSummary(batch));

    process.exitCode = rewrapBatchExitCode(batch);
  } catch (error) {
    removeShutdownSignals();
    if (error instanceof RewrapWorkerError) {
      console.error(`Rewrap worker failed: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    console.error("Rewrap worker failed with an unexpected error.");
    process.exitCode = 1;
  } finally {
    // Idempotent: safe to call again after the normal and error paths above.
    // Must happen BEFORE `pool.end()` so a signal during connection cleanup
    // cannot schedule a new drain timer.
    removeShutdownSignals();
    await pool.end().catch(() => {});
  }
}

void main();
