/**
 * Fail-closed approval of `PONTE_BOOTSTRAP_DATABASE_URL` before any
 * `CREATE DATABASE`, `DROP DATABASE` or `CREATE … TEMPLATE` operation.
 *
 * `fixtureScopeAvailable()` only checks that `PONTE_TEST_ADMIN_DATABASE_URL`
 * is non-empty, and a loopback hostname alone establishes nothing about
 * where a PostgreSQL server really is — a local port can forward (tunnel) to
 * a remote server. This helper therefore refuses to treat URL shape as
 * protection against tunnels and authorises mutations in three layers:
 *
 *  1. **Endpoint profile** — reuses the repository's own documented
 *     classification (`classifyAdminEndpoint` in `scripts/admin-transport.ts`):
 *       - **ci-test**: `GITHUB_ACTIONS=true` + `PONTE_TEST_DATABASE=1` +
 *     the recognised CI endpoint (`localhost`/`127.0.0.1`, port 5432/5433,
 *     database `ponte_test`/`ponte_isolated`) — the profile CI documents in
 *         `.github/workflows/frontend.yml`;
 *       - **local-dev**: `NODE_ENV` ∈ {`development`,`test`} +
 *         `PONTE_DEV_AUTH=1` + the exact endpoint `scripts/local-postgres.ts`
 *         creates (`localhost`/`127.0.0.1`/`::1`, port 54329, database
 *         `ponte`);
 *       - anything else — arbitrary loopback URLs, missing flags, remote
 *         hosts — classifies as `remote` and fails closed.
 *  2. **Effective endpoint + approved bootstrap role** — `pg` honours query
 *     parameters (`host`, `port`) that override the URL authority classified
 *     above, and a percent-encoded socket path can surface as the effective
 *     host, so the *effective* parsed connection settings
 *     (`pg-connection-string`) must match the classified authority exactly:
 *     any host override, Unix-socket host, multi-host setting, or effective
 *     host/port/database mismatch is rejected — no approved profile
 *     documents query overrides. The effective username must be `ponte`.
 *  3. **Server-side identity before every mutation** — the connection about
 *     to issue `CREATE`/`DROP DATABASE` (or template cloning) must report
 *     `current_user = ponte`, `current_database()` equal to the database in
 *     that URL, and `inet_server_addr()` NULL (unix socket) or loopback —
 *     except under the explicit CI environment markers
 *     (`GITHUB_ACTIONS=true` + `PONTE_TEST_DATABASE=1`, the same markers the
 *     `ci-test` profile requires), where a non-loopback address passes only
 *     on exact equality with the service-container address the workflow
 *     discovers via Docker inspection and exports as
 *     `PONTE_CI_POSTGRES_SERVER_ADDR`. A missing or malformed discovered
 *     address fails closed, and no private range is accepted wholesale. Local
 *     development never carries both markers, so the local address policy is
 *     unchanged and this exception never applies locally.
 *
 * **Honest limitation (stated deliberately):** URL classification does not
 * prevent tunnelling and is never claimed to — it approves an explicitly
 * documented profile and nothing more. A local tunnel forwarding to a remote
 * server is met instead by the server-side identity check, in exactly one of
 * two shapes:
 *   - the far end receives the forwarded connection on a non-loopback
 *     interface → `inet_server_addr()` is non-loopback → REJECTED before any
 *     `CREATE DATABASE`/`DROP DATABASE`/template clone (live-verified) —
 *     unless the explicit CI markers are active and the address exactly
 *     matches the workflow-discovered service-container address documented
 *     above;
 *   - the far end terminates the tunnel on its own loopback (e.g. a forward
 *     running on the DB host connecting to `127.0.0.1`) →
 *     `inet_server_addr()` reads loopback and the check PASSES — this shape
 *     is NOT distinguishable and remains a residual limitation, pinned by
 *     test so any change to it is conscious.
 * What authorises a mutation is the *explicit* disposable profile
 * (documented environment markers plus the exact endpoint shape) and the
 * server-side role/database identity — never the hostname by itself.
 *
 * The URL check is synchronous and performs no I/O, so a rejected URL throws
 * before a pool/client can be constructed. Error messages never include the
 * connection string, its host, or any credential: they state only which rule
 * failed.
 */

import {
  classifyAdminEndpoint,
  GITHUB_ACTIONS_VARIABLE,
  TEST_DATABASE_VARIABLE,
} from "../../scripts/admin-transport";
import { parse as parseConnectionString } from "pg-connection-string";
import { safePool } from "./safe-pool";
import { Client } from "pg";
import type { ClientConfig, Pool, PoolConfig } from "pg";

/** The only approved bootstrap role for disposable targets. */
const APPROVED_BOOTSTRAP_ROLE = "ponte";

export class UnapprovedBootstrapTargetError extends Error {
  /**
   * @param reason — which rule failed (never URL material).
   * @param variableName — the environment variable being gated. Defaults to
   *   `PONTE_BOOTSTRAP_DATABASE_URL`; the independent test-admin policy
   *   passes `PONTE_TEST_ADMIN_DATABASE_URL` so the two remain visibly
   *   distinct in every refusal.
   */
  constructor(reason: string, variableName = "PONTE_BOOTSTRAP_DATABASE_URL") {
    super(
      `${variableName} refused by the disposable-target guard: ${reason}. ` +
        "Database creation/dropping only proceeds against an explicitly identified disposable test target. " +
        "The connection string itself is deliberately never included in this message.",
    );
    this.name = "UnapprovedBootstrapTargetError";
  }
}

/** True for `localhost`, `127.0.0.0/8` and `::1` (with or without brackets). */
function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]" || host === "::1") return true;
  const ipv4 = host.match(/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  return ipv4.slice(1).every((octet) => Number(octet) <= 255);
}

/**
 * True only when the explicit CI environment markers are present — the same
 * condition `classifyAdminEndpoint` uses for its `ci-test` branch. Local
 * development never sets both markers, so CI-only rules gated on this
 * cannot activate locally.
 */
function ciTestEnvironmentActive(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    env[GITHUB_ACTIONS_VARIABLE] === "true" &&
    env[TEST_DATABASE_VARIABLE] === "1"
  );
}

/**
 * Environment variable carrying the PostgreSQL service-container address the
 * CI workflow discovers with `docker inspect` (see
 * `.github/workflows/frontend.yml`). Only an exact match of this value may
 * pass the server-side address policy under the CI markers.
 */
export const CI_POSTGRES_SERVER_ADDR_VARIABLE =
  "PONTE_CI_POSTGRES_SERVER_ADDR";

/** Strict dotted-quad check for the discovered address (fail closed on anything else). */
function isValidDiscoveredAddress(addr: string): boolean {
  const octets = addr.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!octets) return false;
  return octets.slice(1).every((octet) => Number(octet) <= 255);
}

/** The settings `pg` will actually connect with (`pg-connection-string`). */
type EffectiveConnectionSettings = {
  host?: string;
  port?: string | number;
  database?: string | null;
  user?: string;
};

/**
 * Validates the *effective* connection settings against the authority that
 * the profile classification examined. `pg-connection-string` lets query
 * parameters (`host`, `port`) override the authority, and a percent-encoded
 * Unix-socket path can surface as the effective host, so classifying
 * `new URL()` alone is not enough. Approved profiles document plain
 * authority URLs only, so no override is part of an approved profile; any
 * mismatch fails closed without leaking URL material into the message. For
 * the same reason, an explicit `host` or `port` query parameter is rejected
 * outright — even when its value equals the authority — because the policy
 * documents no query overrides at all. Unrelated supported connection
 * parameters (e.g. `sslmode`, `application_name`) are preserved.
 *
 * IPv6 note: WHATWG `URL.hostname` keeps the square brackets of an IPv6
 * literal (`[::1]`) while `pg-connection-string` reports the unwrapped host
 * (`::1`). Only the authority side is normalised for that notation; every
 * other comparison stays exact.
 */
function assertEffectiveEndpointMatchesAuthority(
  url: URL,
  effective: EffectiveConnectionSettings,
): void {
  // The approved profiles are plain authority URLs: an explicit `host` or
  // `port` query parameter is rejected even when its value repeats the
  // authority — no approved profile documents query overrides. Only these
  // two keys are targeted so unrelated supported connection parameters
  // (sslmode, application_name, …) keep working; matching case-insensitively
  // means no spelling of a host/port parameter slips through.
  for (const key of url.searchParams.keys()) {
    const normalizedKey = key.toLowerCase();
    if (normalizedKey === "host" || normalizedKey === "port") {
      throw new UnapprovedBootstrapTargetError(
        "the URL defines an explicit host or port query parameter, which no approved profile allows",
      );
    }
  }
  const host = typeof effective.host === "string" ? effective.host : "";
  if (host.includes(",")) {
    throw new UnapprovedBootstrapTargetError(
      "the effective connection settings define multiple hosts, which no approved profile allows",
    );
  }
  if (host.startsWith("/") || host.startsWith("@")) {
    throw new UnapprovedBootstrapTargetError(
      "the effective host is a Unix-socket endpoint, which no approved profile allows",
    );
  }
  const authorityHost =
    url.hostname.startsWith("[") && url.hostname.endsWith("]")
      ? url.hostname.slice(1, -1)
      : url.hostname;
  if (host.toLowerCase() !== authorityHost.toLowerCase()) {
    throw new UnapprovedBootstrapTargetError(
      "the effective host differs from the URL authority (a host override), which no approved profile allows",
    );
  }
  const authorityPort = url.port || "5432";
  const effectivePort =
    effective.port === undefined ||
    effective.port === null ||
    effective.port === ""
      ? "5432"
      : String(effective.port);
  if (effectivePort !== authorityPort) {
    throw new UnapprovedBootstrapTargetError(
      "the effective port differs from the URL authority (a port override), which no approved profile allows",
    );
  }
  const authorityDatabase = decodeURIComponent(
    url.pathname.replace(/^\//, ""),
  );
  const effectiveDatabase = effective.database ?? "";
  if (effectiveDatabase !== authorityDatabase) {
    throw new UnapprovedBootstrapTargetError(
      "the effective database differs from the URL authority, which no approved profile allows",
    );
  }
}

/**
 * Core target gate, parameterised by the approved role and the variable
 * name reported in refusals. Every layer a profile URL must pass — scheme,
 * classification (documented CI/local endpoint shape plus markers),
 * effective-endpoint validation (query overrides, multi-host, socket
 * paths), database-per-profile, and finally the role — runs before this
 * function returns, hence before any caller can construct a client.
 *
 * `ciEndpoint`, when present, additionally pins the CI profile to one
 * documented endpoint (port + database): the generic CI classification
 * also covers the isolated rewrap-auth service (port 5433,
 * `ponte_isolated`), which is never a documented endpoint for the role
 * gated here.
 */
function assertDisposableTargetForRole(
  connectionString: string | undefined,
  approvedRole: string,
  variableName: string,
  ciEndpoint?: { port: string; database: string },
): void {
  if (!connectionString) {
    throw new UnapprovedBootstrapTargetError(
      "no URL is configured",
      variableName,
    );
  }
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new UnapprovedBootstrapTargetError(
      "the URL is unparseable",
      variableName,
    );
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new UnapprovedBootstrapTargetError(
      "the URL scheme is not postgres/postgresql",
      variableName,
    );
  }

  const profile = classifyAdminEndpoint(connectionString, process.env);
  if (profile === "remote") {
    if (isLoopbackHostname(url.hostname)) {
      // Loopback but not an approved profile: state the tunnel limitation
      // explicitly rather than implying the hostname itself proves anything.
      throw new UnapprovedBootstrapTargetError(
        "the loopback endpoint matches no approved disposable profile (CI test or local-dev) — " +
          "a loopback hostname alone is not accepted and cannot rule out a local tunnel forwarding to a remote server",
        variableName,
      );
    }
    throw new UnapprovedBootstrapTargetError(
      "the target matches no approved disposable profile (CI test or local-dev)",
      variableName,
    );
  }
  if (profile === "ci-test" && ciEndpoint) {
    // The generic CI classification covers both service containers; the
    // role gated here documents exactly one CI endpoint.
    const ciPort = url.port || "5432";
    const ciDatabase = decodeURIComponent(url.pathname.replace(/^\//, ""));
    if (ciPort !== ciEndpoint.port || ciDatabase !== ciEndpoint.database) {
      throw new UnapprovedBootstrapTargetError(
        `the CI endpoint is not the documented endpoint for this role (port ${ciEndpoint.port}, database ${ciEndpoint.database})`,
        variableName,
      );
    }
  }

  let effective: EffectiveConnectionSettings;
  try {
    effective = parseConnectionString(
      connectionString,
    ) as EffectiveConnectionSettings;
  } catch {
    throw new UnapprovedBootstrapTargetError(
      "the URL is unparseable",
      variableName,
    );
  }
  // Validate what `pg` will actually use: query parameters can override the
  // authority that was classified above, so the effective endpoint must
  // match it exactly before any connection is opened.
  assertEffectiveEndpointMatchesAuthority(url, effective);
  if (effective.user !== approvedRole) {
    throw new UnapprovedBootstrapTargetError(
      `the target role is not the approved disposable role (${approvedRole})`,
      variableName,
    );
  }
}

/**
 * Positively verifies that `connectionString` addresses an explicitly
 * identified disposable target: a recognised CI-test or local-dev profile
 * (never merely a loopback hostname) whose bootstrap role is `ponte`.
 * Throws `UnapprovedBootstrapTargetError` — carrying no connection-string
 * material — for anything else, including a missing value.
 */
export function assertDisposableBootstrapTarget(
  connectionString: string | undefined,
): void {
  assertDisposableTargetForRole(
    connectionString,
    APPROVED_BOOTSTRAP_ROLE,
    "PONTE_BOOTSTRAP_DATABASE_URL",
  );
}

/**
 * Test-only application-login counterpart to the bootstrap profile gate.
 * It applies the same CI/local disposable-endpoint and effective-URL policy,
 * but pins the application login rather than the bootstrap role. This is
 * used before opening a real `DATABASE_URL` application pool in boundary
 * tests; connected-server identity is still verified independently on each
 * physical client.
 */
export function assertDisposableApplicationTarget(
  connectionString: string | undefined,
): void {
  assertDisposableTargetForRole(
    connectionString,
    "ponte_app_login",
    "DATABASE_URL",
  );
}

// ---------------------------------------------------------------------------
// Independent test-admin target policy (PONTE_TEST_ADMIN_DATABASE_URL).
// ---------------------------------------------------------------------------

/**
 * The only approved administrative test role. Deliberately a literal, not
 * anything derived from the environment-provided URL: the expected identity
 * must be independent of the value being checked.
 */
export const TEST_ADMIN_ROLE = "ponte_migrator";

/**
 * The documented CI endpoint for the test-admin role: the MAIN service's
 * `ponte_test` database on port 5432. The isolated rewrap-auth service
 * (port 5433, `ponte_isolated`) is never a test-admin endpoint even though
 * the generic CI classification covers it.
 */
const TEST_ADMIN_CI_ENDPOINT = { port: "5432", database: "ponte_test" };

/**
 * Independent target gate for `PONTE_TEST_ADMIN_DATABASE_URL`: the same
 * documented endpoint/marker/effective-endpoint layers as the bootstrap
 * gate, but bound to the explicit test-admin role (`ponte_migrator`) and
 * the per-profile databases (CI: `ponte_test`, local-dev: `ponte`).
 *
 * This URL must NEVER be routed through {@link assertDisposableBootstrapTarget}
 * — that gate is bound to the bootstrap role by design — and the bootstrap
 * URL must never be routed through this one. Both directions fail closed.
 */
export function assertDisposableTestAdminTarget(
  connectionString: string | undefined,
): void {
  assertDisposableTargetForRole(
    connectionString,
    TEST_ADMIN_ROLE,
    "PONTE_TEST_ADMIN_DATABASE_URL",
    TEST_ADMIN_CI_ENDPOINT,
  );
}

/**
 * The guarded way to open a test-admin client: the test-admin profile gate
 * runs before the client factory is invoked, so an unapproved URL —
 * including one whose username already matches `ponte_migrator` but whose
 * endpoint is not documented — never reaches a `Client`, and therefore
 * never reaches a mutation.
 */
export function guardedTestAdminClient(
  connectionString: string | undefined,
  clientFactory: (config: ClientConfig) => Client = (config) =>
    new Client(config),
): Client {
  assertDisposableTestAdminTarget(connectionString);
  return clientFactory({ connectionString });
}

/**
 * Wraps a pool config with the per-physical-connection identity hook.
 *
 * Installed dependency semantics (verified against `node_modules/pg-pool`,
 * version 3.14.0, `newClient()`): after a physical client connects, the
 * pool runs `this.options.onConnect(client)` through `_promiseTry` and only
 * calls `_afterConnect()` — which makes the client available to callers —
 * once that promise resolves. A rejected hook removes the client from the
 * pool, ends it, and fails the pending checkout with the hook's error
 * (`node_modules/pg-pool/index.js`, `onConnect` branch). The hook therefore
 * runs on EVERY newly established physical connection (max: 1, max: 2,
 * reconnects, replacements) before that connection can serve a query.
 *
 * The identity SQL is executed through the exact `client` the pool just
 * opened — not through the pool — so every physical connection reports its
 * own `current_user` / `current_database()` / `inet_server_addr()`.
 */
export function withPoolIdentityVerification(
  config: PoolConfig,
  verify: (query: IdentityQuery) => Promise<void>,
): PoolConfig {
  return {
    ...config,
    onConnect: async (client) => {
      await verify((sql) => client.query(sql));
    },
  };
}

/**
 * The guarded way to open a bootstrap pool for suites that issue
 * `CREATE DATABASE`/`DROP DATABASE` through it: profile approval runs before
 * the pool factory is invoked, so an unapproved target never reaches a
 * connection — and therefore never reaches a mutation. `poolFactory` exists
 * so tests can prove the factory is never called for a rejected URL.
 *
 * Every physical connection this pool creates is identity-verified through
 * the awaited `onConnect` hook above before it can serve a query; a failed
 * identity check prevents that client from ever becoming available.
 * `identity` selects the exact-address discovery variable when the pool
 * targets a cluster other than the main service (the isolated rewrap-auth
 * cluster passes `PONTE_CI_ISOLATED_POSTGRES_SERVER_ADDR`).
 */
export function guardedBootstrapPool(
  connectionString: string | undefined,
  poolFactory: (config: PoolConfig) => Pool = safePool,
  identity: BootstrapServerVerifyOptions = {},
): Pool {
  assertDisposableBootstrapTarget(connectionString);
  return poolFactory(
    withPoolIdentityVerification(
      { connectionString, max: 1 },
      (query) => verifyDisposableBootstrapServer(connectionString, query, identity),
    ),
  );
}

/**
 * The client counterpart of {@link guardedBootstrapPool}: the profile gate
 * (layer 1) runs before any client exists, so a rejected bootstrap target
 * can never reach a `Client` — and therefore never reach a mutation issued
 * through one (including teardown paths that use a dedicated client for
 * `DROP DATABASE ... WITH (FORCE)`).
 */
export function guardedBootstrapClient(
  connectionString: string | undefined,
  clientFactory: (config: ClientConfig) => Client = (config) =>
    new Client(config),
): Client {
  assertDisposableBootstrapTarget(connectionString);
  return clientFactory({ connectionString });
}

// ---------------------------------------------------------------------------
// Server-side identity verification (layer 3).
// ---------------------------------------------------------------------------

export type ServerIdentity = {
  role: string;
  database: string;
  /** `inet_server_addr()` — NULL for a unix socket, otherwise the peer IP. */
  addr: string | null;
};

const IDENTITY_SQL = `SELECT current_user AS role,
                             current_database() AS database,
                             inet_server_addr() AS addr`;

export type IdentityQuery = (
  sql: string,
) => Promise<{ rows: Record<string, unknown>[] }>;

/**
 * Reads the server-side identity of an existing connection. Fails closed if
 * the query errors or returns no well-formed row.
 */
export async function readServerIdentity(
  query: IdentityQuery,
): Promise<ServerIdentity> {
  const result = await query(IDENTITY_SQL);
  const row = result?.rows?.[0];
  if (
    !row ||
    typeof row.role !== "string" ||
    typeof row.database !== "string" ||
    !(row.addr === null || typeof row.addr === "string")
  ) {
    throw new UnapprovedBootstrapTargetError(
      "the server-side identity could not be verified (fail closed)",
    );
  }
  return { role: row.role, database: row.database, addr: row.addr };
}

export type ServerIdentityPolicy = {
  /**
   * The exact service-container address discovered by the CI workflow:
   *  - `undefined` — not the CI environment; no exception exists (local
   *    development is unaffected by whatever the variable contains);
   *  - `null` — CI markers active but the variable is missing;
   *  - string — CI markers active; the value the workflow discovered
   *    (must itself be a well-formed address, else fail closed).
   * A non-loopback server address passes only on exact string equality with
   * a well-formed value; `null`/malformed values fail closed.
   */
  ciAddress?: string | null;
  /**
   * Expected server role for this connection. Defaults to the approved
   * bootstrap role (`ponte`). Role-specific targets — e.g. the administrative
   * test identity `ponte_migrator` behind `PONTE_TEST_ADMIN_DATABASE_URL` —
   * pass their own role here instead of being routed through the bootstrap
   * profile gate, which is bound to the bootstrap role by design.
   */
  expectedRole?: string;
};

/**
 * Asserts a read server identity: approved bootstrap role, the database the
 * connection's URL names, and an allowed peer address.
 *
 * Exact `inet_server_addr()` policy: `NULL` (unix socket), `::1`, or any
 * `127.0.0.0/8`/`localhost` address passes; everything else is rejected —
 * except that, when `policy.ciAddress` carries the workflow-discovered CI
 * service-container address (CI markers only), a non-loopback address passes
 * on exact equality with that discovered value. Missing or malformed
 * discovered addresses fail closed; no private range is accepted wholesale.
 *
 * Honest limitation: a remote server that receives the forwarded connection
 * on a non-loopback address that is not the exact discovered CI
 * service-container address is rejected by this policy; a remote server
 * whose tunnel terminates on its own loopback
 * reports `inet_server_addr()` as loopback and PASSES — that shape cannot be
 * distinguished, and URL classification is not claimed to prevent tunnelling
 * either. This check verifies the server's own reported identity; it does
 * not prove the far end is local.
 */
export function assertDisposableServerIdentity(
  identity: ServerIdentity,
  expectedDatabase: string,
  policy: ServerIdentityPolicy = {},
): void {
  const expectedRole = policy.expectedRole ?? APPROVED_BOOTSTRAP_ROLE;
  if (identity.role !== expectedRole) {
    throw new UnapprovedBootstrapTargetError(
      `server-side identity: the connected role is not the approved role (${expectedRole})`,
    );
  }
  if (identity.database !== expectedDatabase) {
    throw new UnapprovedBootstrapTargetError(
      "server-side identity: the connected database does not match the target database",
    );
  }
  const addr = identity.addr;
  // Existing allowances, unchanged: unix socket and loopback peers.
  if (addr === null || addr === "::1" || isLoopbackHostname(addr)) {
    return;
  }
  // Non-loopback address: only the exact workflow-discovered CI
  // service-container address may pass, and only when the CI markers put
  // `ciAddress` in play. A missing or malformed discovered address fails
  // closed; local development never reaches this branch.
  if (policy.ciAddress !== undefined) {
    const expected = policy.ciAddress;
    if (
      expected !== null &&
      isValidDiscoveredAddress(expected) &&
      addr === expected
    ) {
      return;
    }
    throw new UnapprovedBootstrapTargetError(
      expected !== null && isValidDiscoveredAddress(expected)
        ? "server-side identity: the server address does not match the discovered CI service-container address"
        : "server-side identity: the discovered CI service-container address is missing or malformed (fail closed)",
    );
  }
  throw new UnapprovedBootstrapTargetError(
    "server-side identity: the server address is not a unix socket or loopback peer",
  );
}

/**
 * Verifies server-side identity on an existing connection immediately before
 * a `CREATE DATABASE`, `DROP DATABASE` or template-cloning statement. The
 * expected database is taken from `connectionString` itself, so callers may
 * use this on both profile URLs and code-derived maintenance URLs (e.g.
 * `…/postgres`); the *profile* gate (layer 1) is the caller's responsibility
 * on the profile-bearing base URL.
 */
export type BootstrapServerVerifyOptions = {
  /**
   * Expected server role (defaults to the approved bootstrap role). Used by
   * role-specific targets such as the administrative test identity; it never
   * relaxes the database, address, or fail-closed rules.
   */
  expectedRole?: string;
  /**
   * Environment variable carrying the exact server address this cluster must
   * report. Defaults to the main-service discovery variable
   * (`PONTE_CI_POSTGRES_SERVER_ADDR`); the isolated rewrap-auth cluster on
   * host port 5433 passes its own discovery variable
   * (`PONTE_CI_ISOLATED_POSTGRES_SERVER_ADDR`) so the main service's address
   * is never accepted as proof of the isolated cluster's identity.
   */
  addressVariable?: string;
};

export async function verifyDisposableBootstrapServer(
  connectionString: string | undefined,
  query: IdentityQuery,
  options: BootstrapServerVerifyOptions = {},
): Promise<void> {
  if (!connectionString) {
    throw new UnapprovedBootstrapTargetError("no URL is configured");
  }
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new UnapprovedBootstrapTargetError("the URL is unparseable");
  }
  const expectedDatabase = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!expectedDatabase) {
    throw new UnapprovedBootstrapTargetError(
      "the URL names no target database",
    );
  }
  const identity = await readServerIdentity(query);
  assertDisposableServerIdentity(identity, expectedDatabase, {
    expectedRole: options.expectedRole,
    ciAddress: ciTestEnvironmentActive()
      ? (process.env[options.addressVariable ?? CI_POSTGRES_SERVER_ADDR_VARIABLE] ??
         null)
      : undefined,
  });
}

// ---------------------------------------------------------------------------
// Derived disposable-database policy (fresh databases created from the
// approved bootstrap URL).
// ---------------------------------------------------------------------------

/**
 * Constraints every derived disposable database connection must satisfy.
 * The derived URL keeps the approved bootstrap URL's host/port authority
 * and changes only the database name, which must carry `databasePrefix`
 * (or be one of the exact `exactDatabaseNames`, e.g. the maintenance
 * `postgres` database used only for template cloning).
 */
export type DerivedDisposableDatabasePolicy = {
  /** Approved test prefix, e.g. `ponte_p2_`. Plain identifier chars only. */
  databasePrefix: string;
  /**
   * Exact additional database names this policy may derive, beyond the
   * prefix rule — used only for names that cannot carry a test prefix
   * (the maintenance database `postgres`). Entries must be plain
   * identifiers; the list is exact-match only, never a wildcard.
   */
  exactDatabaseNames?: readonly string[];
};

const PLAIN_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Builds the URL for a derived disposable database after validating the
 * whole chain: the bootstrap URL must be an approved target, the derived
 * name must be a plain identifier carrying the approved prefix, the
 * authority (host + port) must be exactly the bootstrap URL's, the
 * derived URL must survive the effective-endpoint checks (query
 * overrides, multi-host, socket paths), and its user must be the
 * approved bootstrap role. Throws `UnapprovedBootstrapTargetError` —
 * never URL material — before any connection exists.
 */
export function deriveDisposableDatabaseUrl(
  connectionString: string | undefined,
  databaseName: string,
  policy: DerivedDisposableDatabasePolicy,
): string {
  // Layer 1: the source URL itself must be an approved target — a derived
  // URL can only ever be as trustworthy as the URL it comes from.
  assertDisposableBootstrapTarget(connectionString);
  if (!policy.databasePrefix || !PLAIN_IDENTIFIER.test(policy.databasePrefix)) {
    throw new UnapprovedBootstrapTargetError(
      "the derived-database prefix policy is not a plain identifier (fail closed)",
    );
  }
  if (
    policy.exactDatabaseNames?.some((n) => !PLAIN_IDENTIFIER.test(n)) === true
  ) {
    throw new UnapprovedBootstrapTargetError(
      "the derived-database exact-name policy contains a non-identifier (fail closed)",
    );
  }
  const exactNameAllowed =
    policy.exactDatabaseNames?.includes(databaseName) ?? false;
  if (!exactNameAllowed && !databaseName.startsWith(policy.databasePrefix)) {
    throw new UnapprovedBootstrapTargetError(
      "the derived database name does not carry the approved test prefix",
    );
  }
  if (!PLAIN_IDENTIFIER.test(databaseName)) {
    throw new UnapprovedBootstrapTargetError(
      "the derived database name is not a plain identifier",
    );
  }
  const base = new URL(connectionString as string);
  const derived = new URL(base.toString());
  // Change the database name only: host and port authority are preserved
  // by construction and re-checked explicitly below.
  derived.pathname = `/${databaseName}`;
  if (
    derived.hostname.toLowerCase() !== base.hostname.toLowerCase() ||
    (derived.port || "5432") !== (base.port || "5432")
  ) {
    throw new UnapprovedBootstrapTargetError(
      "the derived URL does not preserve the approved bootstrap authority",
    );
  }
  let effective: EffectiveConnectionSettings;
  try {
    effective = parseConnectionString(
      derived.toString(),
    ) as EffectiveConnectionSettings;
  } catch {
    throw new UnapprovedBootstrapTargetError("the URL is unparseable");
  }
  assertEffectiveEndpointMatchesAuthority(derived, effective);
  if (effective.user !== APPROVED_BOOTSTRAP_ROLE) {
    throw new UnapprovedBootstrapTargetError(
      `the derived connection role is not the approved bootstrap role (${APPROVED_BOOTSTRAP_ROLE})`,
    );
  }
  return derived.toString();
}

/**
 * The guarded way to open a pool for a derived disposable database: the
 * full derived-target policy runs before the pool factory is invoked, so a
 * rejected derivation (unapproved bootstrap URL, wrong prefix, altered
 * authority) never reaches a pool — and therefore never reaches a
 * mutation issued through it.
 *
 * Every physical connection this pool creates is identity-verified through
 * the awaited `onConnect` hook before it can serve a query: approved
 * bootstrap role, `current_database()` equal to the derived database name,
 * and the exact discovered CI address (or loopback policy) — with a failed
 * check preventing that client from becoming available. `identity` selects
 * an alternative exact-address discovery variable for non-main clusters.
 */
export function guardedDerivedBootstrapPool(
  connectionString: string | undefined,
  databaseName: string,
  policy: DerivedDisposableDatabasePolicy,
  poolFactory: (config: PoolConfig) => Pool = safePool,
  identity: BootstrapServerVerifyOptions = {},
): Pool {
  const derivedUrl = deriveDisposableDatabaseUrl(
    connectionString,
    databaseName,
    policy,
  );
  return poolFactory(
    withPoolIdentityVerification(
      { connectionString: derivedUrl, max: 1 },
      // `deriveDisposableDatabaseUrl` above already re-ran the full
      // derived-target policy for this exact URL; the hook verifies the
      // connected client's server identity against it (with the cluster's
      // address policy) before the client can serve a query.
      (query) => verifyDisposableBootstrapServer(derivedUrl, query, identity),
    ),
  );
}

/**
 * The client counterpart of {@link guardedDerivedBootstrapPool}: the full
 * derived-target policy (approved bootstrap source, exact/prefixed database
 * name, preserved authority, approved role) runs before the client factory
 * is invoked, so a rejected derivation never reaches a `Client` — and
 * therefore never reaches a mutation issued through one. Clients have no
 * connection hook: callers still verify server identity on the connected
 * client before its first mutation (the suites do this today).
 */
export function guardedDerivedBootstrapClient(
  connectionString: string | undefined,
  databaseName: string,
  policy: DerivedDisposableDatabasePolicy,
  clientFactory: (config: ClientConfig) => Client = (config) =>
    new Client(config),
): Client {
  const derivedUrl = deriveDisposableDatabaseUrl(
    connectionString,
    databaseName,
    policy,
  );
  return clientFactory({ connectionString: derivedUrl });
}

/**
 * Verifies server-side identity for a derived disposable-database
 * connection immediately before its first mutation: the approved bootstrap
 * role, `current_database()` equal to the actual derived database name,
 * and the exact discovered CI server address (CI markers) or the
 * loopback-only rules (local development). Re-runs the full derived-target
 * policy first, so verification can never be performed against a URL the
 * gate would refuse.
 */
export async function verifyDerivedDisposableDatabase(
  connectionString: string | undefined,
  databaseName: string,
  query: IdentityQuery,
  policy: DerivedDisposableDatabasePolicy,
): Promise<void> {
  const derivedUrl = deriveDisposableDatabaseUrl(
    connectionString,
    databaseName,
    policy,
  );
  await verifyDisposableBootstrapServer(derivedUrl, query);
}
