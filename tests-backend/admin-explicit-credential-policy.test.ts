import { test } from "node:test";
import assert from "node:assert/strict";
import {
  resolveAdminTransport,
  type AdminTransportFailure,
  type AdminTransportProfile,
} from "../scripts/admin-transport";

/**
 * Regression tests for explicit administrative credential selection.
 *
 * These tests only resolve and validate URLs. They never open a database
 * connection or perform a database operation.
 */

const LOCAL_DEV_URL = "postgresql://ponte:local-only@localhost:54329/ponte";
const CI_URL = "postgresql://ponte:ci-only-password@localhost:5432/ponte_test";
const REMOTE_RUNTIME_URL =
  "postgresql://ponte_app:runtime-pw@ep-cool-pooler.eu-central-1.aws.neon.tech/ponte?sslmode=verify-full";
const REMOTE_ADMIN_URL =
  "postgresql://neondb_owner:admin-pw@ep-cool.eu-central-1.aws.neon.tech/ponte?sslmode=verify-full";

type Environment = Record<string, string | undefined>;

function failure(environment: Environment): AdminTransportFailure {
  const result = resolveAdminTransport(environment);
  if (result.ok) {
    assert.fail("expected administrative transport resolution to fail");
  }
  return result.failure;
}

function expectFallback(
  environment: Environment,
  expectedConnectionString: string,
  expectedProfile: AdminTransportProfile,
): void {
  const result = resolveAdminTransport(environment);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.transport.connectionString, expectedConnectionString);
  assert.equal(result.profile, expectedProfile);
}

test("missing, empty and whitespace-only explicit URLs remain unconfigured without a fallback", () => {
  for (const explicit of [undefined, "", " \t\n "]) {
    assert.equal(
      failure({ PONTE_ADMIN_DATABASE_URL: explicit }),
      "ADMIN_DATABASE_URL_UNCONFIGURED",
    );
  }
});

test("missing, empty and whitespace-only explicit URLs cannot use a remote runtime credential", () => {
  for (const explicit of [undefined, "", " \t\n "]) {
    assert.equal(
      failure({
        PONTE_ADMIN_DATABASE_URL: explicit,
        DATABASE_URL: REMOTE_RUNTIME_URL,
        PONTE_DATABASE_POOLING: "neon-pooler",
      }),
      "ADMIN_DATABASE_URL_UNCONFIGURED",
    );
  }
});

test("missing and empty explicit URLs preserve local development and CI fallback", () => {
  expectFallback(
    {
      DATABASE_URL: LOCAL_DEV_URL,
      NODE_ENV: "development",
      PONTE_DEV_AUTH: "1",
    },
    LOCAL_DEV_URL,
    "local-dev",
  );
  expectFallback(
    {
      PONTE_ADMIN_DATABASE_URL: "",
      DATABASE_URL: LOCAL_DEV_URL,
      NODE_ENV: "development",
      PONTE_DEV_AUTH: "1",
    },
    LOCAL_DEV_URL,
    "local-dev",
  );
  expectFallback(
    {
      DATABASE_URL: CI_URL,
      GITHUB_ACTIONS: "true",
      PONTE_TEST_DATABASE: "1",
      NODE_ENV: "test",
    },
    CI_URL,
    "ci-test",
  );
  expectFallback(
    {
      PONTE_ADMIN_DATABASE_URL: "",
      DATABASE_URL: CI_URL,
      GITHUB_ACTIONS: "true",
      PONTE_TEST_DATABASE: "1",
      NODE_ENV: "test",
    },
    CI_URL,
    "ci-test",
  );
});

test("whitespace-only explicit URL retains local development and CI fallback semantics", () => {
  expectFallback(
    {
      PONTE_ADMIN_DATABASE_URL: " \t\n ",
      DATABASE_URL: LOCAL_DEV_URL,
      NODE_ENV: "development",
      PONTE_DEV_AUTH: "1",
    },
    LOCAL_DEV_URL,
    "local-dev",
  );
  expectFallback(
    {
      PONTE_ADMIN_DATABASE_URL: " \t\n ",
      DATABASE_URL: CI_URL,
      GITHUB_ACTIONS: "true",
      PONTE_TEST_DATABASE: "1",
      NODE_ENV: "test",
    },
    CI_URL,
    "ci-test",
  );
});

test("leading and trailing whitespace is distinct and cannot fall back to CI", () => {
  const paddedUrls = [
    ` ${REMOTE_ADMIN_URL}`,
    `${REMOTE_ADMIN_URL} `,
    `\t${REMOTE_ADMIN_URL}\n`,
  ];

  for (const explicit of paddedUrls) {
    assert.equal(
      failure({
        PONTE_ADMIN_DATABASE_URL: explicit,
        DATABASE_URL: CI_URL,
        GITHUB_ACTIONS: "true",
        PONTE_TEST_DATABASE: "1",
        NODE_ENV: "test",
      }),
      "ADMIN_DATABASE_URL_WHITESPACE",
    );
  }
});

test("valid explicit URL is preserved for remote administrative transport", () => {
  const result = resolveAdminTransport({
    PONTE_ADMIN_DATABASE_URL: REMOTE_ADMIN_URL,
    DATABASE_URL: REMOTE_RUNTIME_URL,
    PONTE_DATABASE_POOLING: "neon-pooler",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.profile, "remote");
  assert.equal(result.transport.connectionString, REMOTE_ADMIN_URL);
  assert.notEqual(result.transport.connectionString, REMOTE_RUNTIME_URL);
  assert.equal(result.transport.ssl?.rejectUnauthorized, true);
});

test("malformed explicit URL fails validation instead of using a fallback", () => {
  assert.equal(
    failure({
      PONTE_ADMIN_DATABASE_URL: "postgresql://",
      DATABASE_URL: LOCAL_DEV_URL,
      NODE_ENV: "development",
      PONTE_DEV_AUTH: "1",
    }),
    "ADMIN_DATABASE_URL_HOSTNAME_MISSING",
  );
});
