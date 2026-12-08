/**
 * The real operator database client (PR-B).
 *
 * Connection requirements for `ponte_anchor_operator` (PR-A provisioning):
 * a LOGIN, NOINHERIT, leaf role with `CONNECT` on the database, `USAGE` on
 * the schema, `SELECT` on the approved evidence/outbox column projections,
 * and `EXECUTE` on exactly the six operator lifecycle functions. It holds no
 * `UPDATE`, `INSERT` or `DELETE` on any lifecycle table and no privilege at
 * all on `anchor_artifact_clearance`.
 *
 * This client enforces that identity end to end:
 *
 * - the connection URL must name `ponte_anchor_operator` — anything else
 *   (`ponte_owner`, `avnadmin`, `ponte_app_login`, an administrator) is
 *   refused before a socket is opened;
 * - after connecting, `current_user` is asserted to be the operator
 *   (the rewrap worker's `assertRewrapWorkerIdentity` pattern);
 * - every statement is a `SELECT` (see `OPERATOR_STATEMENTS`): direct
 *   `SELECT`s for reads, `SELECT * FROM ponte_*(...)` for lifecycle
 *   transitions. There is no write statement in this module, so a direct
 *   `UPDATE`/`DELETE` against lifecycle tables is impossible by
 *   construction — and the grants would refuse it with 42501 anyway.
 *
 * Errors from the lifecycle functions keep their SQLSTATE and their fixed
 * `RAISE` text (never parameters, never row data), so they are safe to
 * surface in structured logs.
 */

import { Pool, type PoolClient } from "pg";
import type {
  AnchorLifecycleClient as AnchorLifecycleClientPort,
  AnchorMarkSubmittedInput,
  AnchorRecordFailureInput,
  AnchorRecordSignedInput,
} from "./ports";

/** The only principal this client may connect as. */
export const ANCHOR_OPERATOR_PRINCIPAL = "ponte_anchor_operator";

/** Environment variable the CLI reads the operator connection URL from. */
export const ANCHOR_OPERATOR_DATABASE_URL_VARIABLE =
  "PONTE_ANCHOR_OPERATOR_DATABASE_URL";

export type AnchorOperatorErrorCode =
  | "OPERATOR_URL_MISSING"
  | "OPERATOR_URL_INVALID"
  | "OPERATOR_URL_UNSUPPORTED"
  | "OPERATOR_URL_IDENTITY"
  | "IDENTITY_MISMATCH"
  | "EVIDENCE_NOT_FOUND";

export class AnchorOperatorError extends Error {
  constructor(readonly code: AnchorOperatorErrorCode) {
    super(code);
    this.name = "AnchorOperatorError";
  }
}

/** A lifecycle function refusal, carrying only safe fixed text. */
export class AnchorFunctionError extends Error {
  constructor(
    readonly fn: string,
    readonly sqlstate: string,
    message: string,
  ) {
    super(`${fn}: ${message}`);
    this.name = "AnchorFunctionError";
  }
}

/** Resolves the operator URL from the environment; fails closed if absent. */
export function resolveAnchorOperatorDatabaseUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const url = env[ANCHOR_OPERATOR_DATABASE_URL_VARIABLE];
  if (!url) throw new AnchorOperatorError("OPERATOR_URL_MISSING");
  return url;
}

type ParsedOperatorUrl = {
  host: string;
  port: number;
  user: string;
  password: string | undefined;
  database: string;
};

/**
 * Parses and validates the operator URL without opening a connection.
 *
 * The username must be exactly `ponte_anchor_operator`; URL query
 * parameters are refused so no `sslmode`-style override can silently alter
 * connection behaviour (the rewrap worker's explicit-parameters rationale).
 * The URL itself never appears in any error.
 */
export function parseAnchorOperatorUrl(connectionString: string): ParsedOperatorUrl {
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new AnchorOperatorError("OPERATOR_URL_INVALID");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new AnchorOperatorError("OPERATOR_URL_INVALID");
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new AnchorOperatorError("OPERATOR_URL_UNSUPPORTED");
  }
  if (decodeURIComponent(parsed.username) !== ANCHOR_OPERATOR_PRINCIPAL) {
    throw new AnchorOperatorError("OPERATOR_URL_IDENTITY");
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!database) throw new AnchorOperatorError("OPERATOR_URL_INVALID");
  return {
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 5432,
    user: ANCHOR_OPERATOR_PRINCIPAL,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    database,
  };
}

/**
 * Every direct statement this client issues. All of them are `SELECT`s —
 * the test suite asserts this inventory so a future edit cannot smuggle a
 * write into the operator path.
 */
export const OPERATOR_STATEMENTS = Object.freeze({
  eligibleJob: `
    SELECT o.id,
           o.evidence_record_id,
           o.submission_state,
           o.attempt_count,
           o.next_attempt_at,
           e.public_evidence_id
      FROM evidence_outbox o
      JOIN route_decision_evidence e ON e.id = o.evidence_record_id
     WHERE o.submission_state IN ('pending', 'retryable')
       AND o.next_attempt_at <= $1
       AND (o.lease_token IS NULL OR o.lease_expires_at IS NULL OR o.lease_expires_at <= $1)
     ORDER BY o.next_attempt_at, o.id
     LIMIT 1`,
  failureClass: `
    SELECT last_failure_class
      FROM evidence_outbox
     WHERE id = $1`,
  evidence: `
    SELECT id,
           public_evidence_id,
           chain_id::text AS chain_id,
           registry_address,
           sequence::text AS sequence,
           evidence_kind,
           previous_payload_hash,
           payload_hash
      FROM route_decision_evidence
     WHERE id = $1`,
  claimAttempt: `SELECT * FROM ponte_claim_anchor_attempt($1, $2, $3)`,
  recordSigned: `SELECT * FROM ponte_record_anchor_signed($1, $2, $3, $4, $5, $6, $7, $8)`,
  recordFailure: `SELECT * FROM ponte_record_anchor_failure($1, $2, $3, $4, $5, $6, $7, $8)`,
  markSubmitted: `SELECT * FROM ponte_mark_anchor_submitted($1, $2, $3, $4, $5, $6)`,
  identity: `SELECT current_user AS principal`,
} as const);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

type ClaimUnavailable =
  | "lease_active"
  | "not_due"
  | "invalid_state"
  | "outbox_not_found";

/**
 * Classifies a claim error: the fixed `RAISE` texts of
 * `ponte_claim_anchor_attempt` become `unavailable` outcomes; anything else
 * becomes an unexpected function error for the caller to throw.
 */
function classifyClaimError(
  error: unknown,
): ClaimUnavailable | AnchorFunctionError {
  if (isPlainRecord(error) && typeof error.code === "string") {
    const message = typeof error.message === "string" ? error.message : "";
    if (error.code === "55006" && message.startsWith("lease_active")) {
      return "lease_active";
    }
    if (error.code === "55000" && message.startsWith("not_due")) {
      return "not_due";
    }
    if (
      error.code === "22023" &&
      message.startsWith("anchor_attempt_invalid_state")
    ) {
      return "invalid_state";
    }
    if (
      error.code === "22023" &&
      message.startsWith("anchor_attempt_outbox_not_found")
    ) {
      return "outbox_not_found";
    }
  }
  return asFunctionError("ponte_claim_anchor_attempt", error);
}

/** Wraps any lifecycle-function error with only its safe fixed text. */
function asFunctionError(fn: string, error: unknown): AnchorFunctionError {
  if (error instanceof AnchorFunctionError) return error;
  if (isPlainRecord(error)) {
    const sqlstate = typeof error.code === "string" ? error.code : "XX000";
    const message = typeof error.message === "string" ? error.message : "query failed";
    return new AnchorFunctionError(fn, sqlstate, message);
  }
  return new AnchorFunctionError(fn, "XX000", "query failed");
}

export type AnchorOperatorClient = ReturnType<typeof createAnchorOperatorClient>;

/**
 * Builds the operator client from a validated URL. The Pool is constructed
 * from explicit parameters (never `connectionString`), so no URL query
 * parameter can override the connection behaviour.
 */
export function createAnchorOperatorClient(
  connectionString: string,
): AnchorLifecycleClientPort & {
  pool: Pool;
  assertIdentity(): Promise<void>;
  close(): Promise<void>;
} {
  const parsed = parseAnchorOperatorUrl(connectionString);
  const pool = new Pool({
    host: parsed.host,
    port: parsed.port,
    user: parsed.user,
    password: parsed.password,
    database: parsed.database,
    max: 2,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    idle_in_transaction_session_timeout: 15_000,
  });
  // Mirror src/server/database.ts: a server-torn-down idle connection must
  // not crash the process; per-query errors are still surfaced to callers.
  pool.on("error", () => {});

  async function withClient<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      return await run(client);
    } finally {
      client.release();
    }
  }

  const client = {
    pool,

    async assertIdentity(): Promise<void> {
      await withClient(async (db) => {
        const result = (await db.query(OPERATOR_STATEMENTS.identity)) as {
          rows: { principal: string }[];
        };
        if (result.rows[0]?.principal !== ANCHOR_OPERATOR_PRINCIPAL) {
          throw new AnchorOperatorError("IDENTITY_MISMATCH");
        }
      });
    },

    async findEligibleJob(now: Date) {
      return withClient(async (db) => {
        const result = (await db.query(OPERATOR_STATEMENTS.eligibleJob, [now])) as {
          rows: {
            id: string;
            evidence_record_id: string;
            submission_state: "pending" | "retryable";
            attempt_count: number;
            next_attempt_at: Date;
            public_evidence_id: Buffer;
          }[];
        };
        const row = result.rows[0];
        if (!row) return null;
        return {
          outboxId: row.id,
          evidenceRecordId: row.evidence_record_id,
          publicEvidenceId: row.public_evidence_id,
          submissionState: row.submission_state,
          attemptCount: row.attempt_count,
          nextAttemptAt: row.next_attempt_at,
        };
      });
    },

    async claimAttempt(input: {
      outboxId: string;
      evidencePublicKey: Buffer;
      claimedBy: string;
    }) {
      return withClient(async (db) => {
        try {
          const result = (await db.query(OPERATOR_STATEMENTS.claimAttempt, [
            input.outboxId,
            input.evidencePublicKey,
            input.claimedBy,
          ])) as {
            rows: Record<string, unknown>[];
          };
          const row = result.rows[0];
          if (!row) {
            return {
              outcome: "unavailable" as const,
              failure: "outbox_not_found" as const,
            };
          }
          if (row.submission_state === "retryable" && row.lease_token) {
            return {
              outcome: "claimed" as const,
              submissionState: "retryable" as const,
              attemptCount: Number(row.attempt_count),
              leaseToken: String(row.lease_token),
              leaseExpiresAt: row.lease_expires_at as Date,
              artifacts: {
                transactionNonce:
                  row.transaction_nonce === null || row.transaction_nonce === undefined
                    ? null
                    : String(row.transaction_nonce),
                calldataHash: (row.calldata_hash as Buffer | null) ?? null,
                transactionHash: (row.transaction_hash as Buffer | null) ?? null,
                signedTransaction:
                  (row.signed_transaction as Buffer | null) ?? null,
              },
            };
          }
          if (
            row.submission_state === "failed" ||
            row.submission_state === "reconciliation_required"
          ) {
            const classResult = (await db.query(OPERATOR_STATEMENTS.failureClass, [
              input.outboxId,
            ])) as { rows: { last_failure_class: string | null }[] };
            return {
              outcome: "reaped" as const,
              submissionState: row.submission_state as
                | "failed"
                | "reconciliation_required",
              failureClass: classResult.rows[0]?.last_failure_class ?? null,
            };
          }
          return {
            outcome: "unavailable" as const,
            failure: "invalid_state" as const,
          };
        } catch (error) {
          const classified = classifyClaimError(error);
          if (typeof classified === "string") {
            return {
              outcome: "unavailable" as const,
              failure: classified,
            };
          }
          throw classified;
        }
      });
    },

    async readEvidence(evidenceRecordId: string) {
      return withClient(async (db) => {
        const result = (await db.query(OPERATOR_STATEMENTS.evidence, [
          evidenceRecordId,
        ])) as { rows: Record<string, unknown>[] };
        const row = result.rows[0];
        if (!row) throw new AnchorOperatorError("EVIDENCE_NOT_FOUND");
        return {
          id: String(row.id),
          publicEvidenceId: row.public_evidence_id as Buffer,
          chainId: String(row.chain_id),
          registryAddress: row.registry_address as Buffer,
          sequence: String(row.sequence),
          evidenceKind: Number(row.evidence_kind),
          previousPayloadHash: row.previous_payload_hash as Buffer,
          payloadHash: row.payload_hash as Buffer,
        };
      });
    },

    async recordSigned(input: AnchorRecordSignedInput) {
      await withClient(async (db) => {
        try {
          await db.query(OPERATOR_STATEMENTS.recordSigned, [
            input.outboxId,
            input.evidencePublicKey,
            input.leaseToken,
            input.claimedBy,
            input.transactionNonce,
            input.calldataHash,
            input.transactionHash,
            input.signedTransaction,
          ]);
        } catch (error) {
          throw asFunctionError("ponte_record_anchor_signed", error);
        }
      });
    },

    async recordFailure(input: AnchorRecordFailureInput) {
      await withClient(async (db) => {
        try {
          await db.query(OPERATOR_STATEMENTS.recordFailure, [
            input.outboxId,
            input.evidencePublicKey,
            input.leaseToken,
            input.claimedBy,
            input.failureClass,
            input.note,
            input.nextState,
            input.nextAttemptAt,
          ]);
        } catch (error) {
          throw asFunctionError("ponte_record_anchor_failure", error);
        }
      });
    },

    async markSubmitted(input: AnchorMarkSubmittedInput) {
      await withClient(async (db) => {
        try {
          await db.query(OPERATOR_STATEMENTS.markSubmitted, [
            input.outboxId,
            input.evidencePublicKey,
            input.leaseToken,
            input.claimedBy,
            input.transactionHash,
            null,
          ]);
        } catch (error) {
          throw asFunctionError("ponte_mark_anchor_submitted", error);
        }
      });
    },

    async close(): Promise<void> {
      await pool.end();
    },
  };

  return client;
}
