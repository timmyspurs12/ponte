/**
 * Test-only principal presentation via session-level `SET ROLE`.
 *
 * PostgreSQL role credentials (passwords) are cluster-wide shared state, not
 * disposable-database state: `ALTER ROLE ... PASSWORD` mutates the role for
 * every database on the cluster and requires restoring the original
 * credential — including the NULL case — in teardown, even when a test fails.
 *
 * This helper presents the REAL principal on a connection that authenticated
 * as the bootstrap superuser instead: `SET ROLE <role>` makes `current_user`
 * report the target role, so every privilege check, every SECURITY DEFINER
 * EXECUTE check, every `has_function_privilege` evaluation, and every
 * function call runs as that exact role. `SET ROLE` changes the effective
 * `current_user` for privilege checking; the bootstrap-authenticated
 * `session_user` remains unchanged. No plaintext password is read or
 * changed, and no `ALTER ROLE ... PASSWORD` is ever issued, so the original
 * credential state — including a NULL password — is preserved by
 * construction. The stored verifier is read only by `readRolePasswordVerifier`
 * for before/after equality comparison; it is never logged, printed, or
 * included in assertion output. These tests verify operator permission
 * behavior, not the production operator credential's login/authentication
 * handshake.
 *
 * The role is applied through pg-pool's `onConnect` hook, which runs
 * `SET ROLE` on every NEW connection before the client is handed out. The
 * role is session-scoped, so it persists for the lifetime of the connection
 * and through `BEGIN ... COMMIT`; a client returned to the idle pool keeps
 * the role, and a freshly created client gets it from `onConnect`. The
 * `connect()` method is intentionally NOT overridden: pg-pool's `query()`
 * calls `connect()` with a callback, and a Promise-only override would drop
 * that callback and hang the query.
 *
 * The role name must be a provisioning constant (validated as a plain SQL
 * identifier); it is never interpolated from untrusted input.
 *
 * This helper never mutates cluster-wide role state.
 */

import { Pool, type ClientBase, type PoolConfig } from "pg";

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/**
 * A `Pool` whose every connection presents `role` as its current principal.
 *
 * `SET ROLE` is executed via the `onConnect` hook on each new connection,
 * before the client is handed out, so it is active before any transaction
 * begins and persists for the session.
 */
export class PrincipalPool extends Pool {
  constructor(config: PoolConfig, readonly role: string) {
    if (!IDENTIFIER.test(role))
      throw new Error(`invalid role identifier: ${role}`);
    super({
      ...config,
      onConnect: (client: ClientBase) => client.query(`SET ROLE ${role}`),
    });
    // Mirrors the production listener in `src/server/database.ts`. pg-pool
    // emits `error` when an idle connection is torn down by the server
    // (e.g. the backend resets the connection between tests). Without a
    // listener this becomes an unhandled `error` event on the pool, which
    // crashes the Node process with `Unhandled 'error' event` — surfacing
    // as asynchronous activity after the test has ended. The pool is
    // deliberately allowed to fail: the query layer reports per-query
    // failures, so the no-op listener only suppresses the crash.
    this.on("error", () => {});
  }
}

/**
 * Creates a `PrincipalPool` for the given connection string and role. The
 * connection string must authenticate as a role allowed to `SET ROLE` the
 * target (the bootstrap superuser in every provisioned test environment).
 */
export function principalPool(url: string, role: string): Pool {
  return new PrincipalPool({ connectionString: url, max: 2 }, role);
}

/**
 * Reads a role's stored password verifier (or NULL) through a privileged
 * connection. This reads the `pg_authid.rolpassword` value — the stored
 * verifier, not a plaintext password — solely for before/after equality
 * comparison. The returned value must never be logged, printed, or included
 * in an assertion message that exposes its contents.
 */
export async function readRolePasswordVerifier(
  pool: {
    query: (
      sql: string,
      values?: unknown[],
    ) => Promise<{ rows: unknown[] }>;
  },
  role: string,
): Promise<string | null> {
  const result = await pool.query(
    `SELECT rolpassword FROM pg_authid WHERE rolname = $1`,
    [role],
  );
  const row = result.rows[0] as { rolpassword: string | null } | undefined;
  return row?.rolpassword ?? null;
}
