import "server-only";

import { Pool } from "pg";
import {
  loadDatabaseCaCertificate,
  parseDatabasePoolingMode,
  parseRuntimeDatabaseUrl,
  runtimeDatabaseConfigFailureText,
  runtimePoolOptions,
} from "./database-config";

/**
 * The one shared `pg` pool for the application runtime.
 *
 * A *hosted* runtime (Render sets `RENDER=true`) must satisfy the transport
 * policy in `database-config.ts`: verified TLS, no URL parameter that could
 * override the pool's session settings. The provider/pooling mode is selected
 * by `PONTE_DATABASE_POOLING`:
 *
 * - `neon-pooler` (default): the Neon pooled (`-pooler`) endpoint, preserved
 *   unchanged from the existing deployment.
 * - `aiven-direct`: the Aiven direct PostgreSQL Service endpoint. The Pool is
 *   built from explicit parameters with no `connectionString` key, so no URL
 *   query parameter can override the TLS configuration.
 *
 * A hosted process with a non-conforming URL fails here, before its first
 * query, with a reason code instead of a driver message.
 *
 * Local development and the test runners deliberately keep the historical
 * options: they point at a disposable loopback PostgreSQL with no TLS, which
 * the hosted policy correctly refuses.
 *
 * `NODE_ENV=production` is **not** the selector. `next build` evaluates the
 * route modules with `NODE_ENV=production` while no database is necessarily
 * configured, and the CI browser suite runs a development server against a
 * loopback database.
 *
 * The pool is created **lazily**. Render evaluates the route modules during
 * `next build` with `RENDER=true` but without the runtime secrets: the
 * database URL and the pooling selector are environment variables and the
 * Aiven project CA certificate is a Render Secret File, all of which exist
 * only at runtime. An eager pool would run the hosted validation at import
 * time and abort the build with a configuration error before the service
 * ever starts. Importing this module (and every module that consumes or
 * re-exports `pool`) therefore reads no database configuration at all; the
 * pool and the full hosted validation initialise on the first actual pool
 * access at runtime. A misconfigured hosted process still fails closed on
 * that first operation with exactly the reason code it would have failed
 * with at import before.
 */
const hostedRuntime = process.env.RENDER === "true";

function createPool(): Pool {
  if (!hostedRuntime) {
    return new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 5,
      connectionTimeoutMillis: 5000,
      statement_timeout: 10000,
      idle_in_transaction_session_timeout: 10000,
    });
  }

  // Parse the provider/pooling selector. Fail closed on an invalid value.
  const poolingMode = parseDatabasePoolingMode(process.env);
  if (!poolingMode.ok) {
    throw new Error(
      "PONTE database configuration is invalid: PONTE_DATABASE_POOLING must be either 'neon-pooler' or 'aiven-direct'.",
    );
  }

  // `process.env` carries the value; `undefined` must stay `undefined` (and not
  // become the string "undefined") so the reason code names the real problem.
  const parsed = parseRuntimeDatabaseUrl(
    { DATABASE_URL: process.env.DATABASE_URL },
    { requirePooled: true, mode: poolingMode.mode },
  );
  if (!parsed.ok) {
    // Fail closed with the reason code only: the URL never reaches a log.
    throw new Error(
      `PONTE database configuration is invalid: ${parsed.reason} — ${runtimeDatabaseConfigFailureText[parsed.reason]}`,
    );
  }

  // For Aiven direct mode, the project CA certificate is mandatory. The
  // path must be configured, the file must exist and be readable, and the
  // PEM must be structurally valid. Any missing prerequisite fails closed —
  // no system-root fallback.
  let ca: string | undefined;
  if (parsed.config.mode === "aiven-direct") {
    const caResult = loadDatabaseCaCertificate(process.env, true);
    if (!caResult.ok) {
      throw new Error(
        `PONTE database configuration is invalid: ${caResult.reason} — ${runtimeDatabaseConfigFailureText[caResult.reason]}`,
      );
    }
    ca = caResult.ca;
  }

  return new Pool(runtimePoolOptions(parsed.config, ca));
}

const globalDb = globalThis as unknown as {
  pontePool?: Pool;
  pontePoolErrorHandlerAttached?: boolean;
};

/**
 * Creates the shared pool on first use and keeps it as the process-wide
 * singleton. All hosted configuration validation runs here, on the first
 * actual pool access — never at module import.
 */
function initializePool(): Pool {
  const existing = globalDb.pontePool;
  if (existing) return existing;
  const created = createPool();
  globalDb.pontePool = created;
  attachPoolErrorHandler(created);
  return created;
}

/**
 * `pg` emits `error` on the *pool* when an **idle** backend connection is lost
 * — for example when a Neon compute suspends after five idle minutes, when
 * PgBouncer closes a server connection, or when Render restarts the service.
 * Node's EventEmitter throws on an unhandled `error` event, which would
 * terminate the web process. This listener keeps the process alive: `pg-pool`
 * has already discarded the dead client before emitting, and the next query
 * opens a fresh connection and wakes the Neon compute.
 *
 * Nothing is logged on purpose: the emitted error can carry driver-level
 * detail, and this module must not become a place where connection information
 * reaches a log.
 */
function attachPoolErrorHandler(pool: Pool): void {
  if (globalDb.pontePoolErrorHandlerAttached) return;
  pool.on("error", () => {});
  globalDb.pontePoolErrorHandlerAttached = true;
}

/**
 * The shared pool, exposed as a lazy proxy over the real `pg` Pool.
 *
 * The proxy performs no work at import. The first property access — a
 * `pool.query`, `pool.connect`, `pool.end` or `pool.on` call, or any other
 * property read — initialises the pool on demand and forwards to the real
 * instance. Methods are bound to the pool so every existing call site keeps
 * the exact `pg` semantics and `this` binding, and plain properties (such as
 * `pool.options`) read through unchanged. The exported type stays `Pool`, so
 * the TypeScript contract consumed by `repository.ts`, `health.ts`, `auth.ts`
 * and `external-identities.ts` is unchanged.
 *
 * The `set` and `has` traps forward to the real instance as well: the
 * backend suite swaps `pool.connect` for a controlled client while exercising
 * the read-only repository helpers, and that swap must reach the actual pool
 * exactly as it did when the pool was a plain eagerly created object.
 */
export const pool = new Proxy({} as Pool, {
  get(_target, property) {
    const instance = initializePool();
    const value = Reflect.get(instance, property, instance);
    return typeof value === "function" ? value.bind(instance) : value;
  },
  set(_target, property, value) {
    const instance = initializePool();
    return Reflect.set(instance, property, value);
  },
  has(_target, property) {
    const instance = initializePool();
    return Reflect.has(instance, property);
  },
}) as Pool;
