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
 *   variable. When set, it is used directly.
 * - When `PONTE_ADMIN_DATABASE_URL` is not set, the helper falls back to
 *   `DATABASE_URL` **only** for recognised local dev or CI test profiles.
 *   A remote `DATABASE_URL` never falls back — it fails closed.
 *
 * Deliberately *not* marked `server-only`: this module is imported by CLI
 * scripts that run under plain Node in GitHub Actions.
 */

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

export type AdminTransportProfile =
  | "ci-test"
  | "local-dev"
  | "remote";

export type AdminTransportFailure =
  | "ADMIN_DATABASE_URL_UNCONFIGURED"
  | "ADMIN_DATABASE_URL_INVALID"
  | "ADMIN_DATABASE_URL_CA_LOAD_FAILED"
  | AdminDatabaseFailure;

export type AdminTransportConfig = Omit<AdminDatabaseTransport, "ssl"> & {
  /** SSL is omitted for disposable local/CI endpoints that do not use TLS. */
  ssl?: AdminDatabaseTransport["ssl"];
};

export type AdminTransportResult =
  | { ok: true; transport: AdminTransportConfig; profile: AdminTransportProfile }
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

/**
 * Resolves the administrative connection string.
 *
 * Priority:
 * 1. `PONTE_ADMIN_DATABASE_URL` — the explicit administrative variable.
 * 2. `DATABASE_URL` — only for recognised local dev or CI test profiles.
 * 3. Fail closed for remote endpoints when `PONTE_ADMIN_DATABASE_URL` is
 *    unset.
 *
 * Returns the connection string or a failure. Never falls back to
 * `DATABASE_URL` for a remote endpoint.
 */
export function resolveAdminConnectionString(
  environment: Record<string, string | undefined>,
): { ok: true; connectionString: string } | { ok: false; failure: AdminTransportFailure } {
  const explicit = environment[ADMIN_DATABASE_URL_VARIABLE];
  if (explicit && explicit.trim() === explicit && explicit.length > 0) {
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

  // Remote: strict adminDatabaseTransport validation.
  const poolingMode = parseDatabasePoolingMode(environment);
  if (!poolingMode.ok) {
    return { ok: false, failure: "ADMIN_DATABASE_URL_INVALID" };
  }

  // Load the CA certificate for Aiven direct mode.
  let ca: string | undefined;
  if (poolingMode.mode === "aiven-direct") {
    const caResult = loadDatabaseCaCertificate(environment);
    ca = caResult.ca;
  }

  const resolved_transport = adminDatabaseTransport(
    connectionString,
    poolingMode.mode,
    ca,
  );
  if (!resolved_transport.ok) {
    return { ok: false, failure: resolved_transport.failure };
  }

  return { ok: true, profile, transport: resolved_transport.transport };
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
export function adminPoolOptions(transport: AdminTransportConfig): Record<string, unknown> {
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
    return {
      host: transport.host,
      port: transport.port,
      user: parsed.username,
      password: parsed.password,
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
export const adminTransportFailureText: Record<AdminTransportFailure, string> = {
  ...adminDatabaseFailureText,
  ADMIN_DATABASE_URL_UNCONFIGURED:
    "The administrative database URL is not set. Set PONTE_ADMIN_DATABASE_URL, or use a recognised local development or CI test endpoint.",
};
