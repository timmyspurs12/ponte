import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  applyMigrations,
  listMigrationFiles,
  MIGRATION_LOCK_KEY,
  verifyMigrations,
} from "../scripts/migrate";
import { runDatabaseOperation } from "../scripts/database-operation-runner";
import type { ProvisioningReport } from "../src/server/database-provisioning";
import type { Pool } from "pg";

/**
 * Structural guarantees for the migration runner and the operation runner.
 *
 * Every case here is about *what code exists and in what order it runs*, which
 * is exactly the property that a manual, unreviewable database operation
 * depends on. Nothing in this file connects to PostgreSQL; the two pool-shaped
 * fakes below never reach the network.
 */

/** Minimal `Pool` stand-in that records statements and returns scripted rows. */
function fakePool(
  respond: (text: string) => { rows?: unknown[] } = () => ({}),
): { pool: Pool; statements: string[] } {
  const statements: string[] = [];
  const client = {
    query: async (text: string | { text: string }) => {
      const sql = typeof text === "string" ? text : text.text;
      statements.push(sql);
      const result = respond(sql);
      return { rows: result.rows ?? [], rowCount: (result.rows ?? []).length };
    },
    release: () => {},
  };
  return {
    statements,
    pool: {
      connect: async () => client,
      query: async (text: string | { text: string }) => {
        const sql = typeof text === "string" ? text : text.text;
        statements.push(sql);
        const result = respond(sql);
        return {
          rows: result.rows ?? [],
          rowCount: (result.rows ?? []).length,
        };
      },
    } as unknown as Pool,
  };
}

test("migration names are ordered and strictly formatted", async () => {
  const files = await listMigrationFiles();
  assert.deepEqual(files, [...files].sort());
  assert.ok(files.length >= 6);
  for (const file of files) assert.match(file, /^\d+_[a-z_]+\.sql$/);
  // The authoritative schema starts at 001 and is contiguous.
  const numbers = files.map((file) => Number(file.slice(0, 3)));
  assert.deepEqual(
    numbers,
    numbers.map((_, index) => index + 1),
  );
});

test("migrations take the transaction-scoped lock before any schema change", async () => {
  const { pool, statements } = fakePool(() => ({ rows: [] }));
  await applyMigrations(pool, "migrations");

  const begin = statements.indexOf("BEGIN");
  const lock = statements.findIndex((sql) =>
    sql.startsWith("SELECT pg_advisory_xact_lock"),
  );
  const create = statements.findIndex((sql) =>
    sql.startsWith("CREATE TABLE IF NOT EXISTS schema_migrations"),
  );
  assert.ok(begin >= 0, "migrations must run inside a transaction");
  assert.ok(lock > begin, "the lock must be taken after BEGIN");
  assert.ok(create > lock, "the lock must be taken before schema work");
  assert.equal(statements.at(-1), "COMMIT");

  // A session-level lock would be released only at disconnect, which PgBouncer
  // transaction pooling cannot guarantee; it must never appear here.
  for (const sql of statements) {
    assert.equal(/pg_advisory_(?:lock|unlock)\s*\(/.test(sql), false, sql);
    /**
     * `SET LOCAL` is transaction-scoped: PostgreSQL reverts it at
     * COMMIT/ROLLBACK, so a pooled connection is never returned holding a
     * different role or parameter. That is precisely why PgBouncer transaction
     * mode tolerates it and why the Phase 2C.2B owner switch may use it.
     *
     * A bare `SET` (session-scoped) must still never appear: it would outlive
     * the transaction and leak into whatever the pooler hands the connection to
     * next. The distinction is asserted rather than assumed.
     */
    const isLocalSet = /^\s*SET\s+LOCAL\s/i.test(sql);
    assert.equal(
      /^\s*SET\s/i.test(sql) && !isLocalSet,
      false,
      `session-scoped SET is forbidden: ${sql}`,
    );
    assert.equal(/^\s*(?:DROP|TRUNCATE|DELETE)\b/i.test(sql), false, sql);
  }
  // The owner switch must happen inside the transaction, after BEGIN.
  const roleSwitch = statements.findIndex((sql) =>
    /^\s*SET\s+LOCAL\s+ROLE\s+ponte_owner/i.test(sql),
  );
  assert.ok(roleSwitch > begin, "the owner switch must follow BEGIN");
  assert.ok(
    roleSwitch < lock,
    "the owner switch must precede the advisory lock so schema work runs as the owner",
  );
  assert.equal(MIGRATION_LOCK_KEY, 5832041);
});

test("a failed migration rolls the whole batch back", async () => {
  const { pool, statements } = fakePool((sql) => {
    if (sql.startsWith("INSERT INTO schema_migrations")) {
      throw new Error("simulated failure");
    }
    return { rows: [] };
  });
  await assert.rejects(() => applyMigrations(pool));
  assert.equal(statements.at(-1), "ROLLBACK");
  assert.equal(statements.includes("COMMIT"), false);
});

test("an already recorded migration is not replayed", async () => {
  const files = await listMigrationFiles();
  const recorded = new Set(files.map((file) => file.slice(0, -4)));
  const { pool, statements } = fakePool((sql) => {
    if (sql.startsWith("SELECT 1 FROM schema_migrations")) {
      return { rows: [{}] };
    }
    if (sql.includes("to_regclass")) return { rows: [{ present: true }] };
    if (sql.includes("demo_memberships")) {
      return {
        rows: [
          { demo_memberships: "0", chain_hashes: "0", evidence_records: "0" },
        ],
      };
    }
    return { rows: [] };
  });
  const result = await applyMigrations(pool, "migrations");
  assert.equal(result.applied.length, 0);
  assert.equal(result.alreadyApplied.length, recorded.size);
  // No migration body and no schema_migrations INSERT ran.
  assert.equal(
    statements.some((sql) => sql.startsWith("INSERT INTO schema_migrations")),
    false,
  );
  // The only CREATE allowed is the idempotent ledger table itself.
  for (const sql of statements) {
    if (!/CREATE TABLE|ALTER TABLE/i.test(sql)) continue;
    assert.equal(
      sql.startsWith("CREATE TABLE IF NOT EXISTS schema_migrations"),
      true,
      sql,
    );
  }
});

test("verify is read-only and reports pending migrations", async () => {
  const { pool, statements } = fakePool((sql) => {
    if (sql.includes("to_regclass")) return { rows: [{ present: true }] };
    if (sql.startsWith("SELECT name FROM schema_migrations")) {
      return { rows: [{ name: "001_foundation" }] };
    }
    return { rows: [] };
  });
  const result = await verifyMigrations(pool);
  assert.deepEqual(result.recorded, ["001_foundation"]);
  assert.ok(result.pending.length >= 5);
  assert.equal(result.ledgerPresent, true);
  // The existence check precedes the read: on a fresh database the read would
  // raise 42P01 before the operator ever saw a report.
  assert.match(
    statements[0],
    /to_regclass\('(?:public\.)?schema_migrations'\)/,
  );
  // The ledger is owned by ponte_owner, so the read runs through the
  // temporary self-grant owner context: BEGIN, the SET-enabled grant, the
  // role switch, the read, and a ROLLBACK so nothing survives.
  const begin = statements.indexOf("BEGIN");
  const grant = statements.findIndex((sql) =>
    /GRANT\s+ponte_owner\s+TO\s+current_user\s+WITH\s+INHERIT\s+FALSE,\s+SET\s+TRUE/i.test(
      sql,
    ),
  );
  const roleSwitch = statements.findIndex((sql) =>
    /^\s*SET\s+LOCAL\s+ROLE\s+ponte_owner/i.test(sql),
  );
  const read = statements.findIndex((sql) =>
    sql.startsWith("SELECT name FROM schema_migrations"),
  );
  const rollback = statements.indexOf("ROLLBACK");
  assert.ok(begin >= 0, "the ledger read must run inside a transaction");
  assert.ok(grant > begin, "the SET-enabled self-grant must follow BEGIN");
  assert.ok(
    roleSwitch > grant,
    "the owner role switch must follow the temporary grant",
  );
  assert.ok(read > roleSwitch, "the ledger read must run as ponte_owner");
  assert.equal(rollback, statements.length - 1, "the transaction must roll back");
  // No session-scoped SET may appear: it would outlive the transaction and
  // leak into whatever the pooler hands the connection to next.
  for (const sql of statements) {
    assert.equal(
      /^\s*SET\s/i.test(sql) && !/^\s*SET\s+LOCAL\s/i.test(sql),
      false,
      `session-scoped SET is forbidden: ${sql}`,
    );
    assert.equal(
      /^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE)/i.test(sql),
      false,
      sql,
    );
  }
});

test("a never-migrated database is reported, not crashed", async () => {
  // Models a fresh Neon project: `schema_migrations` does not exist, so the
  // ledger read is skipped entirely and every file on disk is pending.
  const { pool, statements } = fakePool((sql) =>
    sql.includes("to_regclass") ? { rows: [{ present: false }] } : { rows: [] },
  );
  const result = await verifyMigrations(pool);
  assert.deepEqual(result.recorded, []);
  assert.equal(result.ledgerPresent, false);
  const files = await listMigrationFiles();
  assert.deepEqual(
    result.pending,
    files.map((file) => file.slice(0, -4)),
  );
  assert.equal(
    statements.some((sql) =>
      sql.startsWith("SELECT name FROM schema_migrations"),
    ),
    false,
    "reading a table that does not exist is what raised 42P01",
  );
  // The fresh path must not assume the owner role at all: `ponte_owner` may
  // not have been provisioned yet, and the early return happens before any
  // transaction, grant or role switch.
  for (const sql of statements) {
    assert.equal(/^\s*(BEGIN|GRANT|SET)\b/i.test(sql), false, sql);
    assert.equal(
      /^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE)/i.test(sql),
      false,
      sql,
    );
  }
});

test("a genuine connection failure is never suppressed", async () => {
  // Only a *missing table* is tolerated. A refused connection, bad credentials
  // or a missing database must still reach the operator.
  const failure = Object.assign(new Error("connect ECONNREFUSED"), {
    code: "ECONNREFUSED",
  });
  const pool = {
    query: async () => {
      throw failure;
    },
  } as unknown as Pool;
  await assert.rejects(() => verifyMigrations(pool), /ECONNREFUSED/);
});

test("the migrate operation applies forward-only and reports a summary", async () => {
  const { pool, statements } = fakePool();
  const result = await runDatabaseOperation(
    pool,
    { operation: "migrate" },
    {
      verifyMigrations,
      applyMigrations: async () => ({
        applied: ["006_github_external_identities"],
        alreadyApplied: ["001_foundation"],
      }),
    },
  );
  assert.equal(result.ok, true);
  assert.match(result.lines[0], /Applied 1 migration/);
  assert.deepEqual(statements, []);
});

test("verify reports schema and chain invariants without writing", async () => {
  const { pool, statements } = fakePool((sql) => {
    if (sql.startsWith("SELECT name FROM schema_migrations")) {
      return { rows: [{ name: "001_foundation" }] };
    }
    if (sql.includes("to_regclass('public.settlements')")) {
      return { rows: [{ present: true }] };
    }
    if (sql.includes("chain_hashes")) {
      return {
        rows: [
          {
            chain_hashes: "0",
            evidence_records: "0",
            outbox_records: "0",
          },
        ],
      };
    }
    return { rows: [] };
  });
  const result = await runDatabaseOperation(
    pool,
    { operation: "verify" },
    {
      verifyMigrations: async () => ({
        recorded: ["001_foundation", "002_operational_tables"],
        pending: [],
        ledgerPresent: true,
      }),
    },
  );
  assert.equal(result.ok, true);
  assert.match(result.lines.join(" "), /2 migration\(s\) recorded/);
  assert.match(result.lines.join(" "), /Chain transactions: 0/);
  // No global membership claim: a first-time viewer legitimately creates one,
  // and `verify` was not told which tenant to look at.
  assert.equal(/memberships/i.test(result.lines.join(" ")), false);
  for (const sql of statements) {
    assert.equal(
      /^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)/i.test(sql),
      false,
      sql,
    );
    assert.equal(/FROM memberships/i.test(sql), false, sql);
  }
});

test("verify on a fresh database succeeds and lists every pending file", async () => {
  const { pool, statements } = fakePool((sql) => {
    if (sql.includes("today_marker")) return { rows: [{ present: false }] };
    if (sql.includes("to_regclass('public.settlements')")) {
      return { rows: [{ present: false }] };
    }
    if (sql.includes("chain_hashes")) {
      return {
        rows: [
          { chain_hashes: "0", evidence_records: "0", outbox_records: "0" },
        ],
      };
    }
    return { rows: [] };
  });
  const files = (await listMigrationFiles()).map((file) => file.slice(0, -4));
  const result = await runDatabaseOperation(
    pool,
    { operation: "verify" },
    {
      verifyMigrations: async () => ({
        recorded: [],
        pending: files,
        ledgerPresent: false,
      }),
    },
  );
  assert.equal(result.ok, true, result.lines.join("\n"));
  const text = result.lines.join("\n");
  assert.match(text, /never been migrated/);
  assert.match(
    text,
    /Not yet applied: all \d+ migration\(s\) on disk are pending/,
  );
  for (const name of files) assert.ok(text.includes(name), name);
  assert.match(text, /Nothing was written/);
  // No DDL and no mutation, even though the schema is empty.
  for (const sql of statements) {
    assert.equal(
      /^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE)/i.test(sql),
      false,
      sql,
    );
  }
});

test("verify reports a partially migrated database without failing", async () => {
  const { pool } = fakePool((sql) => {
    if (sql.includes("to_regclass('public.settlements')")) {
      return { rows: [{ present: true }] };
    }
    if (sql.includes("chain_hashes")) {
      return {
        rows: [
          { chain_hashes: "0", evidence_records: "0", outbox_records: "0" },
        ],
      };
    }
    return { rows: [] };
  });
  const result = await runDatabaseOperation(
    pool,
    { operation: "verify" },
    {
      verifyMigrations: async () => ({
        recorded: ["001_foundation"],
        pending: ["002_operational_tables"],
        ledgerPresent: true,
      }),
    },
  );
  assert.equal(result.ok, true);
  assert.match(result.lines.join(" "), /1 migration\(s\) recorded; 1 pending/);
});

test("tenant operations refuse to run before the schema is current", async () => {
  const { pool } = fakePool((sql) =>
    sql.includes("to_regclass") ? { rows: [{ present: true }] } : { rows: [] },
  );
  let bootstrapped = false;
  const result = await runDatabaseOperation(
    pool,
    { operation: "business-bootstrap", businessId: "id", businessName: "name" },
    {
      verifyMigrations: async () => ({
        recorded: ["001_foundation"],
        pending: ["006_github_external_identities"],
        ledgerPresent: true,
      }),
      bootstrapBusiness: async () => {
        bootstrapped = true;
        return { created: true };
      },
    },
  );
  assert.equal(result.ok, false);
  assert.match(result.lines[0], /Run the migrate operation first/);
  assert.equal(bootstrapped, false, "no tenant write may precede a migration");
});

/**
 * A structural provisioning report, shaped like the real catalogue read-back.
 * Only the fields the operation runner reads back (`phase`, `roles`,
 * `serverVersionNum`, `stepsApplied`) are populated; the remaining report
 * fields are irrelevant to the runner's output and are filled by the cast.
 */
function fakeProvisioningReport(
  phase: "phase1" | "phase2",
): ProvisioningReport {
  return {
    phase,
    serverVersionNum: 160000,
    roles: {
      ponte_owner: {
        exists: true,
        canLogin: false,
        superuser: false,
        createdb: false,
        createrole: false,
        replication: false,
        bypassrls: false,
      },
      ponte_app_login: {
        exists: true,
        canLogin: true,
        superuser: false,
        createdb: false,
        createrole: false,
        replication: false,
        bypassrls: false,
      },
    },
    stepsApplied: [1, 2, 3],
  } as unknown as ProvisioningReport;
}

test("provision-roles-phase-1 runs on an unmigrated database, before any verification", async () => {
  const { pool } = fakePool();
  let phase: string | undefined;
  let verificationCalled = false;
  const result = await runDatabaseOperation(
    pool,
    { operation: "provision-roles-phase-1" },
    {
      verifyMigrations: async () => {
        verificationCalled = true;
        throw new Error("verifyMigrations must not run for phase 1");
      },
      provisionRoles: async (_pool, requested) => {
        phase = requested;
        return fakeProvisioningReport("phase1");
      },
    },
  );
  assert.equal(result.ok, true);
  assert.equal(phase, "phase1");
  assert.equal(
    verificationCalled,
    false,
    "phase 1 must not gate on migrations",
  );
  assert.match(result.lines[0], /Role provisioning phase phase1 applied/);
  assert.match(result.lines[1], /ponte_owner: present/);
  assert.match(result.lines[1], /ponte_app_login: present \(LOGIN\)/);
});

test("provision-roles-phase-2 refuses while migrations are pending", async () => {
  const { pool } = fakePool((sql) =>
    sql.includes("to_regclass") ? { rows: [{ present: true }] } : { rows: [] },
  );
  let provisioned = false;
  const result = await runDatabaseOperation(
    pool,
    { operation: "provision-roles-phase-2" },
    {
      verifyMigrations: async () => ({
        recorded: ["001_foundation"],
        pending: ["006_github_external_identities"],
        ledgerPresent: true,
      }),
      provisionRoles: async () => {
        provisioned = true;
        return fakeProvisioningReport("phase2");
      },
    },
  );
  assert.equal(result.ok, false);
  assert.match(result.lines[0], /Run the migrate operation first/);
  assert.equal(provisioned, false, "phase 2 may not run before migrations");
});

test("provision-roles-phase-2 runs after the schema is current", async () => {
  const { pool } = fakePool((sql) =>
    sql.includes("to_regclass") ? { rows: [{ present: true }] } : { rows: [] },
  );
  let phase: string | undefined;
  const result = await runDatabaseOperation(
    pool,
    { operation: "provision-roles-phase-2" },
    {
      verifyMigrations: async () => ({
        recorded: ["001_foundation", "006_github_external_identities"],
        pending: [],
        ledgerPresent: true,
      }),
      provisionRoles: async (_pool, requested) => {
        phase = requested;
        return fakeProvisioningReport("phase2");
      },
    },
  );
  assert.equal(result.ok, true);
  assert.equal(phase, "phase2");
  assert.match(result.lines[0], /Role provisioning phase phase2 applied/);
});

test("a failed provisioning phase is reported without leaking connection details", async () => {
  const { pool } = fakePool();
  const result = await runDatabaseOperation(
    pool,
    { operation: "provision-roles-phase-1" },
    {
      verifyMigrations: async () => ({
        recorded: [],
        pending: [],
        ledgerPresent: false,
      }),
      provisionRoles: async () => {
        throw new Error(
          'connection to host "db.neon.tech" refused: password authentication failed for user "ponte_app_login"',
        );
      },
    },
  );
  assert.equal(result.ok, false);
  assert.match(result.lines[0], /Role provisioning phase 1 failed/);
  for (const line of result.lines) {
    assert.doesNotMatch(line, /password authentication failed/i);
    assert.doesNotMatch(line, /db\.neon\.tech/);
    assert.doesNotMatch(line, /ponte_app_login"/);
  }
});

test("provisioning output is structural and never contains credentials", async () => {
  const { pool } = fakePool((sql) =>
    sql.includes("to_regclass") ? { rows: [{ present: true }] } : { rows: [] },
  );
  const result = await runDatabaseOperation(
    pool,
    { operation: "provision-roles-phase-2" },
    {
      verifyMigrations: async () => ({
        recorded: ["001_foundation"],
        pending: [],
        ledgerPresent: true,
      }),
      provisionRoles: async () => fakeProvisioningReport("phase2"),
    },
  );
  assert.equal(result.ok, true);
  for (const line of result.lines) {
    assert.doesNotMatch(line, /password/i);
    assert.doesNotMatch(line, /postgres:\/\//);
    assert.doesNotMatch(line, /neon\.tech/);
  }
});

test("business bootstrap creates no user or membership", async () => {
  const { pool } = fakePool((sql) =>
    sql.includes("to_regclass") ? { rows: [{ present: true }] } : { rows: [] },
  );
  const result = await runDatabaseOperation(
    pool,
    {
      operation: "business-bootstrap",
      businessId: "8a1f3d62-6c4b-4c1e-9f3d-2b7c5a0e4d18",
      businessName: "Acme Comércio Ltda",
    },
    {
      verifyMigrations: async () => ({
        recorded: ["001_foundation"],
        pending: [],
        ledgerPresent: true,
      }),
      bootstrapBusiness: async (_pool, input) => {
        assert.equal(input.businessName, "Acme Comércio Ltda");
        return { created: true };
      },
    },
  );
  assert.equal(result.ok, true);
  assert.match(result.lines[0], /no user or membership row is created here/);
});

test("demo bootstrap reports counts and never enables the demo flag", async () => {
  const { pool } = fakePool((sql) =>
    sql.includes("to_regclass") ? { rows: [{ present: true }] } : { rows: [] },
  );
  const result = await runDatabaseOperation(
    pool,
    {
      operation: "demo-bootstrap",
      businessId: "8bd1f0f2-4c3a-5f6e-9b57-2f5f1a7c9d01",
      businessName: "PONTE Public Demo",
    },
    {
      verifyMigrations: async () => ({
        recorded: ["001_foundation"],
        pending: [],
        ledgerPresent: true,
      }),
      bootstrapDemo: async () => ({
        created: true,
        verified: true,
        invoices: 6,
        quotes: 2,
        payments: 3,
        settlements: 2,
      }),
    },
  );
  assert.equal(result.ok, true);
  assert.match(
    result.lines[0],
    /6 invoices, 2 quotes, 3 payments, 2 settlements/,
  );
  // The command prints the ordering instruction; it does not perform it.
  assert.match(result.lines[1], /only after this step succeeds/);
});

test("the local seed path is unreachable on a hosted runtime", () => {
  const source = readFileSync("scripts/database.ts", "utf8");
  // The seeding branch exists for local/CI use and is guarded by RENDER.
  assert.match(source, /hosted && seed/);
  assert.match(source, /Seeding refused/);
  // It must never be possible to reach a seed through the workflow runner.
  const runner = readFileSync("scripts/database-operation-runner.ts", "utf8");
  // The runner's header names the forbidden commands to document that it never
  // calls them; what matters is that no import or invocation exists.
  assert.equal(
    /import\s+.*(?:seed-fixtures|reset-database)/.test(runner),
    false,
  );
  assert.equal(/#!\/usr\/bin\/env\s+node/.test(runner), false);
  for (const call of [
    "npm run db:seed",
    "npm run db:reset",
    "npm run db:fixtures",
  ]) {
    assert.equal(runner.includes(call), false, call);
  }
});

test("the workflow runner imports no seeding or reset module", () => {
  const runner = readFileSync("scripts/database-operation-runner.ts", "utf8");
  // Every top-level import in the runner must be side-effect free: no pooling,
  // no provisioning modules. Those are loaded lazily inside a handler.
  const topLevelImports = [...runner.matchAll(/^import .*$/gm)].map(
    (match) => match[0],
  );
  for (const statement of topLevelImports) {
    // A type-only import is erased at compile time and pulls in nothing.
    if (statement.startsWith("import type")) continue;
    assert.equal(
      /(seed-fixtures|reset-database|bootstrap-production-business|bootstrap-public-demo|\bpg\b)/.test(
        statement,
      ),
      false,
      statement,
    );
  }
  for (const lazyImport of [
    "./migrate",
    "./production-business-bootstrap",
    "./production-demo-bootstrap",
  ]) {
    assert.equal(
      runner.includes(`import("${lazyImport}")`),
      true,
      `${lazyImport} must be imported lazily`,
    );
  }
});

test("the operation CLI refuses to run outside GitHub Actions", () => {
  const source = readFileSync("scripts/manual-database-operations.ts", "utf8");
  assert.match(source, /PONTE_DB_OPS_FORCE_LOCAL/);
  assert.match(source, /GITHUB_ACTIONS/);
  assert.match(source, /guardOperation/);
  // The URL is resolved through resolveAdminTransport (which reads
  // PONTE_ADMIN_DATABASE_URL explicitly, never silently falling back to
  // DATABASE_URL for remote endpoints), and the Pool is built from
  // adminPoolOptions — never from `new Pool(connectionString)` directly.
  assert.match(source, /resolveAdminTransport\(process\.env\)/);
  assert.match(source, /adminPoolOptions/);
  assert.equal(
    /new\s+Pool\s*\(\s*process\.env\.DATABASE_URL/.test(source),
    false,
    "the CLI must not build a Pool directly from DATABASE_URL",
  );
  assert.equal(/console\.log\([^)]*DATABASE_URL/.test(source), false);
});

test("the migration CLI keeps local seeding but refuses it when hosted", () => {
  const source = readFileSync("scripts/database.ts", "utf8");
  assert.match(source, /resolveAdminTransport/);
  assert.match(source, /adminPoolOptions/);
  assert.match(source, /--verify/);
  // The three local seed inserts survive for CI; each is ON CONFLICT DO NOTHING.
  assert.equal((source.match(/INSERT INTO/g) ?? []).length, 3);
  assert.match(source, /admin@example|local@example\.invalid/);
  assert.match(source, /ON CONFLICT DO NOTHING/g);
  // The CI job relies on `db:seed` printing this exact phrase.
  assert.match(source, /Database migrated/);
});

/**
 * The destructive-statement scanner runs over the RAW migration text —
 * comments and string literals included — because a single-quoted payload
 * such as `EXECUTE 'DROP TABLE …'` is exactly what must be caught. The only
 * exceptions are the two documented, non-executable occurrences below; each
 * is pinned to its file and count so neither drift nor an unexpected extra
 * occurrence can silently widen the list.
 */
const ALLOWED_DESTRUCTIVE_OCCURRENCES: ReadonlyArray<{
  readonly file: string;
  readonly occurrence: string;
  readonly count: number;
  readonly why: string;
}> = [
  {
    file: "019_evidence_outbox_audit.sql",
    occurrence:
      "-- legitimate outbox DELETE/TRUNCATE once audit rows exist (RESTRICT) or destroy",
    count: 1,
    why: "design comment: why the audit table carries no FK to evidence_outbox",
  },
  {
    file: "019_evidence_outbox_audit.sql",
    occurrence: "HAS_TABLE_PRIVILEGE(V_ROLE, V_RELID, 'TRUNCATE')",
    count: 1,
    why: "privilege-type argument of the in-migration table-privilege verification",
  },
];

/** Offsets of every occurrence of `needle` in `haystack`. */
function offsetsOf(haystack: string, needle: string): number[] {
  const offsets: number[] = [];
  for (
    let at = haystack.indexOf(needle);
    at !== -1;
    at = haystack.indexOf(needle, at + 1)
  ) {
    offsets.push(at);
  }
  return offsets;
}

/**
 * Every `DROP TABLE`/`TRUNCATE` occurrence in `sql` that is not covered by a
 * documented exception for `file`, each with line context. An empty array
 * means the file passes; nothing is ever stripped before scanning.
 */
function uncoveredDestructiveOccurrences(file: string, sql: string): string[] {
  const upper = sql.toUpperCase();
  const allowed = ALLOWED_DESTRUCTIVE_OCCURRENCES.filter(
    (entry) => entry.file === file,
  );
  // Pin the documented exceptions themselves: exactly `count` copies each.
  for (const entry of allowed) {
    const needle = entry.occurrence.toUpperCase();
    const found = offsetsOf(upper, needle).length;
    assert.equal(
      found,
      entry.count,
      `${file}: documented exception expected ${entry.count}×, found ${found}×: ${entry.why}`,
    );
  }
  const covering = allowed.flatMap((entry) => {
    const needle = entry.occurrence.toUpperCase();
    return offsetsOf(upper, needle).map(
      (start) => [start, start + needle.length] as const,
    );
  });
  const uncovered: string[] = [];
  for (const phrase of ["DROP TABLE", "TRUNCATE"] as const) {
    for (const at of offsetsOf(upper, phrase)) {
      if (covering.some(([start, end]) => at >= start && at < end)) {
        continue;
      }
      const lineStart = upper.lastIndexOf("\n", at) + 1;
      const lineEnd = upper.indexOf("\n", at);
      const line = upper.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
      uncovered.push(`${phrase} @ ${file} offset ${at} (line: ${line.trim()})`);
    }
  }
  return uncovered;
}

test("migration SQL files contain no destructive or seeding statements", () => {
  for (const file of readdirSync("migrations")) {
    const sql = readFileSync(`migrations/${file}`, "utf8");
    assert.deepEqual(
      uncoveredDestructiveOccurrences(file, sql),
      [],
      `${file} contains an undocumented destructive statement`,
    );
  }
});

test("destructive-statement scanner catches single-quoted dynamic SQL", () => {
  // D1 regression: the former scanner stripped every '…' literal first, so
  // dynamic-SQL payloads — and, through an apostrophe in earlier prose, even
  // later legitimate text — escaped the scan entirely.
  const payloads: ReadonlyArray<readonly [string, string]> = [
    ["DROP TABLE", "DO $$ BEGIN EXECUTE 'DROP TABLE evidence_outbox'; END $$;"],
    [
      "TRUNCATE",
      "DO $$ BEGIN EXECUTE 'TRUNCATE TABLE evidence_outbox'; END $$;",
    ],
    // The precise D1 failure: an apostrophe in prose used to swallow text up
    // to the next quote, hiding this statement from the old scanner.
    [
      "DROP TABLE",
      "-- owner's analysis\nDROP TABLE evidence_outbox;\nSELECT 'ok';",
    ],
  ];
  for (const [phrase, sql] of payloads) {
    const found = uncoveredDestructiveOccurrences("synthetic.sql", sql);
    assert.equal(
      found.length,
      1,
      `expected one ${phrase} finding in ${JSON.stringify(sql)}, got: ${JSON.stringify(found)}`,
    );
    assert.ok(
      found[0].startsWith(`${phrase} @`),
      `expected a ${phrase} finding, got: ${found[0]}`,
    );
  }
});

/* -------------------------------------------------------------------------- *
 * demo-verify
 *
 * The read-only operation added in Phase 1.3.9.1. Every case below is about
 * what it does *not* do: it never writes, never asserts anything global, and
 * never reports a demo membership count for a tenant it was not given.
 * -------------------------------------------------------------------------- */

const demoBusiness = {
  businessId: "5b0c7d84-9e21-4f3a-8c6d-1a2b3c4d5e6f",
  businessName: "PONTE Public Demo",
};

const demoResult = {
  created: false,
  verified: true as const,
  invoices: 6,
  quotes: 2,
  payments: 3,
  settlements: 2,
};

/** Pool that answers the scoped invariant query with the given counts. */
function demoVerifyPool(overrides: Record<string, string> = {}) {
  const row = {
    demo_memberships: "0",
    business_rows: "1",
    chain_hashes: "0",
    evidence_records: "0",
    outbox_records: "0",
    transaction_hashes: "0",
    ...overrides,
  };
  return fakePool((sql) =>
    sql.includes("demo_memberships") ? { rows: [row] } : { rows: [] },
  );
}

test("demo-verify reads the tenant, writes nothing, and reports its counts", async () => {
  const { pool, statements } = demoVerifyPool({ demo_memberships: "2" });
  const calls: Array<{ verifyOnly: boolean; businessId: string }> = [];
  const result = await runDatabaseOperation(
    pool,
    { operation: "demo-verify", ...demoBusiness },
    {
      verifyMigrations: async () => ({
        recorded: ["001_foundation"],
        pending: [],
        ledgerPresent: true,
      }),
      bootstrapDemo: async (_pool, input, options) => {
        calls.push({
          verifyOnly: options.verifyOnly,
          businessId: input.businessId,
        });
        return demoResult;
      },
    },
  );

  assert.equal(result.ok, true, result.lines.join("\n"));
  // The content check is delegated to the provisioning module in verify mode:
  // that is what keeps one definition of "the expected demo content".
  assert.deepEqual(calls, [
    { verifyOnly: true, businessId: demoBusiness.businessId },
  ]);
  const text = result.lines.join("\n");
  assert.match(text, /6 invoices, 2 quotes, 3 payments, 2 settlements/);
  // A real viewer's membership is reported, not judged, and only for the
  // tenant the operator named.
  assert.match(text, /Demo memberships for this tenant: 2/);
  assert.match(text, /Read-only: this operation wrote nothing/);
  assert.match(text, /did not change PONTE_PUBLIC_DEMO_READ_ONLY/);

  // Every statement is a SELECT. No DDL, no DML, no lock, no transaction
  // control that could imply a write.
  for (const sql of statements) {
    assert.equal(
      /^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|SET|BEGIN|COMMIT|ROLLBACK)/i.test(
        sql,
      ),
      false,
      sql,
    );
  }
});

test("demo-verify refuses when a simulated settlement claims a transaction", async () => {
  const { pool } = demoVerifyPool({ chain_hashes: "1" });
  const result = await runDatabaseOperation(
    pool,
    { operation: "demo-verify", ...demoBusiness },
    {
      verifyMigrations: async () => ({
        recorded: ["001_foundation"],
        pending: [],
        ledgerPresent: true,
      }),
      bootstrapDemo: async () => demoResult,
    },
  );
  assert.equal(result.ok, false);
  assert.match(result.lines[0], /transaction hash/);
  assert.match(result.lines[0], /Nothing was written/);
});

test("demo-verify refuses when evidence or outbox rows reference the demo", async () => {
  const scenarios: Array<Record<string, string>> = [
    { evidence_records: "1" },
    { outbox_records: "1" },
  ];
  for (const overrides of scenarios) {
    const { pool } = demoVerifyPool(overrides);
    const result = await runDatabaseOperation(
      pool,
      { operation: "demo-verify", ...demoBusiness },
      {
        verifyMigrations: async () => ({
          recorded: ["001_foundation"],
          pending: [],
          ledgerPresent: true,
        }),
        bootstrapDemo: async () => demoResult,
      },
    );
    assert.equal(result.ok, false, JSON.stringify(overrides));
    assert.match(result.lines[0], /evidence/);
  }
});

test("demo-verify refuses a drifted payload and a mismatched tenant", async () => {
  // Wrong number of invoices for the fixture: the module's exact check and the
  // runner's own comparison both matter, so simulate a module that returned a
  // plausible-but-wrong shape.
  const { pool } = demoVerifyPool();
  const drifted = await runDatabaseOperation(
    pool,
    { operation: "demo-verify", ...demoBusiness },
    {
      verifyMigrations: async () => ({
        recorded: ["001_foundation"],
        pending: [],
        ledgerPresent: true,
      }),
      bootstrapDemo: async () => ({ ...demoResult, invoices: 5 }),
    },
  );
  assert.equal(drifted.ok, false);
  assert.match(drifted.lines[0], /expected 6 invoices/);

  // A tenant that does not match the configured demo UUID is refused before
  // any query, even though the dispatch guard normally catches it first.
  const mismatched = await runDatabaseOperation(
    pool,
    {
      operation: "demo-verify",
      ...demoBusiness,
      configuredDemoBusinessId: "9f4e2d10-6b8c-4a7e-b3d1-0c2e5f7a9b13",
    },
    {
      verifyMigrations: async () => ({
        recorded: ["001_foundation"],
        pending: [],
        ledgerPresent: true,
      }),
      bootstrapDemo: async () => demoResult,
    },
  );
  assert.equal(mismatched.ok, false);
  assert.match(mismatched.lines[0], /PONTE_PUBLIC_DEMO_BUSINESS_ID/);
});

test("demo-verify refuses on an un-migrated database and never writes", async () => {
  const { pool, statements } = demoVerifyPool();
  let called = false;
  const result = await runDatabaseOperation(
    pool,
    { operation: "demo-verify", ...demoBusiness },
    {
      verifyMigrations: async () => ({
        recorded: [],
        pending: ["001_foundation"],
        ledgerPresent: false,
      }),
      bootstrapDemo: async () => {
        called = true;
        return demoResult;
      },
    },
  );
  assert.equal(result.ok, false);
  assert.match(result.lines[0], /schema is not current/);
  assert.equal(called, false);
  assert.deepEqual(statements, []);
});

test("demo-verify works after the public demo is enabled", async () => {
  // The guard does not take the flag as input at all; the demo preflight does,
  // and relaxes only for verifyOnly. Assert both halves so enabling the demo
  // can never break the verification step that follows it.
  const { pool } = demoVerifyPool();
  const result = await runDatabaseOperation(
    pool,
    { operation: "demo-verify", ...demoBusiness },
    {
      verifyMigrations: async () => ({
        recorded: ["001_foundation"],
        pending: [],
        ledgerPresent: true,
      }),
      bootstrapDemo: async () => demoResult,
    },
  );
  assert.equal(result.ok, true, result.lines.join("\n"));
  const { guardOperation } =
    await import("../scripts/deployment-workflow-guards");
  const guarded = guardOperation({
    eventName: "workflow_dispatch",
    ref: "refs/heads/main",
    actor: "octocat",
    operatorAllowlist: "octocat",
    operation: "demo-verify",
    businessId: demoBusiness.businessId,
    businessName: demoBusiness.businessName,
    confirmation: "",
    administratorBusinessId: "1d2e3f40-5a6b-4c7d-8e9f-0a1b2c3d4e5f",
    demoBusinessId: demoBusiness.businessId,
  });
  assert.equal(guarded.ok, true);
  if (guarded.ok) assert.equal(guarded.operation.readOnly, true);
});

test("verify never queries a table it has not proved exists", async () => {
  // Regression: tolerating a missing schema_migrations table is not enough if
  // the next statement reads settlements. On a fresh Neon project both are
  // missing, so the invariant query must be gated on table existence too.
  const { pool, statements } = fakePool((sql) =>
    sql.includes("to_regclass('public.settlements')")
      ? { rows: [{ present: false }] }
      : { rows: [] },
  );
  const result = await runDatabaseOperation(
    pool,
    { operation: "verify" },
    {
      verifyMigrations: async () => ({
        recorded: [],
        pending: ["001_foundation"],
        ledgerPresent: false,
      }),
    },
  );
  assert.equal(result.ok, true);
  assert.equal(
    statements.some((sql) => /FROM\s+settlements/i.test(sql)),
    false,
    "the invariant query must not run before the tables exist",
  );
  assert.equal(
    statements.some((sql) => /FROM\s+evidence_outbox/i.test(sql)),
    false,
  );
  assert.match(result.lines.join(" "), /not applicable yet/);
});

/* -------------------------------------------------------------------------- *
 * The demo flag, as the workflow passes it
 *
 * `PONTE_PUBLIC_DEMO_READ_ONLY` arrives from a repository variable, so an unset
 * one is `""`. The CLI's preflight is not the only caller of the runner, so the
 * runner repeats the rule rather than trusting it.
 * -------------------------------------------------------------------------- */

const demoFlagPool = () =>
  fakePool((sql) =>
    // The tenant operations gate on the core tables before writing; the flag
    // rule is checked before that, but a "disabled" case must reach the
    // bootstrap, so the schema has to look migrated.
    sql.includes("to_regclass")
      ? { rows: [{ present: true }] }
      : sql.includes("demo_memberships")
        ? {
            rows: [
              {
                demo_memberships: "0",
                business_rows: "1",
                chain_hashes: "0",
                evidence_records: "0",
                outbox_records: "0",
                transaction_hashes: "0",
              },
            ],
          }
        : { rows: [] },
  );

test("demo-bootstrap refuses while the demo is enabled, for every spelling of enabled", async () => {
  const { pool } = demoFlagPool();
  // "1" is the only enabled value; the rest must not be mistaken for "off".
  for (const setting of ["1"]) {
    let called = false;
    const result = await runDatabaseOperation(
      pool,
      {
        operation: "demo-bootstrap",
        ...demoBusiness,
        demoReadOnlySetting: setting,
      },
      {
        verifyMigrations: async () => ({
          recorded: ["001_foundation"],
          pending: [],
          ledgerPresent: true,
        }),
        bootstrapDemo: async () => {
          called = true;
          return demoResult;
        },
      },
    );
    assert.equal(result.ok, false, setting);
    assert.match(result.lines[0], /PONTE_PUBLIC_DEMO_READ_ONLY=1/);
    assert.equal(called, false, "nothing may be provisioned while enabled");
  }
});

test("demo-bootstrap treats unset, empty and 0 as disabled", async () => {
  for (const setting of [undefined, "", "0"]) {
    const { pool } = demoFlagPool();
    let called = false;
    const result = await runDatabaseOperation(
      pool,
      {
        operation: "demo-bootstrap",
        ...demoBusiness,
        demoReadOnlySetting: setting,
      },
      {
        verifyMigrations: async () => ({
          recorded: ["001_foundation"],
          pending: [],
          ledgerPresent: true,
        }),
        bootstrapDemo: async () => {
          called = true;
          return demoResult;
        },
      },
    );
    assert.equal(result.ok, true, JSON.stringify(setting));
    assert.equal(called, true, JSON.stringify(setting));
  }
});

test("an unrecognised demo flag is refused, never read as off", async () => {
  for (const setting of ["2", "true", " 1", "1 ", "yes"]) {
    const { pool } = demoFlagPool();
    let called = false;
    const result = await runDatabaseOperation(
      pool,
      {
        operation: "demo-bootstrap",
        ...demoBusiness,
        demoReadOnlySetting: setting,
      },
      {
        verifyMigrations: async () => ({
          recorded: ["001_foundation"],
          pending: [],
          ledgerPresent: true,
        }),
        bootstrapDemo: async () => {
          called = true;
          return demoResult;
        },
      },
    );
    assert.equal(result.ok, false, JSON.stringify(setting));
    assert.match(result.lines[0], /neither unset, 0 nor 1/);
    assert.equal(called, false, JSON.stringify(setting));
  }
});

test("demo-verify works with the flag enabled, disabled, or unset", async () => {
  for (const setting of ["1", "0", "", undefined]) {
    const { pool } = demoFlagPool();
    const result = await runDatabaseOperation(
      pool,
      {
        operation: "demo-verify",
        ...demoBusiness,
        demoReadOnlySetting: setting,
      },
      {
        verifyMigrations: async () => ({
          recorded: ["001_foundation"],
          pending: [],
          ledgerPresent: true,
        }),
        bootstrapDemo: async (_pool, _input, options) => {
          assert.equal(options.verifyOnly, true);
          return demoResult;
        },
      },
    );
    assert.equal(result.ok, true, JSON.stringify(setting));
    // The flag is read, never written.
    assert.match(
      result.lines.join(" "),
      /did not change PONTE_PUBLIC_DEMO_READ_ONLY/,
    );
  }
});
