import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Regression suite for the Render production-build failure.
 *
 * Render sets `RENDER=true` during `next build` and runtime, but the database
 * URL, the pooling selector, and the Aiven project CA certificate (a Render
 * Secret File) exist only at runtime. The pool must therefore initialise
 * lazily: importing the server modules — including the `/api/health/ready`
 * chain — must never require database configuration, while the first actual
 * database operation must still fail closed with the safe reason code.
 *
 * Every scenario spawns the probe in its own process with a crafted
 * environment, because the shared backend test process imports the pool
 * module early through other suites and loads `.env.local`.
 */

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const PROBE = "tests-backend/helpers/render-pool-probe.ts";

const AIVEN_URL =
  "postgresql://ponte_app:pw@pg-myproject.aivencloud.com:13039/ponte";
const NEON_POOLED_URL =
  "postgresql://ponte_app:pw@ep-cool-name-123456-pooler.eu-central-1.aws.neon.tech/ponte";
const LOCAL_URL = "postgres://ponte:pw@127.0.0.1:5432/ponte_test";
const VALID_PEM =
  "-----BEGIN CERTIFICATE-----\ntest-ca-fixture\n-----END CERTIFICATE-----\n";

const tmpDir = mkdtempSync(join(tmpdir(), "render-pool-probe-"));
after(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function caFile(name: string, content: string): string {
  const path = join(tmpDir, name);
  writeFileSync(path, content);
  return path;
}

type Scenario = "import" | "query" | "inspect";

function runProbe(
  scenario: Scenario,
  env: Record<string, string>,
): Record<string, string> {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "./scripts/test-server-only-stub.mjs",
      "--import",
      "tsx",
      PROBE,
      scenario,
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 120_000,
      env: {
        NODE_ENV: "test",
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        ...env,
      },
    },
  );
  assert.equal(
    result.status,
    0,
    `probe (${scenario}) exited with ${result.status}: ${result.stderr}`,
  );
  const output: Record<string, string> = {};
  for (const line of (result.stdout ?? "").split("\n")) {
    const separator = line.indexOf("=");
    if (separator > 0) output[line.slice(0, separator)] = line.slice(separator + 1);
  }
  return output;
}

function options(output: Record<string, string>): Record<string, unknown> {
  return JSON.parse(output.OPTIONS_JSON ?? "{}") as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Import safety (the Render build condition)
// ---------------------------------------------------------------------------

test("RENDER=true with no database variables: importing the pool and the health/repository chain does not fail", () => {
  const output = runProbe("import", { RENDER: "true" });
  assert.equal(output.IMPORT_OK, "true");
  // Nothing may be initialised at import time.
  assert.equal(output.INIT_AT_IMPORT, "false");
  assert.equal(output.IMPORT_CHAIN, "ok");
});

test("RENDER=true with no database variables: importing without the pooling selector or CA path does not fail", () => {
  // Explicitly hostile-but-empty configuration: the build environment has
  // none of the three runtime resources.
  const output = runProbe("import", {
    RENDER: "true",
    PONTE_DATABASE_POOLING: "",
  });
  assert.equal(output.IMPORT_OK, "true");
  assert.equal(output.INIT_AT_IMPORT, "false");
});

test("local development: importing with only a loopback DATABASE_URL does not fail", () => {
  const output = runProbe("import", { DATABASE_URL: LOCAL_URL });
  assert.equal(output.IMPORT_OK, "true");
  assert.equal(output.INIT_AT_IMPORT, "false");
});

// ---------------------------------------------------------------------------
// Fail-closed on the first actual database operation
// ---------------------------------------------------------------------------

test("the first database operation with missing hosted configuration fails closed with a safe reason code", () => {
  const output = runProbe("query", { RENDER: "true" });
  assert.match(output.QUERY_ERROR ?? "", /^PONTE database configuration is invalid: DATABASE_URL_UNCONFIGURED — /);
  // The reason message must never carry connection details.
  assert.equal((output.QUERY_ERROR ?? "").includes("aivencloud"), false);
  assert.equal((output.QUERY_ERROR ?? "").includes("127.0.0.1"), false);
});

test("the first database operation with an invalid pooling selector fails closed", () => {
  const output = runProbe("query", {
    RENDER: "true",
    PONTE_DATABASE_POOLING: "bogus",
  });
  assert.match(output.QUERY_ERROR ?? "", /^PONTE database configuration is invalid: PONTE_DATABASE_POOLING must be either/);
});

// ---------------------------------------------------------------------------
// Aiven direct mode: the CA certificate is mandatory
// ---------------------------------------------------------------------------

test("aiven-direct mode rejects a missing CA certificate path", () => {
  const output = runProbe("query", {
    RENDER: "true",
    PONTE_DATABASE_POOLING: "aiven-direct",
    DATABASE_URL: AIVEN_URL,
  });
  assert.match(output.QUERY_ERROR ?? "", /DATABASE_URL_CA_REQUIRED/);
});

test("aiven-direct mode rejects an unreadable CA certificate path", () => {
  const output = runProbe("query", {
    RENDER: "true",
    PONTE_DATABASE_POOLING: "aiven-direct",
    DATABASE_URL: AIVEN_URL,
    PONTE_DATABASE_CA_CERT_PATH: join(tmpDir, "does-not-exist.pem"),
  });
  assert.match(output.QUERY_ERROR ?? "", /DATABASE_URL_CA_INVALID/);
});

test("aiven-direct mode rejects an empty CA certificate file", () => {
  const output = runProbe("query", {
    RENDER: "true",
    PONTE_DATABASE_POOLING: "aiven-direct",
    DATABASE_URL: AIVEN_URL,
    PONTE_DATABASE_CA_CERT_PATH: caFile("empty.pem", ""),
  });
  assert.match(output.QUERY_ERROR ?? "", /DATABASE_URL_CA_INVALID/);
});

test("aiven-direct mode rejects a CA certificate file that is not a PEM certificate", () => {
  const output = runProbe("query", {
    RENDER: "true",
    PONTE_DATABASE_POOLING: "aiven-direct",
    DATABASE_URL: AIVEN_URL,
    PONTE_DATABASE_CA_CERT_PATH: caFile("garbage.pem", "not a certificate at all"),
  });
  assert.match(output.QUERY_ERROR ?? "", /DATABASE_URL_CA_INVALID/);
});

// ---------------------------------------------------------------------------
// Valid configuration: full verification and the documented pool shape
// ---------------------------------------------------------------------------

test("a valid Aiven configuration builds the pool with full certificate and hostname verification", () => {
  const output = runProbe("inspect", {
    RENDER: "true",
    PONTE_DATABASE_POOLING: "aiven-direct",
    DATABASE_URL: AIVEN_URL,
    PONTE_DATABASE_CA_CERT_PATH: caFile("valid.pem", VALID_PEM),
  });
  assert.equal(output.INIT_AT_IMPORT, "false");

  const opts = options(output);
  // Full chain + hostname verification, with the project CA loaded.
  assert.deepEqual(opts.ssl, { rejectUnauthorized: true, ca: VALID_PEM });
  // Aiven direct: explicit parameters, never a connectionString the URL
  // could override.
  assert.equal(opts.hasConnectionString, false);
  assert.equal(opts.host, "pg-myproject.aivencloud.com");
  assert.equal(opts.port, 13039);
  assert.equal(opts.database, "ponte");
  assert.equal(opts.max, 5);
  assert.equal(opts.application_name, "ponte-web");
  assert.equal(opts.hasUser, true);
  assert.equal(opts.hasPassword, true);
  // The pool error listener is attached at creation.
  assert.ok(Number(output.ERROR_LISTENERS) >= 1);
  // The global singleton is preserved.
  assert.equal(output.SINGLETON, "true");
});

test("a hosted Neon pooled configuration keeps the connectionString pool and verified TLS", () => {
  const output = runProbe("inspect", {
    RENDER: "true",
    PONTE_DATABASE_POOLING: "neon-pooler",
    DATABASE_URL: NEON_POOLED_URL,
  });
  assert.equal(output.INIT_AT_IMPORT, "false");
  const opts = options(output);
  assert.equal(opts.hasConnectionString, true);
  assert.equal(opts.connectionStringMatchesEnv, true);
  assert.deepEqual(opts.ssl, { rejectUnauthorized: true });
  assert.equal(opts.max, 5);
  assert.equal(output.SINGLETON, "true");
});

test("local development keeps the historical loopback pool options", () => {
  const output = runProbe("inspect", { DATABASE_URL: LOCAL_URL });
  const opts = options(output);
  assert.equal(opts.hasConnectionString, true);
  assert.equal(opts.connectionStringMatchesEnv, true);
  assert.equal(opts.max, 5);
});
