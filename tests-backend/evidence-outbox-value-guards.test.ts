/**
 * PR-E1.1 — migration 020 `evidence_outbox` value guards.
 *
 * Proves, entirely against fresh disposable databases created from the
 * verified bootstrap test identity:
 *
 *   1. a clean database applies migration 020 through the real runner and
 *      ends with all three named CHECK constraints present and validated;
 *   2. the constraint semantics: finite values and NULL are accepted, numeric
 *      NaN and both timestamp infinities are rejected with the exact
 *      constraint name (23514), and rejected rows never land;
 *   3. the fail-closed existing-data preflight over the documented partial
 *      sequence 001–018 → invalid legacy rows → 019 → 020: migration 020
 *      aborts with category counts and the affected ids, modifies nothing,
 *      records nothing in `schema_migrations`, and adds no constraint —
 *      without disabling or bypassing any trigger;
 *   4. the preflight total counts DISTINCT affected rows: one row carrying
 *      several invalid guard values is reported once while the per-field
 *      counts still show every invalid value;
 *   5. the in-migration catalogue verification rejects drifted predicates —
 *      a tautological definition that contains the expected fragments but
 *      enforces nothing, and a semantically equivalent but textually
 *      altered definition, both fail the migration's own verification block
 *      (executed from the file between its verification markers) — and the
 *      exact-definition check runs BEFORE any behavioural probe, so an
 *      unexpected catalogue expression is never executed (regression-tested).
 *
 * The suite also refuses to run against an unapproved bootstrap target: the
 * disposable-target guard rejects any non-loopback PONTE_BOOTSTRAP_DATABASE_URL
 * before a pool exists, hence before CREATE/DROP DATABASE can be reached
 * (unit-proven in bootstrap-target-guard.test.ts).
 *
 * No production target is ever contacted; every database and temp directory
 * is dropped in a `finally` block.
 */

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { Client, type Pool, type PoolClient } from "pg";
import { safePool } from "./helpers/safe-pool";
import { applyMigrations, MigrationRunError } from "../scripts/migrate";
import { fixtureScopeAvailable } from "./helpers/fixtures";
import {
  assertDisposableBootstrapTarget,
  guardedBootstrapClient,
  guardedBootstrapPool,
  guardedDerivedBootstrapPool,
  verifyDerivedDisposableDatabase,
  verifyDisposableBootstrapServer,
} from "./helpers/bootstrap-target";
import { provisionDatabasePhase1 } from "../src/server/database-provisioning";

const bootstrapUrl = process.env.PONTE_BOOTSTRAP_DATABASE_URL;

/** Derived-disposable-database policy for this suite's fixture databases. */
const VALGUARD_DERIVED_POLICY = { databasePrefix: "ponte_valguard_" } as const;

const provisioned = Boolean(bootstrapUrl) && fixtureScopeAvailable();

const EXPECTED_CONSTRAINTS = [
  "evidence_outbox_confirmed_block_number_not_nan_check",
  "evidence_outbox_confirmed_at_finite_check",
  "evidence_outbox_last_failure_at_finite_check",
] as const;

let bootstrap: Pool;

before(() => {
  if (!provisioned) return;
  // Fail closed before any connection exists: an unapproved (non-loopback)
  // bootstrap target must be rejected before CREATE/DROP DATABASE can be
  // reached — never merely skipped.
  assertDisposableBootstrapTarget(bootstrapUrl);
  bootstrap = guardedBootstrapPool(bootstrapUrl);
});

after(async () => {
  await bootstrap?.end().catch(() => {});
});

/** Creates a fresh disposable database, runs `fn`, then drops the database. */
async function withFreshDatabase<T>(
  prefix: string,
  fn: (pool: Pool) => Promise<T>,
): Promise<T> {
  // Re-verify immediately before the mutation pair: CREATE DATABASE below
  // and DROP DATABASE in the finally block both derive from this URL, so an
  // unapproved target must be refused before either runs.
  assertDisposableBootstrapTarget(bootstrapUrl);
  const name = `ponte_valguard_${prefix}_${randomUUID().slice(0, 8)}`;
  const admin = await bootstrap.connect();
  try {
    // Server-side identity must verify (role, database, peer address) before
    // any CREATE DATABASE — not just the URL profile.
    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
      admin.query(sql),
    );
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    admin.release();
  }
  // The fixture pool is a bootstrap-role connection to a DERIVED database:
  // it must pass the derived-disposable-database policy (approved
  // bootstrap authority preserved, `ponte_valguard_` prefix, bootstrap
  // role) before the pool exists — an intermediate URL variable must not
  // bypass verification.
  const pool = guardedDerivedBootstrapPool(
    bootstrapUrl,
    name,
    VALGUARD_DERIVED_POLICY,
    (config) => safePool({ ...config, max: 1 }),
  );
  try {
    // Identity verified on a real connection from THIS pool — the pool the
    // fixture mutates through — before the fixture's first statement:
    // bootstrap role, current_database() == the derived database, exact
    // CI/loopback peer.
    await verifyDerivedDisposableDatabase(
      bootstrapUrl,
      name,
      (identitySql) => pool.query(identitySql),
      VALGUARD_DERIVED_POLICY,
    );
    return await fn(pool);
  } finally {
    await pool.end().catch(() => {});
    const cleaner = guardedBootstrapClient(bootstrapUrl);
    try {
      await cleaner.connect();
      await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
        cleaner.query(sql),
      );
      await cleaner.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    } finally {
      await cleaner.end().catch(() => {});
    }
  }
}

/** All migration file names, sorted exactly like the runner applies them. */
function allMigrationFiles(): string[] {
  return readdirSync("migrations")
    .filter((name) => /^\d+_[a-z_]+\.sql$/.test(name))
    .sort();
}

/** A temp directory holding copies of exactly the named migration files. */
function migrationSubsetDir(files: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "ponte-valguard-migrations-"));
  for (const file of files) {
    copyFileSync(join("migrations", file), join(dir, file));
  }
  return dir;
}

/**
 * Migration 020's in-migration catalogue verification, extracted verbatim
 * from the file between its `verification-begin`/`verification-end` markers
 * so drift tests execute the migration's own verification logic — not a
 * copy that could drift from it.
 */
function verificationSection(): string {
  const sql = readFileSync(
    join("migrations", "020_evidence_outbox_value_guards.sql"),
    "utf8",
  );
  const begin = sql.indexOf("-- verification-begin");
  const end = sql.indexOf("-- verification-end");
  assert.ok(begin >= 0, "020 must carry a verification-begin marker");
  assert.ok(end > begin, "020 must carry a verification-end marker");
  const section = sql
    .slice(sql.indexOf("\n", begin) + 1, end)
    .trim();
  assert.ok(
    section.includes("DO $$") && section.includes("value-guard verification"),
    "verification block must contain the migration's own DO verification",
  );
  assert.ok(section.endsWith("$$;"), "verification block must end with the DO terminator");
  return section;
}

/** Runs `work` with `SET ROLE ponte_owner` (a capture-approved writer). */
async function asOwner<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("SET ROLE ponte_owner");
    try {
      return await work(client);
    } finally {
      await client.query("RESET ROLE").catch(() => {});
    }
  } finally {
    client.release();
  }
}

/**
 * Seeds one complete evidence chain (tenant → invoice → quote → evidence →
 * outbox row) as `ponte_owner`, with the given outbox column values passed
 * as query parameters (so `'NaN'`/`'infinity'` reach the columns as real
 * numeric/timestamptz values). Mirrors `seedAnchorRow` but runs against the
 * given fresh database. Returns the outbox id.
 */
async function seedChain(
  pool: Pool,
  outboxValues: Record<string, string | number | null> = {},
): Promise<string> {
  const businessId = randomUUID();
  const invoiceId = randomUUID();
  const quoteId = randomUUID();
  const evidenceId = randomUUID();
  const outboxId = randomUUID();
  const userId = randomUUID();
  const invoiceData = JSON.stringify({
    id: invoiceId,
    reference: `VG-${invoiceId}`,
    status: "Funded",
    supplier: "Value-guard fixture supplier",
    wallet: `0x${"b".repeat(40)}`,
    fundingCurrency: "BRL",
    settlementCurrency: "USDG",
    fundingMinor: "1000",
    amount: 10,
    due: "2027-12-20",
    description: "value-guard fixture",
  });

  await asOwner(pool, async (db) => {
    await db.query("INSERT INTO businesses(id,name) VALUES($1,$2)", [
      businessId,
      "Value guard fixture",
    ]);
    await db.query("INSERT INTO users(id,email) VALUES($1,$2)", [
      userId,
      `vg-${userId}@example.invalid`,
    ]);
    await db.query(
      `INSERT INTO invoices(id,business_id,reference,funding_minor,status,data)
       VALUES($1,$2,$3,1000,'Funded',$4)`,
      [invoiceId, businessId, `VG-${invoiceId}`, invoiceData],
    );
    await db.query(
      `INSERT INTO quotes(id,business_id,invoice_id,source,simulated,data,expires_at)
       VALUES($1,$2,$3,'simulation-fixed-525',true,$4,date_trunc('milliseconds',now())+interval '1 hour')`,
      [quoteId, businessId, invoiceId, JSON.stringify({})],
    );
    await db.query(
      `INSERT INTO route_decision_evidence(id,business_id,invoice_id,quote_id,created_by_user_id,routing_correlation_id,public_evidence_id,evidence_schema_version,quote_schema_version,chain_id,registry_address,sequence,evidence_kind,selected_route_code,quote_snapshot_hash,previous_payload_hash,payload_hash,envelope_version,content_algorithm,ciphertext,nonce,authentication_tag,wrapped_dek,kms_key_reference,kms_key_version,aad_version,kms_provider,wrapped_dek_algorithm,wrapped_dek_format)
       VALUES($1,$2,$3,$4,$5,$6,$7,1,1,421614,$8,1,1,1,$9,$10,$11,1,'AES-256-GCM',$12,$13,$14,$15,'local-test-only/ephemeral/evidence','local-test-only/ephemeral/v1',1,'local-test-only','LOCAL_TEST_RANDOM_BYTES_V1','local-test-random-bytes-v1')`,
      [
        evidenceId,
        businessId,
        invoiceId,
        quoteId,
        userId,
        randomUUID(),
        randomBytes(32),
        Buffer.alloc(20, 2),
        Buffer.alloc(32, 3),
        Buffer.alloc(32, 0),
        Buffer.alloc(32, 4),
        Buffer.alloc(32, 5),
        Buffer.alloc(12, 6),
        Buffer.alloc(16, 7),
        Buffer.alloc(48, 8),
      ],
    );
    const columns = Object.keys(outboxValues);
    const placeholders = columns.map((_, i) => `$${i + 3}`).join(", ");
    await db.query(
      `INSERT INTO evidence_outbox(id,evidence_record_id${columns.length ? `, ${columns.join(", ")}` : ""})
       VALUES($1,$2${placeholders.length ? `, ${placeholders}` : ""})`,
      [outboxId, evidenceId, ...columns.map((c) => outboxValues[c])],
    );
  });

  return outboxId;
}

/** Asserts the three value-guard constraints exist and are validated. */
async function assertGuardsValidated(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    const result = await client.query<{
      conname: string;
      convalidated: boolean;
    }>(
      `SELECT conname, convalidated
         FROM pg_constraint
        WHERE conrelid = 'public.evidence_outbox'::regclass
          AND contype = 'c'
          AND conname = ANY($1)
        ORDER BY conname`,
      [[...EXPECTED_CONSTRAINTS]],
    );
    assert.deepEqual(
      result.rows.map((row) => row.conname),
      [...EXPECTED_CONSTRAINTS].sort(),
      "all three value-guard constraints must exist",
    );
    for (const row of result.rows) {
      assert.equal(row.convalidated, true, `${row.conname} must be validated`);
    }
    const legacy = await client.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint
        WHERE conrelid = 'public.evidence_outbox'::regclass
          AND contype = 'c'
          AND conname = 'evidence_outbox_confirmed_block_number_check'`,
    );
    assert.equal(
      legacy.rowCount,
      1,
      "the pre-existing non-negative constraint must remain in place",
    );
  } finally {
    client.release();
  }
}

/**
 * Seeds a full chain and expects the outbox INSERT itself to be rejected
 * with 23514 naming `constraintName` (the chain rows are scaffolding and
 * never reach the guard columns).
 */
async function expectRejectedInsert(
  pool: Pool,
  outboxValues: Record<string, string | number | null>,
  constraintName: string,
): Promise<void> {
  await asOwner(pool, async (db) => {
    const businessId = randomUUID();
    const invoiceId = randomUUID();
    const quoteId = randomUUID();
    const evidenceId = randomUUID();
    const userId = randomUUID();
    const invoiceData = JSON.stringify({
      id: invoiceId,
      reference: `VG-${invoiceId}`,
      status: "Funded",
      supplier: "Value-guard fixture supplier",
      wallet: `0x${"b".repeat(40)}`,
      fundingCurrency: "BRL",
      settlementCurrency: "USDG",
      fundingMinor: "1000",
      amount: 10,
      due: "2027-12-20",
      description: "value-guard fixture",
    });
    await db.query("INSERT INTO businesses(id,name) VALUES($1,$2)", [
      businessId,
      "Value guard fixture",
    ]);
    await db.query("INSERT INTO users(id,email) VALUES($1,$2)", [
      userId,
      `vg-${userId}@example.invalid`,
    ]);
    await db.query(
      `INSERT INTO invoices(id,business_id,reference,funding_minor,status,data)
       VALUES($1,$2,$3,1000,'Funded',$4)`,
      [invoiceId, businessId, `VG-${invoiceId}`, invoiceData],
    );
    await db.query(
      `INSERT INTO quotes(id,business_id,invoice_id,source,simulated,data,expires_at)
       VALUES($1,$2,$3,'simulation-fixed-525',true,$4,date_trunc('milliseconds',now())+interval '1 hour')`,
      [quoteId, businessId, invoiceId, JSON.stringify({})],
    );
    await db.query(
      `INSERT INTO route_decision_evidence(id,business_id,invoice_id,quote_id,created_by_user_id,routing_correlation_id,public_evidence_id,evidence_schema_version,quote_schema_version,chain_id,registry_address,sequence,evidence_kind,selected_route_code,quote_snapshot_hash,previous_payload_hash,payload_hash,envelope_version,content_algorithm,ciphertext,nonce,authentication_tag,wrapped_dek,kms_key_reference,kms_key_version,aad_version,kms_provider,wrapped_dek_algorithm,wrapped_dek_format)
       VALUES($1,$2,$3,$4,$5,$6,$7,1,1,421614,$8,1,1,1,$9,$10,$11,1,'AES-256-GCM',$12,$13,$14,$15,'local-test-only/ephemeral/evidence','local-test-only/ephemeral/v1',1,'local-test-only','LOCAL_TEST_RANDOM_BYTES_V1','local-test-random-bytes-v1')`,
      [
        evidenceId,
        businessId,
        invoiceId,
        quoteId,
        userId,
        randomUUID(),
        randomBytes(32),
        Buffer.alloc(20, 2),
        Buffer.alloc(32, 3),
        Buffer.alloc(32, 0),
        Buffer.alloc(32, 4),
        Buffer.alloc(32, 5),
        Buffer.alloc(12, 6),
        Buffer.alloc(16, 7),
        Buffer.alloc(48, 8),
      ],
    );
    const columns = Object.keys(outboxValues);
    const placeholders = columns.map((_, i) => `$${i + 3}`).join(", ");
    await assert.rejects(
      db.query(
        `INSERT INTO evidence_outbox(id,evidence_record_id${columns.length ? `, ${columns.join(", ")}` : ""})
         VALUES($1,$2${placeholders.length ? `, ${placeholders}` : ""})`,
        [randomUUID(), evidenceId, ...columns.map((c) => outboxValues[c])],
      ),
      (err: Error & { code?: string }) => {
        assert.equal(err.code, "23514", `${constraintName}: wrong SQLSTATE`);
        assert.ok(
          err.message.includes(constraintName),
          `${constraintName}: message must name the constraint, got: ${err.message}`,
        );
        return true;
      },
    );
  });
}

describe(
  "evidence_outbox value guards (migration 020)",
  {
    skip: provisioned
      ? false
      : "PONTE_BOOTSTRAP_DATABASE_URL / administrative test identity not set",
  },
  () => {
    test("clean database: migration 020 applies and verifies its constraints", async () => {
      await withFreshDatabase("full", async (pool) => {
        await provisionDatabasePhase1(pool, { allowScratchSchemaCreates: true });
        const applied = (await applyMigrations(pool)).applied;
        assert.deepEqual(
          applied,
          allMigrationFiles().map((f) => f.slice(0, -4)),
        );

        const ledger = await pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM schema_migrations",
        );
        assert.equal(ledger.rows[0].n, applied.length);

        await assertGuardsValidated(pool);
      });
    });

    test("constraint semantics: finite/NULL accepted, NaN and ±infinity rejected", async () => {
      await withFreshDatabase("guard", async (pool) => {
        await provisionDatabasePhase1(pool, { allowScratchSchemaCreates: true });
        await applyMigrations(pool);

        // Acceptance: finite values and NULLs across all three guard columns.
        await seedChain(pool, {
          confirmed_block_number: "42",
          confirmed_at: "2026-12-05T01:02:03.123456Z",
          last_failure_class: "timeout",
          last_failure_at: "2026-12-05T01:02:03Z",
        });
        await seedChain(pool, {}); // all three guard columns stay NULL

        // Rejection: numeric NaN on confirmed_block_number.
        await expectRejectedInsert(
          pool,
          { confirmed_block_number: "NaN" },
          EXPECTED_CONSTRAINTS[0],
        );

        // Rejection: both infinities on confirmed_at.
        await expectRejectedInsert(
          pool,
          { confirmed_at: "infinity" },
          EXPECTED_CONSTRAINTS[1],
        );
        await expectRejectedInsert(
          pool,
          { confirmed_at: "-infinity" },
          EXPECTED_CONSTRAINTS[1],
        );

        // Rejection: both infinities on last_failure_at.
        await expectRejectedInsert(
          pool,
          { last_failure_at: "infinity" },
          EXPECTED_CONSTRAINTS[2],
        );
        await expectRejectedInsert(
          pool,
          { last_failure_at: "-infinity" },
          EXPECTED_CONSTRAINTS[2],
        );

        // Nothing rejected ever landed: exactly the two accepted rows exist.
        const count = await pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM evidence_outbox",
        );
        assert.equal(count.rows[0].n, 2, "only accepted rows may exist");
      });
    });

    test("preflight fails closed over 001–018 → invalid rows → 019 → 020", async () => {
      await withFreshDatabase("preflight", async (pool) => {
        await provisionDatabasePhase1(pool, { allowScratchSchemaCreates: true });

        const files = allMigrationFiles();
        const upTo018 = files.filter((f) => f < "019_");
        const only019 = files.filter((f) => f.startsWith("019_"));
        const only020 = files.filter((f) => f.startsWith("020_"));
        assert.equal(upTo018.length, 18, "the pre-capture window is 001–018");
        assert.equal(only019.length, 1);
        assert.equal(only020.length, 1);

        const dir018 = migrationSubsetDir(upTo018);
        const dir019 = migrationSubsetDir(only019);
        const dir020 = migrationSubsetDir(only020);
        try {
          // 1. The pre-capture window: migrations 001–018 only.
          const stage1 = await applyMigrations(pool, dir018);
          assert.equal(stage1.applied.length, 18);

          // 2. Legacy invalid rows enter through ordinary writes — legal here
          //    because capture does not exist yet (the pre-019 window the
          //    specification's scan gate protects).
          const nanId = await seedChain(pool, { confirmed_block_number: "NaN" });
          const infConfirmedId = await seedChain(pool, {
            confirmed_at: "infinity",
          });
          const infFailureId = await seedChain(pool, {
            last_failure_at: "-infinity",
          });

          // 3. Migration 019 installs capture and commits.
          const stage2 = await applyMigrations(pool, dir019);
          assert.deepEqual(stage2.applied, ["019_evidence_outbox_audit"]);
          const ledgerAfter019 = await pool.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM schema_migrations",
          );
          assert.equal(ledgerAfter019.rows[0].n, 19);

          // 4. Migration 020 must fail closed with actionable diagnostics and
          //    change nothing — no trigger is disabled or bypassed to get
          //    there; the invalid rows simply block the guarded migration.
          await assert.rejects(
            applyMigrations(pool, dir020),
            (err: unknown) => {
              assert.ok(err instanceof MigrationRunError, `got ${String(err)}`);
              assert.equal(err.stage, "020_evidence_outbox_value_guards.sql");
              assert.equal(err.code, "P0001");
              assert.match(err.message, /value-guard preflight/);
              assert.match(err.message, /confirmed_block_number NaN=1/);
              assert.match(err.message, /confirmed_at non-finite=1/);
              assert.match(err.message, /last_failure_at non-finite=1/);
              assert.ok(
                err.message.includes(nanId) &&
                  err.message.includes(infConfirmedId) &&
                  err.message.includes(infFailureId),
                `diagnostics must list the affected ids, got: ${err.message}`,
              );
              return true;
            },
          );

          // 5. The failed run left the world untouched: rows unchanged, no
          //    020 ledger entry, no value-guard constraints.
          const rows = await pool.query<{
            id: string;
            nan_still: boolean;
            conf_inf_still: boolean;
            fail_inf_still: boolean;
          }>(
            `SELECT id::text,
                    confirmed_block_number = 'NaN'::numeric AS nan_still,
                    confirmed_at = 'infinity' AS conf_inf_still,
                    last_failure_at = '-infinity' AS fail_inf_still
               FROM evidence_outbox
              WHERE id = ANY($1::uuid[])`,
            [[nanId, infConfirmedId, infFailureId]],
          );
          assert.equal(rows.rowCount, 3, "all three legacy rows must survive");
          assert.ok(
            rows.rows.find((r) => r.id === nanId)?.nan_still,
            "the NaN block number must be unchanged",
          );
          assert.ok(
            rows.rows.find((r) => r.id === infConfirmedId)?.conf_inf_still,
            "the infinite confirmed_at must be unchanged",
          );
          assert.ok(
            rows.rows.find((r) => r.id === infFailureId)?.fail_inf_still,
            "the infinite last_failure_at must be unchanged",
          );

          const ledger = await pool.query<{ n: number; has020: boolean }>(
            `SELECT count(*)::int AS n,
                    bool_or(name = '020_evidence_outbox_value_guards') AS has020
               FROM schema_migrations`,
          );
          assert.equal(ledger.rows[0].n, 19, "the ledger must stay at 019");
          assert.equal(ledger.rows[0].has020, false, "020 must not be recorded");

          const guards = await pool.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_constraint
              WHERE conrelid = 'public.evidence_outbox'::regclass
                AND contype = 'c'
                AND conname = ANY($1)`,
            [[...EXPECTED_CONSTRAINTS]],
          );
          assert.equal(
            guards.rows[0].n,
            0,
            "no value-guard constraint may exist after the failed run",
          );
        } finally {
          rmSync(dir018, { recursive: true, force: true });
          rmSync(dir019, { recursive: true, force: true });
          rmSync(dir020, { recursive: true, force: true });
        }
      });
    });

    test("preflight counts distinct rows when one row carries several invalid values", async () => {
      await withFreshDatabase("preflight_multi", async (pool) => {
        await provisionDatabasePhase1(pool, { allowScratchSchemaCreates: true });

        const files = allMigrationFiles();
        const upTo018 = files.filter((f) => f < "019_");
        const only019 = files.filter((f) => f.startsWith("019_"));
        const only020 = files.filter((f) => f.startsWith("020_"));
        const dir018 = migrationSubsetDir(upTo018);
        const dir019 = migrationSubsetDir(only019);
        const dir020 = migrationSubsetDir(only020);
        try {
          const stage1 = await applyMigrations(pool, dir018);
          assert.equal(stage1.applied.length, 18);

          // ONE legacy row with ALL THREE guard values invalid at once: the
          // preflight total must count it as one distinct affected row while
          // the per-field counts still report each invalid value.
          const multiId = await seedChain(pool, {
            confirmed_block_number: "NaN",
            confirmed_at: "infinity",
            last_failure_at: "-infinity",
          });

          const stage2 = await applyMigrations(pool, dir019);
          assert.deepEqual(stage2.applied, ["019_evidence_outbox_audit"]);

          await assert.rejects(
            applyMigrations(pool, dir020),
            (err: unknown) => {
              assert.ok(err instanceof MigrationRunError, `got ${String(err)}`);
              assert.equal(err.stage, "020_evidence_outbox_value_guards.sql");
              assert.equal(err.code, "P0001");
              assert.match(err.message, /value-guard preflight/);
              // Distinct-row total: one row, even though three field values
              // are invalid (an occurrence-sum total would report 3).
              assert.match(
                err.message,
                /preflight: 1 distinct unresolved non-finite legacy row/,
              );
              assert.match(err.message, /confirmed_block_number NaN=1/);
              assert.match(err.message, /confirmed_at non-finite=1/);
              assert.match(err.message, /last_failure_at non-finite=1/);
              assert.ok(
                err.message.includes(multiId),
                `diagnostics must list the multi-invalid row id, got: ${err.message}`,
              );
              return true;
            },
          );

          // The single row survives untouched and nothing was recorded.
          const rows = await pool.query<{
            id: string;
            nan_still: boolean;
            conf_inf_still: boolean;
            fail_inf_still: boolean;
          }>(
            `SELECT id::text,
                    confirmed_block_number = 'NaN'::numeric AS nan_still,
                    confirmed_at = 'infinity' AS conf_inf_still,
                    last_failure_at = '-infinity' AS fail_inf_still
               FROM evidence_outbox`,
          );
          assert.equal(rows.rowCount, 1, "exactly the one seeded row exists");
          assert.equal(rows.rows[0].id, multiId);
          assert.ok(
            rows.rows[0].nan_still &&
              rows.rows[0].conf_inf_still &&
              rows.rows[0].fail_inf_still,
            "all three invalid values must be unchanged",
          );
          const ledger = await pool.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM schema_migrations",
          );
          assert.equal(ledger.rows[0].n, 19, "the ledger must stay at 019");
        } finally {
          rmSync(dir018, { recursive: true, force: true });
          rmSync(dir019, { recursive: true, force: true });
          rmSync(dir020, { recursive: true, force: true });
        }
      });
    });

    test("catalogue verification rejects a tautological predicate containing the expected fragments", async () => {
      await withFreshDatabase("drift_tautology", async (pool) => {
        await provisionDatabasePhase1(pool, { allowScratchSchemaCreates: true });
        await applyMigrations(pool);

        // Sanity: the extracted verification block passes against the clean
        // catalogue (proves the markers extract the migration's own block).
        await pool.query(verificationSection());

        // Drift: the NaN guard is replaced by a tautology that still
        // contains every fragment a text-fragment check looks for. The
        // exact-definition check runs first, so it fails closed without
        // ever executing the unexpected catalogue expression.
        await pool.query(
          "ALTER TABLE evidence_outbox DROP CONSTRAINT evidence_outbox_confirmed_block_number_not_nan_check",
        );
        await pool.query(
          `ALTER TABLE evidence_outbox ADD CONSTRAINT evidence_outbox_confirmed_block_number_not_nan_check
           CHECK ((confirmed_block_number IS NULL OR confirmed_block_number <> 'NaN'::numeric) OR true)`,
        );

        await assert.rejects(
          pool.query(verificationSection()),
          (err: Error & { code?: string }) => {
            assert.equal(
              err.code,
              "P0001",
              `verification must fail closed with P0001, got ${err.code}: ${err.message}`,
            );
            assert.match(
              err.message,
              /evidence_outbox_confirmed_block_number_not_nan_check/,
            );
            assert.match(err.message, /unexpected definition/);
            assert.ok(
              !err.message.includes("could not be evaluated"),
              `the tautology must be rejected before any probe executes it, got: ${err.message}`,
            );
            return true;
          },
        );
      });
    });

    test("catalogue verification rejects a semantically equivalent but textually altered predicate", async () => {
      await withFreshDatabase("drift_reordered", async (pool) => {
        await provisionDatabasePhase1(pool, { allowScratchSchemaCreates: true });
        await applyMigrations(pool);

        // Sanity: clean verification passes first.
        await pool.query(verificationSection());

        // Drift: same restriction, reordered branches — the behavioural
        // probes accept it, so the exact-predicate equality must reject it.
        await pool.query(
          "ALTER TABLE evidence_outbox DROP CONSTRAINT evidence_outbox_confirmed_at_finite_check",
        );
        await pool.query(
          `ALTER TABLE evidence_outbox ADD CONSTRAINT evidence_outbox_confirmed_at_finite_check
           CHECK (isfinite(confirmed_at) OR confirmed_at IS NULL)`,
        );

        await assert.rejects(
          pool.query(verificationSection()),
          (err: Error & { code?: string }) => {
            assert.equal(
              err.code,
              "P0001",
              `verification must fail closed with P0001, got ${err.code}: ${err.message}`,
            );
            assert.match(err.message, /evidence_outbox_confirmed_at_finite_check/);
            assert.match(err.message, /unexpected definition/);
            return true;
          },
        );
      });
    });

    test("verification checks the exact definition before executing any behavioural probe", async () => {
      await withFreshDatabase("drift_ordering", async (pool) => {
        await provisionDatabasePhase1(pool, { allowScratchSchemaCreates: true });
        await applyMigrations(pool);

        // Sanity: clean verification passes first.
        await pool.query(verificationSection());

        // Drift: a predicate on a column the behavioural probe row does not
        // carry. Executing it would raise a probe-evaluation error; the
        // exact-definition check must instead reject it first — proving an
        // unexpected catalogue expression is never executed.
        await pool.query(
          "ALTER TABLE evidence_outbox DROP CONSTRAINT evidence_outbox_confirmed_at_finite_check",
        );
        await pool.query(
          `ALTER TABLE evidence_outbox ADD CONSTRAINT evidence_outbox_confirmed_at_finite_check
           CHECK (submission_state IS NOT NULL)`,
        );

        await assert.rejects(
          pool.query(verificationSection()),
          (err: Error & { code?: string }) => {
            assert.equal(
              err.code,
              "P0001",
              `verification must fail closed with P0001, got ${err.code}: ${err.message}`,
            );
            assert.match(err.message, /unexpected definition/);
            assert.ok(
              !err.message.includes("could not be evaluated"),
              `the unexpected expression must be rejected before any probe executes it, got: ${err.message}`,
            );
            return true;
          },
        );
      });
    });
  },
);
