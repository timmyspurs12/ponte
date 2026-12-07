/**
 * Shared fixtures and identity helpers for the PR-A anchor-submission suites
 * (migration 017: transition functions, clearance approvals, provisioning).
 *
 * - `seedAnchorRow` scaffolds the tenant/evidence/outbox row the lifecycle
 *   functions operate on, using the owner-elevated `fixtures` adapter (the
 *   application identity cannot create tenants or evidence rows).
 * - `withAnchorOperator` / `withAnchorOwner` / `withAnchorTransition` run a
 *   callback inside a single transaction elevated to the requested role
 *   (`ponte_migrator` → `ponte_owner` → target), so SECURITY DEFINER calls
 *   and privilege probes execute under the exact identity under test. The
 *   role switch is transaction-local (`SET LOCAL ROLE`) and never leaks to
 *   the pool.
 * - `sqlstate` captures the SQLSTATE of an expected failure without
 *   asserting on message text.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { adminPool } from "./database-identities";
import { fixtures } from "./fixtures";

export type AnchorRow = {
  businessId: string;
  invoiceId: string;
  quoteId: string;
  evidenceId: string;
  outboxId: string;
  publicEvidenceId: Buffer;
  registryAddress: Buffer;
};

/** The complete artifact set the lifecycle functions persist atomically. */
export const ANCHOR_ARTIFACTS = {
  transactionNonce: "7",
  calldataHash: Buffer.alloc(32, 0xc1),
  transactionHash: Buffer.alloc(32, 0x7a),
  signedTransaction: Buffer.from("deadbeefdeadbeefdeadbeef", "hex"),
} as const;

/** Minimal invoice `data` satisfying the generated-column derivation. */
function invoiceData(id: string, reference: string, status: string): string {
  return JSON.stringify({
    id,
    reference,
    status,
    supplier: "Anchor fixture supplier",
    wallet: `0x${"b".repeat(40)}`,
    fundingCurrency: "BRL",
    settlementCurrency: "USDG",
    fundingMinor: "1000",
    amount: 10,
    due: "2027-12-20",
    description: "anchor submission fixture",
  });
}

/**
 * Seeds one complete anchor lifecycle row: tenant, invoice, quote, evidence
 * and a `pending` outbox row. All ids are fresh per call.
 */
export async function seedAnchorRow(): Promise<AnchorRow> {
  const businessId = randomUUID();
  const invoiceId = randomUUID();
  const quoteId = randomUUID();
  const evidenceId = randomUUID();
  const outboxId = randomUUID();
  const publicEvidenceId = randomBytes(32);
  const registryAddress = Buffer.alloc(20, 2);

  const userId = randomUUID();
  await fixtures("INSERT INTO businesses(id,name) VALUES($1,$2)", [
    businessId,
    "Anchor submission fixture",
  ]);
  await fixtures("INSERT INTO users(id,email) VALUES($1,$2)", [
    userId,
    `anchor-${userId}@example.invalid`,
  ]);
  await fixtures(
    `INSERT INTO invoices(id,business_id,reference,funding_minor,status,data)
     VALUES($1,$2,$3,1000,'Funded',$4)`,
    [
      invoiceId,
      businessId,
      `ANC-${invoiceId}`,
      invoiceData(invoiceId, `ANC-${invoiceId}`, "Funded"),
    ],
  );
  await fixtures(
    `INSERT INTO quotes(id,business_id,invoice_id,source,simulated,data,expires_at)
     VALUES($1,$2,$3,'simulation-fixed-525',true,$4,date_trunc('milliseconds',now())+interval '1 hour')`,
    [quoteId, businessId, invoiceId, JSON.stringify({})],
  );
  await fixtures(
    `INSERT INTO route_decision_evidence(id,business_id,invoice_id,quote_id,created_by_user_id,routing_correlation_id,public_evidence_id,evidence_schema_version,quote_schema_version,chain_id,registry_address,sequence,evidence_kind,selected_route_code,quote_snapshot_hash,previous_payload_hash,payload_hash,envelope_version,content_algorithm,ciphertext,nonce,authentication_tag,wrapped_dek,kms_key_reference,kms_key_version,aad_version,kms_provider,wrapped_dek_algorithm,wrapped_dek_format)
     VALUES($1,$2,$3,$4,$5,$6,$7,1,1,421614,$8,1,1,1,$9,$10,$11,1,'AES-256-GCM',$12,$13,$14,$15,'local-test-only/ephemeral/evidence','local-test-only/ephemeral/v1',1,'local-test-only','LOCAL_TEST_RANDOM_BYTES_V1','local-test-random-bytes-v1')`,
    [
      evidenceId,
      businessId,
      invoiceId,
      quoteId,
      userId,
      randomUUID(),
      publicEvidenceId,
      registryAddress,
      Buffer.alloc(32, 3), // quote_snapshot_hash
      Buffer.alloc(32, 0), // previous_payload_hash: all zero
      Buffer.alloc(32, 4), // payload_hash: non-zero
      Buffer.alloc(32, 5), // ciphertext
      Buffer.alloc(12, 6), // nonce
      Buffer.alloc(16, 7), // authentication_tag
      Buffer.alloc(48, 8), // wrapped_dek
    ],
  );
  await fixtures(
    "INSERT INTO evidence_outbox(id,evidence_record_id) VALUES($1,$2)",
    [outboxId, evidenceId],
  );

  return {
    businessId,
    invoiceId,
    quoteId,
    evidenceId,
    outboxId,
    publicEvidenceId,
    registryAddress,
  };
}

type ElevatedRun<T> = (db: PoolClient) => Promise<T>;

async function withElevatedRole<T>(
  role: "ponte_owner" | "ponte_anchor_operator" | "ponte_anchor_transition",
  run: ElevatedRun<T>,
): Promise<T> {
  const pool = adminPool();
  if (!pool) {
    throw new Error(
      "anchor identity helper requires PONTE_TEST_ADMIN_DATABASE_URL (ponte_migrator)",
    );
  }
  const client = await pool.connect();
  let begun = false;
  try {
    await client.query("BEGIN");
    begun = true;
    await client.query("SET LOCAL ROLE ponte_owner");
    if (role !== "ponte_owner") {
      await client.query(`SET LOCAL ROLE ${role}`);
    }
    const result = await run(client);
    await client.query("COMMIT");
    begun = false;
    return result;
  } finally {
    if (begun) await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

/** Runs `run` as `ponte_owner` (the administrative owner identity). */
export function withAnchorOwner<T>(run: ElevatedRun<T>): Promise<T> {
  return withElevatedRole("ponte_owner", run);
}

/**
 * Runs `run` as `ponte_anchor_operator` via the owner's SET-enabled
 * membership (`ponte_migrator` → `ponte_owner` → operator).
 */
export function withAnchorOperator<T>(run: ElevatedRun<T>): Promise<T> {
  return withElevatedRole("ponte_anchor_operator", run);
}

/** Runs `run` as `ponte_anchor_transition` (the function-owner identity). */
export function withAnchorTransition<T>(run: ElevatedRun<T>): Promise<T> {
  return withElevatedRole("ponte_anchor_transition", run);
}

/** The SQLSTATE of a rejected statement, or `undefined` when it succeeded. */
export async function sqlstate(
  run: () => Promise<unknown>,
): Promise<string | undefined> {
  try {
    await run();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

/** Reads the current lifecycle row for an outbox id (owner-elevated read). */
export async function readOutboxRow(outboxId: string): Promise<{
  submission_state: string;
  attempt_count: number;
  next_attempt_at: Date | null;
  lease_token: string | null;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  transaction_nonce: string | null;
  calldata_hash: Buffer | null;
  transaction_hash: Buffer | null;
  signed_transaction: Buffer | null;
  submitted_at: Date | null;
  last_failure_class: string | null;
}> {
  const result = await fixtures(
    `SELECT submission_state, attempt_count, next_attempt_at, lease_token,
            lease_owner, lease_expires_at, transaction_nonce, calldata_hash,
            transaction_hash, signed_transaction, submitted_at,
            last_failure_class
       FROM evidence_outbox WHERE id = $1`,
    [outboxId],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`outbox row ${outboxId} not found`);
  return row as never;
}

/** True when the four artifact columns are all NULL. */
export function artifactsAreCleared(row: {
  transaction_nonce: string | null;
  calldata_hash: Buffer | null;
  transaction_hash: Buffer | null;
  signed_transaction: Buffer | null;
}): boolean {
  return (
    row.transaction_nonce === null &&
    row.calldata_hash === null &&
    row.transaction_hash === null &&
    row.signed_transaction === null
  );
}

/** True when none of the four artifact columns is NULL. */
export function artifactsAreComplete(row: {
  transaction_nonce: string | null;
  calldata_hash: Buffer | null;
  transaction_hash: Buffer | null;
  signed_transaction: Buffer | null;
}): boolean {
  return (
    row.transaction_nonce !== null &&
    row.calldata_hash !== null &&
    row.transaction_hash !== null &&
    row.signed_transaction !== null
  );
}

/** The canonical fingerprint bytes for a stored outbox row (TypeScript side). */
export function expectedFingerprint(input: {
  outboxId: string;
  publicEvidenceId: Buffer;
  chainId: string | number;
  registryAddress: Buffer;
  transactionNonce: string | null;
  calldataHash: Buffer | null;
  transactionHash: Buffer | null;
  signedTransaction: Buffer | null;
}): Buffer {
  // Mirrors migration 017's canonical encoding:
  // sha256(utf8(domain) || u32be(16)||uuid || u32be(32)||evidence ||
  //        u32be(L)||chain-text || u32be(20)||registry ||
  //        u32be(L)||nonce-text || u32be(L)||calldata ||
  //        u32be(L)||tx || u32be(L)||signed)   — NULL fields => u32be(0).
  const enc = (value: string) => Buffer.from(value, "utf8");
  const u32be = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n, 0);
    return b;
  };
  const piece = (data: Buffer | null): Buffer =>
    data === null ? u32be(0) : Buffer.concat([u32be(data.length), data]);
  const textPiece = (value: string | null): Buffer =>
    value === null ? u32be(0) : piece(enc(value));

  const uuidBytes = Buffer.from(
    input.outboxId.replace(/-/g, ""),
    "hex",
  );
  const chainId = String(input.chainId);

  const hash = createHash("sha256");
  hash.update(enc("PONTE_ANCHOR_ARTIFACT_CLEARANCE_V1"));
  hash.update(Buffer.concat([u32be(16), uuidBytes]));
  hash.update(Buffer.concat([u32be(32), input.publicEvidenceId]));
  hash.update(textPiece(chainId));
  hash.update(Buffer.concat([u32be(20), input.registryAddress]));
  hash.update(textPiece(input.transactionNonce));
  hash.update(piece(input.calldataHash));
  hash.update(piece(input.transactionHash));
  hash.update(piece(input.signedTransaction));
  return hash.digest();
}
