/**
 * Shared fail-closed administrative transport helper.
 *
 * Every administrative database connection (migrations, provisioning, seed,
 * bootstrap, and manual workflow operations) must pass through this module.
 * It classifies the target database by its **endpoint shape** (hostname, port,
 * database name) and the explicit administrative credential variable, not by
 * environment flags that could be omitted.
 *
 * Three host classes:
 *
 * 1. **CI test** — the GitHub Actions PostgreSQL service container. Requires
 *    `GITHUB_ACTIONS=true`, `PONTE_TEST_DATABASE=1`, and the exact recognised
 *    CI hostname, port, and database. Without all three conditions, a CI
 *    endpoint fails closed through strict transport validation.
 *
 * 2. **Local development** — the embedded PostgreSQL started by
 *    `scripts/local-postgres.ts`. Requires `NODE_ENV` in
 *    {development, test}, `PONTE_DEV_AUTH=1`, and the exact recognised local
 *    dev endpoint profile. Arbitrary loopback URLs do NOT match this profile.
 *
 * 3. **Remote** — everything else. Always requires strict `adminDatabaseTransport`
 *    validation, regardless of `NODE_ENV`, `RENDER`, or any other optional
 *    environment flag. A production Aiven URL can never reach a raw Pool
 *    through an omitted environment variable.
 *
 * Credential selection:
 *
 * - `PONTE_ADMIN_DATABASE_URL` is the explicit administrative connection
 *   variable. Missing, empty, and whitespace-only values retain their unset
 *   semantics. A non-empty URL without surrounding whitespace is used directly;
 *   leading or trailing whitespace around a non-empty URL fails closed with a
 *   distinct error instead of falling back.
 * - When `PONTE_ADMIN_DATABASE_URL` is missing, empty, or whitespace-only, the
 *   helper falls back to `DATABASE_URL` **only** for recognised local dev or CI
 *   test profiles. A remote `DATABASE_URL` never falls back — it fails closed.
 *
 * Deliberately *not* marked `server-only`: this module is imported by CLI
 * scripts that run under plain Node in GitHub Actions.
 */

import { parse as parseConnectionString } from "pg-connection-string";
import {
  adminDatabaseFailureText,
  adminDatabaseTransport,
  type AdminDatabaseFailure,
  type AdminDatabaseTransport,
} from "../src/server/admin-database";
import {
  parseDatabasePoolingMode,
  loadDatabaseCaCertificate,
  type DatabasePoolingMode,
} from "../src/server/database-config";

/** The explicit administrative connection variable. */
export const ADMIN_DATABASE_URL_VARIABLE = "PONTE_ADMIN_DATABASE_URL";

/** The CI test-environment declaration flag. */
export const TEST_DATABASE_VARIABLE = "PONTE_TEST_DATABASE";

/** GitHub Actions sets this to "true" inside every job. */
export const GITHUB_ACTIONS_VARIABLE = "GITHUB_ACTIONS";

/** Recognised CI service container endpoints. */
const CI_HOSTNAMES = new Set(["localhost", "127.0.0.1"]);
const CI_PORTS = new Set([5432, 5433]);
const CI_DATABASES = new Set(["ponte_test", "ponte_isolated"]);

/** Recognised local development endpoint (from `scripts/local-postgres.ts`). */
const LOCAL_DEV_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);
const LOCAL_DEV_PORT = 54329;
const LOCAL_DEV_DATABASE = "ponte";

export type AdminTransportProfile = "ci-test" | "local-dev" | "remote";

export type AdminTransportFailure =
  | "ADMIN_DATABASE_URL_UNCONFIGURED"
  | "ADMIN_DATABASE_URL_WHITESPACE"
  | "ADMIN_DATABASE_URL_INVALID"
  | "ADMIN_DATABASE_URL_CA_LOAD_FAILED"
  | "ADMIN_DATABASE_URL_ENDPOINT_MISMATCH"
  | "ADMIN_DATABASE_POOLING_MODE_INVALID"
  | AdminDatabaseFailure;

export type AdminTransportConfig = Omit<AdminDatabaseTransport, "ssl"> & {
  /** SSL is omitted for disposable local/CI endpoints that do not use TLS. */
  ssl?: AdminDatabaseTransport["ssl"];
};

export type AdminTransportResult =
  | {
      ok: true;
      transport: AdminTransportConfig;
      profile: AdminTransportProfile;
    }
  | { ok: false; failure: AdminTransportFailure };

/**
 * Classifies an endpoint by its (hostname, port, database) shape.
 *
 * The classification is deterministic and ordered: CI test is checked first,
 * then local dev, then remote. This order means a CI endpoint with the test
 * flag matches CI; without the flag it falls through to remote (and strict
 * validation rejects it because CI URLs have no TLS).
 */
export function classifyAdminEndpoint(
  connectionString: string,
  environment: Record<string, string | undefined>,
): AdminTransportProfile {
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    return "remote";
  }

  const hostname = parsed.hostname;
  const port = parsed.port ? Number(parsed.port) : 5432;
  const database = parsed.pathname.replace(/^\//, "");

  // CI test profile: exact CI hostname, port, and database, plus the two
  // explicit flags. All three conditions must hold.
  if (
    CI_HOSTNAMES.has(hostname) &&
    CI_PORTS.has(port) &&
    CI_DATABASES.has(database) &&
    environment[GITHUB_ACTIONS_VARIABLE] === "true" &&
    environment[TEST_DATABASE_VARIABLE] === "1"
  ) {
    return "ci-test";
  }

  // Local dev profile: exact local dev endpoint, plus development markers.
  if (
    LOCAL_DEV_HOSTNAMES.has(hostname) &&
    port === LOCAL_DEV_PORT &&
    database === LOCAL_DEV_DATABASE &&
    (environment.NODE_ENV === "development" ||
      environment.NODE_ENV === "test") &&
    environment.PONTE_DEV_AUTH === "1"
  ) {
    return "local-dev";
  }

  // Anything else — including CI endpoints without the flags, arbitrary
  // loopback URLs, and all remote hosts — is classified as remote.
  return "remote";
}

const driverParserSafeQueryParameters = new Set(["sslmode", "channel_binding"]);

/**
 * pg-connection-string reads files for sslcert, sslkey, and sslrootcert.
 * Endpoint matching must only invoke it after the URL query has been confined
 * to the application's non-file-loading allowlist.
 */
function canUseDriverParser(connectionString: string): boolean {
  try {
    const parsed = new URL(connectionString);
    return Array.from(parsed.searchParams.keys()).every((name) =>
      driverParserSafeQueryParameters.has(name),
    );
  } catch {
    return false;
  }
}

/**
 * Canonicalises a username from a PostgreSQL connection string using the
 * same parser (`pg-connection-string`) that the Pool builder uses.
 *
 * The WHATWG `URL.username` property does **not** percent-decode, so
 * `ponte%5Fapp` and `ponte_app` would appear as different raw strings even
 * though they are the same username. Canonicalising through the parser
 * ensures the matching check and the Pool builder agree on the identity.
 *
 * Returns `null` when the username cannot be determined (malformed URL,
 * missing or empty user, or a query that could make the parser read a file)
 * — the caller must treat that as a mismatch.
 */
export function canonicaliseUsername(connectionString: string): string | null {
  if (!canUseDriverParser(connectionString)) return null;
  try {
    const parsed = parseConnectionString(connectionString) as {
      user?: string;
    };
    const user = parsed.user;
    if (!user || user.trim().length === 0) return null;
    return user;
  } catch {
    return null;
  }
}

/**
 * Provider-specific runtime/admin endpoint matching.
 *
 * In `aiven-direct` mode, the runtime (`DATABASE_URL`) and administrative
 * (`PONTE_ADMIN_DATABASE_URL`) connections must point at the **same Aiven
 * service**: matching hostname, port, and database name, with **distinct
 * usernames**. A mismatch — or a missing runtime endpoint — is rejected
 * before any Pool is created.
 *
 * Usernames are compared after canonicalisation through `pg-connection-string`
 * so that percent-encoded characters (e.g. `ponte%5Fapp`) are decoded and
 * compared correctly. Malformed credentials fail closed.
 *
 * In `neon-pooler` mode, the existing pooled-runtime/direct-admin
 * relationship is preserved — the runtime uses the `-pooler` endpoint and
 * the admin uses the direct endpoint. These have different hostnames, which
 * is expected and valid. No exact hostname or port equality is required.
 *
 * Returns `null` when the check passes, or a failure reason when it does
 * not.
 */
export function checkRuntimeAdminMatch(
  adminConnectionString: string,
  runtimeConnectionString: string | undefined,
  mode: DatabasePoolingMode,
): AdminTransportFailure | null {
  if (mode !== "aiven-direct") return null;

  // In aiven-direct mode the runtime endpoint is a mandatory prerequisite
  // for the matching check. A missing runtime URL means the admin URL cannot
  // be validated against the deployed service — fail closed rather than
  // silently skipping the check.
  if (!runtimeConnectionString) {
    return "ADMIN_DATABASE_URL_ENDPOINT_MISMATCH";
  }

  let adminUrl: URL;
  try {
    adminUrl = new URL(adminConnectionString);
  } catch {
    return "ADMIN_DATABASE_URL_PARSE_FAILED";
  }

  let runtimeUrl: URL;
  try {
    runtimeUrl = new URL(runtimeConnectionString);
  } catch {
    // A malformed runtime URL cannot establish an endpoint match. This is a
    // matching failure, not a claim about the administrative URL's syntax.
    return "ADMIN_DATABASE_URL_ENDPOINT_MISMATCH";
  }

  if (adminUrl.hostname !== runtimeUrl.hostname) {
    return "ADMIN_DATABASE_URL_ENDPOINT_MISMATCH";
  }
  const adminPort = adminUrl.port ? Number(adminUrl.port) : 5432;
  const runtimePort = runtimeUrl.port ? Number(runtimeUrl.port) : 5432;
  if (adminPort !== runtimePort) {
    return "ADMIN_DATABASE_URL_ENDPOINT_MISMATCH";
  }
  const adminDb = adminUrl.pathname.replace(/^\//, "");
  const runtimeDb = runtimeUrl.pathname.replace(/^\//, "");
  if (adminDb !== runtimeDb) {
    return "ADMIN_DATABASE_URL_ENDPOINT_MISMATCH";
  }

  // Compare canonicalised (percent-decoded) usernames. Malformed or missing
  // credentials on either side fail closed.
  const adminUser = canonicaliseUsername(adminConnectionString);
  const runtimeUser = canonicaliseUsername(runtimeConnectionString);
  if (adminUser === null || runtimeUser === null) {
    return "ADMIN_DATABASE_URL_ENDPOINT_MISMATCH";
  }
  if (adminUser === runtimeUser) {
    return "ADMIN_DATABASE_URL_ENDPOINT_MISMATCH";
  }

  return null;
}

/**
 * Resolves the administrative connection string.
 *
 * Priority:
 * 1. `PONTE_ADMIN_DATABASE_URL` — the explicit administrative variable. A
 *    non-empty URL with leading or trailing whitespace is rejected and never
 *    falls through to `DATABASE_URL`. Missing, empty, and whitespace-only
 *    values retain their unset semantics.
 * 2. `DATABASE_URL` — only when the explicit variable is missing, empty, or
 *    whitespace-only, and only for recognised local dev or CI test profiles.
 * 3. Fail closed for remote endpoints when no explicit administrative URL is
 *    available.
 *
 * Returns the connection string or a failure. Never falls back to
 * `DATABASE_URL` for a remote endpoint or a padded explicit URL.
 */
export function resolveAdminConnectionString(
  environment: Record<string, string | undefined>,
):
  | { ok: true; connectionString: string }
  | { ok: false; failure: AdminTransportFailure } {
  const explicit = environment[ADMIN_DATABASE_URL_VARIABLE];
  if (explicit !== undefined && explicit.trim().length > 0) {
    if (explicit.trim() !== explicit) {
      return { ok: false, failure: "ADMIN_DATABASE_URL_WHITESPACE" };
    }
    return { ok: true, connectionString: explicit };
  }

  const fallback = environment.DATABASE_URL;
  if (fallback && fallback.trim() === fallback && fallback.length > 0) {
    const profile = classifyAdminEndpoint(fallback, environment);
    if (profile === "local-dev" || profile === "ci-test") {
      return { ok: true, connectionString: fallback };
    }
    // Remote DATABASE_URL: never silently fall back.
    return { ok: false, failure: "ADMIN_DATABASE_URL_UNCONFIGURED" };
  }

  return { ok: false, failure: "ADMIN_DATABASE_URL_UNCONFIGURED" };
}

/**
 * The main entry point: resolves the administrative connection string,
 * classifies the endpoint, and applies the appropriate transport.
 *
 * For `ci-test` and `local-dev` profiles, a raw Pool is permitted (the
 * endpoint is disposable and localhost-only). For `remote` profiles,
 * `adminDatabaseTransport` is applied with strict validation.
 *
 * The `PONTE_DATABASE_POOLING` selector determines the provider-specific
 * hostname checks inside `adminDatabaseTransport`.
 */
export function resolveAdminTransport(
  environment: Record<string, string | undefined>,
): AdminTransportResult {
  const resolved = resolveAdminConnectionString(environment);
  if (!resolved.ok) {
    return { ok: false, failure: resolved.failure };
  }
  const { connectionString } = resolved;

  const profile = classifyAdminEndpoint(connectionString, environment);

  if (profile === "ci-test" || profile === "local-dev") {
    // Recognised disposable endpoints: raw Pool permitted.
    // The Pool is built with max: 1 and the admin application_name.
    // SSL is omitted because these databases do not use TLS.
    const parsed = new URL(connectionString);
    return {
      ok: true,
      profile,
      transport: {
        connectionString,
        host: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 5432,
        database: parsed.pathname.replace(/^\//, ""),
        max: 1,
        statement_timeout: 120_000,
        application_name: "ponte-admin",
      },
    };
  }

  // Remote: strict adminDatabaseTransport validation. Validate the
  // administrative URL before runtime matching or CA loading so a structural
  // error cannot be masked by an endpoint mismatch or a missing CA file.
  const poolingMode = parseDatabasePoolingMode(environment);
  if (!poolingMode.ok) {
    return { ok: false, failure: "ADMIN_DATABASE_POOLING_MODE_INVALID" };
  }

  const validated = adminDatabaseTransport(connectionString, poolingMode.mode);
  if (!validated.ok) {
    return { ok: false, failure: validated.failure };
  }

  // Provider-specific runtime/admin endpoint matching.
  // In aiven-direct mode, the runtime and admin URLs must point at the
  // same Aiven service (matching host, port, database) with distinct
  // usernames. In neon-pooler mode, the pooled-runtime/direct-admin
  // relationship is preserved without requiring matching host or port.
  const matchFailure = checkRuntimeAdminMatch(
    connectionString,
    environment.DATABASE_URL,
    poolingMode.mode,
  );
  if (matchFailure) {
    return { ok: false, failure: matchFailure };
  }

  // The Aiven project CA is mandatory in aiven-direct mode. The path must
  // be configured, the file must exist and be readable, and the PEM must be
  // structurally valid. No system-root fallback.
  let ca: string | undefined;
  if (poolingMode.mode === "aiven-direct") {
    const caResult = loadDatabaseCaCertificate(environment, true);
    if (!caResult.ok) {
      return { ok: false, failure: "ADMIN_DATABASE_URL_CA_LOAD_FAILED" };
    }
    ca = caResult.ca;
  }

  return {
    ok: true,
    profile,
    transport: {
      ...validated.transport,
      ssl:
        ca === undefined
          ? validated.transport.ssl
          : { rejectUnauthorized: true, ca },
    },
  };
}

/**
 * Builds the Pool options from the resolved transport.
 *
 * For remote profiles with Aiven direct mode, the Pool is built from explicit
 * parameters (host, port, user, password, database, ssl) with **no
 * `connectionString` key**, so no URL parameter can override the SSL config.
 * For all other cases, `connectionString` is used (Neon pooled, local dev,
 * CI test — none of which carry TLS-bypassing query parameters).
 */
export function adminPoolOptions(
  transport: AdminTransportConfig,
): Record<string, unknown> {
  // For Aiven direct mode, the transport carries explicit fields and the
  // caller must not pass connectionString to the Pool.
  // We detect this by checking if the mode is aiven-direct via the
  // connectionString's hostname.
  const parsed = new URL(transport.connectionString);
  const isAivenDirect =
    parsed.hostname.toLowerCase().endsWith(".aivencloud.com") &&
    !/-pooler\./i.test(parsed.hostname);

  // SSL is only included when the transport carries it. Disposable local/CI
  // endpoints omit ssl because they do not use TLS.
  const ssl = transport.ssl ? transport.ssl : undefined;

  if (isAivenDirect) {
    // Use pg-connection-string's parser to correctly decode percent-encoded
    // credentials. The WHATWG URL API's username/password properties do NOT
    // decode percent-encoded characters.
    const conn = parseConnectionString(transport.connectionString) as {
      user?: string;
      password?: string;
    };
    return {
      host: transport.host,
      port: transport.port,
      user: conn.user ?? "",
      password: conn.password ?? "",
      database: transport.database,
      ...(ssl ? { ssl } : {}),
      max: transport.max,
      statement_timeout: transport.statement_timeout,
      application_name: transport.application_name,
    };
  }

  // Neon, local dev, CI test: connectionString + ssl (when present).
  return {
    connectionString: transport.connectionString,
    ...(ssl ? { ssl } : {}),
    max: transport.max,
    statement_timeout: transport.statement_timeout,
    application_name: transport.application_name,
  };
}

/** One sentence per failure, safe to print in a workflow log. */
export const adminTransportFailureText: Record<AdminTransportFailure, string> =
  {
    ...adminDatabaseFailureText,
    ADMIN_DATABASE_URL_UNCONFIGURED:
      "The administrative database URL is not set. Set PONTE_ADMIN_DATABASE_URL, or use a recognised local development or CI test endpoint.",
    ADMIN_DATABASE_URL_WHITESPACE:
      "The administrative database URL has leading or trailing whitespace. Set PONTE_ADMIN_DATABASE_URL without surrounding whitespace.",
    ADMIN_DATABASE_URL_ENDPOINT_MISMATCH:
      "In aiven-direct mode, a runtime endpoint (DATABASE_URL) must be provided, and the administrative URL must match it on hostname, port, and database name, with a distinct administrative username.",
    ADMIN_DATABASE_POOLING_MODE_INVALID:
      "The administrative database pooling mode is invalid. Set PONTE_DATABASE_POOLING to aiven-direct or neon-pooler.",
  };
