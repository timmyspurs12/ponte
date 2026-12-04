import { Pool, type PoolClient } from "pg";
import { readFile, readdir } from "node:fs/promises";

/**
 * Forward-only migration runner.
 *
 * Importing this module has no side effects; `main` runs only when the file is
 * executed directly. That separation lets the test suite assert the ordering
 * guarantees without touching a database.
 */

/** One advisory-lock key for the whole schema; identical across all callers. */
export const MIGRATION_LOCK_KEY = 5832041;

/**
 * The role that owns every object created by a migration.
 *
 * Kept here rather than imported from the provisioning module so `migrate.ts`
 * stays free of any other import; the two constants are asserted equal in
 * `tests-backend/provisioning.test.ts`.
 */
export const MIGRATION_OWNER_ROLE = "ponte_owner";

export type MigrationResult = {
  /** Migration file names applied by this invocation, in order. */
  applied: string[];
  /** Migration file names already recorded before this invocation. */
  alreadyApplied: string[];
};

/**
 * Reads and validates the migration set. Names must be `NNN_snake_case.sql`
 * and are applied in lexical order, which is also numeric order for the
 * zero-padded prefix used by this repository.
 */
export async function listMigrationFiles(
  directory = "migrations",
): Promise<string[]> {
  return (await readdir(directory))
    .filter((name) => /^\d+_[a-z_]+\.sql$/.test(name))
    .sort();
}

/**
 * Ensures the connecting identity can `SET ROLE` to `ponte_owner` inside the
 * current transaction.
 *
 * A superuser, or a role that already holds a SET-enabled membership in
 * `ponte_owner` (e.g. `ponte_migrator`, which Phase 1 provisions with
 * SET=true), needs nothing. A non-superuser administrator that holds only the
 * automatic ADMIN OPTION membership gets a temporary SET-enabled self-grant
 * (`GRANT ponte_owner TO current_user WITH SET TRUE`) — a distinct
 * `pg_auth_members` row whose grantor is `current_user`.
 *
 * The caller must end the transaction with ROLLBACK (read paths) or with
 * `RESET ROLE` + `REVOKE ... GRANTED BY current_user` before COMMIT (the
 * migration path), so the temporary row never survives.
 */
async function ensureOwnerSetEnabled(db: PoolClient): Promise<void> {
  await db.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND rolsuper)
         AND NOT EXISTS (
           SELECT 1 FROM pg_auth_members
           WHERE roleid = '${MIGRATION_OWNER_ROLE}'::regrole
             AND member = current_user::regrole
             AND set_option = true
         ) THEN
        GRANT ${MIGRATION_OWNER_ROLE} TO current_user WITH INHERIT FALSE, SET TRUE;
      END IF;
    END $$;`);
}

/**
 * Runs a read-only callback as `ponte_owner` — the owner of the migration
 * ledger and every application object — and guarantees that no temporary
 * membership or any other change survives the call.
 *
 * The pattern is the established temporary self-grant one, reused from
 * `applyMigrations`:
 *
 * - one transaction on a checked-out client;
 * - the temporary SET-enabled `ponte_owner` self-grant (skipped for a
 *   superuser or an identity that already holds a SET-enabled membership);
 * - `SET LOCAL ROLE ponte_owner`, so the callback's reads execute with the
 *   owner's privileges on `ponte_owner`-owned objects;
 * - `ROLLBACK` on success **and** on every error path, so the temporary
 *   membership and the role switch both disappear;
 * - the client is released on every path.
 *
 * `SET LOCAL` is transaction-scoped, so a pooled connection is never returned
 * holding a different role — the same property the migration runner relies
 * on for PgBouncer transaction mode.
 */
export async function withOwnerReadContext<T>(
  pool: Pool,
  read: (db: PoolClient) => Promise<T>,
): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await ensureOwnerSetEnabled(db);
    await db.query(`SET LOCAL ROLE ${MIGRATION_OWNER_ROLE}`);
    const result = await read(db);
    await db.query("ROLLBACK");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

/**
 * Applies every pending migration inside **one** transaction guarded by a
 * transaction-scoped advisory lock.
 *
 * Properties that matter for the GitHub Actions path:
 *
 * - `pg_advisory_xact_lock` is released automatically at COMMIT/ROLLBACK, so
 *   it is compatible with PgBouncer transaction mode. No session-level lock or
 *   session `SET` is used anywhere in this function.
 * - The lock is taken *before* `schema_migrations` is created, so two
 *   concurrent operators serialize instead of racing.
 * - A failure rolls back the whole batch: the database never records a
 *   partially applied migration file.
 * - Only `INSERT`s into `schema_migrations` and the migration SQL itself are
 *   executed. This function never seeds, resets, or deletes anything.
 *
 * Migration identity (Phase 2 qualification):
 *
 * - The connecting identity must be either the bootstrap superuser or an
 *   approved non-superuser CREATEROLE / database administrator that holds
 *   (a) ADMIN OPTION on `ponte_dek_rewrap` and (b) `CREATE WITH GRANT
 *   OPTION` on the schema where the migration functions are created
 *   (typically `public`, owned by `pg_database_owner` on PostgreSQL 15+).
 *   A preflight check below fails explicitly when the identity lacks either
 *   authority, so migrations 008/009 never start halfway and die with a
 *   bare 42501.
 * - `ponte_migrator` is NOT a supported migration-provisioner identity for
 *   the full migration chain. It is the approved administrative
 *   application/bootstrap role (Phase 1: SET-enabled membership in
 *   `ponte_owner`), but it does not hold ADMIN OPTION on `ponte_dek_rewrap`
 *   or schema CREATE grant option. Running migrations 008/009 as
 *   `ponte_migrator` would fail mid-chain. Use the bootstrap superuser or a
 *   non-superuser database administrator with the required authorities.
 * - `SET LOCAL ROLE ponte_owner` is only permitted when the connecting role
 *   either is a superuser or holds a SET-enabled membership in `ponte_owner`.
 *   A non-superuser administrator holds automatic ADMIN OPTION on `ponte_owner`
 *   (granted by the bootstrap superuser), but ADMIN OPTION alone does **not**
 *   permit `SET ROLE`. This function therefore creates a *temporary*
 *   SET-enabled self-grant (`GRANT ponte_owner TO current_user WITH SET TRUE`)
 *   when no SET-enabled path already exists — the same Phase 1 pattern — and
 *   removes it again before COMMIT. The temporary grant is a distinct
 *   `pg_auth_members` row whose grantor is `current_user`, so the grantor-
 *   specific `REVOKE ... GRANTED BY current_user` removes only it and leaves
 *   the automatic ADMIN OPTION row (grantor = bootstrap superuser) intact.
 * - The temporary grant lives inside the migration transaction. A failure
 *   rolls it back with the rest of the batch; a success removes it explicitly
 *   before COMMIT, so no temporary membership survives a completed run.
 */
export async function applyMigrations(
  pool: Pool,
  directory = "migrations",
): Promise<MigrationResult> {
  const migrations = await listMigrationFiles(directory);
  const applied: string[] = [];
  const alreadyApplied: string[] = [];
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    /**
     * Non-superuser elevation: ensure the connecting identity can `SET ROLE` to
     * `ponte_owner` before the role switch below.
     *
     * A superuser, or a role that already holds a SET-enabled membership in
     * `ponte_owner` (e.g. `ponte_migrator`, which Phase 1 provisions with
     * SET=true), needs nothing. A non-superuser administrator that holds only
     * the automatic ADMIN OPTION membership gets a temporary SET-enabled
     * self-grant, created here and removed before COMMIT. The grant is
     * idempotent: re-running an already-applied batch finds no SET-enabled row
     * only if the previous run cleaned up correctly, in which case this
     * recreates and removes it again.
     */
    await ensureOwnerSetEnabled(db);
    /**
     * Migration-identity preflight (Phase 2 qualification).
     *
     * Migrations 008 and 009 use `SET LOCAL ROLE NONE` to return to the
     * authenticated session identity before granting temporary schema CREATE
     * and a temporary SET-enabled membership in `ponte_dek_rewrap`. That path
     * requires the connecting identity to hold ADMIN OPTION on
     * `ponte_dek_rewrap` (to grant the temporary membership) and `CREATE WITH
     * GRANT OPTION` on the schema where the functions are created (to grant
     * the temporary CREATE). `ponte_migrator` holds neither authority, so it
     * cannot run the full chain — it would fail halfway with a bare 42501.
     *
     * This preflight checks both authorities up front and fails with a clear,
     * explicit message before any migration SQL runs, rather than letting
     * migration 008 or 009 fail halfway through.
     */
    await db.query(`
      DO $$
      DECLARE
        v_schema text;
        v_dek_admin boolean;
        v_schema_create boolean;
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND rolsuper) THEN
          RETURN;
        END IF;

        -- Resolve the schema where migrations will create functions.
        -- This mirrors the resolution used in migrations 008/009.
        SELECT n.nspname::text INTO v_schema
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.proname = 'ponte_lock_routing_membership'
           AND n.nspname = current_schema();

        -- If no function exists yet (fresh database), use the current schema.
        IF v_schema IS NULL THEN
          v_schema := current_schema();
        END IF;

        -- Check ADMIN OPTION on ponte_dek_rewrap (needed for the temporary
        -- membership grant in migration 009).
        SELECT EXISTS (
          SELECT 1 FROM pg_auth_members
           WHERE roleid = 'ponte_dek_rewrap'::regrole
             AND member = current_user::regrole
             AND admin_option = true
        ) INTO v_dek_admin;

        -- Check CREATE WITH GRANT OPTION on the target schema (needed for
        -- the temporary CREATE grants in migrations 008 and 009).
        SELECT has_schema_privilege(current_user, v_schema, 'CREATE WITH GRANT OPTION')
          INTO v_schema_create;

        IF NOT v_dek_admin THEN
          RAISE EXCEPTION
            'Unsupported migration identity: current_user (%) lacks ADMIN OPTION on ponte_dek_rewrap. Migrations 008/009 require the connecting identity to be a superuser or an approved non-superuser administrator with ADMIN OPTION on ponte_dek_rewrap. ponte_migrator is the application bootstrap role and does not qualify.',
            current_user;
        END IF;

        IF NOT v_schema_create THEN
          RAISE EXCEPTION
            'Unsupported migration identity: current_user (%) lacks CREATE WITH GRANT OPTION on schema %. Migrations 008/009 require the connecting identity to be a superuser or an approved non-superuser administrator with schema grant authority (database owner).',
            current_user, v_schema;
        END IF;
      END $$;`);
    /**
     * Phase 2C.2B: every object is created by `ponte_owner`, not by whichever
     * login happened to hold the migration credential.
     *
     * Ownership is not cosmetic. The migration runner elevates with
     * `SET LOCAL ROLE ponte_owner` to run administrative reads and fixture
     * work; that only reaches the tables if `ponte_owner` owns them. When the
     * tables belong to the bootstrap superuser instead, the elevation succeeds
     * but sees nothing, which fails as a bare `42501` far from its cause.
     *
     * `SET LOCAL` is transaction-scoped, so the connection is never returned to
     * the pool elevated. It is issued *after* the temporary elevation grant
     * and before the advisory lock, so the lock and every migration statement
     * run as the owner.
     *
     * On a database where `ponte_owner` does not exist, the statement fails and
     * the whole batch rolls back: provisioning is a documented prerequisite, and
     * silently falling back to the connecting role is what produced ownerless
     * tables in the first place.
     */
    await db.query(`SET LOCAL ROLE ${MIGRATION_OWNER_ROLE}`);
    await db.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);
    await db.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    for (const file of migrations) {
      const name = file.slice(0, -4);
      const recorded = await db.query(
        "SELECT 1 FROM schema_migrations WHERE name=$1",
        [name],
      );
      if (recorded.rowCount) {
        alreadyApplied.push(name);
        continue;
      }
      await db.query(await readFile(`${directory}/${file}`, "utf8"));
      await db.query("INSERT INTO schema_migrations(name) VALUES($1)", [name]);
      applied.push(name);
    }
    /**
     * Remove the temporary SET-enabled self-grant before COMMIT so no
     * temporary membership survives a completed run. `RESET ROLE` reverts to
     * the connecting identity so the grantor-specific `REVOKE ... GRANTED BY
     * current_user` targets exactly the row this function created, leaving the
     * automatic ADMIN OPTION membership (grantor = bootstrap superuser)
     * untouched. The migration files end in the `ponte_owner` context, so the
     * `RESET ROLE` here is the transition back to the connecting identity.
     */
    await db.query("RESET ROLE");
    await db.query(
      `REVOKE ${MIGRATION_OWNER_ROLE} FROM current_user GRANTED BY current_user`,
    );
    await db.query("COMMIT");
    return { applied, alreadyApplied };
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}

export type MigrationVerification = {
  recorded: string[];
  pending: string[];
  /**
   * False on a database that has never been migrated. The distinction matters
   * to an operator scanning a first-run log: "no ledger yet" is a normal state
   * on a fresh Neon project, not a failure and not a truncated report.
   */
  ledgerPresent: boolean;
};

/**
 * Read-only reporting for operators: which migrations are recorded, and
 * whether any file on disk is missing from the database. Takes no lock and
 * writes nothing, so it is safe to run at any time.
 *
 * A brand-new database has no `schema_migrations` table at all. Touching it
 * directly raises `42P01` (`undefined_table`), which would turn the first
 * `verify` of the documented sequence — the run that is *supposed* to report
 * "nothing applied yet" — into a failure. The existence check therefore comes
 * first, and a missing ledger is reported as zero recorded migrations with
 * every file pending. That early return also means a fresh database never
 * assumes the `ponte_owner` role, which may not have been provisioned yet.
 *
 * The ledger itself is owned by `ponte_owner`, so the recorded-names read
 * runs through `withOwnerReadContext`: the connecting administrator (e.g. the
 * Aiven `avnadmin` identity) reads the ledger with the owner's privileges via
 * the temporary self-grant pattern, and the transaction is rolled back so no
 * temporary membership survives. Only that specific condition is tolerated. A
 * missing table is detected with `to_regclass`, which requires a working
 * connection; a refused connection, bad credentials, or a missing database
 * still propagates to the caller as an error, because suppressing those would
 * hide the very failures an operator needs to see.
 */
export async function verifyMigrations(
  pool: Pool,
  directory = "migrations",
): Promise<MigrationVerification> {
  const migrations = (await listMigrationFiles(directory)).map((file) =>
    file.slice(0, -4),
  );
  const ledger = await pool.query<{ present: boolean }>(
    "SELECT (to_regclass('schema_migrations') IS NOT NULL OR to_regclass('public.schema_migrations') IS NOT NULL) AS present",
  );
  if (ledger.rows[0]?.present !== true) {
    return { recorded: [], pending: [...migrations], ledgerPresent: false };
  }
  const result = await withOwnerReadContext(pool, (db) =>
    db.query<{ name: string }>("SELECT name FROM schema_migrations ORDER BY name"),
  );
  const recorded = result.rows.map((row) => row.name);
  return {
    recorded,
    pending: migrations.filter((name) => !recorded.includes(name)),
    ledgerPresent: true,
  };
}
