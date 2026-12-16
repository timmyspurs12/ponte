/**
 * Aiven provider-mode wiring — regression suite for the production provisioning
 * caller paths.
 *
 * Round 12 (Finding 1): the provisioning plan supports `aivenDirect`, but the
 * production callers did not pass it. These tests exercise the ACTUAL
 * production entry points, not only direct calls to `provisionDatabasePhase1`:
 *
 * 1. The manual database operations runner
 *    (`runDatabaseOperation` with `operation: "provision-roles-phase-1"` and
 *    the DEFAULT `provisionRoles` dependency — i.e. `defaultProvisionRoles`).
 * 2. The standalone `db:provision` CLI (`scripts/provision-roles.ts`),
 *    including its option resolver and fail-closed behaviour as a subprocess.
 *
 * Coverage:
 *  - Aiven-direct mode propagates `aivenDirect: true` (the runner rejects a
 *    non-superuser provisioning identity other than `avnadmin`, and accepts
 *    the intended non-superuser `avnadmin` identity).
 *  - Neon mode and the unset default preserve the existing behaviour (no
 *    Aiven identity check; a non-superuser CREATEROLE administrator that is
 *    not `avnadmin` provisions successfully).
 *  - Invalid provider-mode configuration fails closed, in both the runner and
 *    the CLI, instead of silently disabling the Aiven identity requirement.
 *  - The CLI's option resolver derives the flag ONLY from the validated
 *    provider selector, never from the connection shape.
 *
 * The runner-path tests run Phase 1 against fresh databases owned by the
 * provisioning identity (the Aiven avnadmin model), so they never disturb the
 * shared CI database's provisioned state.
 */

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { safePool } from "./helpers/safe-pool";
import {
  assertDisposableBootstrapTarget,
  guardedBootstrapPool,
  verifyDisposableBootstrapServer,
} from "./helpers/bootstrap-target";
import {
  runDatabaseOperation,
  resolveProvisioningAivenDirect,
} from "../scripts/database-operation-runner";
import { resolveProvisioningRunOptions } from "../scripts/provision-roles";
import {
  AIVEN_ADMIN_ROLE,
  APP_LOGIN_ROLE,
  MIGRATOR_ROLE,
  REWRAP_OPERATOR_ROLE,
  SQL_MANAGED_GROUP_ROLES,
  ANCHOR_TRANSITION_ROLE,
  ANCHOR_OPERATOR_ROLE,
  ANCHOR_CONFIRM_ROLE,
  ANCHOR_CONFIRMER_ROLE,
} from "../src/server/database-provisioning";

/** The intended Aiven service-administrator identity (constant `avnadmin`). */
const ADMIN_ROLE = AIVEN_ADMIN_ROLE;

/**
 * A non-superuser CREATEROLE administrator that is deliberately NOT
 * `avnadmin`, used to prove the Aiven-direct identity check fires.
 */
const OTHER_ADMIN_ROLE = "cli_non_avnadmin";

/** The three provider-managed logins (cluster-wide shared fixtures). */
const providerLogins = [APP_LOGIN_ROLE, MIGRATOR_ROLE, REWRAP_OPERATOR_ROLE];

/** CREATE ROLE attribute clause matching the Aiven avnadmin model. */
const ADMIN_ATTRIBUTES =
  "LOGIN CREATEROLE CREATEDB REPLICATION NOSUPERUSER NOBYPASSRLS";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

const bootstrapUrl = process.env.PONTE_BOOTSTRAP_DATABASE_URL;
const adminUrl =
  process.env.PONTE_ADMIN_DATABASE_URL ?? process.env.PONTE_BOOTSTRAP_DATABASE_URL;
const provisioned = Boolean(bootstrapUrl);
/** Verifies the bootstrap server's identity immediately before a mutation. */
async function verifyBootstrap(): Promise<void> {
  await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
    bootstrap!.query(sql),
  );
}

const cliRunnable = Boolean(adminUrl);

let bootstrap: Pool | undefined;
let createdPostgresGrantor = false;

/** A `verifyMigrations` stub: Phase 1 never calls it, and the runner type
 * requires the dependency to be present. */
const noMigrations = async () => ({
  recorded: [] as string[],
  pending: [] as string[],
  ledgerPresent: false,
});

before(async () => {
  if (!provisioned) return;
  // Fail closed before any connection exists: an unapproved bootstrap
  // target must be rejected before CREATE/DROP DATABASE can be reached.
  assertDisposableBootstrapTarget(bootstrapUrl);
  bootstrap = guardedBootstrapPool(bootstrapUrl);
  await verifyBootstrap();

  // Ensure the three provider-managed logins exist with the approved
  // attributes (the CI control-plane fixture creates them; locally the
  // suite must create them). ponte_rewrap_operator starts INHERIT so the
  // NOINHERIT establishment under test is observable; the after hook
  // restores the fixture's NOINHERIT state.
  const providerSpecs: [string, string][] = [
    [APP_LOGIN_ROLE, "LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS"],
    [MIGRATOR_ROLE, "LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS"],
    [REWRAP_OPERATOR_ROLE, "LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS"],
  ];
  for (const [role, attrs] of providerSpecs) {
    const exists = await bootstrap
      .query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [role])
      .then((r) => (r.rowCount ?? 0) > 0)
      .catch(() => false);
    if (exists) {
      await verifyBootstrap();
      await bootstrap.query(`ALTER ROLE ${role} ${attrs}`).catch(() => {});
    } else {
      await verifyBootstrap();
      await bootstrap.query(`CREATE ROLE ${role} ${attrs}`);
    }
  }

  // Create or reset the two non-superuser CREATEROLE administrators.
  for (const role of [ADMIN_ROLE, OTHER_ADMIN_ROLE]) {
    const exists = await bootstrap
      .query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [role])
      .then((r) => (r.rowCount ?? 0) > 0)
      .catch(() => false);
    if (exists) {
      await verifyBootstrap();
      await bootstrap
        .query(`ALTER ROLE ${role} ${ADMIN_ATTRIBUTES}`)
        .catch(() => {});
    } else {
      await verifyBootstrap();
      await bootstrap.query(`CREATE ROLE ${role} ${ADMIN_ATTRIBUTES}`);
    }
  }

  // The Aiven grantor fixture: a superuser literally named `postgres` is the
  // only identity the grantor policy accepts. It must hold ADMIN OPTION on
  // ponte_rewrap_operator for the GRANTED BY grant used by the accept test.
  const postgresExists = await bootstrap
    .query(`SELECT 1 FROM pg_roles WHERE rolname = 'postgres'`)
    .then((r) => (r.rowCount ?? 0) > 0)
    .catch(() => false);
  if (!postgresExists) {
    await verifyBootstrap();
    await bootstrap.query(`CREATE ROLE postgres SUPERUSER LOGIN`);
    createdPostgresGrantor = true;
  }
  await verifyBootstrap();
  await bootstrap
    .query(`GRANT ${REWRAP_OPERATOR_ROLE} TO postgres WITH ADMIN TRUE`)
    .catch(() => {});
});

after(async () => {
  if (!bootstrap) return;

  // Restore the shared fixture state: revoke every membership this suite
  // created on the provider-managed logins (both administrators and the
  // test grantor), restore ponte_rewrap_operator to NOINHERIT, and drop the
  // test roles and the test grantor superuser.
  for (const role of providerLogins) {
    for (const member of [ADMIN_ROLE, OTHER_ADMIN_ROLE, "postgres"]) {
      await verifyBootstrap();
      await bootstrap
        .query(`REVOKE ${role} FROM ${member} CASCADE`)
        .catch(() => {});
    }
  }
  await verifyBootstrap();
  await bootstrap
    .query(`ALTER ROLE ${REWRAP_OPERATOR_ROLE} NOINHERIT`)
    .catch(() => {});
  for (const role of [ADMIN_ROLE, OTHER_ADMIN_ROLE]) {
    await verifyBootstrap();
    await bootstrap.query(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
  }
  if (createdPostgresGrantor) {
    await verifyBootstrap();
    await bootstrap.query(`DROP ROLE IF EXISTS postgres`).catch(() => {});
  }
  await bootstrap.end().catch(() => {});
});

/** Creates a fresh database owned by `ownerRole`, plus a pool as that role. */
async function createFreshDb(ownerRole: string): Promise<{ name: string; pool: Pool }> {
  const name = `aiven_mode_${randomUUID().slice(0, 8)}`;
  await verifyBootstrap();
  await bootstrap!.query(`CREATE DATABASE ${name}`);
  const setup = await bootstrap!.connect();
  try {
    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
      setup.query(sql),
    );
    // The provisioning identity owns the database (the Aiven avnadmin model),
    // which is what makes the database ACL steps legal for a non-superuser.
    await setup.query(`ALTER DATABASE ${name} OWNER TO ${ownerRole}`);
  } finally {
    setup.release();
  }
  // Narrow exception (non-bootstrap role): this pool authenticates as the
  // suite's provisioning owner role — never the bootstrap role — so the
  // derived bootstrap-role policy does not apply; the database was just
  // created and owner-altered over a verified bootstrap connection above,
  // and the host/port authority comes from the approved bootstrap URL.
  const pool = safePool({
    host: new URL(bootstrapUrl!).hostname,
    port: new URL(bootstrapUrl!).port ? Number(new URL(bootstrapUrl!).port) : 5432,
    user: ownerRole,
    database: name,
    max: 1,
  });
  return { name, pool };
}

async function dropDb(name: string): Promise<void> {
  await verifyBootstrap();
  await bootstrap!.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
}

/** Grants the observed Aiven administrator membership row (full pattern). */
async function grantAivenAdminMembership(role: string): Promise<void> {
  // The grantor must be the `postgres` superuser: SET ROLE postgres makes
  // current_user = postgres (satisfying PG 16's "grantor must be the current
  // user" and PG 18's relaxed rule), and GRANTED BY records grantor=postgres.
  const client = await bootstrap!.connect();
  try {
    // Identity is verified on this exact connection immediately before the
    // pinned `SET ROLE` session: mid-session verification is impossible by
    // design (the identity check observes `current_user`, which the pin
    // changes), so the session's GRANT runs under this verification.
    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
      client.query(sql),
    );
    await client.query(`SET ROLE postgres`);
    await client.query(
      `GRANT ${REWRAP_OPERATOR_ROLE} TO ${role} WITH INHERIT TRUE, SET TRUE, ADMIN TRUE GRANTED BY postgres`,
    );
  } finally {
    await client.query(`RESET ROLE`);
    client.release();
  }
}

/** Reads the current rolinherit of ponte_rewrap_operator. */
async function rewrapInherit(): Promise<boolean> {
  const row = await bootstrap!.query(
    `SELECT rolinherit FROM pg_roles WHERE rolname = $1`,
    [REWRAP_OPERATOR_ROLE],
  );
  return row.rows[0]?.rolinherit === true;
}

/**
 * Grants the non-superuser provisioning identity the ADMIN OPTION membership
 * on the four SQL-managed group roles plus the two anchor-submission roles.
 *
 * The group roles are cluster-wide fixtures that already exist (created by
 * earlier provisioning), so a fresh database does NOT recreate them and the
 * provisioning identity receives no automatic ADMIN OPTION rows. Phase 1's
 * `alter-role:*` / `membership:anchor-*` steps and the admin-membership
 * verification require the explicit rows, exactly as the Aiven control plane
 * supplies them.
 */
const ADMIN_OPTION_ROLES = [
  ...SQL_MANAGED_GROUP_ROLES,
  ANCHOR_TRANSITION_ROLE,
  ANCHOR_OPERATOR_ROLE,
  // PR-C: the two confirmation roles need the same explicit ADMIN OPTION
  // rows for Phase 1's `alter-role:*` / `membership:anchor-confirm` steps.
  ANCHOR_CONFIRM_ROLE,
  ANCHOR_CONFIRMER_ROLE,
] as const;

async function grantGroupRoleAdmin(adminRole: string): Promise<void> {
  for (const role of ADMIN_OPTION_ROLES) {
    await verifyBootstrap();
    await bootstrap!
      .query(`GRANT ${role} TO ${adminRole} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`)
      .catch(() => {});
  }
}

async function revokeGroupRoleAdmin(adminRole: string): Promise<void> {
  for (const role of ADMIN_OPTION_ROLES) {
    await verifyBootstrap();
    await bootstrap!.query(`REVOKE ${role} FROM ${adminRole} CASCADE`).catch(() => {});
  }
}

/** Sets/restores the pooling-mode env var around a runner invocation. */
function withPoolingMode<T>(mode: string | undefined, run: () => Promise<T>): Promise<T> {
  const original = process.env.PONTE_DATABASE_POOLING;
  if (mode === undefined) delete process.env.PONTE_DATABASE_POOLING;
  else process.env.PONTE_DATABASE_POOLING = mode;
  return run().finally(() => {
    if (original === undefined) delete process.env.PONTE_DATABASE_POOLING;
    else process.env.PONTE_DATABASE_POOLING = original;
  });
}

// ---------------------------------------------------------------------------
// Unit tests — the production option resolvers
// ---------------------------------------------------------------------------

test("CLI option resolver activates aivenDirect only for the aiven-direct selector", () => {
  const aiven = resolveProvisioningRunOptions([], {
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  assert.equal(aiven.ok, true);
  if (aiven.ok) {
    assert.equal(aiven.options.aivenDirect, true);
    assert.equal(aiven.options.phase, "all");
    assert.equal(aiven.options.allowScratchSchemaCreates, false);
  }

  for (const environment of [{}, { PONTE_DATABASE_POOLING: "" }, { PONTE_DATABASE_POOLING: "neon-pooler" }]) {
    const neon = resolveProvisioningRunOptions([], environment);
    assert.equal(neon.ok, true);
    if (neon.ok) assert.equal(neon.options.aivenDirect, false);
  }
});

test("CLI option resolver parses the phase and --test flag alongside the mode", () => {
  const resolved = resolveProvisioningRunOptions(["--phase", "1", "--test"], {
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  assert.equal(resolved.ok, true);
  if (resolved.ok) {
    assert.equal(resolved.options.phase, "phase1");
    assert.equal(resolved.options.allowScratchSchemaCreates, true);
    assert.equal(resolved.options.aivenDirect, true);
  }
});

test("CLI option resolver refuses an invalid provider selector and an invalid phase", () => {
  const invalidMode = resolveProvisioningRunOptions([], {
    PONTE_DATABASE_POOLING: "bogus",
  });
  assert.equal(invalidMode.ok, false);
  if (!invalidMode.ok) assert.match(invalidMode.reason, /PONTE_DATABASE_POOLING/);

  const invalidPhase = resolveProvisioningRunOptions(["--phase", "7"], {});
  assert.equal(invalidPhase.ok, false);
});

test("runner aivenDirect resolver mirrors the validated provider selector", () => {
  const aiven = resolveProvisioningAivenDirect({ PONTE_DATABASE_POOLING: "aiven-direct" });
  assert.deepEqual(aiven, { ok: true, aivenDirect: true });

  assert.deepEqual(resolveProvisioningAivenDirect({}), { ok: true, aivenDirect: false });
  assert.deepEqual(
    resolveProvisioningAivenDirect({ PONTE_DATABASE_POOLING: "neon-pooler" }),
    { ok: true, aivenDirect: false },
  );

  const invalid = resolveProvisioningAivenDirect({ PONTE_DATABASE_POOLING: "bogus" });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.match(invalid.reason, /PONTE_DATABASE_POOLING/);
});

// ---------------------------------------------------------------------------
// CLI subprocess tests — the standalone db:provision entry point
// ---------------------------------------------------------------------------

function runProvisionCli(pooling: string | undefined): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (pooling === undefined) delete env.PONTE_DATABASE_POOLING;
  else env.PONTE_DATABASE_POOLING = pooling;
  env.PONTE_ADMIN_DATABASE_URL = adminUrl!;
  env.GITHUB_ACTIONS = "true";
  env.PONTE_TEST_DATABASE = "1";
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/provision-roles.ts", "--phase", "1", "--test"],
    { cwd: repoRoot, env, encoding: "utf8", timeout: 180_000 },
  );
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

test("CLI preserves existing behaviour when the provider selector is unset", {
  skip: !cliRunnable,
}, async () => {
  const result = runProvisionCli(undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Provisioning .* phase phase1 applied/);
});

test("CLI preserves existing behaviour for the neon-pooler selector", {
  skip: !cliRunnable,
}, async () => {
  const result = runProvisionCli("neon-pooler");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Provisioning .* phase phase1 applied/);
});

test("CLI fails closed on an invalid provider selector", {
  skip: !cliRunnable,
}, async () => {
  const result = runProvisionCli("bogus");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PONTE_DATABASE_POOLING/);
  assert.doesNotMatch(result.stdout, /phase phase1 applied/);
});

test("CLI in aiven-direct mode rejects a non-superuser identity other than avnadmin", {
  skip: !cliRunnable || !provisioned,
}, async () => {
  // The CLI connects as the non-superuser administrator; it needs CONNECT on
  // the shared database and ADMIN OPTION on ponte_rewrap_operator for the
  // NOINHERIT step to reach the identity check.
  await verifyBootstrap();
  await bootstrap!.query(
    `GRANT CONNECT ON DATABASE ${new URL(adminUrl!).pathname.replace(/^\//, "")} TO ${OTHER_ADMIN_ROLE}`,
  );
  await verifyBootstrap();
  await bootstrap!.query(
    `GRANT ${REWRAP_OPERATOR_ROLE} TO ${OTHER_ADMIN_ROLE} WITH ADMIN TRUE`,
  );
  try {
    const env: NodeJS.ProcessEnv = { ...process.env };
    env.PONTE_DATABASE_POOLING = "aiven-direct";
    env.PONTE_ADMIN_DATABASE_URL = `${new URL(adminUrl!).protocol}//${OTHER_ADMIN_ROLE}@${new URL(adminUrl!).host}${new URL(adminUrl!).pathname}`;
    env.GITHUB_ACTIONS = "true";
    env.PONTE_TEST_DATABASE = "1";
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/provision-roles.ts", "--phase", "1", "--test"],
      { cwd: repoRoot, env, encoding: "utf8", timeout: 180_000 },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /avnadmin provisioning identity/);
    assert.doesNotMatch(result.stdout, /phase phase1 applied/);
  } finally {
    await verifyBootstrap();
    await bootstrap!.query(
      `REVOKE ${REWRAP_OPERATOR_ROLE} FROM ${OTHER_ADMIN_ROLE} CASCADE`,
    ).catch(() => {});
    await verifyBootstrap();
    await bootstrap!.query(
      `REVOKE CONNECT ON DATABASE ${new URL(adminUrl!).pathname.replace(/^\//, "")} FROM ${OTHER_ADMIN_ROLE}`,
    ).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// Runner-path tests — the manual database operations production path
// ---------------------------------------------------------------------------

test("runner in aiven-direct mode rejects a non-superuser identity other than avnadmin", {
  skip: !provisioned,
}, async () => {
  await verifyBootstrap();
  await bootstrap!.query(`ALTER ROLE ${REWRAP_OPERATOR_ROLE} INHERIT`);
  await verifyBootstrap();
  await bootstrap!.query(
    `GRANT ${REWRAP_OPERATOR_ROLE} TO ${OTHER_ADMIN_ROLE} WITH ADMIN TRUE`,
  );
  await grantGroupRoleAdmin(OTHER_ADMIN_ROLE);
  const fresh = await createFreshDb(OTHER_ADMIN_ROLE);
  try {
    const result = await withPoolingMode("aiven-direct", () =>
      runDatabaseOperation(
        fresh.pool,
        { operation: "provision-roles-phase-1" },
        { verifyMigrations: noMigrations },
      ),
    );
    assert.equal(result.ok, false);
    assert.match(result.lines.join("\n"), /Role provisioning phase 1 failed/);
    // The identity check fires before the NOINHERIT ALTER: the role must
    // still carry INHERIT, proving the Aiven identity requirement was
    // enforced rather than silently skipped.
    assert.equal(await rewrapInherit(), true);
  } finally {
    await fresh.pool.end().catch(() => {});
    await dropDb(fresh.name);
    await revokeGroupRoleAdmin(OTHER_ADMIN_ROLE);
    await verifyBootstrap();
    await bootstrap!.query(
      `REVOKE ${REWRAP_OPERATOR_ROLE} FROM ${OTHER_ADMIN_ROLE} CASCADE`,
    ).catch(() => {});
  }
});

test("runner in aiven-direct mode accepts the intended non-superuser avnadmin identity", {
  skip: !provisioned,
}, async () => {
  await verifyBootstrap();
  await bootstrap!.query(`ALTER ROLE ${REWRAP_OPERATOR_ROLE} INHERIT`);
  await grantAivenAdminMembership(ADMIN_ROLE);
  await grantGroupRoleAdmin(ADMIN_ROLE);
  const fresh = await createFreshDb(ADMIN_ROLE);
  try {
    const result = await withPoolingMode("aiven-direct", () =>
      runDatabaseOperation(
        fresh.pool,
        { operation: "provision-roles-phase-1" },
        { verifyMigrations: noMigrations },
      ),
    );
    assert.equal(result.ok, true, result.lines.join("\n"));
    assert.match(result.lines.join("\n"), /Role provisioning phase phase1 applied/);
    // The NOINHERIT establishment succeeded under the Aiven permissions.
    assert.equal(await rewrapInherit(), false);
  } finally {
    await fresh.pool.end().catch(() => {});
    await dropDb(fresh.name);
    await revokeGroupRoleAdmin(ADMIN_ROLE);
    await verifyBootstrap();
    await bootstrap!.query(
      `REVOKE ${REWRAP_OPERATOR_ROLE} FROM ${ADMIN_ROLE} CASCADE`,
    ).catch(() => {});
  }
});

test("runner in neon-pooler mode preserves the existing behaviour for a non-avnadmin administrator", {
  skip: !provisioned,
}, async () => {
  await verifyBootstrap();
  await bootstrap!.query(
    `GRANT ${REWRAP_OPERATOR_ROLE} TO ${OTHER_ADMIN_ROLE} WITH ADMIN TRUE`,
  );
  await grantGroupRoleAdmin(OTHER_ADMIN_ROLE);
  const fresh = await createFreshDb(OTHER_ADMIN_ROLE);
  try {
    const result = await withPoolingMode("neon-pooler", () =>
      runDatabaseOperation(
        fresh.pool,
        { operation: "provision-roles-phase-1" },
        { verifyMigrations: noMigrations },
      ),
    );
    assert.equal(result.ok, true, result.lines.join("\n"));
    assert.match(result.lines.join("\n"), /Role provisioning phase phase1 applied/);
  } finally {
    await fresh.pool.end().catch(() => {});
    await dropDb(fresh.name);
    await revokeGroupRoleAdmin(OTHER_ADMIN_ROLE);
    await verifyBootstrap();
    await bootstrap!.query(
      `REVOKE ${REWRAP_OPERATOR_ROLE} FROM ${OTHER_ADMIN_ROLE} CASCADE`,
    ).catch(() => {});
  }
});

test("runner with an unset provider selector preserves the existing behaviour", {
  skip: !provisioned,
}, async () => {
  await verifyBootstrap();
  await bootstrap!.query(
    `GRANT ${REWRAP_OPERATOR_ROLE} TO ${OTHER_ADMIN_ROLE} WITH ADMIN TRUE`,
  );
  await grantGroupRoleAdmin(OTHER_ADMIN_ROLE);
  const fresh = await createFreshDb(OTHER_ADMIN_ROLE);
  try {
    const result = await withPoolingMode(undefined, () =>
      runDatabaseOperation(
        fresh.pool,
        { operation: "provision-roles-phase-1" },
        { verifyMigrations: noMigrations },
      ),
    );
    assert.equal(result.ok, true, result.lines.join("\n"));
    assert.match(result.lines.join("\n"), /Role provisioning phase phase1 applied/);
  } finally {
    await fresh.pool.end().catch(() => {});
    await dropDb(fresh.name);
    await revokeGroupRoleAdmin(OTHER_ADMIN_ROLE);
    await verifyBootstrap();
    await bootstrap!.query(
      `REVOKE ${REWRAP_OPERATOR_ROLE} FROM ${OTHER_ADMIN_ROLE} CASCADE`,
    ).catch(() => {});
  }
});

test("runner fails closed on an invalid provider selector without provisioning", {
  skip: !provisioned,
}, async () => {
  // The mode check fires before any provisioning statement; the bootstrap
  // pool is never queried.
  const result = await withPoolingMode("bogus", () =>
    runDatabaseOperation(
      bootstrap!,
      { operation: "provision-roles-phase-1" },
      { verifyMigrations: noMigrations },
    ),
  );
  assert.equal(result.ok, false);
  assert.match(result.lines.join("\n"), /PONTE_DATABASE_POOLING/);
  assert.doesNotMatch(result.lines.join("\n"), /Role provisioning phase phase1 applied/);
});
