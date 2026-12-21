/**
 * Phase 2 owner-specific provisioning — regression suite (12 tests).
 *
 * Exercises the Phase 2 owner-context refactor and the non-superuser
 * migration-runner elevation against a GENUINELY non-superuser CREATEROLE
 * administrator (`avnadmin_phase2_test`). The bootstrap superuser only creates
 * the disposable databases and the administrator fixture; every provisioning
 * step — Phase 1, `applyMigrations()`, and Phase 2 — runs as the non-superuser
 * admin, never as a superuser. This is the Aiven-compatible qualification
 * surface required by the Phase 2 task; it does NOT simulate Aiven
 * compatibility with a superuser-created provider fixture.
 *
 * The 12 required regression tests:
 *   1.  Non-superuser migration elevation (runner temp self-grant + cleanup)
 *   2.  Positive ownership transfer for both function-owner roles
 *   3.  Missing SET membership fails the ownership transfer
 *   4.  Missing target schema CREATE fails the ownership transfer
 *   5.  Failed transfer under the wrong role (administrator, not owner)
 *   6.  Temp membership cleanup after a successful transfer
 *   7.  Temp privilege rollback after a failed migration
 *   8.  Phase 2 revocation against functions owned by all three roles
 *   9.  Drift directly assigned to ponte_app_login is repaired
 *  10.  Exact ACL matrix after a complete Phase 2 execution
 *  11.  Zero temp memberships / no unintended schema CREATE after provisioning
 *  12.  Idempotency across repeated Phase 2 runs
 *
 * Only supported SQL operations are used — no direct system-catalog DELETEs.
 * Cleanup runs in `before` (drop leftover disposable databases) and in `after`
 * (revoke the test admin's memberships, drop the admin).
 */

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { safePool } from "./helpers/safe-pool";
import {
  assertDisposableBootstrapTarget,
  deriveDisposableDatabaseUrl,
  guardedBootstrapPool,
  guardedDerivedBootstrapPool,
  verifyDerivedDisposableDatabase,
  verifyDisposableBootstrapServer,
  withPoolIdentityVerification,
} from "./helpers/bootstrap-target";
import { applyMigrations } from "../scripts/migrate";
import {
  APP_LOGIN_ROLE,
  APP_ROLE,
  DEK_REWRAP_ROLE,
  DEK_WRAPPING_FUNCTIONS,
  MIGRATOR_ROLE,
  OWNER_ROLE,
  PONTE_SCHEMA,
  REWRAP_OPERATOR_ROLE,
  ROUTING_LOCK_FUNCTIONS,
  ROUTING_LOCK_ROLE,
  ROUTING_LOCK_SEARCH_PATH,
  DEK_WRAPPING_SEARCH_PATH,
  SQL_MANAGED_GROUP_ROLES,
  ANCHOR_TRANSITION_ROLE,
  ANCHOR_OPERATOR_ROLE,
  ANCHOR_CONFIRM_ROLE,
  ANCHOR_CONFIRMER_ROLE,
  provisionDatabasePhase1,
  provisionDatabasePhase2,
  type ProvisioningReport,
} from "../src/server/database-provisioning";

const bootstrapUrl = process.env.PONTE_BOOTSTRAP_DATABASE_URL;
const provisioned = Boolean(bootstrapUrl);
/** Verifies the bootstrap server's identity immediately before a mutation. */
async function verifyBootstrap(): Promise<void> {
  await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
    bootstrap!.query(sql),
  );
}

/**
 * Checks out ONE physical connection from the suite's ADMIN_ROLE pool
 * and verifies its identity THROUGH THAT EXACT CLIENT before handing it
 * back: the expected database is the fresh disposable `name` (derived
 * from the approved bootstrap URL under the suite's policy) and the
 * expected role is the explicit ADMIN_ROLE — never the bootstrap role.
 *
 * Round-12 (Issue 1): pool-level verification is never used. With
 * `max: 2` a verification issued through `pool.query()` can execute on
 * a different physical connection than the mutation that follows it, so
 * a pool-level check can never authorise a later pool-level statement.
 * Every caller runs its mutation on the returned client and releases it
 * in a `finally` block — including failure and cleanup paths. The
 * checkout is a `/^verify/` helper whose internal client keeps the
 * `adminConn` name: the scanner binds the verification to the caller's
 * `adminConn` variable at each awaited invocation.
 *
 * If identity verification fails, the checked-out client is released
 * before the error propagates — a client that is never released would
 * block `pool.end()` forever.
 */
async function verifyAdminCheckout(
  pool: Pool,
  name: string,
  url: string | undefined = bootstrapUrl,
): Promise<PoolClient> {
  // The derivation runs BEFORE any checkout: a rejected derivation must
  // never leave a checked-out client behind.
  const derivedUrl = await deriveDisposableDatabaseUrl(
    url,
    name,
    DERIVED_DATABASE_POLICY,
  );
  const adminConn = await pool.connect();
  await verifyDisposableBootstrapServer(
    derivedUrl,
    (sql) => adminConn.query(sql),
    { expectedRole: ADMIN_ROLE },
  ).catch((error: unknown) => {
    adminConn.release();
    throw error;
  });
  return adminConn;
}


/** The genuinely non-superuser CREATEROLE administrator used for provisioning. */
const ADMIN_ROLE = "avnadmin_phase2_test";

const providerLogins = [APP_LOGIN_ROLE, MIGRATOR_ROLE, REWRAP_OPERATOR_ROLE];

const HARD = "NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS";

let bootstrap: Pool;

/** Parse a postgres:// URL into connection parameters. */
function parsePgUrl(url: string): {
  host: string;
  port: number;
  user: string;
  password?: string;
} {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 5432),
    user: u.username,
    password: u.password || undefined,
  };
}

const bootstrapParams = bootstrapUrl ? parsePgUrl(bootstrapUrl) : null;

before(async () => {
  if (!provisioned) return;
  // Fail closed before any connection exists: an unapproved bootstrap
  // target must be rejected before CREATE/DROP DATABASE can be reached.
  assertDisposableBootstrapTarget(bootstrapUrl);
  bootstrap = guardedBootstrapPool(bootstrapUrl);
  // Validate and verify the target BEFORE the startup cleanup queries and
  // any attempt to drop databases matching `ponte_p2_%`.
  await verifyBootstrap();

  // Cleanup BEFORE provisioning: drop leftover disposable databases from
  // previous runs (a non-superuser admin that owns a database cannot be
  // dropped while the database exists).
  const leftovers = await bootstrap
    .query(`SELECT datname FROM pg_database WHERE datname LIKE 'ponte_p2_%'`)
    .catch(() => ({ rows: [] as { datname: string }[] }));
  for (const row of leftovers.rows) {
    await verifyBootstrap();
    await bootstrap
      .query(`DROP DATABASE IF EXISTS ${row.datname} WITH (FORCE)`)
      .catch(() => {});
  }

  // Ensure the shared SQL-managed group roles exist with hardened attributes.
  for (const role of SQL_MANAGED_GROUP_ROLES) {
    const exists = await bootstrap
      .query(`SELECT 1 FROM pg_roles WHERE rolname=$1`, [role])
      .then((r) => (r.rowCount ?? 0) > 0)
      .catch(() => false);
    if (exists) {
      await verifyBootstrap();
      await bootstrap
        .query(`ALTER ROLE ${role} NOLOGIN ${HARD}`)
        .catch(() => {});
    } else {
      await verifyBootstrap();
      await bootstrap
        .query(`CREATE ROLE ${role} NOLOGIN ${HARD}`)
        .catch(() => {});
    }
  }

  // Ensure the provider-managed logins exist with the approved attributes.
  const providerSpecs: [string, string][] = [
    [APP_LOGIN_ROLE, `LOGIN INHERIT ${HARD}`],
    [MIGRATOR_ROLE, `LOGIN INHERIT ${HARD}`],
    [REWRAP_OPERATOR_ROLE, `LOGIN NOINHERIT ${HARD}`],
  ];
  for (const [role, attrs] of providerSpecs) {
    const exists = await bootstrap
      .query(`SELECT 1 FROM pg_roles WHERE rolname=$1`, [role])
      .then((r) => (r.rowCount ?? 0) > 0)
      .catch(() => false);
    if (exists) {
      await verifyBootstrap();
      await bootstrap.query(`ALTER ROLE ${role} ${attrs}`).catch(() => {});
    } else {
      await verifyBootstrap();
      await bootstrap.query(`CREATE ROLE ${role} ${attrs}`).catch(() => {});
    }
  }

  // CLEANUP BEFORE provisioning: revoke every membership involving the
  // provider-managed logins in both directions. Prior test runs (e.g. the
  // aiven-phase1 suite) may have left extra memberships on these cluster-wide
  // roles; Phase 2's exact-membership verification fails if `ponte_app_login`
  // does not have exactly one membership (ponte_app). Phase 1 re-grants the
  // approved membership, so revoking all first gives a clean slate.
  for (const role of providerLogins) {
    const ex = await bootstrap
      .query(`SELECT 1 FROM pg_roles WHERE rolname=$1`, [role])
      .then((r) => (r.rowCount ?? 0) > 0)
      .catch(() => false);
    if (!ex) continue;
    const members = await bootstrap
      .query(
        `SELECT am.member::regrole::text AS m FROM pg_auth_members am WHERE am.roleid=$1::regrole`,
        [role],
      )
      .catch(() => ({ rows: [] as { m: string }[] }));
    for (const row of members.rows) {
      await verifyBootstrap();
      await bootstrap
        .query(`REVOKE ${role} FROM ${row.m} CASCADE`)
        .catch(() => {});
    }
    const parents = await bootstrap
      .query(
        `SELECT am.roleid::regrole::text AS p FROM pg_auth_members am WHERE am.member=$1::regrole`,
        [role],
      )
      .catch(() => ({ rows: [] as { p: string }[] }));
    for (const row of parents.rows) {
      await verifyBootstrap();
      await bootstrap
        .query(`REVOKE ${row.p} FROM ${role} CASCADE`)
        .catch(() => {});
    }
  }

  // Create or reset the non-superuser administrator with the exact Aiven
  // avnadmin attributes and grant ADMIN OPTION on the group roles.
  const adminExists = await bootstrap
    .query(`SELECT 1 FROM pg_roles WHERE rolname=$1`, [ADMIN_ROLE])
    .then((r) => (r.rowCount ?? 0) > 0)
    .catch(() => false);
  if (adminExists) {
    await verifyBootstrap();
    await bootstrap
      .query(
        `ALTER ROLE ${ADMIN_ROLE} LOGIN CREATEROLE CREATEDB REPLICATION NOSUPERUSER NOBYPASSRLS`,
      )
      .catch(() => {});
  } else {
    await verifyBootstrap();
    await bootstrap.query(
      `CREATE ROLE ${ADMIN_ROLE} LOGIN CREATEROLE CREATEDB REPLICATION NOSUPERUSER NOBYPASSRLS`,
    );
  }
  // The anchor-submission roles need the same ADMIN OPTION rows: Phase 1's
  // `alter-role:*` and `membership:anchor-*` steps run as this identity.
  // PR-C: the two confirmation roles are touched by the same step families
  // (`alter-role:anchor-confirm*`, `membership:anchor-confirm`).
  for (const role of [
    ...SQL_MANAGED_GROUP_ROLES,
    ANCHOR_TRANSITION_ROLE,
    ANCHOR_OPERATOR_ROLE,
    ANCHOR_CONFIRM_ROLE,
    ANCHOR_CONFIRMER_ROLE,
  ]) {
    await verifyBootstrap();
    await bootstrap
      .query(
        `GRANT ${role} TO ${ADMIN_ROLE} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`,
      )
      .catch(() => {});
  }
  // Round 6: Phase 1 NOINHERIT reconciliation requires the connected
  // non-superuser provisioner to hold ADMIN OPTION on ponte_rewrap_operator.
  // Grant it (with SET FALSE) so Phase 1 can ALTER ROLE
  // ponte_rewrap_operator NOINHERIT.
  await verifyBootstrap();
  await bootstrap
    .query(
      `GRANT ${REWRAP_OPERATOR_ROLE} TO ${ADMIN_ROLE} WITH ADMIN TRUE, SET FALSE`,
    )
    .catch(() => {});
});

after(async () => {
  if (!bootstrap) return;
  // Teardown: remove the test admin and its test-owned dependencies, then
  // restore and verify the shared CI role graph that Phase 1 provisioning
  // creates.
  //
  // The admin holds ADMIN OPTION on every group role and was the grantor
  // for several shared memberships (ponte_owner→ponte_routing_lock,
  // ponte_app_login→ponte_app, ponte_migrator→ponte_owner, etc.). A plain
  // `REVOKE ... CASCADE` would cascade into those shared grants and damage
  // the role graph for subsequent test suites. Instead, revoke in
  // dependency order WITHOUT CASCADE:
  //   1. Revoke every membership where the admin is the grantor. This
  //      removes admin-granted rows (including migration-elevation
  //      self-grants) without cascading into memberships granted by other
  //      grantors (the bootstrap superuser or a prior Phase 1 run).
  //   2. Revoke every remaining membership where the admin is the member.
  //      This removes the admin's own ADMIN OPTION rows granted by the
  //      bootstrap superuser. By this point no admin-grantor rows remain,
  //      so there is nothing to cascade into.
  //   3. Drop the admin's owned objects and the role itself.
  //   4. Re-apply Phase 1 to restore the approved shared role graph.
  //   5. Verify the complete expected membership graph. Any failure to
  //      restore or verify MUST fail the test run — incomplete
  //      shared-fixture restoration is a real defect, not a log line.

  let restorePool: Pool | undefined;
  try {
    // (1a) Revoke every membership where the admin is the grantor. This
    // removes admin-granted rows (e.g. migration-elevation self-grants
    // where the admin granted a role to itself) without cascading into
    // memberships granted by other grantors. Failures here MUST fail the
    // run — silently suppressing a REVOKE error could leave admin-grantor
    // rows behind, which would corrupt the shared role graph.
    const adminGrants = await bootstrap.query(
      `SELECT am.roleid::regrole::text AS role,
              am.member::regrole::text AS member
         FROM pg_auth_members am
         JOIN pg_roles g ON g.oid = am.grantor
        WHERE g.rolname = $1`,
      [ADMIN_ROLE],
    );
    for (const row of adminGrants.rows as {
      role: string;
      member: string;
    }[]) {
      // Non-CASCADE REVOKE: if a dependent grant prevents this revoke,
      // PostgreSQL raises an error and the test fails explicitly.
      await verifyBootstrap();
      await bootstrap.query(
        `REVOKE ${row.role} FROM ${row.member} GRANTED BY ${ADMIN_ROLE}`,
      );
    }
    // Assert that zero rows remain with the admin as grantor. If any
    // dependent grant blocked a REVOKE, it would have thrown above. This
    // check catches any row the loop may have missed.
    const grantorLeftovers = await bootstrap.query(
      `SELECT 1 FROM pg_auth_members am
        JOIN pg_roles g ON g.oid = am.grantor
       WHERE g.rolname = $1`,
      [ADMIN_ROLE],
    );
    assert.equal(
      grantorLeftovers.rowCount,
      0,
      "no membership rows may remain with the test administrator as grantor",
    );

    // (1b) Revoke every remaining membership where the admin is the
    // member. After step (1a), no admin-grantor rows remain, so a plain
    // non-CASCADE revoke is safe — there are no dependent grants left to
    // cascade into. This removes the admin's own ADMIN OPTION rows
    // granted by the bootstrap superuser.
    const adminMembers = await bootstrap.query(
      `SELECT am.roleid::regrole::text AS r FROM pg_auth_members am
        WHERE am.member = $1::regrole`,
      [ADMIN_ROLE],
    );
    for (const row of adminMembers.rows as { r: string }[]) {
      // Non-CASCADE REVOKE: any failure fails the run explicitly.
      await verifyBootstrap();
      await bootstrap.query(`REVOKE ${row.r} FROM ${ADMIN_ROLE}`);
    }
    // Assert that zero memberships remain where the admin is the member
    // before dropping the role. This is the last gate before DROP OWNED.
    const memberLeftovers = await bootstrap.query(
      `SELECT 1 FROM pg_auth_members am
        WHERE am.member = $1::regrole`,
      [ADMIN_ROLE],
    );
    assert.equal(
      memberLeftovers.rowCount,
      0,
      "no membership rows may remain with the test administrator as member",
    );

    // (2) Drop leftover disposable databases, then the admin and its objects.
    // Membership revocation (stage 1) is complete and verified above; the
    // separation between membership cleanup and DROP OWNED is preserved.
    const leftovers = await bootstrap
      .query(`SELECT datname FROM pg_database WHERE datname LIKE 'ponte_p2_%'`)
      .catch(() => ({ rows: [] as { datname: string }[] }));
    for (const row of leftovers.rows) {
      await verifyBootstrap();
      await bootstrap
        .query(`DROP DATABASE IF EXISTS ${row.datname} WITH (FORCE)`)
        .catch(() => {});
    }
    await verifyBootstrap();
    await bootstrap
      .query(`DROP OWNED BY ${ADMIN_ROLE} CASCADE`)
      .catch(() => {});
    await verifyBootstrap();
    await bootstrap.query(`DROP ROLE IF EXISTS ${ADMIN_ROLE}`).catch(() => {});

    // (3) Restore the approved shared role graph by re-applying Phase 1.
    // This recreates the memberships the admin's removals may have
    // affected: ponte_migrator→ponte_owner (INHERIT F, SET T),
    // ponte_app_login→ponte_app (INHERIT T, SET F),
    // ponte_owner→ponte_routing_lock (INHERIT F, SET T), and the database
    // CONNECT grants for provider logins. Phase 1 is idempotent and safe to
    // re-run against the shared CI test database.
    const restored = guardedBootstrapPool(bootstrapUrl);
    restorePool = restored;
    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
      restored.query(sql),
    );
    await provisionDatabasePhase1(restored, {
      allowScratchSchemaCreates: true,
    });

    // (4) Verify the complete expected membership graph.

    // Helper: look up a single membership row by role and member using a
    // catalogue join (never cast a potentially-nonexistent role name to
    // regrole, which would error if the role does not exist).
    const membershipQuery = `
      SELECT am.inherit_option, am.set_option, am.admin_option
        FROM pg_auth_members am
        JOIN pg_roles r ON r.oid = am.roleid
        JOIN pg_roles m ON m.oid = am.member
       WHERE r.rolname = $1 AND m.rolname = $2`;

    // (a) ponte_migrator → ponte_owner: INHERIT FALSE, SET TRUE.
    const migratorRow = await restorePool.query(membershipQuery, [
      OWNER_ROLE,
      MIGRATOR_ROLE,
    ]);
    assert.equal(
      migratorRow.rowCount,
      1,
      "ponte_migrator must have exactly one membership in ponte_owner",
    );
    assert.equal(
      (migratorRow.rows[0] as { inherit_option: boolean }).inherit_option,
      false,
      "ponte_migrator→ponte_owner INHERIT must be false",
    );
    assert.equal(
      (migratorRow.rows[0] as { set_option: boolean }).set_option,
      true,
      "ponte_migrator→ponte_owner SET must be true",
    );

    // (b) ponte_app_login → ponte_app: INHERIT TRUE, SET FALSE.
    const appLoginRow = await restorePool.query(membershipQuery, [
      APP_ROLE,
      APP_LOGIN_ROLE,
    ]);
    assert.equal(
      appLoginRow.rowCount,
      1,
      "ponte_app_login must have exactly one membership in ponte_app",
    );
    assert.equal(
      (appLoginRow.rows[0] as { inherit_option: boolean }).inherit_option,
      true,
      "ponte_app_login→ponte_app INHERIT must be true",
    );
    assert.equal(
      (appLoginRow.rows[0] as { set_option: boolean }).set_option,
      false,
      "ponte_app_login→ponte_app SET must be false",
    );

    // (c) ponte_owner → ponte_routing_lock: INHERIT FALSE, SET TRUE.
    const ownerRow = await restorePool.query(membershipQuery, [
      ROUTING_LOCK_ROLE,
      OWNER_ROLE,
    ]);
    assert.equal(
      ownerRow.rowCount,
      1,
      "ponte_owner must have exactly one membership in ponte_routing_lock",
    );
    assert.equal(
      (ownerRow.rows[0] as { inherit_option: boolean }).inherit_option,
      false,
      "ponte_owner→ponte_routing_lock INHERIT must be false",
    );
    assert.equal(
      (ownerRow.rows[0] as { set_option: boolean }).set_option,
      true,
      "ponte_owner→ponte_routing_lock SET must be true",
    );

    // (d) ponte_dek_rewrap retains its intended leaf invariant: zero
    // memberships in both directions (no parents, no members).
    const dekParents = await restorePool.query(
      `SELECT 1 FROM pg_auth_members am
        JOIN pg_roles r ON r.oid = am.roleid
       WHERE r.rolname = '${DEK_REWRAP_ROLE}'`,
    );
    assert.equal(
      dekParents.rowCount,
      0,
      "ponte_dek_rewrap must have no members (leaf invariant)",
    );
    const dekChildren = await restorePool.query(
      `SELECT 1 FROM pg_auth_members am
        JOIN pg_roles m ON m.oid = am.member
       WHERE m.rolname = '${DEK_REWRAP_ROLE}'`,
    );
    assert.equal(
      dekChildren.rowCount,
      0,
      "ponte_dek_rewrap must have no parents (leaf invariant)",
    );

    // (e) No temporary test-administrator membership survives.
    const adminExists = await restorePool
      .query(`SELECT 1 FROM pg_roles WHERE rolname=$1`, [ADMIN_ROLE])
      .then((r) => r.rowCount ?? 0);
    assert.equal(adminExists, 0, "the test administrator must be deleted");
    // Use a catalogue join (not a regrole cast) to check for membership
    // rows — the role no longer exists, so casting to regrole would fail.
    const adminMembersLeft = await restorePool.query(
      `SELECT 1 FROM pg_auth_members am
        JOIN pg_roles m ON m.oid = am.member
       WHERE m.rolname = $1`,
      [ADMIN_ROLE],
    );
    assert.equal(
      adminMembersLeft.rowCount,
      0,
      "no membership rows for the deleted test administrator",
    );

    // (f) Provider-login CONNECT privileges are present.
    for (const login of providerLogins) {
      const connResult: { rows: { can_connect: boolean }[] } =
        await restorePool.query(
          `SELECT has_database_privilege($1::regrole, current_database(), 'CONNECT') AS can_connect`,
          [login],
        );
      assert.equal(
        (connResult.rows[0] as { can_connect: boolean }).can_connect,
        true,
        `${login} must have CONNECT on the shared test database`,
      );
    }

    // (g) No unexpected memberships survive on managed roles. Enumerate
    // every membership edge where a managed role appears as EITHER the
    // granted role (roleid) OR the member (member), and assert the
    // complete expected graph — not merely the absence of ADMIN OPTION
    // rows. This catches any stray membership in either direction.
    const managedRoles = [
      OWNER_ROLE,
      APP_ROLE,
      ROUTING_LOCK_ROLE,
      DEK_REWRAP_ROLE,
      ANCHOR_TRANSITION_ROLE,
      ANCHOR_OPERATOR_ROLE,
      // PR-C: the confirmation roles join the managed graph — the transfer
      // membership ponte_owner ∈ ponte_anchor_confirm is an approved edge,
      // and the confirmer must remain a leaf.
      ANCHOR_CONFIRM_ROLE,
      ANCHOR_CONFIRMER_ROLE,
    ];
    const groupMemberships = await restorePool.query(
      `SELECT am.roleid::regrole::text AS role,
               am.member::regrole::text AS member,
               am.inherit_option, am.set_option, am.admin_option
         FROM pg_auth_members am
         JOIN pg_roles r ON r.oid = am.roleid
         JOIN pg_roles m ON m.oid = am.member
        WHERE r.rolname = ANY($1::text[])
           OR m.rolname = ANY($1::text[])
        ORDER BY 1, 2`,
      [managedRoles],
    );
    // The approved graph has exactly these edges, all with the managed
    // role as the granted role (roleid). The bidirectional query also
    // returns any edge where a managed role is the member — there should
    // be none beyond the expected list.
    const expectedMemberships = [
      `${OWNER_ROLE}:${MIGRATOR_ROLE}`,
      `${APP_ROLE}:${APP_LOGIN_ROLE}`,
      `${ROUTING_LOCK_ROLE}:${OWNER_ROLE}`,
      `${ANCHOR_TRANSITION_ROLE}:${OWNER_ROLE}`,
      `${ANCHOR_OPERATOR_ROLE}:${OWNER_ROLE}`,
      `${ANCHOR_CONFIRM_ROLE}:${OWNER_ROLE}`,
    ];
    const actualMemberships = (
      groupMemberships.rows as {
        role: string;
        member: string;
      }[]
    ).map((r) => `${r.role}:${r.member}`);
    // No unexpected memberships on managed group roles in either
    // direction.
    assert.deepEqual(
      actualMemberships.sort(),
      expectedMemberships.sort(),
      `managed role graph must match the approved matrix exactly (bidirectional). Got: ${actualMemberships.join(", ")}`,
    );
  } finally {
    await restorePool?.end().catch(() => {});
    await bootstrap.end().catch(() => {});
  }
});

/**
 * Derived-disposable-database policy for this suite: every connection to a
 * database derived from the bootstrap URL must preserve the approved
 * bootstrap authority, carry the `ponte_p2_` test prefix, and authenticate
 * as the bootstrap role — verified server-side (role, actual derived
 * database, exact CI/loopback peer) on the very connection before its
 * first statement.
 */
const DERIVED_DATABASE_POLICY = { databasePrefix: "ponte_p2_" } as const;

/** Creates a fresh disposable database owned by the non-superuser admin. */
async function freshDatabase(
  prefix: string,
): Promise<{ name: string; pool: Pool }> {
  // Re-verify immediately before CREATE/ALTER DATABASE on a dedicated
  // connection: the disposable database and its derived URL both come from
  // the bootstrap URL checked here.
  assertDisposableBootstrapTarget(bootstrapUrl);
  const name = `ponte_p2_${prefix}_${randomUUID().slice(0, 8)}`;
  const admin = await bootstrap!.connect();
  try {
    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
      admin.query(sql),
    );
    await admin.query(`CREATE DATABASE ${name}`);
    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
      admin.query(sql),
    );
    await admin.query(`ALTER DATABASE ${name} OWNER TO ${ADMIN_ROLE}`);
  } finally {
    admin.release();
  }
  // Derive the expected target independently from the bootstrap URL, then
  // verify every physical admin connection's actual role, database and
  // server address before it becomes available to a query.
  const adminIdentityUrl = deriveDisposableDatabaseUrl(
    bootstrapUrl,
    name,
    DERIVED_DATABASE_POLICY,
  );
  const pool = safePool(withPoolIdentityVerification({
    host: bootstrapParams!.host,
    port: bootstrapParams!.port,
    user: ADMIN_ROLE,
    database: name,
    max: 2,
  }, (query) => verifyDisposableBootstrapServer(
    adminIdentityUrl,
    query,
    { expectedRole: ADMIN_ROLE },
  )));
  return { name, pool };
}

async function dropDatabase(name: string): Promise<void> {
  // Re-verify immediately before DROP DATABASE on the guarded connection.
  assertDisposableBootstrapTarget(bootstrapUrl);
  const admin = guardedBootstrapPool(bootstrapUrl, (config) => {
    const pool = safePool(config);
    pool.on("error", () => {});
    return pool;
  });
  try {
    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
      admin.query(sql),
    );
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } finally {
    await admin.end().catch(() => {});
  }
}

/** Runs one statement as the bootstrap superuser against the disposable database. */
async function superuser(pool: Pool, sql: string, values: unknown[] = []) {
  // The disposable pool connects as the non-superuser admin, so a superuser
  // statement (drift injection, catalogue reads) needs a separate connection
  // as the bootstrap superuser to the SAME disposable database.
  const dbname = (await pool.query("SELECT current_database() AS d")).rows[0]
    .d as string;
  // Derived-disposable-database policy: the derived URL must preserve the
  // approved bootstrap authority, carry the `ponte_p2_` prefix and the
  // bootstrap role — refused before the pool factory runs otherwise.
  const client = guardedDerivedBootstrapPool(
    bootstrapUrl,
    dbname,
    DERIVED_DATABASE_POLICY,
    (config) => {
      const derived = new Pool(config);
      derived.on("error", () => {});
      return derived;
    },
  );
  const c = await client.connect();
  try {
    // Identity verified on THIS connection before its first statement:
    // bootstrap role, current_database() == the actual derived database,
    // and the exact discovered CI address (or loopback-only locally).
    await verifyDerivedDisposableDatabase(
      bootstrapUrl,
      dbname,
      (identitySql) => c.query(identitySql),
      DERIVED_DATABASE_POLICY,
    );
    return await c.query(sql, values as never[]);
  } finally {
    c.release();
    await client.end().catch(() => {});
  }
}

/** The full provisioning lifecycle: Phase 1 → migrations → Phase 2. */
async function provisionAll(pool: Pool): Promise<ProvisioningReport> {
  await provisionDatabasePhase1(pool, { allowScratchSchemaCreates: true });
  await applyMigrations(pool);
  return provisionDatabasePhase2(pool, { allowScratchSchemaCreates: true });
}

/** Returns the grantee role names (as text) holding any privilege on a function. */
async function functionGrantees(pool: Pool, fnName: string): Promise<string[]> {
  const result = await superuser(
    pool,
    `SELECT acl.grantee::regrole::text AS grantee
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace,
       LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
      WHERE n.nspname = $1 AND p.proname = $2`,
    [PONTE_SCHEMA, fnName],
  );
  return (result.rows as { grantee: string }[]).map((r) => r.grantee);
}

describe(
  "Phase 2 owner-specific provisioning (non-superuser admin)",
  {
    skip: !provisioned
      ? "PONTE_BOOTSTRAP_DATABASE_URL not set (non-superuser admin required)"
      : false,
  },
  () => {
    test("1. non-superuser migration elevation creates and cleans up the temp self-grant", async () => {
      const { name, pool } = await freshDatabase("elevate");
      try {
        // The connecting identity must be genuinely non-superuser.
        const identity = await pool.query(
          `SELECT current_user AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS sup`,
        );
        assert.equal(identity.rows[0].u, ADMIN_ROLE);
        assert.equal(
          identity.rows[0].sup,
          false,
          "the admin must not be a superuser",
        );

        // Phase 1, then migrations through the real runner. The runner must
        // elevate the non-superuser admin to ponte_owner via a temporary
        // SET-enabled self-grant and clean it up before COMMIT.
        await provisionDatabasePhase1(pool, {
          allowScratchSchemaCreates: true,
        });
        const result = await applyMigrations(pool);
        assert.ok(
          result.applied.includes("008_routing_lock_functions"),
          `migration 008 must run; got ${result.applied.join(", ")}`,
        );
        assert.ok(
          result.applied.includes("010_payment_provider_sandbox"),
          `migration 010 must run; got ${result.applied.join(", ")}`,
        );
        assert.ok(
          result.applied.includes("011_intent_creation_lifecycle"),
          `migration 011 must run; got ${result.applied.join(", ")}`,
        );
        assert.ok(
          result.applied.includes("012_deferred_webhook_outcome"),
          `migration 012 must run; got ${result.applied.join(", ")}`,
        );
        assert.ok(
          result.applied.includes("013_adjustment_observation_identity"),
          `migration 013 must run; got ${result.applied.join(", ")}`,
        );
        assert.ok(
          result.applied.includes("014_planned_intent_expiry"),
          `migration 014 must run; got ${result.applied.join(", ")}`,
        );
        assert.ok(
          result.applied.includes("015_webhook_provider_payment_id"),
          `migration 015 must run; got ${result.applied.join(", ")}`,
        );
        assert.ok(
          result.applied.includes("016_adjustment_observation_ordering"),
          `migration 016 must run; got ${result.applied.join(", ")}`,
        );

        // The temporary SET-enabled self-grant must NOT survive: the admin
        // holds only the ADMIN OPTION membership in ponte_owner (INHERIT FALSE,
        // SET FALSE), not a SET-enabled one.
        const leftover = await superuser(
          pool,
          `SELECT set_option FROM pg_auth_members
          WHERE roleid = '${OWNER_ROLE}'::regrole AND member = $1::regrole`,
          [ADMIN_ROLE],
        );
        const row = leftover.rows[0] as { set_option: boolean } | undefined;
        assert.ok(row, "the admin must retain its ponte_owner membership");
        assert.equal(
          row.set_option,
          false,
          "the runner's temporary SET-enabled self-grant must be removed before COMMIT",
        );

        // The migrated objects are owned by ponte_owner (the elevated identity).
        const owner = await superuser(
          pool,
          `SELECT pg_get_userbyid(proowner)::text AS owner
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = $1 AND p.proname = 'deny_event_mutation'`,
          [PONTE_SCHEMA],
        );
        assert.equal(
          owner.rows[0].owner,
          OWNER_ROLE,
          "migration objects must be owned by ponte_owner",
        );
      } finally {
        await pool.end().catch(() => {});
        await dropDatabase(name);
      }
    });

    test("2. positive ownership transfer for both function-owner roles", async () => {
      const { name, pool } = await freshDatabase("ownership");
      try {
        await provisionAll(pool);

        // Routing-lock functions owned by ponte_routing_lock, SECURITY DEFINER.
        const lock = await superuser(
          pool,
          `SELECT p.proname, pg_get_userbyid(p.proowner)::text AS owner, p.prosecdef AS secdef, p.proconfig AS cfg
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = $1 AND p.proname = ANY($2::text[])
          ORDER BY p.proname`,
          [PONTE_SCHEMA, ROUTING_LOCK_FUNCTIONS.map((f) => f.name)],
        );
        for (const row of lock.rows as {
          proname: string;
          owner: string;
          secdef: boolean;
          cfg: string[] | null;
        }[]) {
          assert.equal(row.owner, ROUTING_LOCK_ROLE, `${row.proname} owner`);
          assert.equal(
            row.secdef,
            true,
            `${row.proname} must be SECURITY DEFINER`,
          );
          assert.deepEqual(
            row.cfg,
            [ROUTING_LOCK_SEARCH_PATH],
            `${row.proname} search_path`,
          );
        }

        // DEK functions owned by ponte_dek_rewrap, SECURITY DEFINER.
        const dek = await superuser(
          pool,
          `SELECT p.proname, pg_get_userbyid(p.proowner)::text AS owner, p.prosecdef AS secdef, p.proconfig AS cfg
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = $1 AND p.proname = ANY($2::text[])
          ORDER BY p.proname`,
          [PONTE_SCHEMA, DEK_WRAPPING_FUNCTIONS.map((f) => f.name)],
        );
        assert.equal(dek.rows.length, 4);
        for (const row of dek.rows as {
          proname: string;
          owner: string;
          secdef: boolean;
          cfg: string[] | null;
        }[]) {
          assert.equal(row.owner, DEK_REWRAP_ROLE, `${row.proname} owner`);
          assert.equal(
            row.secdef,
            true,
            `${row.proname} must be SECURITY DEFINER`,
          );
          assert.deepEqual(
            row.cfg,
            [DEK_WRAPPING_SEARCH_PATH],
            `${row.proname} search_path`,
          );
        }
      } finally {
        await pool.end().catch(() => {});
        await dropDatabase(name);
      }
    });

    test("3. missing SET membership fails the ownership transfer", async () => {
      const { name, pool } = await freshDatabase("noset");
      try {
        await provisionDatabasePhase1(pool, {
          allowScratchSchemaCreates: true,
        });

        // Remove the permanent SET-enabled membership ponte_owner holds in
        // ponte_routing_lock. Migration 008's ALTER FUNCTION OWNER runs as
        // ponte_owner and requires it to SET ROLE to the target. Prior Phase 1
        // runs (by the admin or the bootstrap superuser) may have left
        // multiple membership rows with different grantors, so a DO block
        // revokes every grantor row individually — a plain REVOKE without
        // GRANTED BY does not remove a grant made by a different grantor.
        await superuser(
          pool,
          `DO $$
          DECLARE r record;
          BEGIN
            FOR r IN
              SELECT am.grantor::regrole::text AS g
                FROM pg_auth_members am
               WHERE am.roleid = '${ROUTING_LOCK_ROLE}'::regrole
                 AND am.member = '${OWNER_ROLE}'::regrole
            LOOP
              EXECUTE format('REVOKE ${ROUTING_LOCK_ROLE} FROM ${OWNER_ROLE} GRANTED BY %I CASCADE', r.g);
            END LOOP;
          END $$;`,
        );
        const removed = await superuser(
          pool,
          `SELECT 1 FROM pg_auth_members
          WHERE roleid = '${ROUTING_LOCK_ROLE}'::regrole AND member = '${OWNER_ROLE}'::regrole`,
        );
        assert.equal(
          removed.rowCount,
          0,
          "the SET-enabled membership must be removed",
        );

        // The migration must fail: ponte_owner cannot SET ROLE to ponte_routing_lock.
        await assert.rejects(
          () => applyMigrations(pool),
          (error: unknown) => {
            assert.equal(
              (error as { code?: string }).code,
              "42501",
              `expected 42501 from the missing SET membership, got ${String(error)}`,
            );
            return true;
          },
        );

        // Restore the approved membership for the cluster fixture
        // (grantor = admin) on ONE verified physical connection.
        const adminConn = await verifyAdminCheckout(pool, name);
        try {
          await adminConn.query(
            `GRANT ${ROUTING_LOCK_ROLE} TO ${OWNER_ROLE} WITH INHERIT FALSE, SET TRUE`,
          );
        } finally {
          adminConn.release();
        }
      } finally {
        await pool.end().catch(() => {});
        await dropDatabase(name);
      }
    });

    test("4. missing target schema CREATE fails the ownership transfer", async () => {
      const { name, pool } = await freshDatabase("nocreate");
      try {
        await provisionDatabasePhase1(pool, {
          allowScratchSchemaCreates: true,
        });

        // Directly exercise the ALTER FUNCTION OWNER condition (c): ponte_owner
        // owns a function and holds the SET-enabled membership in the target,
        // but the target does NOT hold CREATE on the schema. The transfer must
        // fail with 42501 — this is exactly what migration 008's temporary
        // CREATE grant is designed to satisfy.
        await superuser(
          pool,
          `CREATE FUNCTION ${PONTE_SCHEMA}.ponte_transfer_probe() RETURNS text
         LANGUAGE plpgsql AS $p$ BEGIN RETURN 'probe'; END $p$`,
        );

        // ponte_routing_lock must NOT have CREATE on the schema here.
        const hasCreate = await superuser(
          pool,
          `SELECT has_schema_privilege('${ROUTING_LOCK_ROLE}', $1::regnamespace, 'CREATE') AS can`,
          [PONTE_SCHEMA],
        );
        assert.equal((hasCreate.rows[0] as { can: boolean }).can, false);

        // Run the transfer as ponte_owner WITHOUT granting temp CREATE.
        const result = await superuser(
          pool,
          `SET LOCAL ROLE ${OWNER_ROLE};
         ALTER FUNCTION ${PONTE_SCHEMA}.ponte_transfer_probe() OWNER TO ${ROUTING_LOCK_ROLE};
         RESET ROLE;`,
        );
        assert.fail(
          `the transfer must fail without target schema CREATE, but succeeded: ${JSON.stringify(result)}`,
        );
      } catch (error) {
        assert.equal(
          (error as { code?: string }).code,
          "42501",
          `expected 42501 permission denied for schema, got ${String(error)}`,
        );
        // The probe function was created outside the failed statement's
        // transaction scope (superuser), so it survives; clean it up.
        await superuser(
          pool,
          `DROP FUNCTION IF EXISTS ${PONTE_SCHEMA}.ponte_transfer_probe()`,
        ).catch(() => {});
      } finally {
        await pool.end().catch(() => {});
        await dropDatabase(name);
      }
    });

    test("5. failed transfer under the wrong role (administrator, not owner)", async () => {
      const { name, pool } = await freshDatabase("wrongrole");
      try {
        await provisionDatabasePhase1(pool, {
          allowScratchSchemaCreates: true,
        });

        // Create a function owned by ponte_owner (via the superuser), then
        // attempt the ownership transfer as the NON-SUPERUSER administrator —
        // which does NOT own the function. This must fail with 42501 `must be
        // owner of function`. (A superuser would bypass the owner check, so
        // the transferring identity must be the non-superuser admin.)
        await superuser(
          pool,
          `CREATE FUNCTION ${PONTE_SCHEMA}.ponte_wrong_role_probe() RETURNS text
         LANGUAGE plpgsql AS $p$ BEGIN RETURN 'probe'; END $p$`,
        );
        await superuser(
          pool,
          `ALTER FUNCTION ${PONTE_SCHEMA}.ponte_wrong_role_probe() OWNER TO ${OWNER_ROLE}`,
        );

        // Grant temp CREATE to the target so the ONLY failure is the wrong
        // transferring identity (the admin is the database owner and holds
        // CREATE WITH GRANT OPTION on public, so it can issue this grant).
        // `adminConn` is the checkout's documented variable name: the
        // scanner binds the helper's verification to it at each awaited
        // invocation (block-scoped, shadowed below where nested).
        const adminConn = await verifyAdminCheckout(pool, name);
        try {
          await adminConn.query(
            `GRANT CREATE ON SCHEMA ${PONTE_SCHEMA} TO ${ROUTING_LOCK_ROLE}`,
          );
        } finally {
          adminConn.release();
        }
        try {
          // The administrator does not own the function → 42501. The
          // mutation runs on the SAME verified physical connection.
          const adminConn = await verifyAdminCheckout(pool, name);
          try {
            await adminConn.query(
              `ALTER FUNCTION ${PONTE_SCHEMA}.ponte_wrong_role_probe() OWNER TO ${ROUTING_LOCK_ROLE};`,
            );
            assert.fail(
              "the transfer as the non-owner must fail, but succeeded",
            );
          } finally {
            adminConn.release();
          }
        } catch (error) {
          assert.equal(
            (error as { code?: string }).code,
            "42501",
            `expected 42501 must be owner of function, got ${String(error)}`,
          );
        } finally {
          // Cleanup path: still one verified physical connection for the
          // revoke, released before the superuser teardown below.
          const adminConn = await verifyAdminCheckout(pool, name);
          try {
            await adminConn
              .query(
                `REVOKE CREATE ON SCHEMA ${PONTE_SCHEMA} FROM ${ROUTING_LOCK_ROLE}`,
              )
              .catch(() => {});
          } finally {
            adminConn.release();
          }
          await superuser(
            pool,
            `DROP FUNCTION IF EXISTS ${PONTE_SCHEMA}.ponte_wrong_role_probe()`,
          ).catch(() => {});
        }
      } finally {
        await pool.end().catch(() => {});
        await dropDatabase(name);
      }
    });

    test("6. temp membership cleanup after a successful transfer", async () => {
      const { name, pool } = await freshDatabase("cleanup");
      try {
        await provisionAll(pool);

        // ponte_dek_rewrap is a leaf: zero members in BOTH directions. The
        // temporary SET-enabled membership migration 009 granted to ponte_owner
        // must have been removed.
        const members = await superuser(
          pool,
          `SELECT am.member::regrole::text AS m, am.set_option, am.inherit_option, am.admin_option
           FROM pg_auth_members am WHERE am.roleid = '${DEK_REWRAP_ROLE}'::regrole`,
        );
        // The only allowed member is the admin's ADMIN OPTION row (if the admin
        // is non-superuser). No SET-enabled row may survive.
        for (const row of members.rows as {
          m: string;
          set_option: boolean;
          inherit_option: boolean;
          admin_option: boolean;
        }[]) {
          assert.ok(
            row.m === ADMIN_ROLE,
            `ponte_dek_rewrap has an unexpected member ${row.m}`,
          );
          assert.equal(
            row.set_option,
            false,
            "no SET-enabled membership may survive",
          );
          assert.equal(
            row.admin_option,
            true,
            "only the admin ADMIN OPTION row is allowed",
          );
        }

        const parents = await superuser(
          pool,
          `SELECT 1 FROM pg_auth_members am WHERE am.member = '${DEK_REWRAP_ROLE}'::regrole`,
        );
        assert.equal(
          parents.rowCount,
          0,
          "ponte_dek_rewrap must have no parent memberships",
        );

        // ponte_owner must not retain a SET-enabled membership in ponte_dek_rewrap.
        const ownerInDek = await superuser(
          pool,
          `SELECT set_option FROM pg_auth_members
          WHERE roleid = '${DEK_REWRAP_ROLE}'::regrole AND member = '${OWNER_ROLE}'::regrole`,
        );
        assert.equal(
          ownerInDek.rowCount,
          0,
          "the temp membership must be fully removed",
        );

        // The runner's temp self-grant in ponte_owner must also be cleaned up.
        const ownerSelf = await superuser(
          pool,
          `SELECT set_option FROM pg_auth_members
          WHERE roleid = '${OWNER_ROLE}'::regrole AND member = $1::regrole`,
          [ADMIN_ROLE],
        );
        const selfRow = ownerSelf.rows[0] as
          { set_option: boolean } | undefined;
        assert.ok(selfRow, "the admin must retain its ponte_owner membership");
        assert.equal(
          selfRow.set_option,
          false,
          "the runner temp self-grant must be cleaned up",
        );
      } finally {
        await pool.end().catch(() => {});
        await dropDatabase(name);
      }
    });

    test("7. temp privilege rollback after a failed migration", async () => {
      const { name, pool } = await freshDatabase("rollback");
      try {
        await provisionDatabasePhase1(pool, {
          allowScratchSchemaCreates: true,
        });

        // Force a failure inside migration 008: a conflicting function makes
        // the CREATE FUNCTION fail (42723). The whole batch is one transaction,
        // so every temporary grant/membership the runner and migrations created
        // must roll back.
        await superuser(
          pool,
          `CREATE FUNCTION ${PONTE_SCHEMA}.ponte_lock_routing_membership(uuid, uuid)
         RETURNS text LANGUAGE plpgsql AS $blocker$ BEGIN RETURN 'blocker'; END $blocker$`,
        );

        await assert.rejects(
          () => applyMigrations(pool),
          (error: unknown) => {
            assert.equal(
              (error as { code?: string }).code,
              "42723",
              `expected 42723 from the blocked CREATE FUNCTION, got ${String(error)}`,
            );
            return true;
          },
        );

        // No temporary CREATE on the schema may survive on either function-owner
        // role.
        for (const role of [ROUTING_LOCK_ROLE, DEK_REWRAP_ROLE]) {
          const create = await superuser(
            pool,
            `SELECT has_schema_privilege($1::regrole, $2::regnamespace, 'CREATE') AS can`,
            [role, PONTE_SCHEMA],
          );
          assert.equal(
            (create.rows[0] as { can: boolean }).can,
            false,
            `${role} must not retain schema CREATE after the rolled-back migration`,
          );
        }

        // No temporary SET-enabled membership in ponte_dek_rewrap may survive.
        const dekMembers = await superuser(
          pool,
          `SELECT am.member::regrole::text AS m, am.set_option
           FROM pg_auth_members am WHERE am.roleid = '${DEK_REWRAP_ROLE}'::regrole`,
        );
        for (const row of dekMembers.rows as {
          m: string;
          set_option: boolean;
        }[]) {
          assert.equal(
            row.set_option,
            false,
            `no SET-enabled membership may survive in ponte_dek_rewrap (member ${row.m})`,
          );
        }

        // The runner's temp self-grant in ponte_owner must be cleaned up.
        const ownerSelf = await superuser(
          pool,
          `SELECT set_option FROM pg_auth_members
          WHERE roleid = '${OWNER_ROLE}'::regrole AND member = $1::regrole`,
          [ADMIN_ROLE],
        );
        const selfRow = ownerSelf.rows[0] as
          { set_option: boolean } | undefined;
        if (selfRow) {
          assert.equal(
            selfRow.set_option,
            false,
            "the runner temp self-grant must be cleaned up",
          );
        }
      } finally {
        await pool.end().catch(() => {});
        await dropDatabase(name);
      }
    });

    test("8. Phase 2 revocation against functions owned by all three roles", async () => {
      const { name, pool } = await freshDatabase("revoke");
      try {
        await provisionAll(pool);

        // Inject drift on functions owned by EACH of the three owner roles:
        //   - ponte_owner-owned trigger function: grant EXECUTE to ponte_app_login
        //   - ponte_routing_lock-owned lock function: grant EXECUTE to ponte_app_login
        //   - ponte_dek_rewrap-owned DEK function: grant EXECUTE to ponte_rewrap_operator
        //     (on the internal validator, which must NOT be re-granted)
        //   - ponte_dek_rewrap-owned worker: grant EXECUTE to ponte_app (unexpected)
        await superuser(
          pool,
          `GRANT EXECUTE ON FUNCTION ${PONTE_SCHEMA}.deny_event_mutation() TO ${APP_LOGIN_ROLE}`,
        );
        await superuser(
          pool,
          `GRANT EXECUTE ON FUNCTION ${PONTE_SCHEMA}.${ROUTING_LOCK_FUNCTIONS[0].name}(${ROUTING_LOCK_FUNCTIONS[0].args}) TO ${APP_LOGIN_ROLE}`,
        );
        await superuser(
          pool,
          `GRANT EXECUTE ON FUNCTION ${PONTE_SCHEMA}.ponte_validate_dek_wrapping_chain(uuid) TO ${REWRAP_OPERATOR_ROLE}`,
        );
        await superuser(
          pool,
          `GRANT EXECUTE ON FUNCTION ${PONTE_SCHEMA}.ponte_get_active_dek_wrapping(uuid) TO ${APP_ROLE}`,
        );

        // Re-run Phase 2. It must repair the drift on every owner-context block.
        await provisionDatabasePhase2(pool, {
          allowScratchSchemaCreates: true,
        });

        // The trigger function no longer grants ponte_app_login.
        const triggerGrantees = await functionGrantees(
          pool,
          "deny_event_mutation",
        );
        assert.ok(
          !triggerGrantees.includes(APP_LOGIN_ROLE),
          "the trigger function must not grant ponte_app_login after Phase 2",
        );

        // The lock function no longer grants ponte_app_login but still grants ponte_app.
        const lockGrantees = await functionGrantees(
          pool,
          ROUTING_LOCK_FUNCTIONS[0].name,
        );
        assert.ok(
          !lockGrantees.includes(APP_LOGIN_ROLE),
          "the lock function must not grant ponte_app_login after Phase 2",
        );
        assert.ok(
          lockGrantees.includes(APP_ROLE),
          "the lock function must still grant ponte_app after Phase 2",
        );

        // The internal validator must NOT grant ponte_rewrap_operator.
        const validatorGrantees = await functionGrantees(
          pool,
          "ponte_validate_dek_wrapping_chain",
        );
        assert.ok(
          !validatorGrantees.includes(REWRAP_OPERATOR_ROLE),
          "the internal validator must not grant ponte_rewrap_operator after Phase 2",
        );

        // The DEK worker no longer grants ponte_app.
        const workerGrantees = await functionGrantees(
          pool,
          "ponte_get_active_dek_wrapping",
        );
        assert.ok(
          !workerGrantees.includes(APP_ROLE),
          "the DEK worker must not grant ponte_app after Phase 2",
        );
      } finally {
        await pool.end().catch(() => {});
        await dropDatabase(name);
      }
    });

    test("9. drift directly assigned to ponte_app_login is repaired", async () => {
      const { name, pool } = await freshDatabase("applogin");
      try {
        await provisionAll(pool);

        // Inject direct table and function drift on ponte_app_login.
        await superuser(
          pool,
          `GRANT SELECT ON ${PONTE_SCHEMA}.businesses TO ${APP_LOGIN_ROLE}`,
        );
        await superuser(
          pool,
          `GRANT EXECUTE ON FUNCTION ${PONTE_SCHEMA}.${ROUTING_LOCK_FUNCTIONS[0].name}(${ROUTING_LOCK_FUNCTIONS[0].args}) TO ${APP_LOGIN_ROLE}`,
        );

        const before = await provisionDatabasePhase2(pool, {
          allowScratchSchemaCreates: true,
        });
        assert.deepEqual(
          before.appLoginDirectPrivileges,
          [],
          "Phase 2 must repair all direct ponte_app_login privileges",
        );
      } finally {
        await pool.end().catch(() => {});
        await dropDatabase(name);
      }
    });

    test("10. exact ACL matrix after a complete Phase 2 execution", async () => {
      const { name, pool } = await freshDatabase("acl");
      try {
        const report = await provisionAll(pool);

        // Lock functions: owner grant + ponte_app EXECUTE, no PUBLIC.
        assert.equal(report.lockFunctions.length, 2);
        for (const fn of report.lockFunctions) {
          assert.equal(fn.owner, ROUTING_LOCK_ROLE);
          assert.equal(fn.securityDefiner, true);
          assert.equal(fn.searchPath, ROUTING_LOCK_SEARCH_PATH);
          assert.equal(fn.publicExecute, false);
          assert.equal(fn.appExecute, true);
        }

        // DEK functions: the exact seven-row ACL matrix.
        assert.equal(report.rewrapFunctions.length, 4);
        const byName = Object.fromEntries(
          report.rewrapFunctions.map((f) => [f.name, f]),
        );
        for (const expected of DEK_WRAPPING_FUNCTIONS) {
          const fn = byName[expected.name];
          assert.ok(fn, `${expected.name} missing from the report`);
          assert.equal(fn.owner, DEK_REWRAP_ROLE);
          assert.equal(fn.securityDefiner, true);
          assert.equal(fn.searchPath, DEK_WRAPPING_SEARCH_PATH);
          assert.equal(fn.publicExecute, false);
        }
        // The three workers grant the operator; the validator does not.
        for (const name2 of [
          "ponte_get_active_dek_wrapping",
          "ponte_get_dek_wrapping_history",
          "ponte_append_dek_wrapping_revision",
        ]) {
          assert.equal(
            byName[name2].operatorExecute,
            true,
            `${name2} must grant the operator`,
          );
          assert.equal(
            byName[name2].appExecute,
            false,
            `${name2} must not grant ponte_app`,
          );
        }
        assert.equal(
          byName["ponte_validate_dek_wrapping_chain"].operatorExecute,
          false,
          "the internal validator must not grant the operator",
        );

        // No PUBLIC EXECUTE on any managed function.
        const publicExec = await superuser(
          pool,
          `SELECT p.proname, has_function_privilege('public', p.oid, 'EXECUTE') AS pub
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = $1
            AND p.proname = ANY($2::text[])
          ORDER BY p.proname`,
          [
            PONTE_SCHEMA,
            [
              ...ROUTING_LOCK_FUNCTIONS.map((f) => f.name),
              ...DEK_WRAPPING_FUNCTIONS.map((f) => f.name),
            ],
          ],
        );
        for (const row of publicExec.rows as {
          proname: string;
          pub: boolean;
        }[]) {
          assert.equal(
            row.pub,
            false,
            `${row.proname} must not grant PUBLIC EXECUTE`,
          );
        }
      } finally {
        await pool.end().catch(() => {});
        await dropDatabase(name);
      }
    });

    test("11. zero temp memberships / no unintended schema CREATE after provisioning", async () => {
      const { name, pool } = await freshDatabase("noleak");
      try {
        await provisionAll(pool);

        // Neither function-owner role holds schema CREATE.
        for (const role of [ROUTING_LOCK_ROLE, DEK_REWRAP_ROLE]) {
          const create = await superuser(
            pool,
            `SELECT has_schema_privilege($1::regrole, $2::regnamespace, 'CREATE') AS can`,
            [role, PONTE_SCHEMA],
          );
          assert.equal(
            (create.rows[0] as { can: boolean }).can,
            false,
            `${role} must not hold schema CREATE after provisioning`,
          );
        }

        // ponte_dek_rewrap: zero members except the admin ADMIN OPTION row,
        // zero parents, no SET-enabled rows.
        const dekMembers = await superuser(
          pool,
          `SELECT am.member::regrole::text AS m, am.set_option, am.admin_option
           FROM pg_auth_members am WHERE am.roleid = '${DEK_REWRAP_ROLE}'::regrole`,
        );
        for (const row of dekMembers.rows as {
          m: string;
          set_option: boolean;
          admin_option: boolean;
        }[]) {
          assert.equal(
            row.set_option,
            false,
            "no SET-enabled membership in ponte_dek_rewrap",
          );
          if (row.m !== ADMIN_ROLE) {
            assert.fail(`ponte_dek_rewrap has unexpected member ${row.m}`);
          }
        }
        const dekParents = await superuser(
          pool,
          `SELECT 1 FROM pg_auth_members am WHERE am.member = '${DEK_REWRAP_ROLE}'::regrole`,
        );
        assert.equal(
          dekParents.rowCount,
          0,
          "ponte_dek_rewrap must be a leaf (no parents)",
        );

        // ponte_rewrap_operator: only the provisioner's own ADMIN OPTION
        // membership is allowed (needed to establish NOINHERIT in Phase 1),
        // zero parents (strict NOINHERIT).
        const opMembers = await superuser(
          pool,
          `SELECT am.member::regrole::text AS m, am.admin_option, am.set_option
           FROM pg_auth_members am WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole`,
        );
        for (const row of opMembers.rows as {
          m: string;
          admin_option: boolean;
          set_option: boolean;
        }[]) {
          assert.equal(
            row.set_option,
            false,
            "no SET-enabled membership in ponte_rewrap_operator",
          );
          if (row.m !== ADMIN_ROLE) {
            assert.fail(`ponte_rewrap_operator has unexpected member ${row.m}`);
          }
        }
        const opParents = await superuser(
          pool,
          `SELECT 1 FROM pg_auth_members am WHERE am.member = '${REWRAP_OPERATOR_ROLE}'::regrole`,
        );
        assert.equal(
          opParents.rowCount,
          0,
          "ponte_rewrap_operator must have no parents",
        );

        // No SET-enabled membership anywhere for the admin in ponte_owner.
        const ownerSelf = await superuser(
          pool,
          `SELECT set_option FROM pg_auth_members
          WHERE roleid = '${OWNER_ROLE}'::regrole AND member = $1::regrole`,
          [ADMIN_ROLE],
        );
        const selfRow = ownerSelf.rows[0] as
          { set_option: boolean } | undefined;
        assert.ok(selfRow, "the admin must retain its ponte_owner membership");
        assert.equal(
          selfRow.set_option,
          false,
          "no SET-enabled self-grant may survive",
        );
      } finally {
        await pool.end().catch(() => {});
        await dropDatabase(name);
      }
    });

    test("12. idempotency across repeated Phase 2 runs", async () => {
      const { name, pool } = await freshDatabase("idem");
      try {
        await provisionDatabasePhase1(pool, {
          allowScratchSchemaCreates: true,
        });
        await applyMigrations(pool);

        const first = await provisionDatabasePhase2(pool, {
          allowScratchSchemaCreates: true,
        });
        const second = await provisionDatabasePhase2(pool, {
          allowScratchSchemaCreates: true,
        });

        // The membership summary must be identical across runs.
        assert.deepEqual(second.memberships, first.memberships);
        assert.deepEqual(
          second.rewrapMemberships,
          first.rewrapMemberships,
          "repeated Phase 2 must not change the rewrap membership graph",
        );
        assert.deepEqual(
          second.routingLockMemberships,
          first.routingLockMemberships,
          "repeated Phase 2 must not change the routing-lock membership graph",
        );

        // The function ACL surfaces must be identical.
        assert.deepEqual(second.lockFunctions, first.lockFunctions);
        assert.deepEqual(second.rewrapFunctions, first.rewrapFunctions);

        // The direct app_login privilege surface stays empty.
        assert.deepEqual(second.appLoginDirectPrivileges, []);

        // The second run applied the same steps.
        assert.deepEqual(second.stepsApplied, first.stepsApplied);
      } finally {
        await pool.end().catch(() => {});
        await dropDatabase(name);
      }
    });
  },
);


// ---------------------------------------------------------------------------
// Round-12 (Issue 1): same-connection verification on a `max: 2` pool.
//
// These tests are OFFLINE: a controlled fake pool with two physical
// connections round-robins every pool-level statement across them, exactly
// like a real `max: 2` pool. They demonstrate why a verification query on
// one physical connection can never authorise a mutation that lands on
// another, and they pin `verifyAdminCheckout`'s same-client behaviour plus
// its release-on-failure cleanup path (a leaked checked-out client would
// block `pool.end()` forever).
// ---------------------------------------------------------------------------

/** One physical connection of the controlled fake pool. */
class FakePhysicalConnection {
  readonly statements: string[] = [];
  identityChecks = 0;
  constructor(
    readonly id: number,
    private readonly role: string = ADMIN_ROLE,
  ) {}
  async query(sql: string): Promise<{
    rows: Record<string, unknown>[];
    rowCount: number;
  }> {
    if (sql.includes("current_user")) {
      this.identityChecks += 1;
      return {
        rows: [
          {
            role: this.role,
            database: "ponte_p2_offline",
            addr: "127.0.0.1",
          },
        ],
        rowCount: 1,
      };
    }
    this.statements.push(sql);
    return { rows: [], rowCount: 0 };
  }
}

/** A `max: 2` pool whose statements round-robin across two connections. */
class FakeAdminPool {
  readonly connections = [
    new FakePhysicalConnection(0),
    new FakePhysicalConnection(1),
  ];
  private cursor = 0;
  checkedOut = 0;
  constructor(role?: string) {
    if (role !== undefined) {
      this.connections = [
        new FakePhysicalConnection(0, role),
        new FakePhysicalConnection(1, role),
      ];
    }
  }
  private next(): FakePhysicalConnection {
    const conn = this.connections[this.cursor % this.connections.length];
    this.cursor += 1;
    return conn;
  }
  async query(sql: string) {
    return this.next().query(sql);
  }
  async connect(): Promise<{
    query: (sql: string) => ReturnType<FakePhysicalConnection["query"]>;
    release: () => void;
  }> {
    const conn = this.next();
    this.checkedOut += 1;
    let released = false;
    return {
      query: (sql: string) => conn.query(sql),
      release: () => {
        if (released) return;
        released = true;
        this.checkedOut -= 1;
      },
    };
  }
}

/** Approved local URL for offline wiring checks (no I/O is ever opened). */
const OFFLINE_ADMIN_URL = "postgres://ponte@localhost:5432/ponte_test";

describe("same-connection admin verification on a max: 2 pool (Round-12)", () => {
  test("a pool-level verification cannot authorise a mutation on another physical connection", async () => {
    const fakePool = new FakeAdminPool();
    // The unsafe pattern: verify THROUGH the pool, then mutate THROUGH
    // the pool. With max: 2 the two statements round-robin onto
    // different physical connections.
    await fakePool.query("SELECT current_user AS role");
    await fakePool.query("GRANT ponte_owner TO ponte_routing_lock");
    const verified = fakePool.connections.filter((c) => c.identityChecks > 0);
    const mutated = fakePool.connections.filter((c) =>
      c.statements.some((sql) => sql.startsWith("GRANT")),
    );
    assert.equal(verified.length, 1, "exactly one connection saw the check");
    assert.equal(mutated.length, 1, "exactly one connection saw the mutation");
    assert.notEqual(
      verified[0],
      mutated[0],
      "the mutation's physical connection was never identity-verified — " +
        "a pool-level check cannot authorise it",
    );
  });

  test("verifyAdminCheckout verifies and mutates on the SAME physical connection", async () => {
    const saved = {
      GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
      PONTE_TEST_DATABASE: process.env.PONTE_TEST_DATABASE,
    };
    try {
      // Activate the documented CI disposable profile so the offline URL
      // passes the derivation gate (no connection is ever opened).
      process.env.GITHUB_ACTIONS = "true";
      process.env.PONTE_TEST_DATABASE = "1";
      const fakePool = new FakeAdminPool();
      const adminConn = await verifyAdminCheckout(
        fakePool as never,
        "ponte_p2_offline",
        OFFLINE_ADMIN_URL,
      );
      try {
        await adminConn.query("GRANT CREATE ON SCHEMA public TO ponte_owner");
      } finally {
        adminConn.release();
      }
      const checked = fakePool.connections.filter(
        (c) => c.identityChecks > 0,
      );
      assert.equal(checked.length, 1, "one connection ran the identity check");
      assert.ok(
        checked[0].statements.some((sql) => sql.startsWith("GRANT")),
        "the mutation must run on the very connection the identity check ran on",
      );
      const otherMutated = fakePool.connections.filter(
        (c) =>
          c !== checked[0] &&
          c.statements.some((sql) => sql.startsWith("GRANT")),
      );
      assert.equal(
        otherMutated.length,
        0,
        "no other physical connection may carry the mutation",
      );
      assert.equal(fakePool.checkedOut, 0, "the client must be released");
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("failure paths release the checkout so pool.end() can never hang", async () => {
    // (a) A rejected derivation happens BEFORE any checkout: nothing to
    // release, nothing leaked.
    await assert.rejects(() =>
      verifyAdminCheckout(
        new FakeAdminPool() as never,
        "ponte_p2_offline",
        undefined,
      ),
    );
    const untouched = new FakeAdminPool();
    assert.equal(untouched.checkedOut, 0);

    // (b) A failed identity check releases the already-checked-out client
    // before the error propagates (the cleanup-path audit).
    const saved = {
      GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
      PONTE_TEST_DATABASE: process.env.PONTE_TEST_DATABASE,
    };
    try {
      process.env.GITHUB_ACTIONS = "true";
      process.env.PONTE_TEST_DATABASE = "1";
      const wrongRolePool = new FakeAdminPool("ponte");
      await assert.rejects(() =>
        verifyAdminCheckout(
          wrongRolePool as never,
          "ponte_p2_offline",
          OFFLINE_ADMIN_URL,
        ),
      );
      assert.equal(
        wrongRolePool.checkedOut,
        0,
        "the failed checkout must release its client",
      );
      // The pool still terminates cleanly — no checked-out client is
      // left to block end().
      await wrongRolePool.connect().then((c) => c.release());
      assert.equal(wrongRolePool.checkedOut, 0);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
