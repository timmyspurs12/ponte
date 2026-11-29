/**
 * Phase 2D.2.3: the separate DEK-rewrap worker entrypoint.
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
  const pool = new Pool({ ...poolConfig, max: 1 });
  try {
    // Startup identity gate: the whole privilege boundary of the worker.
    await assertRewrapWorkerIdentity(pool);
    const rewrapper = createRewrapWorkerDekRewrapper();
    for (const evidenceRecordId of evidenceRecordIds) {
      const outcome = await rewrapEvidenceRecord(
        { pool, rewrapper },
        evidenceRecordId,
      );
      console.log(
        `rewrap ${evidenceRecordId}: ${outcome.outcome} (operation revision ${outcome.operationRevision})`,
      );
    }
  } catch (error) {
    if (error instanceof RewrapWorkerError) {
      console.error(`Rewrap worker failed: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    console.error("Rewrap worker failed with an unexpected error.");
    process.exitCode = 1;
  } finally {
    await pool.end().catch(() => {});
  }
}

void main();
