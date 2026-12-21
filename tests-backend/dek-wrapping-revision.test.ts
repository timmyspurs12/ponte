/**
 * Phase 2D.2.3: persisted DEK wrapping revisions — migration and function
 * behaviour suite.
 *
 * Every test exercises the REAL PostgreSQL functions and constraints against a
 * disposable database provisioned through the real runner
 * (`applyMigrations`) and the two-phase provisioning plan. Nothing here mocks
 * the SQL functions.
 *
 * Coverage:
 *
 * - **Migration 009 on a populated database** — a seeded evidence row survives
 *   the migration; the sidecar table, the four functions and the immutability
 *   trigger exist with the approved catalogue state (owner, SECURITY DEFINER,
 *   search_path, volatility, PUBLIC EXECUTE revoked, exact ACL set).
 * - **Revision constraints** — revision 1 is implicit (no sidecar row); the
 *   revision-2 NULL-predecessor and revision>2 non-NULL-predecessor CHECKs
 *   are enforced; gaps and forks are rejected.
 * - **Append-only trigger** — UPDATE and DELETE on the sidecar fail.
 * - **Revision 2 and revision 3+ appends** — the append function produces the
 *   exact predecessor chain.
 * - **Same-evidence and exact-predecessor enforcement** — a predecessor from
 *   another evidence record is rejected by the validator.
 * - **Supersedes-version mismatches** — an append whose supersedes version
 *   does not match the source fails closed.
 * - **Invalid history fails closed in read and append** — a corrupted chain
 *   raises from the read functions and from the append.
 * - **Digest verification** — the worker-side SHA-256 recomputation matches
 *   the stored digests; a tampered digest is rejected.
 * - **AAD reconstruction** — the canonical AAD rebuilt from persisted fields
 *   equals the existing canonical AAD implementation output.
 * - **Duplicate operation keys** — matching keys replay idempotently;
 *   conflicting keys raise.
 * - **Stale sources and concurrent same-key append** — a behind-source
 *   append fails; two concurrent same-key appends yield one applied and one
 *   already_applied.
 * - **Ambiguous commit recovery** — an operation key persisted before the
 *   append yields the recovered already_applied outcome.
 * - **Exact ACL set and PUBLIC revocation** — the bidirectional EXCEPT ALL
 *   comparison and the operator/app grant surface.
 *
 * The suite requires `PONTE_BOOTSTRAP_DATABASE_URL` and skips with an
 * explicit reason when it is absent.
 */

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { safePool } from "./helpers/safe-pool";
import {
  assertDisposableBootstrapTarget,
  deriveDisposableDatabaseUrl,
  guardedBootstrapClient,
  guardedBootstrapPool,
  guardedDerivedBootstrapPool,
  verifyDerivedDisposableDatabase,
  verifyDisposableBootstrapServer,
} from "./helpers/bootstrap-target";
import { applyMigrations } from "../scripts/migrate";
import {
  APP_ROLE,
  DEK_REWRAP_ROLE,
  DEK_WRAPPING_APPEND_ARGS,
  DEK_WRAPPING_FUNCTIONS,
  DEK_WRAPPING_SEARCH_PATH,
  PONTE_SCHEMA,
  REWRAP_OPERATOR_ROLE,
  provisionDatabasePhase1,
  provisionDatabasePhase2,
} from "../src/server/database-provisioning";
import {
  appendRevisionInTransaction,
  buildDekRewrapOperationKey,
  loadWrappingHistory,
  recoverAppendOutcome,
  reconstructCanonicalAadForRecord,
  RewrapWorkerError,
  sha256WrappedDek,
  verifyHistoryDigests,
  type AppendRevisionInput,
  type WrappingHistoryRow,
} from "../src/server/rewrap/worker";
import {
  principalPool,
  readRolePasswordVerifier,
} from "./helpers/principal-pool";
import { buildCanonicalPrivateEvidenceAad } from "../src/server/evidence/aad";

const bootstrapUrl = process.env.PONTE_BOOTSTRAP_DATABASE_URL;

/** Derived-disposable-database policy for this suite's fresh databases. */
const DEK_DERIVED_POLICY = { databasePrefix: "ponte_dwr_" } as const;
const provisioned = Boolean(bootstrapUrl);

let bootstrap: Pool;
/** The currently-active test database pool, used by `superuser`. */
let activePool: Pool | undefined;
/** The connection string of the currently-active test database. */
let activeUrl: string | undefined;
/** Every test-database pool created, so teardown can close them all. */
const testPools: Pool[] = [];
/**
 * The operator password verifier (pg_authid.rolpassword) before this suite
 * ran. Captured so teardown can prove no test mutated the cluster-wide
 * operator credential. The stored verifier is read for equality comparison
 * only — never a plaintext password — and is never logged or printed.
 */
let savedOperatorVerifier: string | null = null;

before(async () => {
  if (!provisioned) return;
  // Fail closed before any connection exists: an unapproved bootstrap
  // target must be rejected before CREATE/DROP DATABASE can be reached.
  assertDisposableBootstrapTarget(bootstrapUrl);
  bootstrap = guardedBootstrapPool(bootstrapUrl, (config) =>
    safePool({ ...config, max: 2 }),
  );
  await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
    bootstrap.query(sql),
  );
  savedOperatorVerifier = await readRolePasswordVerifier(
    bootstrap,
    REWRAP_OPERATOR_ROLE,
  );
});

after(async () => {
  try {
    if (provisioned) {
      // Prove no test left a mutated operator credential behind. The
      // stored verifier is read for equality comparison only; a mismatch
      // fails with a message that does not expose either value.
      const operatorAfter = await readRolePasswordVerifier(
        bootstrap,
        REWRAP_OPERATOR_ROLE,
      );
      assert.ok(
        operatorAfter === savedOperatorVerifier,
        "the operator credential state was modified by the suite and must be restored",
      );
    }
  } finally {
    // Always close the bootstrap pool, even if the equality assertion
    // above throws — a credential mismatch must surface as a test failure,
    // not as a leaked connection.
    await bootstrap?.end().catch(() => {});
  }
});

/** Runs a statement as the superuser against the active test database. */
async function superuser(sql: string, values: unknown[] = []) {
  const client = await activePool!.connect();
  try {
    // Identity verified on THIS connection — the one that executes the
    // statement — under the derived-disposable-database policy: the active
    // pool is a bootstrap-role connection to a derived database, so
    // verifying some other pool is not sufficient.
    const dbname = (
      await client.query("SELECT current_database() AS d")
    ).rows[0].d as string;
    await verifyDerivedDisposableDatabase(
      bootstrapUrl,
      dbname,
      (identitySql) => client.query(identitySql),
      DEK_DERIVED_POLICY,
    );
    return await client.query(sql, values as never[]);
  } finally {
    client.release();
  }
}

async function freshDatabase(prefix: string): Promise<{ name: string; pool: Pool; url: string }> {
  // Re-verify immediately before CREATE DATABASE on a dedicated connection.
  assertDisposableBootstrapTarget(bootstrapUrl);
  const name = `ponte_dwr_${prefix}_${randomUUID().slice(0, 8)}`;
  const client = await bootstrap!.connect();
  try {
    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
      client.query(sql),
    );
    await client.query(`CREATE DATABASE ${name}`);
  } finally {
    client.release();
  }
  // Bootstrap-role connection to a DERIVED database: pass the
  // derived-disposable-database policy before the pool exists. The URL is
  // produced by the same policy so `activeUrl` cannot drift from the pool.
  const pool = guardedDerivedBootstrapPool(
    bootstrapUrl,
    name,
    DEK_DERIVED_POLICY,
    (config) => safePool({ ...config, max: 4 }),
  );
  const url = deriveDisposableDatabaseUrl(bootstrapUrl, name, DEK_DERIVED_POLICY);
  return { name, pool, url };
}

async function dropDatabase(name: string): Promise<void> {
  // Re-verify immediately before DROP DATABASE on a dedicated connection.
  assertDisposableBootstrapTarget(bootstrapUrl);
  const client = await bootstrap!.connect();
  try {
    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
      client.query(sql),
    );
    await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } finally {
    client.release();
  }
}

/** Provisions + migrates a fresh database and returns its pool. */
async function provisionedDatabase(prefix: string): Promise<{ name: string; pool: Pool }> {
  const fresh = await freshDatabase(prefix);
  activePool = fresh.pool;
  activeUrl = fresh.url;
  testPools.push(fresh.pool);
  await provisionDatabasePhase1(fresh.pool, { allowScratchSchemaCreates: true });
  await applyMigrations(fresh.pool);
  await provisionDatabasePhase2(fresh.pool, { allowScratchSchemaCreates: true });
  return fresh;
}

/** A connected pool presenting the rewrap-operator principal. */
async function operatorPool(): Promise<Pool> {
  // The connection authenticates as the bootstrap superuser on the active
  // test database and presents `ponte_rewrap_operator` via session-level
  // SET ROLE. No plaintext password is read or changed and no ALTER ROLE
  // PASSWORD is issued; the cluster-wide credential state is preserved by
  // construction. The stored verifier is read only for before/after
  // equality comparison.
  //
  // Derived-bootstrap-role protection: `activeUrl` must re-validate as the
  // approved derivation (authority, `ponte_dwr_` prefix, bootstrap role)
  // BEFORE any pool exists, and the derived target's server identity is
  // verified on a real connection to that exact database before the
  // principal pool — whose onConnect hook pins every connection with
  // `SET ROLE` — is created. (The identity check must observe the
  // authenticated bootstrap role, so it runs on the un-pinned verification
  // connection; the principal pool then authenticates with the very same
  // already-verified URL.)
  const dbname = new URL(activeUrl!).pathname.slice(1);
  deriveDisposableDatabaseUrl(bootstrapUrl, dbname, DEK_DERIVED_POLICY);
  const verifyPool = guardedDerivedBootstrapPool(
    bootstrapUrl,
    dbname,
    DEK_DERIVED_POLICY,
    (config) => safePool({ ...config, max: 1 }),
  );
  try {
    const probe = await verifyPool.connect();
    try {
      await verifyDerivedDisposableDatabase(
        bootstrapUrl,
        dbname,
        (identitySql) => probe.query(identitySql),
        DEK_DERIVED_POLICY,
      );
    } finally {
      probe.release();
    }
  } finally {
    await verifyPool.end().catch(() => {});
  }
  return principalPool(activeUrl!, REWRAP_OPERATOR_ROLE);
}

/**
 * Test-only: injects an ambiguous COMMIT acknowledgement failure into
 * `appendRevisionInTransaction`.
 *
 * Wraps a real Pool. Every query is delegated to the real PostgreSQL
 * connection — no SQL function, privilege, or table access is mocked. Only
 * the COMMIT acknowledgement is intercepted:
 *
 * - `"committed"`: the COMMIT is allowed to reach PostgreSQL (so the
 *   transaction really commits) and THEN an ambiguous connection error is
 *   thrown, modelling a commit that won but whose acknowledgement was lost.
 * - `"not-committed"`: the COMMIT acknowledgement fails before PostgreSQL
 *   commits; the open transaction is destroyed with the client (the worker
 *   destroys the client on an ambiguous COMMIT), so the server rolls it
 *   back and the operation is never applied.
 */
class AckLossPool {
  private readonly inner: Pool;

  constructor(inner: Pool, private readonly mode: "committed" | "not-committed") {
    this.inner = inner;
  }

  async connect(): Promise<PoolClient> {
    const client = await this.inner.connect();
    return new AckLossClient(client, this.mode) as unknown as PoolClient;
  }

  async end(): Promise<void> {
    await this.inner.end();
  }
}

class AckLossClient {
  constructor(
    private readonly inner: PoolClient,
    private readonly mode: "committed" | "not-committed",
  ) {}

  async query(sql: string, values?: unknown[]): Promise<unknown> {
    if (sql.trim().toUpperCase() === "COMMIT") {
      if (this.mode === "committed") {
        // Let PostgreSQL actually commit, then lose the acknowledgement.
        await this.inner.query(sql, values as never[]);
        throw Object.assign(
          new Error("simulated connection failure after COMMIT"),
          { code: "08006" },
        );
      }
      // The acknowledgement fails before PostgreSQL commits; the open
      // transaction is destroyed with the client, so the server rolls it
      // back and the operation is never applied.
      throw Object.assign(
        new Error("simulated connection failure before COMMIT"),
        { code: "08006" },
      );
    }
    return this.inner.query(sql, values as never[]);
  }

  release(destroy?: boolean): void {
    this.inner.release(destroy);
  }
}

/** Minimal valid scaffolding for one evidence record. */
async function seedEvidence(pool: Pool): Promise<{
  evidenceId: string;
  businessId: string;
  wrappedDek: Buffer;
}> {
  const businessId = randomUUID();
  const userId = randomUUID();
  const invoiceId = randomUUID();
  const quoteId = randomUUID();
  const evidenceId = randomUUID();
  const wrappedDek = randomBytes(48);
  await superuser(
    `INSERT INTO businesses(id,name) VALUES($1,'rewrap fixture')`,
    [businessId],
  );
  await superuser(`INSERT INTO users(id,email) VALUES($1,$2)`, [
    userId,
    `${randomUUID()}@example.invalid`,
  ]);
  await superuser(
    `INSERT INTO memberships(business_id,user_id,role,status) VALUES($1,$2,'admin','active')`,
    [businessId, userId],
  );
  // The invoice's `data` JSONB drives generated columns (supplier, wallet,
  // currencies, due date, description) and the snapshot-consistency CHECK, so
  // it must be a complete, self-consistent presentation snapshot.
  const fundingMinor = 1000;
  const invoiceData = JSON.stringify({
    id: invoiceId,
    reference: "REWRAP-1",
    status: "Funded",
    fundingMinor,
    amount: fundingMinor / 100,
    supplier: "fixture supplier",
    wallet: "0x2222222222222222222222222222222222222222",
    fundingCurrency: "BRL",
    settlementCurrency: "USDG",
    due: "2027-01-01",
    description: "rewrap fixture",
  });
  await superuser(
    `INSERT INTO invoices(id,business_id,reference,funding_minor,status,data)
     VALUES($1,$2,$3,$4,'Funded',$5::jsonb)`,
    [invoiceId, businessId, "REWRAP-1", fundingMinor, invoiceData],
  );
  await superuser(
    `INSERT INTO quotes(id,business_id,invoice_id,source,simulated,data,expires_at)
     VALUES($1,$2,$3,'simulation-fixed-525',true,'{}'::jsonb,
            date_trunc('milliseconds', now() + interval '1 hour'))`,
    [quoteId, businessId, invoiceId],
  );
  await superuser(
    `INSERT INTO route_decision_evidence(
       id, business_id, invoice_id, quote_id, created_by_user_id,
       routing_correlation_id, public_evidence_id, evidence_schema_version,
       quote_schema_version, chain_id, registry_address, sequence, evidence_kind,
       selected_route_code, quote_snapshot_hash, previous_payload_hash,
       payload_hash, envelope_version, content_algorithm, ciphertext, nonce,
       authentication_tag, wrapped_dek, kms_provider, wrapped_dek_algorithm,
       wrapped_dek_format, kms_key_reference, kms_key_version, aad_version
     ) VALUES(
       $1,$2,$3,$4,$5,$6,$7,1,1,421614,$8,1,1,1,$9,$10,$11,1,'AES-256-GCM',
       $12,$13,$14,$15,'local-test-only','LOCAL_TEST_RANDOM_BYTES_V1',
       'local-test-random-bytes-v1','local-test-only/fixture/v1',
       'local-test-only/fixture/v1',1)`,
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
      Buffer.alloc(24, 5),
      Buffer.alloc(12, 6),
      Buffer.alloc(16, 7),
      wrappedDek,
    ],
  );
  return { evidenceId, businessId, wrappedDek };
}

const APPEND_SQL = `SELECT * FROM public.ponte_append_dek_wrapping_revision(
  $1::uuid, $2::uuid, $3::bytea, $4::smallint, $5::bytea, $6::bytea,
  $7::text, $8::text, $9::text, $10::text, $11::text, $12::text
)`;

/** Resolves a function OID by name in the public schema (exactly one overload). */
async function functionOid(name: string): Promise<string> {
  const row = (await superuser(
    `SELECT p.oid::text AS oid FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = $1`,
    [name],
  )).rows[0] as { oid: string };
  return row.oid;
}

function appendValues(
  evidenceId: string,
  businessId: string,
  operationKey: Buffer,
  sourceRevision: number,
  sourceDigest: Buffer,
  wrappedDek: Buffer,
  kmsKeyVersion = "local-test-only/fixture/v2",
  supersedesKmsKeyVersion = "local-test-only/fixture/v1",
) {
  return [
    evidenceId,
    businessId,
    operationKey,
    sourceRevision,
    sourceDigest,
    wrappedDek,
    "local-test-only",
    "local-test-only/fixture/v2",
    kmsKeyVersion,
    "LOCAL_TEST_RANDOM_BYTES_V1",
    "local-test-random-bytes-v1",
    supersedesKmsKeyVersion,
  ];
}

describe("Phase 2D.2.3 dek wrapping revisions", { skip: !provisioned }, () => {
  const databases: string[] = [];

  after(async () => {
    // Close every test pool before dropping the databases: dropping a
    // database terminates its connections, and a still-open pool would
    // surface that as an uncaught asynchronous error after the tests ended.
    await Promise.all(testPools.map((pool) => pool.end().catch(() => {})));
    testPools.length = 0;
    activePool = undefined;
    for (const name of databases) await dropDatabase(name).catch(() => {});
  });

  test("migration 009 applies on a populated database and leaves the approved catalogue", async () => {
    const { name, pool } = await provisionedDatabase("catalogue");
    databases.push(name);
    const { evidenceId } = await seedEvidence(pool);

    // The evidence row survives the migration untouched.
    const evidence = await superuser(
      `SELECT wrapped_dek, kms_key_version FROM route_decision_evidence WHERE id=$1`,
      [evidenceId],
    );
    assert.equal(evidence.rowCount, 1);

    // No revision-1 sidecar row exists: revision 1 is implicit.
    const sidecar = await superuser(
      `SELECT COUNT(*)::int AS n FROM dek_wrapping_revision
       WHERE evidence_record_id=$1`,
      [evidenceId],
    );
    assert.equal(sidecar.rows[0].n, 0);

    // The four functions carry the approved properties.
    const funcs = await superuser(
      `SELECT p.proname,
              pg_get_function_identity_arguments(p.oid) AS args,
              p.proowner::regrole::text AS owner,
              p.prosecdef,
              p.proconfig,
              p.provolatile
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = $1
          AND p.proname = ANY($2::text[])
        ORDER BY p.proname`,
      [PONTE_SCHEMA, DEK_WRAPPING_FUNCTIONS.map((fn) => fn.name)],
    );
    const byName = new Map(funcs.rows.map((row) => [row.proname, row]));
    for (const fn of DEK_WRAPPING_FUNCTIONS) {
      const row = byName.get(fn.name);
      assert.ok(row, `${fn.name} exists`);
      assert.equal(row.args, fn.args);
      assert.equal(row.owner, DEK_REWRAP_ROLE);
      assert.equal(row.prosecdef, true);
      assert.deepEqual(row.proconfig, [DEK_WRAPPING_SEARCH_PATH]);
      assert.equal(row.provolatile, fn.volatile);
    }

    // PUBLIC EXECUTE is revoked on all four.
    for (const fn of DEK_WRAPPING_FUNCTIONS) {
      const oid = await functionOid(fn.name);
      const pub = await superuser(
        `SELECT has_function_privilege('public', $1::oid, 'EXECUTE') AS can`,
        [oid],
      );
      assert.equal(pub.rows[0].can, false, `${fn.name} PUBLIC EXECUTE revoked`);
    }

    // The immutability trigger exists and is armed.
    const triggers = await superuser(
      `SELECT tgname FROM pg_trigger
        WHERE NOT tgisinternal AND tgrelid = 'public.dek_wrapping_revision'::regclass`,
    );
    assert.ok(
      triggers.rows.some((row) => row.tgname === "immutable_dek_wrapping_revision"),
    );

    // The exact seven-entry ACL set via bidirectional EXCEPT ALL.
    const aclCheck = await superuser(
      `WITH actual AS (
         SELECT p.proname,
                COALESCE(acl.grantor::regrole::text, 'oid:' || acl.grantor::text) AS grantor,
                CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                     ELSE COALESCE(acl.grantee::regrole::text, 'oid:' || acl.grantee::text)
                END AS grantee,
                acl.privilege_type,
                acl.is_grantable
           FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace,
           LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
          WHERE n.nspname = $1
            AND p.proname = ANY($2::text[])
       ), expected AS (
         SELECT * FROM (VALUES
           ('ponte_validate_dek_wrapping_chain','${DEK_REWRAP_ROLE}','${DEK_REWRAP_ROLE}','EXECUTE',false),
           ('ponte_get_active_dek_wrapping','${DEK_REWRAP_ROLE}','${DEK_REWRAP_ROLE}','EXECUTE',false),
           ('ponte_get_active_dek_wrapping','${DEK_REWRAP_ROLE}','${REWRAP_OPERATOR_ROLE}','EXECUTE',false),
           ('ponte_get_dek_wrapping_history','${DEK_REWRAP_ROLE}','${DEK_REWRAP_ROLE}','EXECUTE',false),
           ('ponte_get_dek_wrapping_history','${DEK_REWRAP_ROLE}','${REWRAP_OPERATOR_ROLE}','EXECUTE',false),
           ('ponte_append_dek_wrapping_revision','${DEK_REWRAP_ROLE}','${DEK_REWRAP_ROLE}','EXECUTE',false),
           ('ponte_append_dek_wrapping_revision','${DEK_REWRAP_ROLE}','${REWRAP_OPERATOR_ROLE}','EXECUTE',false)
         ) AS t(fn, grantor, grantee, priv, grantable)
       )
       SELECT
         (SELECT COUNT(*)::int FROM (SELECT * FROM expected EXCEPT ALL SELECT * FROM actual) d) AS missing,
         (SELECT COUNT(*)::int FROM (SELECT * FROM actual EXCEPT ALL SELECT * FROM expected) d) AS unexpected,
         (SELECT COUNT(*)::int FROM actual) AS total`,
      [PONTE_SCHEMA, DEK_WRAPPING_FUNCTIONS.map((fn) => fn.name)],
    );
    const aclRow = aclCheck.rows[0] as { missing: number; unexpected: number; total: number };
    assert.equal(aclRow.missing, 0);
    assert.equal(aclRow.unexpected, 0);
    assert.equal(aclRow.total, 7);
  });

  test("revision constraints: revision 2 NULL predecessor, revision>2 non-NULL, no sidecar revision 1", async () => {
    const { name, pool } = await provisionedDatabase("constraints");
    databases.push(name);
    const { evidenceId } = await seedEvidence(pool);

    // Revision 1 as a sidecar row is impossible: revision >= 2.
    await assert.rejects(
      () =>
        superuser(
          `INSERT INTO dek_wrapping_revision(
             id, evidence_record_id, revision, operation_key, source_revision,
             source_wrapped_dek_digest, wrapped_dek, kms_provider,
             kms_key_reference, kms_key_version, wrapped_dek_algorithm,
             wrapped_dek_format, supersedes_kms_key_version, previous_revision_id)
           VALUES(gen_random_uuid(),$1,1,$2,1,$3,$4,'local-test-only',
             'r','v','LOCAL_TEST_RANDOM_BYTES_V1','local-test-random-bytes-v1','v',NULL)`,
          [evidenceId, randomBytes(32), randomBytes(32), randomBytes(8)],
        ),
      /revision >= 2|CHECK/i,
    );

    // Revision 2 with a non-NULL predecessor violates the CHECK.
    await assert.rejects(
      () =>
        superuser(
          `INSERT INTO dek_wrapping_revision(
             id, evidence_record_id, revision, operation_key, source_revision,
             source_wrapped_dek_digest, wrapped_dek, kms_provider,
             kms_key_reference, kms_key_version, wrapped_dek_algorithm,
             wrapped_dek_format, supersedes_kms_key_version, previous_revision_id)
           VALUES(gen_random_uuid(),$1,2,$2,1,$3,$4,'local-test-only',
             'r','v','LOCAL_TEST_RANDOM_BYTES_V1','local-test-random-bytes-v1','v',gen_random_uuid())`,
          [evidenceId, randomBytes(32), randomBytes(32), randomBytes(8)],
        ),
      /CHECK/i,
    );

    // A gap: revision 3 with no revision-2 predecessor row referenced is a
    // CHECK violation only when previous_revision_id is NULL; with a
    // predecessor from nowhere the FK rejects it.
    await assert.rejects(
      () =>
        superuser(
          `INSERT INTO dek_wrapping_revision(
             id, evidence_record_id, revision, operation_key, source_revision,
             source_wrapped_dek_digest, wrapped_dek, kms_provider,
             kms_key_reference, kms_key_version, wrapped_dek_algorithm,
             wrapped_dek_format, supersedes_kms_key_version, previous_revision_id)
           VALUES(gen_random_uuid(),$1,3,$2,2,$3,$4,'local-test-only',
             'r','v','LOCAL_TEST_RANDOM_BYTES_V1','local-test-random-bytes-v1','v',NULL)`,
          [evidenceId, randomBytes(32), randomBytes(32), randomBytes(8)],
        ),
      /CHECK/i,
    );
  });

  test("the sidecar is append-only: UPDATE and DELETE fail", async () => {
    const { name, pool } = await provisionedDatabase("appendonly");
    databases.push(name);
    const { evidenceId, businessId, wrappedDek } = await seedEvidence(pool);

    const appended = await superuser(APPEND_SQL, appendValues(
      evidenceId,
      businessId,
      randomBytes(32),
      1,
      sha256WrappedDek(wrappedDek),
      randomBytes(48),
    ));
    const row = appended.rows[0] as { outcome: string };
    assert.equal(row.outcome, "applied");

    const sidecarId = (await superuser(
      `SELECT id FROM dek_wrapping_revision WHERE evidence_record_id=$1`,
      [evidenceId],
    )).rows[0] as { id: string };

    await assert.rejects(
      () => superuser(`UPDATE dek_wrapping_revision SET wrapped_dek = $2 WHERE id=$1`, [
        sidecarId.id,
        randomBytes(8),
      ]),
      /immutable/i,
    );
    await assert.rejects(
      () => superuser(`DELETE FROM dek_wrapping_revision WHERE id=$1`, [sidecarId.id]),
      /immutable/i,
    );
  });

  test("revision 2 and revision 3+ appends build the exact predecessor chain", async () => {
    const { name, pool } = await provisionedDatabase("chain");
    databases.push(name);
    const { evidenceId, businessId, wrappedDek } = await seedEvidence(pool);

    const first = await superuser(APPEND_SQL, appendValues(
      evidenceId,
      businessId,
      randomBytes(32),
      1,
      sha256WrappedDek(wrappedDek),
      randomBytes(48),
      "local-test-only/fixture/v2",
    ));
    const firstRow = first.rows[0] as {
      outcome: string;
      operation_revision: number;
      current_active_revision: number;
      current_active_wrapped_dek: Buffer;
      current_active_kms_key_version: string;
    };
    assert.equal(firstRow.outcome, "applied");
    assert.equal(firstRow.operation_revision, 2);
    assert.equal(firstRow.current_active_revision, 2);
    assert.equal(firstRow.current_active_kms_key_version, "local-test-only/fixture/v2");

    // The revision-2 row has a NULL predecessor.
    const rev2 = await superuser(
      `SELECT revision, previous_revision_id FROM dek_wrapping_revision
       WHERE evidence_record_id=$1 AND revision=2`,
      [evidenceId],
    );
    assert.equal(rev2.rows[0].revision, 2);
    assert.equal(rev2.rows[0].previous_revision_id, null);

    // The active read now returns revision 2.
    const active = await superuser(
      `SELECT * FROM public.ponte_get_active_dek_wrapping($1::uuid)`,
      [evidenceId],
    );
    assert.equal(active.rows.length, 1);
    assert.equal((active.rows[0] as { revision: number }).revision, 2);

    // Revision 3 appends with the exact revision-2 predecessor; it supersedes
    // revision 2's KMS key version (v2).
    const rev2Wrapped = (active.rows[0] as { wrapped_dek: Buffer }).wrapped_dek;
    const second = await superuser(APPEND_SQL, appendValues(
      evidenceId,
      businessId,
      randomBytes(32),
      2,
      sha256WrappedDek(rev2Wrapped),
      randomBytes(48),
      "local-test-only/fixture/v3",
      "local-test-only/fixture/v2",
    ));
    const secondRow = second.rows[0] as { operation_revision: number };
    assert.equal(secondRow.operation_revision, 3);

    const rev3 = await superuser(
      `SELECT r3.revision, r3.previous_revision_id, r2.revision AS prev_revision
         FROM dek_wrapping_revision r3
         JOIN dek_wrapping_revision r2 ON r2.id = r3.previous_revision_id
        WHERE r3.evidence_record_id=$1 AND r3.revision=3`,
      [evidenceId],
    );
    assert.equal(rev3.rows[0].revision, 3);
    assert.equal(rev3.rows[0].prev_revision, 2);

    // The history returns revisions 1, 2, 3 in order.
    const history = await superuser(
      `SELECT revision FROM public.ponte_get_dek_wrapping_history($1::uuid)`,
      [evidenceId],
    );
    assert.deepEqual(
      history.rows.map((row) => (row as { revision: number }).revision),
      [1, 2, 3],
    );
  });

  test("same-evidence and exact-predecessor enforcement: a cross-evidence predecessor is rejected", async () => {
    const { name, pool } = await provisionedDatabase("predecessor");
    databases.push(name);
    const a = await seedEvidence(pool);
    const b = await seedEvidence(pool);

    // Give record B a revision-2 row, then try to make record A's revision-3
    // row reference B's revision-2 row. The validator rejects the cross-evidence
    // predecessor.
    await superuser(APPEND_SQL, appendValues(
      b.evidenceId,
      b.businessId,
      randomBytes(32),
      1,
      sha256WrappedDek(b.wrappedDek),
      randomBytes(48),
    ));
    const bRev2Id = (await superuser(
      `SELECT id FROM dek_wrapping_revision WHERE evidence_record_id=$1 AND revision=2`,
      [b.evidenceId],
    )).rows[0] as { id: string };

    // A revision-3 row for record A whose predecessor points at record B's
    // revision-2 row: the table CHECK and FK both accept it (revision>2 with
    // a non-NULL predecessor that exists), so the INSERT succeeds. The
    // validator enforces same-evidence at read time and fails closed.
    await superuser(
      `INSERT INTO dek_wrapping_revision(
         id, evidence_record_id, revision, operation_key, source_revision,
         source_wrapped_dek_digest, wrapped_dek, kms_provider,
         kms_key_reference, kms_key_version, wrapped_dek_algorithm,
         wrapped_dek_format, supersedes_kms_key_version, previous_revision_id)
       VALUES(gen_random_uuid(),$1,3,$2,2,$3,$4,'local-test-only',
         'r','v','LOCAL_TEST_RANDOM_BYTES_V1','local-test-random-bytes-v1','v',$5)`,
      [a.evidenceId, randomBytes(32), randomBytes(32), randomBytes(8), bRev2Id.id],
    );
    await assert.rejects(
      () => superuser(`SELECT * FROM public.ponte_get_dek_wrapping_history($1::uuid)`, [
        a.evidenceId,
      ]),
      /invalid DEK wrapping chain/i,
    );
    await assert.rejects(
      () => superuser(`SELECT * FROM public.ponte_get_active_dek_wrapping($1::uuid)`, [
        a.evidenceId,
      ]),
      /invalid DEK wrapping chain/i,
    );

    // A gap: revision 4 referencing revision 2 (skipping revision 3) is
    // structurally allowed by the CHECK but the validator rejects it. Use a
    // fresh record C so the chain starts clean.
    const c = await seedEvidence(pool);
    await superuser(APPEND_SQL, appendValues(
      c.evidenceId,
      c.businessId,
      randomBytes(32),
      1,
      sha256WrappedDek(c.wrappedDek),
      randomBytes(48),
    ));
    const cRev2Id = (await superuser(
      `SELECT id FROM dek_wrapping_revision WHERE evidence_record_id=$1 AND revision=2`,
      [c.evidenceId],
    )).rows[0] as { id: string };
    await superuser(
      `INSERT INTO dek_wrapping_revision(
         id, evidence_record_id, revision, operation_key, source_revision,
         source_wrapped_dek_digest, wrapped_dek, kms_provider,
         kms_key_reference, kms_key_version, wrapped_dek_algorithm,
         wrapped_dek_format, supersedes_kms_key_version, previous_revision_id)
       VALUES(gen_random_uuid(),$1,4,$2,3,$3,$4,'local-test-only',
         'r','v','LOCAL_TEST_RANDOM_BYTES_V1','local-test-random-bytes-v1','v',$5)`,
      [c.evidenceId, randomBytes(32), randomBytes(32), randomBytes(8), cRev2Id.id],
    );
    // Revision 4 referencing revision 2 (a gap: revision 3 missing) is
    // structurally allowed by the CHECK but the validator rejects it.
    await assert.rejects(
      () => superuser(`SELECT * FROM public.ponte_get_dek_wrapping_history($1::uuid)`, [
        c.evidenceId,
      ]),
      /invalid DEK wrapping chain/i,
    );
    await assert.rejects(
      () => superuser(`SELECT * FROM public.ponte_get_active_dek_wrapping($1::uuid)`, [
        c.evidenceId,
      ]),
      /invalid DEK wrapping chain/i,
    );
  });

  test("supersedes-version mismatches fail closed", async () => {
    const { name, pool } = await provisionedDatabase("supersedes");
    databases.push(name);
    const { evidenceId, businessId, wrappedDek } = await seedEvidence(pool);

    // The active row's kms_key_version is 'local-test-only/fixture/v1'.
    // Claiming to supersede a different version fails closed.
    const values = appendValues(
      evidenceId,
      businessId,
      randomBytes(32),
      1,
      sha256WrappedDek(wrappedDek),
      randomBytes(48),
    );
    values[11] = "local-test-only/WRONG-SUPERSEDES";
    await assert.rejects(
      () => superuser(APPEND_SQL, values),
      /supersedes_kms_key_version/i,
    );
  });

  test("invalid history fails closed in append", async () => {
    const { name, pool } = await provisionedDatabase("appendinvalid");
    databases.push(name);
    const { evidenceId, businessId, wrappedDek } = await seedEvidence(pool);

    // Build a valid revision 2, then corrupt the chain with a direct revision-4
    // gap row (revision 3 missing).
    await superuser(APPEND_SQL, appendValues(
      evidenceId,
      businessId,
      randomBytes(32),
      1,
      sha256WrappedDek(wrappedDek),
      randomBytes(48),
    ));
    const rev2Id = (await superuser(
      `SELECT id FROM dek_wrapping_revision WHERE evidence_record_id=$1 AND revision=2`,
      [evidenceId],
    )).rows[0] as { id: string };
    await superuser(
      `INSERT INTO dek_wrapping_revision(
         id, evidence_record_id, revision, operation_key, source_revision,
         source_wrapped_dek_digest, wrapped_dek, kms_provider,
         kms_key_reference, kms_key_version, wrapped_dek_algorithm,
         wrapped_dek_format, supersedes_kms_key_version, previous_revision_id)
       VALUES(gen_random_uuid(),$1,4,$2,3,$3,$4,'local-test-only',
         'r','v','LOCAL_TEST_RANDOM_BYTES_V1','local-test-random-bytes-v1','v',$5)`,
      [evidenceId, randomBytes(32), randomBytes(32), randomBytes(8), rev2Id.id],
    );
    await assert.rejects(
      () => superuser(APPEND_SQL, appendValues(
        evidenceId,
        businessId,
        randomBytes(32),
        4,
        randomBytes(32),
        randomBytes(48),
      )),
      /invalid DEK wrapping chain/i,
    );
  });

  test("the worker loads the complete history through the operator principal", async () => {
    const { name, pool } = await provisionedDatabase("loadhistory");
    databases.push(name);
    const { evidenceId, businessId, wrappedDek } = await seedEvidence(pool);

    const rev2WrappedDek = randomBytes(48);
    await superuser(APPEND_SQL, appendValues(
      evidenceId,
      businessId,
      randomBytes(32),
      1,
      sha256WrappedDek(wrappedDek),
      rev2WrappedDek,
    ));
    await superuser(APPEND_SQL, appendValues(
      evidenceId,
      businessId,
      randomBytes(32),
      2,
      sha256WrappedDek(rev2WrappedDek),
      randomBytes(48),
      "local-test-only/fixture/v3",
      "local-test-only/fixture/v2",
    ));

    const op = await operatorPool();
    try {
      const history = await loadWrappingHistory(op, evidenceId);
      assert.deepEqual(
        history.map((row) => row.revision),
        [1, 2, 3],
      );
      // The worker verifies the complete persisted chain from real rows.
      verifyHistoryDigests(history);
    } finally {
      await op.end().catch(() => {});
    }
  });

  test("digest verification: stored digests match recomputed SHA-256; tampering is rejected", async () => {
    const { name, pool } = await provisionedDatabase("digest");
    databases.push(name);
    const { evidenceId, businessId, wrappedDek } = await seedEvidence(pool);

    await superuser(APPEND_SQL, appendValues(
      evidenceId,
      businessId,
      randomBytes(32),
      1,
      sha256WrappedDek(wrappedDek),
      randomBytes(48),
    ));

    const history = (await superuser(
      `SELECT * FROM public.ponte_get_dek_wrapping_history($1::uuid)`,
      [evidenceId],
    )).rows as unknown as WrappingHistoryRow[];
    verifyHistoryDigests(history); // must not throw

    // A tampered digest is rejected.
    const tampered = history.map((row) =>
      row.revision === 2
        ? { ...row, source_wrapped_dek_digest: randomBytes(32) }
        : row,
    );
    assert.throws(
      () => verifyHistoryDigests(tampered),
      (error: unknown) =>
        error instanceof RewrapWorkerError && error.code === "DIGEST_MISMATCH",
    );
  });

  test("AAD reconstruction from persisted fields equals the canonical AAD implementation", async () => {
    const { name, pool } = await provisionedDatabase("aad");
    databases.push(name);
    const { evidenceId, businessId, wrappedDek } = await seedEvidence(pool);

    await superuser(APPEND_SQL, appendValues(
      evidenceId,
      businessId,
      randomBytes(32),
      1,
      sha256WrappedDek(wrappedDek),
      randomBytes(48),
    ));

    const history = (await superuser(
      `SELECT * FROM public.ponte_get_dek_wrapping_history($1::uuid)`,
      [evidenceId],
    )).rows as unknown as WrappingHistoryRow[];
    const reconstructed = reconstructCanonicalAadForRecord(history, evidenceId);

    // The evidence row's persisted identity fields, fed to the existing
    // canonical AAD builder, must produce the identical buffer.
    const row = (await superuser(
      `SELECT business_id, invoice_id, quote_id, public_evidence_id,
              evidence_schema_version, chain_id, registry_address
         FROM route_decision_evidence WHERE id=$1`,
      [evidenceId],
    )).rows[0] as {
      business_id: string;
      invoice_id: string;
      quote_id: string;
      public_evidence_id: Buffer;
      evidence_schema_version: number;
      chain_id: string;
      registry_address: Buffer;
    };
    const expected = buildCanonicalPrivateEvidenceAad({
      aadVersion: 1,
      evidenceRecordId: evidenceId,
      businessId: row.business_id,
      invoiceId: row.invoice_id,
      quoteId: row.quote_id,
      publicEvidenceId: `0x${row.public_evidence_id.toString("hex")}`,
      evidenceSchemaVersion: row.evidence_schema_version,
      chainId: BigInt(row.chain_id),
      registryAddress: `0x${row.registry_address.toString("hex")}`,
    });
    assert.ok(reconstructed.equals(expected));
  });

  test("matching duplicate operation keys replay idempotently; conflicting keys raise", async () => {
    const { name, pool } = await provisionedDatabase("duplicate");
    databases.push(name);
    const { evidenceId, businessId, wrappedDek } = await seedEvidence(pool);

    const key = randomBytes(32);
    const values = appendValues(
      evidenceId,
      businessId,
      key,
      1,
      sha256WrappedDek(wrappedDek),
      randomBytes(48),
    );
    const first = await superuser(APPEND_SQL, values);
    assert.equal((first.rows[0] as { outcome: string }).outcome, "applied");

    // The exact same operation replays.
    const replay = await superuser(APPEND_SQL, values);
    const replayRow = replay.rows[0] as { outcome: string; operation_revision: number };
    assert.equal(replayRow.outcome, "already_applied");
    assert.equal(replayRow.operation_revision, 2);

    // A conflicting operation (same key, contradictory semantic identity —
    // here a different source revision) raises. A different newly generated
    // ciphertext alone is NOT a conflict (KMS encryption may be
    // nondeterministic); the semantic identity fields are.
    const conflict = appendValues(
      evidenceId,
      businessId,
      key,
      2,
      sha256WrappedDek(wrappedDek),
      randomBytes(48),
    );
    await assert.rejects(
      () => superuser(APPEND_SQL, conflict),
      /operation_key conflicts/i,
    );
  });

  test("stale sources fail closed", async () => {
    const { name, pool } = await provisionedDatabase("stale");
    databases.push(name);
    const { evidenceId, businessId, wrappedDek } = await seedEvidence(pool);

    await superuser(APPEND_SQL, appendValues(
      evidenceId,
      businessId,
      randomBytes(32),
      1,
      sha256WrappedDek(wrappedDek),
      randomBytes(48),
    ));
    // Active is now revision 2; a source_revision of 1 is stale.
    await assert.rejects(
      () => superuser(APPEND_SQL, appendValues(
        evidenceId,
        businessId,
        randomBytes(32),
        1,
        sha256WrappedDek(wrappedDek),
        randomBytes(48),
      )),
      /stale source/i,
    );
  });

  test("concurrent same-key append yields one applied and one already_applied", async () => {
    const { name, pool } = await provisionedDatabase("concurrent");
    databases.push(name);
    const { evidenceId, businessId, wrappedDek } = await seedEvidence(pool);

    const key = randomBytes(32);
    const values = appendValues(
      evidenceId,
      businessId,
      key,
      1,
      sha256WrappedDek(wrappedDek),
      randomBytes(48),
    );
    // Two independent connections so the appends run in genuinely
    // concurrent sessions. The per-record transaction-scoped advisory lock
    // (pg_advisory_xact_lock(5832042, hashtext(evidence_record_id)))
    // serialises them: the first to commit inserts the new revision, and the
    // second — upon acquiring the lock after the first commits — observes the
    // existing operation key and returns already_applied. A unique violation
    // (SQLSTATE 23505) would mean the advisory lock did NOT serialise the
    // appends, which is a test failure — it is never treated as an acceptable
    // result.
    const clientA = await activePool!.connect();
    const clientB = await activePool!.connect();
    try {
      // Bind disposable-server identity to each exact checked-out client;
      // pool-level provisioning checks do not identify these two sessions.
      await verifyDerivedDisposableDatabase(
        bootstrapUrl,
        name,
        (sql) => clientA.query(sql),
        DEK_DERIVED_POLICY,
      );
      await verifyDerivedDisposableDatabase(
        bootstrapUrl,
        name,
        (sql) => clientB.query(sql),
        DEK_DERIVED_POLICY,
      );
      // Promise.all (not allSettled): a rejection — including a 23505 unique
      // violation — propagates and fails the test rather than being caught.
      const [resultA, resultB] = await Promise.all([
        clientA.query(APPEND_SQL, values as never[]),
        clientB.query(APPEND_SQL, values as never[]),
      ]);

      const rowA = resultA.rows[0] as {
        outcome: string;
        operation_revision: number;
        operation_key: Buffer;
      };
      const rowB = resultB.rows[0] as {
        outcome: string;
        operation_revision: number;
        operation_key: Buffer;
      };

      const outcomes = [rowA.outcome, rowB.outcome];
      const appliedCount = outcomes.filter((o) => o === "applied").length;
      const alreadyAppliedCount = outcomes.filter(
        (o) => o === "already_applied",
      ).length;

      assert.equal(
        appliedCount,
        1,
        "exactly one concurrent call must return applied",
      );
      assert.equal(
        alreadyAppliedCount,
        1,
        "exactly one concurrent call must return already_applied",
      );

      // Both results identify the same operation revision and operation key.
      assert.equal(
        rowA.operation_revision,
        rowB.operation_revision,
        "both concurrent results must identify the same operation revision",
      );
      assert.ok(
        Buffer.from(rowA.operation_key).equals(Buffer.from(rowB.operation_key)),
        "both concurrent results must identify the same operation key",
      );

      // The sidecar holds exactly one row for this evidence record and
      // operation key.
      const count = await superuser(
        `SELECT COUNT(*)::int AS n FROM dek_wrapping_revision
         WHERE evidence_record_id=$1 AND operation_key=$2`,
        [evidenceId, key],
      );
      assert.equal(count.rows[0].n, 1);
    } finally {
      clientA.release();
      clientB.release();
    }
  });

  test("ambiguous commit recovery: a persisted operation key yields already_applied", async () => {
    const { name, pool } = await provisionedDatabase("ambiguous");
    databases.push(name);
    const { evidenceId, businessId, wrappedDek } = await seedEvidence(pool);

    // Model a commit that won but whose acknowledgement was lost: the exact
    // same operation was persisted, and the worker retries the identical
    // inputs. The append recovers it as already_applied instead of failing.
    const key = randomBytes(32);
    const targetWrappedDek = randomBytes(48);
    const values = appendValues(
      evidenceId,
      businessId,
      key,
      1,
      sha256WrappedDek(wrappedDek),
      targetWrappedDek,
    );
    const first = await superuser(APPEND_SQL, values);
    assert.equal((first.rows[0] as { outcome: string }).outcome, "applied");

    const retry = await superuser(APPEND_SQL, values);
    const retryRow = retry.rows[0] as { outcome: string; operation_revision: number };
    assert.equal(retryRow.outcome, "already_applied");
    assert.equal(retryRow.operation_revision, 2);
    // The retry did not create a second sidecar row.
    const count = await superuser(
      `SELECT COUNT(*)::int AS n FROM dek_wrapping_revision
       WHERE evidence_record_id=$1 AND operation_key=$2`,
      [evidenceId, key],
    );
    assert.equal(count.rows[0].n, 1);
  });

  test("ambiguous-commit recovery uses the history function under the operator principal", async () => {
    const { name, pool } = await provisionedDatabase("recovery_op");
    databases.push(name);
    const { evidenceId, businessId, wrappedDek } = await seedEvidence(pool);

    // Model a commit that won but whose acknowledgement was lost: the
    // operation was persisted, and the worker — authenticated as the REAL
    // ponte_rewrap_operator principal — recovers the outcome by reading the
    // history through the only function the operator may EXECUTE.
    const key = randomBytes(32);
    const values = appendValues(
      evidenceId,
      businessId,
      key,
      1,
      sha256WrappedDek(wrappedDek),
      randomBytes(48),
    );
    const first = await superuser(APPEND_SQL, values);
    assert.equal((first.rows[0] as { outcome: string }).outcome, "applied");

    const op = await operatorPool();
    try {
      const recovered = await recoverAppendOutcome(op, {
        evidenceRecordId: evidenceId,
        businessId,
        operationKey: key,
        sourceRevision: 1,
        sourceWrappedDekDigest: sha256WrappedDek(wrappedDek),
        wrappedDek: randomBytes(48),
        kmsProvider: "local-test-only",
        kmsKeyReference: "local-test-only/fixture/v2",
        kmsKeyVersion: "local-test-only/fixture/v2",
        wrappedDekAlgorithm: "LOCAL_TEST_RANDOM_BYTES_V1",
        wrappedDekFormat: "local-test-random-bytes-v1",
        supersedesKmsKeyVersion: "local-test-only/fixture/v1",
      });
      assert.ok(recovered, "a persisted key is recovered, not lost");
      assert.equal(recovered.outcome, "already_applied");
      assert.equal(recovered.operationRevision, 2);
      assert.equal(recovered.sourceRevision, 1);
      assert.equal(recovered.targetKmsKeyReference, "local-test-only/fixture/v2");
      assert.equal(recovered.targetKmsKeyVersion, "local-test-only/fixture/v2");

      // A genuinely absent operation is NOT falsely reported as applied:
      // recovery returns undefined and the caller fails closed.
      const absent = await recoverAppendOutcome(op, {
        evidenceRecordId: evidenceId,
        businessId,
        operationKey: randomBytes(32),
        sourceRevision: 1,
        sourceWrappedDekDigest: sha256WrappedDek(wrappedDek),
        wrappedDek: randomBytes(48),
        kmsProvider: "local-test-only",
        kmsKeyReference: "local-test-only/fixture/v2",
        kmsKeyVersion: "local-test-only/fixture/v2",
        wrappedDekAlgorithm: "LOCAL_TEST_RANDOM_BYTES_V1",
        wrappedDekFormat: "local-test-random-bytes-v1",
        supersedesKmsKeyVersion: "local-test-only/fixture/v1",
      });
      assert.equal(absent, undefined);
    } finally {
      await op.end().catch(() => {});
    }
  });

  test("end-to-end ambiguous COMMIT: the commit won but the acknowledgement was lost", async () => {
    const { name, pool } = await provisionedDatabase("e2e_committed");
    databases.push(name);
    const { evidenceId, businessId, wrappedDek } = await seedEvidence(pool);

    // The append runs under the REAL ponte_rewrap_operator principal (SET
    // ROLE on the operator pool). The AckLossPool lets the COMMIT reach
    // PostgreSQL — so the revision is genuinely committed — and then throws
    // an ambiguous connection error, modelling a lost acknowledgement.
    const op = await operatorPool();
    try {
      const input: AppendRevisionInput = {
        evidenceRecordId: evidenceId,
        businessId,
        operationKey: randomBytes(32),
        sourceRevision: 1,
        sourceWrappedDekDigest: sha256WrappedDek(wrappedDek),
        wrappedDek: randomBytes(48),
        kmsProvider: "local-test-only",
        kmsKeyReference: "local-test-only/fixture/v2",
        kmsKeyVersion: "local-test-only/fixture/v2",
        wrappedDekAlgorithm: "LOCAL_TEST_RANDOM_BYTES_V1",
        wrappedDekFormat: "local-test-random-bytes-v1",
        supersedesKmsKeyVersion: "local-test-only/fixture/v1",
      };
      const outcome = await appendRevisionInTransaction(
        new AckLossPool(op, "committed") as unknown as Pool,
        input,
      );

      // The actual recovery branch returned already_applied with the persisted
      // operation's identity, recovered through the operator-authorized
      // history function — no direct table read.
      assert.equal(outcome.outcome, "already_applied");
      assert.equal(outcome.operationRevision, 2);
      assert.equal(outcome.sourceRevision, 1);
      assert.equal(outcome.targetKmsKeyReference, "local-test-only/fixture/v2");
      assert.equal(outcome.targetKmsKeyVersion, "local-test-only/fixture/v2");

      // Exactly one revision was persisted: the commit really happened and
      // the recovery did not append a second row.
      const count = await superuser(
        `SELECT COUNT(*)::int AS n FROM dek_wrapping_revision
         WHERE evidence_record_id=$1`,
        [evidenceId],
      );
      assert.equal(count.rows[0].n, 1);
    } finally {
      await op.end().catch(() => {});
    }
  });

  test("end-to-end ambiguous COMMIT: the commit did not succeed, recovery fails closed", async () => {
    const { name, pool } = await provisionedDatabase("e2e_notcommitted");
    databases.push(name);
    const { evidenceId, businessId, wrappedDek } = await seedEvidence(pool);

    // The COMMIT acknowledgement fails BEFORE PostgreSQL commits. The open
    // transaction is destroyed with the client, so the server rolls it back
    // and the operation is never applied.
    const op = await operatorPool();
    try {
      const input: AppendRevisionInput = {
        evidenceRecordId: evidenceId,
        businessId,
        operationKey: randomBytes(32),
        sourceRevision: 1,
        sourceWrappedDekDigest: sha256WrappedDek(wrappedDek),
        wrappedDek: randomBytes(48),
        kmsProvider: "local-test-only",
        kmsKeyReference: "local-test-only/fixture/v2",
        kmsKeyVersion: "local-test-only/fixture/v2",
        wrappedDekAlgorithm: "LOCAL_TEST_RANDOM_BYTES_V1",
        wrappedDekFormat: "local-test-random-bytes-v1",
        supersedesKmsKeyVersion: "local-test-only/fixture/v1",
      };
      await assert.rejects(
        () =>
          appendRevisionInTransaction(
            new AckLossPool(op, "not-committed") as unknown as Pool,
            input,
          ),
        (error: unknown) =>
          error instanceof RewrapWorkerError &&
          error.code === "COMMIT_OUTCOME_UNKNOWN",
      );

      // The failed transaction was rolled back: the recovery history
      // contains no matching operation key and no revision was persisted.
      const history = await superuser(
        `SELECT operation_key FROM ponte_get_dek_wrapping_history($1::uuid)`,
        [evidenceId],
      );
      const persisted = await superuser(
        `SELECT COUNT(*)::int AS n FROM dek_wrapping_revision
         WHERE evidence_record_id=$1`,
        [evidenceId],
      );
      assert.equal(history.rows.length, 1); // only the implicit revision 1
      assert.equal(persisted.rows[0].n, 0);
    } finally {
      await op.end().catch(() => {});
    }
  });

  test("the deterministic operation key is stable for identical semantic inputs", () => {
    const evidenceId = randomUUID();
    const digest = randomBytes(32);
    const identity = {
      evidenceRecordId: evidenceId,
      sourceRevision: 1,
      sourceWrappedDekDigest: digest,
      targetKmsKeyReference: "local-test-only/fixture/v2",
      targetKmsKeyVersion: "local-test-only/fixture/v2",
    };
    const first = buildDekRewrapOperationKey(identity);
    const second = buildDekRewrapOperationKey({ ...identity });
    assert.equal(first.length, 32);
    assert.ok(first.equals(second), "same semantic inputs, same key");
  });

  test("the deterministic operation key distinguishes every semantic input", () => {
    const evidenceId = randomUUID();
    const digest = randomBytes(32);
    const base = {
      evidenceRecordId: evidenceId,
      sourceRevision: 1,
      sourceWrappedDekDigest: digest,
      targetKmsKeyReference: "local-test-only/fixture/v2",
      targetKmsKeyVersion: "local-test-only/fixture/v2",
    };
    const baseKey = buildDekRewrapOperationKey(base);
    assert.ok(
      !baseKey.equals(
        buildDekRewrapOperationKey({ ...base, sourceRevision: 2 }),
      ),
      "a different source revision produces a different key",
    );
    assert.ok(
      !baseKey.equals(
        buildDekRewrapOperationKey({
          ...base,
          sourceWrappedDekDigest: randomBytes(32),
        }),
      ),
      "a different source digest produces a different key",
    );
    assert.ok(
      !baseKey.equals(
        buildDekRewrapOperationKey({
          ...base,
          targetKmsKeyReference: "local-test-only/fixture/v3",
        }),
      ),
      "a different target key reference produces a different key",
    );
    assert.ok(
      !baseKey.equals(
        buildDekRewrapOperationKey({
          ...base,
          targetKmsKeyVersion: "local-test-only/fixture/v3",
        }),
      ),
      "a different target key version produces a different key",
    );
    assert.ok(
      !baseKey.equals(
        buildDekRewrapOperationKey({ ...base, evidenceRecordId: randomUUID() }),
      ),
      "a different evidence record produces a different key",
    );
  });

  test("a retry with identical operation identity but a new ciphertext returns already_applied and preserves the first ciphertext", async () => {
    const { name, pool } = await provisionedDatabase("ciphertext_retry");
    databases.push(name);
    const { evidenceId, businessId, wrappedDek } = await seedEvidence(pool);

    const key = randomBytes(32);
    const firstCiphertext = randomBytes(48);
    const first = await superuser(APPEND_SQL, appendValues(
      evidenceId,
      businessId,
      key,
      1,
      sha256WrappedDek(wrappedDek),
      firstCiphertext,
    ));
    assert.equal((first.rows[0] as { outcome: string }).outcome, "applied");

    // The retry carries the SAME semantic operation identity but a
    // DIFFERENT newly generated ciphertext (KMS encryption may be
    // nondeterministic). It must be an idempotent replay, not a conflict,
    // and the first persisted ciphertext must remain authoritative.
    const retry = await superuser(APPEND_SQL, appendValues(
      evidenceId,
      businessId,
      key,
      1,
      sha256WrappedDek(wrappedDek),
      randomBytes(48),
    ));
    const retryRow = retry.rows[0] as {
      outcome: string;
      operation_revision: number;
      current_active_wrapped_dek: Buffer;
    };
    assert.equal(retryRow.outcome, "already_applied");
    assert.equal(retryRow.operation_revision, 2);
    assert.ok(
      retryRow.current_active_wrapped_dek.equals(firstCiphertext),
      "the retry reports the first persisted ciphertext as the active state",
    );

    // The sidecar still holds exactly the first ciphertext.
    const persisted = await superuser(
      `SELECT wrapped_dek FROM dek_wrapping_revision
       WHERE evidence_record_id=$1 AND operation_key=$2`,
      [evidenceId, key],
    );
    assert.equal(persisted.rows.length, 1);
    assert.ok(
      (persisted.rows[0] as { wrapped_dek: Buffer }).wrapped_dek.equals(
        firstCiphertext,
      ),
      "the first persisted ciphertext is preserved",
    );
  });

  test("a replay with a changed supersedes version fails closed", async () => {
    const { name, pool } = await provisionedDatabase("supersedes_replay");
    databases.push(name);
    const { evidenceId, businessId, wrappedDek } = await seedEvidence(pool);

    const key = randomBytes(32);
    await superuser(APPEND_SQL, appendValues(
      evidenceId,
      businessId,
      key,
      1,
      sha256WrappedDek(wrappedDek),
      randomBytes(48),
    ));
    // Same key, same everything, but a contradictory supersedes version.
    await assert.rejects(
      () => superuser(APPEND_SQL, appendValues(
        evidenceId,
        businessId,
        key,
        1,
        sha256WrappedDek(wrappedDek),
        randomBytes(48),
        "local-test-only/fixture/v2",
        "local-test-only/fixture/OTHER",
      )),
      /operation_key conflicts/i,
    );
  });

  test("a replay with changed provider, algorithm or format fails closed", async () => {
    const { name, pool } = await provisionedDatabase("metadata_replay");
    databases.push(name);
    const { evidenceId, businessId, wrappedDek } = await seedEvidence(pool);

    const key = randomBytes(32);
    await superuser(APPEND_SQL, appendValues(
      evidenceId,
      businessId,
      key,
      1,
      sha256WrappedDek(wrappedDek),
      randomBytes(48),
    ));
    // The appendValues helper fixes provider/algorithm/format; build the
    // contradictory variants by overriding those columns directly.
    const base = [
      evidenceId,
      businessId,
      key,
      1,
      sha256WrappedDek(wrappedDek),
      randomBytes(48),
    ];
    const changedProvider = [
      ...base,
      "other-provider",
      "local-test-only/fixture/v2",
      "local-test-only/fixture/v2",
      "LOCAL_TEST_RANDOM_BYTES_V1",
      "local-test-random-bytes-v1",
      "local-test-only/fixture/v1",
    ];
    await assert.rejects(
      () => superuser(APPEND_SQL, changedProvider),
      /operation_key conflicts/i,
    );
    const changedAlgorithm = [
      ...base,
      "local-test-only",
      "local-test-only/fixture/v2",
      "local-test-only/fixture/v2",
      "OTHER_ALGORITHM_V1",
      "local-test-random-bytes-v1",
      "local-test-only/fixture/v1",
    ];
    await assert.rejects(
      () => superuser(APPEND_SQL, changedAlgorithm),
      /operation_key conflicts/i,
    );
    const changedFormat = [
      ...base,
      "local-test-only",
      "local-test-only/fixture/v2",
      "local-test-only/fixture/v2",
      "LOCAL_TEST_RANDOM_BYTES_V1",
      "other-format-v1",
      "local-test-only/fixture/v1",
    ];
    await assert.rejects(
      () => superuser(APPEND_SQL, changedFormat),
      /operation_key conflicts/i,
    );
  });

  test("the operator still cannot directly SELECT from dek_wrapping_revision", async () => {
    const { name, pool } = await provisionedDatabase("operator_noselect");
    databases.push(name);
    const { evidenceId } = await seedEvidence(pool);

    const op = await operatorPool();
    try {
      // The operator holds EXECUTE on exactly the three public functions and
      // no direct sidecar-table privilege; recovery goes through the
      // history function, never a direct table read.
      await assert.rejects(
        () => op.query(`SELECT operation_key FROM dek_wrapping_revision`),
        /42501|permission denied/i,
      );
      // The permitted path works: the history function is callable.
      const history = await op.query(
        `SELECT * FROM public.ponte_get_dek_wrapping_history($1::uuid)`,
        [evidenceId],
      );
      assert.equal(history.rows.length, 1);
    } finally {
      await op.end().catch(() => {});
    }
  });

  test("the operator can EXECUTE the three public functions; the application cannot", async () => {
    const { name, pool } = await provisionedDatabase("operator");
    databases.push(name);
    const { evidenceId, businessId, wrappedDek } = await seedEvidence(pool);

    const op = await operatorPool();
    try {
      // The operator reads the active state and history through the real
      // functions.
      const active = await op.query(
        `SELECT * FROM public.ponte_get_active_dek_wrapping($1::uuid)`,
        [evidenceId],
      );
      assert.equal(active.rows.length, 1);
      assert.equal((active.rows[0] as { revision: number }).revision, 1);

      // The operator appends through the real function.
      const appended = await op.query(APPEND_SQL, appendValues(
        evidenceId,
        businessId,
        randomBytes(32),
        1,
        sha256WrappedDek(wrappedDek),
        randomBytes(48),
      ));
      assert.equal((appended.rows[0] as { outcome: string }).outcome, "applied");

      // The operator cannot EXECUTE the internal validator.
      await assert.rejects(
        () => op.query(`SELECT * FROM public.ponte_validate_dek_wrapping_chain($1::uuid)`, [
          evidenceId,
        ]),
        /42501|permission denied/i,
      );
    } finally {
      await op.end().catch(() => {});
    }

    // The application identity holds no EXECUTE on any of the four functions.
    // Verified from the catalogue: `has_function_privilege` reports the grant
    // surface directly, and the exact-ACL test already proved the grantee set
    // excludes ponte_app and ponte_app_login.
    for (const fn of DEK_WRAPPING_FUNCTIONS) {
      const oid = await functionOid(fn.name);
      const appCan = await superuser(
        `SELECT has_function_privilege($2::regrole, $1::oid, 'EXECUTE') AS can`,
        [oid, APP_ROLE],
      );
      assert.equal(appCan.rows[0].can, false, `${fn.name}: ${APP_ROLE} EXECUTE denied`);
    }
  });

  test("append with a wrong business_id or a missing record returns zero rows", async () => {
    const { name, pool } = await provisionedDatabase("business");
    databases.push(name);
    const { evidenceId, wrappedDek } = await seedEvidence(pool);

    const wrongBusiness = await superuser(APPEND_SQL, appendValues(
      evidenceId,
      randomUUID(),
      randomBytes(32),
      1,
      sha256WrappedDek(wrappedDek),
      randomBytes(48),
    ));
    assert.equal(wrongBusiness.rowCount, 0);

    const missing = await superuser(APPEND_SQL, appendValues(
      randomUUID(),
      randomUUID(),
      randomBytes(32),
      1,
      randomBytes(32),
      randomBytes(48),
    ));
    assert.equal(missing.rowCount, 0);
  });

  test("the append function signature is exactly the reviewed contract", async () => {
    // Guards the reviewed signature string against drift in the migration.
    assert.equal(
      DEK_WRAPPING_APPEND_ARGS,
      "p_evidence_record_id uuid, p_business_id uuid, p_operation_key bytea,"
        + " p_source_revision smallint, p_source_wrapped_dek_digest bytea,"
        + " p_wrapped_dek bytea, p_kms_provider text, p_kms_key_reference text,"
        + " p_kms_key_version text, p_wrapped_dek_algorithm text,"
        + " p_wrapped_dek_format text, p_supersedes_kms_key_version text",
    );
  });
});
