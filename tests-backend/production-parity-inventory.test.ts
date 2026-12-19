import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { Client } from "pg";
import {
  assertDisposableBootstrapTarget,
  deriveDisposableDatabaseUrl,
  guardedDerivedBootstrapClient,
  guardedTestAdminClient,
  verifyDisposableBootstrapServer,
  assertDisposableTestAdminTarget,
  UnapprovedBootstrapTargetError,
  TEST_ADMIN_ROLE,
} from "./helpers/bootstrap-target";

const inventorySql = readFileSync(
  "docs/production-parity-inventory/inventory.sql",
  "utf8",
);
const migration020Sql = readFileSync(
  "migrations/020_evidence_outbox_value_guards.sql",
  "utf8",
);

const adminUrl = process.env.PONTE_TEST_ADMIN_DATABASE_URL ?? "";
const provisioned =
  adminUrl !== "" && process.env.PONTE_INVENTORY_PROVISIONED === "true";

// ---------------------------------------------------------------------------
// Pinned shape of the report — one final execution per stage against the local
// provisioned database produced exactly the values asserted below; CI must
// reproduce them byte for byte. Stage semantics: the stage is selected with
// the session GUC ponte.inventory_stage ('pre' | 'post' | 'guarded') and is NEVER
// inferred; LEDGER-01 (seq 0) reports it, LEDGER-02 makes the migration
// ledger authoritative (exact expected sequence, missing ledger/gaps/
// duplicates/unexpected-or-later entries all BLOCK), and ABS-01..03 detect
// orphaned migration-019 objects (sequence, functions, triggers) in pre.
// ---------------------------------------------------------------------------

// The76 check ids in report order (LEDGER-01/02 first, ABS-01..03 after the
// MIG rows, VAL-01..03 after BOOT-05), plus the SUMMARY row =77 rows total.
// Pinned so a reordering or a dropped check is caught here, not by reading
// the report by hand.
const EXPECTED_CHECK_IDS = [
  "LEDGER-01",
  "LEDGER-02",
  "PG-01",
  "MIG-01",
  "MIG-02",
  "ABS-01",
  "ABS-02",
  "ABS-03",
  "ROLE-01",
  "ROLE-02",
  "ROLE-03",
  "ROLE-04",
  "ROLE-05",
  "MEM-01",
  "MEM-02",
  "MEM-03",
  "MEM-04",
  "MEM-05",
  "SCH-01",
  "SCH-02",
  "SCH-03",
  "DB-01",
  "DB-02",
  "DB-03",
  "DB-04",
  "AUD-01",
  "AUD-02",
  "AUD-03",
  "AUD-04",
  "AUD-05",
  "AUD-06",
  "AUD-07",
  "AUD-08",
  "AUD-09",
  "AUD-10",
  "OUT-01",
  "OUT-02",
  "OUT-03",
  "OUT-04",
  "OUT-05",
  "OUT-06",
  "OUT-07",
  "OUT-08",
  "OUT-09",
  "IDX-01",
  "PK-01",
  "SEQ-01",
  "SEQ-02",
  "SEQ-03",
  "DIR-01",
  "DIR-02",
  "CONF-01",
  "CONF-02",
  "TRG-01",
  "TRG-02",
  "TRG-03",
  "TRG-04",
  "TRG-05",
  "FN-01",
  "FN-02",
  "FN-03",
  "FN-04",
  "FN-05",
  "FN-06",
  "FN-07",
  "FN-08",
  "DEF-01",
  "DEF-02",
  "BOOT-01",
  "BOOT-02",
  "BOOT-03",
  "BOOT-04",
  "BOOT-05",
  "VAL-01",
  "VAL-02",
  "VAL-03",
] as const;

const TOTAL_ROWS = EXPECTED_CHECK_IDS.length + 1; // + SUMMARY row =77

// The26 checks whose objects are created by migration 019 (23) or migration
// 020 (the three VAL-* value guards): N/A in the pre stage (never blocking
// mismatches), strict and blocking once their migration is applied. Their
// *presence* in the pre stage is what ABS-01..03/MIG-02/TRG-05 block.
const NA_IN_PRE = [
  "AUD-01",
  "AUD-02",
  "AUD-03",
  "AUD-04",
  "AUD-05",
  "AUD-06",
  "AUD-07",
  "AUD-08",
  "AUD-09",
  "AUD-10",
  "IDX-01",
  "PK-01",
  "SEQ-01",
  "SEQ-02",
  "SEQ-03",
  "TRG-01",
  "TRG-02",
  "FN-01",
  "FN-02",
  "FN-04",
  "FN-05",
  "FN-06",
  "FN-07",
  "VAL-01",
  "VAL-02",
  "VAL-03",
] as const;

// The post stage runs against a pre-020 database: only the three value-guard
// checks are stage-exempt there (migration 020 is absent by definition).
const NA_IN_POST = ["VAL-01", "VAL-02", "VAL-03"] as const;

// Exact INFO sets from the pinned executions (MEM-05 additionally reports
// INFO on Aiven-like targets where the rewrap grantee is not in pg_roles).
const POST_INFO_IDS = [
  "LEDGER-01",
  "ROLE-05",
  "DB-04",
  "AUD-10",
  "OUT-09",
  "DEF-02",
  "BOOT-01",
  "BOOT-02",
  "BOOT-03",
  "BOOT-04",
  "BOOT-05",
] as const;
const PRE_INFO_IDS = [
  "LEDGER-01",
  "ROLE-05",
  "DB-04",
  "OUT-09",
  "DEF-02",
  "BOOT-01",
  "BOOT-02",
  "BOOT-03",
  "BOOT-04",
  "BOOT-05",
] as const;

// The pre stage run against this post-019 local database asserts exactly
// these stage/ledger/orphan conflicts and nothing else (report order).
const PRE_CONFLICT_IDS = [
  "LEDGER-02",
  "MIG-01",
  "MIG-02",
  "ABS-01",
  "ABS-02",
  "ABS-03",
  "TRG-05",
] as const;

const POST_SUMMARY =
  "0 blocking / 0 total mismatches of 76 checks (62 OK, 11 INFO, 3 N/A)";
const GUARDED_SUMMARY =
  "0 blocking / 0 total mismatches of 76 checks (65 OK, 11 INFO, 0 N/A)";
const GUARDED_DRIFT_SUMMARY =
  "1 blocking / 1 total mismatches of 76 checks (64 OK, 11 INFO, 0 N/A)";
const PRE_SUMMARY =
  "7 blocking / 7 total mismatches of 76 checks (33 OK, 10 INFO, 26 N/A)";
const HEALTHY_PRE_SUMMARY =
  "0 blocking / 0 total mismatches of 76 checks (40 OK, 10 INFO, 26 N/A)";
const MISSING_LEDGER_SUMMARY =
  "2 blocking / 2 total mismatches of 76 checks (60 OK, 11 INFO, 3 N/A)";
const ONE_LEDGER_ROW_SUMMARY =
  "1 blocking / 1 total mismatches of 76 checks (61 OK, 11 INFO, 3 N/A)";
const ORPHAN_SUMMARY =
  "4 blocking / 4 total mismatches of 76 checks (36 OK, 10 INFO, 26 N/A)";
// Shape-defect fixtures (stage=post on a disposable copy): each pins the
// exact checks the new identity/PK/index rows detect.
const MISSING_IDENTITY_SUMMARY =
  "4 blocking / 4 total mismatches of 76 checks (58 OK, 11 INFO, 3 N/A)";
const ONE_SHAPE_ROW_SUMMARY =
  "1 blocking / 1 total mismatches of 76 checks (61 OK, 11 INFO, 3 N/A)";
const POST_LEDGER =
  "stage=post, applied=19, latest=019_evidence_outbox_audit,019=applied,020=absent";
const PRE_LEDGER =
  "stage=pre, applied=18, latest=018_anchor_confirmation_boundary,019=absent,020=absent";
const GUARDED_LEDGER =
  "stage=guarded, applied=20, latest=020_evidence_outbox_value_guards,019=applied,020=applied";

// ---------------------------------------------------------------------------
// Structure tests — the file itself must stay read-only and pinned.
// ---------------------------------------------------------------------------

function stripCommentsAndLiterals(sql: string): string {
  return sql.replace(/--[^\n]*/g, "").replace(/'(?:[^']|'')*'/g, "''");
}

test("inventory script: read-only statement shape", () => {
  const stripped = stripCommentsAndLiterals(inventorySql);
  const statements = stripped
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  assert.deepEqual(statements[0], "BEGIN");
  assert.equal(
    statements.filter((s) => s === "SET TRANSACTION READ ONLY").length,
    1,
  );
  assert.equal(statements.filter((s) => s === "COMMIT").length, 1);
  // Exactly one statement carries the report (the big WITH/SELECT checks
  // union); the version probe is folded into the same result set.
  const reports = statements.filter((s) => /^(SELECT|WITH)/i.test(s));
  assert.equal(reports.length, 1);
  assert.ok(
    statements.every((s) =>
      /^(BEGIN|SET|SELECT|WITH|COMMIT)$/.test(s.split(/\s+/)[0]),
    ),
  );
});

test("inventory script: no mutation vocabulary outside comments/strings", () => {
  const stripped = stripCommentsAndLiterals(inventorySql);
  const forbidden =
    /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|GRANT|REVOKE|CREATE|DO)\b/i;
  assert.equal(forbidden.test(stripped), false);
});

test("inventory script: stage GUC is validated, never defaulted", () => {
  assert.ok(inventorySql.includes("current_setting('ponte.inventory_stage')"));
  // No COALESCE/current_setting(...,'post') style default: an unset stage
  // must abort, not silently pick one.
  assert.equal(
    /current_setting\(\s*'ponte\.inventory_stage'\s*,\s*true\s*\)/.test(
      inventorySql,
    ),
    false,
  );
  assert.ok(
    inventorySql.includes(
      "must be ''pre'', ''post'', ''guarded'' or ''current''",
    ),
  );
});

test("inventory script: contains no embedded secrets or connection strings", () => {
  assert.equal(/postgres:\/\/[^\s"']+/.test(inventorySql), false);
  assert.equal(/password/i.test(stripCommentsAndLiterals(inventorySql)), false);
});

test("inventory script: check ids and order are pinned", () => {
  for (const id of EXPECTED_CHECK_IDS) {
    assert.ok(inventorySql.includes(`'${id}'`), `missing check ${id}`);
  }
  assert.ok(inventorySql.includes("'SUMMARY'"));
  assert.equal(EXPECTED_CHECK_IDS.length, 76);

  // The three stage migration lists are derived from the repository's
  // migrations/*.sql directory and compared with EXACT equality against the
  // SQL literals — substring inclusion would let the inventory's expected
  // sequence silently diverge from the repository.
  const dirList = readdirSync("migrations")
    .filter((name) => /^\d+_[a-z_]+\.sql$/.test(name))
    .sort()
    .map((name) => name.slice(0, -4));
  assert.equal(dirList.length, 21, "this migration set is 001-021");
  const listLiterals = [
    ...inventorySql.matchAll(
      /'((?:\d{3}_[a-z0-9_]+)(?:,(?:\d{3}_[a-z0-9_]+))*)'/g,
    ),
  ]
    .map((m) => m[1])
    .filter((s) => s.startsWith("001_foundation,"));
  assert.equal(
    listLiterals.length,
    4,
    "pre/post/guarded/current must each be one explicit list literal",
  );
  const byLength = [...listLiterals].sort(
    (a, b) => a.split(",").length - b.split(",").length,
  );
  const lengths = byLength.map((s) => s.split(",").length);
  assert.deepEqual(lengths, [18, 19, 20, 21], "stage list lengths");
  byLength.forEach((list, i) => {
    assert.equal(
      list,
      dirList.slice(0, lengths[i]).join(","),
      `the ${lengths[i]}-entry stage list must equal the directory prefix`,
    );
  });
});

// ---------------------------------------------------------------------------
// Execution helpers — run the file through node/pg, split like psql does.
// ---------------------------------------------------------------------------

function splitInventoryStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inLiteral = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'") {
      inLiteral = !inLiteral;
      current += ch;
      continue;
    }
    if (!inLiteral && ch === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      current += "\n";
      continue;
    }
    if (!inLiteral && ch === ";") {
      statements.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) statements.push(current);
  return statements;
}

type ReportRow = {
  check_id: string;
  category: string;
  status: string;
  blocking: string;
  expected: string;
  actual: string;
  detail: string;
};

async function runInventory(
  client: Client,
  stage: "pre" | "post" | "guarded" | "current",
): Promise<ReportRow[]> {
  await client.query(`SET ponte.inventory_stage = '${stage}'`);
  const statements = splitInventoryStatements(inventorySql);
  const results: { rows: ReportRow[] }[] = [];
  for (const statement of statements) {
    results.push((await client.query(statement)) as { rows: ReportRow[] });
  }
  const report = results.find((r) => r.rows.length > 0 && r.rows[0].check_id);
  assert.ok(report, "report result missing");
  return report.rows;
}

function assertWellFormed(rows: ReportRow[]): void {
  assert.equal(rows.length, TOTAL_ROWS);
  assert.deepEqual(
    rows.map((r) => r.check_id),
    [...EXPECTED_CHECK_IDS, "SUMMARY"],
  );
  for (const row of rows) {
    assert.ok(
      ["OK", "MISMATCH", "INFO", "N/A"].includes(row.status),
      `${row.check_id}: unexpected status ${row.status}`,
    );
    assert.ok(
      ["BLOCKS", "REVIEW", "-"].includes(row.blocking),
      `${row.check_id}: unexpected blocking ${row.blocking}`,
    );
    assert.ok(row.expected.length > 0, `${row.check_id}: empty expected`);
    assert.ok(row.actual.length > 0, `${row.check_id}: empty actual`);
    assert.ok(row.detail.length > 0, `${row.check_id}: empty detail`);
  }
}

function mismatchesOf(rows: ReportRow[]): ReportRow[] {
  return rows.filter(
    (r) => r.status === "MISMATCH" && r.check_id !== "SUMMARY",
  );
}

function rowOf(rows: ReportRow[], id: string): ReportRow {
  const row = rows.find((r) => r.check_id === id);
  assert.ok(row, `missing row ${id}`);
  return row;
}

// ---------------------------------------------------------------------------
// Disposable-database fixtures — every fixture is a TEMPLATE copy of the
// provisioned local database, mutated only inside the copy, and dropped
// afterwards. No production or external target is ever touched.
// ---------------------------------------------------------------------------

// Disposable-database fixtures run ONLY against the approved bootstrap
// target (Issue 5): there is no admin-identity fallback. An absent
// bootstrap URL makes every fixture test SKIP (see `fixturesCapable`);
// an unapproved/remote target throws before any client exists.
const FIXTURE_DATABASE_PREFIX = "ponte_inv_";
const FIXTURE_DERIVED_POLICY = {
  databasePrefix: FIXTURE_DATABASE_PREFIX,
  exactDatabaseNames: ["postgres"],
} as const;

function fixtureAdminUrl(): string {
  const url = process.env.PONTE_BOOTSTRAP_DATABASE_URL;
  if (!url) {
    throw new UnapprovedBootstrapTargetError(
      "bootstrap disposable target is unavailable",
    );
  }
  // Fail closed before any CREATE/DROP DATABASE: every fixture URL derives
  // from here, so the target must positively verify as an approved
  // disposable (loopback) test server first.
  assertDisposableBootstrapTarget(url);
  return url;
}

/**
 * Strict derivation (Issue 5): only from the approved bootstrap URL,
 * preserving its authority/settings and the bootstrap role, and only for
 * the maintenance `postgres` database or the suite's declared fixture
 * prefix — anything else is rejected before a connection exists.
 */
function urlForDb(dbName: string): string {
  if (dbName !== "postgres" && !dbName.startsWith(FIXTURE_DATABASE_PREFIX)) {
    throw new UnapprovedBootstrapTargetError(
      "fixture database name is outside the declared fixture policy",
    );
  }
  return deriveDisposableDatabaseUrl(
    fixtureAdminUrl(),
    dbName,
    FIXTURE_DERIVED_POLICY,
  );
}

function dbNameOf(url: string): string {
  const name = url.match(/\/([^/?]+)(?:\?|$)/)?.[1] ?? "";
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`cannot derive database name from fixture admin URL`);
  }
  return name;
}

// The fixtures need the approved bootstrap target (CREATEDB comes from
// the bootstrap superuser of the disposable cluster). Without it every
// fixture test SKIPS with an explicit reason — the admin URL is never a
// fallback for bootstrap-fixture work (Issue 5).
let fixturesCapability: Promise<boolean> | undefined;
function fixturesCapable(): Promise<boolean> {
  fixturesCapability ??= (async () => {
    const url = process.env.PONTE_BOOTSTRAP_DATABASE_URL;
    if (!url) return false;
    try {
      assertDisposableBootstrapTarget(url);
      return true;
    } catch {
      return false;
    }
  })();
  return fixturesCapability;
}

async function withTemplateCopy<T>(
  name: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const template = dbNameOf(fixtureAdminUrl());
  const admin = guardedDerivedBootstrapClient(
    fixtureAdminUrl(),
    "postgres",
    FIXTURE_DERIVED_POLICY,
  );
  await admin.connect();
  try {
    // Server-side identity must verify before the DROP/CREATE … TEMPLATE
    // pair — the profile gate above covers the base URL, this covers the
    // maintenance connection actually issuing the statements.
    await verifyDisposableBootstrapServer(urlForDb("postgres"), (sql) =>
      admin.query(sql),
    );
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    // TEMPLATE needs the source database free of connections; the sequential
    // test runner normally leaves it idle, but retry the transient
    // "source database is being accessed by other users" conflict briefly.
    let lastError: unknown;
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        await admin.query(`CREATE DATABASE ${name} TEMPLATE ${template}`);
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err;
        if ((err as { code?: string }).code !== "55006") throw err;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
    if (lastError) throw lastError;
    // CREATE DATABASE does not copy the source's database ACL (the new
    // database starts with the NULL/default datacl), so re-apply the same
    // Phase 1 database steps provisioning applied to the reference database:
    // otherwise DB-01/DB-03 would mismatch purely because of the copy.
    await admin.query(`REVOKE ALL ON DATABASE ${name} FROM PUBLIC`);
    await admin.query(
      `GRANT CONNECT ON DATABASE ${name} TO ponte_app_login, ponte_migrator, ponte_rewrap_operator, ponte_anchor_operator, ponte_anchor_confirmer`,
    );
  } finally {
    await admin.end();
  }
  const client = guardedDerivedBootstrapClient(
    fixtureAdminUrl(),
    name,
    FIXTURE_DERIVED_POLICY,
  );
  await client.connect();
  try {
    // Identity verified on this exact connection before the fixture's
    // first statement — not merely on the base URL at derivation time.
    await verifyDisposableBootstrapServer(urlForDb(name), (sql) =>
      client.query(sql),
    );
    return await fn(client);
  } finally {
    await client.end();
    const cleaner = guardedDerivedBootstrapClient(
      fixtureAdminUrl(),
      "postgres",
      FIXTURE_DERIVED_POLICY,
    );
    await cleaner.connect();
    try {
      await verifyDisposableBootstrapServer(urlForDb("postgres"), (sql) =>
        cleaner.query(sql),
      );
      await cleaner.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    } finally {
      await cleaner.end();
    }
  }
}

// ---------------------------------------------------------------------------
// Execution tests — exact results of the pinned stage runs.
// ---------------------------------------------------------------------------

test("stage=post against the provisioned database: exact clean report", async () => {
  if (!provisioned) return;
  await assertDisposableTestAdminTarget(adminUrl);
  const client = guardedTestAdminClient(adminUrl);
  await client.connect();
  await verifyDisposableBootstrapServer(adminUrl, (sql) => client.query(sql), {
    expectedRole: TEST_ADMIN_ROLE,
  });
  try {
    const rows = await runInventory(client, "post");
    assertWellFormed(rows);

    assert.deepEqual(
      rows.filter((r) => r.status === "N/A").map((r) => r.check_id),
      [...NA_IN_POST],
      "post stage: only the three value-guard checks are stage-exempt",
    );
    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      [],
      "post stage must be clean",
    );
    assert.deepEqual(
      rows.filter((r) => r.status === "INFO").map((r) => r.check_id),
      [...POST_INFO_IDS],
    );
    assert.equal(
      rows.filter((r) => r.status === "OK" && r.check_id !== "SUMMARY").length,
      62,
    );

    const ledger1 = rowOf(rows, "LEDGER-01");
    assert.equal(ledger1.status, "INFO");
    assert.equal(ledger1.actual, POST_LEDGER);
    const ledger2 = rowOf(rows, "LEDGER-02");
    assert.equal(ledger2.status, "OK");
    assert.equal(ledger2.blocking, "BLOCKS");
    assert.equal(ledger2.actual, "complete: 19 entries, stage=post");

    const summary = rows[rows.length - 1];
    assert.equal(summary.check_id, "SUMMARY");
    assert.equal(summary.status, "OK");
    assert.equal(summary.blocking, "-");
    assert.equal(summary.actual, POST_SUMMARY);
  } finally {
    await client.end();
  }
});

test("stage=pre against the post-019 database: ledger/stage/orphan conflicts only, audit checks N/A", async () => {
  if (!provisioned) return;
  await assertDisposableTestAdminTarget(adminUrl);
  const client = guardedTestAdminClient(adminUrl);
  await client.connect();
  await verifyDisposableBootstrapServer(adminUrl, (sql) => client.query(sql), {
    expectedRole: TEST_ADMIN_ROLE,
  });
  try {
    const rows = await runInventory(client, "pre");
    assertWellFormed(rows);

    // Exactly the seven stage/ledger/orphan conflicts — never an
    // audit-object *correctness* check (those are N/A in pre).
    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      [...PRE_CONFLICT_IDS],
    );
    for (const id of PRE_CONFLICT_IDS) {
      assert.equal(rowOf(rows, id).blocking, "BLOCKS", `${id} must block`);
    }
    assert.equal(
      rowOf(rows, "LEDGER-02").actual,
      "unexpected: 019_evidence_outbox_audit",
    );
    assert.equal(rowOf(rows, "MIG-01").actual, "present");
    assert.match(rowOf(rows, "MIG-02").actual, /^evidence_outbox_audit/);
    assert.equal(rowOf(rows, "ABS-01").actual, "present");
    assert.ok(
      rowOf(rows, "ABS-02").actual.includes("ponte_evidence_outbox_digest"),
    );
    assert.ok(
      rowOf(rows, "ABS-03").actual.includes("evidence_outbox.audit_outbox_row"),
    );

    // All19 migration-019 checks are N/A with blocking '-' — not mismatches.
    assert.deepEqual(
      rows.filter((r) => r.status === "N/A").map((r) => r.check_id),
      [...NA_IN_PRE],
    );
    for (const id of NA_IN_PRE) {
      assert.equal(
        rowOf(rows, id).blocking,
        "-",
        `${id} must not block in the pre stage`,
      );
    }

    assert.deepEqual(
      rows.filter((r) => r.status === "INFO").map((r) => r.check_id),
      [...PRE_INFO_IDS],
    );
    assert.equal(
      rows.filter((r) => r.status === "OK" && r.check_id !== "SUMMARY").length,
      33,
    );

    assert.equal(rowOf(rows, "LEDGER-01").status, "INFO");
    assert.match(rowOf(rows, "LEDGER-01").actual, /^stage=pre,/);

    const summary = rows[rows.length - 1];
    assert.equal(summary.check_id, "SUMMARY");
    assert.equal(summary.status, "MISMATCH");
    assert.equal(summary.actual, PRE_SUMMARY);
  } finally {
    await client.end();
  }
});

test("refuses to run when no stage was selected", async () => {
  if (adminUrl === "") return;
  await assertDisposableTestAdminTarget(adminUrl);
  const client = guardedTestAdminClient(adminUrl);
  await client.connect();
  await verifyDisposableBootstrapServer(adminUrl, (sql) => client.query(sql), {
    expectedRole: TEST_ADMIN_ROLE,
  });
  try {
    await assert.rejects(client.query(inventorySql), (err: Error) => {
      assert.match(
        err.message,
        /unrecognized configuration parameter "ponte\.inventory_stage"/,
      );
      return true;
    });
  } finally {
    await client.end();
  }
});

test("refuses an invalid stage value", async () => {
  if (adminUrl === "") return;
  await assertDisposableTestAdminTarget(adminUrl);
  const client = guardedTestAdminClient(adminUrl);
  await client.connect();
  await verifyDisposableBootstrapServer(adminUrl, (sql) => client.query(sql), {
    expectedRole: TEST_ADMIN_ROLE,
  });
  try {
    await client.query("SET ponte.inventory_stage = 'auto'");
    await assert.rejects(client.query(inventorySql), (err: Error) => {
      assert.match(
        err.message,
        /ponte\.inventory_stage must be 'pre', 'post', 'guarded' or 'current'/,
      );
      return true;
    });
  } finally {
    await client.end();
  }
});

test("missing ledger blocks: LEDGER-02 reports <ledger missing>", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_nolerger", async (client) => {
    await client.query("DROP TABLE schema_migrations");
    const rows = await runInventory(client, "post");
    assertWellFormed(rows);

    const ledger2 = rowOf(rows, "LEDGER-02");
    assert.equal(ledger2.status, "MISMATCH");
    assert.equal(ledger2.blocking, "BLOCKS");
    assert.equal(ledger2.actual, "<ledger missing>");
    assert.equal(rowOf(rows, "MIG-01").actual, "<missing>");

    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      ["LEDGER-02", "MIG-01"],
    );
    const summary = rows[rows.length - 1];
    assert.equal(summary.status, "MISMATCH");
    assert.equal(summary.actual, MISSING_LEDGER_SUMMARY);
  });
});

test("incomplete migration history blocks: a missing entry is reported exactly", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_gap", async (client) => {
    await client.query(
      "DELETE FROM schema_migrations WHERE name = '007_evidence_outbox_pending_default'",
    );
    const rows = await runInventory(client, "post");
    assertWellFormed(rows);

    const ledger2 = rowOf(rows, "LEDGER-02");
    assert.equal(ledger2.status, "MISMATCH");
    assert.equal(ledger2.blocking, "BLOCKS");
    assert.equal(
      ledger2.actual,
      "missing: 007_evidence_outbox_pending_default",
    );

    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      ["LEDGER-02"],
    );
    const summary = rows[rows.length - 1];
    assert.equal(summary.status, "MISMATCH");
    assert.equal(summary.actual, ONE_LEDGER_ROW_SUMMARY);
  });
});

test("an unexpected later migration blocks: unfamiliar entries are reported exactly", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_later", async (client) => {
    await client.query(
      "INSERT INTO schema_migrations(name) VALUES ('020_future_thing')",
    );
    const rows = await runInventory(client, "post");
    assertWellFormed(rows);

    const ledger2 = rowOf(rows, "LEDGER-02");
    assert.equal(ledger2.status, "MISMATCH");
    assert.equal(ledger2.blocking, "BLOCKS");
    assert.equal(ledger2.actual, "unexpected: 020_future_thing");

    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      ["LEDGER-02"],
    );
    const summary = rows[rows.length - 1];
    assert.equal(summary.status, "MISMATCH");
    assert.equal(summary.actual, ONE_LEDGER_ROW_SUMMARY);
  });
});

test("orphaned migration-019 functions, sequence and trigger block in pre-stage", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_orphan", async (client) => {
    // A pre-stage ledger (001-018) with the audit table reverted, but with
    // orphaned 019 residue left behind: the three functions, the identity
    // sequence, and the capture trigger still on the outbox.
    await client.query("DROP TABLE evidence_outbox_audit");
    await client.query(
      "DELETE FROM schema_migrations WHERE name = '019_evidence_outbox_audit'",
    );
    await client.query("CREATE SEQUENCE evidence_outbox_audit_id_seq");

    const rows = await runInventory(client, "pre");
    assertWellFormed(rows);

    // The ledger itself is complete for the pre stage — only the orphans block.
    assert.equal(rowOf(rows, "LEDGER-02").status, "OK");
    assert.equal(
      rowOf(rows, "LEDGER-02").actual,
      "complete: 18 entries, stage=pre",
    );
    assert.equal(rowOf(rows, "MIG-01").status, "OK");
    assert.equal(rowOf(rows, "MIG-02").status, "OK");

    assert.equal(rowOf(rows, "ABS-01").status, "MISMATCH");
    assert.equal(rowOf(rows, "ABS-01").blocking, "BLOCKS");
    assert.equal(rowOf(rows, "ABS-01").actual, "present");
    assert.equal(rowOf(rows, "ABS-02").status, "MISMATCH");
    assert.equal(rowOf(rows, "ABS-02").blocking, "BLOCKS");
    assert.ok(
      rowOf(rows, "ABS-02").actual.includes("ponte_evidence_outbox_digest"),
    );
    assert.ok(rowOf(rows, "ABS-02").actual.includes("audit_outbox_row()"));
    assert.ok(
      rowOf(rows, "ABS-02").actual.includes(
        "enforce_evidence_outbox_audit_insert()",
      ),
    );
    assert.equal(rowOf(rows, "ABS-03").status, "MISMATCH");
    assert.equal(rowOf(rows, "ABS-03").blocking, "BLOCKS");
    assert.equal(
      rowOf(rows, "ABS-03").actual,
      "evidence_outbox.audit_outbox_row",
    );

    // Exactly the three orphans plus TRG-05's anti-join on the orphan
    // trigger — nothing else drifts.
    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      ["ABS-01", "ABS-02", "ABS-03", "TRG-05"],
    );
    const summary = rows[rows.length - 1];
    assert.equal(summary.status, "MISMATCH");
    assert.equal(summary.actual, ORPHAN_SUMMARY);
  });
});

test("genuine healthy pre-019 profile on an isolated disposable database", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_pre", async (client) => {
    // Migration 019 is purely additive (no ALTER of existing objects), so
    // reverting exactly its objects from a copy of the provisioned database
    // yields a genuine pre-019 state: table (+ identity sequence, index,
    // CHECKs, its trigger), the three functions, the capture trigger on the
    // outbox, and the ledger row.
    // Order matters: the capture trigger on the pre-existing outbox depends
    // on audit_outbox_row(), so drop the trigger before the functions.
    await client.query(
      "DROP TRIGGER IF EXISTS audit_outbox_row ON evidence_outbox",
    );
    await client.query("DROP TABLE evidence_outbox_audit");
    await client.query(
      "DROP FUNCTION IF EXISTS ponte_evidence_outbox_digest(jsonb)",
    );
    await client.query("DROP FUNCTION IF EXISTS audit_outbox_row()");
    await client.query(
      "DROP FUNCTION IF EXISTS enforce_evidence_outbox_audit_insert()",
    );
    await client.query(
      "DELETE FROM schema_migrations WHERE name = '019_evidence_outbox_audit'",
    );

    const rows = await runInventory(client, "pre");
    assertWellFormed(rows);

    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      [],
    );
    assert.deepEqual(
      rows.filter((r) => r.status === "N/A").map((r) => r.check_id),
      [...NA_IN_PRE],
    );
    assert.deepEqual(
      rows.filter((r) => r.status === "INFO").map((r) => r.check_id),
      [...PRE_INFO_IDS],
    );
    assert.equal(
      rows.filter((r) => r.status === "OK" && r.check_id !== "SUMMARY").length,
      40,
    );

    assert.equal(rowOf(rows, "LEDGER-01").actual, PRE_LEDGER);
    assert.equal(rowOf(rows, "LEDGER-02").status, "OK");
    assert.equal(
      rowOf(rows, "LEDGER-02").actual,
      "complete: 18 entries, stage=pre",
    );
    assert.equal(rowOf(rows, "MIG-01").actual, "absent");
    assert.equal(rowOf(rows, "MIG-02").actual, "<absent>");
    assert.equal(rowOf(rows, "ABS-01").actual, "absent");
    assert.equal(rowOf(rows, "ABS-02").actual, "<none>");
    assert.equal(rowOf(rows, "ABS-03").actual, "<none>");

    const summary = rows[rows.length - 1];
    assert.equal(summary.check_id, "SUMMARY");
    assert.equal(summary.status, "OK");
    assert.equal(summary.actual, HEALTHY_PRE_SUMMARY);
  });
});

// ---------------------------------------------------------------------------
// Guarded stage (migrations 001-020) — the migration-020 value guards.
// ---------------------------------------------------------------------------

/**
 * Applies migration 020's SQL to the copy (with no invalid rows present, so
 * the preflight passes) and records its ledger row, producing the clean
 * guarded profile.
 */
async function applyGuardedState(client: Client): Promise<void> {
  await client.query(migration020Sql);
  await client.query(
    "INSERT INTO schema_migrations(name) VALUES ('020_evidence_outbox_value_guards')",
  );
}

test("stage=guarded against a 001-020 database: exact clean report", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_guarded", async (client) => {
    await applyGuardedState(client);
    const rows = await runInventory(client, "guarded");
    assertWellFormed(rows);
    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      [],
    );
    assert.deepEqual(
      rows.filter((r) => r.status === "N/A").map((r) => r.check_id),
      [],
      "guarded stage must have no N/A rows",
    );
    assert.deepEqual(
      rows.filter((r) => r.status === "INFO").map((r) => r.check_id),
      [...POST_INFO_IDS],
      "guarded stage has the same INFO set as the post stage",
    );
    assert.equal(
      rows.filter((r) => r.status === "OK" && r.check_id !== "SUMMARY").length,
      65,
    );
    for (const id of ["VAL-01", "VAL-02", "VAL-03"] as const) {
      const row = rowOf(rows, id);
      assert.equal(row.status, "OK", id);
      assert.equal(row.blocking, "-", id);
      assert.ok(
        row.actual.includes("CHECK"),
        `${id}: actual must show the definition`,
      );
      assert.ok(!row.actual.includes("<missing>"), `${id}: definition missing`);
    }
    assert.equal(rowOf(rows, "LEDGER-01").actual, GUARDED_LEDGER);
    assert.equal(
      rowOf(rows, "LEDGER-02").actual,
      "complete: 20 entries, stage=guarded",
    );
    assert.equal(rowOf(rows, "MIG-01").actual, "present");
    const summary = rows[rows.length - 1];
    assert.equal(summary.check_id, "SUMMARY");
    assert.equal(summary.status, "OK");
    assert.equal(summary.actual, GUARDED_SUMMARY);
  });
});

test("stage=post against a guarded database blocks: 020 is unexpected", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_guarded_post", async (client) => {
    await applyGuardedState(client);
    const rows = await runInventory(client, "post");
    assertWellFormed(rows);
    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      ["LEDGER-02"],
      "only the ledger sequence check may conflict; VAL rows are N/A in post",
    );
    assert.deepEqual(
      rows.filter((r) => r.status === "N/A").map((r) => r.check_id),
      [...NA_IN_POST],
    );
    const ledger2 = rowOf(rows, "LEDGER-02");
    assert.equal(ledger2.status, "MISMATCH");
    assert.equal(ledger2.blocking, "BLOCKS");
    assert.equal(
      ledger2.actual,
      "unexpected: 020_evidence_outbox_value_guards",
      "post = 001-019, so the guarded migration is a later/unexpected entry",
    );
    const summary = rows[rows.length - 1];
    assert.equal(summary.actual, ONE_LEDGER_ROW_SUMMARY);
  });
});

test("VAL-01 blocks the guarded stage when the NaN guard is absent", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_val_absent", async (client) => {
    await applyGuardedState(client);
    await client.query(
      "ALTER TABLE evidence_outbox DROP CONSTRAINT evidence_outbox_confirmed_block_number_not_nan_check",
    );
    const rows = await runInventory(client, "guarded");
    assertWellFormed(rows);
    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      ["VAL-01"],
    );
    const row = rowOf(rows, "VAL-01");
    assert.equal(row.status, "MISMATCH");
    assert.equal(row.blocking, "BLOCKS");
    assert.equal(row.actual, "<missing>");
    assert.equal(rowOf(rows, "SUMMARY").actual, GUARDED_DRIFT_SUMMARY);
  });
});

test("VAL-02 blocks the guarded stage when the confirmed_at guard is unvalidated", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_val_unvalidated", async (client) => {
    await applyGuardedState(client);
    await client.query(
      "ALTER TABLE evidence_outbox DROP CONSTRAINT evidence_outbox_confirmed_at_finite_check",
    );
    await client.query(
      "ALTER TABLE evidence_outbox ADD CONSTRAINT evidence_outbox_confirmed_at_finite_check CHECK (confirmed_at IS NULL OR isfinite(confirmed_at)) NOT VALID",
    );
    const rows = await runInventory(client, "guarded");
    assertWellFormed(rows);
    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      ["VAL-02"],
    );
    const row = rowOf(rows, "VAL-02");
    assert.equal(row.status, "MISMATCH");
    assert.equal(row.blocking, "BLOCKS");
    assert.ok(row.actual.includes("isfinite(confirmed_at)"), row.actual);
    assert.equal(rowOf(rows, "SUMMARY").actual, GUARDED_DRIFT_SUMMARY);
  });
});

test("VAL-03 blocks the guarded stage when the last_failure_at guard is semantically wrong", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_val_semantic", async (client) => {
    await applyGuardedState(client);
    await client.query(
      "ALTER TABLE evidence_outbox DROP CONSTRAINT evidence_outbox_last_failure_at_finite_check",
    );
    await client.query(
      "ALTER TABLE evidence_outbox ADD CONSTRAINT evidence_outbox_last_failure_at_finite_check CHECK (last_failure_at IS NULL)",
    );
    const rows = await runInventory(client, "guarded");
    assertWellFormed(rows);
    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      ["VAL-03"],
    );
    const row = rowOf(rows, "VAL-03");
    assert.equal(row.status, "MISMATCH");
    assert.equal(row.blocking, "BLOCKS");
    assert.ok(
      row.actual.includes("last_failure_at") &&
        !row.actual.includes("isfinite"),
      `the weakened predicate must show, got: ${row.actual}`,
    );
    assert.equal(rowOf(rows, "SUMMARY").actual, GUARDED_DRIFT_SUMMARY);
  });
});

// Tautological-predicate drift fixtures: each replacement definition still
// CONTAINS every fragment the old text-fragment check looked for (so a
// fragment check would report OK) yet enforces nothing — the VAL rows must
// reject them on whole-definition predicate equality.

test("VAL-01 blocks the guarded stage when the NaN guard is a tautology containing the expected fragments", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_val_taut_nan", async (client) => {
    await applyGuardedState(client);
    await client.query(
      "ALTER TABLE evidence_outbox DROP CONSTRAINT evidence_outbox_confirmed_block_number_not_nan_check",
    );
    await client.query(
      `ALTER TABLE evidence_outbox ADD CONSTRAINT evidence_outbox_confirmed_block_number_not_nan_check
       CHECK ((confirmed_block_number IS NULL OR confirmed_block_number <> 'NaN'::numeric) OR true)`,
    );
    const rows = await runInventory(client, "guarded");
    assertWellFormed(rows);
    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      ["VAL-01"],
    );
    const row = rowOf(rows, "VAL-01");
    assert.equal(row.status, "MISMATCH");
    assert.equal(row.blocking, "BLOCKS");
    // The tautology really does contain the expected fragments — only the
    // whole-definition equality can reject it.
    assert.ok(
      row.actual.includes("confirmed_block_number") &&
        row.actual.includes("NaN") &&
        row.actual.includes("OR true"),
      `the tautological predicate must show, got: ${row.actual}`,
    );
    assert.equal(rowOf(rows, "SUMMARY").actual, GUARDED_DRIFT_SUMMARY);
  });
});

test("VAL-02 blocks the guarded stage when the confirmed_at guard is a tautology containing the expected fragments", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_val_taut_conf", async (client) => {
    await applyGuardedState(client);
    await client.query(
      "ALTER TABLE evidence_outbox DROP CONSTRAINT evidence_outbox_confirmed_at_finite_check",
    );
    await client.query(
      `ALTER TABLE evidence_outbox ADD CONSTRAINT evidence_outbox_confirmed_at_finite_check
       CHECK ((confirmed_at IS NULL OR isfinite(confirmed_at)) OR true)`,
    );
    const rows = await runInventory(client, "guarded");
    assertWellFormed(rows);
    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      ["VAL-02"],
    );
    const row = rowOf(rows, "VAL-02");
    assert.equal(row.status, "MISMATCH");
    assert.equal(row.blocking, "BLOCKS");
    assert.ok(
      row.actual.includes("isfinite(confirmed_at)") &&
        row.actual.includes("OR true"),
      `the tautological predicate must show, got: ${row.actual}`,
    );
    assert.equal(rowOf(rows, "SUMMARY").actual, GUARDED_DRIFT_SUMMARY);
  });
});

test("VAL-03 blocks the guarded stage when the last_failure_at guard is a tautology containing the expected fragments", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_val_taut_fail", async (client) => {
    await applyGuardedState(client);
    await client.query(
      "ALTER TABLE evidence_outbox DROP CONSTRAINT evidence_outbox_last_failure_at_finite_check",
    );
    await client.query(
      `ALTER TABLE evidence_outbox ADD CONSTRAINT evidence_outbox_last_failure_at_finite_check
       CHECK ((last_failure_at IS NULL OR isfinite(last_failure_at)) OR true)`,
    );
    const rows = await runInventory(client, "guarded");
    assertWellFormed(rows);
    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      ["VAL-03"],
    );
    const row = rowOf(rows, "VAL-03");
    assert.equal(row.status, "MISMATCH");
    assert.equal(row.blocking, "BLOCKS");
    assert.ok(
      row.actual.includes("isfinite(last_failure_at)") &&
        row.actual.includes("OR true"),
      `the tautological predicate must show, got: ${row.actual}`,
    );
    assert.equal(rowOf(rows, "SUMMARY").actual, GUARDED_DRIFT_SUMMARY);
  });
});

test("dropped identity blocks: SEQ-02/SEQ-03 detect the missing identity relationship", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_noident", async (client) => {
    // DROP IDENTITY removes attidentity and the owned sequence together:
    // the identity attribute check, the pg_depend link check, SEQ-01's
    // existence pin and ABS-01's post-stage presence pin all fire.
    await client.query(
      "ALTER TABLE evidence_outbox_audit ALTER COLUMN id DROP IDENTITY",
    );
    const rows = await runInventory(client, "post");
    assertWellFormed(rows);

    assert.equal(rowOf(rows, "SEQ-02").status, "MISMATCH");
    assert.equal(rowOf(rows, "SEQ-02").blocking, "BLOCKS");
    assert.equal(rowOf(rows, "SEQ-02").actual, "attidentity=<empty>");
    assert.equal(rowOf(rows, "SEQ-03").status, "MISMATCH");
    assert.equal(rowOf(rows, "SEQ-03").actual, "<sequence missing>");
    assert.equal(rowOf(rows, "SEQ-01").status, "MISMATCH");
    assert.equal(rowOf(rows, "SEQ-01").actual, "<sequence missing>");
    assert.equal(rowOf(rows, "ABS-01").status, "MISMATCH");

    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      ["ABS-01", "SEQ-01", "SEQ-02", "SEQ-03"],
    );
    const summary = rows[rows.length - 1];
    assert.equal(summary.status, "MISMATCH");
    assert.equal(summary.actual, MISSING_IDENTITY_SUMMARY);
  });
});

test("detached identity sequence blocks: SEQ-03 requires the pg_depend link, not name and owner", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_detach", async (client) => {
    // Sever only the catalogue link: the sequence keeps its name, its
    // ponte_owner ownership and its ACL, and the column keeps
    // attidentity='a' — only the pg_depend relationship disappears, so a
    // name/owner-based check would wrongly pass.
    await client.query(
      `DELETE FROM pg_depend
        WHERE classid = 'pg_class'::regclass
          AND objid = 'evidence_outbox_audit_id_seq'::regclass
          AND refclassid = 'pg_class'::regclass
          AND refobjid = 'evidence_outbox_audit'::regclass
          AND refobjsubid = (SELECT attnum FROM pg_attribute
                              WHERE attrelid = 'evidence_outbox_audit'::regclass
                                AND attname = 'id')
          AND deptype IN ('a', 'i')`,
    );
    const rows = await runInventory(client, "post");
    assertWellFormed(rows);

    assert.equal(rowOf(rows, "SEQ-01").status, "OK");
    assert.equal(rowOf(rows, "SEQ-02").status, "OK");
    assert.equal(rowOf(rows, "SEQ-02").actual, "attidentity=a");
    assert.equal(rowOf(rows, "SEQ-03").status, "MISMATCH");
    assert.equal(rowOf(rows, "SEQ-03").blocking, "BLOCKS");
    assert.equal(
      rowOf(rows, "SEQ-03").actual,
      "no pg_depend link from evidence_outbox_audit_id_seq to evidence_outbox_audit.id",
    );

    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      ["SEQ-03"],
    );
    const summary = rows[rows.length - 1];
    assert.equal(summary.status, "MISMATCH");
    assert.equal(summary.actual, ONE_SHAPE_ROW_SUMMARY);
  });
});

test("missing primary key blocks: PK-01 detects the dropped constraint", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_nopk", async (client) => {
    await client.query(
      "ALTER TABLE evidence_outbox_audit DROP CONSTRAINT evidence_outbox_audit_pkey",
    );
    const rows = await runInventory(client, "post");
    assertWellFormed(rows);

    assert.equal(rowOf(rows, "PK-01").status, "MISMATCH");
    assert.equal(rowOf(rows, "PK-01").blocking, "BLOCKS");
    assert.equal(rowOf(rows, "PK-01").actual, "<primary key missing>");

    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      ["PK-01"],
    );
    const summary = rows[rows.length - 1];
    assert.equal(summary.status, "MISMATCH");
    assert.equal(summary.actual, ONE_SHAPE_ROW_SUMMARY);
  });
});

test("missing evidence_id index blocks: IDX-01 detects the dropped index", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_noidx", async (client) => {
    await client.query("DROP INDEX evidence_outbox_audit_evidence_id_idx");
    const rows = await runInventory(client, "post");
    assertWellFormed(rows);

    assert.equal(rowOf(rows, "IDX-01").status, "MISMATCH");
    assert.equal(rowOf(rows, "IDX-01").blocking, "BLOCKS");
    assert.equal(rowOf(rows, "IDX-01").actual, "<index missing>");

    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      ["IDX-01"],
    );
    const summary = rows[rows.length - 1];
    assert.equal(summary.status, "MISMATCH");
    assert.equal(summary.actual, ONE_SHAPE_ROW_SUMMARY);
  });
});

test("invalid evidence_id index blocks: IDX-01 detects indisvalid = false", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_badidx", async (client) => {
    // An invalid index still exists by name — only the validity bit gives
    // it away (as after a failed REINDEX CONCURRENTLY).
    await client.query(
      `UPDATE pg_index SET indisvalid = false
        WHERE indexrelid = 'evidence_outbox_audit_evidence_id_idx'::regclass`,
    );
    const rows = await runInventory(client, "post");
    assertWellFormed(rows);

    assert.equal(rowOf(rows, "IDX-01").status, "MISMATCH");
    assert.equal(rowOf(rows, "IDX-01").blocking, "BLOCKS");
    assert.equal(
      rowOf(rows, "IDX-01").actual,
      "evidence_outbox_audit_evidence_id_idx (invalid)",
    );

    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      ["IDX-01"],
    );
    const summary = rows[rows.length - 1];
    assert.equal(summary.status, "MISMATCH");
    assert.equal(summary.actual, ONE_SHAPE_ROW_SUMMARY);
  });
});

test("downgraded dependency deptype blocks: SEQ-03 requires deptype = i exactly", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_deptype", async (client) => {
    // Change only the dependency type: the sequence keeps its name, its
    // ponte_owner ownership and ACL, the column keeps attidentity='a', and
    // the pg_depend row still links the same two objects with the same
    // refobjsubid — only deptype moves off PostgreSQL's internal identity
    // marker, so a link that merely exists would wrongly pass.
    await client.query(
      `UPDATE pg_depend SET deptype = 'a'
        WHERE classid = 'pg_class'::regclass
          AND objid = 'evidence_outbox_audit_id_seq'::regclass
          AND refclassid = 'pg_class'::regclass
          AND refobjid = 'evidence_outbox_audit'::regclass
          AND refobjsubid = (SELECT attnum FROM pg_attribute
                              WHERE attrelid = 'evidence_outbox_audit'::regclass
                                AND attname = 'id')
          AND deptype = 'i'`,
    );
    const rows = await runInventory(client, "post");
    assertWellFormed(rows);

    assert.equal(rowOf(rows, "SEQ-01").status, "OK");
    assert.equal(rowOf(rows, "SEQ-02").status, "OK");
    assert.equal(rowOf(rows, "SEQ-02").actual, "attidentity=a");
    assert.equal(rowOf(rows, "SEQ-03").status, "MISMATCH");
    assert.equal(rowOf(rows, "SEQ-03").blocking, "BLOCKS");
    assert.equal(
      rowOf(rows, "SEQ-03").actual,
      "identity dependency deptype=a (want i)",
    );

    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      ["SEQ-03"],
    );
    const summary = rows[rows.length - 1];
    assert.equal(summary.status, "MISMATCH");
    assert.equal(summary.actual, ONE_SHAPE_ROW_SUMMARY);
  });
});

test("INCLUDE column blocks: IDX-01 rejects an extra non-key column", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_include", async (client) => {
    // An otherwise valid B-tree index on evidence_id with an INCLUDE
    // column: key checks still pass (one key column, evidence_id) but
    // indnatts = 2 — not the plain index migration 019 declares.
    await client.query("DROP INDEX evidence_outbox_audit_evidence_id_idx");
    await client.query(
      `CREATE INDEX evidence_outbox_audit_evidence_id_idx
         ON evidence_outbox_audit (evidence_id) INCLUDE (operation)`,
    );
    const rows = await runInventory(client, "post");
    assertWellFormed(rows);

    assert.equal(rowOf(rows, "IDX-01").status, "MISMATCH");
    assert.equal(rowOf(rows, "IDX-01").blocking, "BLOCKS");
    assert.equal(
      rowOf(rows, "IDX-01").actual,
      "evidence_outbox_audit_evidence_id_idx has 2 columns (want 1: no INCLUDE)",
    );

    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      ["IDX-01"],
    );
    const summary = rows[rows.length - 1];
    assert.equal(summary.status, "MISMATCH");
    assert.equal(summary.actual, ONE_SHAPE_ROW_SUMMARY);
  });
});

test("partial index blocks: IDX-01 requires an unpredicated index", async (t) => {
  if (!(await fixturesCapable())) {
    t.skip("bootstrap disposable target is unavailable");
    return;
  }
  await withTemplateCopy("ponte_inv_partial", async (client) => {
    // An otherwise valid B-tree index on evidence_id with a WHERE clause:
    // indnatts = 1 and the key is right, but indpred is present, so the
    // index does not cover every audited row.
    await client.query("DROP INDEX evidence_outbox_audit_evidence_id_idx");
    await client.query(
      `CREATE INDEX evidence_outbox_audit_evidence_id_idx
         ON evidence_outbox_audit (evidence_id) WHERE operation = 'INSERT'`,
    );
    const rows = await runInventory(client, "post");
    assertWellFormed(rows);

    assert.equal(rowOf(rows, "IDX-01").status, "MISMATCH");
    assert.equal(rowOf(rows, "IDX-01").blocking, "BLOCKS");
    assert.equal(
      rowOf(rows, "IDX-01").actual,
      "evidence_outbox_audit_evidence_id_idx is partial (indpred present)",
    );

    assert.deepEqual(
      mismatchesOf(rows).map((r) => r.check_id),
      ["IDX-01"],
    );
    const summary = rows[rows.length - 1];
    assert.equal(summary.status, "MISMATCH");
    assert.equal(summary.actual, ONE_SHAPE_ROW_SUMMARY);
  });
});

test("stage=current accepts 001-021 and blocks a later migration", async (t) => {
  if (
    process.env.PONTE_INVENTORY_CURRENT_TEMPLATE !== "1" ||
    !(await fixturesCapable())
  ) {
    t.skip("fresh 001-021 disposable template required");
    return;
  }
  await withTemplateCopy("ponte_inv_current_021", async (client) => {
    const current = await runInventory(client, "current");
    assertWellFormed(current);
    assert.equal(
      rowOf(current, "LEDGER-02").actual,
      "complete: 21 entries, stage=current",
    );
    assert.deepEqual(
      mismatchesOf(current).map((r) => r.check_id),
      [],
    );
    await client.query(
      "INSERT INTO schema_migrations(name) VALUES('022_future_unexpected')",
    );
    const later = await runInventory(client, "current");
    const ledger = rowOf(later, "LEDGER-02");
    assert.equal(ledger.status, "MISMATCH");
    assert.equal(ledger.blocking, "BLOCKS");
    assert.equal(ledger.actual, "unexpected: 022_future_unexpected");
  });
});
