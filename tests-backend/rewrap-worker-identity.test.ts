/**
 * Phase 2D.2.3: rewrap worker credential and identity isolation.
 *
 * These tests exercise the worker boundary directly against a provisioned
 * disposable database — the REAL `current_user` of the REAL connection, not
 * a mock:
 *
 * - `resolveRewrapWorkerDatabaseUrl` never falls back to the web
 *   `DATABASE_URL`: with only `DATABASE_URL` set it fails closed with
 *   `WORKER_URL_MISSING`.
 * - `assertRewrapWorkerIdentity` accepts a connection presenting
 *   `ponte_rewrap_operator` and rejects the web application principal
 *   (`ponte_app_login` / `ponte_app`), which is the entire privilege
 *   boundary of the worker.
 * - The worker is DORMANT when the approved KMS configuration is absent:
 *   `isRewrapWorkerEnabled` is false and `createRewrapWorkerDekRewrapper`
 *   fails closed with `CONFIG_MISSING`, creating no provider.
 *
 * Principal presentation uses session-level `SET ROLE` on a bootstrap
 * superuser connection (see `principal-pool.ts`). `SET ROLE` changes the
 * effective `current_user` for privilege checking; the bootstrap-authenticated
 * `session_user` remains unchanged. No plaintext password is read or changed
 * and no `ALTER ROLE ... PASSWORD` is ever issued, so the cluster-wide
 * credential state — including a NULL original password — is preserved by
 * construction. The suite captures the stored password verifiers
 * (pg_authid.rolpassword) of the operator and app-login roles before the
 * tests and verifies in teardown that neither was modified; the verifiers
 * are read for equality comparison only — never a plaintext password — and
 * are never logged or printed. These tests verify operator permission
 * behavior, not the production operator credential's login/authentication
 * handshake.
 *
 * The suite requires `PONTE_BOOTSTRAP_DATABASE_URL` and skips with an
 * explicit reason when it is absent.
 */

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { safePool } from "./helpers/safe-pool";
import {
  assertDisposableBootstrapTarget,
  deriveDisposableDatabaseUrl,
  guardedBootstrapClient,
  guardedBootstrapPool,
  guardedDerivedBootstrapPool,
  verifyDerivedDisposableDatabase,
  verifyDisposableBootstrapServer,
} from "./helpers/bootstrap-target";
import { applyMigrations } from "../scripts/migrate";
import {
  APP_LOGIN_ROLE,
  REWRAP_OPERATOR_ROLE,
  provisionDatabasePhase1,
  provisionDatabasePhase2,
} from "../src/server/database-provisioning";
import {
  assertRewrapWorkerIdentity,
  createRewrapWorkerDekRewrapper,
  isRewrapWorkerEnabled,
  RewrapWorkerError,
  REWRAP_WORKER_DATABASE_URL_VARIABLE,
  resolveRewrapWorkerDatabaseUrl,
} from "../src/server/rewrap/worker";
import {
  principalPool,
  readRolePasswordVerifier,
} from "./helpers/principal-pool";

const bootstrapUrl = process.env.PONTE_BOOTSTRAP_DATABASE_URL;
const provisioned = Boolean(bootstrapUrl);

/** Derived-disposable-database policy for this suite's fresh databases. */
const REWRAP_ID_DERIVED_POLICY = { databasePrefix: "ponte_dwiso_" } as const;

let bootstrap: Pool;
let savedWorkerUrl: string | undefined;
let savedWebUrl: string | undefined;
/**
 * The operator and app-login password verifiers (pg_authid.rolpassword)
 * before this suite ran. Captured so teardown can prove no test mutated
 * either cluster-wide credential. The stored verifiers are read for
 * equality comparison only — never plaintext passwords — and are never
 * logged or printed.
 */
let savedOperatorVerifier: string | null = null;
let savedAppLoginVerifier: string | null = null;

before(async () => {
  if (!provisioned) return;
  // `safePool` attaches the no-op `error` listener that prevents an
  // unhandled pool error (a server-terminated idle connection) from
  // crashing the process asynchronously after the test has ended.
  // Fail closed before any connection exists: an unapproved bootstrap
  // target must be rejected before CREATE/DROP DATABASE can be reached.
  assertDisposableBootstrapTarget(bootstrapUrl);
  bootstrap = guardedBootstrapPool(bootstrapUrl, (config) =>
    safePool({ ...config, max: 2 }),
  );
  await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
    bootstrap.query(sql),
  );
  savedWorkerUrl = process.env[REWRAP_WORKER_DATABASE_URL_VARIABLE];
  savedWebUrl = process.env.DATABASE_URL;
  // Capture the cluster-wide credential state BEFORE any test runs. The
  // tests present principals via SET ROLE and issue no ALTER ROLE ...
  // PASSWORD, so these captures are the postcondition baseline.
  savedOperatorVerifier = await readRolePasswordVerifier(
    bootstrap,
    REWRAP_OPERATOR_ROLE,
  );
  savedAppLoginVerifier = await readRolePasswordVerifier(
    bootstrap,
    APP_LOGIN_ROLE,
  );
});

after(async () => {
  if (savedWorkerUrl === undefined) delete process.env[REWRAP_WORKER_DATABASE_URL_VARIABLE];
  else process.env[REWRAP_WORKER_DATABASE_URL_VARIABLE] = savedWorkerUrl;
  if (savedWebUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedWebUrl;
  try {
    // Prove no test left a mutated credential behind. The stored verifiers
    // are read for equality comparison only; a mismatch fails with a
    // message that does not expose either value.
    if (provisioned) {
      const operatorAfter = await readRolePasswordVerifier(
        bootstrap,
        REWRAP_OPERATOR_ROLE,
      );
      const appLoginAfter = await readRolePasswordVerifier(
        bootstrap,
        APP_LOGIN_ROLE,
      );
      assert.ok(
        operatorAfter === savedOperatorVerifier,
        "the operator credential state was modified by the suite and must be restored",
      );
      assert.ok(
        appLoginAfter === savedAppLoginVerifier,
        "the application-login credential state was modified by the suite and must be restored",
      );
    }
  } finally {
    // Always close the bootstrap pool, even if an equality assertion above
    // throws — a credential mismatch must surface as a test failure, not as
    // a leaked connection.
    await bootstrap?.end().catch(() => {});
  }
});

async function superuser(sql: string, values: unknown[] = []) {
  const client = await bootstrap!.connect();
  try {
    return await client.query(sql, values as never[]);
  } finally {
    client.release();
  }
}

async function freshDatabase(prefix: string): Promise<{ name: string; url: string }> {
  // Re-verify immediately before CREATE DATABASE on a dedicated connection.
  assertDisposableBootstrapTarget(bootstrapUrl);
  const name = `ponte_dwiso_${prefix}_${randomUUID().slice(0, 8)}`;
  const client = await bootstrap!.connect();
  try {
    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
      client.query(sql),
    );
    await client.query(`CREATE DATABASE ${name}`);
  } finally {
    client.release();
  }
  const url = bootstrapUrl!.replace(/\/[^/]*$/, `/${name}`);
  return { name, url };
}

async function dropDatabase(name: string): Promise<void> {
  // Re-verify immediately before DROP DATABASE on a dedicated connection.
  assertDisposableBootstrapTarget(bootstrapUrl);
  const client = await bootstrap!.connect();
  try {
    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
      client.query(sql),
    );
    await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } finally {
    client.release();
  }
}

/**
 * A principal-presentation pool for a DERIVED database. The derivation is
 * re-validated (approved bootstrap authority, `ponte_dwiso_` prefix,
 * bootstrap role) BEFORE any pool exists, and the derived target's server
 * identity is verified on a real connection to that exact database before
 * the principal pool — whose onConnect hook pins every connection with
 * `SET ROLE` — is created. The identity check must observe the
 * authenticated bootstrap role, so it runs on the un-pinned verification
 * connection; the principal pool then authenticates with the very same
 * already-verified URL.
 */
async function derivedPrincipalPool(
  dbname: string,
  role: string,
): Promise<Pool> {
  const url = deriveDisposableDatabaseUrl(
    bootstrapUrl,
    dbname,
    REWRAP_ID_DERIVED_POLICY,
  );
  const verifyPool = guardedDerivedBootstrapPool(
    bootstrapUrl,
    dbname,
    REWRAP_ID_DERIVED_POLICY,
    (config) => safePool({ ...config, max: 1 }),
  );
  try {
    const probe = await verifyPool.connect();
    try {
      await verifyDerivedDisposableDatabase(
        bootstrapUrl,
        dbname,
        (identitySql) => probe.query(identitySql),
        REWRAP_ID_DERIVED_POLICY,
      );
    } finally {
      probe.release();
    }
  } finally {
    await verifyPool.end().catch(() => {});
  }
  return principalPool(url, role);
}

describe("rewrap worker credential and identity isolation", { skip: !provisioned }, () => {
  const databases: string[] = [];
  const testPools: Pool[] = [];

  after(async () => {
    // Close every pool before dropping the databases: dropping a database
    // terminates its connections, and a still-open pool would surface that as
    // an uncaught asynchronous error after the tests ended.
    await Promise.all(testPools.map((pool) => pool.end().catch(() => {})));
    testPools.length = 0;
    for (const name of databases) await dropDatabase(name).catch(() => {});
  });

  test("the worker URL is required and never falls back to DATABASE_URL", () => {
    delete process.env[REWRAP_WORKER_DATABASE_URL_VARIABLE];
    // Only the web connection string is present — the worker must NOT use it.
    process.env.DATABASE_URL = "postgres://some-web-principal@localhost:54329/db";
    assert.throws(
      () => resolveRewrapWorkerDatabaseUrl(),
      (error: unknown) =>
        error instanceof RewrapWorkerError && error.code === "WORKER_URL_MISSING",
    );
  });

  test("the worker resolves its own dedicated URL when present", () => {
    const dedicated = "postgres://ponte_rewrap_operator@localhost:54329/db";
    process.env[REWRAP_WORKER_DATABASE_URL_VARIABLE] = dedicated;
    assert.equal(resolveRewrapWorkerDatabaseUrl(), dedicated);
  });

  test("worker identity gate accepts ponte_rewrap_operator and rejects the web principal", async () => {
    const fresh = await freshDatabase("identity");
    databases.push(fresh.name);
    // Derived BOOTSTRAP-ROLE connection: derived policy before the pool
    // exists, identity verified on this pool before its first mutation.
    const provisioningPool = guardedDerivedBootstrapPool(
      bootstrapUrl,
      fresh.name,
      REWRAP_ID_DERIVED_POLICY,
      (config) => safePool({ ...config, max: 2 }),
    );
    await verifyDerivedDisposableDatabase(
      bootstrapUrl,
      fresh.name,
      (identitySql) => provisioningPool.query(identitySql),
      REWRAP_ID_DERIVED_POLICY,
    );
    testPools.push(provisioningPool);
    await provisionDatabasePhase1(provisioningPool, {
      allowScratchSchemaCreates: true,
    });
    await applyMigrations(provisioningPool);
    await provisionDatabasePhase2(provisioningPool, {
      allowScratchSchemaCreates: true,
    });

    // The real operator principal is accepted. The connection authenticates
    // as the bootstrap superuser and presents `ponte_rewrap_operator` via
    // session-level SET ROLE, so `current_user` is the actual operator
    // principal. No plaintext password is read or changed.
    const operatorPool = await derivedPrincipalPool(
      fresh.name,
      REWRAP_OPERATOR_ROLE,
    );
    try {
      await assertRewrapWorkerIdentity(operatorPool); // resolves, no throw
    } finally {
      await operatorPool.end().catch(() => {});
    }

    // The application login principal is rejected: the web process never
    // presents the operator credential. The web process authenticates as
    // `ponte_app_login` (ponte_app itself is NOLOGIN).
    const appPool = await derivedPrincipalPool(fresh.name, APP_LOGIN_ROLE);
    try {
      await assert.rejects(
        () => assertRewrapWorkerIdentity(appPool),
        (error: unknown) =>
          error instanceof RewrapWorkerError && error.code === "IDENTITY_MISMATCH",
      );
    } finally {
      await appPool.end().catch(() => {});
    }
  });

  test("the worker is dormant and fails closed with CONFIG_MISSING when KMS config is absent", () => {
    // The approved KMS configuration is absent in this environment, so the
    // worker must stay dormant: the enabled gate is false and the rewrapper
    // factory refuses rather than constructing an unapproved provider.
    assert.equal(isRewrapWorkerEnabled(), false);
    assert.throws(
      () => createRewrapWorkerDekRewrapper(),
      (error: unknown) =>
        error instanceof RewrapWorkerError && error.code === "CONFIG_MISSING",
    );
  });
});
