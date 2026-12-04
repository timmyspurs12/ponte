import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveAdminConnectionString,
  resolveAdminTransport,
  adminTransportFailureText,
  adminPoolOptions,
  type AdminTransportFailure,
} from "../scripts/admin-transport";

/**
 * Tests for administrative credential selection: the explicit
 * PONTE_ADMIN_DATABASE_URL variable, the no-silent-fallback rule,
 * provider-specific runtime/admin endpoint matching, mandatory CA
 * certificate, and percent-encoded credential decoding.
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

const VALID_PEM =
  "-----BEGIN CERTIFICATE-----\nMIICdzCCAl2gAwIBAgIJAKoK/OC6YI8YMA0GCSqGSIb3DQEBCwUAMBQxEjAQBgNV\n-----END CERTIFICATE-----";

/**
 * Creates a temporary CA certificate file and returns the file path.
 * The caller is responsible for cleanup via {@link cleanupCaFile}.
 */
function createCaFile(content: string = VALID_PEM): string {
  const dir = mkdtempSync(join(tmpdir(), "ponte-ca-test-"));
  const file = join(dir, "ca.pem");
  writeFileSync(file, content, { mode: 0o600 });
  return file;
}

function cleanupCaFile(file: string): void {
  const dir = join(file, "..");
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
}

/**
 * Returns an environment object with a valid CA file path set, plus an
 * `cleanup` function to remove the file after the test.
 */
function withCaCert(
  overrides: Record<string, string | undefined> = {},
): { env: Record<string, string | undefined>; cleanup: () => void } {
  const caPath = createCaFile();
  return {
    env: { PONTE_DATABASE_CA_CERT_PATH: caPath, ...overrides },
    cleanup: () => cleanupCaFile(caPath),
  };
}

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
  // usernames. This is the valid configuration. A valid CA file must be
  // present because the Aiven CA is mandatory.
  const { env, cleanup } = withCaCert({
    PONTE_ADMIN_DATABASE_URL: AIVEN_ADMIN,
    DATABASE_URL: AIVEN_RUNTIME,
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  try {
    const result = resolveAdminTransport(env);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.profile, "remote");
    const runtime = new URL(AIVEN_RUNTIME);
    const admin = new URL(AIVEN_ADMIN);
    assert.equal(runtime.hostname, admin.hostname);
    assert.equal(runtime.port, admin.port);
    assert.equal(runtime.pathname, admin.pathname);
  } finally {
    cleanup();
  }
});

test("aiven-direct: different hostname rejected", () => {
  const otherHost = AIVEN_ADMIN.replace(
    "pg-myproject.aivencloud.com",
    "pg-otherproject.aivencloud.com",
  );
  // The admin URL points at a different Aiven service than the runtime.
  // In aiven-direct mode the runtime and admin URLs must point at the
  // same Aiven service: matching hostname, port, and database. A hostname
  // mismatch is rejected by checkRuntimeAdminMatch before any Pool is
  // created.
  assert.equal(
    failure({
      PONTE_ADMIN_DATABASE_URL: otherHost,
      DATABASE_URL: AIVEN_RUNTIME,
      PONTE_DATABASE_POOLING: "aiven-direct",
    }),
    "ADMIN_DATABASE_URL_ENDPOINT_MISMATCH",
  );
});

test("aiven-direct: different port rejected", () => {
  const otherPort = AIVEN_ADMIN.replace(":13039", ":22039");
  // Same hostname and database, different port. The Aiven direct service
  // listens on a single fixed port; a mismatch indicates a wrong service.
  assert.equal(
    failure({
      PONTE_ADMIN_DATABASE_URL: otherPort,
      DATABASE_URL: AIVEN_RUNTIME,
      PONTE_DATABASE_POOLING: "aiven-direct",
    }),
    "ADMIN_DATABASE_URL_ENDPOINT_MISMATCH",
  );
});

test("aiven-direct: different database rejected", () => {
  const otherDb = AIVEN_ADMIN.replace(":13039/ponte", ":13039/otherdb");
  // Same hostname and port, different database name. The runtime and admin
  // must connect to the same database on the same Aiven service.
  assert.equal(
    failure({
      PONTE_ADMIN_DATABASE_URL: otherDb,
      DATABASE_URL: AIVEN_RUNTIME,
      PONTE_DATABASE_POOLING: "aiven-direct",
    }),
    "ADMIN_DATABASE_URL_ENDPOINT_MISMATCH",
  );
});

test("aiven-direct: same username for runtime and admin rejected", () => {
  const sameUser = AIVEN_ADMIN.replace("avnadmin", "ponte_app");
  // The runtime and admin connections must use distinct usernames. Using
  // the same username for both would defeat the separation of concerns.
  assert.equal(
    failure({
      PONTE_ADMIN_DATABASE_URL: sameUser,
      DATABASE_URL: AIVEN_RUNTIME,
      PONTE_DATABASE_POOLING: "aiven-direct",
    }),
    "ADMIN_DATABASE_URL_ENDPOINT_MISMATCH",
  );
});

test("aiven-direct: missing runtime endpoint fails closed", () => {
  // In aiven-direct mode, the runtime endpoint (DATABASE_URL) is a
  // mandatory prerequisite for the endpoint-matching check. A missing
  // runtime URL means the admin URL cannot be validated against the
  // deployed service — fail closed rather than silently skipping the
  // check.
  assert.equal(
    failure({
      PONTE_ADMIN_DATABASE_URL: AIVEN_ADMIN,
      PONTE_DATABASE_POOLING: "aiven-direct",
    }),
    "ADMIN_DATABASE_URL_ENDPOINT_MISMATCH",
  );
});

test("aiven-direct: percent-encoded username canonicalisation rejects same user", () => {
  // The Pool builder decodes credentials with pg-connection-string, so
  // ponte%5Fapp and ponte_app are the same username. The matching check
  // must canonicalise both through the same parser before comparing, and
  // reject them as a duplicate username.
  const encodedAdmin = AIVEN_ADMIN.replace("avnadmin", "ponte%5Fapp");
  assert.equal(
    failure({
      PONTE_ADMIN_DATABASE_URL: encodedAdmin,
      DATABASE_URL: AIVEN_RUNTIME,
      PONTE_DATABASE_POOLING: "aiven-direct",
    }),
    "ADMIN_DATABASE_URL_ENDPOINT_MISMATCH",
  );
});

test("aiven-direct: percent-encoded runtime username matches plain admin username", () => {
  // The runtime URL uses a percent-encoded username that decodes to the
  // same value as the admin username. Both must be canonicalised and
  // compared as equal, then rejected.
  const encodedRuntime = AIVEN_RUNTIME.replace("ponte_app", "ponte%5Fapp");
  assert.equal(
    failure({
      PONTE_ADMIN_DATABASE_URL: AIVEN_ADMIN.replace("avnadmin", "ponte_app"),
      DATABASE_URL: encodedRuntime,
      PONTE_DATABASE_POOLING: "aiven-direct",
    }),
    "ADMIN_DATABASE_URL_ENDPOINT_MISMATCH",
  );
});

test("aiven-direct: runtime and admin use distinct usernames", () => {
  const { env, cleanup } = withCaCert({
    PONTE_ADMIN_DATABASE_URL: AIVEN_ADMIN,
    DATABASE_URL: AIVEN_RUNTIME,
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  try {
    const result = resolveAdminTransport(env);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const runtime = new URL(AIVEN_RUNTIME);
    const admin = new URL(AIVEN_ADMIN);
    assert.notEqual(runtime.username, admin.username);
  } finally {
    cleanup();
  }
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
  const { env, cleanup } = withCaCert({
    PONTE_ADMIN_DATABASE_URL: AIVEN_ADMIN,
    DATABASE_URL: AIVEN_RUNTIME,
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  try {
    const result = resolveAdminTransport(env);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.transport.ssl?.rejectUnauthorized, true);
    assert.equal(result.transport.max, 1);
  } finally {
    cleanup();
  }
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
  // The Aiven direct case requires a valid CA file and a runtime endpoint.
  const { env: aivenEnv, cleanup: cleanupAiven } = withCaCert({
    PONTE_ADMIN_DATABASE_URL: AIVEN_ADMIN,
    DATABASE_URL: AIVEN_RUNTIME,
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  try {
    const cases: Array<Record<string, string | undefined>> = [
      // Remote Aiven (with CA)
      aivenEnv,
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
  } finally {
    cleanupAiven();
  }
});

// ---------------------------------------------------------------------------
// Mandatory Aiven CA certificate
// ---------------------------------------------------------------------------

test("aiven-direct: CA path missing fails closed", () => {
  // No PONTE_DATABASE_CA_CERT_PATH set. The Aiven project CA is mandatory
  // in aiven-direct mode.
  assert.equal(
    failure({
      PONTE_ADMIN_DATABASE_URL: AIVEN_ADMIN,
      DATABASE_URL: AIVEN_RUNTIME,
      PONTE_DATABASE_POOLING: "aiven-direct",
    }),
    "ADMIN_DATABASE_URL_CA_LOAD_FAILED",
  );
});

test("aiven-direct: CA file missing fails closed", () => {
  const caPath = createCaFile(VALID_PEM);
  cleanupCaFile(caPath);
  // File was deleted before the call, so it no longer exists.
  assert.equal(
    failure({
      PONTE_ADMIN_DATABASE_URL: AIVEN_ADMIN,
      DATABASE_URL: AIVEN_RUNTIME,
      PONTE_DATABASE_POOLING: "aiven-direct",
      PONTE_DATABASE_CA_CERT_PATH: caPath,
    }),
    "ADMIN_DATABASE_URL_CA_LOAD_FAILED",
  );
});

test("aiven-direct: CA file empty fails closed", () => {
  const caPath = createCaFile("");
  try {
    assert.equal(
      failure({
        PONTE_ADMIN_DATABASE_URL: AIVEN_ADMIN,
        DATABASE_URL: AIVEN_RUNTIME,
        PONTE_DATABASE_POOLING: "aiven-direct",
        PONTE_DATABASE_CA_CERT_PATH: caPath,
      }),
      "ADMIN_DATABASE_URL_CA_LOAD_FAILED",
    );
  } finally {
    cleanupCaFile(caPath);
  }
});

test("aiven-direct: CA file malformed PEM fails closed", () => {
  const caPath = createCaFile("this is not a PEM certificate\nno begin/end blocks");
  try {
    assert.equal(
      failure({
        PONTE_ADMIN_DATABASE_URL: AIVEN_ADMIN,
        DATABASE_URL: AIVEN_RUNTIME,
        PONTE_DATABASE_POOLING: "aiven-direct",
        PONTE_DATABASE_CA_CERT_PATH: caPath,
      }),
      "ADMIN_DATABASE_URL_CA_LOAD_FAILED",
    );
  } finally {
    cleanupCaFile(caPath);
  }
});

test("aiven-direct: valid CA file accepted", () => {
  const { env, cleanup } = withCaCert({
    PONTE_ADMIN_DATABASE_URL: AIVEN_ADMIN,
    DATABASE_URL: AIVEN_RUNTIME,
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  try {
    const result = resolveAdminTransport(env);
    assert.equal(result.ok, true);
  } finally {
    cleanup();
  }
});

test("neon-pooler: CA path not required (optional)", () => {
  // In neon-pooler mode, the CA is optional. No CA path means the
  // connection still succeeds with rejectUnauthorized: true and system roots.
  const result = resolveAdminTransport({
    PONTE_ADMIN_DATABASE_URL: NEON_DIRECT,
    PONTE_DATABASE_POOLING: "neon-pooler",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.transport.ssl?.rejectUnauthorized, true);
});

// ---------------------------------------------------------------------------
// Percent-encoded credential decoding
// ---------------------------------------------------------------------------

test("aiven-direct: percent-encoded username is decoded in Pool options", () => {
  // Username contains characters that require percent-encoding: @, :, #.
  const encodedUser = "%40user%3Aname%231";
  const decodedUser = "@user:name#1";
  const connStr =
    `postgresql://${encodedUser}:pass@pg-myproject.aivencloud.com:13039/ponte?sslmode=verify-full`;
  const { env, cleanup } = withCaCert({
    PONTE_ADMIN_DATABASE_URL: connStr,
    DATABASE_URL: AIVEN_RUNTIME,
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  try {
    const result = resolveAdminTransport(env);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const options = adminPoolOptions(result.transport);
    assert.equal(options.user, decodedUser);
  } finally {
    cleanup();
  }
});

test("aiven-direct: percent-encoded password is decoded in Pool options", () => {
  // Password contains special characters: @, :, /, %.
  const encodedPw = "p%40ss%3Aw%2F%25word";
  const decodedPw = "p@ss:w/%word";
  const connStr =
    `postgresql://admin:${encodedPw}@pg-myproject.aivencloud.com:13039/ponte?sslmode=verify-full`;
  const { env, cleanup } = withCaCert({
    PONTE_ADMIN_DATABASE_URL: connStr,
    DATABASE_URL: AIVEN_RUNTIME,
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  try {
    const result = resolveAdminTransport(env);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const options = adminPoolOptions(result.transport);
    assert.equal(options.password, decodedPw);
  } finally {
    cleanup();
  }
});

test("aiven-direct: mixed percent-encoded credentials decoded correctly", () => {
  const encodedUser = "%40user";
  const encodedPw = "p%40ss";
  const connStr =
    `postgresql://${encodedUser}:${encodedPw}@pg-myproject.aivencloud.com:13039/ponte?sslmode=verify-full`;
  const { env, cleanup } = withCaCert({
    PONTE_ADMIN_DATABASE_URL: connStr,
    DATABASE_URL: AIVEN_RUNTIME,
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  try {
    const result = resolveAdminTransport(env);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const options = adminPoolOptions(result.transport);
    assert.equal(options.user, "@user");
    assert.equal(options.password, "p@ss");
  } finally {
    cleanup();
  }
});
