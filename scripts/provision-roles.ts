/**
 * Applies the Phase 2C.2B role and privilege provisioning in two explicit
 * phases. Run with the **bootstrap superuser** connection. It is additive to
 * the existing `db:migrate` / `db:seed` commands and touches no rows: only
 * roles, memberships and privileges.
 *
 *   npm run db:provision -- --phase 1 --test   # pre-migration bootstrap
 *   npm run db:migrate                         # creates tables + trigger functions
 *   npm run db:seed                            # approved bootstrap seed
 *   npm run db:provision -- --phase 2 --test   # post-migration object privileges
 *
 * `--phase 1` is the pre-migration bootstrap: version guard, roles, memberships,
 * database ACL/CONNECT, owner schema privileges, test-only database CREATE, and
 * default-function hardening. It is valid on a fresh, empty database.
 *
 * `--phase 2` is the post-migration object-privilege phase: it verifies every
 * expected table and trigger function exists (failing explicitly if any are
 * missing), then applies the drift revocations, the approved privilege matrix,
 * and the four trigger-function EXECUTE revocations.
 *
 * `--phase all` (the default) runs Phase 1 then Phase 2 in order; it is valid
 * only after migrations, because Phase 2 requires the objects to exist.
 *
 * The `--test` flag exists because `scripts/test-migrations.ts` creates four
 * temporary schemas, which requires `CREATE` on the database. Production omits
 * it: no migration creates a schema, and granting it would let the owner create
 * arbitrary schemas that a `search_path`-confused migration could resolve into.
 *
 * Safe to run repeatedly. Every statement no-ops or corrects; see
 * `src/server/database-provisioning.ts` for why the ordering is load-bearing.
 */

import { Pool } from "pg";
import { pathToFileURL } from "node:url";
import {
  adminTransportFailureText,
  adminPoolOptions,
  resolveAdminTransport,
} from "./admin-transport";
import {
  parseDatabasePoolingMode,
  runtimeDatabaseConfigFailureText,
} from "../src/server/database-config";
import {
  provisionDatabase,
  PROVISIONING_VERSION,
  type ProvisioningPhase,
} from "../src/server/database-provisioning";

/** The resolved inputs of one `db:provision` run. */
export type ProvisioningRunOptions = {
  allowScratchSchemaCreates: boolean;
  phase: ProvisioningPhase;
  /**
   * True when the validated provider selector is `aiven-direct`. Derived only
   * from `PONTE_DATABASE_POOLING` — never from the connection username or
   * hostname.
   */
  aivenDirect: boolean;
};

export type ProvisioningRunOptionsResult =
  | { ok: true; options: ProvisioningRunOptions }
  | { ok: false; reason: string };

function parsePhase(argv: string[]): ProvisioningPhase | null {
  const index = argv.indexOf("--phase");
  if (index === -1) return "all";
  const value = argv[index + 1];
  if (value === "1" || value === "phase1") return "phase1";
  if (value === "2" || value === "phase2") return "phase2";
  if (value === "all") return "all";
  return null;
}

/**
 * Builds the provisioning run options from the CLI arguments and the
 * environment.
 *
 * The `aivenDirect` flag comes from the validated provider-mode selector
 * (`PONTE_DATABASE_POOLING`), the single source of truth for the provider
 * mode. `aiven-direct` activates the Aiven provisioning-identity requirement;
 * `neon-pooler` and an unset selector preserve the existing Neon behaviour.
 * An invalid selector fails closed — the Aiven identity requirement is never
 * silently disabled by a malformed configuration.
 */
export function resolveProvisioningRunOptions(
  argv: string[],
  environment: Record<string, string | undefined>,
): ProvisioningRunOptionsResult {
  const phase = parsePhase(argv);
  if (phase === null) {
    return { ok: false, reason: "--phase must be 1, 2 or all" };
  }
  const poolingMode = parseDatabasePoolingMode(environment);
  if (!poolingMode.ok) {
    return {
      ok: false,
      reason: runtimeDatabaseConfigFailureText.DATABASE_URL_POOLING_MODE_INVALID,
    };
  }
  return {
    ok: true,
    options: {
      allowScratchSchemaCreates: argv.includes("--test"),
      phase,
      aivenDirect: poolingMode.mode === "aiven-direct",
    },
  };
}

async function main(): Promise<void> {
  // Resolve the administrative connection through the shared fail-closed
  // transport helper. Production must set PONTE_ADMIN_DATABASE_URL; local
  // dev and CI use their recognised profile exceptions.
  const resolved = resolveAdminTransport(process.env);
  if (!resolved.ok) {
    console.error(
      `Provisioning refused: ${adminTransportFailureText[resolved.failure]}`,
    );
    process.exitCode = 1;
    return;
  }

  const argv = process.argv.slice(2);
  const run = resolveProvisioningRunOptions(argv, process.env);
  if (!run.ok) {
    console.error(`Provisioning refused: ${run.reason}.`);
    process.exitCode = 1;
    return;
  }
  const { options } = run;
  const pool = new Pool(adminPoolOptions(resolved.transport));
  try {
    const report = await provisionDatabase(pool, options);

    /**
     * The log is deliberately structural. It prints no host, no role password
     * and no connection string: the same rule the runtime configuration
     * modules follow.
     */
    console.log(`Provisioning ${PROVISIONING_VERSION} phase ${report.phase} applied.`);
    console.log(`  server_version_num: ${report.serverVersionNum}`);
    for (const [role, state] of Object.entries(report.roles)) {
      console.log(
        `  role ${role}: ${state.exists ? "present" : "MISSING"}${state.canLogin ? " (LOGIN)" : " (NOLOGIN)"}`,
      );
    }
    for (const [grant, options] of Object.entries(report.memberships)) {
      console.log(
        `  membership ${grant}: INHERIT=${options.inheritOption} SET=${options.setOption} ADMIN=${options.adminOption}`,
      );
    }
    const publicAcl = report.databaseAcl ?? "";
    console.log(
      `  database ACL contains PUBLIC: ${/(^|,)=[A-Za-z]*\//.test(publicAcl) ? "YES (unexpected)" : "no"}`,
    );
    for (const [table, columns] of Object.entries(report.appUpdateColumns)) {
      console.log(`  ${table} UPDATE columns: ${columns.join(", ")}`);
    }
    const stillPublic = Object.entries(report.triggerFunctionPublicExecute)
      .filter(([, can]) => can)
      .map(([name]) => name);
    console.log(
      `  trigger functions with PUBLIC EXECUTE: ${stillPublic.length ? stillPublic.join(", ") : "none"}`,
    );
    console.log(
      `  evidence_outbox INSERT columns: ${report.appInsertDeniedColumns.join(", ")}`,
    );
    console.log(`  statements applied: ${report.stepsApplied.length}`);
  } finally {
    await pool.end();
  }
}

// Run only when executed directly, so the module's option resolver stays
// importable by tests without launching a provisioning run.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
