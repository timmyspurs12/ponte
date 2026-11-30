/**
 * A `pg` `Pool` that never crashes the test process on a server-terminated
 * idle connection.
 *
 * pg-pool emits an `error` event when the PostgreSQL server tears down an
 * idle connection (e.g. the backend resets the connection between or after
 * tests). Without a listener this becomes an unhandled `error` event on the
 * pool, which crashes the Node process asynchronously — after the test that
 * created it has ended — surfacing as a connection-termination error. Because
 * `test:backend` runs every file in a single Node process, a single
 * unhandled pool error fails the whole run.
 *
 * This mirrors the production listener in `src/server/database.ts`
 * (`pool.on("error", () => {})`) and the established pattern in
 * `tests-backend/pool-reconnect.test.ts`. The query layer reports per-query
 * failures, so the no-op listener only suppresses the crash; it does not
 * mask real query errors.
 */

import { Pool, type PoolConfig } from "pg";

/** Creates a `Pool` with a no-op `error` listener attached. */
export function safePool(config: PoolConfig): Pool {
  const pool = new Pool(config);
  pool.on("error", () => {});
  return pool;
}
