import "server-only";

import { pool } from "./database";

export type DatabaseReadinessProbe = (timeoutMs: number) => Promise<void>;

/**
 * Render's HTTP health checks need a response within five seconds. Keep the
 * database readiness probe below that ceiling so a cold or unreachable
 * database produces a bounded 503 instead of an HTTP probe timeout.
 */
export const DATABASE_READINESS_TIMEOUT_MS = 2_500;

class DatabaseReadinessTimeoutError extends Error {
  constructor() {
    super("Database readiness probe exceeded its deadline");
    this.name = "DatabaseReadinessTimeoutError";
  }
}

/**
 * A deliberately minimal readiness probe. It opens no transaction, takes no
 * lock, and touches no tenant or application data; a successful result means
 * PostgreSQL accepted one ordinary query from this process.
 *
 * The query timeout bounds execution after a pool client is acquired. The
 * outer deadline in databaseReadinessResponse also bounds time spent waiting
 * for the pool to establish a connection.
 */
export async function probeDatabaseReadiness(
  timeoutMs: number = DATABASE_READINESS_TIMEOUT_MS,
): Promise<void> {
  // `query_timeout` is a valid runtime `pg` option but is missing from the
  // bundled @types/pg QueryConfig; the cast keeps the option while satisfying
  // the compiler rather than silently dropping the budget.
  await pool.query({
    text: "SELECT 1",
    query_timeout: timeoutMs,
  } as unknown as string);
}

/**
 * Builds the public readiness response without ever serializing a database
 * exception. The optional probe and timeout are injectable for deterministic
 * tests; production routes use the pool-backed default and 2.5-second budget.
 *
 * The timeout race bounds the HTTP response even when connection acquisition
 * stalls. The pg query also receives the same timeout so a late-acquired client
 * does not execute an unbounded readiness query. A losing promise remains
 * observed by Promise.race, so a later rejection cannot become unhandled.
 */
export async function databaseReadinessResponse(
  probe: DatabaseReadinessProbe = probeDatabaseReadiness,
  timeoutMs: number = DATABASE_READINESS_TIMEOUT_MS,
): Promise<Response> {
  const startedAt = Date.now();
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

  const probePromise = Promise.resolve().then(() => probe(timeoutMs));
  const deadlinePromise = new Promise<never>((_resolve, reject) => {
    timeoutHandle = setTimeout(
      () => reject(new DatabaseReadinessTimeoutError()),
      timeoutMs,
    );
  });

  try {
    await Promise.race([probePromise, deadlinePromise]);
    return Response.json(
      { status: "ready" },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    const reason =
      error instanceof DatabaseReadinessTimeoutError
        ? "probe_timeout"
        : "probe_failed";

    // Deliberately log only fixed reason codes and timing. Never serialize the
    // driver error, connection URL, credentials, host, or database name.
    console.warn(
      JSON.stringify({
        event: "health.database_readiness",
        outcome: "unavailable",
        reason,
        duration_ms: Math.max(0, Date.now() - startedAt),
        timeout_ms: timeoutMs,
      }),
    );

    return Response.json(
      { status: "unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
  }
}
