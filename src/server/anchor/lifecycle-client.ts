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
 * Transport policy (mirrors `src/server/database-config.ts` and the rewrap
 * worker's `resolveRewrapWorkerConnectionConfig`): the Pool is always built
 * from explicit parameters — never a raw `connectionString` — with an
 * explicit `ssl: { rejectUnauthorized: true }` object, so no URL query
 * parameter can override the approved TLS configuration. Remote connections
 * require `sslmode=verify-full` (the only mode that verifies chain and
 * hostname); `require`, `verify-ca`, `prefer`, `allow`, `no-verify` and a
 * missing `sslmode` are refused. The trusted CA comes from `sslrootcert` or
 * the Aiven convention `PONTE_DATABASE_CA_CERT_PATH`, and is mandatory for
 * `.aivencloud.com` hosts. The only plaintext exception is the repository's
 * approved endpoint classification (`classifyAdminEndpoint`, shared with
 * `scripts/admin-transport.ts`): the exact local-development profile
 * (localhost/127.0.0.1/::1, port 54329, database `ponte`, `NODE_ENV` in
 * {development, test}, `PONTE_DEV_AUTH=1`) or the exact CI test profile
 * (localhost/127.0.0.1, port 5432/5433, database `ponte_test`/
 * `ponte_isolated`, `GITHUB_ACTIONS=true`, `PONTE_TEST_DATABASE=1`) — and
 * only in a non-hosted runtime. Everything else, including arbitrary
 * loopback URLs, is treated as remote and requires verified TLS.
 *
 * Errors from the lifecycle functions keep their SQLSTATE and their fixed
 * `RAISE` text (never parameters, never row data), so they are safe to
 * surface in structured logs.
 */

import { readFileSync } from "node:fs";
import { Pool, type PoolClient } from "pg";
import { parse as parseConnectionString } from "pg-connection-string";
import type { ConnectionOptions } from "node:tls";
import {
  isValidPemCertificate,
  loadDatabaseCaCertificate,
} from "../database-config";
// The approved endpoint classification is shared with the administrative
// transport gate so the two cannot drift apart.
import { classifyAdminEndpoint } from "../../../scripts/admin-transport";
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
  | "TLS_REQUIRED"
  | "TLS_CONFIG_INVALID"
  | "CA_REQUIRED"
  | "CA_INVALID"
  | "LOCAL_HOST_IN_HOSTED_RUNTIME"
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

/**
 * The complete, validated Pool configuration. Individual parameters only —
 * the Pool is never constructed with a `connectionString` key, so no URL
 * query parameter can override the approved TLS configuration at the `pg`
 * layer (the rewrap worker's and database-config's rationale).
 */
export type AnchorOperatorConnectionConfig = {
  host: string;
  port: number;
  user: string;
  password: string | undefined;
  database: string;
  /** Explicit TLS configuration; absent only on the local/CI plaintext profile. */
  ssl?: ConnectionOptions;
  max: number;
  connectionTimeoutMillis: number;
  statement_timeout: number;
  idle_in_transaction_session_timeout: number;
};

/** The only query parameters an operator URL may carry. */
const ALLOWED_OPERATOR_URL_PARAMETERS = [
  "sslmode",
  "sslrootcert",
  "channel_binding",
] as const;

/** SSL modes that never verify chain + hostname; refused on every profile. */
const FORBIDDEN_SSLMODES = new Set([
  "allow",
  "prefer",
  "require",
  "verify-ca",
  "no-verify",
]);

/**
 * Loopback-shaped hosts, used only to refuse loopback targets in a hosted
 * runtime. This is deliberately NOT the plaintext-exception allowlist:
 * approved plaintext endpoints come exclusively from
 * `classifyAdminEndpoint` (exact host/port/database plus environment
 * flags), so `0.0.0.0` and arbitrary `127.x.x.x` addresses are never
 * approved local endpoints.
 */
function isLoopbackShapedHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  if (normalized === "localhost") return true;
  if (normalized === "::1" || normalized === "[::1]") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized);
}

/** Direct PostgreSQL Service hosts whose project CA is mandatory. */
const AIVEN_HOST_SUFFIX = ".aivencloud.com";

/**
 * Parses and validates a principal-pinned connection string without
 * opening a connection. This is the shared transport policy behind both
 * the operator client (`ponte_anchor_operator`) and the confirmation store
 * (`ponte_anchor_confirmer`) — the two LOGIN identities whose URLs are
 * pinned to one exact role. Enforces, in order:
 *
 * 1. a `postgres://`/`postgresql://` URL with no fragment;
 * 2. only the approved query parameters (`sslmode`, `sslrootcert`,
 *    `channel_binding`) — `ssl`, `statement_timeout`, `options` and every
 *    other override is refused so transport behaviour is owned here;
 * 3. credentials decoded with the established `pg-connection-string`
 *    parser, with the username required to be exactly `principal` (before
 *    any socket is opened);
 * 4. the TLS profile: everything that is not an approved local-dev or CI
 *    test endpoint (per the shared `classifyAdminEndpoint`) is remote and
 *    requires exactly `sslmode=verify-full` with
 *    `rejectUnauthorized: true`; missing TLS, `require`, `verify-ca` and
 *    `disable` are refused there. Plaintext is permitted only for the
 *    exact local-dev profile (localhost/127.0.0.1/::1 · 54329 · `ponte` ·
 *    `NODE_ENV` in {development, test} · `PONTE_DEV_AUTH=1`) or the exact
 *    CI profile (localhost/127.0.0.1 · 5432/5433 · `ponte_test`/
 *    `ponte_isolated` · `GITHUB_ACTIONS=true` · `PONTE_TEST_DATABASE=1`),
 *    and only in a non-hosted runtime — `0.0.0.0`, arbitrary `127.x.x.x`
 *    addresses and every other loopback URL are treated as remote;
 * 5. the trusted CA: `sslrootcert` from the URL, otherwise the Aiven
 *    convention `PONTE_DATABASE_CA_CERT_PATH`; structurally invalid or
 *    unreadable CA files fail closed, and `.aivencloud.com` hosts require
 *    a CA (no system-root fallback).
 *
 * The URL itself never appears in any error.
 */
export function resolveConnectionConfigForPrincipal(
  connectionString: string,
  principal: string,
  options: { environment?: Record<string, string | undefined> } = {},
): AnchorOperatorConnectionConfig {
  const environment = options.environment ?? process.env;

  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new AnchorOperatorError("OPERATOR_URL_INVALID");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new AnchorOperatorError("OPERATOR_URL_INVALID");
  }
  if (parsed.hash) throw new AnchorOperatorError("OPERATOR_URL_INVALID");
  const hostname = parsed.hostname;
  if (!hostname) throw new AnchorOperatorError("OPERATOR_URL_INVALID");

  for (const name of parsed.searchParams.keys()) {
    if (
      !(ALLOWED_OPERATOR_URL_PARAMETERS as readonly string[]).includes(name)
    ) {
      throw new AnchorOperatorError("OPERATOR_URL_UNSUPPORTED");
    }
  }
  const sslModes = parsed.searchParams.getAll("sslmode");
  if (sslModes.length > 1) {
    throw new AnchorOperatorError("OPERATOR_URL_UNSUPPORTED");
  }
  const rawSslMode = sslModes[0];

  // Conflicting raw parameters that would disable TLS despite a declared
  // verify-full (rewrap worker convention): the intent is contradictory and
  // must fail closed.
  const rawLower = connectionString.toLowerCase();
  if (/[?&]ssl=0\b/.test(rawLower) || /[?&]ssl=false\b/.test(rawLower)) {
    throw new AnchorOperatorError("TLS_CONFIG_INVALID");
  }

  // Pre-load and structurally validate the declared CA before anything else
  // touches it: `pg-connection-string` reads `sslrootcert` itself during
  // parsing, so an unreadable or non-PEM file must be classified here or it
  // would surface as a generic parse failure.
  const sslrootcert = parsed.searchParams.get("sslrootcert");
  let preloadedCa: string | undefined;
  if (sslrootcert !== null && sslrootcert.length > 0) {
    try {
      preloadedCa = readFileSync(sslrootcert, "utf8");
    } catch {
      throw new AnchorOperatorError("CA_INVALID");
    }
    if (!isValidPemCertificate(preloadedCa)) {
      throw new AnchorOperatorError("CA_INVALID");
    }
  }

  let credentials: Record<string, unknown>;
  try {
    credentials = parseConnectionString(connectionString) as Record<
      string,
      unknown
    >;
  } catch {
    throw new AnchorOperatorError("OPERATOR_URL_INVALID");
  }
  const user = typeof credentials.user === "string" ? credentials.user : "";
  if (user !== principal) {
    throw new AnchorOperatorError("OPERATOR_URL_IDENTITY");
  }
  const database =
    typeof credentials.database === "string" ? credentials.database : "";
  if (!database) throw new AnchorOperatorError("OPERATOR_URL_INVALID");
  const port =
    typeof credentials.port === "string" || typeof credentials.port === "number"
      ? Number(credentials.port)
      : 5432;
  const password =
    typeof credentials.password === "string" ? credentials.password : undefined;

  const hostedRuntime = environment.RENDER === "true";
  if (hostedRuntime && isLoopbackShapedHost(hostname)) {
    // The hosted transport policy never permits a loopback target.
    throw new AnchorOperatorError("LOCAL_HOST_IN_HOSTED_RUNTIME");
  }
  // The approved plaintext profiles come from the shared endpoint
  // classification — exact host, port, database and environment flags —
  // never from "the hostname looks local".
  const profile = classifyAdminEndpoint(connectionString, environment);
  const plaintextAllowed = !hostedRuntime && profile !== "remote";

  const base = {
    host: hostname,
    port,
    user,
    password,
    database,
    max: 2,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    idle_in_transaction_session_timeout: 15_000,
  };

  if (rawSslMode === undefined || rawSslMode === "disable") {
    // Plaintext: permitted only for an approved local-dev or CI test
    // endpoint in a non-hosted runtime — never anywhere else.
    if (!plaintextAllowed) throw new AnchorOperatorError("TLS_REQUIRED");
    if (parsed.searchParams.has("sslrootcert")) {
      throw new AnchorOperatorError("TLS_CONFIG_INVALID");
    }
    return base;
  }
  if (FORBIDDEN_SSLMODES.has(rawSslMode) || rawSslMode !== "verify-full") {
    throw new AnchorOperatorError("TLS_REQUIRED");
  }

  const ssl: ConnectionOptions = { rejectUnauthorized: true };
  let ca: string | undefined;
  if (sslrootcert !== null && sslrootcert.length > 0) {
    ca = preloadedCa;
  } else {
    const caResult = loadDatabaseCaCertificate(environment, false);
    if (!caResult.ok) throw new AnchorOperatorError("CA_INVALID");
    ca = caResult.ca;
  }
  if (hostname.toLowerCase().endsWith(AIVEN_HOST_SUFFIX) && ca === undefined) {
    // Aiven direct convention: the project CA is mandatory — no
    // system-root fallback stands in for it.
    throw new AnchorOperatorError("CA_REQUIRED");
  }
  if (ca !== undefined) ssl.ca = ca;

  return { ...base, ssl };
}

/**
 * Parses and validates the operator connection string without opening a
 * connection — the operator-specific view of
 * `resolveConnectionConfigForPrincipal`, pinned to
 * `ponte_anchor_operator`. The transport policy, error codes and
 * behaviour are byte-for-byte the shared implementation's; this wrapper
 * exists so the operator's public surface is unchanged.
 */
export function resolveAnchorOperatorConnectionConfig(
  connectionString: string,
  options: { environment?: Record<string, string | undefined> } = {},
): AnchorOperatorConnectionConfig {
  return resolveConnectionConfigForPrincipal(
    connectionString,
    ANCHOR_OPERATOR_PRINCIPAL,
    options,
  );
}

/**
 * Every direct statement this client issues. All of them are `SELECT`s —
 * the test suite asserts this inventory so a future edit cannot smuggle a
 * write into the operator path.
 *
 * Eligibility (`eligibleJob`) is evaluated against PostgreSQL's own
 * `statement_timestamp()` for both schedule comparisons: the lifecycle write
 * functions stamp `next_attempt_at` / `lease_expires_at` with the database
 * clock at microsecond precision, so comparing on the same clock keeps the
 * selection independent of JavaScript `Date` millisecond precision.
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
       AND (o.submission_state = 'pending'
            OR o.next_attempt_at IS NULL
            OR o.next_attempt_at <= statement_timestamp())
       AND (o.lease_token IS NULL
            OR o.lease_expires_at IS NULL
            OR o.lease_expires_at <= statement_timestamp())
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
 * Builds the operator client from a validated connection string. The Pool
 * is constructed from explicit parameters plus the resolved `ssl` object —
 * never a `connectionString` key — so no URL query parameter can override
 * the TLS configuration.
 */
export function createAnchorOperatorClient(
  connectionString: string,
  options: { environment?: Record<string, string | undefined> } = {},
): AnchorLifecycleClientPort & {
  pool: Pool;
  assertIdentity(): Promise<void>;
  close(): Promise<void>;
} {
  const config = resolveAnchorOperatorConnectionConfig(connectionString, options);
  const pool = new Pool({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    ...(config.ssl ? { ssl: config.ssl } : {}),
    max: config.max,
    connectionTimeoutMillis: config.connectionTimeoutMillis,
    statement_timeout: config.statement_timeout,
    idle_in_transaction_session_timeout: config.idle_in_transaction_session_timeout,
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

    async findEligibleJob() {
      return withClient(async (db) => {
        const result = (await db.query(OPERATOR_STATEMENTS.eligibleJob)) as {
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
