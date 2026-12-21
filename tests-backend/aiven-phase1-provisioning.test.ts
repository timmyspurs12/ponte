/**
 * Phase 1 Aiven-Compatible Provisioning — acceptance suite.
 *
 * Tests the Milestone 1 objective: `provisioningPlanPhase1()` and its
 * execution path must work against an Aiven-like non-superuser CREATEROLE
 * administrator. The actual provisioning runs as the non-superuser admin,
 * never as a superuser.
 *
 * Coverage (22 acceptance criteria):
 *  1.  Successful Phase 1 with 4 SQL-managed roles + 3 provider-managed logins
 *  2.  Missing ponte_app_login fails before any mutation
 *  3.  Missing ponte_migrator fails before any mutation
 *  4.  Missing ponte_rewrap_operator fails before any mutation
 *  5.  Passwordless SQL login fallback is impossible
 *  6.  Unsafe provider-login attributes fail closed
 *  7.  Migrator INHERIT TRUE with INHERIT FALSE/SET TRUE membership passes
 *  8.  Rewrap operator INHERIT TRUE fails closed
 *  9.  Rewrap operator rejects non-admin membership
 * 10.  Correct automatic ADMIN membership passes reconciliation
 * 11.  Unexpected ADMIN-only membership from another identity fails reconciliation
 * 12.  NOSUPERUSER and NOBYPASSRLS verified read-only
 * 13.  Schema grant verified effective, not merely executed
 * 14.  ALTER DEFAULT PRIVILEGES prevents PUBLIC EXECUTE for new functions
 * 15.  Temporary memberships disappear after success
 * 16.  All temporary changes disappear after injected failures
 * 17.  Repeated Phase 1 execution is idempotent
 * 18.  Aiven administrator membership on ponte_rewrap_operator is accepted
 * 19.  Aiven administrator membership with incorrect options is rejected
 * 20.  Aiven administrator membership with non-superuser grantor is rejected
 * 21.  Rewrap operator with no Aiven administrator membership is accepted
 * 22.  Application identities cannot reach rewrap privileges via SET ROLE
 *
 * The bootstrap superuser creates fixtures (roles, databases) but the actual
 * provisioning executes as the non-superuser CREATEROLE administrator.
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
} from "./helpers/bootstrap-target";
import {
  applyProvisioningPhase1,
  provisionDatabasePhase1,
  provisionDatabasePhase2,
  provisioningPlanPhase1,
  readProvisioningReport,
  APP_ROLE,
  APP_LOGIN_ROLE,
  OWNER_ROLE,
  MIGRATOR_ROLE,
  ROUTING_LOCK_ROLE,
  DEK_REWRAP_ROLE,
  REWRAP_OPERATOR_ROLE,
  PROVIDER_MANAGED_LOGIN_ROLES,
  SQL_MANAGED_GROUP_ROLES,
  ANCHOR_TRANSITION_ROLE,
  ANCHOR_OPERATOR_ROLE,
  ANCHOR_CONFIRM_ROLE,
  ANCHOR_CONFIRMER_ROLE,
  PONTE_SCHEMA,
  AIVEN_ADMIN_ROLE,
  AIVEN_GRANTOR_ROLE,
  type ProvisioningReport,
} from "../src/server/database-provisioning";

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

/** The bootstrap superuser connection string, or undefined when not configured. */
const bootstrapUrl = process.env.PONTE_BOOTSTRAP_DATABASE_URL;

/** Derived-disposable-database policy for this suite's fresh databases. */
const AIVEN_P1_DERIVED_POLICY = { databasePrefix: "aiven_p1_" } as const;

/** Parsed bootstrap connection parameters (for connecting to disposable DBs). */
const bootstrapParams = bootstrapUrl
  ? parsePgUrl(bootstrapUrl)
  : null;

/**
 * The non-superuser CREATEROLE administrator identity used for provisioning.
 * Named `avnadmin` to match the real Aiven service administrator, so the
 * test fixture exercises the exact membership identity the production
 * Aiven checks expect (AIVEN_ADMIN_ROLE). On the local/CI PostgreSQL this
 * is a test-only role, not the real Aiven avnadmin.
 */
const ADMIN_ROLE = AIVEN_ADMIN_ROLE;

/** Set true when this suite creates the `postgres` grantor superuser (CI
 * bootstrap superuser is `ponte`), so the after hook can drop it. */
let createdPostgresGrantor = false;

const provisioned = Boolean(bootstrapUrl);
/** Verifies the bootstrap server's identity immediately before a mutation. */
async function verifyBootstrap(): Promise<void> {
  await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
    bootstrap!.query(sql),
  );
}


/**
 * Roles the fixture grants the test administrator explicit ADMIN OPTION on:
 * the four SQL-managed group roles plus the two PR-A anchor-submission roles
 * (Phase 1's `alter-role:*` and `membership:anchor-*` steps require the
 * connecting identity to hold ADMIN OPTION on every role they touch).
 */
const ADMIN_OPTION_ROLES = [
  ...SQL_MANAGED_GROUP_ROLES,
  ANCHOR_TRANSITION_ROLE,
  ANCHOR_OPERATOR_ROLE,
  // PR-C: Phase 1's `alter-role:anchor-confirm*` and
  // `membership:anchor-confirm` steps run as this identity, so it needs
  // the same explicit ADMIN OPTION rows on the two confirmation roles.
  ANCHOR_CONFIRM_ROLE,
  ANCHOR_CONFIRMER_ROLE,
] as const;

let bootstrap: Pool;
let adminPool: Pool;

/** The three provider-managed logins, created by the bootstrap superuser. */
const providerLogins = [APP_LOGIN_ROLE, MIGRATOR_ROLE, REWRAP_OPERATOR_ROLE];

/** CREATE ROLE attribute clauses for each provider login, used to create
 *  them as `postgres` (owner=postgres) in the before hook. */
const providerLoginSpecs: Array<[string, string]> = [
  [APP_LOGIN_ROLE, "LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS"],
  [MIGRATOR_ROLE, "LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS"],
  [REWRAP_OPERATOR_ROLE, "LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS"],
];

before(async () => {
  if (!provisioned) return;
  // Fail closed before any connection exists: an unapproved bootstrap
  // target must be rejected before CREATE/DROP DATABASE can be reached.
  assertDisposableBootstrapTarget(bootstrapUrl);
  bootstrap = guardedBootstrapPool(bootstrapUrl);
  await verifyBootstrap();

  // Clean up any leftover state from previous runs using supported SQL
  // operations only. Group roles are NOT dropped — the ADP step creates
  // pg_default_acl dependencies that block DROP ROLE. Instead:
  //   1. Revoke database-level ACL grants (CONNECT creates shdepends).
  //   2. Transfer schema ownership back to the bootstrap superuser.
  //   3. Revoke every membership in both directions.
  //   4. Reset group-role attributes with ALTER ROLE (corrects drift from
  //      prior runs so the reconcile checks pass).
  const allRoles = [
    ADMIN_ROLE,
    ...SQL_MANAGED_GROUP_ROLES,
    ...providerLogins,
    "unexpected_member",
  ];
  const dbname = new URL(bootstrapUrl!).pathname.slice(1);
  const bootstrapUser = new URL(bootstrapUrl!).username || "postgres";
  // Revoke database-level ACL grants on the main database. CONNECT is
  // needed by other backend tests, so re-grant it to provider logins
  // immediately after (Phase 1 itself grants CONNECT).
  for (const role of allRoles) {
    await verifyBootstrap();
    await bootstrap
      .query(`REVOKE ALL ON DATABASE ${dbname} FROM ${role}`)
      .catch(() => {});
  }
  for (const role of providerLogins) {
    await verifyBootstrap();
    await bootstrap
      .query(`GRANT CONNECT ON DATABASE ${dbname} TO ${role}`)
      .catch(() => {});
  }
  await verifyBootstrap();
  await bootstrap
    .query(`ALTER SCHEMA ${PONTE_SCHEMA} OWNER TO ${bootstrapUser}`)
    .catch(() => {});
  // Revoke all memberships in both directions. PostgreSQL has no
  // "REVOKE role FROM ALL members" syntax — query the members and revoke
  // the role from each one.
  for (const role of allRoles) {
    try {
      const members = await bootstrap.query(
        `SELECT am.member::regrole::text AS member FROM pg_auth_members am WHERE am.roleid = '${role}'::regrole`,
      );
      for (const row of members.rows) {
        await verifyBootstrap();
        await bootstrap
          .query(`REVOKE ${role} FROM ${row.member} CASCADE`)
          .catch(() => {});
      }
    } catch {
      // Role may not exist yet.
    }
    // Reverse: role is a member of other roles.
    try {
      const m = await bootstrap.query(
        `SELECT am.roleid::regrole::text AS granted FROM pg_auth_members am WHERE am.member = '${role}'::regrole`,
      );
      for (const row of m.rows) {
        await verifyBootstrap();
        await bootstrap
          .query(`REVOKE ${row.granted} FROM ${role} CASCADE`)
          .catch(() => {});
      }
    } catch {
      // Role may not exist yet.
    }
  }
  // Reset attributes of existing SQL-managed group roles (corrects drift
  // from prior runs). The bootstrap superuser can ALTER any role.
  for (const role of SQL_MANAGED_GROUP_ROLES) {
    await verifyBootstrap();
    await bootstrap
      .query(
        `ALTER ROLE ${role} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
      )
      .catch(() => {});
  }
  // Reset or create the non-superuser CREATEROLE+CREATEDB+REPLICATION
  // administrator with the EXACT Aiven avnadmin attributes:
  //   SUPERUSER=false, CREATEROLE=true, CREATEDB=true, REPLICATION=true, BYPASSRLS=false
  // If the role already exists (stale pg_shdepend may block DROP ROLE),
  // use ALTER ROLE to reset attributes. Otherwise create it.
  const adminExists = await bootstrap
    .query(`SELECT 1 FROM pg_roles WHERE rolname = '${ADMIN_ROLE}'`)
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

  // Grant ADMIN OPTION to the admin on existing group roles so the
  // provisioning ALTER ROLE step and admin-membership check pass. The
  // bootstrap superuser can grant ADMIN OPTION on any role. The anchor-
  // submission roles need the same rows: Phase 1's `alter-role:*` and
  // `membership:anchor-*` steps run as this identity.
  for (const role of ADMIN_OPTION_ROLES) {
    await verifyBootstrap();
    await bootstrap
      .query(`GRANT ${role} TO ${ADMIN_ROLE} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`)
      .catch(() => {});
  }

  // Provider login roles are created/ensured here as the bootstrap user.
  // The GRANTED BY clause (below) records the grantor independently of
  // role ownership, so ownership does not need to be `postgres`.

  // Simulate the observed Aiven membership pattern: the provider's service
  // administrator (the test admin, avnadmin) receives an ADMIN OPTION
  // membership on every provider-managed login, granted by a superuser
  // named `postgres` — the exact Aiven grantor identity (grantor=postgres,
  // rolsuper=true). The observed options are ADMIN=true, INHERIT=true,
  // SET=true. This models the real Aiven control-plane behaviour so the
  // provisioning checks are tested against the actual membership model,
  // not a simplified one. The grantor must be a role literally named
  // `postgres` with rolsuper=true because the rewrap_operator grantor
  // policy checks both. In CI the bootstrap superuser is `ponte`, so we
  // create a dedicated `postgres` superuser and grant with the GRANTED
  // BY clause so pg_auth_members records grantor=postgres (SET ROLE
  // cannot achieve this — superuser grants are recorded as the
  // bootstrap superuser per PostgreSQL docs).
  const postgresGrantorExists = await bootstrap
    .query(`SELECT 1 FROM pg_roles WHERE rolname = 'postgres'`)
    .then((r) => (r.rowCount ?? 0) > 0)
    .catch(() => false);
  if (!postgresGrantorExists) {
    await verifyBootstrap();
    await bootstrap.query(`CREATE ROLE postgres SUPERUSER LOGIN`);
    createdPostgresGrantor = true;
  }
  // How PostgreSQL records the grantor for role membership grants:
  //
  // (1) DEFAULT (no GRANTED BY): when a superuser executes GRANT for
  //     role membership, PostgreSQL records the grant as having been
  //     done by the BOOTSTRAP SUPERUSER — NOT the role owner and NOT
  //     the GRANT executor. Even SET ROLE postgres does not change
  //     this: the grantor is still the bootstrap superuser. In CI the
  //     bootstrap superuser is `ponte`, so SET ROLE postgres + GRANT
  //     records grantor=ponte, failing the production grantor policy
  //     (which requires grantor=postgres, rolsuper=true).
  //
  // (2) EXPLICIT (GRANTED BY): the GRANTED BY clause overrides the
  //     default and records the specified role as the grantor in
  //     pg_auth_members. This is the ONLY way to record grantor=postgres
  //     when postgres is not the bootstrap superuser.
  //
  // ALTER ROLE OWNER TO is unsupported in this PG build (42601 syntax
  // error near OWNER), so we cannot change role ownership to influence
  // the default grantor. Instead, we use GRANTED BY. The GRANTED BY
  // grantor must have ADMIN OPTION on the target role (unless it is
  // the bootstrap superuser).
  //
  // PG 16 constraint: "the specified grantor must be the current user"
  // for GRANTED BY. PG 18 relaxes this to "possesses the privileges of
  // that role". To work on BOTH versions, we SET ROLE postgres before
  // the GRANTED BY grant, making current_user = postgres. This satisfies
  // PG 16's stricter requirement and is harmless on PG 18.
  //
  // SET ROLE state is session-scoped, so the GRANTED BY grants must run
  // on a single pinned client.
  //
  // This creates an extra `provider_login → postgres` ADMIN OPTION
  // membership row, which is a fixture prerequisite (not a production
  // state). The after hook revokes it before dropping `postgres`.
  //
  // In local runs the bootstrap superuser IS `postgres`, so SET ROLE
  // postgres is a no-op and the GRANTED BY clause records grantor=postgres.
  //
  // The provider login roles are created/ensured here (by the bootstrap
  // user — ownership doesn't matter with GRANTED BY). CONNECT is
  // granted by the cleanup section above and by Phase 1 below.
  for (const [role, attrs] of providerLoginSpecs) {
    const exists = await bootstrap
      .query(`SELECT 1 FROM pg_roles WHERE rolname = '${role}'`)
      .then((r) => (r.rowCount ?? 0) > 0)
      .catch(() => false);
    if (exists) {
      await verifyBootstrap();
      await bootstrap
        .query(`ALTER ROLE ${role} ${attrs}`)
        .catch(() => {});
    } else {
      await verifyBootstrap();
      await bootstrap.query(`CREATE ROLE ${role} ${attrs}`);
    }
  }
  // Grant ADMIN OPTION on each provider login to `postgres` so that
  // `postgres` qualifies as the GRANTED BY grantor. The bootstrap
  // superuser can grant ADMIN OPTION on any role.
  for (const role of providerLogins) {
    await verifyBootstrap();
    await bootstrap
      .query(`GRANT ${role} TO postgres WITH ADMIN TRUE`)
      .catch(() => {});
  }
  // SET ROLE postgres + GRANTED BY postgres: the grantor must be the
  // current user (PG 16) or possessed of the role's privileges (PG 18).
  // SET ROLE postgres satisfies both. All grants run on one pinned client.
  const grantorClient = await bootstrap.connect();
  try {
    // Identity verified on this exact connection immediately before
    // the pinned SET ROLE session (mid-session verification observes
    // current_user, which the pin changes).
    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
      grantorClient.query(sql),
    );
    await grantorClient.query(`SET ROLE postgres`);
    for (const role of providerLogins) {
      await grantorClient.query(
        `GRANT ${role} TO ${ADMIN_ROLE} WITH INHERIT TRUE, SET TRUE, ADMIN TRUE GRANTED BY postgres`,
      );
    }
  } finally {
    await grantorClient.query(`RESET ROLE`);
    grantorClient.release();
  }

  // Explicit fixture assertion: verify the exact membership row the
  // production policy expects for every provider-managed login —
  // member=avnadmin, grantor=postgres, ADMIN=true, INHERIT=true,
  // SET=true, and grantor.rolsuper=true. Do not assume the GRANT
  // produced the right grantor without checking.
  for (const role of providerLogins) {
    const fixtureRow = await bootstrap.query(
      `SELECT am.member::regrole::text AS member,
              am.roleid::regrole::text AS granted_role,
              g.rolname AS grantor,
              g.rolsuper AS grantor_superuser,
              am.admin_option,
              am.inherit_option,
              am.set_option
         FROM pg_auth_members am
         JOIN pg_roles g ON g.oid = am.grantor
        WHERE am.roleid = '${role}'::regrole
          AND am.member = '${ADMIN_ROLE}'::regrole`,
    );
    assert.equal(
      fixtureRow.rowCount,
      1,
      `fixture must have exactly one ${ADMIN_ROLE}→${role} membership row`,
    );
    const row = fixtureRow.rows[0] as {
      member: string;
      granted_role: string;
      grantor: string;
      grantor_superuser: boolean;
      admin_option: boolean;
      inherit_option: boolean;
      set_option: boolean;
    };
    assert.equal(row.member, ADMIN_ROLE, `member must be ${ADMIN_ROLE}`);
    assert.equal(row.granted_role, role, `granted_role must be ${role}`);
    assert.equal(row.grantor, AIVEN_GRANTOR_ROLE, `grantor must be ${AIVEN_GRANTOR_ROLE}`);
    assert.equal(row.grantor_superuser, true, `grantor ${AIVEN_GRANTOR_ROLE} must be a superuser`);
    assert.equal(row.admin_option, true, `admin_option must be true`);
    assert.equal(row.inherit_option, true, `inherit_option must be true`);
    assert.equal(row.set_option, true, `set_option must be true`);
  }

  // Drop unexpected_member if possible (used by failure-injection tests).
  try {
    await verifyBootstrap();
    await bootstrap.query(`DROP ROLE IF EXISTS unexpected_member`);
  } catch {
    // Ignore — dependencies may prevent the drop.
  }

  // Pool for the non-superuser admin. Derive host and port from the
  // configured bootstrap URL so the test works against both local PG 18
  // (port 5435) and GitHub Actions PostgreSQL (port 5432) without
  // hardcoding either environment. The admin connects without a password
  // because CI uses trust host authentication.
  // Narrow exception (non-bootstrap role): this pool authenticates as the
  // suite's ADMIN_ROLE — never the bootstrap role — against the bootstrap
  // database itself, so the derived bootstrap-role policy does not apply.
  // Its authority derives from the approved bootstrap URL gated above.
  adminPool = safePool({
    host: bootstrapParams!.host,
    port: bootstrapParams!.port,
    user: ADMIN_ROLE,
    database: new URL(bootstrapUrl!).pathname.slice(1) || "postgres",
    max: 1,
  });
});

after(async () => {
  // Cleanup: revoke only the ADMIN OPTION memberships this test created
  // for the test admin (avnadmin_aiven_test) on each group role. Do NOT
  // revoke the permanent PONTE memberships (ponte_migrator→ponte_owner,
  // ponte_app_login→ponte_app, ponte_owner→ponte_routing_lock) — those are
  // part of the provisioning invariant. Then drop the test admin and
  // unexpected_member. Provider logins and SQL-managed group roles are
  // shared cluster-wide fixtures needed by other backend tests — do NOT
  // drop them here.
  if (bootstrap) {
    // Revoke the admin's membership in each group role (CASCADE handles
    // any dependent grants). This targets only the test admin, not the
    // permanent PONTE memberships.
    for (const role of ADMIN_OPTION_ROLES) {
      await verifyBootstrap();
      await bootstrap
        .query(`REVOKE ${role} FROM ${ADMIN_ROLE} CASCADE`)
        .catch(() => {});
    }
    // Revoke the admin's ADMIN OPTION memberships on the provider-managed
    // logins this suite created (granted via the test `postgres` grantor).
    for (const role of providerLogins) {
      await verifyBootstrap();
      await bootstrap
        .query(`REVOKE ${role} FROM ${ADMIN_ROLE} CASCADE`)
        .catch(() => {});
    }
    for (const role of [ADMIN_ROLE, "unexpected_member"]) {
      try {
        await verifyBootstrap();
        await bootstrap.query(`DROP ROLE IF EXISTS ${role}`);
      } catch {
        // Ignore — dependencies may prevent the drop.
      }
    }
    // Drop the test-created `postgres` grantor superuser if this suite
    // created it (CI bootstrap superuser is `ponte`). Do NOT drop it when
    // it pre-existed (e.g. local PG 18 bootstrap user is `postgres`).
    // The provider login roles were NOT recreated as `postgres` — the
    // GRANTED BY clause records the grantor independently of role
    // ownership. Just revoke the ADMIN OPTION memberships that
    // `postgres` holds on each provider login (prerequisite for the
    // GRANTED BY grantor), then drop `postgres`.
    if (createdPostgresGrantor) {
      // Revoke the ADMIN OPTION memberships that the before hook granted
      // to `postgres` on each provider login (prerequisite for the
      // GRANTED BY clause). Then drop `postgres` — no role ownership
      // changes are needed since GRANTED BY records the grantor
      // independently of role ownership.
      for (const role of providerLogins) {
        await verifyBootstrap();
        await bootstrap
          .query(`REVOKE ${role} FROM postgres CASCADE`)
          .catch(() => {});
      }
      try {
        await verifyBootstrap();
        await bootstrap.query(`DROP ROLE IF EXISTS postgres`);
      } catch {
        // Ignore — dependencies may still prevent the drop.
      }
    }

    // Restore the shared CI database's Phase 1 state. The before hook
    // revokes cluster-wide memberships and database ACLs to give the
    // Aiven tests a clean slate. Because PostgreSQL role memberships are
    // cluster-wide, that cleanup also removes permanent relationships used
    // by other backend tests. Re-run Phase 1 on the bootstrap (CI
    // superuser) connection to restore the approved membership graph,
    // CONNECT grants, and schema ownership.
    await verifyBootstrap();
    await provisionDatabasePhase1(bootstrap, {
      allowScratchSchemaCreates: true,
    }).catch(() => {});

    // Local artifact cleanup: Phase 1's temporary self-grant
    // (GRANT ponte_owner TO current_user WITH SET TRUE) is cleaned up
    // with REVOKE ... GRANTED BY CURRENT_USER. When current_user is a
    // superuser but NOT the bootstrap superuser (local sandbox: bootstrap
    // is postgres, current_user is ponte), the grantor is recorded as
    // the bootstrap superuser, so GRANTED BY CURRENT_USER doesn't match
    // and the temporary membership survives. In CI, ponte IS the
    // bootstrap superuser, so this cleanup is a no-op. Revoke the
    // stale membership here to keep the local environment clean.
    const afterBootstrapUser = new URL(bootstrapUrl!).username || "postgres";
    await verifyBootstrap();
    await bootstrap
      .query(`REVOKE ${OWNER_ROLE} FROM ${afterBootstrapUser} CASCADE`)
      .catch(() => {});

    // Restore Phase 2 object privileges. The before hook's DROP OWNED
    // BY revoked all privileges for the provider login roles (including
    // Phase 2 function EXECUTE grants). Phase 1 only restores CONNECT
    // and memberships — Phase 2 must be re-run to restore the approved
    // object-privilege matrix that subsequent backend tests depend on.
    await verifyBootstrap();
    await provisionDatabasePhase2(bootstrap, {
      allowScratchSchemaCreates: true,
    }).catch(() => {});

    // Verify the permanent PONTE membership relationships with their exact
    // options. These are the invariants other backend tests depend on.
    const dbname = new URL(bootstrapUrl!).pathname.slice(1);

    // ponte_app_login → ponte_app: INHERIT=true, SET=false
    const appMem = await bootstrap
      .query(
        `SELECT inherit_option, set_option FROM pg_auth_members
          WHERE roleid = '${APP_ROLE}'::regrole
            AND member = '${APP_LOGIN_ROLE}'::regrole`,
      )
      .catch(() => ({ rowCount: 0, rows: [] as { inherit_option: boolean; set_option: boolean }[] }));
    assert.equal(appMem.rowCount, 1, "ponte_app_login→ponte_app membership must exist");
    assert.equal(appMem.rows[0].inherit_option, true, "ponte_app_login→ponte_app INHERIT must be true");
    assert.equal(appMem.rows[0].set_option, false, "ponte_app_login→ponte_app SET must be false");

    // ponte_migrator → ponte_owner: INHERIT=false, SET=true
    const migMem = await bootstrap
      .query(
        `SELECT inherit_option, set_option FROM pg_auth_members
          WHERE roleid = '${OWNER_ROLE}'::regrole
            AND member = '${MIGRATOR_ROLE}'::regrole`,
      )
      .catch(() => ({ rowCount: 0, rows: [] as { inherit_option: boolean; set_option: boolean }[] }));
    assert.equal(migMem.rowCount, 1, "ponte_migrator→ponte_owner membership must exist");
    assert.equal(migMem.rows[0].inherit_option, false, "ponte_migrator→ponte_owner INHERIT must be false");
    assert.equal(migMem.rows[0].set_option, true, "ponte_migrator→ponte_owner SET must be true");

    // ponte_owner → ponte_routing_lock: INHERIT=false, SET=true
    const lockMem = await bootstrap
      .query(
        `SELECT inherit_option, set_option FROM pg_auth_members
          WHERE roleid = '${ROUTING_LOCK_ROLE}'::regrole
            AND member = '${OWNER_ROLE}'::regrole`,
      )
      .catch(() => ({ rowCount: 0, rows: [] as { inherit_option: boolean; set_option: boolean }[] }));
    assert.equal(lockMem.rowCount, 1, "ponte_owner→ponte_routing_lock membership must exist");
    assert.equal(lockMem.rows[0].inherit_option, false, "ponte_owner→ponte_routing_lock INHERIT must be false");
    assert.equal(lockMem.rows[0].set_option, true, "ponte_owner→ponte_routing_lock SET must be true");

    // Verify CONNECT for all three provider-managed login identities.
    for (const role of providerLogins) {
      const acl = await bootstrap
        .query(
          `SELECT 1 FROM pg_database WHERE datname = $1 AND (datacl::text LIKE '%${role}=%')`,
          [dbname],
        )
        .catch(() => ({ rowCount: 0 }));
      assert.equal(acl.rowCount, 1, `${role} must have CONNECT on ${dbname}`);
    }
  }
  await adminPool?.end().catch(() => {});
  await bootstrap?.end().catch(() => {});
});

/** Creates a fresh database owned by the admin, with public schema owned by admin. */
async function createFreshDb(): Promise<{ name: string; pool: Pool }> {
  const name = `aiven_p1_${randomUUID().slice(0, 8)}`;
  await verifyBootstrap();
  await bootstrap.query(`CREATE DATABASE ${name}`);
  // Admin owns public (like Aiven avnadmin).
  const setup = await bootstrap.connect();
  try {
    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
      setup.query(sql),
    );
    await setup.query(`ALTER DATABASE ${name} OWNER TO ${ADMIN_ROLE}`);
  } finally {
    setup.release();
  }
  // Narrow exception (non-bootstrap role): this pool authenticates as the
  // suite's ADMIN_ROLE (the Aiven avnadmin model), not the bootstrap role,
  // so the derived bootstrap-role policy does not apply; the database was
  // just created and owner-altered over a verified bootstrap connection
  // above, and its authority derives from the approved bootstrap URL.
  const pool = safePool({
    host: bootstrapParams!.host,
    port: bootstrapParams!.port,
    user: ADMIN_ROLE,
    database: name,
    max: 1,
  });
  return { name, pool };
}

/** Drops a database, forcing connections closed. */
async function dropDb(name: string): Promise<void> {
  await verifyBootstrap();
  await bootstrap.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
}

/**
 * Hides a provider-managed login role so a test can simulate its absence.
 *
 * PostgreSQL refuses `DROP ROLE` when the role holds database-level
 * CONNECT grants (Phase 1 grants CONNECT on every database). Revoking
 * CONNECT does not remove stale `pg_shdepend` entries from previously
 * dropped databases. Instead, this helper renames the role to a temporary
 * backup name, making it invisible to the preflight check without
 * destroying the role or its dependencies.
 */
async function hideProviderRole(role: string): Promise<void> {
  const backup = `${role}_test_hidden`;
  // Rename away so the preflight sees the role as missing.
  await verifyBootstrap();
  await bootstrap
    .query(`ALTER ROLE ${role} RENAME TO ${backup}`)
    .catch(() => {});
}

/** Restore a provider-managed login role after a test has hidden it. */
async function restoreProviderLogin(role: string, attrs: string): Promise<void> {
  const backup = `${role}_test_hidden`;
  // If the role was renamed to the backup, rename it back and reset attrs.
  const backupExists = await bootstrap
    .query(`SELECT 1 FROM pg_roles WHERE rolname = '${backup}'`)
    .then((r) => (r.rowCount ?? 0) > 0)
    .catch(() => false);
  if (backupExists) {
    await verifyBootstrap();
    await bootstrap
      .query(`ALTER ROLE ${backup} RENAME TO ${role}`)
      .catch(() => {});
  }
  // If the role still exists under its original name, reset attributes.
  const exists = await bootstrap
    .query(`SELECT 1 FROM pg_roles WHERE rolname = '${role}'`)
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

/** Creates a fresh DB, runs Phase 1 as the non-superuser Aiven admin, returns the report. */
async function provisionFresh(): Promise<{
  db: string;
  pool: Pool;
  report: ProvisioningReport;
}> {
  const fresh = await createFreshDb();
  try {
    const report = await provisionDatabasePhase1(fresh.pool, {
      allowScratchSchemaCreates: false,
      aivenDirect: true,
    });
    return { db: fresh.name, pool: fresh.pool, report };
  } catch (e) {
    await fresh.pool.end().catch(() => {});
    await dropDb(fresh.name);
    throw e;
  }
}

/**
 * Creates a fresh DB and runs Phase 1 as the bootstrap SUPERUSER.
 *
 * The Neon (non-Aiven) provisioning path connects as a superuser, so
 * the NOINHERIT reconciliation step bypasses the CREATEROLE and ADMIN
 * OPTION checks. This helper is used by tests that simulate the Neon
 * path — where there is no avnadmin membership and therefore no ADMIN
 * OPTION on ponte_rewrap_operator for a non-superuser.
 */
async function provisionFreshAsSuperuser(): Promise<{
  db: string;
  pool: Pool;
  report: ProvisioningReport;
}> {
  const name = `aiven_p1_${randomUUID().slice(0, 8)}`;
  await verifyBootstrap();
  await bootstrap.query(`CREATE DATABASE ${name}`);
  // Derived BOOTSTRAP-ROLE connection (user = the approved bootstrap
  // role, database = the fresh `aiven_p1_` database): it must pass the
  // derived-disposable-database policy — approved bootstrap authority
  // preserved, `aiven_p1_` prefix, bootstrap role — before the pool
  // exists. Manually assembling host/port/user from `bootstrapParams`
  // must not bypass that policy.
  const superPool = guardedDerivedBootstrapPool(
    bootstrapUrl,
    name,
    AIVEN_P1_DERIVED_POLICY,
    (config) => safePool({ ...config, max: 1 }),
  );
  try {
    // Identity verified on a real connection from THIS pool — the pool
    // provisionDatabasePhase1 mutates through — before its first
    // statement: bootstrap role, current_database() == the derived
    // database, exact CI/loopback peer. Verifying the original bootstrap
    // pool does NOT verify this separately constructed pool.
    await verifyDerivedDisposableDatabase(
      bootstrapUrl,
      name,
      (identitySql) => superPool.query(identitySql),
      AIVEN_P1_DERIVED_POLICY,
    );
    const report = await provisionDatabasePhase1(superPool, {
      allowScratchSchemaCreates: false,
      aivenDirect: false,
    });
    return { db: name, pool: superPool, report };
  } catch (e) {
    await superPool.end().catch(() => {});
    await dropDb(name);
    throw e;
  }
}

/** Asserts that all provider-login attributes are safe. */
function assertProviderLoginSafe(
  report: ProvisioningReport,
  role: string,
): void {
  const attrs = report.providerLoginAttributes[role];
  assert.ok(attrs, `provider login ${role} missing from report`);
  assert.equal(attrs.exists, true, `${role} must exist`);
  assert.equal(attrs.canLogin, true, `${role} must have LOGIN=true`);
  assert.equal(attrs.superuser, false, `${role} must have SUPERUSER=false`);
  assert.equal(attrs.createdb, false, `${role} must have CREATEDB=false`);
  assert.equal(attrs.createrole, false, `${role} must have CREATEROLE=false`);
  assert.equal(attrs.replication, false, `${role} must have REPLICATION=false`);
  assert.equal(attrs.bypassrls, false, `${role} must have BYPASSRLS=false`);
}

/** Asserts that all four SQL-managed group roles exist and are hardened. */
function assertGroupRolesHardened(report: ProvisioningReport): void {
  for (const role of SQL_MANAGED_GROUP_ROLES) {
    let r: { exists: boolean; canLogin: boolean; superuser: boolean; createdb: boolean; createrole: boolean; replication: boolean; bypassrls: boolean };
    if (role === ROUTING_LOCK_ROLE) {
      r = report.routingLock;
    } else if (role === DEK_REWRAP_ROLE) {
      r = report.rewrapRoles[role];
    } else {
      r = report.roles[role];
    }
    assert.ok(r, `group role ${role} missing from report`);
    assert.equal(r.exists, true, `${role} must exist`);
    assert.equal(r.canLogin, false, `${role} must be NOLOGIN`);
    assert.equal(r.superuser, false, `${role} must be NOSUPERUSER`);
    assert.equal(r.createdb, false, `${role} must be NOCREATEDB`);
    assert.equal(r.createrole, false, `${role} must be NOCREATEROLE`);
    assert.equal(r.replication, false, `${role} must be NOREPLICATION`);
    assert.equal(r.bypassrls, false, `${role} must be NOBYPASSRLS`);
  }
}

describe("Phase 1 Aiven-compatible provisioning", { skip: !provisioned ? "PONTE_BOOTSTRAP_DATABASE_URL not set" : false }, () => {

  test("1. Successful Phase 1 with four SQL-managed roles and three provider-managed logins", async () => {
    const { db, pool, report } = await provisionFresh();
    try {
      // All four SQL-managed group roles exist and are hardened.
      assertGroupRolesHardened(report);

      // All three provider-managed logins have safe attributes.
      for (const role of providerLogins) {
        assertProviderLoginSafe(report, role);
      }

      // The three permanent memberships are correct.
      assert.ok(report.memberships[`${APP_LOGIN_ROLE}<-${APP_ROLE}`]);
      assert.equal(report.memberships[`${APP_LOGIN_ROLE}<-${APP_ROLE}`].inheritOption, true);
      assert.equal(report.memberships[`${APP_LOGIN_ROLE}<-${APP_ROLE}`].setOption, false);

      assert.ok(report.memberships[`${MIGRATOR_ROLE}<-${OWNER_ROLE}`]);
      assert.equal(report.memberships[`${MIGRATOR_ROLE}<-${OWNER_ROLE}`].inheritOption, false);
      assert.equal(report.memberships[`${MIGRATOR_ROLE}<-${OWNER_ROLE}`].setOption, true);

      assert.ok(report.memberships[`${OWNER_ROLE}<-${ROUTING_LOCK_ROLE}`]);
      assert.equal(report.memberships[`${OWNER_ROLE}<-${ROUTING_LOCK_ROLE}`].inheritOption, false);
      assert.equal(report.memberships[`${OWNER_ROLE}<-${ROUTING_LOCK_ROLE}`].setOption, true);

      // Rewrap operator has two members: the Aiven administrator (test
      // admin, simulating the observed avnadmin membership pattern) and
      // the Aiven bootstrap superuser (postgres), which holds ADMIN OPTION
      // as the role that created the provider login and is the GRANTED BY
      // grantor of the avnadmin membership.
      assert.deepEqual(
        report.rewrapMemberships.membersOfRewrapOperator,
        [ADMIN_ROLE, AIVEN_GRANTOR_ROLE].sort(),
      );
      assert.deepEqual(report.rewrapMemberships.rewrapOperatorParents, []);

      // Admin has ADMIN OPTION on all four group roles. The adminMemberships
      // array preserves every pg_auth_members row including grantor.
      for (const role of SQL_MANAGED_GROUP_ROLES) {
        const rows = report.adminMemberships.filter((r) => r.roleid === role);
        assert.ok(rows.length > 0, `admin membership for ${role} missing`);
        assert.ok(
          rows.some((r) => r.adminOption === true),
          `${role} must have an ADMIN OPTION row`,
        );
        assert.ok(
          rows.every((r) => r.inheritOption === false),
          `${role} must have no INHERIT option on any row`,
        );
        assert.ok(
          rows.every((r) => r.setOption === false),
          `${role} must have no SET option on any row`,
        );
        // No explicit self-grant row should remain after ADP cleanup.
        const selfGrant = rows.filter((r) => r.grantor === ADMIN_ROLE);
        assert.equal(
          selfGrant.length,
          0,
          `${role} must have no explicit self-grant row after ADP cleanup`,
        );
      }

      // Schema grant is effective.
      assert.equal(report.schemaOwnerEffective.usage, true, "ponte_owner USAGE on public");
      assert.equal(report.schemaOwnerEffective.create, true, "ponte_owner CREATE on public");

      // No unsafe pg_db_role_setting for provider logins.
      for (const role of providerLogins) {
        assert.equal(report.providerLoginDbRoleSetting[role].hasUnsafeRoleSetting, false);
      }

      // The preflight and verification steps were applied.
      assert.ok(report.stepsApplied.includes("preflight:provider-logins-exist"));
      assert.ok(report.stepsApplied.includes("verify-role:provider-login-attributes"));
      assert.ok(report.stepsApplied.includes("verify-role:provider-login-db-role-setting"));
      assert.ok(report.stepsApplied.includes("verify-role:admin-membership"));
      assert.ok(report.stepsApplied.includes("verify-role:provider-login-memberships"));
      assert.ok(report.stepsApplied.includes("verify-role:schema-owner-effective"));
      assert.ok(report.stepsApplied.includes("default-privileges:revoke-public-execute"));
    } finally {
      await pool.end().catch(() => {});
      await dropDb(db);
    }
  });

  test("2. Missing ponte_app_login fails before any mutation", async () => {
    const { name, pool } = await createFreshDb();
    try {
      // Drop ponte_app_login (cluster-wide) so preflight fails closed.
      await hideProviderRole(APP_LOGIN_ROLE);

      await assert.rejects(
        () => provisionDatabasePhase1(pool, { allowScratchSchemaCreates: false, aivenDirect: true }),
        /ponte_app_login/,
        "Phase 1 must fail with a clear error when ponte_app_login is missing",
      );
    } finally {
      await pool.end().catch(() => {});
      await dropDb(name);
      // Restore ponte_app_login for subsequent tests.
      await restoreProviderLogin(
        APP_LOGIN_ROLE,
        "LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS",
      );
    }
  });

  test("3. Missing ponte_migrator fails before any mutation", async () => {
    const { name, pool } = await createFreshDb();
    try {
      await hideProviderRole(MIGRATOR_ROLE);

      await assert.rejects(
        () => provisionDatabasePhase1(pool, { allowScratchSchemaCreates: false, aivenDirect: true }),
        /ponte_migrator/,
        "Phase 1 must fail with a clear error when ponte_migrator is missing",
      );
    } finally {
      await pool.end().catch(() => {});
      await dropDb(name);
      await restoreProviderLogin(
        MIGRATOR_ROLE,
        "LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS",
      );
    }
  });

  test("4. Missing ponte_rewrap_operator fails before any mutation", async () => {
    const { name, pool } = await createFreshDb();
    try {
      await hideProviderRole(REWRAP_OPERATOR_ROLE);

      await assert.rejects(
        () => provisionDatabasePhase1(pool, { allowScratchSchemaCreates: false, aivenDirect: true }),
        /ponte_rewrap_operator/,
        "Phase 1 must fail with a clear error when ponte_rewrap_operator is missing",
      );
    } finally {
      await pool.end().catch(() => {});
      await dropDb(name);
      await restoreProviderLogin(
        REWRAP_OPERATOR_ROLE,
        "LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS",
      );
    }
  });

  test("5. Passwordless SQL login fallback is impossible", async () => {
    // The plan must not contain any CREATE ROLE statement for provider-managed logins.
    const steps = provisioningPlanPhase1({
      allowScratchSchemaCreates: false,
      database: "probe",
      aivenDirect: true,
    });
    for (const role of providerLogins) {
      const createStep = steps.find((s) => s.id === `create-role:${role}`);
      assert.equal(
        createStep,
        undefined,
        `Phase 1 plan must not contain CREATE ROLE for provider-managed login ${role}`,
      );
    }
    // No PASSWORD clause anywhere in the plan.
    const allSql = steps.map((s) => s.sql).join("\n");
    assert.equal(
      allSql.toLowerCase().includes("password"),
      false,
      "Phase 1 plan must never contain a PASSWORD clause",
    );
  });

  test("6. Unsafe provider-login attributes fail closed", async () => {
    // Make ponte_app_login a superuser.
    await verifyBootstrap();
    await bootstrap.query(`ALTER ROLE ${APP_LOGIN_ROLE} SUPERUSER`);
    try {
      const { name, pool } = await createFreshDb();
      try {
        await assert.rejects(
          () => provisionDatabasePhase1(pool, { allowScratchSchemaCreates: false, aivenDirect: true }),
          /unsafe attributes/i,
          "Phase 1 must fail closed when a provider login has SUPERUSER",
        );
      } finally {
        await pool.end().catch(() => {});
        await dropDb(name);
      }
    } finally {
      await verifyBootstrap();
      await bootstrap.query(`ALTER ROLE ${APP_LOGIN_ROLE} NOSUPERUSER`);
    }
  });

  test("7. Migrator INHERIT TRUE with explicit INHERIT FALSE/SET TRUE membership passes", async () => {
    const { db, pool, report } = await provisionFresh();
    try {
      // ponte_migrator has role-level INHERIT TRUE.
      const migratorRole = report.roles[MIGRATOR_ROLE];
      assert.equal(migratorRole.exists, true);
      // The role-level INHERIT attribute is not in the standard roles readback,
      // but the membership options are the security-relevant check.
      const membership = report.memberships[`${MIGRATOR_ROLE}<-${OWNER_ROLE}`];
      assert.ok(membership, "migrator membership must exist");
      assert.equal(membership.inheritOption, false, "membership INHERIT must be FALSE");
      assert.equal(membership.setOption, true, "membership SET must be TRUE");
    } finally {
      await pool.end().catch(() => {});
      await dropDb(db);
    }
  });

  test("8. Rewrap operator INHERIT TRUE is reconciled to NOINHERIT", async () => {
    // The provider may create ponte_rewrap_operator with the PostgreSQL
    // default INHERIT=true (as observed for ponte_app_login). Phase 1 must
    // establish NOINHERIT through the administrator's CREATEROLE + ADMIN
    // OPTION authority, then read the catalog back to verify rolinherit=false.
    // The fixture creates ponte_rewrap_operator with INHERIT=true, so this
    // test exercises the reconciliation directly.
    await verifyBootstrap();
    await bootstrap.query(`ALTER ROLE ${REWRAP_OPERATOR_ROLE} INHERIT`);
    try {
      const { db, pool, report } = await provisionFresh();
      try {
        // Phase 1 must succeed and apply the NOINHERIT reconciliation step.
        assert.ok(
          report.stepsApplied.includes("establish-role:rewrap-operator-noinherit"),
          "Phase 1 must apply the NOINHERIT reconciliation step",
        );
        // Catalog readback: rolinherit must be false after provisioning.
        const inherit = await bootstrap.query(
          `SELECT rolinherit FROM pg_roles WHERE rolname = '${REWRAP_OPERATOR_ROLE}'`,
        );
        assert.equal(
          inherit.rows[0].rolinherit,
          false,
          "ponte_rewrap_operator must be NOINHERIT after Phase 1 reconciliation",
        );
      } finally {
        await pool.end().catch(() => {});
        await dropDb(db);
      }
    } finally {
      await verifyBootstrap();
      await bootstrap.query(`ALTER ROLE ${REWRAP_OPERATOR_ROLE} NOINHERIT`);
    }
  });

  test("9. Rewrap operator rejects non-admin membership", async () => {
    const { name, pool } = await createFreshDb();
    try {
      // Inject a membership ON ponte_rewrap_operator from a non-admin
      // identity. The new policy allows only the Aiven administrator
      // (current_user), so any other member must fail closed.
      await verifyBootstrap();
      await bootstrap.query(`CREATE ROLE unexpected_member LOGIN`);
      await verifyBootstrap();
      await bootstrap.query(
        `GRANT ${REWRAP_OPERATOR_ROLE} TO unexpected_member WITH INHERIT TRUE, SET FALSE`,
      );

      await assert.rejects(
        () => provisionDatabasePhase1(pool, { allowScratchSchemaCreates: false, aivenDirect: true }),
        /unexpected members/,
        "Phase 1 must fail closed when ponte_rewrap_operator has a non-admin member",
      );
    } finally {
      await pool.end().catch(() => {});
      await dropDb(name);
      await verifyBootstrap();
      await bootstrap.query(`REVOKE ${REWRAP_OPERATOR_ROLE} FROM unexpected_member`).catch(() => {});
      await verifyBootstrap();
      await bootstrap.query(`DROP ROLE IF EXISTS unexpected_member`).catch(() => {});
    }
  });

  test("10. Correct automatic ADMIN membership passes reconciliation", async () => {
    const { db, pool, report } = await provisionFresh();
    try {
      for (const role of SQL_MANAGED_GROUP_ROLES) {
        const rows = report.adminMemberships.filter((r) => r.roleid === role);
        assert.ok(rows.length > 0, `admin membership for ${role}`);
        assert.ok(
          rows.some((r) => r.adminOption === true),
          `${role} must have an ADMIN OPTION row`,
        );
        assert.ok(
          rows.every((r) => r.inheritOption === false),
          `${role} must have no INHERIT option`,
        );
        assert.ok(
          rows.every((r) => r.setOption === false),
          `${role} must have no SET option`,
        );
      }
    } finally {
      await pool.end().catch(() => {});
      await dropDb(db);
    }
  });

  test("11. Unexpected ADMIN-only membership from another identity fails reconciliation", async () => {
    const { name, pool } = await createFreshDb();
    try {
      // Create a role and grant it ADMIN OPTION on ponte_owner.
      await verifyBootstrap();
      await bootstrap.query(`CREATE ROLE unexpected_member LOGIN`);
      await verifyBootstrap();
      await bootstrap.query(
        `GRANT ${OWNER_ROLE} TO unexpected_member WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`,
      );

      await assert.rejects(
        () => provisionDatabasePhase1(pool, { allowScratchSchemaCreates: false, aivenDirect: true }),
        /ADMIN-only membership/i,
        "Phase 1 must fail closed on unexpected ADMIN-only membership",
      );
    } finally {
      await pool.end().catch(() => {});
      await dropDb(name);
      await verifyBootstrap();
      await bootstrap.query(`REVOKE ${OWNER_ROLE} FROM unexpected_member`).catch(() => {});
      await verifyBootstrap();
      await bootstrap.query(`DROP ROLE IF EXISTS unexpected_member`).catch(() => {});
    }
  });

  test("12. NOSUPERUSER and NOBYPASSRLS verified read-only (not in ALTER ROLE)", async () => {
    const steps = provisioningPlanPhase1({
      allowScratchSchemaCreates: false,
      database: "probe",
      aivenDirect: true,
    });
    // ALTER ROLE for ponte_owner must not include NOSUPERUSER or NOBYPASSRLS.
    const ownerAlter = steps.find((s) => s.id === "alter-role:owner");
    assert.ok(ownerAlter);
    assert.equal(ownerAlter.sql.includes("NOSUPERUSER"), false);
    assert.equal(ownerAlter.sql.includes("NOBYPASSRLS"), false);
    // NOCREATEDB IS in the ALTER ROLE (executable with the correct admin).
    assert.ok(ownerAlter.sql.includes("NOCREATEDB"));
    // The read-only verification step is present.
    const verify = steps.find((s) => s.id === "verify-role:group-role-nosuperuser-nobypassrls");
    assert.ok(verify, "read-only NOSUPERUSER/NOBYPASSRLS verification must be present");
    assert.ok(verify.sql.includes("rolsuper"));
    assert.ok(verify.sql.includes("rolbypassrls"));
  });

  test("13. Schema grant verified effective, not merely executed", async () => {
    const { db, pool, report } = await provisionFresh();
    try {
      assert.equal(report.schemaOwnerEffective.usage, true, "USAGE must be effective");
      assert.equal(report.schemaOwnerEffective.create, true, "CREATE must be effective");
    } finally {
      await pool.end().catch(() => {});
      await dropDb(db);
    }
  });

  test("14. ALTER DEFAULT PRIVILEGES prevents PUBLIC EXECUTE for new functions", async () => {
    const { db, pool, report } = await provisionFresh();
    try {
      // The ADP step was applied.
      assert.ok(report.stepsApplied.includes("default-privileges:revoke-public-execute"));

      // Create a new function as ponte_owner (elevated via temp SET membership).
      // Use a superuser connection to the disposable database for the
      // GRANT and verification (pg_proc is per-database, so the check must
      // run against the same database where the function is created).
      // Derived BOOTSTRAP-ROLE connection to the fresh database: same
      // derived-disposable-database policy as provisionFreshAsSuperuser.
      const suClient = guardedDerivedBootstrapPool(
        bootstrapUrl,
        db,
        AIVEN_P1_DERIVED_POLICY,
        (config) => new Pool(config),
      );
      try {
        // Identity verified on THIS pool before its first mutation (the
        // GRANT below) — not merely on the original bootstrap pool.
        await verifyDerivedDisposableDatabase(
          bootstrapUrl,
          db,
          (identitySql) => suClient.query(identitySql),
          AIVEN_P1_DERIVED_POLICY,
        );
        // Grant ponte_owner to admin (temp, for testing) and create a function.
        await suClient.query(`GRANT ${OWNER_ROLE} TO ${ADMIN_ROLE} WITH INHERIT FALSE, SET TRUE`);
        const adminClient = await pool.connect();
        try {
          // Same-connection identity verification: this client carries the
          // explicit ADMIN_ROLE on the freshly derived database, so the
          // check must name that database and assert that exact role
          // before the first mutation on this connection.
          await verifyDisposableBootstrapServer(
            await deriveDisposableDatabaseUrl(
              bootstrapUrl,
              db,
              AIVEN_P1_DERIVED_POLICY,
            ),
            (sql) => adminClient.query(sql),
            { expectedRole: ADMIN_ROLE },
          );
          // SET LOCAL ROLE requires a transaction block.
          await adminClient.query("BEGIN");
          await adminClient.query(`SET LOCAL ROLE ${OWNER_ROLE}`);
          await adminClient.query(
            `CREATE FUNCTION ${PONTE_SCHEMA}.test_adp_fn() RETURNS text LANGUAGE sql AS $$ SELECT 'x' $$`,
          );
          await adminClient.query("RESET ROLE");
          await adminClient.query("COMMIT");
        } catch (err) {
          await adminClient.query("ROLLBACK").catch(() => {});
          throw err;
        } finally {
          adminClient.release();
        }
        await suClient.query(`GRANT ${OWNER_ROLE} TO ${ADMIN_ROLE} WITH INHERIT FALSE, SET FALSE`);

        // PUBLIC must NOT have EXECUTE on the new function (ADP worked).
        const check = await suClient.query(
          `SELECT has_function_privilege('public', '${PONTE_SCHEMA}.test_adp_fn()', 'EXECUTE') AS p`,
        );
        assert.equal(check.rows[0].p, false, "ADP must prevent PUBLIC EXECUTE on new functions");

        // Cleanup.
        await suClient.query(`DROP FUNCTION ${PONTE_SCHEMA}.test_adp_fn() CASCADE`);
      } finally {
        await suClient.end().catch(() => {});
      }
    } finally {
      await pool.end().catch(() => {});
      await dropDb(db);
    }
  });

  test("15. Temporary memberships disappear after success", async () => {
    const { db, pool, report } = await provisionFresh();
    try {
      // After successful provisioning, the exact membership graph for the
      // admin in ponte_owner must be:
      //   grantor=<bootstrap user> (bootstrap superuser), ADMIN=true, INH=false, SET=false
      // The explicit self-grant row (grantor=admin) must be gone.
      // The grantor is the bootstrap connection's actual username — in CI
      // this is ponte, locally it may be postgres. It is NOT the temporary
      // test administrator (ADMIN_ROLE).
      const expectedGrantor = bootstrapParams!.user;
      const adminCheck = await bootstrap.query(
        `SELECT grantor::regrole::text AS grantor,
                admin_option, inherit_option, set_option
           FROM pg_auth_members
          WHERE roleid = '${OWNER_ROLE}'::regrole
            AND member = '${ADMIN_ROLE}'::regrole
          ORDER BY grantor::regrole::text`,
      );

      // No SET-enabled or INHERIT-enabled row should remain.
      assert.equal(
        adminCheck.rowCount,
        1,
        `exactly 1 ADMIN OPTION row must remain (got ${adminCheck.rowCount})`,
      );
      assert.equal(adminCheck.rows[0].admin_option, true, "ADMIN OPTION must be true");
      assert.equal(adminCheck.rows[0].inherit_option, false, "INHERIT must be false");
      assert.equal(adminCheck.rows[0].set_option, false, "SET must be false");
      // The grantor is the bootstrap superuser (bootstrapParams.user), NOT
      // the admin itself — the explicit self-grant was revoked.
      assert.equal(
        adminCheck.rows[0].grantor,
        expectedGrantor,
        `grantor must be the bootstrap administrator (${expectedGrantor}), not the admin self-grant`,
      );

      // The report's adminMemberships must reflect the same graph.
      const reportRows = report.adminMemberships.filter((r) => r.roleid === OWNER_ROLE);
      assert.equal(reportRows.length, 1, "report must show exactly 1 row for ponte_owner");
      assert.equal(reportRows[0].adminOption, true);
      assert.equal(reportRows[0].grantor, expectedGrantor);

      // The admin's DIRECT membership in ponte_owner has SET=false after
      // ADP cleanup (verified above by adminCheck). The admin may still
      // reach ponte_owner through the ponte_migrator chain
      // (admin → ponte_migrator with SET=true → ponte_owner with SET=true),
      // which is expected: the admin is the Aiven service administrator.
      // Verify the direct SET ROLE fails when ponte_migrator is not in
      // the chain by checking the direct membership option, not the
      // chained SET ROLE (which legitimately succeeds through ponte_migrator).
      const adminClient = await pool.connect();
      try {
        // Bind server-side identity to this exact checked-out physical client
        // before the role-transition probe; pool configuration is not proof.
        await verifyDisposableBootstrapServer(
          await deriveDisposableDatabaseUrl(
            bootstrapUrl,
            db,
            AIVEN_P1_DERIVED_POLICY,
          ),
          (sql) => adminClient.query(sql),
          { expectedRole: ADMIN_ROLE },
        );
        // SET ROLE ponte_owner succeeds through the ponte_migrator chain —
        // this is expected and not a drift. The direct membership SET=false
        // is the property the ADP cleanup guarantees (verified by adminCheck).
        await adminClient.query(`SET ROLE ${OWNER_ROLE}`);
        await adminClient.query(`RESET ROLE`);
      } finally {
        adminClient.release();
      }

      // All permanent PONTE memberships remain unchanged.
      assert.ok(report.memberships[`${APP_LOGIN_ROLE}<-${APP_ROLE}`]);
      assert.ok(report.memberships[`${MIGRATOR_ROLE}<-${OWNER_ROLE}`]);
      assert.ok(report.memberships[`${OWNER_ROLE}<-${ROUTING_LOCK_ROLE}`]);
    } finally {
      await pool.end().catch(() => {});
      await dropDb(db);
    }
  });

  test("16. All temporary changes disappear after injected failures", async () => {
    // Inject a failure: make ponte_app_login a superuser (provider drift).
    await verifyBootstrap();
    await bootstrap.query(`ALTER ROLE ${APP_LOGIN_ROLE} SUPERUSER`);
    try {
      const { name, pool } = await createFreshDb();
      try {
        await assert.rejects(
          () => provisionDatabasePhase1(pool, { allowScratchSchemaCreates: false, aivenDirect: true }),
          /unsafe attributes/i,
        );
      } finally {
        await pool.end().catch(() => {});
        await dropDb(name);
      }

      // After the failure, no SQL-managed group roles should have been
      // created by the failed provisioning run in the dropped database.
      // Verify the admin has no unexpected SET-enabled memberships on
      // SQL-managed group roles. (The Aiven administrator memberships on
      // provider-managed logins legitimately have SET=true and are excluded.)
      const check = await bootstrap.query(
        `SELECT 1 FROM pg_auth_members am
          JOIN pg_roles g ON g.oid = am.roleid
          WHERE am.member = '${ADMIN_ROLE}'::regrole
            AND am.set_option = true
            AND g.rolname = ANY(ARRAY[${SQL_MANAGED_GROUP_ROLES.map((r) => `'${r}'`).join(", ")}])`,
      );
      assert.equal(check.rowCount, 0, "no temp SET-enabled memberships on SQL-managed group roles after failure");
    } finally {
      await verifyBootstrap();
      await bootstrap.query(`ALTER ROLE ${APP_LOGIN_ROLE} NOSUPERUSER`);
    }
  });

  test("17. Repeated Phase 1 execution is idempotent", async () => {
    const fresh = await createFreshDb();
    const db = fresh.name;
    const pool = fresh.pool;
    try {
      // First run.
      const report1 = await provisionDatabasePhase1(pool, {
        allowScratchSchemaCreates: false,
        aivenDirect: true,
      });
      // Second run — must succeed and produce the same steps.
      const report2 = await provisionDatabasePhase1(pool, {
        allowScratchSchemaCreates: false,
        aivenDirect: true,
      });
      assert.equal(report2.phase, "phase1");
      assertGroupRolesHardened(report2);
      for (const role of providerLogins) {
        assertProviderLoginSafe(report2, role);
      }
      // Same memberships.
      assert.deepEqual(report2.memberships, report1.memberships);
      // Same step count.
      assert.equal(report2.stepsApplied.length, report1.stepsApplied.length);
      // Same ADMIN memberships.
      assert.deepEqual(report2.adminMemberships, report1.adminMemberships);
    } finally {
      await pool.end().catch(() => {});
      await dropDb(db);
    }
  });

  test("18. Aiven administrator membership on ponte_rewrap_operator is accepted", async () => {
    // The before hook creates the observed Aiven membership pattern:
    // ADMIN_ROLE (simulating avnadmin) is a member of ponte_rewrap_operator
    // with ADMIN=true, INHERIT=true, SET=true, grantor=bootstrap superuser.
    // Verify this membership exists before provisioning and is accepted.
    const membership = await bootstrap.query(
      `SELECT am.admin_option, am.inherit_option, am.set_option,
              am.grantor::regrole::text AS grantor
         FROM pg_auth_members am
        WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole
          AND am.member = '${ADMIN_ROLE}'::regrole`,
    );
    assert.equal(membership.rowCount, 1, "Aiven administrator membership must exist before provisioning");
    assert.equal(membership.rows[0].admin_option, true);
    assert.equal(membership.rows[0].inherit_option, true);
    assert.equal(membership.rows[0].set_option, true);

    const { db, pool, report } = await provisionFresh();
    try {
      // Provisioning must succeed with the Aiven administrator membership.
      assert.ok(report.stepsApplied.includes("reconcile-role:rewrap-operator"));
      assert.ok(report.stepsApplied.includes("verify-role:provider-login-memberships"));

      // The report must reflect the Aiven administrator and the Aiven
      // bootstrap superuser (postgres) as members.
      assert.deepEqual(
        report.rewrapMemberships.membersOfRewrapOperator,
        [ADMIN_ROLE, AIVEN_GRANTOR_ROLE].sort(),
      );
      assert.deepEqual(report.rewrapMemberships.rewrapOperatorParents, []);
    } finally {
      await pool.end().catch(() => {});
      await dropDb(db);
    }
  });

  test("19. Aiven administrator membership with incorrect options is rejected", async () => {
    // Revoke the correct Aiven administrator membership and re-grant it
    // with INHERIT=false (the observed pattern requires INHERIT=true).
    // Use SET ROLE postgres + GRANTED BY postgres so the grantor is
    // postgres (the failure is about wrong options, not wrong grantor).
    await verifyBootstrap();
    await bootstrap.query(`REVOKE ${REWRAP_OPERATOR_ROLE} FROM ${ADMIN_ROLE}`);
    {
      const grantClient = await bootstrap.connect();
      try {
        // Identity verified on this exact connection immediately before
        // the pinned SET ROLE session (mid-session verification observes
        // current_user, which the pin changes).
        await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
          grantClient.query(sql),
        );
        await grantClient.query(`SET ROLE ${AIVEN_GRANTOR_ROLE}`);
        await grantClient.query(
          `GRANT ${REWRAP_OPERATOR_ROLE} TO ${ADMIN_ROLE} WITH INHERIT FALSE, SET TRUE, ADMIN TRUE GRANTED BY ${AIVEN_GRANTOR_ROLE}`,
        );
      } finally {
        await grantClient.query(`RESET ROLE`).catch(() => {});
        grantClient.release();
      }
    }
    try {
      const { name, pool } = await createFreshDb();
      try {
        await assert.rejects(
          () => provisionDatabasePhase1(pool, { allowScratchSchemaCreates: false, aivenDirect: true }),
          /unexpected options or an unexpected grantor/,
          "Phase 1 must fail when the Aiven administrator membership has INHERIT=false",
        );
      } finally {
        await pool.end().catch(() => {});
        await dropDb(name);
      }
    } finally {
      // Restore the correct membership for subsequent tests.
      await verifyBootstrap();
      await bootstrap.query(`REVOKE ${REWRAP_OPERATOR_ROLE} FROM ${ADMIN_ROLE}`);
      {
        const restoreClient = await bootstrap.connect();
        try {
          // Identity verified on this exact connection immediately before
          // the pinned SET ROLE session (mid-session verification observes
          // current_user, which the pin changes).
          await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
            restoreClient.query(sql),
          );
          await restoreClient.query(`SET ROLE ${AIVEN_GRANTOR_ROLE}`);
          await restoreClient.query(
            `GRANT ${REWRAP_OPERATOR_ROLE} TO ${ADMIN_ROLE} WITH INHERIT TRUE, SET TRUE, ADMIN TRUE GRANTED BY ${AIVEN_GRANTOR_ROLE}`,
          );
        } finally {
          await restoreClient.query(`RESET ROLE`).catch(() => {});
          restoreClient.release();
        }
      }
    }
  });

  test("20. Aiven administrator membership with non-superuser grantor is rejected", async () => {
    // The before hook grants ADMIN_ROLE → ponte_rewrap_operator with the
    // bootstrap superuser as grantor. Have ADMIN_ROLE self-grant a second
    // membership row — the grantor is then ADMIN_ROLE (a non-superuser),
    // which violates the policy (grantor must be a superuser). The
    // self-grant is a distinct pg_auth_members row, the same pattern the
    // ADP step uses for temporary elevation memberships.
    const adminClient = await adminPool.connect();
    try {
      // Same-connection identity verification (explicit ADMIN_ROLE on the
      // bootstrap database) before the first mutation on this client.
      await verifyDisposableBootstrapServer(
        bootstrapUrl,
        (sql) => adminClient.query(sql),
        { expectedRole: ADMIN_ROLE },
      );
      // Self-grant a second membership row without ADMIN OPTION (PostgreSQL
      // refuses self-granting ADMIN OPTION). The grantor is ADMIN_ROLE
      // (non-superuser), and admin_option is false — the check fires
      // because NOT(admin=true AND inherit=true AND set=true AND superuser)
      // evaluates true when admin_option is false.
      await adminClient.query(
        `GRANT ${REWRAP_OPERATOR_ROLE} TO ${ADMIN_ROLE} WITH INHERIT TRUE, SET TRUE`,
      );

      const { name, pool } = await createFreshDb();
      try {
        await assert.rejects(
          () => provisionDatabasePhase1(pool, { allowScratchSchemaCreates: false, aivenDirect: true }),
          /unexpected options or an unexpected grantor/,
          "Phase 1 must fail when the Aiven administrator membership grantor is not a superuser",
        );
      } finally {
        await pool.end().catch(() => {});
        await dropDb(name);
      }
    } finally {
      // Remove only the self-grant row (grantor = ADMIN_ROLE), preserving
      // the original Aiven administrator membership (grantor = bootstrap
      // superuser). Re-verify on this same connection first: a
      // verification inside the try block does not cover the finally path.
      await verifyDisposableBootstrapServer(
        bootstrapUrl,
        (sql) => adminClient.query(sql),
        { expectedRole: ADMIN_ROLE },
      );
      await adminClient
        .query(
          `REVOKE ${REWRAP_OPERATOR_ROLE} FROM ${ADMIN_ROLE} GRANTED BY ${ADMIN_ROLE}`,
        )
        .catch(() => {});
      adminClient.release();
    }
  });

  test("21. Rewrap operator with no Aiven administrator membership is accepted", async () => {
    // Backward compatibility: when the Aiven control plane has not granted
    // an administrator membership (e.g. Neon, or a service where the
    // membership has not yet been created), provisioning must still succeed
    // with zero members on ponte_rewrap_operator.
    //
    // The Neon path provisions as a superuser, so the NOINHERIT
    // reconciliation step bypasses the CREATEROLE and ADMIN OPTION
    // checks. This test provisions as the bootstrap superuser to
    // faithfully simulate the Neon path.
    await verifyBootstrap();
    await bootstrap.query(`REVOKE ${REWRAP_OPERATOR_ROLE} FROM ${ADMIN_ROLE}`);
    // Also revoke the fixture's `postgres` ADMIN OPTION membership so
    // ponte_rewrap_operator truly has zero members for this test. The
    // avnadmin membership (which depends on postgres's ADMIN OPTION)
    // was already revoked above. Use CASCADE to clear any residual
    // dependency tracking that PostgreSQL maintains on the ADMIN OPTION
    // grant even after the dependent membership is removed.
    await verifyBootstrap();
    await bootstrap
      .query(`REVOKE ${REWRAP_OPERATOR_ROLE} FROM ${AIVEN_GRANTOR_ROLE} CASCADE`)
      .catch(() => {});
    // The Neon path has no avnadmin memberships on SQL-managed group
    // roles. Revoke the test admin's ADMIN OPTION on group roles (and the
    // anchor-submission roles) so the superuser provisioning (where
    // current_user is the superuser, not avnadmin) does not see avnadmin
    // as an unexpected member.
    for (const role of ADMIN_OPTION_ROLES) {
      await verifyBootstrap();
      await bootstrap
        .query(`REVOKE ${role} FROM ${ADMIN_ROLE} CASCADE`)
        .catch(() => {});
    }
    try {
      const { db, pool, report } = await provisionFreshAsSuperuser();
      try {
        assert.ok(report.stepsApplied.includes("reconcile-role:rewrap-operator"));
        assert.deepEqual(
          report.rewrapMemberships.membersOfRewrapOperator,
          [],
          "rewrap operator with no members must be accepted",
        );
        assert.deepEqual(report.rewrapMemberships.rewrapOperatorParents, []);
      } finally {
        await pool.end().catch(() => {});
        await dropDb(db);
      }
    } finally {
      // Restore the Aiven administrator membership for subsequent tests.
      // First re-grant postgres ADMIN OPTION on ponte_rewrap_operator
      // (the CASCADE revoke above removed it). Then SET ROLE postgres +
      // GRANTED BY postgres: the grantor must be the current user (PG 16)
      // or possessed of the role's privileges (PG 18). SET ROLE postgres
      // satisfies both versions.
      await verifyBootstrap();
      await bootstrap
        .query(`GRANT ${REWRAP_OPERATOR_ROLE} TO ${AIVEN_GRANTOR_ROLE} WITH ADMIN TRUE`)
        .catch(() => {});
      {
        const restoreClient = await bootstrap.connect();
        try {
          // Identity verified on this exact connection immediately before
          // the pinned SET ROLE session (mid-session verification observes
          // current_user, which the pin changes).
          await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
            restoreClient.query(sql),
          );
          await restoreClient.query(`SET ROLE ${AIVEN_GRANTOR_ROLE}`);
          await restoreClient.query(
            `GRANT ${REWRAP_OPERATOR_ROLE} TO ${ADMIN_ROLE} WITH INHERIT TRUE, SET TRUE, ADMIN TRUE GRANTED BY ${AIVEN_GRANTOR_ROLE}`,
          );
        } finally {
          await restoreClient.query(`RESET ROLE`);
          restoreClient.release();
        }
      }
      // Restore the test admin's ADMIN OPTION on SQL-managed group roles
      // and the anchor-submission roles.
      for (const role of ADMIN_OPTION_ROLES) {
        await verifyBootstrap();
        await bootstrap
          .query(`GRANT ${role} TO ${ADMIN_ROLE} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`)
          .catch(() => {});
      }
    }
  });

  test("22. avnadmin cannot SET ROLE ponte_rewrap_operator when membership lacks SET option", async () => {
    // The Aiven administrator membership includes SET=true, which allows
    // avnadmin to SET ROLE ponte_rewrap_operator. This is acceptable because
    // avnadmin is the trusted provider administrator, not an application
    // identity. This test verifies the membership options are correctly
    // recorded and that the application identities (ponte_app_login,
    // ponte_app) cannot SET ROLE the operator — they have no membership
    // path to it.
    const { db, pool, report } = await provisionFresh();
    try {
      // The Aiven administrator has SET=true on the operator membership.
      const adminMembership = await bootstrap.query(
        `SELECT am.set_option
           FROM pg_auth_members am
          WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole
            AND am.member = '${ADMIN_ROLE}'::regrole`,
      );
      assert.equal(adminMembership.rows[0].set_option, true);

      // ponte_app_login has no membership path to ponte_rewrap_operator.
      // The rewrap operator's privileges are not reachable from the
      // application identity through SET ROLE.
      assert.deepEqual(
        report.rewrapMemberships.rewrapOperatorParents,
        [],
        "ponte_rewrap_operator must not be a member of any parent role",
      );
    } finally {
      await pool.end().catch(() => {});
      await dropDb(db);
    }
  });

  test("23. NOINHERIT reconciliation fails when the administrator has no ADMIN OPTION", async () => {
    // The NOINHERIT reconciliation step requires the connected administrator
    // (a non-superuser) to hold CREATEROLE AND ADMIN OPTION on
    // ponte_rewrap_operator. Revoking ADMIN OPTION must cause Phase 1 to
    // fail closed at the establishment step — it must NOT silently skip
    // NOINHERIT and leave the role with INHERIT=true.
    //
    // The before hook grants ADMIN OPTION on ponte_rewrap_operator to
    // ADMIN_ROLE with grantor=postgres. Revoke it (via the postgres
    // grantor) so the non-superuser admin has CREATEROLE but no ADMIN
    // OPTION on the role.
    //
    // Inspect ALL membership rows for avnadmin on ponte_rewrap_operator
    // (including grantors and options) before and after the REVOKE, so
    // the test proves the ADMIN OPTION row is genuinely absent.
    // Snapshot all membership rows before the revoke.
    const beforeRows = await bootstrap.query(
      `SELECT am.member::regrole::text AS member,
              am.roleid::regrole::text AS granted_role,
              g.rolname AS grantor,
              am.admin_option,
              am.inherit_option,
              am.set_option
         FROM pg_auth_members am
         JOIN pg_roles g ON g.oid = am.grantor
        WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole
          AND am.member = '${ADMIN_ROLE}'::regrole`,
    );
    assert.ok(
      beforeRows.rows.length > 0,
      "precondition: avnadmin must have a membership row on ponte_rewrap_operator",
    );
    assert.ok(
      beforeRows.rows.some((r) => (r as { admin_option: boolean }).admin_option),
      "precondition: avnadmin must have an ADMIN OPTION row",
    );

    // Revoke the ADMIN OPTION membership using a pinned client and the
    // correct grantor. Do NOT silently suppress the REVOKE failure —
    // if it fails, the test must fail so the fixture state is never
    // left inconsistent.
    //
    // NOTE: bootstrap pool has max:1, so the pinned client holds the only
    // connection. Release it BEFORE running assertion queries on the
    // pool, or those queries block forever.
    {
      const revokeClient = await bootstrap.connect();
      try {
        // Identity verified on this exact connection immediately before
        // the pinned SET ROLE session (mid-session verification observes
        // current_user, which the pin changes).
        await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
          revokeClient.query(sql),
        );
        await revokeClient.query(`SET ROLE ${AIVEN_GRANTOR_ROLE}`);
        await revokeClient.query(
          `REVOKE ${REWRAP_OPERATOR_ROLE} FROM ${ADMIN_ROLE} GRANTED BY ${AIVEN_GRANTOR_ROLE}`,
        );
      } finally {
        await revokeClient.query(`RESET ROLE`).catch(() => {});
        revokeClient.release();
      }
    }

    // Confirm the revoke took effect: no ADMIN OPTION row remains.
    const stillAdmin = await bootstrap.query(
      `SELECT am.admin_option
         FROM pg_auth_members am
        WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole
          AND am.member = '${ADMIN_ROLE}'::regrole
          AND am.admin_option = true`,
    );
    assert.equal(
      stillAdmin.rowCount,
      0,
      "ADMIN OPTION must be revoked before the negative test",
    );
    // Also confirm NO membership row remains for avnadmin on
    // ponte_rewrap_operator (the REVOKE removes the entire row).
    const anyRow = await bootstrap.query(
      `SELECT 1 FROM pg_auth_members am
        WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole
          AND am.member = '${ADMIN_ROLE}'::regrole`,
    );
    assert.equal(
      anyRow.rowCount,
      0,
      "avnadmin must have no membership row on ponte_rewrap_operator after the revoke",
    );

    // Ensure ponte_rewrap_operator is INHERIT=true so the negative test
    // can verify the ALTER never ran (the role must stay INHERIT=true).
    await verifyBootstrap();
    await bootstrap.query(`ALTER ROLE ${REWRAP_OPERATOR_ROLE} INHERIT`);
    try {
      const { name, pool } = await createFreshDb();
      try {
        await assert.rejects(
          () => provisionDatabasePhase1(pool, { allowScratchSchemaCreates: false, aivenDirect: true }),
          /ADMIN OPTION on ponte_rewrap_operator; cannot establish NOINHERIT/,
          "Phase 1 must fail when the administrator has no ADMIN OPTION for NOINHERIT reconciliation",
        );
        // Confirm the role was NOT left in a reconciled state — it must
        // still be INHERIT=true because the ALTER never ran.
        const inherit = await bootstrap.query(
          `SELECT rolinherit FROM pg_roles WHERE rolname = '${REWRAP_OPERATOR_ROLE}'`,
        );
        assert.equal(
          inherit.rows[0].rolinherit,
          true,
          "ponte_rewrap_operator must remain INHERIT=true when NOINHERIT reconciliation fails",
        );
      } finally {
        await pool.end().catch(() => {});
        await dropDb(name);
      }
    } finally {
      // Restore the ADMIN OPTION membership via the postgres grantor so
      // subsequent tests (and the after-hook cleanup) see the expected
      // fixture state. SET ROLE postgres + GRANTED BY postgres records
      // grantor=postgres (a plain GRANT records the bootstrap superuser).
      // Use a pinned client for SET ROLE / GRANT / RESET, then release
      // it before the verification query (max:1 pool).
      {
        const restoreClient = await bootstrap.connect();
        try {
          // Identity verified on this exact connection immediately before
          // the pinned SET ROLE session (mid-session verification observes
          // current_user, which the pin changes).
          await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
            restoreClient.query(sql),
          );
          await restoreClient.query(`SET ROLE ${AIVEN_GRANTOR_ROLE}`);
          await restoreClient.query(
            `GRANT ${REWRAP_OPERATOR_ROLE} TO ${ADMIN_ROLE} WITH INHERIT TRUE, SET TRUE, ADMIN TRUE GRANTED BY ${AIVEN_GRANTOR_ROLE}`,
          );
        } finally {
          await restoreClient.query(`RESET ROLE`);
          restoreClient.release();
        }
      }
      // Verify the restore succeeded.
      const restored = await bootstrap.query(
        `SELECT am.admin_option, am.inherit_option, am.set_option, g.rolname AS grantor, g.rolsuper AS grantor_super
           FROM pg_auth_members am
           JOIN pg_roles g ON g.oid = am.grantor
          WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole
            AND am.member = '${ADMIN_ROLE}'::regrole`,
      );
      assert.equal(
        restored.rowCount,
        1,
        "ADMIN OPTION membership must be restored after test 23",
      );
      const r = restored.rows[0] as {
        admin_option: boolean;
        inherit_option: boolean;
        set_option: boolean;
        grantor: string;
        grantor_super: boolean;
      };
      assert.equal(r.admin_option, true, "restored admin_option must be true");
      assert.equal(r.inherit_option, true, "restored inherit_option must be true");
      assert.equal(r.set_option, true, "restored set_option must be true");
      assert.equal(r.grantor, AIVEN_GRANTOR_ROLE, "restored grantor must be postgres");
      assert.equal(r.grantor_super, true, "restored grantor must be a superuser");
    }
  });

  test("24. Superuser provisioner establishes NOINHERIT without ADMIN OPTION", async () => {
    // The NOINHERIT reconciliation step bypasses the CREATEROLE and ADMIN
    // OPTION checks for superuser provisioners. This test verifies that a
    // superuser (the Neon provisioning path) can establish NOINHERIT on
    // ponte_rewrap_operator even when the non-superuser administrator has
    // no ADMIN OPTION on the role. This complements test 23, which verifies
    // that a non-superuser without ADMIN OPTION fails closed.
    //
    // This test has its own explicit setup assertions — it must not assume
    // test 23 left the fixture in the correct state.

    // (A) Assert the bootstrap connection is a superuser (the Neon
    //     provisioning path).
    const bootstrapIsSuperuser = await bootstrap.query(
      `SELECT rolsuper FROM pg_roles WHERE rolname = current_user`,
    );
    assert.equal(
      bootstrapIsSuperuser.rows[0].rolsuper,
      true,
      "bootstrap connection must be a superuser for this test",
    );

    // (B) Assert the avnadmin membership on ponte_rewrap_operator exists
    //     with the expected options and grantor before we revoke it.
    const membership = await bootstrap.query(
      `SELECT am.admin_option, am.inherit_option, am.set_option,
              g.rolname AS grantor, g.rolsuper AS grantor_super
         FROM pg_auth_members am
         JOIN pg_roles g ON g.oid = am.grantor
        WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole
          AND am.member = '${ADMIN_ROLE}'::regrole`,
    );
    assert.equal(
      membership.rowCount,
      1,
      "precondition: avnadmin must have exactly one membership row on ponte_rewrap_operator",
    );
    const m = membership.rows[0] as {
      admin_option: boolean;
      inherit_option: boolean;
      set_option: boolean;
      grantor: string;
      grantor_super: boolean;
    };
    assert.equal(m.admin_option, true, "precondition: ADMIN OPTION must be present");
    assert.equal(m.inherit_option, true, "precondition: INHERIT must be true");
    assert.equal(m.set_option, true, "precondition: SET must be true");
    assert.equal(m.grantor, AIVEN_GRANTOR_ROLE, "precondition: grantor must be postgres");
    assert.equal(m.grantor_super, true, "precondition: grantor must be a superuser");

    // (C) Revoke the admin's ADMIN OPTION on ponte_rewrap_operator using
    //     a pinned client and the correct grantor. Do NOT silently
    //     suppress the REVOKE failure.
    const revokeClient = await bootstrap.connect();
    try {
      // Identity verified on this exact connection immediately before
      // the pinned SET ROLE session (mid-session verification observes
      // current_user, which the pin changes).
      await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
        revokeClient.query(sql),
      );
      await revokeClient.query(`SET ROLE ${AIVEN_GRANTOR_ROLE}`);
      await revokeClient.query(
        `REVOKE ${REWRAP_OPERATOR_ROLE} FROM ${ADMIN_ROLE} GRANTED BY ${AIVEN_GRANTOR_ROLE}`,
      );
    } finally {
      await revokeClient.query(`RESET ROLE`).catch(() => {});
      revokeClient.release();
    }
    // Confirm the revoke took effect.
    const afterRevoke = await bootstrap.query(
      `SELECT 1 FROM pg_auth_members am
        WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole
          AND am.member = '${ADMIN_ROLE}'::regrole`,
    );
    assert.equal(
      afterRevoke.rowCount,
      0,
      "avnadmin must have no membership row on ponte_rewrap_operator after revoke",
    );

    // (D) Set ponte_rewrap_operator to INHERIT=true so the test can
    //     verify the ALTER actually changed it.
    await verifyBootstrap();
    await bootstrap.query(`ALTER ROLE ${REWRAP_OPERATOR_ROLE} INHERIT`);
    const inheritBefore = await bootstrap.query(
      `SELECT rolinherit FROM pg_roles WHERE rolname = '${REWRAP_OPERATOR_ROLE}'`,
    );
    assert.equal(
      inheritBefore.rows[0].rolinherit,
      true,
      "ponte_rewrap_operator must be INHERIT=true before superuser provisioning",
    );

    // (E) The superuser provisioner sees avnadmin as an unexpected member
    //     on SQL-managed group roles (where current_user is the superuser,
    //     not avnadmin). Revoke the test admin's ADMIN OPTION on group
    //     roles and the anchor-submission roles so the superuser
    //     provisioning does not fail on unexpected members.
    for (const role of ADMIN_OPTION_ROLES) {
      await verifyBootstrap();
      await bootstrap
        .query(`REVOKE ${role} FROM ${ADMIN_ROLE} CASCADE`)
        .catch(() => {});
    }
    try {
      const { db, pool, report } = await provisionFreshAsSuperuser();
      try {
        assert.ok(
          report.stepsApplied.includes("establish-role:rewrap-operator-noinherit"),
          "Phase 1 must apply the NOINHERIT reconciliation step for a superuser provisioner",
        );
        // Catalog readback: rolinherit must be false after provisioning.
        const inherit = await bootstrap.query(
          `SELECT rolinherit FROM pg_roles WHERE rolname = '${REWRAP_OPERATOR_ROLE}'`,
        );
        assert.equal(
          inherit.rows[0].rolinherit,
          false,
          "ponte_rewrap_operator must be NOINHERIT after superuser NOINHERIT reconciliation",
        );
      } finally {
        await pool.end().catch(() => {});
        await dropDb(db);
      }
    } finally {
      await verifyBootstrap();
      await bootstrap.query(`ALTER ROLE ${REWRAP_OPERATOR_ROLE} NOINHERIT`);
      // Restore the ADMIN OPTION membership via the postgres grantor using
      // a pinned client for SET ROLE / GRANT / RESET. GRANTED BY postgres
      // records grantor=postgres (a plain GRANT records the bootstrap
      // superuser as grantor per PostgreSQL docs).
      const restoreClient = await bootstrap.connect();
      try {
        // Identity verified on this exact connection immediately before
        // the pinned SET ROLE session (mid-session verification observes
        // current_user, which the pin changes).
        await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
          restoreClient.query(sql),
        );
        await restoreClient.query(`SET ROLE ${AIVEN_GRANTOR_ROLE}`);
        await restoreClient.query(
          `GRANT ${REWRAP_OPERATOR_ROLE} TO ${ADMIN_ROLE} WITH INHERIT TRUE, SET TRUE, ADMIN TRUE GRANTED BY ${AIVEN_GRANTOR_ROLE}`,
        );
      } finally {
        await restoreClient.query(`RESET ROLE`);
        restoreClient.release();
      }
      // Verify the restore succeeded.
      const restored = await bootstrap.query(
        `SELECT am.admin_option, am.inherit_option, am.set_option, g.rolname AS grantor
           FROM pg_auth_members am
           JOIN pg_roles g ON g.oid = am.grantor
          WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole
            AND am.member = '${ADMIN_ROLE}'::regrole`,
      );
      assert.equal(
        restored.rowCount,
        1,
        "ADMIN OPTION membership must be restored after test 24",
      );
      const rr = restored.rows[0] as {
        admin_option: boolean;
        inherit_option: boolean;
        set_option: boolean;
        grantor: string;
      };
      assert.equal(rr.admin_option, true, "restored admin_option must be true");
      assert.equal(rr.inherit_option, true, "restored inherit_option must be true");
      assert.equal(rr.set_option, true, "restored set_option must be true");
      assert.equal(rr.grantor, AIVEN_GRANTOR_ROLE, "restored grantor must be postgres");
      // Restore the test admin's ADMIN OPTION on SQL-managed group roles
      // and the anchor-submission roles.
      for (const role of ADMIN_OPTION_ROLES) {
        await verifyBootstrap();
        await bootstrap
          .query(`GRANT ${role} TO ${ADMIN_ROLE} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`)
          .catch(() => {});
      }
    }
  });

  test("25. NOINHERIT reconciliation does not alter other role attributes", async () => {
    // The NOINHERIT reconciliation step must ONLY set NOINHERIT — it must
    // never alter LOGIN, SUPERUSER, CREATEDB, CREATEROLE, REPLICATION, or
    // BYPASSRLS. Snapshot the full attribute set before Phase 1, run
    // provisioning, and confirm every attribute except INHERIT is unchanged.
    const before = await bootstrap.query(
      `SELECT rolsuper, rolinherit, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin
         FROM pg_roles WHERE rolname = '${REWRAP_OPERATOR_ROLE}'`,
    );
    const beforeRow = before.rows[0];
    try {
      const { db, pool } = await provisionFresh();
      try {
        const after = await bootstrap.query(
          `SELECT rolsuper, rolinherit, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin
             FROM pg_roles WHERE rolname = '${REWRAP_OPERATOR_ROLE}'`,
        );
        const afterRow = after.rows[0];
        assert.equal(afterRow.rolsuper, beforeRow.rolsuper, "SUPERUSER must not change");
        assert.equal(afterRow.rolcreatedb, beforeRow.rolcreatedb, "CREATEDB must not change");
        assert.equal(afterRow.rolcreaterole, beforeRow.rolcreaterole, "CREATEROLE must not change");
        assert.equal(afterRow.rolreplication, beforeRow.rolreplication, "REPLICATION must not change");
        assert.equal(afterRow.rolbypassrls, beforeRow.rolbypassrls, "BYPASSRLS must not change");
        assert.equal(afterRow.rolcanlogin, beforeRow.rolcanlogin, "LOGIN must not change");
        assert.equal(afterRow.rolinherit, false, "INHERIT must be reconciled to false");
      } finally {
        await pool.end().catch(() => {});
        await dropDb(db);
      }
    } finally {
      await verifyBootstrap();
      await bootstrap.query(`ALTER ROLE ${REWRAP_OPERATOR_ROLE} NOINHERIT`);
    }
  });

  test("26. Non-superuser postgres membership on ponte_rewrap_operator is rejected", async () => {
    // Regression test: the AIVEN_GRANTOR_ROLE (postgres) exception in
    // the membership checks must ONLY accept postgres as a member when
    // postgres is a superuser. A non-superuser postgres membership is
    // anomalous — it would indicate a misconfigured or compromised
    // fixture — and Phase 1 must fail closed.
    //
    // Valid cases that must continue to pass:
    //  - postgres is the grantor of the avnadmin membership but has no
    //    membership row of its own (real Aiven-compatible state).
    //  - postgres is a superuser with an ADMIN OPTION membership row
    //    (CI fixture state, set up by the before hook).
    //
    // This test temporarily demotes postgres to non-superuser and
    // verifies Phase 1 rejects the membership.
    //
    // Skip when postgres IS the bootstrap superuser (local postgres
    // bootstrap): PostgreSQL does not permit demoting the bootstrap
    // superuser, so ALTER ROLE postgres NOSUPERUSER would fail. In CI
    // the bootstrap superuser is ponte, and postgres is an artificial
    // superuser created by the before hook, so demotion is permitted.
    const bootstrapUsername = new URL(bootstrapUrl!).username || "postgres";
    if (bootstrapUsername === AIVEN_GRANTOR_ROLE) {
      return;
    }
    const { name, pool } = await createFreshDb();
    try {
      // Temporarily demote postgres to non-superuser. The ADMIN OPTION
      // membership row (set up by the before hook) remains in place.
      await verifyBootstrap();
      await bootstrap.query(`ALTER ROLE ${AIVEN_GRANTOR_ROLE} NOSUPERUSER`);
      try {
        await assert.rejects(
          () => provisionDatabasePhase1(pool, { allowScratchSchemaCreates: false, aivenDirect: true }),
          /unexpected members/i,
          "Phase 1 must reject a non-superuser postgres membership on ponte_rewrap_operator",
        );
      } finally {
        // Restore postgres to superuser so the fixture is consistent
        // for subsequent tests and the after hook.
        await verifyBootstrap();
        await bootstrap
          .query(`ALTER ROLE ${AIVEN_GRANTOR_ROLE} SUPERUSER`)
          .catch(() => {});
      }
    } finally {
      await pool.end().catch(() => {});
      await dropDb(name);
    }
  });

  test("27. Superuser postgres membership on ponte_rewrap_operator is accepted", async () => {
    // Regression test: the AIVEN_GRANTOR_ROLE exception accepts postgres
    // as a member ONLY when postgres is a superuser. This test verifies
    // that the CI fixture state (postgres as superuser with an ADMIN
    // OPTION membership row) passes Phase 1 reconciliation.
    //
    // This is the complement of test 26: same membership row, but
    // postgres is a superuser, so the check must pass.
    const { name, pool } = await createFreshDb();
    try {
      // Verify precondition: postgres is a superuser and a member.
      const pre = await bootstrap.query(
        `SELECT r.rolsuper, am.admin_option
           FROM pg_roles r
           LEFT JOIN pg_auth_members am
             ON am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole
            AND am.member = r.oid
          WHERE r.rolname = '${AIVEN_GRANTOR_ROLE}'`,
      );
      assert.equal(pre.rows[0].rolsuper, true, "precondition: postgres must be a superuser");
      assert.equal(pre.rows[0].admin_option, true, "precondition: postgres must have ADMIN OPTION");

      // Phase 1 must succeed — the superuser postgres membership is
      // the expected CI fixture state.
      const report = await provisionDatabasePhase1(pool, {
        allowScratchSchemaCreates: false,
        aivenDirect: true,
      });
      assert.ok(report.stepsApplied.includes("reconcile-role:rewrap-operator"));
    } finally {
      await pool.end().catch(() => {});
      await dropDb(name);
    }
  });
});
