/**
 * Phase 2D.2.5A: real password-authentication test for `ponte_rewrap_operator`.
 *
 * This test establishes REAL password-based authentication — not simulated
 * via SET ROLE — against a SEPARATE disposable PostgreSQL cluster. Role
 * passwords are cluster-wide shared state, so a second database on the same
 * cluster is NOT sufficient isolation. This test requires an independently
 * isolated CI PostgreSQL service, provided via `PONTE_ISOLATED_REWRAP_AUTH_DATABASE_URL`.
 *
 * In the isolated cluster:
 *   1. The real worker role is provisioned through the approved provisioning
 *      path (Phase 1 + migrations).
 *   2. An ephemeral test-only password is generated and set ONLY on the
 *      isolated cluster's `ponte_rewrap_operator` role.
 *   3. A real PostgreSQL connection is established using a connection string
 *      with that password (SCRAM-SHA-256).
 *   4. session_user and current_user are verified to be `ponte_rewrap_operator`.
 *   5. The existing `assertRewrapWorkerIdentity()` accepts the real connection.
 *   6. A wrong password is rejected by PostgreSQL authentication.
 *
 * The generated password and connection string are NEVER logged, printed, or
 * included in assertion messages.
 *
 * The disposable cluster is destroyed by the CI service container when the
 * job ends, regardless of test outcome.
 *
 * When `PONTE_ISOLATED_REWRAP_AUTH_DATABASE_URL` is absent, the suite skips
 * with an explicit reason.
 */

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { safePool } from "./helpers/safe-pool";
import {
  assertDisposableBootstrapTarget,
  guardedBootstrapPool,
  verifyDisposableBootstrapServer,
  withPoolIdentityVerification,
} from "./helpers/bootstrap-target";
import { applyMigrations } from "../scripts/migrate";
import {
  APP_LOGIN_ROLE,
  MIGRATOR_ROLE,
  REWRAP_OPERATOR_ROLE,
  provisionDatabasePhase1,
} from "../src/server/database-provisioning";
import {
  assertRewrapWorkerIdentity,
  REWRAP_WORKER_PRINCIPAL,
} from "../src/server/rewrap/worker";

const isolatedUrl = process.env.PONTE_ISOLATED_REWRAP_AUTH_DATABASE_URL;

/**
 * Exact-address discovery variable for the ISOLATED rewrap-auth cluster
 * (host port 5433). The main service's discovered address
 * (`PONTE_CI_POSTGRES_SERVER_ADDR`) is never accepted as proof of this
 * cluster's identity: the workflow discovers each host port's container
 * separately, and verification below fails closed if this variable is
 * missing or malformed.
 */
const ISOLATED_CI_ADDRESS_VARIABLE = "PONTE_CI_ISOLATED_POSTGRES_SERVER_ADDR";

/** Verifies the isolated cluster's server identity before a mutation. */
async function verifyIsolatedServer(pool: Pool): Promise<void> {
  await verifyDisposableBootstrapServer(isolatedUrl, (sql) => pool.query(sql), {
    addressVariable: ISOLATED_CI_ADDRESS_VARIABLE,
  });
}
const provisioned = Boolean(isolatedUrl);

let superuserPool: Pool | undefined;
let operatorPool: Pool | undefined;

/**
 * Generates an ephemeral password. Held only in a local variable — never
 * logged, printed, or included in any assertion message.
 */
function generateEphemeralPassword(): string {
  return randomBytes(32).toString("base64");
}

/**
 * Renders a value as a safe SQL string literal for `ALTER ROLE ... PASSWORD`.
 * PostgreSQL's grammar for `ALTER ROLE ... PASSWORD` requires a string
 * constant (`sconst`) — bind parameters are NOT accepted in this position, so
 * the value must be inlined. The value is escaped for single quotes; the
 * generated ephemeral passwords are base64 and contain no quotes, but the
 * escaping keeps the statement correct for any input. The password is never
 * logged or included in assertion messages.
 */
function quoteSqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Parses a connection string into a safe superuser Pool. The password in the
 * URL is passed to pg directly; it is never logged.
 */
function createSuperuserPool(connectionString: string): Pool {
  // Layer 1 (profile gate) runs before the pool exists: an unapproved
  // isolated target must be rejected before any CREATE/ALTER ROLE below.
  // The pool's per-connection identity hook verifies every physical client
  // against the ISOLATED cluster's exact discovered address — the main
  // service's address is never accepted as proof of this cluster.
  assertDisposableBootstrapTarget(connectionString);
  return guardedBootstrapPool(
    connectionString,
    (config) => safePool({ ...config, max: 2 }),
    { addressVariable: ISOLATED_CI_ADDRESS_VARIABLE },
  );
}

before(async () => {
  if (!provisioned || !isolatedUrl) return;
  superuserPool = createSuperuserPool(isolatedUrl);

  // Create the three provider-managed login fixtures on the isolated
  // cluster before provisioning. Phase 1 requires these identities to
  // exist before any mutation and fails closed if absent. The isolated
  // cluster is a fresh disposable PostgreSQL with no provider control
  // plane, so we create them as test-only fixtures (idempotent — ALTER
  // ROLE if the role already exists, CREATE ROLE otherwise). This is
  // test setup only — production provisioning never creates provider
  // logins through SQL.
  const fixtureSpecs: [string, string][] = [
    [APP_LOGIN_ROLE, "LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS"],
    [MIGRATOR_ROLE, "LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS"],
    [REWRAP_OPERATOR_ROLE, "LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS"],
  ];
  await verifyIsolatedServer(superuserPool);
  for (const [role, attrs] of fixtureSpecs) {
    const exists = await superuserPool
      .query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role])
      .then((r) => (r.rowCount ?? 0) > 0)
      .catch(() => false);
    if (exists) {
      await verifyIsolatedServer(superuserPool);
      await superuserPool.query(`ALTER ROLE ${role} ${attrs}`).catch(() => {});
    } else {
      await verifyIsolatedServer(superuserPool);
      await superuserPool.query(`CREATE ROLE ${role} ${attrs}`);
    }
  }
});

after(async () => {
  await superuserPool?.end().catch(() => {});
  await operatorPool?.end().catch(() => {});
  superuserPool = undefined;
  operatorPool = undefined;
});

const skipReason = !provisioned
  ? "PONTE_ISOLATED_REWRAP_AUTH_DATABASE_URL not set (isolated cluster required)"
  : false;

describe("rewrap worker real password authentication", { skip: skipReason }, () => {
  test("provision, set password, and authenticate as ponte_rewrap_operator", async () => {
    if (!superuserPool) throw new Error("superuser pool not initialized");

    // (1) Provision the real worker role through the approved provisioning
    // path on the isolated cluster. Phase 1 creates ponte_rewrap_operator
    // as LOGIN NOINHERIT without a password.
    await verifyIsolatedServer(superuserPool);
    await provisionDatabasePhase1(superuserPool, {
      allowScratchSchemaCreates: true,
    });

    // (2) Apply migrations to create the sidecar table and SECURITY DEFINER
    // functions. This is required for the worker identity to be fully
    // provisioned.
    await verifyIsolatedServer(superuserPool);
    await applyMigrations(superuserPool);

    // (3) Generate an ephemeral test-only password and set it ONLY on the
    // isolated cluster's operator role. This does NOT touch the shared CI
    // cluster's role password.
    const ephemeralPassword = generateEphemeralPassword();
    await verifyIsolatedServer(superuserPool);
    await superuserPool.query(
      `ALTER ROLE ${REWRAP_OPERATOR_ROLE} PASSWORD ${quoteSqlLiteral(ephemeralPassword)}`,
    );

    // (4) Connect using a real PostgreSQL connection string with the
    // ephemeral password. SCRAM-SHA-256 authentication is negotiated by
    // the server. The connection string is constructed in-memory and never
    // logged.
    // Extract host, port, and database from the superuser URL to build the
    // operator connection string on the same cluster. The ephemeral password
    // is base64 and may contain characters (e.g. "/") that are illegal in a
    // URL, so it MUST be URL-encoded before being placed in the connection
    // string; otherwise `new URL` raises ERR_INVALID_URL.
    const operatorUrl = isolatedUrl!.replace(
      /^postgres:\/\/[^@]+@/,
      `postgres://${REWRAP_OPERATOR_ROLE}:${encodeURIComponent(ephemeralPassword)}@`,
    );

    // Verify every operator-pool physical connection against the isolated
    // target before it can serve a query. The URL rewrite selects credentials;
    // only this server-side hook establishes the actual role, database and
    // isolated server address.
    operatorPool = safePool(withPoolIdentityVerification(
      { connectionString: operatorUrl, max: 2 },
      (query) => verifyDisposableBootstrapServer(operatorUrl, query, {
        expectedRole: REWRAP_WORKER_PRINCIPAL,
        addressVariable: ISOLATED_CI_ADDRESS_VARIABLE,
      }),
    ));

    // (5) Verify the connection succeeds and reports the correct principal.
    const identityResult = await operatorPool.query(
      "SELECT session_user AS session_user, current_user AS current_user",
    );
    const row = identityResult.rows[0] as {
      session_user: string;
      current_user: string;
    };
    assert.equal(
      row.session_user,
      REWRAP_WORKER_PRINCIPAL,
      "session_user must be ponte_rewrap_operator with real password authentication",
    );
    assert.equal(
      row.current_user,
      REWRAP_WORKER_PRINCIPAL,
      "current_user must be ponte_rewrap_operator with real password authentication",
    );

    // (6) Verify the existing assertRewrapWorkerIdentity accepts the actual
    // connection. This is the same function used at worker startup.
    await assertRewrapWorkerIdentity(operatorPool);
  });

  test("a wrong password is rejected by PostgreSQL authentication", async () => {
    if (!superuserPool) throw new Error("superuser pool not initialized");

    // Provision if not already done (test may run independently).
    const provisionCheck = await superuserPool.query(
      `SELECT 1 FROM pg_roles WHERE rolname = $1`,
      [REWRAP_OPERATOR_ROLE],
    );
    if (provisionCheck.rowCount === 0) {
      await verifyIsolatedServer(superuserPool);
      await provisionDatabasePhase1(superuserPool, {
        allowScratchSchemaCreates: true,
      });
      await verifyIsolatedServer(superuserPool);
      await applyMigrations(superuserPool);
    }

    // Generate a password, set it, then attempt to connect with a DIFFERENT
    // (wrong) password. The wrong password must be rejected by PostgreSQL
    // authentication (PG 28P01 invalid_password).
    const correctPassword = generateEphemeralPassword();
    await verifyIsolatedServer(superuserPool);
    await superuserPool.query(
      `ALTER ROLE ${REWRAP_OPERATOR_ROLE} PASSWORD ${quoteSqlLiteral(correctPassword)}`,
    );

    const wrongPassword = generateEphemeralPassword();
    // Ensure the wrong password differs from the correct one.
    assert.notEqual(wrongPassword, correctPassword);

    // URL-encode the password before placing it in the connection string
    // (base64 may contain "/", which is illegal unencoded in a URL).
    const wrongUrl = isolatedUrl!.replace(
      /^postgres:\/\/[^@]+@/,
      `postgres://${REWRAP_OPERATOR_ROLE}:${encodeURIComponent(wrongPassword)}@`,
    );

    // Narrow exception (non-bootstrap role): the deliberate wrong-password
    // variant of the operator URL — same credential-only rewrite, same
    // approved isolated profile database; it must fail authentication and
    // never carries the bootstrap role.
    const wrongPool = safePool({ connectionString: wrongUrl, max: 1 });
    try {
      // The query must fail with an authentication error.
      await assert.rejects(
        () => wrongPool.query("SELECT 1"),
        (error: unknown) => {
          const pgError = error as { code?: string };
          // PostgreSQL 28P01 = invalid_password
          return pgError.code === "28P01";
        },
      );
    } finally {
      await wrongPool.end().catch(() => {});
    }
  });

  test("the worker identity gate rejects a connection presenting the wrong principal", async () => {
    if (!superuserPool) throw new Error("superuser pool not initialized");

    // Connect as the superuser and verify the identity gate rejects it.
    // The superuser is NOT ponte_rewrap_operator, so the gate must fail
    // closed with IDENTITY_MISMATCH.
    await assert.rejects(
      () => assertRewrapWorkerIdentity(superuserPool!),
      (error: unknown) => {
        return (
          error instanceof Error &&
          error.name === "RewrapWorkerError" &&
          (error as { code?: string }).code === "IDENTITY_MISMATCH"
        );
      },
    );
  });
});
