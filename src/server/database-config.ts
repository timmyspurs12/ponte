import { z } from "zod";
import { readFileSync } from "node:fs";
import { parse as parseConnectionString } from "pg-connection-string";

/**
 * Runtime database transport policy for the zero-cost deployment (Render Free
 * web service + Neon Free PostgreSQL through PgBouncer) and the Aiven direct
 * PostgreSQL Service connection.
 *
 * Five facts drive this module:
 *
 * 1. `pg` parses `connectionString` *over* explicit options
 *    (`ConnectionParameters` does `Object.assign({}, config, parse(url))`), so
 *    any `?ssl=` / `?sslmode=` value in the URL silently replaces an `ssl`
 *    object passed in code. TLS is therefore enforced by restricting the URL
 *    query string, not by "also passing ssl" and hoping.
 * 2. `pg-connection-string` 2.14.1 treats `require`, `prefer`, and `verify-ca`
 *    as aliases for `verify-full` and warns that this changes in v3 (`require`
 *    becomes the weaker libpq behaviour). Only `sslmode=verify-full` means
 *    "verify the chain and the hostname" in both the current and the future
 *    semantics, so it is the only SSL mode this policy accepts.
 * 3. PgBouncer in `pool_mode=transaction` carries a few session settings
 *    (`statement_timeout`, `search_path`, `synchronous_commit`) across
 *    unrelated clients, and Neon documents `statement_timeout` as one of them.
 *    The application pool already sends `statement_timeout` and
 *    `idle_in_transaction_session_timeout` in the startup packet, so the URL
 *    must not set either one as well.
 * 4. A direct (non-pooled) host bypasses PgBouncer entirely. Neon gives a
 *    0.25 CU compute 112 server connections (105 after superuser reservations);
 *    the runtime must use the `-pooler` endpoint so a small web instance cannot
 *    exhaust them.
 * 5. The Aiven direct PostgreSQL Service does not offer PgBouncer. Its ordinary
 *    `pg-<project>.aivencloud.com` URI connects directly with full TLS
 *    verification against the Aiven project CA certificate. The provider
 *    selector `PONTE_DATABASE_POOLING` selects between the Neon pooled path
 *    (default, existing behaviour) and the Aiven direct path (opt-in).
 *
 * Deliberately *not* marked `server-only`: it is imported by the pure guard
 * tests and must stay loadable outside a Next.js server bundle. It reads no
 * `process.env` directly (the caller passes the environment record), imports
 * no driver, and is inert on import.
 *
 * The module is pure: it reads a supplied environment record, never
 * `process.env`, performs no I/O except loading the CA file when requested,
 * and returns either a validated snapshot or a closed reason code. Callers
 * may log the reason code and the host name, never the URL.
 */

/** Loopback, wildcard, and link-local targets are never a hosted database. */
const localHostnames = [
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  "0.0.0.0",
] as const;

/** Hostname suffixes that only ever exist on a developer machine or cluster. */
const forbiddenHostSuffixes = [".internal", ".local", ".localhost"] as const;

/**
 * The complete set of query parameters the runtime accepts.
 *
 * `sslmode` may only be `verify-full`; `channel_binding` is accepted because
 * recent Neon connection strings include it and it strengthens SCRAM auth.
 * Everything else — including `ssl`, `sslrootcert`, `statement_timeout`,
 * `options`, and libpq compatibility switches — is rejected so that transport
 * behaviour is owned by this module rather than by a pasted string.
 */
const allowedSslModes = ["verify-full"] as const;
const allowedQueryParameters = ["sslmode", "channel_binding"] as const;

/** How long the app may wait to establish one pooled connection. */
export const RUNTIME_CONNECTION_TIMEOUT_MS = 10_000;

/** Application-level statement budget for ordinary request work. */
export const RUNTIME_STATEMENT_TIMEOUT_MS = 15_000;

/** Mirrors the readiness-probe budget in `src/server/health.ts`. */
export const RUNTIME_IDLE_IN_TRANSACTION_TIMEOUT_MS = 15_000;

/** Small, fixed ceiling: one Render instance must stay far below 105 slots. */
export const RUNTIME_POOL_MAX = 5;

/**
 * Provider/pooling selector.
 *
 * `neon-pooler` (the default) preserves the existing Neon pooled deployment
 * path exactly: the `-pooler.` hostname suffix is required and the Pool is
 * built from `connectionString`.
 *
 * `aiven-direct` enables the Aiven direct PostgreSQL Service path: the
 * `.aivencloud.com` hostname suffix is required, the `-pooler.` requirement
 * is dropped, and the Pool is built from explicit parameters with no
 * `connectionString` key (so no URL parameter can override the SSL config).
 */
export type DatabasePoolingMode = "neon-pooler" | "aiven-direct";

/** The environment variable that selects the provider/pooling mode. */
export const DATABASE_POOLING_VARIABLE = "PONTE_DATABASE_POOLING";

/** The environment variable that points at the Aiven project CA PEM file. */
export const DATABASE_CA_CERT_PATH_VARIABLE = "PONTE_DATABASE_CA_CERT_PATH";

/**
 * Parses and validates the `PONTE_DATABASE_POOLING` selector.
 *
 * Absent or the empty string means the default (`neon-pooler`). Only the two
 * documented values are accepted; anything else fails closed.
 */
export function parseDatabasePoolingMode(
  environment: Record<string, string | undefined>,
): { ok: true; mode: DatabasePoolingMode } | { ok: false } {
  const value = environment[DATABASE_POOLING_VARIABLE];
  if (value === undefined || value === "") return { ok: true, mode: "neon-pooler" };
  if (value === "neon-pooler" || value === "aiven-direct") {
    return { ok: true, mode: value };
  }
  return { ok: false };
}

/** Aiven direct Service hostnames. */
const AIVENCLOUD_HOST_SUFFIX = ".aivencloud.com";

export type RuntimeDatabaseConfig = {
  /** Fully validated URL. Never returned to a client and never logged. */
  connectionString: string;
  /** Database hostname only; safe for an operator-facing startup log. */
  host: string;
  /** Port number from the URL (defaults to 5432 when absent). */
  port: number;
  /** True when the hostname carries the Neon `-pooler` suffix. */
  pooled: boolean;
  /** The active provider/pooling mode. */
  mode: DatabasePoolingMode;
  /** The database name from the URL pathname. */
  database: string;
  max: number;
  connectionTimeoutMillis: number;
  statementTimeoutMs: number;
  idleInTransactionTimeoutMs: number;
};

export type RuntimeDatabaseConfigFailure =
  | "DATABASE_URL_UNCONFIGURED"
  | "DATABASE_URL_INVALID"
  | "DATABASE_URL_SCHEME"
  | "DATABASE_URL_LOCAL_HOST"
  | "DATABASE_URL_FORBIDDEN_HOST"
  | "DATABASE_URL_NOT_POOLED"
  | "DATABASE_URL_PROVIDER_HOST_MISMATCH"
  | "DATABASE_URL_SSL_NOT_VERIFIED"
  | "DATABASE_URL_UNSUPPORTED_PARAMETER"
  | "DATABASE_URL_POOLING_MODE_INVALID"
  | "DATABASE_URL_CA_REQUIRED"
  | "DATABASE_URL_CA_INVALID";

export type RuntimeDatabaseConfigResult =
  | { ok: true; config: RuntimeDatabaseConfig }
  | { ok: false; reason: RuntimeDatabaseConfigFailure };

/**
 * z.url() with a fixed scheme. Its hostname regex is used below only as a
 * structural check; the policy checks in `parseRuntimeDatabaseUrl` run first
 * so a loopback URL reports `DATABASE_URL_LOCAL_HOST`, not a generic parse
 * error.
 */
const postgresUrlSchema = z.url({ protocol: /^postgres(?:ql)?$/ });

function isLocalHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  if ((localHostnames as readonly string[]).includes(normalized)) return true;
  // IPv4 loopback 127.0.0.0/8 and IPv6 loopback inside brackets.
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized);
}

/**
 * Validates a runtime database URL. Checks run in a fixed order, so every
 * failure maps to exactly one stable reason code and the reason text never
 * quotes the input.
 *
 * The `mode` option selects the provider/pooling policy:
 * - `neon-pooler`: requires the `-pooler.` hostname suffix (existing behaviour).
 * - `aiven-direct`: requires an `.aivencloud.com` hostname, drops the
 *   `-pooler.` requirement, keeps all other checks identical.
 */
export function parseRuntimeDatabaseUrl(
  environment: Record<string, string | undefined>,
  options: { requirePooled: boolean; mode: DatabasePoolingMode },
): RuntimeDatabaseConfigResult {
  const value = environment.DATABASE_URL;
  // Reject surrounding whitespace explicitly: a trailing newline is a common
  // copy/paste failure, and `new URL` would silently trim it.
  if (!value || value.trim() !== value) {
    return { ok: false, reason: "DATABASE_URL_UNCONFIGURED" };
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, reason: "DATABASE_URL_INVALID" };
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    return { ok: false, reason: "DATABASE_URL_SCHEME" };
  }

  const hostname = parsed.hostname;
  if (!hostname) return { ok: false, reason: "DATABASE_URL_INVALID" };
  if (isLocalHostname(hostname)) {
    return { ok: false, reason: "DATABASE_URL_LOCAL_HOST" };
  }
  const normalizedHost = hostname.toLowerCase();
  if (forbiddenHostSuffixes.some((suffix) => normalizedHost.endsWith(suffix))) {
    return { ok: false, reason: "DATABASE_URL_FORBIDDEN_HOST" };
  }

  const pooled = /-pooler\./i.test(hostname);

  // Provider-specific hostname checks.
  if (options.mode === "neon-pooler") {
    if (options.requirePooled && !pooled) {
      return { ok: false, reason: "DATABASE_URL_NOT_POOLED" };
    }
  } else if (options.mode === "aiven-direct") {
    if (!normalizedHost.endsWith(AIVENCLOUD_HOST_SUFFIX)) {
      return { ok: false, reason: "DATABASE_URL_PROVIDER_HOST_MISMATCH" };
    }
    // Aiven has no pooler; a `-pooler.` hostname in aiven-direct mode is
    // inconsistent and must fail closed.
    if (pooled) {
      return { ok: false, reason: "DATABASE_URL_PROVIDER_HOST_MISMATCH" };
    }
  }

  for (const [name, parameterValue] of parsed.searchParams) {
    if (!(allowedQueryParameters as readonly string[]).includes(name)) {
      return { ok: false, reason: "DATABASE_URL_UNSUPPORTED_PARAMETER" };
    }
    if (
      name === "sslmode" &&
      !(allowedSslModes as readonly string[]).includes(parameterValue)
    ) {
      return { ok: false, reason: "DATABASE_URL_SSL_NOT_VERIFIED" };
    }
  }

  // After the policy checks, confirm the string is still structurally a
  // PostgreSQL URL with an embedded role, password, and database name.
  if (!postgresUrlSchema.safeParse(value).success) {
    return { ok: false, reason: "DATABASE_URL_INVALID" };
  }
  if (!parsed.username || !parsed.password) {
    return { ok: false, reason: "DATABASE_URL_INVALID" };
  }
  // `pathname` holds the database name; an empty path would connect to a
  // database named after the role.
  const database = parsed.pathname.replace(/^\//, "");
  if (database.length === 0) {
    return { ok: false, reason: "DATABASE_URL_INVALID" };
  }
  if (parsed.hash) return { ok: false, reason: "DATABASE_URL_INVALID" };

  const port = parsed.port ? Number(parsed.port) : 5432;

  return {
    ok: true,
    config: {
      connectionString: value,
      host: hostname,
      port,
      pooled,
      mode: options.mode,
      database,
      max: RUNTIME_POOL_MAX,
      connectionTimeoutMillis: RUNTIME_CONNECTION_TIMEOUT_MS,
      statementTimeoutMs: RUNTIME_STATEMENT_TIMEOUT_MS,
      idleInTransactionTimeoutMs: RUNTIME_IDLE_IN_TRANSACTION_TIMEOUT_MS,
    },
  };
}

/**
 * True when the URL carries `sslmode=verify-full`. Exposed so the transport
 * layer can assert that explicit TLS options and the URL agree.
 */
export function declaresVerifiedTls(connectionString: string): boolean {
  try {
    const parsed = new URL(connectionString);
    return parsed.searchParams.getAll("sslmode").includes("verify-full");
  } catch {
    return false;
  }
}

/**
 * Validates that a PEM string is structurally plausible.
 *
 * A valid PEM certificate file contains at least one `-----BEGIN
 * CERTIFICATE-----` block followed by `-----END CERTIFICATE-----`. Empty
 * files, whitespace-only files, and files without a complete PEM block are
 * rejected. This is a structural check, not a cryptographic validation —
 * the actual chain verification happens at TLS handshake time via
 * `rejectUnauthorized: true`.
 */
export function isValidPemCertificate(pem: string): boolean {
  return /-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/.test(
    pem,
  );
}

/**
 * Loads the Aiven project CA certificate from the filesystem path given by
 * `PONTE_DATABASE_CA_CERT_PATH`.
 *
 * In `aiven-direct` mode the CA is **mandatory**: the path must be
 * configured, the file must exist and be readable, and the PEM content must
 * be nonempty and structurally plausible. Any missing prerequisite fails
 * closed — no system-root fallback is accepted as a substitute for the
 * required Aiven project CA.
 *
 * In `neon-pooler` mode the CA is optional (Neon uses system roots by
 * default), and an absent path returns `{}` without error.
 */
export function loadDatabaseCaCertificate(
  environment: Record<string, string | undefined>,
  required: boolean = false,
):
  | { ok: true; ca?: string }
  | { ok: false; reason: "DATABASE_URL_CA_REQUIRED" | "DATABASE_URL_CA_INVALID" } {
  const caPath = environment[DATABASE_CA_CERT_PATH_VARIABLE];

  if (!caPath) {
    if (required) return { ok: false, reason: "DATABASE_URL_CA_REQUIRED" };
    return { ok: true };
  }

  let content: string;
  try {
    content = readFileSync(caPath, "utf8");
  } catch {
    return { ok: false, reason: "DATABASE_URL_CA_INVALID" };
  }

  if (content.trim().length === 0) {
    return { ok: false, reason: "DATABASE_URL_CA_INVALID" };
  }

  if (!isValidPemCertificate(content)) {
    return { ok: false, reason: "DATABASE_URL_CA_INVALID" };
  }

  return { ok: true, ca: content };
}

/**
 * Complete `pg` options for the runtime pool.
 *
 * For `neon-pooler` mode the Pool is built from `connectionString` with an
 * explicit `ssl: { rejectUnauthorized: true }` object. This is the existing
 * Neon behaviour, preserved unchanged.
 *
 * For `aiven-direct` mode the Pool is built from **explicit parameters** with
 * **no `connectionString` key**. `pg`'s `ConnectionParameters` does
 * `Object.assign({}, config, parse(config.connectionString))`, which would let
 * URL query-string SSL parameters silently override the approved SSL
 * configuration. Returning individual parameters instead ensures no URL
 * parameter can bypass the TLS policy.
 *
 * In both modes `ssl.rejectUnauthorized: true` is passed explicitly because
 * `pg`'s `ssl: true` only *requests* TLS — it does not verify the chain — and
 * because an explicit object keeps verification in force even if a future
 * `pg` release changes what `sslmode` means.
 */
export function runtimePoolOptions(
  config: RuntimeDatabaseConfig,
  ca?: string,
): {
  connectionString: string;
  ssl: { rejectUnauthorized: true; ca?: string };
  max: number;
  connectionTimeoutMillis: number;
  statement_timeout: number;
  idle_in_transaction_session_timeout: number;
  application_name: string;
  allowExitOnIdle: false;
} | {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  ssl: { rejectUnauthorized: true; ca?: string };
  max: number;
  connectionTimeoutMillis: number;
  statement_timeout: number;
  idle_in_transaction_session_timeout: number;
  application_name: string;
  allowExitOnIdle: false;
} {
  const ssl =
    ca !== undefined
      ? { rejectUnauthorized: true as const, ca }
      : { rejectUnauthorized: true as const };

  const base = {
    ssl,
    max: config.max,
    connectionTimeoutMillis: config.connectionTimeoutMillis,
    statement_timeout: config.statementTimeoutMs,
    idle_in_transaction_session_timeout: config.idleInTransactionTimeoutMs,
    application_name: "ponte-web",
    allowExitOnIdle: false as const,
  };

  if (config.mode === "neon-pooler") {
    return { ...base, connectionString: config.connectionString };
  }

  // Aiven direct: explicit parameters, no connectionString.
  // Use pg-connection-string's parser to correctly decode percent-encoded
  // credentials. The WHATWG URL API's username/password properties do NOT
  // decode percent-encoded characters. pg's Object.assign({}, config,
  // parse(connectionString)) would let URL query parameters override the
  // ssl object, so connectionString is deliberately absent.
  const conn = parseConnectionString(config.connectionString) as {
    user?: string;
    password?: string;
  };
  return {
    ...base,
    host: config.host,
    port: config.port,
    user: conn.user ?? "",
    password: conn.password ?? "",
    database: config.database,
  };
}

/**
 * One sentence per failure, safe to print in a deploy log.
 */
export const runtimeDatabaseConfigFailureText: Record<
  RuntimeDatabaseConfigFailure,
  string
> = {
  DATABASE_URL_UNCONFIGURED:
    "DATABASE_URL is not set on this service, or has leading/trailing whitespace.",
  DATABASE_URL_INVALID:
    "DATABASE_URL is not a valid PostgreSQL URL with a role, password, and database name.",
  DATABASE_URL_SCHEME:
    "DATABASE_URL must use the postgres:// or postgresql:// scheme.",
  DATABASE_URL_LOCAL_HOST:
    "DATABASE_URL points at a loopback or wildcard address; the hosted runtime requires a hosted database.",
  DATABASE_URL_FORBIDDEN_HOST:
    "DATABASE_URL points at an internal or local-only hostname.",
  DATABASE_URL_NOT_POOLED:
    "DATABASE_URL must use the Neon pooled (-pooler) endpoint for the web service.",
  DATABASE_URL_PROVIDER_HOST_MISMATCH:
    "DATABASE_URL hostname does not match the selected provider/pooling mode. Aiven direct mode requires an .aivencloud.com hostname.",
  DATABASE_URL_SSL_NOT_VERIFIED:
    "DATABASE_URL must use sslmode=verify-full. Remove sslmode, or change require/prefer/verify-ca/no-verify to verify-full.",
  DATABASE_URL_UNSUPPORTED_PARAMETER:
    "DATABASE_URL carries a query parameter the runtime does not support. Keep only sslmode=verify-full and channel_binding.",
  DATABASE_URL_POOLING_MODE_INVALID:
    "PONTE_DATABASE_POOLING must be either 'neon-pooler' or 'aiven-direct'.",
  DATABASE_URL_CA_REQUIRED:
    "PONTE_DATABASE_CA_CERT_PATH must be set when PONTE_DATABASE_POOLING=aiven-direct. Point it at the Aiven project CA PEM file.",
  DATABASE_URL_CA_INVALID:
    "The Aiven project CA certificate file at PONTE_DATABASE_CA_CERT_PATH is missing, unreadable, empty, or not a valid PEM certificate.",
};
