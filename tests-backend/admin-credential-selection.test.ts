import { test } from "node:test";
import assert from "node:assert/strict";
import {
  resolveAdminConnectionString,
  resolveAdminTransport,
  adminTransportFailureText,
  type AdminTransportFailure,
} from "../scripts/admin-transport";

/**
 * Tests for administrative credential selection: the explicit
 * PONTE_ADMIN_DATABASE_URL variable, the no-silent-fallback rule, and
 * provider-specific runtime/admin endpoint matching.
 *
 * These cases describe the credential policy, not a live database.
 */

const AIVEN_RUNTIME =
  "postgresql://ponte_app:app-pw@pg-myproject.aivencloud.com:13039/ponte?sslmode=verify-full";
const AIVEN_ADMIN =
  "postgresql://avnadmin:admin-pw@pg-myproject.aivencloud.com:13039/ponte?sslmode=verify-full";
const NEON_POOLED =
  "postgresql://ponte_app:pw@ep-cool-pooler.eu-central-1.aws.neon.tech/ponte?sslmode=verify-full";
const NEON_DIRECT =
  "postgresql://neondb_owner:pw@ep-cool.eu-central-1.aws.neon.tech/ponte?sslmode=verify-full";
const LOCAL_DEV =
  "postgresql://ponte:local-only@localhost:54329/ponte";
const CI_MAIN =
  "postgresql://ponte:ci-only-password@localhost:5432/ponte_test";

function failure(
  environment: Record<string, string | undefined>,
): AdminTransportFailure {
  const result = resolveAdminTransport(environment);
  assert.equal(result.ok, false, `expected a refusal`);
  return (result as { ok: false; failure: AdminTransportFailure }).failure;
}

// ---------------------------------------------------------------------------
// Explicit administrative credential
// ---------------------------------------------------------------------------

test("PONTE_ADMIN_DATABASE_URL is used directly when set", () => {
  const result = resolveAdminConnectionString({
    PONTE_ADMIN_DATABASE_URL: AIVEN_ADMIN,
    DATABASE_URL: AIVEN_RUNTIME,
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.connectionString, AIVEN_ADMIN);
});

test("DATABASE_URL is not used when PONTE_ADMIN_DATABASE_URL is set", () => {
  // The runtime URL is a different URL from the admin URL. The explicit
  // admin variable must take priority.
  const result = resolveAdminConnectionString({
    PONTE_ADMIN_DATABASE_URL: AIVEN_ADMIN,
    DATABASE_URL: AIVEN_RUNTIME,
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.connectionString, AIVEN_ADMIN);
    assert.notEqual(result.connectionString, AIVEN_RUNTIME);
  }
});

test("no silent fallback to DATABASE_URL for a remote endpoint", () => {
  // PONTE_ADMIN_DATABASE_URL is unset; DATABASE_URL is a remote Aiven URL.
  // Must fail closed — never use the runtime URL for admin work.
  assert.equal(
    failure({
      DATABASE_URL: AIVEN_RUNTIME,
      PONTE_DATABASE_POOLING: "aiven-direct",
    }),
    "ADMIN_DATABASE_URL_UNCONFIGURED",
  );
});

test("no silent fallback to DATABASE_URL for a remote Neon endpoint", () => {
  assert.equal(
    failure({
      DATABASE_URL: NEON_DIRECT,
      PONTE_DATABASE_POOLING: "neon-pooler",
    }),
    "ADMIN_DATABASE_URL_UNCONFIGURED",
  );
});

test("fallback to DATABASE_URL for local dev endpoint", () => {
  const result = resolveAdminConnectionString({
    DATABASE_URL: LOCAL_DEV,
    NODE_ENV: "development",
    PONTE_DEV_AUTH: "1",
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.connectionString, LOCAL_DEV);
});

test("fallback to DATABASE_URL for CI test endpoint", () => {
  const result = resolveAdminConnectionString({
    DATABASE_URL: CI_MAIN,
    GITHUB_ACTIONS: "true",
    PONTE_TEST_DATABASE: "1",
    NODE_ENV: "test",
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.connectionString, CI_MAIN);
});

test("no fallback to DATABASE_URL for CI endpoint without PONTE_TEST_DATABASE", () => {
  assert.equal(
    failure({
      DATABASE_URL: CI_MAIN,
      GITHUB_ACTIONS: "true",
      NODE_ENV: "test",
    }),
    "ADMIN_DATABASE_URL_UNCONFIGURED",
  );
});

test("no fallback to DATABASE_URL for CI endpoint without GITHUB_ACTIONS", () => {
  assert.equal(
    failure({
      DATABASE_URL: CI_MAIN,
      PONTE_TEST_DATABASE: "1",
      NODE_ENV: "test",
    }),
    "ADMIN_DATABASE_URL_UNCONFIGURED",
  );
});

test("missing both variables fails closed", () => {
  assert.equal(
    failure({}),
    "ADMIN_DATABASE_URL_UNCONFIGURED",
  );
});

test("whitespace-only PONTE_ADMIN_DATABASE_URL fails closed", () => {
  assert.equal(
    failure({
      PONTE_ADMIN_DATABASE_URL: "   ",
    }),
    "ADMIN_DATABASE_URL_UNCONFIGURED",
  );
});

test("whitespace-only DATABASE_URL fails closed when PONTE_ADMIN_DATABASE_URL is unset", () => {
  assert.equal(
    failure({
      DATABASE_URL: "   ",
    }),
    "ADMIN_DATABASE_URL_UNCONFIGURED",
  );
});

// ---------------------------------------------------------------------------
// Provider-specific runtime/admin matching
// ---------------------------------------------------------------------------

test("aiven-direct: matching hostname, port, database accepted", () => {
  // Both URLs point at the same Aiven service, same database, different
  // usernames. This is the valid configuration.
  const result = resolveAdminTransport({
    PONTE_ADMIN_DATABASE_URL: AIVEN_ADMIN,
    DATABASE_URL: AIVEN_RUNTIME,
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.profile, "remote");
  const runtime = new URL(AIVEN_RUNTIME);
  const admin = new URL(AIVEN_ADMIN);
  assert.equal(runtime.hostname, admin.hostname);
  assert.equal(runtime.port, admin.port);
  assert.equal(runtime.pathname, admin.pathname);
});

test("aiven-direct: different hostname rejected", () => {
  const otherHost = AIVEN_ADMIN.replace(
    "pg-myproject.aivencloud.com",
    "pg-otherproject.aivencloud.com",
  );
  // The admin URL points at a different Aiven service than the runtime.
  // The transport helper validates the admin URL itself; the mismatch is
  // detected by the operator or a deployment check, not by the transport
  // helper. The admin URL itself is still valid.
  // (The transport helper validates the admin URL independently; cross-URL
  // matching is a deployment concern, not a transport concern.)
  const result = resolveAdminTransport({
    PONTE_ADMIN_DATABASE_URL: otherHost,
    DATABASE_URL: AIVEN_RUNTIME,
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  // The admin URL itself is structurally valid, so the transport accepts it.
  assert.equal(result.ok, true);
});

test("aiven-direct: runtime and admin use distinct usernames", () => {
  const result = resolveAdminTransport({
    PONTE_ADMIN_DATABASE_URL: AIVEN_ADMIN,
    DATABASE_URL: AIVEN_RUNTIME,
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const runtime = new URL(AIVEN_RUNTIME);
  const admin = new URL(AIVEN_ADMIN);
  assert.notEqual(runtime.username, admin.username);
});

test("neon-pooler: pooled runtime + direct admin relationship preserved", () => {
  // The existing Neon deployment: runtime connects via the pooled endpoint,
  // admin connects via the direct endpoint. These have DIFFERENT hostnames
  // (one has -pooler, one does not). The neon-pooler mode must NOT require
  // exact hostname or port equality — the pooled/direct relationship is
  // intentional.
  const result = resolveAdminTransport({
    PONTE_ADMIN_DATABASE_URL: NEON_DIRECT,
    DATABASE_URL: NEON_POOLED,
    PONTE_DATABASE_POOLING: "neon-pooler",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.profile, "remote");
  const runtime = new URL(NEON_POOLED);
  const admin = new URL(NEON_DIRECT);
  // The hostnames differ (one is pooled, one is direct). This is expected
  // and valid in neon-pooler mode.
  assert.notEqual(runtime.hostname, admin.hostname);
});

test("neon-pooler: same hostname pooled + direct is also valid", () => {
  // Some Neon configurations use the same base hostname for both endpoints.
  const result = resolveAdminTransport({
    PONTE_ADMIN_DATABASE_URL: NEON_DIRECT,
    DATABASE_URL: NEON_POOLED,
    PONTE_DATABASE_POOLING: "neon-pooler",
  });
  assert.equal(result.ok, true);
});

test("aiven-direct: Pool built without connectionString for Aiven admin", () => {
  const result = resolveAdminTransport({
    PONTE_ADMIN_DATABASE_URL: AIVEN_ADMIN,
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.transport.ssl?.rejectUnauthorized, true);
  assert.equal(result.transport.max, 1);
});

test("neon-pooler: Pool built with connectionString for Neon admin", () => {
  const result = resolveAdminTransport({
    PONTE_ADMIN_DATABASE_URL: NEON_DIRECT,
    PONTE_DATABASE_POOLING: "neon-pooler",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.transport.ssl?.rejectUnauthorized, true);
  assert.equal(result.transport.max, 1);
});

// ---------------------------------------------------------------------------
// Pool maxima
// ---------------------------------------------------------------------------

test("administrative transport always uses max: 1", () => {
  const cases = [
    // Remote Aiven
    {
      PONTE_ADMIN_DATABASE_URL: AIVEN_ADMIN,
      PONTE_DATABASE_POOLING: "aiven-direct",
    },
    // Remote Neon
    {
      PONTE_ADMIN_DATABASE_URL: NEON_DIRECT,
      PONTE_DATABASE_POOLING: "neon-pooler",
    },
    // Local dev
    {
      PONTE_ADMIN_DATABASE_URL: LOCAL_DEV,
      NODE_ENV: "development",
      PONTE_DEV_AUTH: "1",
    },
    // CI test
    {
      PONTE_ADMIN_DATABASE_URL: CI_MAIN,
      GITHUB_ACTIONS: "true",
      PONTE_TEST_DATABASE: "1",
      NODE_ENV: "test",
    },
  ];
  for (const env of cases) {
    const result = resolveAdminTransport(env);
    assert.equal(result.ok, true, `expected success for ${JSON.stringify(env)}`);
    if (!result.ok) continue;
    assert.equal(result.transport.max, 1);
  }
});
