import { Pool, type PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { quote } from "../src/lib/quotes";
import {
  adminTransportFailureText,
  adminPoolOptions,
  resolveAdminTransport,
} from "./admin-transport";

const constraint = (error: unknown) =>
  (error as { code?: string }).code === "23514";
const foreignKey = (error: unknown) =>
  (error as { code?: string }).code === "23503";
const unique = (error: unknown) =>
  (error as { code?: string }).code === "23505";
const notNull = (error: unknown) =>
  (error as { code?: string }).code === "23502";

let marker = 1;
const syntheticBytes = (length: number) => Buffer.alloc(length, marker++);
const LOCAL_TEST_PROVENANCE = Object.freeze({
  provider: "local-test-only",
  algorithm: "LOCAL_TEST_RANDOM_BYTES_V1",
  format: "local-test-random-bytes-v1",
  keyReference: "local-test-only/migration/evidence",
  keyVersion: "local-test-only/migration/v1",
});
const GCP_PROVENANCE = Object.freeze({
  provider: "gcp-cloud-kms",
  algorithm: "GOOGLE_SYMMETRIC_ENCRYPTION",
  format: "gcp-kms-encrypt-ciphertext-v1",
  keyReference:
    "projects/example/locations/us-central1/keyRings/example/cryptoKeys/evidence",
  keyVersion:
    "projects/example/locations/us-central1/keyRings/example/cryptoKeys/evidence/cryptoKeyVersions/1",
});

type Context = {
  businessId: string;
  userId: string;
  invoiceId: string;
  quoteId: string;
};

type Evidence = {
  id: string;
  businessId: string;
  invoiceId: string;
  quoteId: string;
  createdByUserId: string;
  routingCorrelationId: string;
  publicEvidenceId: Buffer;
  evidenceSchemaVersion: number;
  quoteSchemaVersion: number;
  chainId: string;
  registryAddress: Buffer;
  sequence: string;
  evidenceKind: number;
  selectedRouteCode: number;
  quoteSnapshotHash: Buffer;
  previousPayloadHash: Buffer;
  payloadHash: Buffer;
  envelopeVersion: number;
  contentAlgorithm: string;
  ciphertext: Buffer;
  nonce: Buffer;
  authenticationTag: Buffer;
  wrappedDek: Buffer;
  kmsProvider: string;
  wrappedDekAlgorithm: string;
  wrappedDekFormat: string;
  kmsKeyReference: string;
  kmsKeyVersion: string;
  aadVersion: number;
};

const evidenceColumns = [
  "id",
  "business_id",
  "invoice_id",
  "quote_id",
  "created_by_user_id",
  "routing_correlation_id",
  "public_evidence_id",
  "evidence_schema_version",
  "quote_schema_version",
  "chain_id",
  "registry_address",
  "sequence",
  "evidence_kind",
  "selected_route_code",
  "quote_snapshot_hash",
  "previous_payload_hash",
  "payload_hash",
  "envelope_version",
  "content_algorithm",
  "ciphertext",
  "nonce",
  "authentication_tag",
  "wrapped_dek",
  "kms_provider",
  "wrapped_dek_algorithm",
  "wrapped_dek_format",
  "kms_key_reference",
  "kms_key_version",
  "aad_version",
] as const;

const evidenceSqlFor = (columns: readonly string[]) =>
  `INSERT INTO route_decision_evidence(${columns.join(",")}) VALUES(${columns
    .map((_, index) => `$${index + 1}`)
    .join(",")})`;
const evidenceSql = evidenceSqlFor(evidenceColumns);
const legacyEvidenceColumns = evidenceColumns.filter(
  (column) =>
    !["kms_provider", "wrapped_dek_algorithm", "wrapped_dek_format"].includes(
      column,
    ),
);

function invoiceData(id: string, reference: string) {
  return {
    id,
    reference,
    supplier: "Migration evidence supplier",
    wallet: `0x${"a".repeat(40)}`,
    amount: 25000.01,
    fundingMinor: "2500001",
    fundingCurrency: "BRL",
    settlementCurrency: "USDG",
    due: "2027-12-20",
    description: "Migration evidence fixture",
    status: "Draft",
    created: "2026-11-16",
    quote: quote({ fundingMinor: "2500001" }),
  };
}

async function createContext(
  db: PoolClient,
  label: string,
  expiresAt = "2027-12-20T00:00:00.123Z",
): Promise<Context> {
  const businessId = randomUUID();
  const userId = randomUUID();
  const invoiceId = randomUUID();
  const quoteId = randomUUID();
  const data = invoiceData(invoiceId, `EVIDENCE-${label}-${invoiceId}`);

  await db.query("INSERT INTO businesses(id,name) VALUES($1,$2)", [
    businessId,
    `Evidence business ${label}`,
  ]);
  await db.query("INSERT INTO users(id,email) VALUES($1,$2)", [
    userId,
    `${userId}@example.invalid`,
  ]);
  await db.query(
    "INSERT INTO memberships(business_id,user_id,role,status) VALUES($1,$2,'admin','active')",
    [businessId, userId],
  );
  await db.query(
    "INSERT INTO invoices(id,business_id,reference,funding_minor,status,data) VALUES($1,$2,$3,$4,$5,$6)",
    [
      invoiceId,
      businessId,
      data.reference,
      data.fundingMinor,
      data.status,
      JSON.stringify(data),
    ],
  );
  await db.query(
    "INSERT INTO quotes(id,business_id,invoice_id,source,simulated,data,expires_at) VALUES($1,$2,$3,'simulation-fixed-525',true,$4,$5)",
    [quoteId, businessId, invoiceId, JSON.stringify(data.quote), expiresAt],
  );
  return { businessId, userId, invoiceId, quoteId };
}

function evidenceFor(
  context: Context,
  overrides: Partial<Evidence> = {},
): Evidence {
  return {
    id: randomUUID(),
    businessId: context.businessId,
    invoiceId: context.invoiceId,
    quoteId: context.quoteId,
    createdByUserId: context.userId,
    routingCorrelationId: randomUUID(),
    publicEvidenceId: syntheticBytes(32),
    evidenceSchemaVersion: 1,
    quoteSchemaVersion: 1,
    chainId: "421614",
    registryAddress: syntheticBytes(20),
    sequence: "1",
    evidenceKind: 1,
    selectedRouteCode: 1,
    quoteSnapshotHash: syntheticBytes(32),
    previousPayloadHash: Buffer.alloc(32),
    payloadHash: syntheticBytes(32),
    envelopeVersion: 1,
    contentAlgorithm: "AES-256-GCM",
    ciphertext: syntheticBytes(24),
    nonce: syntheticBytes(12),
    authenticationTag: syntheticBytes(16),
    wrappedDek: syntheticBytes(48),
    kmsProvider: LOCAL_TEST_PROVENANCE.provider,
    wrappedDekAlgorithm: LOCAL_TEST_PROVENANCE.algorithm,
    wrappedDekFormat: LOCAL_TEST_PROVENANCE.format,
    kmsKeyReference: LOCAL_TEST_PROVENANCE.keyReference,
    kmsKeyVersion: LOCAL_TEST_PROVENANCE.keyVersion,
    aadVersion: 1,
    ...overrides,
  };
}

function evidenceValues(evidence: Evidence) {
  return [
    evidence.id,
    evidence.businessId,
    evidence.invoiceId,
    evidence.quoteId,
    evidence.createdByUserId,
    evidence.routingCorrelationId,
    evidence.publicEvidenceId,
    evidence.evidenceSchemaVersion,
    evidence.quoteSchemaVersion,
    evidence.chainId,
    evidence.registryAddress,
    evidence.sequence,
    evidence.evidenceKind,
    evidence.selectedRouteCode,
    evidence.quoteSnapshotHash,
    evidence.previousPayloadHash,
    evidence.payloadHash,
    evidence.envelopeVersion,
    evidence.contentAlgorithm,
    evidence.ciphertext,
    evidence.nonce,
    evidence.authenticationTag,
    evidence.wrappedDek,
    evidence.kmsProvider,
    evidence.wrappedDekAlgorithm,
    evidence.wrappedDekFormat,
    evidence.kmsKeyReference,
    evidence.kmsKeyVersion,
    evidence.aadVersion,
  ];
}

function valuesForColumns(evidence: Evidence, columns: readonly string[]) {
  const values = evidenceValues(evidence);
  return columns.map(
    (column) => values[(evidenceColumns as readonly string[]).indexOf(column)],
  );
}

async function insertEvidence(
  db: PoolClient,
  context: Context,
  overrides: Partial<Evidence> = {},
) {
  const evidence = evidenceFor(context, overrides);
  await db.query(evidenceSql, evidenceValues(evidence));
  return evidence;
}

async function insertLegacyEvidence(
  db: PoolClient,
  context: Context,
  overrides: Partial<Evidence> = {},
) {
  const evidence = evidenceFor(context, overrides);
  await db.query(
    evidenceSqlFor(legacyEvidenceColumns),
    valuesForColumns(evidence, legacyEvidenceColumns),
  );
  return evidence;
}

async function insertEvidenceWithoutColumn(
  db: PoolClient,
  context: Context,
  column: string,
) {
  const evidence = evidenceFor(context);
  const columns = evidenceColumns.filter((candidate) => candidate !== column);
  await db.query(evidenceSqlFor(columns), valuesForColumns(evidence, columns));
}

async function assertInvalidEvidence(
  db: PoolClient,
  label: string,
  overrides: Partial<Evidence>,
) {
  const context = await createContext(db, label);
  await assert.rejects(insertEvidence(db, context, overrides), constraint);
}

async function main() {
  const resolved = resolveAdminTransport(process.env);
  if (!resolved.ok) {
    console.error(
      `Migration test refused: ${adminTransportFailureText[resolved.failure]}`,
    );
    process.exitCode = 1;
    return;
  }
  const pool = new Pool(adminPoolOptions(resolved.transport));
  const db = await pool.connect();
  const schema = `migration_test_${randomUUID().replaceAll("-", "")}`;
  const precisionSchema = `${schema}_precision`;
  const migration = (name: string) =>
    readFile(`migrations/${name}.sql`, "utf8");
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET search_path TO ${schema}`);
    await db.query(await migration("001_foundation"));

    const legacy = await createContext(db, "legacy");
    const legacyQuote = quote({ fundingMinor: "2500001" });
    const paymentId = randomUUID();
    const settlementId = randomUUID();
    await db.query(
      "INSERT INTO payments(id,business_id,invoice_id,provider,provider_reference,funding_minor,received_at) VALUES($1,$2,$3,'simulation',$4,$5,now())",
      [
        paymentId,
        legacy.businessId,
        legacy.invoiceId,
        `SIM-${paymentId}`,
        "2500001",
      ],
    );
    await db.query(
      "INSERT INTO settlements(id,business_id,invoice_id,quote_id,route_id,expected_minor,minimum_minor,status) VALUES($1,$2,$3,$4,'direct',$5,$6,'Routing')",
      [
        settlementId,
        legacy.businessId,
        legacy.invoiceId,
        legacy.quoteId,
        legacyQuote.routes[0].outputMinor,
        legacyQuote.routes[0].minimumOutputMinor,
      ],
    );
    await db.query(
      "INSERT INTO payment_events(id,business_id,invoice_id,actor_id,correlation_id,kind,data) VALUES($1,$2,$3,$4,$5,'invoice.created',$6)",
      [
        randomUUID(),
        legacy.businessId,
        legacy.invoiceId,
        legacy.userId,
        randomUUID(),
        JSON.stringify({ status: "Draft", simulated: true }),
      ],
    );

    await db.query("BEGIN");
    await db.query(await migration("002_audit_metadata"));
    await db.query("COMMIT");
    await db.query("BEGIN");
    await db.query(await migration("003_route_decision_evidence"));
    await db.query("COMMIT");
    await db.query("BEGIN");
    await db.query(await migration("004_kms_envelope_metadata"));
    await db.query("COMMIT");

    // A row that predates migration 005 keeps its genuine-provider provenance
    // unchanged; the forward-only constraint extension must never relabel it.
    const historicalGcpContext = await createContext(db, "historical-gcp");
    const historicalGcpEvidence = await insertEvidence(
      db,
      historicalGcpContext,
      {
        kmsProvider: GCP_PROVENANCE.provider,
        wrappedDekAlgorithm: GCP_PROVENANCE.algorithm,
        wrappedDekFormat: GCP_PROVENANCE.format,
        kmsKeyReference: GCP_PROVENANCE.keyReference,
        kmsKeyVersion: GCP_PROVENANCE.keyVersion,
      },
    );
    await db.query("BEGIN");
    await db.query(await migration("005_local_test_provider_provenance"));
    await db.query("COMMIT");
    await db.query("BEGIN");
    await db.query(await migration("006_github_external_identities"));
    await db.query("COMMIT");
    await db.query("BEGIN");
    await db.query(await migration("007_evidence_outbox_pending_default"));
    await db.query("COMMIT");
    // Migrations 008/009 carry SET ROLE choreography that only the real
    // runner (SET LOCAL ROLE ponte_owner) performs — they are exercised by
    // their dedicated suites and by the fresh-schema child below. Migration
    // 010 is plain DDL and is applied raw here so its constraints can be
    // driven directly.
    await db.query("BEGIN");
    await db.query(await migration("010_payment_provider_sandbox"));
    await db.query("COMMIT");
    // 011 is plain DDL too (intent-first creation lifecycle): applied raw
    // here so its states, guards and unique keys can be driven directly.
    await db.query("BEGIN");
    await db.query(await migration("011_intent_creation_lifecycle"));
    await db.query("COMMIT");
    // 012 widens one CHECK (webhook outcome vocabulary): applied raw here so
    // the recoverable 'deferred' state can be driven directly.
    await db.query("BEGIN");
    await db.query(await migration("012_deferred_webhook_outcome"));
    await db.query("COMMIT");
    await db.query(
      "INSERT INTO provider_webhook_events(provider,event_id,event_type,payload,outcome) VALUES('fake',$1,'charge.paid','{}'::jsonb,'deferred')",
      [randomUUID()],
    );
    await assert.rejects(
      db.query(
        "INSERT INTO provider_webhook_events(provider,event_id,event_type,payload,outcome) VALUES('fake',$1,'charge.paid','{}'::jsonb,'bogus_outcome')",
        [randomUUID()],
      ),
      /provider_webhook_events_outcome_check/,
    );
    // 013/014 are plain DDL (dual adjustment observation identity +
    // planned expiry): applied raw here; their CHECK/unique/column
    // semantics are driven directly further below, once the payment
    // sandbox context exists.
    await db.query("BEGIN");
    await db.query(await migration("013_adjustment_observation_identity"));
    await db.query("COMMIT");
    await db.query("BEGIN");
    await db.query(await migration("014_planned_intent_expiry"));
    await db.query("COMMIT");
    // 015/016 are plain DDL too (normalized webhook provider payment id +
    // adjustment observation default): applied raw; their semantics are
    // asserted once the payment sandbox context exists below.
    await db.query("BEGIN");
    await db.query(await migration("015_webhook_provider_payment_id"));
    await db.query("COMMIT");
    await db.query("BEGIN");
    await db.query(await migration("016_adjustment_observation_ordering"));
    await db.query("COMMIT");
    // Migration 017 carries SET ROLE ownership-transfer choreography like
    // migrations 008/009 — exercised by the real runner (the fresh-schema
    // child below) and by the dedicated anchor-submission provisioning
    // suite, not raw here. Migration 019 (PR-E1 audit trail) likewise runs
    // only under the real runner: its table, trigger and in-migration
    // catalogue verification assert `ponte_owner` ownership, which a raw
    // superuser application here could not satisfy — the fresh-schema child
    // below applies it and the audit suites drive its semantics on the
    // provisioned public schema.

    // Phase 3A.1 (010) constraints. The connection is the elevated admin, so
    // these statements reach the constraints and triggers themselves rather
    // than stopping at a privilege check.
    const paymentContext = await createContext(db, "payment-sandbox");

    // Migration 015 semantics: the adapter-normalized provider payment id
    // is a first-class immutable inbox column written at INSERT.
    const webhookColumn015 = await db.query(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema='public' AND table_name='provider_webhook_events'
         AND column_name='provider_payment_id'`,
    );
    assert.ok(
      webhookColumn015.rowCount === 1,
      "provider_payment_id column missing on provider_webhook_events",
    );
    const insertWebhook015 = await db.query(
      `INSERT INTO provider_webhook_events(provider,event_id,event_type,payload,provider_payment_id)
       VALUES('fake','mig-015-1','charge.paid','{"eventId":"mig-015-1"}'::jsonb,'p15')
       RETURNING provider_payment_id`,
    );
    assert.equal(
      (insertWebhook015.rows[0] as { provider_payment_id: string })
        .provider_payment_id,
      "p15",
      "provider_payment_id must be persisted at INSERT",
    );
    await assert.rejects(
      db.query(
        `UPDATE provider_webhook_events SET provider_payment_id='tampered'
         WHERE provider='fake' AND event_id='mig-015-1'`,
      ),
      /Webhook events are append only/,
      "provider_payment_id must be immutable like the payload",
    );
    // (No cleanup: the immutability trigger blocks DELETE by design, and
    // each test:migrations run builds a fresh scratch database.)

    // Migration 016 semantics: payment_adjustments.created_at defaults to
    // clock_timestamp() — the ACTUAL insert instant — so a transaction
    // that started earlier but inserted later cannot be ordered before a
    // later inserter by findBlockingAdjustment (now() would freeze the
    // transaction-start time and invert processing vs guard order).
    const createdDefault016 = await db.query(
      `SELECT column_default FROM information_schema.columns
       WHERE table_schema='public' AND table_name='payment_adjustments'
         AND column_name='created_at'`,
    );
    assert.ok(
      String(
        (createdDefault016.rows[0] as { column_default: string })
          .column_default ?? "",
      ).includes("clock_timestamp"),
      `payment_adjustments.created_at default must be clock_timestamp; got: ${String(
        (createdDefault016.rows[0] as { column_default: string })
          .column_default,
      )}`,
    );

    // Migration 013/014 semantics: recovery-sourced adjustments carry an
    // explicit observation identity (never a fabricated event id), replay
    // of the same observation is rejected, exactly one identity must be
    // set, and every new intent persists planned_expires_at.
    {
      const obsInvoice = randomUUID();
      await db.query(
        "INSERT INTO invoices(id,business_id,reference,funding_minor,status,data) VALUES($1,$2,$3,'2500001','Draft',$4)",
        [
          obsInvoice,
          paymentContext.businessId,
          `OBS-${obsInvoice}`,
          JSON.stringify(invoiceData(obsInvoice, `OBS-${obsInvoice}`)),
        ],
      );
      const obsIntent = randomUUID();
      await db.query(
        "INSERT INTO payment_intents(id,business_id,invoice_id,provider,external_reference,amount_minor,status,planned_expires_at) VALUES($1,$2,$3,'fake',$4,100,'creating',clock_timestamp() + interval '30 minutes')",
        [obsIntent, paymentContext.businessId, obsInvoice, `${paymentContext.businessId}:${obsInvoice}`],
      );
      const obsRef = `obs_ref_${randomUUID()}`;
      const obsInsert = (eventId: unknown, observationId: unknown) =>
        db.query(
          "INSERT INTO payment_adjustments(id,business_id,invoice_id,intent_id,payment_id,provider,kind,status,amount_minor,provider_reference,provider_event_id,provider_observation_id) VALUES($1,$2,$3,$4,NULL,'fake','refund','completed','10',$5,$6,$7)",
          [randomUUID(), paymentContext.businessId, obsInvoice, obsIntent, obsRef, eventId, observationId],
        );
      // Recovery-sourced observation: no event id, explicit observation id.
      await obsInsert(null, `recovery:${obsIntent}:abc123`);
      // Same observation replayed → replay protection (NULLS NOT DISTINCT unique).
      await assert.rejects(
        obsInsert(null, `recovery:${obsIntent}:abc123`),
        (error: unknown) => (error as { code?: string }).code === "23505",
      );
      // Exactly one identity may be set — never both, never neither.
      await assert.rejects(
        obsInsert(randomUUID(), `recovery:${obsIntent}:other`),
        /payment_adjustments_observation_source_check/,
      );
      await assert.rejects(
        obsInsert(null, null),
        /payment_adjustments_observation_source_check/,
      );
      // 014: planned expiry is persisted at the actual insertion.
      const planned = await db.query(
        "SELECT planned_expires_at FROM payment_intents WHERE id=$1",
        [obsIntent],
      );
      assert.notEqual(planned.rows[0].planned_expires_at, null);
    }
    // D3 actor model: user rows carry actor_id with no ref; provider/system
    // actors are ref-only. Every other combination is rejected.
    await db.query(
      "INSERT INTO payment_events(id,business_id,invoice_id,actor_id,actor_kind,actor_ref,correlation_id,kind,data,previous_state,new_state) VALUES($1,$2,$3,$4,'user',NULL,$5,'invoice.created',$6,'Draft','Draft')",
      [
        randomUUID(),
        paymentContext.businessId,
        paymentContext.invoiceId,
        paymentContext.userId,
        randomUUID(),
        JSON.stringify({ status: "Draft" }),
      ],
    );
    await assert.rejects(
      db.query(
        "INSERT INTO payment_events(id,business_id,invoice_id,actor_id,actor_kind,actor_ref,correlation_id,kind,data,previous_state,new_state) VALUES($1,$2,$3,$4,'provider',NULL,$5,'invoice.created',$6,'Draft','Draft')",
        [
          randomUUID(),
          paymentContext.businessId,
          paymentContext.invoiceId,
          paymentContext.userId,
          randomUUID(),
          JSON.stringify({ status: "Draft" }),
        ],
      ),
      constraint,
    );
    await assert.rejects(
      db.query(
        "INSERT INTO payment_events(id,business_id,invoice_id,actor_id,actor_kind,actor_ref,correlation_id,kind,data,previous_state,new_state) VALUES($1,$2,$3,NULL,'user',NULL,$4,'invoice.created',$5,'Draft','Draft')",
        [
          randomUUID(),
          paymentContext.businessId,
          paymentContext.invoiceId,
          randomUUID(),
          JSON.stringify({ status: "Draft" }),
        ],
      ),
      constraint,
    );
    await assert.rejects(
      db.query(
        "INSERT INTO payment_events(id,business_id,invoice_id,actor_id,actor_kind,actor_ref,correlation_id,kind,data,previous_state,new_state) VALUES($1,$2,$3,NULL,'system','provider:nope',$4,'invoice.created',$5,'Draft','Draft')",
        [
          randomUUID(),
          paymentContext.businessId,
          paymentContext.invoiceId,
          randomUUID(),
          JSON.stringify({ status: "Draft" }),
        ],
      ),
      constraint,
    );
    // payments.provider whitelist: only simulation and the adapters that exist.
    await assert.rejects(
      db.query(
        "INSERT INTO payments(id,business_id,invoice_id,provider,provider_reference,funding_minor) VALUES($1,$2,$3,'evil',$4,'2500001')",
        [
          randomUUID(),
          paymentContext.businessId,
          paymentContext.invoiceId,
          `EVIL-${randomUUID()}`,
        ],
      ),
      constraint,
    );
    // One live intent per invoice; terminal intents drop out so a D4
    // replacement charge can be created.
    const liveIntent = randomUUID();
    await db.query(
      "INSERT INTO payment_intents(id,business_id,invoice_id,provider,provider_payment_id,external_reference,amount_minor,status,qr_payload) VALUES($1,$2,$3,'fake',$4,$5,'2500001','pending',$6)",
      [
        liveIntent,
        paymentContext.businessId,
        paymentContext.invoiceId,
        `fake_${liveIntent}`,
        `${paymentContext.businessId}:${paymentContext.invoiceId}`,
        `pix-fake://pay/fake_${liveIntent}`,
      ],
    );
    await assert.rejects(
      db.query(
        "INSERT INTO payment_intents(id,business_id,invoice_id,provider,provider_payment_id,external_reference,amount_minor,status,qr_payload) VALUES($1,$2,$3,'fake',$4,$5,'2500001','pending',$6)",
        [
          randomUUID(),
          paymentContext.businessId,
          paymentContext.invoiceId,
          `fake_${randomUUID()}`,
          `${paymentContext.businessId}:${paymentContext.invoiceId}`,
          "pix-fake://pay/replacement",
        ],
      ),
      unique,
    );
    const terminalIntent = randomUUID();
    await db.query(
      "INSERT INTO payment_intents(id,business_id,invoice_id,provider,provider_payment_id,external_reference,amount_minor,status,qr_payload) VALUES($1,$2,$3,'fake',$4,$5,'2500001','expired',$6)",
      [
        terminalIntent,
        paymentContext.businessId,
        paymentContext.invoiceId,
        `fake_${terminalIntent}`,
        `${paymentContext.businessId}:${paymentContext.invoiceId}`,
        "pix-fake://pay/terminal",
      ],
    );
    // Adjustment rows are append-only: re-observed state is a new row, never
    // an UPDATE. The replay identity is (provider, provider_reference, kind,
    // provider_event_id): one delivery records an adjustment once, while a
    // successive observation of the SAME adjustment from a different event
    // (a refund growing, a dispute reopened) appends instead of colliding.
    const adjustmentId = randomUUID();
    const adjustmentRef = `fake_refund_${liveIntent}`;
    const adjustmentEvent = `evt-${randomUUID()}`;
    // Adjustments cite a REAL inbox event of the same provider (composite
    // FK adjustment_webhook_event_fkey); the claim row precedes the row.
    await db.query(
      "INSERT INTO provider_webhook_events(provider,event_id,event_type,payload) VALUES('fake',$1,'charge.refunded',$2)",
      [adjustmentEvent, JSON.stringify({ eventId: adjustmentEvent })],
    );
    await db.query(
      "INSERT INTO payment_adjustments(id,business_id,invoice_id,intent_id,payment_id,provider,kind,status,amount_minor,provider_reference,provider_event_id) VALUES($1,$2,$3,$4,NULL,'fake','refund','completed','500',$5,$6)",
      [
        adjustmentId,
        paymentContext.businessId,
        paymentContext.invoiceId,
        liveIntent,
        adjustmentRef,
        adjustmentEvent,
      ],
    );
    // Valid lifecycle case: before funding there is no payment row yet, and
    // the adjustment binds its own intent, invoice, provider and event.
    const baseline = await db.query<{ payment_id: string | null }>(
      "SELECT payment_id FROM payment_adjustments WHERE id=$1",
      [adjustmentId],
    );
    assert.equal(baseline.rows[0].payment_id, null);
    // Same adjustment identity from the same delivery — replayed, refused.
    await assert.rejects(
      db.query(
        "INSERT INTO payment_adjustments(id,business_id,invoice_id,intent_id,payment_id,provider,kind,status,amount_minor,provider_reference,provider_event_id) VALUES($1,$2,$3,$4,NULL,'fake','refund','completed','500',$5,$6)",
        [
          randomUUID(),
          paymentContext.businessId,
          paymentContext.invoiceId,
          liveIntent,
          adjustmentRef,
          adjustmentEvent,
        ],
      ),
      unique,
    );
    // A different delivery observing the same adjustment appends a row.
    const secondObservationEvent = `evt-${randomUUID()}`;
    await db.query(
      "INSERT INTO provider_webhook_events(provider,event_id,event_type,payload) VALUES('fake',$1,'charge.refunded',$2)",
      [secondObservationEvent, JSON.stringify({ eventId: secondObservationEvent })],
    );
    await db.query(
      "INSERT INTO payment_adjustments(id,business_id,invoice_id,intent_id,payment_id,provider,kind,status,amount_minor,provider_reference,provider_event_id) VALUES($1,$2,$3,$4,NULL,'fake','refund','completed','750',$5,$6)",
      [
        randomUUID(),
        paymentContext.businessId,
        paymentContext.invoiceId,
        liveIntent,
        adjustmentRef,
        secondObservationEvent,
      ],
    );
    await assert.rejects(
      db.query("UPDATE payment_adjustments SET status='pending' WHERE id=$1", [
        adjustmentId,
      ]),
      /Events are append only/,
    );

    // ---- Tenant-integrity matrix: every invalid combination fails at the
    // ---- database layer (composite FKs added by 010).
    const insertAdjustment = (values: unknown[]) =>
      db.query(
        "INSERT INTO payment_adjustments(id,business_id,invoice_id,intent_id,payment_id,provider,kind,status,amount_minor,provider_reference,provider_event_id) VALUES($1,$2,$3,$4,$5,'fake','refund','completed',$6,$7,$8)",
        values,
      );
    const insertIntent = (values: unknown[], provider = "fake", status = "pending") =>
      db.query(
        "INSERT INTO payment_intents(id,business_id,invoice_id,provider,provider_payment_id,external_reference,amount_minor,status,qr_payload) VALUES($1,$2,$3,$4,$5,$6,'2500001',$7,$8)",
        [values[0], values[1], values[2], provider, values[3], values[4], status, values[5]],
      );
    const matrixEvent = `evt-${randomUUID()}`;
    await db.query(
      "INSERT INTO provider_webhook_events(provider,event_id,event_type,payload) VALUES('fake',$1,'charge.refunded',$2)",
      [matrixEvent, JSON.stringify({ eventId: matrixEvent })],
    );
    const matrixRef = (tag: string) => `fake_refund_${tag}_${randomUUID()}`;

    // (a) Tenant A adjustment referencing Tenant B's payment intent.
    const foreignContext = await createContext(db, "adjustment-foreign");
    const foreignIntent = randomUUID();
    await insertIntent([
      foreignIntent,
      foreignContext.businessId,
      foreignContext.invoiceId,
      `fake_${foreignIntent}`,
      `${foreignContext.businessId}:${foreignContext.invoiceId}`,
      "pix-fake://pay/foreign",
    ]);
    await assert.rejects(
      insertAdjustment([
        randomUUID(),
        paymentContext.businessId,
        paymentContext.invoiceId,
        foreignIntent,
        null,
        "100",
        matrixRef("tenant"),
        matrixEvent,
      ]),
      foreignKey,
    );

    // (b) Invoice A adjustment referencing an intent for invoice B within
    // the same tenant.
    const siblingInvoiceId = randomUUID();
    const siblingData = invoiceData(
      siblingInvoiceId,
      `EVIDENCE-adjustment-sibling-${siblingInvoiceId}`,
    );
    await db.query(
      "INSERT INTO invoices(id,business_id,reference,funding_minor,status,data) VALUES($1,$2,$3,$4,$5,$6)",
      [
        siblingInvoiceId,
        paymentContext.businessId,
        siblingData.reference,
        siblingData.fundingMinor,
        siblingData.status,
        JSON.stringify(siblingData),
      ],
    );
    const siblingIntent = randomUUID();
    await insertIntent([
      siblingIntent,
      paymentContext.businessId,
      siblingInvoiceId,
      `fake_${siblingIntent}`,
      `${paymentContext.businessId}:${siblingInvoiceId}`,
      "pix-fake://pay/sibling",
    ]);
    await assert.rejects(
      insertAdjustment([
        randomUUID(),
        paymentContext.businessId,
        paymentContext.invoiceId,
        siblingIntent,
        null,
        "100",
        matrixRef("invoice"),
        matrixEvent,
      ]),
      foreignKey,
    );

    // (c) Provider A adjustment referencing a Provider B intent. The
    // single-provider whitelist means a foreign intent provider only exists
    // while its CHECK is dropped inside this rolled-back transaction — the
    // composite FK still refuses the cross-provider binding.
    await db.query("BEGIN");
    await db.query(
      "ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_provider_check",
    );
    const otherProviderIntent = randomUUID();
    await insertIntent(
      [
        otherProviderIntent,
        paymentContext.businessId,
        paymentContext.invoiceId,
        `other_${otherProviderIntent}`,
        `${paymentContext.businessId}:${paymentContext.invoiceId}`,
        "pix-other://pay/x",
      ],
      "other",
      "expired",
    );
    await assert.rejects(
      insertAdjustment([
        randomUUID(),
        paymentContext.businessId,
        paymentContext.invoiceId,
        otherProviderIntent,
        null,
        "100",
        matrixRef("provider"),
        matrixEvent,
      ]),
      foreignKey,
    );
    await db.query("ROLLBACK");

    // (d) Adjustment referencing a payment that belongs to another invoice.
    const foreignPaymentId = randomUUID();
    await db.query(
      "INSERT INTO payments(id,business_id,invoice_id,provider,provider_reference,funding_minor) VALUES($1,$2,$3,'simulation',$4,'2500001')",
      [
        foreignPaymentId,
        paymentContext.businessId,
        siblingInvoiceId,
        `SIM-${randomUUID()}`,
      ],
    );
    await assert.rejects(
      insertAdjustment([
        randomUUID(),
        paymentContext.businessId,
        paymentContext.invoiceId,
        liveIntent,
        foreignPaymentId,
        "100",
        matrixRef("payment"),
        matrixEvent,
      ]),
      foreignKey,
    );

    // (e1) Adjustment citing an inbox event that does not exist for its
    // provider — refused by the (provider, provider_event_id) FK.
    await assert.rejects(
      insertAdjustment([
        randomUUID(),
        paymentContext.businessId,
        paymentContext.invoiceId,
        liveIntent,
        null,
        "100",
        matrixRef("missing-event"),
        `evt-${randomUUID()}`,
      ]),
      foreignKey,
    );
    // (e2) Adjustment citing an event that belongs to ANOTHER provider's
    // inbox: with the whitelist widened inside this rolled-back transaction
    // the event genuinely exists — under a different provider — and the
    // composite FK still refuses it.
    await db.query("BEGIN");
    await db.query(
      "ALTER TABLE provider_webhook_events DROP CONSTRAINT provider_webhook_events_provider_check",
    );
    const foreignProviderEvent = `evt-${randomUUID()}`;
    await db.query(
      "INSERT INTO provider_webhook_events(provider,event_id,event_type,payload) VALUES('other',$1,'charge.refunded',$2)",
      [foreignProviderEvent, JSON.stringify({ eventId: foreignProviderEvent })],
    );
    await assert.rejects(
      insertAdjustment([
        randomUUID(),
        paymentContext.businessId,
        paymentContext.invoiceId,
        liveIntent,
        null,
        "100",
        matrixRef("foreign-event"),
        foreignProviderEvent,
      ]),
      foreignKey,
    );
    await db.query("ROLLBACK");

    // ---- Migration 011: durable intent-first creation lifecycle ----
    // Phase A shape: the intent exists BEFORE any provider fact does. It
    // needs an invoice without a live intent yet (paymentContext.invoiceId
    // already carries `liveIntent` from the 010 block).
    const lifecycleInvoice = randomUUID();
    await db.query(
      "INSERT INTO invoices(id,business_id,reference,funding_minor,status,data) VALUES($1,$2,$3,'2500001','Draft',$4)",
      [
        lifecycleInvoice,
        paymentContext.businessId,
        `LIFE-${lifecycleInvoice}`,
        JSON.stringify(invoiceData(lifecycleInvoice, `LIFE-${lifecycleInvoice}`)),
      ],
    );
    const creatingIntent = randomUUID();
    const creatingKey = `key_${randomUUID()}`;
    await db.query(
      "INSERT INTO payment_intents(id,business_id,invoice_id,provider,external_reference,amount_minor,status,idempotency_key) VALUES($1,$2,$3,'fake',$4,'2500001','creating',$5)",
      [
        creatingIntent,
        paymentContext.businessId,
        lifecycleInvoice,
        `${paymentContext.businessId}:${lifecycleInvoice}`,
        creatingKey,
      ],
    );
    const creatingRow = (
      await db.query(
        "SELECT status,provider_payment_id,qr_payload,idempotency_key FROM payment_intents WHERE id=$1",
        [creatingIntent],
      )
    ).rows[0];
    assert.equal(creatingRow.status, "creating");
    assert.equal(creatingRow.provider_payment_id, null);
    assert.equal(creatingRow.qr_payload, null);
    assert.equal(creatingRow.idempotency_key, creatingKey);
    // The status CHECK admits both creation states and refuses anything else.
    await db.query(
      "UPDATE payment_intents SET status='creation_unknown' WHERE id=$1",
      [creatingIntent],
    );
    await assert.rejects(
      db.query(
        "UPDATE payment_intents SET status='bogus' WHERE id=$1",
        [creatingIntent],
      ),
      /payment_intents_status_check/,
    );
    // The live index now includes in-flight creation states: a second
    // (different-key) intent for the same invoice cannot open while one is
    // creating.
    await assert.rejects(
      db.query(
        "INSERT INTO payment_intents(id,business_id,invoice_id,provider,provider_payment_id,external_reference,amount_minor,status,qr_payload) VALUES($1,$2,$3,'fake',$4,$5,'2500001','pending','pix-fake://x')",
        [
          randomUUID(),
          paymentContext.businessId,
          lifecycleInvoice,
          `fake_${randomUUID()}`,
          `${paymentContext.businessId}:${lifecycleInvoice}`,
        ],
      ),
      unique,
    );
    // The API idempotency key is unique per business: the same key can
    // never back a second logical intent.
    const otherInvoice = randomUUID();
    await db.query(
      "INSERT INTO invoices(id,business_id,reference,funding_minor,status,data) VALUES($1,$2,$3,'2500001','Draft',$4)",
      [
        otherInvoice,
        paymentContext.businessId,
        `KEY-${otherInvoice}`,
        JSON.stringify(invoiceData(otherInvoice, `KEY-${otherInvoice}`)),
      ],
    );
    await assert.rejects(
      db.query(
        "INSERT INTO payment_intents(id,business_id,invoice_id,provider,external_reference,amount_minor,status,idempotency_key) VALUES($1,$2,$3,'fake',$4,'2500001','creating',$5)",
        [
          randomUUID(),
          paymentContext.businessId,
          otherInvoice,
          `${paymentContext.businessId}:${otherInvoice}`,
          creatingKey,
        ],
      ),
      unique,
    );
    // Phase C completion is atomic: exactly one writer moves
    // creating → pending with the provider facts; a second attempt is a
    // no-op (rowCount 0), never a double-write.
    const completed = await db.query(
      "UPDATE payment_intents SET status='pending',provider_status=$2,provider_payment_id=$3,qr_payload=$4,provider_expires_at=now() WHERE id=$1 AND status IN ('creating','creation_unknown') AND provider_payment_id IS NULL",
      [creatingIntent, "pending", `fake_${creatingIntent}`, "pix-fake://pay"],
    );
    assert.equal(completed.rowCount, 1);
    const recompleted = await db.query(
      "UPDATE payment_intents SET status='pending',provider_status='pending',provider_payment_id=$2,qr_payload='other',provider_expires_at=now() WHERE id=$1 AND status IN ('creating','creation_unknown') AND provider_payment_id IS NULL",
      [creatingIntent, "fake_other"],
    );
    assert.equal(recompleted.rowCount, 0);
    assert.equal(
      (
        await db.query(
          "SELECT provider_payment_id FROM payment_intents WHERE id=$1",
          [creatingIntent],
        )
      ).rows[0].provider_payment_id,
      `fake_${creatingIntent}`,
    );

    // Inbox: payload/event identity are immutable while the maintenance
    // columns (processed_at, outcome) stay updatable — step 8 of §5.3.
    const webhookEventId = `evt-${randomUUID()}`;
    await db.query(
      "INSERT INTO provider_webhook_events(provider,event_id,event_type,payload) VALUES('fake',$1,'charge.paid',$2)",
      [webhookEventId, JSON.stringify({ eventId: webhookEventId })],
    );
    await assert.rejects(
      db.query(
        "UPDATE provider_webhook_events SET payload='{}'::jsonb WHERE provider='fake' AND event_id=$1",
        [webhookEventId],
      ),
      /Webhook events are append only/,
    );
    await db.query(
      "UPDATE provider_webhook_events SET processed_at=now(),outcome='processed' WHERE provider='fake' AND event_id=$1",
      [webhookEventId],
    );

    const preservedGcpProvenance = await db.query(
      "SELECT kms_provider,wrapped_dek_algorithm,wrapped_dek_format,kms_key_reference,kms_key_version FROM route_decision_evidence WHERE id=$1",
      [historicalGcpEvidence.id],
    );
    assert.deepEqual(preservedGcpProvenance.rows[0], {
      kms_provider: GCP_PROVENANCE.provider,
      wrapped_dek_algorithm: GCP_PROVENANCE.algorithm,
      wrapped_dek_format: GCP_PROVENANCE.format,
      kms_key_reference: GCP_PROVENANCE.keyReference,
      kms_key_version: GCP_PROVENANCE.keyVersion,
    });

    const identityUser = randomUUID();
    const replacementUser = randomUUID();
    await db.query("INSERT INTO users(id,email) VALUES($1,$2),($3,$4)", [
      identityUser,
      `${identityUser}@example.invalid`,
      replacementUser,
      `${replacementUser}@example.invalid`,
    ]);
    await db.query(
      "INSERT INTO external_identities(provider,subject,user_id,display_name) VALUES('github','9000000001',$1,'migration-user')",
      [identityUser],
    );
    await assert.rejects(
      db.query(
        "INSERT INTO external_identities(provider,subject,user_id,display_name) VALUES('github','9000000001',$1,'other-user')",
        [replacementUser],
      ),
      unique,
    );
    await assert.rejects(
      db.query(
        "UPDATE external_identities SET user_id=$1 WHERE provider='github' AND subject='9000000001'",
        [replacementUser],
      ),
      /External identity mappings are immutable/,
    );

    const preservedInvoice = (
      await db.query(
        "SELECT data,supplier_name,funding_currency,created_at,updated_at FROM invoices WHERE id=$1",
        [legacy.invoiceId],
      )
    ).rows[0];
    assert.deepEqual(
      preservedInvoice.data,
      invoiceData(legacy.invoiceId, preservedInvoice.data.reference),
    );
    assert.equal(preservedInvoice.supplier_name, "Migration evidence supplier");
    assert.equal(preservedInvoice.funding_currency, "BRL");
    assert.ok(preservedInvoice.created_at);
    assert.ok(preservedInvoice.updated_at);
    assert.equal(
      (await db.query("SELECT id FROM payments WHERE id=$1", [paymentId]))
        .rowCount,
      1,
    );
    assert.equal(
      (await db.query("SELECT id FROM quotes WHERE id=$1", [legacy.quoteId]))
        .rowCount,
      1,
    );
    assert.equal(
      (await db.query("SELECT id FROM settlements WHERE id=$1", [settlementId]))
        .rowCount,
      1,
    );
    assert.equal(
      (
        await db.query("SELECT id FROM payment_events WHERE invoice_id=$1", [
          legacy.invoiceId,
        ])
      ).rowCount,
      1,
    );

    const validContext = await createContext(db, "valid-millisecond");
    const validEvidence = await insertEvidence(db, validContext);
    await db.query(
      "INSERT INTO evidence_outbox(id,evidence_record_id,submission_state) VALUES($1,$2,'pending')",
      [randomUUID(), validEvidence.id],
    );
    assert.equal(
      (
        await db.query(
          "SELECT submission_state,attempt_count FROM evidence_outbox WHERE evidence_record_id=$1",
          [validEvidence.id],
        )
      ).rows[0].submission_state,
      "pending",
    );
    assert.equal(
      (
        await db.query(
          "SELECT attempt_count FROM evidence_outbox WHERE evidence_record_id=$1",
          [validEvidence.id],
        )
      ).rows[0].attempt_count,
      0,
    );

    await assert.rejects(
      db.query(
        "INSERT INTO evidence_outbox(id,evidence_record_id,submission_state) VALUES($1,$2,'pending')",
        [randomUUID(), validEvidence.id],
      ),
      unique,
    );
    const invalidStateEvidence = await insertEvidence(
      db,
      await createContext(db, "invalid-outbox-state"),
    );
    await assert.rejects(
      db.query(
        "INSERT INTO evidence_outbox(id,evidence_record_id,submission_state) VALUES($1,$2,'invalid')",
        [randomUUID(), invalidStateEvidence.id],
      ),
      constraint,
    );
    const invalidAttemptEvidence = await insertEvidence(
      db,
      await createContext(db, "invalid-outbox-attempt"),
    );
    await assert.rejects(
      db.query(
        "INSERT INTO evidence_outbox(id,evidence_record_id,submission_state,attempt_count) VALUES($1,$2,'pending',-1)",
        [randomUUID(), invalidAttemptEvidence.id],
      ),
      constraint,
    );

    await assert.rejects(
      db.query("UPDATE route_decision_evidence SET chain_id=1 WHERE id=$1", [
        validEvidence.id,
      ]),
      /Route-decision evidence is immutable/,
    );
    await assert.rejects(
      db.query("DELETE FROM route_decision_evidence WHERE id=$1", [
        validEvidence.id,
      ]),
      /Route-decision evidence is immutable/,
    );
    await assert.rejects(insertEvidence(db, validContext), unique);

    const duplicateEvidenceIdContext = await createContext(
      db,
      "duplicate-evidence-id",
    );
    await assert.rejects(
      insertEvidence(db, duplicateEvidenceIdContext, {
        publicEvidenceId: validEvidence.publicEvidenceId,
      }),
      unique,
    );

    const otherBusiness = await createContext(db, "cross-business");
    const crossBusiness = await createContext(db, "cross-business-target");
    await assert.rejects(
      insertEvidence(db, otherBusiness, { quoteId: crossBusiness.quoteId }),
      foreignKey,
    );

    await assertInvalidEvidence(db, "short-evidence-id", {
      publicEvidenceId: syntheticBytes(31),
    });
    await assertInvalidEvidence(db, "zero-evidence-id", {
      publicEvidenceId: Buffer.alloc(32),
    });
    await assertInvalidEvidence(db, "short-registry", {
      registryAddress: syntheticBytes(19),
    });
    await assertInvalidEvidence(db, "zero-registry", {
      registryAddress: Buffer.alloc(20),
    });
    await assertInvalidEvidence(db, "short-quote-hash", {
      quoteSnapshotHash: syntheticBytes(31),
    });
    await assertInvalidEvidence(db, "short-nonce", {
      nonce: syntheticBytes(11),
    });
    await assertInvalidEvidence(db, "short-tag", {
      authenticationTag: syntheticBytes(15),
    });
    await assertInvalidEvidence(db, "invalid-evidence-version", {
      evidenceSchemaVersion: 2,
    });
    await assertInvalidEvidence(db, "invalid-quote-version", {
      quoteSchemaVersion: 2,
    });
    await assertInvalidEvidence(db, "invalid-envelope-version", {
      envelopeVersion: 2,
    });
    await assertInvalidEvidence(db, "invalid-aad-version", { aadVersion: 2 });
    await assertInvalidEvidence(db, "invalid-chain", { chainId: "1" });
    await assertInvalidEvidence(db, "invalid-sequence", { sequence: "2" });
    await assertInvalidEvidence(db, "invalid-kind", { evidenceKind: 2 });
    await assertInvalidEvidence(db, "invalid-route-code", {
      selectedRouteCode: 4,
    });
    await assertInvalidEvidence(db, "non-genesis-predecessor", {
      previousPayloadHash: syntheticBytes(32),
    });
    await assertInvalidEvidence(db, "zero-payload", {
      payloadHash: Buffer.alloc(32),
    });
    await assertInvalidEvidence(db, "unknown-kms-provider", {
      kmsProvider: "unknown-kms",
    });
    await assertInvalidEvidence(db, "invalid-provider-algorithm", {
      kmsProvider: "gcp-cloud-kms",
      wrappedDekAlgorithm: "AWS_KMS_GENERATE_DATA_KEY_AES_256",
      wrappedDekFormat: "aws-kms-generate-data-key-ciphertext-blob-v1",
    });
    await assertInvalidEvidence(db, "invalid-provider-format", {
      kmsProvider: "aws-kms",
      wrappedDekAlgorithm: "AWS_KMS_GENERATE_DATA_KEY_AES_256",
      wrappedDekFormat: "gcp-kms-encrypt-ciphertext-v1",
    });
    await assertInvalidEvidence(db, "local-test-with-nonlocal-key-reference", {
      kmsKeyReference: "projects/pretend/cryptoKeys/evidence",
    });
    await assertInvalidEvidence(db, "local-test-with-nonlocal-key-version", {
      kmsKeyVersion: "projects/pretend/cryptoKeyVersions/1",
    });
    await assertInvalidEvidence(db, "malformed-key-reference", {
      kmsKeyReference: "invalid key reference",
    });
    await assertInvalidEvidence(db, "malformed-key-version", {
      kmsKeyVersion: "invalid key version",
    });

    for (const requiredColumn of [
      "kms_provider",
      "wrapped_dek_algorithm",
      "wrapped_dek_format",
    ]) {
      await assert.rejects(
        insertEvidenceWithoutColumn(
          db,
          await createContext(db, `missing-${requiredColumn}`),
          requiredColumn,
        ),
        notNull,
      );
    }

    await assert.rejects(
      createContext(db, "sub-millisecond", "2027-12-20T00:00:00.123456Z"),
      constraint,
    );

    await db.query(`CREATE SCHEMA ${precisionSchema}`);
    try {
      await db.query(`SET search_path TO ${precisionSchema}`);
      await db.query(await migration("001_foundation"));
      await db.query(await migration("002_audit_metadata"));
      await createContext(
        db,
        "legacy-sub-millisecond",
        "2027-12-20T00:00:00.123456Z",
      );
      await assert.rejects(
        db.query(await migration("003_route_decision_evidence")),
        /sub-millisecond data/,
      );
    } finally {
      await db.query(`SET search_path TO ${schema}`);
      await db.query(`DROP SCHEMA ${precisionSchema} CASCADE`);
    }

    const metadataAbortSchema = `${schema}_metadata_abort`;
    await db.query(`CREATE SCHEMA ${metadataAbortSchema}`);
    try {
      await db.query(`SET search_path TO ${metadataAbortSchema}`);
      await db.query(await migration("001_foundation"));
      await db.query(await migration("002_audit_metadata"));
      await db.query(await migration("003_route_decision_evidence"));
      const existingEvidenceContext = await createContext(
        db,
        "metadata-abort-existing-evidence",
      );
      await insertLegacyEvidence(db, existingEvidenceContext);
      await assert.rejects(
        db.query(await migration("004_kms_envelope_metadata")),
        /cannot add required KMS envelope metadata while route_decision_evidence contains rows/,
      );
    } finally {
      await db.query(`SET search_path TO ${schema}`);
      await db.query(`DROP SCHEMA ${metadataAbortSchema} CASCADE`);
    }

    const fresh = `${schema}_fresh`;
    // PostgreSQL 18 changed unqualified CREATE resolution: the statement now
    // selects the first schema in `search_path` where the *current user* holds
    // CREATE. The child runs `SET LOCAL ROLE ponte_owner`, so the scratch
    // schema must be owned by (or grant CREATE to) `ponte_owner` — otherwise
    // `current_schema` is null and the migration runner's unqualified
    // `CREATE TABLE schema_migrations` fails with 3F000
    // ("no schema has been selected to create in"). Authorizing `ponte_owner`
    // here is the fix; the assertions below lock it in as a regression guard.
    await db.query(`CREATE SCHEMA ${fresh} AUTHORIZATION ponte_owner`);
    try {
      const env = { ...process.env, PGOPTIONS: `-c search_path=${fresh}` };

      // Regression guard: the spawned child must run as ponte_owner with the
      // scratch schema selected, so its unqualified DDL targets the intended
      // schema and creates objects owned by ponte_owner.
      const probeCode = [
        "(async () => {",
        "  const { Pool } = await import('pg');",
        "  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });",
        "  const c = await pool.connect();",
        "  await c.query('BEGIN');",
        "  await c.query('SET LOCAL ROLE ponte_owner');",
        "  const r = await c.query('SELECT current_user AS u, current_schema AS s');",
        "  console.log(JSON.stringify({ u: r.rows[0].u, s: r.rows[0].s }));",
        "  await c.query('COMMIT');",
        "  c.release();",
        "  await pool.end();",
        "})();",
      ].join("\n");
      const probeOut = execFileSync(
        process.execPath,
        ["--import", "tsx", "-e", probeCode],
        { env, encoding: "utf8" },
      ).trim();
      const probe = JSON.parse(probeOut);
      assert.equal(
        probe.u,
        "ponte_owner",
        "child migration process must run as ponte_owner",
      );
      assert.equal(
        probe.s,
        fresh,
        "child migration process must select the scratch schema as current_schema",
      );

      for (let run = 0; run < 2; run++)
        execFileSync(
          process.execPath,
          ["--import", "tsx", "scripts/database.ts", "--seed"],
          { env, stdio: "pipe" },
        );
      const applied = await db.query(
        `SELECT name FROM ${fresh}.schema_migrations ORDER BY name`,
      );
      assert.deepEqual(
        applied.rows.map((row) => row.name),
        [
          "001_foundation",
          "002_audit_metadata",
          "003_route_decision_evidence",
          "004_kms_envelope_metadata",
          "005_local_test_provider_provenance",
          "006_github_external_identities",
          "007_evidence_outbox_pending_default",
          "008_routing_lock_functions",
          "009_dek_wrapping_revisions",
          "010_payment_provider_sandbox",
          "011_intent_creation_lifecycle",
          "012_deferred_webhook_outcome",
          "013_adjustment_observation_identity",
          "014_planned_intent_expiry",
          "015_webhook_provider_payment_id",
          "016_adjustment_observation_ordering",
          "017_anchor_submission_recovery",
          "018_anchor_confirmation_boundary",
          "019_evidence_outbox_audit",
          "020_evidence_outbox_value_guards",
          "021_idempotency_actor_ownership",
        ],
      );

      // The migration objects in the scratch schema must be owned by
      // ponte_owner, proving the child elevated correctly (not the bootstrap
      // superuser).
      const owners = await db.query(
        `SELECT c.relname AS name, c.relowner::regrole::text AS owner
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1
            AND c.relkind = 'r'
            AND c.relname IN ('schema_migrations', 'businesses')
          ORDER BY c.relname`,
        [fresh],
      );
      for (const row of owners.rows) {
        assert.equal(
          row.owner,
          "ponte_owner",
          `migration object ${row.name} in scratch schema must be owned by ponte_owner`,
        );
      }
    } finally {
      await db.query(`DROP SCHEMA ${fresh} CASCADE`);
    }

    console.log(
      "Migration integration passed: legacy records preserved; evidence, outbox, and quote precision constraints verified.",
    );
  } finally {
    await db.query("ROLLBACK");
    await db.query("SET search_path TO public");
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    db.release();
    await pool.end();
  }
}
void main();
