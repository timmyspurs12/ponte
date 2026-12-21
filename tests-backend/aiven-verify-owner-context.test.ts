/**
 * Aiven `verify` owner-context regression suite.
 *
 * Production failure this suite guards against: the manual-database-operations
 * `verify` operation connects as the administrative identity (the Aiven
 * `avnadmin` identity on the Aiven direct path) and reads the migration
 * ledger (`schema_migrations`) and the chain/evidence invariant tables
 * (`settlements`, `route_decision_evidence`, `evidence_outbox`) directly.
 * Every one of those objects is owned by `ponte_owner`, and the connecting
 * administrator holds no privileges on them, so the reads fail with
 * PostgreSQL 42501 (`permission denied for relation`).
 *
 * The fix reuses the established temporary self-grant pattern from
 * `applyMigrations`: one transaction on a checked-out client, a temporary
 * SET-enabled `ponte_owner` self-grant, `SET LOCAL ROLE ponte_owner`, the
 * reads through that same client, and a ROLLBACK so no temporary membership
 * or other change survives — on the success path and on every error path.
 *
 * Coverage:
 *   1. Fresh database before Phase 1: verify reports every migration pending
 *      without assuming a role that has not been provisioned.
 *   2. Migrated database with objects owned by `ponte_owner`: verification
 *      as the Aiven `avnadmin` identity reads the ledger through the owner
 *      context.
 *   3. Direct ledger access as `avnadmin` fails with 42501, proving the
 *      owner context is required (not merely convenient).
 *   4. Successful verification leaves no temporary membership behind.
 *   5. Failed verification rolls back and leaves no temporary membership
 *      behind.
 *   6. The verify operation's invariant queries execute with the owner's
 *      privileges.
 *
 * The bootstrap superuser creates fixtures (roles, databases) and grants the
 * test administrator its authorities; the verification itself executes as the
 * non-superuser Aiven-like administrator, never as a superuser.
 *
 * Requires `PONTE_BOOTSTRAP_DATABASE_URL`. When absent the suite skips.
 */

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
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
import {
  applyMigrations,
  listMigrationFiles,
  verifyMigrations,
  withOwnerReadContext,
} from "../scripts/migrate";
import { runDatabaseOperation } from "../scripts/database-operation-runner";
import {
  APP_LOGIN_ROLE,
  DEK_REWRAP_ROLE,
  MIGRATOR_ROLE,
  OWNER_ROLE,
  REWRAP_OPERATOR_ROLE,
  ROUTING_LOCK_ROLE,
  APP_ROLE,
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
const VERIFY_DERIVED_POLICY = { databasePrefix: "ponte_verify_" } as const;
const provisioned = Boolean(bootstrapUrl);
/** Verifies the bootstrap server's identity immediately before a mutation. */
async function verifyBootstrap(): Promise<void> {
  await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
    bootstrap!.query(sql),
  );
}

const bootstrapParams = bootstrapUrl ? parsePgUrl(bootstrapUrl) : null;

/**
 * The non-superuser Aiven-like administrative identity used for verification.
 * Carries the exact Aiven `avnadmin` attribute set (SUPERUSER=false,
 * CREATEROLE=true, CREATEDB=true, REPLICATION=true, BYPASSRLS=false) and the
 * automatic ADMIN OPTION membership in `ponte_owner` that Phase 1 grants the
 * provisioning administrator (grantor = the bootstrap superuser).
 */
const ADMIN_ROLE = "avnadmin_verify_test";

/** The login roles vs the NOLOGIN group roles. */
const LOGIN_ROLES = [APP_LOGIN_ROLE, MIGRATOR_ROLE, REWRAP_OPERATOR_ROLE];
const ALL_ROLES = [
  OWNER_ROLE,
  APP_ROLE,
  ROUTING_LOCK_ROLE,
  DEK_REWRAP_ROLE,
  APP_LOGIN_ROLE,
  MIGRATOR_ROLE,
  REWRAP_OPERATOR_ROLE,
];

/** The hardening attributes applied to every PONTE role. */
const HARD = "NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS";

let bootstrap: Pool;

before(async () => {
  if (!provisioned) return;
  // Fail closed before any connection exists: an unapproved bootstrap
  // target must be rejected before CREATE/DROP DATABASE can be reached.
  assertDisposableBootstrapTarget(bootstrapUrl);
  bootstrap = guardedBootstrapPool(bootstrapUrl);
  await verifyBootstrap();

  // Create or reset the Aiven-like administrator with the exact avnadmin
  // attributes. If the role already exists (stale shdepends may block DROP
  // ROLE), ALTER ROLE resets the attributes instead.
  const adminExists = await bootstrap
    .query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [ADMIN_ROLE])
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

  // The automatic ADMIN OPTION membership in ponte_owner that Phase 1 grants
  // the provisioning administrator (grantor = the bootstrap superuser). This
  // is what permits the temporary SET-enabled self-grant pattern.
  await verifyBootstrap();
  await bootstrap
    .query(`GRANT ${OWNER_ROLE} TO ${ADMIN_ROLE} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`)
    .catch(() => {});

  // The migration-identity authority `applyMigrations` requires of a
  // non-superuser provisioner: ADMIN OPTION on ponte_dek_rewrap (granted
  // here, cluster-wide). The CREATE WITH GRANT OPTION on the schema is
  // granted per fresh database in `setupDatabase`, where the bootstrap
  // superuser owns that database's public schema.
  await verifyBootstrap();
  await bootstrap
    .query(`GRANT ${DEK_REWRAP_ROLE} TO ${ADMIN_ROLE} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`)
    .catch(() => {});
});

after(async () => {
  // When the bootstrap URL is absent the whole suite skipped and nothing
  // was created: return immediately instead of opening a pool against an
  // unconfigured connection.
  if (!provisioned) return;

  // Remove the test administrator's cluster-wide memberships in both
  // directions, drop owned objects, then drop the role.
  //
  // Cleanup failures are surfaced, not swallowed: the role and its
  // memberships are cluster-scoped, so a silently failed cleanup would
  // leak them into other suites and future runs. Collected errors are
  // rethrown after every pool has been closed.
  const cleanupErrors: Error[] = [];
  const record = (error: unknown) => {
    cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
  };
  // Teardown must not become an unguarded escape route: the cleanup pool is
  // created through the guarded factory and identity is re-verified before
  // every destructive statement below.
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
    const members = await admin.query(
      `SELECT am.roleid::regrole::text AS r FROM pg_auth_members am
         JOIN pg_roles m ON m.oid = am.member
        WHERE m.rolname = $1`,
      [ADMIN_ROLE],
    );
    for (const row of members.rows as { r: string }[]) {
      try {
        await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
          admin.query(sql),
        );
        await admin.query(`REVOKE ${row.r} FROM ${ADMIN_ROLE} CASCADE`);
      } catch (error) {
        record(error);
      }
    }
    const parents = await admin.query(
      `SELECT am.member::regrole::text AS m FROM pg_auth_members am
         JOIN pg_roles r ON r.oid = am.roleid
        WHERE r.rolname = $1`,
      [ADMIN_ROLE],
    );
    for (const row of parents.rows as { m: string }[]) {
      try {
        await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
          admin.query(sql),
        );
        await admin.query(`REVOKE ${row.m} FROM ${ADMIN_ROLE} CASCADE`);
      } catch (error) {
        record(error);
      }
    }
    try {
      await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
        admin.query(sql),
      );
      await admin.query(`DROP OWNED BY ${ADMIN_ROLE} CASCADE`);
    } catch (error) {
      record(error);
    }
    try {
      await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
        admin.query(sql),
      );
      await admin.query(`DROP ROLE IF EXISTS ${ADMIN_ROLE}`);
    } catch (error) {
      record(error);
    }
  } catch (error) {
    record(error);
  } finally {
    await admin.end().catch(() => {});
  }
  await bootstrap?.end().catch(() => {});

  if (cleanupErrors.length > 0) {
    throw new Error(
      `test cleanup failed for ${ADMIN_ROLE}: ${cleanupErrors
        .map((error) => error.message)
        .join("; ")}`,
    );
  }
});

/** Creates a fresh disposable database. */
async function freshDatabase(prefix: string): Promise<{ name: string }> {
  // Re-verify immediately before CREATE DATABASE on a dedicated connection.
  assertDisposableBootstrapTarget(bootstrapUrl);
  const name = `ponte_verify_${prefix}_${randomUUID().slice(0, 8)}`;
  const admin = await bootstrap!.connect();
  try {
    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
      admin.query(sql),
    );
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    admin.release();
  }
  return { name };
}

/** Drops a disposable database. */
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

/**
 * Creates a fresh database with the minimal PONTE role graph, grants the test
 * administrator CONNECT, and returns pools for the bootstrap superuser and
 * the Aiven-like administrator.
 *
 * Does NOT run full Phase 1 provisioning (which checks the cluster-wide role
 * graph). The roles are created directly with the approved attributes so the
 * suite controls the administrator's authorities independently.
 */
async function setupDatabase(prefix: string): Promise<{
  name: string;
  adminPool: Pool;
  pool: Pool;
}> {
  const { name } = await freshDatabase(prefix);

  // Derived BOOTSTRAP-ROLE connection (bootstrap credentials, fresh
  // `ponte_verify_` database): pass the derived-disposable-database policy
  // before the pool exists, then verify identity on this pool — the pool
  // the CREATE ROLE/GRANT statements below run on — before its first
  // mutation.
  const adminPool = guardedDerivedBootstrapPool(
    bootstrapUrl,
    name,
    VERIFY_DERIVED_POLICY,
    (config) => safePool({ ...config, max: 1 }),
  );
  await verifyDerivedDisposableDatabase(
    bootstrapUrl,
    name,
    (identitySql) => adminPool.query(identitySql),
    VERIFY_DERIVED_POLICY,
  );
  for (const role of ALL_ROLES) {
    const isLogin = LOGIN_ROLES.includes(role);
    if (isLogin) {
      const inherit = role === REWRAP_OPERATOR_ROLE ? "NOINHERIT" : "INHERIT";
      await adminPool
        .query(`CREATE ROLE ${role} LOGIN ${inherit} ${HARD}`)
        .catch(() => {});
    } else {
      await adminPool
        .query(`CREATE ROLE ${role} NOLOGIN ${HARD}`)
        .catch(() => {});
    }
  }
  // The schema grant Phase 1 applies: ponte_owner holds USAGE + CREATE.
  await adminPool
    .query(`GRANT USAGE, CREATE ON SCHEMA public TO ${OWNER_ROLE}`)
    .catch(() => {});
  // The migration-identity authority `applyMigrations` requires of a
  // non-superuser provisioner: CREATE WITH GRANT OPTION on the schema where
  // migrations 008/009 create functions. The bootstrap superuser owns the
  // fresh database's public schema and can grant it.
  await adminPool
    .query(`GRANT CREATE ON SCHEMA public TO ${ADMIN_ROLE} WITH GRANT OPTION`)
    .catch(() => {});
  // CONNECT for the test administrator.
  await adminPool
    .query(`GRANT CONNECT ON DATABASE ${name} TO ${ADMIN_ROLE}`)
    .catch(() => {});

  // The derived URL supplies the expected database/address; each physical
  // admin connection is independently checked for the non-bootstrap role
  // before it can serve a query. The bootstrap credentials in this verifier
  // URL are not used to authenticate the admin pool.
  const adminIdentityUrl = deriveDisposableDatabaseUrl(
    bootstrapUrl,
    name,
    VERIFY_DERIVED_POLICY,
  );
  const pool = safePool(withPoolIdentityVerification({
    host: bootstrapParams!.host,
    port: bootstrapParams!.port,
    user: ADMIN_ROLE,
    database: name,
    password: bootstrapParams!.password,
    max: 2,
  }, (query) => verifyDisposableBootstrapServer(
    adminIdentityUrl,
    query,
    { expectedRole: ADMIN_ROLE },
  )));
  return { name, adminPool, pool };
}

/**
 * Asserts that the administrator holds no SET-enabled self-grant row in
 * `ponte_owner` — the row the temporary pattern creates and must remove.
 * The automatic ADMIN OPTION row (grantor = bootstrap superuser) is expected
 * to remain and is asserted separately.
 */
async function assertNoTemporaryMembership(pool: Pool): Promise<void> {
  const rows = await pool.query(
    `SELECT am.grantor::regrole::text AS grantor, am.set_option AS set_option
       FROM pg_auth_members am
       WHERE am.roleid = $1::regrole AND am.member = $2::regrole`,
    [OWNER_ROLE, ADMIN_ROLE],
  );
  const tempRows = rows.rows.filter(
    (r) => (r as { grantor: string }).grantor === ADMIN_ROLE,
  );
  assert.equal(
    tempRows.length,
    0,
    `no temporary SET-enabled self-grant may survive; found ${JSON.stringify(tempRows)}`,
  );
  // The automatic ADMIN OPTION membership (grantor = bootstrap superuser)
  // must remain — the pattern must not disturb it.
  const auto = rows.rows.filter(
    (r) =>
      (r as { grantor: string }).grantor !== ADMIN_ROLE &&
      (r as { set_option: boolean }).set_option === false,
  );
  assert.ok(
    auto.length >= 1,
    `the automatic ADMIN OPTION membership must remain; found ${JSON.stringify(rows.rows)}`,
  );
}

test("fresh database before Phase 1: verify reports every migration pending without assuming the owner role", {
  skip: !provisioned,
}, async () => {
  // A database with no schema_migrations and no migration objects. The
  // ledger existence check returns first, so the owner role is never
  // assumed — it may not even have been provisioned yet.
  const { name, pool } = await setupDatabase("fresh");
  try {
    const verification = await verifyMigrations(pool);
    assert.equal(verification.ledgerPresent, false);
    assert.deepEqual(verification.recorded, []);
    const onDisk = (await listMigrationFiles()).map((file) => file.slice(0, -4));
    assert.deepEqual(verification.pending, onDisk);

    // The full verify operation on a fresh database reports the state
    // instead of failing, and never writes.
    const result = await runDatabaseOperation(
      pool,
      { operation: "verify" },
      { verifyMigrations },
    );
    assert.equal(result.ok, true, result.lines.join("\n"));
    const text = result.lines.join("\n");
    assert.match(text, /never been migrated/);
    assert.match(text, /Not yet applied: all \d+ migration\(s\) on disk are pending/);
    assert.match(text, /Nothing was written/);

    // The fresh path must not have created any temporary membership.
    await assertNoTemporaryMembership(pool);
  } finally {
    await pool.end().catch(() => {});
    await dropDatabase(name);
  }
});

test("migrated database with ponte_owner-owned objects: verify as the avnadmin identity reads the ledger", {
  skip: !provisioned,
}, async () => {
  const { name, adminPool, pool } = await setupDatabase("migrated");
  try {
    // Run the migrations as the Aiven-like administrator — the production
    // identity. Every object is created as ponte_owner.
    const applied = await applyMigrations(pool);
    assert.ok(applied.applied.length > 0, "the migration batch must apply");

    // The objects the verify operation reads are owned by ponte_owner.
    const owners = await adminPool.query(
      `SELECT tablename, tableowner FROM pg_tables
        WHERE schemaname = 'public'
          AND tablename IN ('schema_migrations', 'settlements', 'route_decision_evidence', 'evidence_outbox')
        ORDER BY tablename`,
    );
    const byName = new Map(owners.rows.map((r) => [r.tablename, r.tableowner]));
    for (const table of [
      "schema_migrations",
      "settlements",
      "route_decision_evidence",
      "evidence_outbox",
    ]) {
      assert.equal(
        byName.get(table),
        OWNER_ROLE,
        `${table} must be owned by ${OWNER_ROLE}`,
      );
    }

    // Direct ledger access as the administrator fails with 42501 — this is
    // the production failure, and it proves the owner context is required.
    await assert.rejects(
      () => pool.query("SELECT name FROM schema_migrations ORDER BY name"),
      (error: { code?: string }) => error.code === "42501",
    );

    // The fixed verify path reads the same ledger successfully through the
    // temporary self-grant owner context.
    const verification = await verifyMigrations(pool);
    assert.equal(verification.ledgerPresent, true);
    assert.deepEqual(verification.pending, []);
    assert.ok(verification.recorded.length > 0);

    // Success leaves no temporary membership behind.
    await assertNoTemporaryMembership(pool);
  } finally {
    await pool.end().catch(() => {});
    await adminPool.end().catch(() => {});
    await dropDatabase(name);
  }
});

test("failed verification rolls back and leaves no temporary membership behind", {
  skip: !provisioned,
}, async () => {
  const { name, adminPool, pool } = await setupDatabase("failed");
  try {
    await applyMigrations(pool);

    // Inject a failure inside the owner context: revoke schema USAGE from
    // ponte_owner and from PUBLIC (the default grant would otherwise keep
    // the read working) so the ledger read, running as ponte_owner, fails
    // with 42501. The existence check (to_regclass) needs no schema
    // privilege, so the failure happens exactly where the production one did
    // — on the read.
    await adminPool.query(
      `REVOKE USAGE ON SCHEMA public FROM ${OWNER_ROLE}, PUBLIC`,
    );
    try {
      await assert.rejects(
        () => verifyMigrations(pool),
        (error: { code?: string }) => error.code === "42501",
      );
      // The rollback must have removed the temporary self-grant.
      await assertNoTemporaryMembership(pool);
    } finally {
      await adminPool
        .query(`GRANT USAGE ON SCHEMA public TO ${OWNER_ROLE}, PUBLIC`)
        .catch(() => {});
    }

    // The same guarantee holds for the helper itself: a throwing read
    // callback rolls back and leaves no temporary membership.
    await assert.rejects(
      () =>
        withOwnerReadContext(pool, async () => {
          throw new Error("simulated read failure");
        }),
      /simulated read failure/,
    );
    await assertNoTemporaryMembership(pool);

    // After the failure is repaired, verification succeeds again.
    const verification = await verifyMigrations(pool);
    assert.equal(verification.ledgerPresent, true);
    assert.deepEqual(verification.pending, []);
    await assertNoTemporaryMembership(pool);
  } finally {
    await pool.end().catch(() => {});
    await adminPool.end().catch(() => {});
    await dropDatabase(name);
  }
});

test("the verify operation's invariant queries run with the owner's privileges", {
  skip: !provisioned,
}, async () => {
  const { name, adminPool, pool } = await setupDatabase("invariants");
  try {
    await applyMigrations(pool);

    // The invariant tables are owned by ponte_owner and the administrator
    // holds no privileges on them: a direct read fails with 42501.
    await assert.rejects(
      () =>
        pool.query(
          `SELECT
             (SELECT count(*) FROM settlements WHERE transaction_hash IS NOT NULL)::text AS chain_hashes,
             (SELECT count(*) FROM route_decision_evidence)::text AS evidence_records,
             (SELECT count(*) FROM evidence_outbox)::text AS outbox_records`,
        ),
      (error: { code?: string }) => error.code === "42501",
    );

    // The full verify operation, run as the Aiven-like administrator, reads
    // the same invariants through the owner context and succeeds.
    const result = await runDatabaseOperation(
      pool,
      { operation: "verify" },
      { verifyMigrations },
    );
    assert.equal(result.ok, true, result.lines.join("\n"));
    const text = result.lines.join("\n");
    assert.match(text, /Schema current: \d+ migration\(s\) recorded, none pending/);
    assert.match(text, /Chain transactions: 0 \(expected 0\)/);
    assert.match(text, /evidence records: 0/);
    assert.match(text, /outbox records: 0/);

    // The invariant read is transaction-scoped: no temporary membership
    // survives the operation.
    await assertNoTemporaryMembership(pool);
  } finally {
    await pool.end().catch(() => {});
    await adminPool.end().catch(() => {});
    await dropDatabase(name);
  }
});
