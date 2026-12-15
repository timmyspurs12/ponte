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
 *  2. **Approved bootstrap role** — the URL username must be `ponte`.
 *  3. **Server-side identity before every mutation** — the connection about
 *     to issue `CREATE`/`DROP DATABASE` (or template cloning) must report
 *     `current_user = ponte`, `current_database()` equal to the database in
 *     that URL, and `inet_server_addr()` NULL (unix socket) or loopback.
 *
 * **Honest limitation (stated deliberately):** URL classification does not
 * prevent tunnelling and is never claimed to — it approves an explicitly
 * documented profile and nothing more. A local tunnel forwarding to a remote
 * server is met instead by the server-side identity check, in exactly one of
 * two shapes:
 *   - the far end receives the forwarded connection on a non-loopback
 *     interface → `inet_server_addr()` is non-loopback → REJECTED before any
 *     `CREATE DATABASE`/`DROP DATABASE`/template clone (live-verified);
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

import { classifyAdminEndpoint } from "../../scripts/admin-transport";
import { parse as parseConnectionString } from "pg-connection-string";
import { safePool } from "./safe-pool";
import type { Pool, PoolConfig } from "pg";

/** The only approved bootstrap role for disposable targets. */
const APPROVED_BOOTSTRAP_ROLE = "ponte";

export class UnapprovedBootstrapTargetError extends Error {
  constructor(reason: string) {
    super(
      `PONTE_BOOTSTRAP_DATABASE_URL refused by the disposable-target guard: ${reason}. ` +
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
 * Positively verifies that `connectionString` addresses an explicitly
 * identified disposable target: a recognised CI-test or local-dev profile
 * (never merely a loopback hostname) whose bootstrap role is `ponte`.
 * Throws `UnapprovedBootstrapTargetError` — carrying no connection-string
 * material — for anything else, including a missing value.
 */
export function assertDisposableBootstrapTarget(
  connectionString: string | undefined,
): void {
  if (!connectionString) {
    throw new UnapprovedBootstrapTargetError("no URL is configured");
  }
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new UnapprovedBootstrapTargetError("the URL is unparseable");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new UnapprovedBootstrapTargetError(
      "the URL scheme is not postgres/postgresql",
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
      );
    }
    throw new UnapprovedBootstrapTargetError(
      "the target matches no approved disposable profile (CI test or local-dev)",
    );
  }

  let user: string | undefined;
  try {
    user = (parseConnectionString(connectionString) as { user?: string }).user;
  } catch {
    throw new UnapprovedBootstrapTargetError("the URL is unparseable");
  }
  if (user !== APPROVED_BOOTSTRAP_ROLE) {
    throw new UnapprovedBootstrapTargetError(
      `the bootstrap role is not the approved disposable role (${APPROVED_BOOTSTRAP_ROLE})`,
    );
  }
}

/**
 * The guarded way to open a bootstrap pool for suites that issue
 * `CREATE DATABASE`/`DROP DATABASE` through it: profile approval runs before
 * the pool factory is invoked, so an unapproved target never reaches a
 * connection — and therefore never reaches a mutation. `poolFactory` exists
 * so tests can prove the factory is never called for a rejected URL.
 */
export function guardedBootstrapPool(
  connectionString: string | undefined,
  poolFactory: (config: PoolConfig) => Pool = safePool,
): Pool {
  assertDisposableBootstrapTarget(connectionString);
  return poolFactory({ connectionString, max: 1 });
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

/**
 * Asserts a read server identity: approved bootstrap role, the database the
 * connection's URL names, and a loopback/unix-socket peer address.
 *
 * Exact `inet_server_addr()` policy: `NULL` (unix socket), `::1`, or any
 * `127.0.0.0/8`/`localhost` address passes; everything else is rejected.
 *
 * Honest limitation: a remote server that receives the forwarded connection
 * on a non-loopback address is rejected by this policy; a remote server
 * whose tunnel terminates on its own loopback reports `inet_server_addr()`
 * as loopback and PASSES — that shape cannot be distinguished, and URL
 * classification is not claimed to prevent tunnelling either. This check
 * verifies the server's own reported identity; it does not prove the far
 * end is local.
 */
export function assertDisposableServerIdentity(
  identity: ServerIdentity,
  expectedDatabase: string,
): void {
  if (identity.role !== APPROVED_BOOTSTRAP_ROLE) {
    throw new UnapprovedBootstrapTargetError(
      `server-side identity: the connected role is not the approved bootstrap role (${APPROVED_BOOTSTRAP_ROLE})`,
    );
  }
  if (identity.database !== expectedDatabase) {
    throw new UnapprovedBootstrapTargetError(
      "server-side identity: the connected database does not match the target database",
    );
  }
  const addr = identity.addr;
  const addrOk =
    addr === null ||
    addr === "::1" ||
    isLoopbackHostname(addr);
  if (!addrOk) {
    throw new UnapprovedBootstrapTargetError(
      "server-side identity: the server address is not a unix socket or loopback peer",
    );
  }
}

/**
 * Verifies server-side identity on an existing connection immediately before
 * a `CREATE DATABASE`, `DROP DATABASE` or template-cloning statement. The
 * expected database is taken from `connectionString` itself, so callers may
 * use this on both profile URLs and code-derived maintenance URLs (e.g.
 * `…/postgres`); the *profile* gate (layer 1) is the caller's responsibility
 * on the profile-bearing base URL.
 */
export async function verifyDisposableBootstrapServer(
  connectionString: string | undefined,
  query: IdentityQuery,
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
  assertDisposableServerIdentity(identity, expectedDatabase);
}
