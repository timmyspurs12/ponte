import "server-only";

import { Pool } from "pg";
import {
  AnchorOperatorError,
  resolveConnectionConfigForPrincipal,
} from "../anchor/lifecycle-client";

/**
 * The trusted confirmation persistence store (PR-C, Phase 2C.2A/2C.4).
 *
 * This module is the ONLY code that connects as `ponte_anchor_confirmer`
 * — the EXECUTE-only leaf identity whose entire privilege surface is
 * `EXECUTE` on `ponte_anchor_confirm(...)`. It belongs exclusively to the
 * dedicated confirmation worker, never the web application, Render or the
 * anchor operator CLI. PR-E2 adds a manual, single-shot worker CLI that uses
 * this store only for a read-only principal assertion before its code-held
 * refusal gate; there is no scheduled or operational confirmation pass.
 * Nothing in this module falls back to `DATABASE_URL`.
 *
 * Contract:
 *
 * 1. **Fail closed when absent.** `resolveAnchorConfirmationStore` throws
 *    `CONFIRMATION_URL_MISSING` unless
 *    `PONTE_ANCHOR_CONFIRMATION_DATABASE_URL` is present — the app
 *    database URL is never a substitute.
 * 2. **Repository TLS policy, single-sourced.** The URL is validated by
 *    `resolveConnectionConfigForPrincipal` (the shared transport policy
 *    behind the operator client): the username must be exactly
 *    `ponte_anchor_confirmer` before any socket is opened, remote
 *    endpoints require exactly `sslmode=verify-full` with
 *    `rejectUnauthorized: true`, approved plaintext is limited to the
 *    exact local-dev/CI test profiles, and CA handling fails closed. The
 *    Pool is constructed from explicit parameters plus the verified `ssl`
 *    object — never a `connectionString` key — so no URL query parameter
 *    can override the TLS configuration at the `pg` layer.
 * 3. **Identity assertion on first use.** Before the first confirmation,
 *    `current_user` is asserted to be `ponte_anchor_confirmer`; a mismatch
 *    fails closed with `IDENTITY_MISMATCH`.
 * 4. **Fixed-vocabulary failures.** Expected rejections from the SQL
 *    function (SQLSTATE 22023 with a fixed `confirm_*` text) surface as
 *    `CONFIRMATION_FUNCTION_REJECTED` carrying only the SQLSTATE and the
 *    fixed classification — never parameter values, never row data.
 *    Everything else (transport, configuration, unexpected database
 *    errors) surfaces as a typed `AnchorConfirmationError` carrying a
 *    fixed code and, at most, a SQLSTATE. The application boundary
 *    (`confirmVerifiedAnchor`) translates the expected rejections into
 *    its existing confirmation-failure vocabulary; infrastructure errors
 *    propagate exactly as the previous direct-write path propagated a
 *    failed query.
 */

/** The only principal this store may connect as. */
export const ANCHOR_CONFIRMATION_PRINCIPAL = "ponte_anchor_confirmer";

/**
 * Environment variable the dedicated confirmation worker reads the
 * confirmer connection URL from. It is never aliased to, defaulted to, or
 * fallback-resolved through `DATABASE_URL`.
 */
export const ANCHOR_CONFIRMATION_DATABASE_URL_VARIABLE =
  "PONTE_ANCHOR_CONFIRMATION_DATABASE_URL";

export type AnchorConfirmationErrorCode =
  | "CONFIRMATION_URL_MISSING"
  | "CONFIRMATION_URL_INVALID"
  | "CONFIRMATION_URL_UNSUPPORTED"
  | "CONFIRMATION_URL_IDENTITY"
  | "TLS_REQUIRED"
  | "TLS_CONFIG_INVALID"
  | "CA_REQUIRED"
  | "CA_INVALID"
  | "LOCAL_HOST_IN_HOSTED_RUNTIME"
  | "IDENTITY_MISMATCH"
  | "CONFIRMATION_FUNCTION_REJECTED"
  | "CONFIRMATION_DATABASE_ERROR";

/**
 * A typed confirmation-store failure. Only fixed vocabulary: the code, an
 * optional SQLSTATE, and — for an expected function rejection — the fixed
 * `confirm_*` classification the SQL function raised. Nothing else is
 * retained, so no parameter value or row field can leak through a message.
 */
export class AnchorConfirmationError extends Error {
  readonly sqlstate?: string;
  readonly classification?: string;

  constructor(
    readonly code: AnchorConfirmationErrorCode,
    details: { sqlstate?: string; classification?: string } = {},
  ) {
    super(
      details.classification
        ? `${code}: ${details.classification}`
        : details.sqlstate
          ? `${code}: ${details.sqlstate}`
          : code,
    );
    this.name = "AnchorConfirmationError";
    this.sqlstate = details.sqlstate;
    this.classification = details.classification;
  }
}

/** The exact input shape of `ponte_anchor_confirm(...)`. */
export type AnchorConfirmationStoreInput = {
  /** The outbox row to confirm. */
  readonly outboxId: string;
  /** Persisted `public_evidence_id`, exactly 32 octets. */
  readonly evidencePublicId: Buffer;
  /** Persisted (and proof-matching) transaction hash, exactly 32 octets. */
  readonly transactionHash: Buffer;
  /** Confirmation timestamp; must be non-NULL and finite. */
  readonly confirmedAt: Date;
  /**
   * Confirmed block number as an exact decimal string (uint256 range) —
   * never a JS number, which cannot represent values above 2^53.
   */
  readonly confirmedBlockNumber: string;
  /** Confirmed block hash, exactly 32 octets. */
  readonly confirmedBlockHash: Buffer;
  /** Attestor address, exactly 20 octets. */
  readonly attestorAddress: Buffer;
};

export type AnchorConfirmationStore = {
  /** Asserts current_user = ponte_anchor_confirmer without writing. */
  assertIdentity(): Promise<void>;
  /**
   * Invokes `ponte_anchor_confirm(...)` on a connection authenticated as
   * the confirmer. Resolves on success; throws
   * `AnchorConfirmationError` otherwise (`CONFIRMATION_FUNCTION_REJECTED`
   * for an expected fixed-text rejection from the function).
   */
  confirm(input: AnchorConfirmationStoreInput): Promise<void>;
  /** Closes the pool. */
  close(): Promise<void>;
};

/**
 * The single statement this store issues — a function call, never DML.
 * The call is explicitly schema-qualified (`public.ponte_anchor_confirm`)
 * so resolution can never depend on the session `search_path`: the
 * confirmer executes exactly the approved function or nothing at all.
 */
export const ANCHOR_CONFIRMATION_STATEMENT = Object.freeze({
  confirm: `SELECT public.ponte_anchor_confirm($1, $2, $3, $4, $5, $6, $7)`,
  identity: `SELECT current_user AS principal`,
} as const);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** The fixed classification vocabulary the SQL function may raise. */
const CONFIRM_REJECTION = /^confirm_[a-z0-9_]+$/;

/**
 * Classifies a query error as an expected function rejection (SQLSTATE
 * 22023 with a fixed `confirm_*` text) or `null` for anything else. The
 * classification is only retained when it matches the fixed vocabulary,
 * so an unexpected message can never be smuggled into the typed error.
 */
function asFunctionRejection(error: unknown): AnchorConfirmationError | null {
  if (!isPlainRecord(error)) return null;
  if (error.code !== "22023") return null;
  const message = typeof error.message === "string" ? error.message : "";
  if (!CONFIRM_REJECTION.test(message)) return null;
  return new AnchorConfirmationError("CONFIRMATION_FUNCTION_REJECTED", {
    sqlstate: "22023",
    classification: message,
  });
}

/** Maps the shared transport resolver's errors onto the store vocabulary. */
function mapResolverError(error: unknown): AnchorConfirmationError {
  if (error instanceof AnchorOperatorError) {
    switch (error.code) {
      case "OPERATOR_URL_INVALID":
        return new AnchorConfirmationError("CONFIRMATION_URL_INVALID");
      case "OPERATOR_URL_UNSUPPORTED":
        return new AnchorConfirmationError("CONFIRMATION_URL_UNSUPPORTED");
      case "OPERATOR_URL_IDENTITY":
        return new AnchorConfirmationError("CONFIRMATION_URL_IDENTITY");
      case "TLS_REQUIRED":
      case "TLS_CONFIG_INVALID":
      case "CA_REQUIRED":
      case "CA_INVALID":
      case "LOCAL_HOST_IN_HOSTED_RUNTIME":
      case "IDENTITY_MISMATCH":
        return new AnchorConfirmationError(error.code);
      case "OPERATOR_URL_MISSING":
        return new AnchorConfirmationError("CONFIRMATION_URL_MISSING");
      default:
        return new AnchorConfirmationError("CONFIRMATION_URL_INVALID");
    }
  }
  return new AnchorConfirmationError("CONFIRMATION_URL_INVALID");
}

/**
 * Builds the store from a validated connection string. The Pool is
 * constructed from explicit parameters plus the resolved `ssl` object —
 * never a `connectionString` key — mirroring the operator client's
 * rationale: no URL query parameter can override the approved TLS
 * configuration at the `pg` layer.
 */
export function createAnchorConfirmationStore(
  connectionString: string,
  options: { environment?: Record<string, string | undefined> } = {},
): AnchorConfirmationStore {
  let config;
  try {
    config = resolveConnectionConfigForPrincipal(
      connectionString,
      ANCHOR_CONFIRMATION_PRINCIPAL,
      options,
    );
  } catch (error) {
    throw mapResolverError(error);
  }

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
    idle_in_transaction_session_timeout:
      config.idle_in_transaction_session_timeout,
  });
  // Mirror src/server/database.ts: a server-torn-down idle connection must
  // not crash the process; per-query errors are still surfaced to callers.
  pool.on("error", () => {});

  let identityCheck: Promise<void> | null = null;
  const assertIdentity = (): Promise<void> => {
    identityCheck ??= (async () => {
      const result = await pool.query<{
        principal: string;
      }>(ANCHOR_CONFIRMATION_STATEMENT.identity);
      if (result.rows[0]?.principal !== ANCHOR_CONFIRMATION_PRINCIPAL) {
        throw new AnchorConfirmationError("IDENTITY_MISMATCH");
      }
    })().catch((error: unknown) => {
      identityCheck = null;
      if (error instanceof AnchorConfirmationError) throw error;
      throw new AnchorConfirmationError("CONFIRMATION_DATABASE_ERROR", {
        sqlstate: isPlainRecord(error) && typeof error.code === "string" ? error.code : undefined,
      });
    });
    return identityCheck;
  };

  return {
    async assertIdentity(): Promise<void> {
      await assertIdentity();
    },

    async confirm(input: AnchorConfirmationStoreInput): Promise<void> {
      await assertIdentity();
      try {
        await pool.query(ANCHOR_CONFIRMATION_STATEMENT.confirm, [
          input.outboxId,
          input.evidencePublicId,
          input.transactionHash,
          input.confirmedAt,
          input.confirmedBlockNumber,
          input.confirmedBlockHash,
          input.attestorAddress,
        ]);
      } catch (error) {
        const rejection = asFunctionRejection(error);
        if (rejection) throw rejection;
        throw new AnchorConfirmationError("CONFIRMATION_DATABASE_ERROR", {
          sqlstate:
            isPlainRecord(error) && typeof error.code === "string"
              ? error.code
              : undefined,
        });
      }
    },

    async close(): Promise<void> {
      await pool.end();
    },
  };
}

/**
 * Resolves the store from the environment. Fails closed with
 * `CONFIRMATION_URL_MISSING` when
 * `PONTE_ANCHOR_CONFIRMATION_DATABASE_URL` is absent — there is no
 * fallback to `DATABASE_URL` or any other variable, by design.
 */
export function resolveAnchorConfirmationStore(
  env: Record<string, string | undefined> = process.env,
  options: { environment?: Record<string, string | undefined> } = {},
): AnchorConfirmationStore {
  const url = env[ANCHOR_CONFIRMATION_DATABASE_URL_VARIABLE];
  if (!url) {
    throw new AnchorConfirmationError("CONFIRMATION_URL_MISSING");
  }
  return createAnchorConfirmationStore(url, {
    environment: options.environment ?? env,
  });
}
