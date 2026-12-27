/**
 * The anchor operator CLI (PR-B).
 *
 * One invocation runs one submission job through the injected ports of
 * `src/server/anchor/submission-orchestrator.ts`: trusted-configuration
 * gate → capability gate → operator-identity connection → claim → validate
 * persisted evidence → sign → persist → read-only existence check →
 * broadcast → `ponte_mark_anchor_submitted` (never `confirmed`).
 *
 * Fail-closed order, before any claim of live work:
 *
 * 1. `resolveAnchorOperatorConfig()` — the Registry deployment manifest is
 *    committed, but the operator-specific review/approval and resolver
 *    activation remain outstanding; it reports `CONFIG_MISSING` and the
 *    CLI refuses to run;
 * 2. approved signer / broadcaster / read-only lookup capabilities — none
 *    exists for production yet, so they are wired as `null` and the CLI
 *    refuses to run;
 * 3. the operator connection URL (`PONTE_ANCHOR_OPERATOR_DATABASE_URL`)
 *    must name `ponte_anchor_operator`, and `current_user` is asserted
 *    after connecting.
 *
 * Exit codes: `0` for every completed run (including recorded failures and
 * benign races), `1` for a refused or failed run, `2` for usage errors.
 *
 * Usage: `npm run anchor:operator` (no arguments).
 *
 * (No `server-only` shim is needed for the current entry point: the
 * read-only lookup is still wired as a null capability because no approved
 * production lookup/signing capability is available. This is independent of
 * the now-committed Registry deployment manifest.)
 */

import {
  AnchorOperatorError,
  createAnchorOperatorClient,
  resolveAnchorOperatorDatabaseUrl,
} from "../src/server/anchor/lifecycle-client";
import { resolveAnchorOperatorConfig } from "../src/server/anchor/operator-config";
import type { AnchorBroadcaster } from "../src/server/anchor/broadcaster";
import type { AnchorSigner } from "../src/server/anchor/signer";
import type { AnchorTransactionLookup } from "../src/server/anchor/ports";
import {
  runAnchorSubmissionJob,
  type AnchorRunResult,
} from "../src/server/anchor/submission-orchestrator";

/** The only principal this CLI may run as. */
const CLAIMANT = "ponte_anchor_operator";

/**
 * Outcomes that mean "the run happened correctly" — exit 0.
 * Refusals and unexpected failures exit 1.
 */
function exitCodeFor(result: AnchorRunResult): number {
  switch (result.status) {
    case "config_unavailable":
    case "capability_unavailable":
    case "error":
      return 1;
    default:
      return 0;
  }
}

function emit(event: Record<string, string | number | boolean | null | undefined>): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), ...event }));
}

async function main(argv: string[]): Promise<number> {
  if (argv.length > 0) {
    console.error(
      "anchor-operator: this command takes no arguments (one eligible job per run)",
    );
    return 2;
  }

  // Gate 1: trusted Registry configuration, before any claim.
  const config = resolveAnchorOperatorConfig();
  if (!config.ok) {
    emit({
      event: "config_unavailable",
      status: "config_unavailable",
      failure: config.failure,
      note: "no approved deployment manifest; refusing to claim live work",
    });
    return 1;
  }

  // Gate 2: approved external capabilities. No signer or broadcaster has
  // been approved for production, so these stay null — and the orchestrator
  // fails closed again before touching the database. The read-only lookup
  // endpoint is part of the deployment manifest (gate 1), not an env
  // variable, so it is null here too.
  const signer: AnchorSigner | null = null;
  const broadcaster: AnchorBroadcaster | null = null;
  const lookup: AnchorTransactionLookup | null = null;
  if (!signer || !broadcaster || !lookup) {
    emit({
      event: "capability_unavailable",
      status: "capability_unavailable",
      reason: "signer_broadcaster_lookup_required",
      note: "no approved signer/broadcaster; refusing to claim live work",
    });
    return 1;
  }

  // Gate 3: operator connection requirements (URL identity is checked
  // before any socket; `current_user` is asserted after connecting).
  let db: ReturnType<typeof createAnchorOperatorClient> | undefined;
  try {
    const url = resolveAnchorOperatorDatabaseUrl();
    db = createAnchorOperatorClient(url);
    await db.assertIdentity();

    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: () => config,
      signer,
      broadcaster,
      lookup,
      claimedBy: CLAIMANT,
      log: (event) => emit(event as Record<string, string | number | boolean | null | undefined>),
    });
    emit({ event: "run_complete", status: result.status, reason: result.reason ?? null });
    return exitCodeFor(result);
  } catch (error) {
    if (error instanceof AnchorOperatorError) {
      emit({ event: "refused", status: "error", failure: error.code });
      return 1;
    }
    // Never surface arbitrary error text: it can carry endpoints or
    // driver details. Name and SQLSTATE only.
    const name = error instanceof Error ? error.name : "UnknownError";
    const sqlstate =
      error instanceof Error && "sqlstate" in error
        ? String((error as { sqlstate: unknown }).sqlstate)
        : null;
    emit({ event: "fatal", status: "error", error: name, sqlstate });
    return 1;
  } finally {
    await db?.close();
  }
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    const name = error instanceof Error ? error.name : "UnknownError";
    console.error(`anchor-operator: run refused: ${name}`);
    process.exitCode = 1;
  });
