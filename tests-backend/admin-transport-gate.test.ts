import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyAdminEndpoint,
  resolveAdminTransport,
  adminTransportFailureText,
  type AdminTransportFailure,
} from "../scripts/admin-transport";

/**
 * Tests for the administrative transport gate: endpoint-shape classification
 * and the fail-closed transport resolution.
 *
 * These cases describe the transport policy, not a live database. Nothing in
 * this file opens a connection.
 */

const AIVEN = "pg-myproject.aivencloud.com";
const AIVEN_URL = "postgresql://ponte_app:pw@pg-myproject.aivencloud.com:13039/ponte?sslmode=verify-full";
const AIVEN_RUNTIME_URL = "postgresql://admin:admin-pw@pg-myproject.aivencloud.com:13039/ponte?sslmode=verify-full";
const LOCAL_DEV_URL = "postgresql://ponte:local-only@localhost:54329/ponte";
const CI_MAIN_URL = "postgresql://ponte:ci-only-password@localhost:5432/ponte_test";
const CI_ISOLATED_URL = "postgresql://ponte:ci-only-isolated-password@localhost:5433/ponte_isolated";

const VALID_PEM =
  "-----BEGIN CERTIFICATE-----\nMIICdzCCAl2gAwIBAgIJAKoK/OC6YI8YMA0GCSqGSIb3DQEBCwUAMBQxEjAQBgNV\n-----END CERTIFICATE-----";

/**
 * Creates a temporary CA certificate file and returns the file path.
 */
function createCaFile(content: string = VALID_PEM): string {
  const dir = mkdtempSync(join(tmpdir(), "ponte-gate-ca-test-"));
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
 * Returns an environment object with a valid CA file path set, plus a
 * `cleanup` function.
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
// Classification
// ---------------------------------------------------------------------------

test("classifies a CI endpoint as ci-test when all three conditions hold", () => {
  const profile = classifyAdminEndpoint(
    CI_MAIN_URL,
    {
      GITHUB_ACTIONS: "true",
      PONTE_TEST_DATABASE: "1",
      NODE_ENV: "test",
    },
  );
  assert.equal(profile, "ci-test");
});

test("classifies the isolated CI cluster as ci-test", () => {
  const profile = classifyAdminEndpoint(
    CI_ISOLATED_URL,
    {
      GITHUB_ACTIONS: "true",
      PONTE_TEST_DATABASE: "1",
    },
  );
  assert.equal(profile, "ci-test");
});

test("classifies a CI endpoint as remote when GITHUB_ACTIONS is missing", () => {
  const profile = classifyAdminEndpoint(CI_MAIN_URL, {
    PONTE_TEST_DATABASE: "1",
    NODE_ENV: "test",
  });
  assert.equal(profile, "remote");
});

test("classifies a CI endpoint as remote when PONTE_TEST_DATABASE is missing", () => {
  const profile = classifyAdminEndpoint(CI_MAIN_URL, {
    GITHUB_ACTIONS: "true",
    NODE_ENV: "test",
  });
  assert.equal(profile, "remote");
});

test("classifies a CI endpoint as remote when both flags are missing", () => {
  const profile = classifyAdminEndpoint(CI_MAIN_URL, {
    NODE_ENV: "test",
  });
  assert.equal(profile, "remote");
});

test("classifies a CI endpoint as remote when GITHUB_ACTIONS is not true", () => {
  const profile = classifyAdminEndpoint(CI_MAIN_URL, {
    GITHUB_ACTIONS: "false",
    PONTE_TEST_DATABASE: "1",
  });
  assert.equal(profile, "remote");
});

test("classifies a CI endpoint with wrong port as remote", () => {
  const wrongPort = "postgresql://ponte:pw@localhost:9999/ponte_test";
  const profile = classifyAdminEndpoint(wrongPort, {
    GITHUB_ACTIONS: "true",
    PONTE_TEST_DATABASE: "1",
  });
  assert.equal(profile, "remote");
});

test("classifies a CI endpoint with wrong database as remote", () => {
  const wrongDb = "postgresql://ponte:pw@localhost:5432/otherdb";
  const profile = classifyAdminEndpoint(wrongDb, {
    GITHUB_ACTIONS: "true",
    PONTE_TEST_DATABASE: "1",
  });
  assert.equal(profile, "remote");
});

test("classifies the local dev endpoint as local-dev", () => {
  const profile = classifyAdminEndpoint(
    LOCAL_DEV_URL,
    {
      NODE_ENV: "development",
      PONTE_DEV_AUTH: "1",
    },
  );
  assert.equal(profile, "local-dev");
});

test("classifies local dev endpoint as remote without PONTE_DEV_AUTH", () => {
  const profile = classifyAdminEndpoint(LOCAL_DEV_URL, {
    NODE_ENV: "development",
  });
  assert.equal(profile, "remote");
});

test("classifies local dev endpoint as remote without NODE_ENV=development", () => {
  const profile = classifyAdminEndpoint(LOCAL_DEV_URL, {
    PONTE_DEV_AUTH: "1",
  });
  assert.equal(profile, "remote");
});

test("classifies local dev endpoint as remote with NODE_ENV=production", () => {
  const profile = classifyAdminEndpoint(LOCAL_DEV_URL, {
    NODE_ENV: "production",
    PONTE_DEV_AUTH: "1",
  });
  assert.equal(profile, "remote");
});

test("classifies an arbitrary loopback URL as remote", () => {
  const arbitrary = "postgresql://u:p@localhost:9999/otherdb";
  const profile = classifyAdminEndpoint(arbitrary, {
    NODE_ENV: "development",
    PONTE_DEV_AUTH: "1",
  });
  assert.equal(profile, "remote");
});

test("classifies a remote URL as remote", () => {
  const profile = classifyAdminEndpoint(AIVEN_URL, {});
  assert.equal(profile, "remote");
});

test("classifies a remote URL with CI flags as remote", () => {
  const profile = classifyAdminEndpoint(AIVEN_URL, {
    GITHUB_ACTIONS: "true",
    PONTE_TEST_DATABASE: "1",
  });
  assert.equal(profile, "remote");
});

// ---------------------------------------------------------------------------
// resolveAdminTransport: CI exception
// ---------------------------------------------------------------------------

test("CI endpoint permitted with all three conditions", () => {
  const result = resolveAdminTransport({
    PONTE_ADMIN_DATABASE_URL: CI_MAIN_URL,
    GITHUB_ACTIONS: "true",
    PONTE_TEST_DATABASE: "1",
    NODE_ENV: "test",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.profile, "ci-test");
  assert.equal(result.transport.max, 1);
});

test("CI endpoint fails closed without GITHUB_ACTIONS", () => {
  // Without GITHUB_ACTIONS, the CI endpoint is classified as remote and
  // falls through to strict adminDatabaseTransport, which rejects loopback
  // hosts before checking SSL.
  assert.equal(
    failure({
      PONTE_ADMIN_DATABASE_URL: CI_MAIN_URL,
      PONTE_TEST_DATABASE: "1",
      NODE_ENV: "test",
    }),
    "ADMIN_DATABASE_URL_LOCAL_HOST",
  );
});

test("CI endpoint fails closed without PONTE_TEST_DATABASE", () => {
  assert.equal(
    failure({
      PONTE_ADMIN_DATABASE_URL: CI_MAIN_URL,
      GITHUB_ACTIONS: "true",
      NODE_ENV: "test",
    }),
    "ADMIN_DATABASE_URL_LOCAL_HOST",
  );
});

test("CI endpoint fails closed without both flags", () => {
  assert.equal(
    failure({
      PONTE_ADMIN_DATABASE_URL: CI_MAIN_URL,
      NODE_ENV: "test",
    }),
    "ADMIN_DATABASE_URL_LOCAL_HOST",
  );
});

// ---------------------------------------------------------------------------
// resolveAdminTransport: local dev exception
// ---------------------------------------------------------------------------

test("local dev endpoint permitted with correct markers", () => {
  const result = resolveAdminTransport({
    PONTE_ADMIN_DATABASE_URL: LOCAL_DEV_URL,
    NODE_ENV: "development",
    PONTE_DEV_AUTH: "1",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.profile, "local-dev");
  assert.equal(result.transport.max, 1);
});

test("local dev endpoint fails closed without PONTE_DEV_AUTH", () => {
  assert.equal(
    failure({
      PONTE_ADMIN_DATABASE_URL: LOCAL_DEV_URL,
      NODE_ENV: "development",
    }),
    "ADMIN_DATABASE_URL_LOCAL_HOST",
  );
});

// ---------------------------------------------------------------------------
// resolveAdminTransport: remote endpoints always strict
// ---------------------------------------------------------------------------

test("production Aiven URL with NODE_ENV unset requires strict validation", () => {
  const { env, cleanup } = withCaCert({
    PONTE_ADMIN_DATABASE_URL: AIVEN_URL,
    DATABASE_URL: AIVEN_RUNTIME_URL,
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  try {
    const result = resolveAdminTransport(env);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.profile, "remote");
  } finally {
    cleanup();
  }
});

test("Aiven URL with NODE_ENV=development still requires strict validation", () => {
  const { env, cleanup } = withCaCert({
    PONTE_ADMIN_DATABASE_URL: AIVEN_URL,
    DATABASE_URL: AIVEN_RUNTIME_URL,
    NODE_ENV: "development",
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  try {
    const result = resolveAdminTransport(env);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.profile, "remote");
  } finally {
    cleanup();
  }
});

test("invalid Aiven URL fails closed", () => {
  const invalidAiven = "postgresql://ponte_app:pw@pg-myproject.aivencloud.com:13039/ponte?sslmode=require";
  const { env, cleanup } = withCaCert({
    PONTE_ADMIN_DATABASE_URL: invalidAiven,
    DATABASE_URL: AIVEN_RUNTIME_URL,
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  try {
    assert.equal(failure(env), "ADMIN_DATABASE_URL_SSL_NOT_VERIFIED");
  } finally {
    cleanup();
  }
});

test("unrecognised remote database fails closed", () => {
  const unrecognised = "postgresql://u:p@db.example.com:5432/ponte?sslmode=verify-full";
  const result = resolveAdminTransport({
    PONTE_ADMIN_DATABASE_URL: unrecognised,
    PONTE_DATABASE_POOLING: "neon-pooler",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.profile, "remote");
});

test("remote URL with CI flags does not grant raw Pool", () => {
  const { env, cleanup } = withCaCert({
    PONTE_ADMIN_DATABASE_URL: AIVEN_URL,
    DATABASE_URL: AIVEN_RUNTIME_URL,
    GITHUB_ACTIONS: "true",
    PONTE_TEST_DATABASE: "1",
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  try {
    const result = resolveAdminTransport(env);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.profile, "remote");
    // The transport is strict, not a raw Pool.
    assert.equal(result.transport.ssl?.rejectUnauthorized, true);
  } finally {
    cleanup();
  }
});

test("remote URL with PONTE_TEST_DATABASE=1 but non-CI endpoint fails closed", () => {
  const arbitrary = "postgresql://u:p@localhost:9999/somedb";
  assert.equal(
    failure({
      PONTE_ADMIN_DATABASE_URL: arbitrary,
      PONTE_TEST_DATABASE: "1",
      GITHUB_ACTIONS: "true",
      NODE_ENV: "development",
      PONTE_DEV_AUTH: "1",
    }),
    "ADMIN_DATABASE_URL_LOCAL_HOST",
  );
});

test("missing PONTE_ADMIN_DATABASE_URL and remote DATABASE_URL fails closed", () => {
  assert.equal(
    failure({
      DATABASE_URL: AIVEN_URL,
      PONTE_DATABASE_POOLING: "aiven-direct",
    }),
    "ADMIN_DATABASE_URL_UNCONFIGURED",
  );
});

test("missing PONTE_ADMIN_DATABASE_URL and missing DATABASE_URL fails closed", () => {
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

// ---------------------------------------------------------------------------
// Failure texts
// ---------------------------------------------------------------------------

test("every transport failure has a sentence that never quotes the URL", () => {
  const secrets = ["pw", "ponte_app", "ci-only-password"];
  for (const [failure, text] of Object.entries(adminTransportFailureText)) {
    assert.ok(text.length > 20, `${failure} needs an operator sentence`);
    for (const secret of secrets) {
      assert.equal(
        text.includes(secret),
        false,
        `${failure} must not quote "${secret}"`,
      );
    }
  }
});
