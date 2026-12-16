/**
 * Migration-identity preflight regression tests (Phase 2 qualification).
 *
 * `applyMigrations()` in `scripts/migrate.ts` includes a preflight that
 * checks the connecting identity holds the two authorities migrations 008
 * and 009 require:
 *
 *   1. ADMIN OPTION on `ponte_dek_rewrap` (to grant the temporary
 *      SET-enabled membership in migration 009).
 *   2. `CREATE WITH GRANT OPTION` on the schema where functions are
 *      created (to grant the temporary CREATE in migrations 008/009).
 *
 * These tests verify:
 *   - A supported non-superuser CREATEROLE/database administrator succeeds.
 *   - An identity with SET access to ponte_owner but without ADMIN OPTION
 *     on ponte_dek_rewrap is rejected.
 *   - An identity with ADMIN OPTION on ponte_dek_rewrap but without CREATE
 *     WITH GRANT OPTION on the schema is rejected.
 *   - An unsupported identity fails BEFORE migration 008 or 009 is applied.
 *   - No partial migration ledger or migration object is left after a
 *     preflight failure.
 *   - The existing superuser migration path is preserved.
 *
 * Requires `PONTE_BOOTSTRAP_DATABASE_URL`. When absent the suite skips.
 */

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { safePool } from "./helpers/safe-pool";
import {
  assertDisposableBootstrapTarget,
  guardedBootstrapClient,
  guardedBootstrapPool,
  guardedDerivedBootstrapPool,
  verifyDerivedDisposableDatabase,
  verifyDisposableBootstrapServer,
} from "./helpers/bootstrap-target";
import { applyMigrations } from "../scripts/migrate";
import {
  DEK_REWRAP_ROLE,
  OWNER_ROLE,
  ROUTING_LOCK_ROLE,
  APP_ROLE,
  APP_LOGIN_ROLE,
  MIGRATOR_ROLE,
  REWRAP_OPERATOR_ROLE,
} from "../src/server/database-provisioning";

const bootstrapUrl = process.env.PONTE_BOOTSTRAP_DATABASE_URL;

/** Derived-disposable-database policy for this suite's fresh databases. */
const MIGID_DERIVED_POLICY = { databasePrefix: "ponte_migid_" } as const;
const provisioned = Boolean(bootstrapUrl);
/** Verifies the bootstrap server's identity immediately before a mutation. */
async function verifyBootstrap(): Promise<void> {
  await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
    bootstrap!.query(sql),
  );
}


/** The bootstrap superuser connection, or undefined when not configured. */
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

/** All PONTE group roles that must exist for the preflight to work. */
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

/** The login roles (vs NOLOGIN group roles). */
const LOGIN_ROLES = [APP_LOGIN_ROLE, MIGRATOR_ROLE, REWRAP_OPERATOR_ROLE];

before(async () => {
  if (!provisioned) return;
  // Fail closed before any connection exists: an unapproved bootstrap
  // target must be rejected before CREATE/DROP DATABASE can be reached.
  assertDisposableBootstrapTarget(bootstrapUrl);
  bootstrap = guardedBootstrapPool(bootstrapUrl);
  await verifyBootstrap();
});

after(async () => {
  await bootstrap?.end().catch(() => {});
});

/** Creates a fresh disposable database. */
async function freshDatabase(prefix: string): Promise<{ name: string }> {
  // Re-verify immediately before CREATE DATABASE on a dedicated connection.
  assertDisposableBootstrapTarget(bootstrapUrl);
  const name = `ponte_migid_${prefix}_${randomUUID().slice(0, 8)}`;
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
 * Drops a test role and cleans up its cluster-wide memberships. Roles are
 * cluster-scoped, not database-scoped, so memberships in ponte_owner and
 * ponte_dek_rewrap persist across databases and must be removed.
 */
async function dropTestRole(roleName: string): Promise<void> {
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
    // Revoke all memberships involving the test role in both directions.
    const members = await admin.query(
      `SELECT am.roleid::regrole::text AS r FROM pg_auth_members am
        JOIN pg_roles m ON m.oid = am.member
       WHERE m.rolname = $1`,
      [roleName],
    );
    for (const row of members.rows as { r: string }[]) {
      await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
        admin.query(sql),
      );
      await admin
        .query(`REVOKE ${row.r} FROM ${roleName} CASCADE`)
        .catch(() => {});
    }
    const parents = await admin.query(
      `SELECT am.member::regrole::text AS m FROM pg_auth_members am
        JOIN pg_roles r ON r.oid = am.roleid
       WHERE r.rolname = $1`,
      [roleName],
    );
    for (const row of parents.rows as { m: string }[]) {
      await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
        admin.query(sql),
      );
      await admin
        .query(`REVOKE ${row.m} FROM ${roleName} CASCADE`)
        .catch(() => {});
    }
    // Drop owned objects and the role.
    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
      admin.query(sql),
    );
    await admin.query(`DROP OWNED BY ${roleName} CASCADE`).catch(() => {});
    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
      admin.query(sql),
    );
    await admin.query(`DROP ROLE IF EXISTS ${roleName}`).catch(() => {});
  } finally {
    await admin.end().catch(() => {});
  }
}

/**
 * Creates a fresh database with the minimal PONTE roles and a scratch
 * schema, then returns pools for the bootstrap superuser and the test role.
 *
 * Does NOT run full Phase 1 provisioning (which checks the cluster-wide
 * role graph). Instead, creates the roles directly with the approved
 * attributes so the preflight tests can control the test role's authorities
 * independently.
 */
async function setupDatabase(
  prefix: string,
  roleName: string,
  setupFn?: (admin: Pool, dbName: string) => Promise<void>,
): Promise<{ name: string; pool: Pool; admin: Pool }> {
  const { name } = await freshDatabase(prefix);

  // Derived BOOTSTRAP-ROLE connection (bootstrap credentials, fresh
  // `ponte_migid_` database): pass the derived-disposable-database policy
  // before the pool exists, then verify identity on this pool — the pool
  // the CREATE ROLE/GRANT statements below run on — before its first
  // mutation.
  const adminPool = guardedDerivedBootstrapPool(
    bootstrapUrl,
    name,
    MIGID_DERIVED_POLICY,
    (config) => safePool({ ...config, max: 1 }),
  );
  await verifyDerivedDisposableDatabase(
    bootstrapUrl,
    name,
    (identitySql) => adminPool.query(identitySql),
    MIGID_DERIVED_POLICY,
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

  // Create the scratch schema owned by ponte_owner and grant USAGE to
  // PUBLIC so any connecting role has current_schema() resolve correctly.
  await adminPool.query(
    `CREATE SCHEMA ${name}_schema AUTHORIZATION ${OWNER_ROLE}`,
  );
  await adminPool.query(`GRANT USAGE ON SCHEMA ${name}_schema TO PUBLIC`);

  // Grant CONNECT on the database to PUBLIC so the test role can connect.
  await adminPool.query(`GRANT CONNECT ON DATABASE ${name} TO PUBLIC`);

  // Run any custom setup (creating the test role, grants, etc.).
  if (setupFn) {
    await setupFn(adminPool, name);
  }

  // Create a pool connecting as the test role. The `options` parameter
  // sets search_path at connection time so it persists across every
  // connection the pool hands out (including the one applyMigrations uses).
  // Narrow exception (non-bootstrap role): this pool authenticates as the
  // suite's generated test role — never the bootstrap role — so the
  // derived bootstrap-role policy does not apply; the fresh database and
  // its role grants were created over the verified derived bootstrap pool
  // above.
  const pool = safePool({
    host: bootstrapParams!.host,
    port: bootstrapParams!.port,
    user: roleName,
    database: name,
    max: 2,
    options: `-c search_path=${name}_schema`,
  });
  return { name, pool, admin: adminPool };
}

describe("migration-identity preflight", () => {
  test("supported non-superuser CREATEROLE administrator succeeds", async () => {
    if (!provisioned) return; // skip

    const roleName = `migid_ok_${randomUUID().slice(0, 8)}`;
    const { name, pool, admin } = await setupDatabase(
      "ok",
      roleName,
      async (c, dbName) => {
        await c.query(
          `CREATE ROLE ${roleName} LOGIN CREATEROLE CREATEDB REPLICATION NOSUPERUSER NOBYPASSRLS`,
        );
        // Grant CREATE WITH GRANT OPTION on the scratch schema directly.
        // The scratch schema is owned by ponte_owner (not pg_database_owner),
        // so database ownership alone does not grant schema CREATE.
        await c.query(
          `GRANT CREATE ON SCHEMA ${dbName}_schema TO ${roleName} WITH GRANT OPTION`,
        );
        // Grant ADMIN OPTION on ponte_owner (for the elevation DO block)
        // and on ponte_dek_rewrap (for the preflight).
        await c.query(
          `GRANT ${OWNER_ROLE} TO ${roleName} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`,
        );
        await c.query(
          `GRANT ${DEK_REWRAP_ROLE} TO ${roleName} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`,
        );
      },
    );

    try {
      const result = await applyMigrations(pool);
      assert.ok(
        result.applied.length > 0,
        "migrations should be applied by the supported admin",
      );
      assert.ok(
        result.applied.includes("008_routing_lock_functions"),
        "migration 008 must be applied",
      );
      assert.ok(
        result.applied.includes("009_dek_wrapping_revisions"),
        "migration 009 must be applied",
      );
      assert.ok(
        result.applied.includes("010_payment_provider_sandbox"),
        "migration 010 must be applied",
      );
      assert.ok(
        result.applied.includes("011_intent_creation_lifecycle"),
        "migration 011 must be applied",
      );
      assert.ok(
        result.applied.includes("012_deferred_webhook_outcome"),
        "migration 012 must be applied",
      );
      assert.ok(
        result.applied.includes("013_adjustment_observation_identity"),
        "migration 013 must be applied",
      );
      assert.ok(
        result.applied.includes("014_planned_intent_expiry"),
        "migration 014 must be applied",
      );
      assert.ok(
        result.applied.includes("015_webhook_provider_payment_id"),
        "migration 015 must be applied",
      );
      assert.ok(
        result.applied.includes("016_adjustment_observation_ordering"),
        "migration 016 must be applied",
      );
    } finally {
      await pool.end().catch(() => {});
      await admin.end().catch(() => {});
      await dropDatabase(name);
      await dropTestRole(roleName);
    }
  });

  test("identity with SET access to ponte_owner but without ADMIN OPTION on ponte_dek_rewrap is rejected", async () => {
    if (!provisioned) return; // skip

    const roleName = `migid_noset_${randomUUID().slice(0, 8)}`;
    const { name, pool, admin } = await setupDatabase(
      "noset",
      roleName,
      async (c) => {
        await c.query(
          `CREATE ROLE ${roleName} LOGIN CREATEROLE CREATEDB REPLICATION NOSUPERUSER NOBYPASSRLS`,
        );
        // Grant a SET-enabled membership in ponte_owner (so the elevation
        // DO block does not need to create a temporary grant).
        await c.query(
          `GRANT ${OWNER_ROLE} TO ${roleName} WITH INHERIT FALSE, SET TRUE`,
        );
        // Do NOT grant ADMIN OPTION on ponte_dek_rewrap.
      },
    );

    try {
      await assert.rejects(
        () => applyMigrations(pool),
        (error: unknown) => {
          const msg = error instanceof Error ? error.message : String(error);
          assert.ok(
            msg.includes("ADMIN OPTION on ponte_dek_rewrap"),
            `expected preflight error about ADMIN OPTION, got: ${msg}`,
          );
          // RAISE EXCEPTION in PL/pgSQL returns P0001 (raise_exception).
          assert.equal(
            (error as { code?: string }).code,
            "P0001",
            "preflight RAISE EXCEPTION should return P0001",
          );
          return true;
        },
      );
    } finally {
      await pool.end().catch(() => {});
      await admin.end().catch(() => {});
      await dropDatabase(name);
      await dropTestRole(roleName);
    }
  });

  test("identity with ADMIN OPTION on ponte_dek_rewrap but without CREATE WITH GRANT OPTION on schema is rejected", async () => {
    if (!provisioned) return; // skip

    const roleName = `migid_noschema_${randomUUID().slice(0, 8)}`;
    const { name, pool, admin } = await setupDatabase(
      "noschema",
      roleName,
      async (c, dbName) => {
        // Transfer database ownership to ponte_owner BEFORE creating the test
        // role, so the test role never holds CREATE WITH GRANT OPTION on any
        // schema via pg_database_owner.
        await c.query(`ALTER DATABASE ${dbName} OWNER TO ${OWNER_ROLE}`);
        await c.query(
          `CREATE ROLE ${roleName} LOGIN CREATEROLE CREATEDB REPLICATION NOSUPERUSER NOBYPASSRLS`,
        );
        // Grant ADMIN OPTION on ponte_dek_rewrap and on ponte_owner
        // (for the elevation DO block).
        await c.query(
          `GRANT ${DEK_REWRAP_ROLE} TO ${roleName} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`,
        );
        await c.query(
          `GRANT ${OWNER_ROLE} TO ${roleName} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`,
        );
        // Explicitly revoke CREATE on the scratch schema and public to be
        // thorough.
        await c.query(
          `REVOKE CREATE ON SCHEMA ${dbName}_schema FROM ${roleName} CASCADE`,
        );
        await c.query(
          `REVOKE CREATE ON SCHEMA public FROM ${roleName} CASCADE`,
        );
      },
    );

    try {
      await assert.rejects(
        () => applyMigrations(pool),
        (error: unknown) => {
          const msg = error instanceof Error ? error.message : String(error);
          assert.ok(
            msg.includes("CREATE WITH GRANT OPTION on schema"),
            `expected preflight error about schema CREATE, got: ${msg}`,
          );
          assert.equal(
            (error as { code?: string }).code,
            "P0001",
            "preflight RAISE EXCEPTION should return P0001",
          );
          return true;
        },
      );
    } finally {
      await pool.end().catch(() => {});
      await admin.end().catch(() => {});
      await dropDatabase(name);
      await dropTestRole(roleName);
    }
  });

  test("unsupported identity fails before migration 008 or 009 is applied", async () => {
    if (!provisioned) return; // skip

    const roleName = `migid_unsupported_${randomUUID().slice(0, 8)}`;
    const { name, pool, admin } = await setupDatabase(
      "unsupported",
      roleName,
      async (c) => {
        await c.query(
          `CREATE ROLE ${roleName} LOGIN CREATEROLE CREATEDB REPLICATION NOSUPERUSER NOBYPASSRLS`,
        );
        // Grant ADMIN OPTION on ponte_owner so the elevation DO block
        // succeeds, but NOT on ponte_dek_rewrap so the preflight fails.
        await c.query(
          `GRANT ${OWNER_ROLE} TO ${roleName} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`,
        );
        // No ADMIN OPTION on ponte_dek_rewrap, no schema CREATE grant option.
      },
    );

    try {
      await assert.rejects(
        () => applyMigrations(pool),
        (error: unknown) => {
          const msg = error instanceof Error ? error.message : String(error);
          assert.ok(
            msg.includes("Unsupported migration identity"),
            `expected preflight error, got: ${msg}`,
          );
          return true;
        },
      );

      // Verify NO migration ledger or migration objects were created.
      // The preflight runs inside the transaction, so a failure rolls back
      // everything.
      const ledgerCheck = await admin.query(
        `SELECT to_regclass($1) AS ledger`,
        [`${name}_schema.schema_migrations`],
      );
      assert.equal(
        ledgerCheck.rows[0].ledger,
        null,
        "no migration ledger must exist after a preflight failure",
      );

      const fnCheck = await admin.query(
        `SELECT count(*)::int AS count FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = $1`,
        [`${name}_schema`],
      );
      assert.equal(
        fnCheck.rows[0].count,
        0,
        "no migration functions must exist after a preflight failure",
      );

      const tableCheck = await admin.query(
        `SELECT count(*)::int AS count FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind IN ('r','p')`,
        [`${name}_schema`],
      );
      assert.equal(
        tableCheck.rows[0].count,
        0,
        "no migration tables must exist after a preflight failure",
      );
    } finally {
      await pool.end().catch(() => {});
      await admin.end().catch(() => {});
      await dropDatabase(name);
      await dropTestRole(roleName);
    }
  });

  test("superuser migration path is preserved", async () => {
    if (!provisioned) return; // skip

    const { name } = await freshDatabase("superuser");
    // Derived BOOTSTRAP-ROLE connection: same derived-disposable-database
    // policy as setupDatabase, verified before the role loop below.
    const adminPool = guardedDerivedBootstrapPool(
      bootstrapUrl,
      name,
      MIGID_DERIVED_POLICY,
      (config) => safePool({ ...config, max: 1 }),
    );
    await verifyDerivedDisposableDatabase(
      bootstrapUrl,
      name,
      (identitySql) => adminPool.query(identitySql),
      MIGID_DERIVED_POLICY,
    );

    try {
      // Create minimal PONTE roles.
      for (const role of ALL_ROLES) {
        const isLogin = LOGIN_ROLES.includes(role);
        if (isLogin) {
          const inherit =
            role === REWRAP_OPERATOR_ROLE ? "NOINHERIT" : "INHERIT";
          await adminPool
            .query(`CREATE ROLE ${role} LOGIN ${inherit} ${HARD}`)
            .catch(() => {});
        } else {
          await adminPool
            .query(`CREATE ROLE ${role} NOLOGIN ${HARD}`)
            .catch(() => {});
        }
      }
      await adminPool.query(
        `CREATE SCHEMA ${name}_schema AUTHORIZATION ${OWNER_ROLE}`,
      );

      // Run migrations as the bootstrap superuser. The `options` parameter
      // sets search_path at connection time.
      const superPool = guardedDerivedBootstrapPool(
        bootstrapUrl,
        name,
        MIGID_DERIVED_POLICY,
        (config) => safePool({ ...config, max: 2, options: `-c search_path=${name}_schema` }),
      );
      await verifyDerivedDisposableDatabase(
        bootstrapUrl,
        name,
        (identitySql) => superPool.query(identitySql),
        MIGID_DERIVED_POLICY,
      );
      const result = await applyMigrations(superPool);
      assert.ok(
        result.applied.length > 0,
        "superuser must be able to run the full migration chain",
      );
      assert.ok(
        result.applied.includes("008_routing_lock_functions"),
        "migration 008 must be applied by superuser",
      );
      assert.ok(
        result.applied.includes("009_dek_wrapping_revisions"),
        "migration 009 must be applied by superuser",
      );
      assert.ok(
        result.applied.includes("010_payment_provider_sandbox"),
        "migration 010 must be applied by superuser",
      );
      assert.ok(
        result.applied.includes("011_intent_creation_lifecycle"),
        "migration 011 must be applied by superuser",
      );
      assert.ok(
        result.applied.includes("012_deferred_webhook_outcome"),
        "migration 012 must be applied by superuser",
      );
      assert.ok(
        result.applied.includes("013_adjustment_observation_identity"),
        "migration 013 must be applied by superuser",
      );
      assert.ok(
        result.applied.includes("014_planned_intent_expiry"),
        "migration 014 must be applied by superuser",
      );
      assert.ok(
        result.applied.includes("015_webhook_provider_payment_id"),
        "migration 015 must be applied by superuser",
      );
      assert.ok(
        result.applied.includes("016_adjustment_observation_ordering"),
        "migration 016 must be applied by superuser",
      );
      await superPool.end().catch(() => {});
    } finally {
      await adminPool.end().catch(() => {});
      await dropDatabase(name);
    }
  });
});
