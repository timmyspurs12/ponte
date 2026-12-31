import { readFileSync } from "node:fs";
import { parse as parseConnectionString } from "pg-connection-string";

/**
 * Administrative (direct-endpoint) database transport.
 *
 * Migrations and one-time bootstraps run from GitHub Actions, never from the
 * Render web service, and they connect through a **direct** (non-pooled)
 * endpoint:
 *
 * - Neon recommends direct connections for schema migrations and admin tasks.
 *   PgBouncer in transaction mode cannot host a migration that keeps one
 *   session open across many statements.
 * - A direct connection is also the only way an operator can see a truthful
 *   server version and `max_connections` value without pooler rewriting.
 * - Aiven's direct PostgreSQL Service URI (`pg-<project>.aivencloud.com`) is
 *   already direct — there is no PgBouncer — so the same transport policy
 *   applies. The `-pooler` suffix check is relaxed in Aiven direct mode.
 *
 * Deliberately *not* marked `server-only`: the migration and bootstrap CLIs
 * import it under plain Node in GitHub Actions, where that package throws.
 * It reads no `process.env`, imports no driver, and is inert on import, so it
 * is safe to load in any process.
 *
 * This module is deliberately separate from `database-config.ts`: the runtime
 * policy *refuses* non-pooled hosts (that is the point for Neon), and the
 * administrative policy *requires* a hosted, non-loopback host and rejects
 * the `-pooler` suffix in Neon mode so an operator cannot silently run DDL
 * through the pooler. Both require TLS verification. In Aiven direct mode,
 * the `-pooler` check is replaced by the `.aivencloud.com` hostname check.
 * Neither ever logs or returns an error detail.
 */

import type { DatabasePoolingMode } from "./database-config";

export type AdminDatabaseTransport = {
  connectionString: string;
  /** Hostname only; safe for an operator log line. */
  host: string;
  /** Port from the URL (defaults to 5432). */
  port: number;
  /** The database name from the URL pathname. */
  database: string;
  ssl: { rejectUnauthorized: true; ca?: string };
  /** Administrative work runs one statement at a time, by design. */
  max: 1;
  /**
   * Long enough for `CREATE INDEX` or a table rewrite on the smallest Neon
   * compute; the workflow itself enforces a shorter job-level ceiling.
   */
  statement_timeout: number;
  application_name: string;
};

export type AdminDatabaseFailure =
  | "ADMIN_DATABASE_URL_UNCONFIGURED"
  | "ADMIN_DATABASE_URL_INVALID"
  | "ADMIN_DATABASE_URL_PARSE_FAILED"
  | "ADMIN_DATABASE_URL_SCHEME_INVALID"
  | "ADMIN_DATABASE_URL_HOSTNAME_MISSING"
  | "ADMIN_DATABASE_URL_USERNAME_MISSING"
  | "ADMIN_DATABASE_URL_PASSWORD_MISSING"
  | "ADMIN_DATABASE_URL_DATABASE_MISSING"
  | "ADMIN_DATABASE_URL_FRAGMENT_PRESENT"
  | "ADMIN_DATABASE_URL_ENCODING_INVALID"
  | "ADMIN_DATABASE_URL_LOCAL_HOST"
  | "ADMIN_DATABASE_URL_FORBIDDEN_HOST"
  | "ADMIN_DATABASE_URL_IS_POOLED"
  | "ADMIN_DATABASE_URL_PROVIDER_HOST_MISMATCH"
  | "ADMIN_DATABASE_URL_SSL_NOT_VERIFIED"
  | "ADMIN_DATABASE_URL_UNSUPPORTED_PARAMETER"
  | "ADMIN_DATABASE_URL_CA_LOAD_FAILED";

const localHostnames = [
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  "0.0.0.0",
] as const;
const forbiddenHostSuffixes = [".internal", ".local", ".localhost"] as const;
const allowedQueryParameters = ["sslmode", "channel_binding"] as const;
const AIVENCLOUD_HOST_SUFFIX = ".aivencloud.com";

export const ADMIN_STATEMENT_TIMEOUT_MS = 120_000;

type DriverConnectionParameters = {
  user?: string;
  password?: string;
};

/**
 * WHATWG URL accepts and normalises some raw userinfo characters, while the
 * PostgreSQL driver expects them to be percent-encoded. Inspect only the raw
 * userinfo shape; never include any of its contents in an error or log.
 */
function hasInvalidUserinfoEncoding(connectionString: string): boolean {
  const schemeEnd = connectionString.indexOf("://");
  if (schemeEnd < 0) return false;

  const authorityStart = schemeEnd + 3;
  const authorityTail = connectionString.slice(authorityStart);
  const authorityEnd = authorityTail.search(/[/?#]/);
  if (authorityEnd < 0) return false;

  const authority = authorityTail.slice(0, authorityEnd);
  const at = authority.lastIndexOf("@");
  if (at < 0) return false;
  const userinfo = authority.slice(0, at);

  // A second raw @ is part of the userinfo, not the host delimiter. Raw
  // whitespace and IP-literal delimiters are not valid unencoded userinfo.
  if (userinfo.includes("@") || /[\s\[\]]/.test(userinfo)) return true;

  // The first colon separates username and password. Any later raw colon must
  // be percent-encoded in the password (or username).
  const firstColon = userinfo.indexOf(":");
  const password = firstColon < 0 ? "" : userinfo.slice(firstColon + 1);
  if (password.includes(":")) return true;

  // A malformed percent escape can otherwise fail only inside the driver's
  // decodeURIComponent call, after validation has appeared to succeed.
  return /%(?![0-9a-fA-F]{2})/.test(userinfo);
}

function decodeUrlComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/**
 * Confirm that the driver parser and WHATWG URL agree on the decoded username
 * and password. The caller has already rejected unsupported query parameters,
 * so this parser cannot read driver-supplied certificate files.
 */
function driverCredentialsMatchUrl(
  connectionString: string,
  parsed: URL,
): boolean {
  if (hasInvalidUserinfoEncoding(connectionString)) return false;

  let driver: DriverConnectionParameters;
  try {
    driver = parseConnectionString(connectionString) as DriverConnectionParameters;
  } catch {
    return false;
  }

  const username = decodeUrlComponent(parsed.username);
  const password = decodeUrlComponent(parsed.password);
  return (
    username !== null &&
    password !== null &&
    driver.user === username &&
    driver.password === password
  );
}

/**
 * The administrative URL is supplied by a GitHub Actions secret and is never
 * exposed to the Render service. Passing the value in explicitly (instead of
 * reading `process.env` here) keeps the rule visible at each call site.
 *
 * The `mode` parameter selects the provider/pooling policy:
 * - `neon-pooler`: rejects the `-pooler.` suffix (existing Neon behaviour).
 * - `aiven-direct`: requires an `.aivencloud.com` hostname.
 */
export function adminDatabaseTransport(
  connectionString: string | undefined,
  mode: DatabasePoolingMode = "neon-pooler",
  ca?: string,
):
  | { ok: true; transport: AdminDatabaseTransport }
  | { ok: false; failure: AdminDatabaseFailure } {
  if (!connectionString || connectionString.trim() !== connectionString) {
    return { ok: false, failure: "ADMIN_DATABASE_URL_UNCONFIGURED" };
  }

  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    return { ok: false, failure: "ADMIN_DATABASE_URL_PARSE_FAILED" };
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    return { ok: false, failure: "ADMIN_DATABASE_URL_SCHEME_INVALID" };
  }

  const hostname = parsed.hostname;
  const normalizedHost = hostname.toLowerCase();
  if (!hostname) {
    return { ok: false, failure: "ADMIN_DATABASE_URL_HOSTNAME_MISSING" };
  }
  if (
    (localHostnames as readonly string[]).includes(normalizedHost) ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalizedHost)
  ) {
    return { ok: false, failure: "ADMIN_DATABASE_URL_LOCAL_HOST" };
  }
  if (forbiddenHostSuffixes.some((suffix) => normalizedHost.endsWith(suffix))) {
    return { ok: false, failure: "ADMIN_DATABASE_URL_FORBIDDEN_HOST" };
  }

  // Provider-specific hostname checks.
  if (mode === "neon-pooler") {
    // An administrative connection through PgBouncer would run DDL in
    // transaction pooling, which is exactly the unsupported combination Neon
    // warns about. Reject it instead of relying on operator discipline.
    if (/-pooler\./i.test(hostname)) {
      return { ok: false, failure: "ADMIN_DATABASE_URL_IS_POOLED" };
    }
  } else if (mode === "aiven-direct") {
    if (!normalizedHost.endsWith(AIVENCLOUD_HOST_SUFFIX)) {
      return { ok: false, failure: "ADMIN_DATABASE_URL_PROVIDER_HOST_MISMATCH" };
    }
    if (/-pooler\./i.test(hostname)) {
      return { ok: false, failure: "ADMIN_DATABASE_URL_PROVIDER_HOST_MISMATCH" };
    }
  }

  for (const [name, parameterValue] of parsed.searchParams) {
    if (!(allowedQueryParameters as readonly string[]).includes(name)) {
      return { ok: false, failure: "ADMIN_DATABASE_URL_UNSUPPORTED_PARAMETER" };
    }
    if (name === "sslmode" && parameterValue !== "verify-full") {
      return { ok: false, failure: "ADMIN_DATABASE_URL_SSL_NOT_VERIFIED" };
    }
  }

  // Aiven's direct URL must explicitly declare the required SSL mode. Neon
  // retains its existing behaviour: the explicit Pool SSL object supplies
  // certificate verification even when the URL omits the query parameter.
  if (mode === "aiven-direct") {
    const sslModes = parsed.searchParams.getAll("sslmode");
    if (sslModes.length !== 1 || sslModes[0] !== "verify-full") {
      return { ok: false, failure: "ADMIN_DATABASE_URL_SSL_NOT_VERIFIED" };
    }
  }

  if (!parsed.username) {
    return { ok: false, failure: "ADMIN_DATABASE_URL_USERNAME_MISSING" };
  }
  if (!parsed.password) {
    return { ok: false, failure: "ADMIN_DATABASE_URL_PASSWORD_MISSING" };
  }
  const database = parsed.pathname.replace(/^\//, "");
  if (database.length === 0) {
    return { ok: false, failure: "ADMIN_DATABASE_URL_DATABASE_MISSING" };
  }
  if (parsed.hash) {
    return { ok: false, failure: "ADMIN_DATABASE_URL_FRAGMENT_PRESENT" };
  }
  if (!driverCredentialsMatchUrl(connectionString, parsed)) {
    return { ok: false, failure: "ADMIN_DATABASE_URL_ENCODING_INVALID" };
  }

  const port = parsed.port ? Number(parsed.port) : 5432;

  // The transport keeps `connectionString` for backward compatibility with the
  // Neon path (the Pool is built from connectionString + ssl). For Aiven
  // direct mode, the caller uses the explicit fields (host, port, user,
  // password, database, ssl) and does NOT pass connectionString to the Pool,
  // so no URL parameter can override the SSL configuration.
  return {
    ok: true,
    transport: {
      connectionString,
      host: hostname,
      port,
      database,
      ssl:
        ca !== undefined
          ? { rejectUnauthorized: true, ca }
          : { rejectUnauthorized: true },
      max: 1,
      statement_timeout: ADMIN_STATEMENT_TIMEOUT_MS,
      application_name: "ponte-admin",
    },
  };
}

/**
 * Loads the Aiven project CA certificate for administrative transport.
 *
 * When `required` is true, the path must be configured, the file must
 * exist and be readable, and the PEM must be nonempty and structurally
 * plausible. Any missing prerequisite fails closed — no system-root
 * fallback. When `required` is false (neon-pooler mode), an absent path
 * returns `{ ok: true }` without error.
 */
export function loadAdminCaCertificate(
  caPath: string | undefined,
  required: boolean = false,
): { ok: true; ca?: string } | { ok: false; failure: "ADMIN_DATABASE_URL_CA_LOAD_FAILED" } {
  if (!caPath) {
    if (required) return { ok: false, failure: "ADMIN_DATABASE_URL_CA_LOAD_FAILED" };
    return { ok: true };
  }
  try {
    const content = readFileSync(caPath, "utf8");
    if (content.trim().length === 0) {
      return { ok: false, failure: "ADMIN_DATABASE_URL_CA_LOAD_FAILED" };
    }
    if (!/-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/.test(content)) {
      return { ok: false, failure: "ADMIN_DATABASE_URL_CA_LOAD_FAILED" };
    }
    return { ok: true, ca: content };
  } catch {
    return { ok: false, failure: "ADMIN_DATABASE_URL_CA_LOAD_FAILED" };
  }
}

/** One sentence per failure, safe to print in a workflow log. */
export const adminDatabaseFailureText: Record<AdminDatabaseFailure, string> = {
  ADMIN_DATABASE_URL_UNCONFIGURED:
    "The administrative database URL secret is not set, or has leading/trailing whitespace.",
  ADMIN_DATABASE_URL_INVALID:
    "The administrative database URL is not a valid PostgreSQL URL with a role, password, and database name.",
  ADMIN_DATABASE_URL_PARSE_FAILED:
    "The administrative database URL could not be parsed as a URL.",
  ADMIN_DATABASE_URL_SCHEME_INVALID:
    "The administrative database URL must use postgres:// or postgresql://.",
  ADMIN_DATABASE_URL_HOSTNAME_MISSING:
    "The administrative database URL must include a hostname.",
  ADMIN_DATABASE_URL_USERNAME_MISSING:
    "The administrative database URL must include a username.",
  ADMIN_DATABASE_URL_PASSWORD_MISSING:
    "The administrative database URL must include a password.",
  ADMIN_DATABASE_URL_DATABASE_MISSING:
    "The administrative database URL must include a database name.",
  ADMIN_DATABASE_URL_FRAGMENT_PRESENT:
    "The administrative database URL must not include a fragment.",
  ADMIN_DATABASE_URL_ENCODING_INVALID:
    "The administrative database URL username or password must use valid percent-encoding for reserved characters.",
  ADMIN_DATABASE_URL_LOCAL_HOST:
    "The administrative database URL points at a loopback or wildcard address.",
  ADMIN_DATABASE_URL_FORBIDDEN_HOST:
    "The administrative database URL points at an internal or local-only hostname.",
  ADMIN_DATABASE_URL_IS_POOLED:
    "The administrative database URL uses the pooled (-pooler) host. Administrative work must use the direct endpoint.",
  ADMIN_DATABASE_URL_PROVIDER_HOST_MISMATCH:
    "The administrative database URL hostname does not match the selected provider/pooling mode. Aiven direct mode requires an .aivencloud.com hostname.",
  ADMIN_DATABASE_URL_SSL_NOT_VERIFIED:
    "The administrative database URL must use sslmode=verify-full.",
  ADMIN_DATABASE_URL_UNSUPPORTED_PARAMETER:
    "The administrative database URL carries a query parameter the admin transport does not support.",
  ADMIN_DATABASE_URL_CA_LOAD_FAILED:
    "The Aiven project CA certificate file could not be read from the configured path.",
};
