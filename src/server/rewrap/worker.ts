// Phase 2D.2.3: the separate DEK-rewrap worker boundary.
//
// This module is the runtime half of the persisted-rewrapping design. It runs
// as a dedicated process/service with its OWN database connection string
// (`PONTE_REWRAP_DATABASE_URL`). The web application process never reads or
// holds that credential, and the worker never falls back to the normal
// `DATABASE_URL`. The connected principal must be `ponte_rewrap_operator`;
// startup verifies the identity and fails closed on any mismatch.
//
// The worker holds NO direct table privileges. It reaches the persisted
// wrapping state only through the three public SECURITY DEFINER functions
// (`ponte_get_active_dek_wrapping`, `ponte_get_dek_wrapping_history`,
// `ponte_append_dek_wrapping_revision`), which the operator may EXECUTE.
//
// Business authorization boundary: the worker does NOT decide which evidence
// records are eligible for rewrapping. It receives an explicit list of
// evidence record IDs from its (out-of-band, separately authorized) input —
// a queue, an operator command, or an approved batch. The database's
// `business_id` binding is enforced separately by the append function, which
// rejects an append whose business_id does not match the evidence row read
// under the per-record advisory lock.
// The two boundaries are distinct and both are tested.
//
// Digest trust boundary: SQL cannot hash. The worker computes SHA-256 over
// each historical predecessor's wrapped DEK and checks the stored
// `source_wrapped_dek_digest`; the database anchors the digest through byte
// equality on the immutable source row and the append-time comparison. The
// worker is the verifying party; the database is the anchoring party.
//
// Phase 2D.2.5A: the worker's database connection enforces a fail-closed TLS
// policy (`resolveRewrapWorkerConnectionConfig`). The connection string must
// use sslmode=verify-full (certificate chain + hostname verification),
// rejectUnauthorized is always true, and the TLS config is passed as an
// explicit Pool parameter — never via connectionString — so URL query
// parameters cannot silently override the approved SSL configuration.

import "server-only";

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool, type PoolClient } from "pg";
import { parse as parseConnectionString } from "pg-connection-string";
import type { ConnectionOptions } from "node:tls";
import {
  buildCanonicalPrivateEvidenceAad,
  buildKmsWrappingContext,
} from "../evidence/aad";
import {
  assertDekWrappingMetadata,
  type DekRewrapper,
  type DekUnwrappingInput,
  type RewrappedDek,
} from "../evidence/kms";
import {
  resolveApprovedKmsKeyVersions,
  type ApprovedKmsKeyVersions,
} from "../evidence/approved-kms-key-versions";
import {
  createGoogleCloudKmsClient,
  GcpKmsDekProvider,
} from "../evidence/gcp-kms-provider";

/** The exact principal the worker connection must present. */
export const REWRAP_WORKER_PRINCIPAL = "ponte_rewrap_operator";

/** The environment variable holding the worker's dedicated connection. */
export const REWRAP_WORKER_DATABASE_URL_VARIABLE = "PONTE_REWRAP_DATABASE_URL";

export type RewrapWorkerErrorCode =
  | "WORKER_URL_MISSING"
  | "IDENTITY_MISMATCH"
  | "CONFIG_MISSING"
  | "TLS_REQUIRED"
  | "TLS_CONFIG_INVALID"
  | "HISTORY_READ_FAILED"
  | "HISTORY_INVALID"
  | "DIGEST_MISMATCH"
  | "AAD_INVALID"
  | "KMS_FAILURE"
  | "APPEND_FAILED"
  | "COMMIT_OUTCOME_UNKNOWN";

const REWRAP_WORKER_ERROR_MESSAGES: Readonly<
  Record<RewrapWorkerErrorCode, string>
> = Object.freeze({
  WORKER_URL_MISSING:
    "the rewrap worker requires its dedicated PONTE_REWRAP_DATABASE_URL; the web DATABASE_URL is never used",
  IDENTITY_MISMATCH:
    "the rewrap worker connection must present the ponte_rewrap_operator principal",
  CONFIG_MISSING: "approved KMS configuration is absent; the worker stays dormant",
  TLS_REQUIRED:
    "the rewrap worker database connection must use TLS with certificate and hostname verification (sslmode=verify-full)",
  TLS_CONFIG_INVALID:
    "the rewrap worker database connection SSL configuration is invalid or conflicting",
  HISTORY_READ_FAILED: "the persisted DEK wrapping history could not be read",
  HISTORY_INVALID: "the persisted DEK wrapping history is not a valid chain",
  DIGEST_MISMATCH:
    "a persisted source wrapped DEK digest does not match the recomputed SHA-256",
  AAD_INVALID: "the canonical AAD could not be reconstructed from persisted fields",
  KMS_FAILURE: "the DEK rewrap provider operation failed",
  APPEND_FAILED: "the DEK wrapping revision append failed",
  COMMIT_OUTCOME_UNKNOWN:
    "the append commit outcome is unknown and could not be recovered",
});

export class RewrapWorkerError extends Error {
  readonly code: RewrapWorkerErrorCode;

  constructor(code: RewrapWorkerErrorCode) {
    super(REWRAP_WORKER_ERROR_MESSAGES[code]);
    this.name = "RewrapWorkerError";
    this.code = code;
  }
}

/** One row of `ponte_get_dek_wrapping_history`, as node-pg returns it. */
export type WrappingHistoryRow = {
  revision: number;
  operation_key: Buffer | null;
  source_revision: number | null;
  source_wrapped_dek_digest: Buffer | null;
  wrapped_dek: Buffer;
  kms_provider: string;
  kms_key_reference: string;
  kms_key_version: string;
  wrapped_dek_algorithm: string;
  wrapped_dek_format: string;
  supersedes_kms_key_version: string | null;
  previous_revision_id: string | null;
  business_id: string;
  invoice_id: string;
  quote_id: string;
  public_evidence_id: Buffer;
  evidence_schema_version: number;
  chain_id: string;
  registry_address: Buffer;
};

/** The outcome of one rewrap operation, mirroring the append result contract. */
export type RewrapOutcome = {
  outcome: "applied" | "already_applied";
  operationRevision: number;
  operationKey: Buffer;
  sourceRevision: number;
  targetKmsKeyReference: string;
  targetKmsKeyVersion: string;
};

type Queryable = {
  query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
};

/**
 * Resolves the worker's dedicated connection string.
 *
 * The web `DATABASE_URL` is deliberately NOT consulted: the worker must run
 * against its own connection whose principal is `ponte_rewrap_operator`. A
 * missing worker URL fails closed rather than silently degrading to the web
 * identity (which holds no rewrap privileges).
 */
export function resolveRewrapWorkerDatabaseUrl(): string {
  const url = process.env[REWRAP_WORKER_DATABASE_URL_VARIABLE];
  if (!url) throw new RewrapWorkerError("WORKER_URL_MISSING");
  return url;
}

/** The SSL modes that permit plaintext or do not verify the server hostname. */
const TLS_FORBIDDEN_SSLMODES = new Set([
  "disable",
  "allow",
  "prefer",
  "require",
  "verify-ca",
  "no-verify",
]);

/** The only SSL mode that enforces both certificate-chain and hostname verification. */
const TLS_REQUIRED_SSLMODE = "verify-full";

/**
 * The complete, validated Pool configuration for the rewrap worker.
 *
 * The `ssl` field is an explicit, non-overridable TLS configuration. The
 * individual connection parameters are returned separately from the connection
 * string so the Pool is never constructed with `connectionString` — `pg`'s
 * `ConnectionParameters` does `Object.assign({}, config, parse(config.connectionString))`,
 * which would let URL query-string SSL parameters silently override the
 * approved SSL configuration. Returning individual parameters instead ensures
 * the TLS policy cannot be bypassed by connection-string query parameters.
 */
export type RewrapWorkerConnectionConfig = {
  host: string;
  port: number;
  user: string;
  password?: string;
  database: string;
  ssl: ConnectionOptions;
};

/**
 * Fail-closed TLS policy for the rewrap worker database connection.
 *
 * Parses the connection string with the exact installed `pg-connection-string`
 * dependency (no substring matching) and enforces:
 *
 * - `sslmode` must be `verify-full`: the only mode that verifies both the
 *   certificate chain AND the server hostname. `require` does not verify the
 *   hostname; `verify-ca` does not verify the hostname; `disable`/`prefer`/
 *   `allow`/`no-verify` permit plaintext or disable validation.
 * - Conflicting raw parameters (`ssl=0`, `ssl=false`) are rejected, because
 *   they would disable TLS even when `sslmode=verify-full` is present.
 * - `rejectUnauthorized` is always `true`. `rejectUnauthorized: false` is
 *   never produced.
 * - An explicitly configured trusted CA (`sslrootcert`) is loaded from disk
 *   and passed as `ssl.ca` when the database provider requires one.
 *
 * Returns individual Pool parameters plus the explicit `ssl` config. The
 * returned object is suitable for `new Pool(config)` — it never carries a
 * `connectionString` key, so no URL query parameter can override the SSL
 * configuration at the `pg` layer.
 */
export function resolveRewrapWorkerConnectionConfig(
  connectionString: string,
): RewrapWorkerConnectionConfig {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseConnectionString(connectionString) as Record<string, unknown>;
  } catch {
    throw new RewrapWorkerError("TLS_CONFIG_INVALID");
  }

  const sslmode = parsed.sslmode;
  if (typeof sslmode !== "string" || sslmode.length === 0) {
    throw new RewrapWorkerError("TLS_REQUIRED");
  }
  if (TLS_FORBIDDEN_SSLMODES.has(sslmode)) {
    throw new RewrapWorkerError("TLS_REQUIRED");
  }
  if (sslmode !== TLS_REQUIRED_SSLMODE) {
    throw new RewrapWorkerError("TLS_REQUIRED");
  }

  // Reject conflicting raw parameters that would disable TLS despite
  // sslmode=verify-full. pg-connection-string processes ssl before sslmode,
  // so ssl=0 would be overwritten by sslmode=verify-full in its output — but
  // the raw intent is contradictory and must fail closed.
  const rawLower = connectionString.toLowerCase();
  if (
    /[?&]ssl=0\b/.test(rawLower) ||
    /[?&]ssl=false\b/.test(rawLower)
  ) {
    throw new RewrapWorkerError("TLS_CONFIG_INVALID");
  }

  const ssl: ConnectionOptions = {
    rejectUnauthorized: true,
  };

  const sslrootcert = parsed.sslrootcert;
  if (typeof sslrootcert === "string" && sslrootcert.length > 0) {
    try {
      ssl.ca = readFileSync(sslrootcert);
    } catch {
      throw new RewrapWorkerError("TLS_CONFIG_INVALID");
    }
  }

  const host = typeof parsed.host === "string" ? parsed.host : "localhost";
  const port =
    typeof parsed.port === "string" || typeof parsed.port === "number"
      ? Number(parsed.port)
      : 5432;
  const user = typeof parsed.user === "string" ? parsed.user : "";
  const database =
    typeof parsed.database === "string" ? parsed.database : user;
  const password =
    typeof parsed.password === "string" ? parsed.password : undefined;

  return { host, port, user, password, database, ssl };
}

/**
 * Verifies the connected principal. Startup calls this before any work: a
 * connection presenting any other principal fails closed, because the
 * operator credential is the entire privilege boundary of the worker.
 */
export async function assertRewrapWorkerIdentity(
  client: Queryable,
): Promise<void> {
  const result = (await client.query(
    "SELECT current_user AS principal",
  )) as { rows: { principal: string }[] };
  if (result.rows[0]?.principal !== REWRAP_WORKER_PRINCIPAL)
    throw new RewrapWorkerError("IDENTITY_MISMATCH");
}

/**
 * True when the approved KMS configuration resolves. The worker stays dormant
 * (and every operation fails closed with `CONFIG_MISSING`) until a genuinely
 * reviewed configuration exists.
 */
export function isRewrapWorkerEnabled(): boolean {
  return resolveApprovedKmsKeyVersions().ok;
}

/**
 * Production factory for the worker's `DekRewrapper`. Resolution is fully
 * validated before any client is constructed: a missing configuration fails
 * closed with `CONFIG_MISSING` and no provider is ever created.
 */
export function createRewrapWorkerDekRewrapper(): DekRewrapper {
  const resolved = resolveApprovedKmsKeyVersions();
  if (!resolved.ok) throw new RewrapWorkerError("CONFIG_MISSING");
  const approvedVersions: ApprovedKmsKeyVersions = resolved.config;
  return new GcpKmsDekProvider({
    approvedVersions,
    client: createGoogleCloudKmsClient(),
  });
}

/**
 * Reads the complete persisted wrapping history for one evidence record
 * through the SECURITY DEFINER history function. The function validates the
 * chain and fails closed on an invalid history; a missing evidence record
 * yields zero rows, which the caller treats as a read failure.
 */
export async function loadWrappingHistory(
  client: Queryable,
  evidenceRecordId: string,
): Promise<WrappingHistoryRow[]> {
  try {
    const result = (await client.query(
      `SELECT * FROM public.ponte_get_dek_wrapping_history($1::uuid)`,
      [evidenceRecordId],
    )) as { rows: WrappingHistoryRow[] };
    if (result.rows.length === 0)
      throw new RewrapWorkerError("HISTORY_READ_FAILED");
    return result.rows;
  } catch (error) {
    if (error instanceof RewrapWorkerError) throw error;
    throw new RewrapWorkerError("HISTORY_READ_FAILED");
  }
}

/** SHA-256 over a wrapped DEK, as a 32-byte Buffer. */
export function sha256WrappedDek(wrappedDek: Buffer): Buffer {
  return createHash("sha256").update(wrappedDek).digest();
}

/** The domain separator fixed for every Phase 2D.2.3 rewrap operation key. */
export const DEK_REWRAP_OPERATION_DOMAIN = "PONTE_DEK_REWRAP_OPERATION_V1";

/**
 * The semantic identity of one rewrap operation. The operation key is a pure
 * function of these inputs, so the same semantic operation always produces
 * the same key across process restarts and retries. The newly generated
 * wrapped ciphertext is deliberately NOT an input: KMS encryption may be
 * nondeterministic, and the operation identity must not depend on it.
 */
export type DekRewrapOperationIdentity = {
  /** The evidence record the operation applies to (canonical UUID). */
  evidenceRecordId: string;
  /** The revision this operation supersedes. */
  sourceRevision: number;
  /** SHA-256 over the exact source wrapped-DEK bytes. */
  sourceWrappedDekDigest: Buffer;
  /** The target KMS key reference. */
  targetKmsKeyReference: string;
  /** The target current-write KMS key version. */
  targetKmsKeyVersion: string;
};

/**
 * Parses a canonical UUID string into its 16 raw bytes. Throws on any
 * non-canonical input so a malformed identifier can never silently fold into
 * a different operation key.
 */
function uuidToBytes(uuid: string): Buffer {
  const hex = uuid.replace(/-/g, "");
  if (hex.length !== 32 || !/^[0-9a-fA-F]{32}$/.test(hex))
    throw new RewrapWorkerError("AAD_INVALID");
  return Buffer.from(hex, "hex");
}

/**
 * Builds the deterministic 32-byte operation key for one rewrap operation:
 * SHA-256 over a canonical, unambiguous byte encoding of
 *
 *   1. the domain separator `PONTE_DEK_REWRAP_OPERATION_V1`,
 *   2. the evidence record UUID bytes (16 bytes),
 *   3. the source revision (big-endian int32),
 *   4. the SHA-256 digest of the exact source wrapped-DEK bytes (32 bytes),
 *   5. the target KMS key reference (UTF-8),
 *   6. the target current-write KMS key version (UTF-8).
 *
 * Encoding: every field is length-prefixed with a big-endian uint32 length
 * followed by its raw bytes. Length prefixing makes the field boundaries
 * unambiguous, so no field value can be misparsed as part of another field
 * and no delimiter-collision ambiguity exists. The domain separator is
 * length-prefixed like every other field. The key never includes the newly
 * generated wrapped ciphertext.
 */
export function buildDekRewrapOperationKey(
  identity: DekRewrapOperationIdentity,
): Buffer {
  const parts: Buffer[] = [];
  const pushField = (payload: Buffer): void => {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(payload.length, 0);
    parts.push(header, payload);
  };
  pushField(Buffer.from(DEK_REWRAP_OPERATION_DOMAIN, "utf8"));
  pushField(uuidToBytes(identity.evidenceRecordId));
  const revisionBytes = Buffer.alloc(4);
  revisionBytes.writeInt32BE(identity.sourceRevision, 0);
  pushField(revisionBytes);
  pushField(identity.sourceWrappedDekDigest);
  pushField(Buffer.from(identity.targetKmsKeyReference, "utf8"));
  pushField(Buffer.from(identity.targetKmsKeyVersion, "utf8"));
  return createHash("sha256").update(Buffer.concat(parts)).digest();
}

/**
 * Verifies every persisted historical digest. For each revision r >= 2 the
 * stored `source_wrapped_dek_digest` must equal SHA-256 over the wrapped DEK
 * of its immediate predecessor (revision r-1; for revision 2 that is the
 * implicit revision 1 carried by the evidence row). Also re-checks that the
 * revision sequence is exactly 1..N with no gaps or duplicates.
 */
export function verifyHistoryDigests(
  history: readonly WrappingHistoryRow[],
): void {
  for (let index = 0; index < history.length; index += 1) {
    const row = history[index];
    if (row.revision !== index + 1)
      throw new RewrapWorkerError("HISTORY_INVALID");
    if (row.operation_key !== null && row.operation_key.length !== 32)
      throw new RewrapWorkerError("HISTORY_INVALID");
    if (row.revision >= 2) {
      const predecessor = history[index - 1];
      const expected = sha256WrappedDek(predecessor.wrapped_dek);
      const stored = row.source_wrapped_dek_digest;
      if (
        stored === null ||
        stored.length !== 32 ||
        !stored.equals(expected)
      )
        throw new RewrapWorkerError("DIGEST_MISMATCH");
    }
  }
}

/** Renders a bytea column as the canonical lowercase `0x` hex form. */
function byteaToHex(value: Buffer, field: string): string {
  if (!Buffer.isBuffer(value))
    throw new RewrapWorkerError("AAD_INVALID");
  return `0x${value.toString("hex")}`;
}

/**
 * Reconstructs the canonical AAD v1 from the persisted identity fields plus
 * the evidence record id. The AAD binds the exact evidence record, so the
 * record id is a required input and is validated as a canonical UUID by the
 * builder.
 */
export function reconstructCanonicalAadForRecord(
  history: readonly WrappingHistoryRow[],
  evidenceRecordId: string,
): Buffer {
  const active = history[history.length - 1];
  try {
    return buildCanonicalPrivateEvidenceAad({
      aadVersion: 1,
      evidenceRecordId,
      businessId: active.business_id,
      invoiceId: active.invoice_id,
      quoteId: active.quote_id,
      publicEvidenceId: byteaToHex(active.public_evidence_id, "publicEvidenceId"),
      evidenceSchemaVersion: active.evidence_schema_version,
      chainId: BigInt(active.chain_id),
      registryAddress: byteaToHex(active.registry_address, "registryAddress"),
    });
  } catch {
    throw new RewrapWorkerError("AAD_INVALID");
  }
}

/**
 * Rewraps the active DEK through the provider, OUTSIDE any database
 * transaction. The unwrap/rewrap pair recovers the exact same 32-byte DEK and
 * rewraps it under the provider's current write version with the original
 * canonical wrapping context. No plaintext is returned to the caller.
 */
export async function rewrapActiveDek(
  rewrapper: DekRewrapper,
  history: readonly WrappingHistoryRow[],
  evidenceRecordId: string,
): Promise<RewrappedDek> {
  const active = history[history.length - 1];
  const canonicalAad = reconstructCanonicalAadForRecord(
    history,
    evidenceRecordId,
  );
  const canonicalContext = buildKmsWrappingContext(canonicalAad);
  const input: DekUnwrappingInput = {
    wrappedDek: active.wrapped_dek,
    canonicalContext,
    kmsProvider: active.kms_provider as DekUnwrappingInput["kmsProvider"],
    kmsKeyReference: active.kms_key_reference,
    kmsKeyVersion: active.kms_key_version,
    wrappedDekAlgorithm: active.wrapped_dek_algorithm as DekUnwrappingInput["wrappedDekAlgorithm"],
    wrappedDekFormat: active.wrapped_dek_format as DekUnwrappingInput["wrappedDekFormat"],
  };
  assertDekWrappingMetadata(input);
  try {
    return await rewrapper.rewrapDek(input);
  } catch {
    throw new RewrapWorkerError("KMS_FAILURE");
  }
}

/**
 * PostgreSQL SQLSTATE classes that cannot establish whether COMMIT won.
 * Mirrors the repository's commit-outcome classification.
 */
const POSTGRESQL_SQLSTATE =
  /^(?:00|01|02|03|08|09|0A|0B|0F|0L|0P|0Z|20|21|22|23|24|25|26|27|28|2B|2D|2F|34|38|39|3B|3D|3F|40|42|44|53|54|55|57|58|72|F0|HV|P0|XX)[0-9A-Z]{3}$/;

function commitOutcomeIsUnknown(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  if (typeof code !== "string" || !POSTGRESQL_SQLSTATE.test(code)) return true;
  return code.startsWith("08") || code.startsWith("57P0") || code === "40003";
}

/** The append call's parameters, in the function's exact order. */
export type AppendRevisionInput = {
  evidenceRecordId: string;
  businessId: string;
  operationKey: Buffer;
  sourceRevision: number;
  sourceWrappedDekDigest: Buffer;
  wrappedDek: Buffer;
  kmsProvider: string;
  kmsKeyReference: string;
  kmsKeyVersion: string;
  wrappedDekAlgorithm: string;
  wrappedDekFormat: string;
  supersedesKmsKeyVersion: string;
};

type AppendResultRow = {
  outcome: "applied" | "already_applied";
  operation_revision: number;
  operation_key: Buffer;
  source_revision: number;
  target_kms_key_reference: string;
  target_kms_key_version: string;
};

/**
 * Runs the final append inside ONE transaction. The SECURITY DEFINER append
 * function serialises the append on a transaction-scoped advisory lock in
 * the dedicated namespace 5832042 (keyed by hashtext of the evidence record
 * UUID) and performs the compare-and-swap itself; the worker only supplies
 * the operation inputs. The advisory lock is the ONLY serialisation point:
 * every append path — first append, replay, and recovery — goes through the
 * same function and therefore the same lock convention. Hash collisions
 * between distinct evidence records only add serialisation; they cannot
 * permit concurrent appends for the same evidence record, because the lock
 * key is derived from that exact record.
 *
 * Ambiguous-commit handling: if the COMMIT acknowledgement cannot establish
 * whether PostgreSQL committed, the worker re-reads the history and checks
 * whether the operation key was persisted. A persisted key means the operation
 * was applied (the replay is idempotent); otherwise the outcome is genuinely
 * unknown and the worker fails closed with `COMMIT_OUTCOME_UNKNOWN`. The
 * client is never reused after an ambiguous COMMIT failure.
 */
export async function appendRevisionInTransaction(
  pool: Pool,
  input: AppendRevisionInput,
): Promise<RewrapOutcome> {
  const db = await pool.connect();
  let transactionOpen = false;
  let commitAttempted = false;
  let destroyClient = false;
  try {
    await db.query("BEGIN");
    transactionOpen = true;
    const result = (await db.query(
      `SELECT * FROM public.ponte_append_dek_wrapping_revision(
         $1::uuid, $2::uuid, $3::bytea, $4::smallint, $5::bytea, $6::bytea,
         $7::text, $8::text, $9::text, $10::text, $11::text, $12::text
       )`,
      [
        input.evidenceRecordId,
        input.businessId,
        input.operationKey,
        input.sourceRevision,
        input.sourceWrappedDekDigest,
        input.wrappedDek,
        input.kmsProvider,
        input.kmsKeyReference,
        input.kmsKeyVersion,
        input.wrappedDekAlgorithm,
        input.wrappedDekFormat,
        input.supersedesKmsKeyVersion,
      ],
    )) as { rows: AppendResultRow[] };
    commitAttempted = true;
    try {
      await db.query("COMMIT");
      transactionOpen = false;
      const row = result.rows[0];
      if (!row) throw new RewrapWorkerError("APPEND_FAILED");
      return {
        outcome: row.outcome,
        operationRevision: row.operation_revision,
        operationKey: row.operation_key,
        sourceRevision: row.source_revision,
        targetKmsKeyReference: row.target_kms_key_reference,
        targetKmsKeyVersion: row.target_kms_key_version,
      };
    } catch (error) {
      if (commitOutcomeIsUnknown(error)) {
        destroyClient = true;
        // Recovery: determine the outcome from the persisted state.
        const recovered = await recoverAppendOutcome(pool, input);
        if (recovered) return recovered;
        throw new RewrapWorkerError("COMMIT_OUTCOME_UNKNOWN");
      }
      try {
        await db.query("ROLLBACK");
        transactionOpen = false;
      } catch {
        destroyClient = true;
      }
      throw new RewrapWorkerError("APPEND_FAILED");
    }
  } catch (error) {
    if (transactionOpen && !commitAttempted) {
      try {
        await db.query("ROLLBACK");
      } catch {
        destroyClient = true;
      }
    }
    if (error instanceof RewrapWorkerError) throw error;
    throw new RewrapWorkerError("APPEND_FAILED");
  } finally {
    db.release(destroyClient);
  }
}

/**
 * Re-reads the persisted history after an ambiguous COMMIT to determine
 * whether the operation key was persisted. Recovery goes through the
 * operator-authorized `ponte_get_dek_wrapping_history` function — the worker
 * holds no direct `dek_wrapping_revision` table privilege, so the recovery
 * locates the operation key among the rows that function returns. A persisted
 * key means the operation was applied; the append function's ALREADY_APPLIED
 * path makes the replay idempotent, so the recovered outcome is a successful
 * `already_applied`. A genuinely absent key yields `undefined`, which the
 * caller turns into a fail-closed `COMMIT_OUTCOME_UNKNOWN` — an absent
 * operation is never falsely reported as applied.
 */
export async function recoverAppendOutcome(
  pool: Pool,
  input: AppendRevisionInput,
): Promise<RewrapOutcome | undefined> {
  try {
    const db = await pool.connect();
    try {
      const result = (await db.query(
        `SELECT revision, source_revision, operation_key, kms_key_reference, kms_key_version
           FROM public.ponte_get_dek_wrapping_history($1::uuid)`,
        [input.evidenceRecordId],
      )) as {
        rows: {
          revision: number;
          source_revision: number;
          operation_key: Buffer | null;
          kms_key_reference: string;
          kms_key_version: string;
        }[];
      };
      // The history rows carry the operation keys of every persisted
      // revision (revision 1 is synthesised and carries NULL). Locate the
      // exact operation key by byte equality.
      const row = result.rows.find(
        (historyRow) =>
          historyRow.operation_key !== null &&
          historyRow.operation_key.equals(input.operationKey),
      );
      if (row) {
        return {
          outcome: "already_applied",
          operationRevision: row.revision,
          operationKey: input.operationKey,
          sourceRevision: row.source_revision,
          targetKmsKeyReference: row.kms_key_reference,
          targetKmsKeyVersion: row.kms_key_version,
        };
      }
      return undefined;
    } finally {
      db.release(true);
    }
  } catch {
    return undefined;
  }
}

/** The worker's operational dependencies. */
export type RewrapWorkerDependencies = {
  pool: Pool;
  rewrapper: DekRewrapper;
};

/**
 * Runs one complete rewrap operation for one evidence record:
 *
 *   1. read and validate the complete persisted history (chain + digests),
 *   2. reconstruct the canonical AAD from the persisted identity fields,
 *   3. rewrap the active DEK through the provider (KMS work OUTSIDE the
 *      final transaction),
 *   4. append the new revision in one transaction (per-record advisory lock
 *      in namespace 5832042 + compare-and-swap inside the SECURITY DEFINER
 *      function).
 *
 * The caller supplies the evidence record id from its authorized input; the
 * worker does not decide business eligibility. The database enforces the
 * business_id binding independently.
 */
export async function rewrapEvidenceRecord(
  deps: RewrapWorkerDependencies,
  evidenceRecordId: string,
): Promise<RewrapOutcome> {
  const history = await loadWrappingHistory(deps.pool, evidenceRecordId);
  verifyHistoryDigests(history);
  const active = history[history.length - 1];
  const rewrapped = await rewrapActiveDek(
    deps.rewrapper,
    history,
    evidenceRecordId,
  );
  // The operation key is a deterministic function of the semantic operation
  // identity (evidence record, source revision, source digest, target key
  // reference and version). The same semantic operation therefore produces
  // the same key across process restarts and retries, which is what makes
  // the ALREADY_APPLIED replay path reachable. The newly generated wrapped
  // ciphertext is deliberately not an input: KMS encryption may be
  // nondeterministic, so a retry can legitimately produce different bytes
  // for the same operation.
  const operationKey = buildDekRewrapOperationKey({
    evidenceRecordId,
    sourceRevision: active.revision,
    sourceWrappedDekDigest: sha256WrappedDek(active.wrapped_dek),
    targetKmsKeyReference: rewrapped.kmsKeyReference,
    targetKmsKeyVersion: rewrapped.kmsKeyVersion,
  });
  return appendRevisionInTransaction(deps.pool, {
    evidenceRecordId,
    businessId: active.business_id,
    operationKey,
    sourceRevision: active.revision,
    sourceWrappedDekDigest: sha256WrappedDek(active.wrapped_dek),
    wrappedDek: rewrapped.wrappedDek,
    kmsProvider: rewrapped.kmsProvider,
    kmsKeyReference: rewrapped.kmsKeyReference,
    kmsKeyVersion: rewrapped.kmsKeyVersion,
    wrappedDekAlgorithm: rewrapped.wrappedDekAlgorithm,
    wrappedDekFormat: rewrapped.wrappedDekFormat,
    supersedesKmsKeyVersion: active.kms_key_version,
  });
}
