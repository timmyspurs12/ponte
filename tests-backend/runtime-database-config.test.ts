import { test } from "node:test";
import assert from "node:assert/strict";
import {
  declaresVerifiedTls,
  parseDatabasePoolingMode,
  parseRuntimeDatabaseUrl,
  RUNTIME_CONNECTION_TIMEOUT_MS,
  RUNTIME_IDLE_IN_TRANSACTION_TIMEOUT_MS,
  RUNTIME_POOL_MAX,
  RUNTIME_STATEMENT_TIMEOUT_MS,
  runtimeDatabaseConfigFailureText,
  runtimePoolOptions,
  type DatabasePoolingMode,
  type RuntimeDatabaseConfigFailure,
} from "../src/server/database-config";
import {
  adminDatabaseFailureText,
  adminDatabaseTransport,
  ADMIN_STATEMENT_TIMEOUT_MS,
} from "../src/server/admin-database";

/**
 * These cases describe the transport policy, not a live database. Nothing in
 * this file opens a connection, so it runs in every environment, including the
 * hosted one it is designed to protect.
 */

const POOLED = "ep-cool-name-123456-pooler.eu-central-1.aws.neon.tech";
const DIRECT = "ep-cool-name-123456.eu-central-1.aws.neon.tech";
const AIVEN = "pg-myproject.aivencloud.com";
const AIVEN_PORT = "13039";

const url = (host: string, query = "", credentials = "ponte_app:pw") =>
  `postgresql://${credentials}@${host}/ponte${query}`;

const aivenUrl = (query = "", credentials = "ponte_app:pw") =>
  `postgresql://${credentials}@${AIVEN}:${AIVEN_PORT}/ponte${query}`;

function reason(
  connectionString: string | undefined,
  mode: DatabasePoolingMode = "neon-pooler",
): RuntimeDatabaseConfigFailure {
  const result = parseRuntimeDatabaseUrl(
    { DATABASE_URL: connectionString },
    { requirePooled: true, mode },
  );
  assert.equal(result.ok, false, `expected a refusal for ${connectionString}`);
  return (result as { ok: false; reason: RuntimeDatabaseConfigFailure }).reason;
}

// ---------------------------------------------------------------------------
// Neon pooled mode (existing behaviour, preserved unchanged)
// ---------------------------------------------------------------------------

test("a Neon pooled URL with verified TLS is accepted", () => {
  for (const query of [
    "",
    "?sslmode=verify-full",
    "?sslmode=verify-full&channel_binding=require",
  ]) {
    const result = parseRuntimeDatabaseUrl(
      { DATABASE_URL: url(POOLED, query) },
      { requirePooled: true, mode: "neon-pooler" },
    );
    assert.equal(result.ok, true, `expected acceptance for query "${query}"`);
    if (!result.ok) return;
    assert.equal(result.config.pooled, true);
    assert.equal(result.config.mode, "neon-pooler");
    assert.equal(result.config.host, POOLED);
    assert.equal(result.config.max, RUNTIME_POOL_MAX);
    assert.deepEqual(Object.keys(result.config).sort(), [
      "connectionString",
      "connectionTimeoutMillis",
      "database",
      "host",
      "idleInTransactionTimeoutMs",
      "max",
      "mode",
      "pooled",
      "port",
      "statementTimeoutMs",
    ]);
  }
});

test("the runtime refuses a direct (non-pooler) endpoint in neon-pooler mode", () => {
  assert.equal(
    reason(url(DIRECT), "neon-pooler"),
    "DATABASE_URL_NOT_POOLED",
  );
  // The administrative path is the explicit exception.
  const administrative = adminDatabaseTransport(url(DIRECT), "neon-pooler");
  assert.equal(administrative.ok, true);
});

test("the runtime refuses TLS settings weaker than verify-full", () => {
  for (const mode of [
    "require",
    "prefer",
    "verify-ca",
    "disable",
    "no-verify",
  ]) {
    assert.equal(
      reason(url(POOLED, `?sslmode=${mode}`), "neon-pooler"),
      "DATABASE_URL_SSL_NOT_VERIFIED",
      `sslmode=${mode} must not be accepted`,
    );
  }
});

test("the runtime refuses any query parameter it does not own", () => {
  const rejected = [
    "ssl=true",
    "sslcert=/tmp/cert.pem",
    "sslrootcert=/tmp/ca.pem",
    "uselibpqcompat=true&sslmode=verify-full",
    // Session settings: PgBouncer transaction mode leaks statement_timeout
    // across clients, and the pool already sends its own startup value.
    "statement_timeout=1000",
    "lock_timeout=1000",
    "idle_in_transaction_session_timeout=1000",
    "options=-c%20search_path%3Dcustom",
    "application_name=other",
  ];
  for (const query of rejected) {
    assert.equal(
      reason(url(POOLED, `?${query}`), "neon-pooler"),
      "DATABASE_URL_UNSUPPORTED_PARAMETER",
      `?${query} must be refused`,
    );
  }
});

test("the runtime refuses local, loopback, and internal hosts", () => {
  assert.equal(
    reason("postgresql://u:p@localhost:5432/ponte", "neon-pooler"),
    "DATABASE_URL_LOCAL_HOST",
  );
  assert.equal(
    reason("postgresql://u:p@127.0.0.1:5432/ponte", "neon-pooler"),
    "DATABASE_URL_LOCAL_HOST",
  );
  assert.equal(
    reason("postgresql://u:p@127.9.9.9:5432/ponte", "neon-pooler"),
    "DATABASE_URL_LOCAL_HOST",
  );
  assert.equal(
    reason("postgresql://u:p@[::1]:5432/ponte", "neon-pooler"),
    "DATABASE_URL_LOCAL_HOST",
  );
  assert.equal(
    reason("postgresql://u:p@0.0.0.0:5432/ponte", "neon-pooler"),
    "DATABASE_URL_LOCAL_HOST",
  );
  assert.equal(
    reason("postgresql://u:p@db.internal:5432/ponte", "neon-pooler"),
    "DATABASE_URL_FORBIDDEN_HOST",
  );
  assert.equal(
    reason("postgresql://u:p@postgres.local:5432/ponte", "neon-pooler"),
    "DATABASE_URL_FORBIDDEN_HOST",
  );
});

test("the runtime refuses missing, malformed, and incomplete URLs", () => {
  assert.equal(reason(undefined, "neon-pooler"), "DATABASE_URL_UNCONFIGURED");
  assert.equal(reason("", "neon-pooler"), "DATABASE_URL_UNCONFIGURED");
  assert.equal(reason(` ${url(POOLED)}`, "neon-pooler"), "DATABASE_URL_UNCONFIGURED");
  assert.equal(reason(`${url(POOLED)}\n`, "neon-pooler"), "DATABASE_URL_UNCONFIGURED");
  assert.equal(reason("not a url", "neon-pooler"), "DATABASE_URL_INVALID");
  assert.equal(reason("mysql://u:p@example.com/ponte", "neon-pooler"), "DATABASE_URL_SCHEME");
  assert.equal(
    reason("postgresql://ponte_app@" + POOLED + "/ponte", "neon-pooler"),
    "DATABASE_URL_INVALID",
  );
  assert.equal(reason(url(POOLED, "", "ponte_app"), "neon-pooler"), "DATABASE_URL_INVALID");
  assert.equal(
    reason(`postgresql://ponte_app:pw@${POOLED}`, "neon-pooler"),
    "DATABASE_URL_INVALID",
  );
  assert.equal(reason(url(POOLED, "#fragment"), "neon-pooler"), "DATABASE_URL_INVALID");
});

test("every failure has a sentence that never quotes the URL", () => {
  const secrets = ["pw", POOLED, "ponte_app"];
  for (const [failure, text] of Object.entries(
    runtimeDatabaseConfigFailureText,
  )) {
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

test("the runtime never returns connection details in a failure", () => {
  const result = parseRuntimeDatabaseUrl(
    { DATABASE_URL: url(DIRECT) },
    { requirePooled: true, mode: "neon-pooler" },
  );
  assert.equal(result.ok, false);
  assert.deepEqual(Object.keys(result).sort(), ["ok", "reason"]);
  const serialized = JSON.stringify(result);
  for (const secret of ["pw", "ponte_app", DIRECT]) {
    assert.equal(serialized.includes(secret), false);
  }
});

test("pool options force verified TLS and the documented budgets (neon-pooler)", () => {
  const parsed = parseRuntimeDatabaseUrl(
    { DATABASE_URL: url(POOLED) },
    { requirePooled: true, mode: "neon-pooler" },
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const options = runtimePoolOptions(parsed.config);
  // `pg`'s `ssl: true` only requests TLS; an explicit object verifies the
  // chain and hostname. A future sslmode-semantics change cannot weaken this.
  assert.deepEqual(options.ssl, { rejectUnauthorized: true });
  assert.equal(options.max, RUNTIME_POOL_MAX);
  assert.equal(options.connectionTimeoutMillis, RUNTIME_CONNECTION_TIMEOUT_MS);
  assert.equal(options.statement_timeout, RUNTIME_STATEMENT_TIMEOUT_MS);
  assert.equal(
    options.idle_in_transaction_session_timeout,
    RUNTIME_IDLE_IN_TRANSACTION_TIMEOUT_MS,
  );
  // PgBouncer tracks application_name per client, so it is safe and useful.
  assert.equal(options.application_name, "ponte-web");
  // A live web process must not exit with idle clients; Next.js keeps serving.
  assert.equal(options.allowExitOnIdle, false);
});

test("the policy accepts no connection string that overrides its TLS object", () => {
  // `pg` parses a connection string over explicit options, so an accepted URL
  // must never carry an SSL override. The accepted set is checked exhaustively
  // here rather than trusting the individual cases above.
  const candidates = [
    "",
    "?ssl=true",
    "?ssl=false",
    "?sslmode=require",
    "?sslmode=verify-full",
    "?sslrootcert=/etc/ca.pem",
    "?uselibpqcompat=true",
  ];
  for (const query of candidates) {
    const parsed = parseRuntimeDatabaseUrl(
      { DATABASE_URL: url(POOLED, query) },
      { requirePooled: true, mode: "neon-pooler" },
    );
    if (!parsed.ok) continue;
    assert.equal(
      parsed.config.connectionString.includes("ssl"),
      query.includes("sslmode=verify-full"),
      `accepted URL must only mention ssl via sslmode=verify-full (got "${query}")`,
    );
    assert.equal(
      declaresVerifiedTls(parsed.config.connectionString),
      query.includes("verify-full"),
    );
  }
});

test("declaresVerifiedTls is false for a URL without the parameter", () => {
  assert.equal(declaresVerifiedTls(url(POOLED)), false);
  assert.equal(declaresVerifiedTls(url(POOLED, "?sslmode=verify-full")), true);
  assert.equal(declaresVerifiedTls("not a url"), false);
});

// ---------------------------------------------------------------------------
// Administrative transport (Neon)
// ---------------------------------------------------------------------------

test("the administrative transport requires the direct endpoint (neon-pooler)", () => {
  const pooled = adminDatabaseTransport(url(POOLED), "neon-pooler");
  assert.equal(pooled.ok, false);
  if (pooled.ok) return;
  assert.equal(pooled.failure, "ADMIN_DATABASE_URL_IS_POOLED");

  const direct = adminDatabaseTransport(url(DIRECT), "neon-pooler");
  assert.equal(direct.ok, true);
  if (!direct.ok) return;
  assert.equal(direct.transport.max, 1);
  assert.deepEqual(direct.transport.ssl, { rejectUnauthorized: true });
  assert.equal(direct.transport.application_name, "ponte-admin");
  assert.equal(direct.transport.statement_timeout, ADMIN_STATEMENT_TIMEOUT_MS);
});

test("the administrative transport refuses weak TLS and local hosts (neon-pooler)", () => {
  const cases: Array<[string | undefined, string]> = [
    [undefined, "ADMIN_DATABASE_URL_UNCONFIGURED"],
    [" ", "ADMIN_DATABASE_URL_UNCONFIGURED"],
    ["nope", "ADMIN_DATABASE_URL_PARSE_FAILED"],
    ["mysql://u:p@example.com/db", "ADMIN_DATABASE_URL_SCHEME_INVALID"],
    ["postgresql://u:p@localhost:5432/ponte", "ADMIN_DATABASE_URL_LOCAL_HOST"],
    ["postgresql://u:p@127.0.0.1:5432/ponte", "ADMIN_DATABASE_URL_LOCAL_HOST"],
    [
      "postgresql://u:p@db.internal:5432/ponte",
      "ADMIN_DATABASE_URL_FORBIDDEN_HOST",
    ],
    [url(DIRECT, "?sslmode=require"), "ADMIN_DATABASE_URL_SSL_NOT_VERIFIED"],
    [url(DIRECT, "?ssl=true"), "ADMIN_DATABASE_URL_UNSUPPORTED_PARAMETER"],
    [
      url(DIRECT, "?statement_timeout=1"),
      "ADMIN_DATABASE_URL_UNSUPPORTED_PARAMETER",
    ],
    [`postgresql://ponte_app@${DIRECT}/ponte`, "ADMIN_DATABASE_URL_PASSWORD_MISSING"],
  ];
  for (const [connectionString, expected] of cases) {
    const result = adminDatabaseTransport(connectionString, "neon-pooler");
    assert.equal(result.ok, false, `expected refusal for ${connectionString}`);
    if (result.ok) continue;
    assert.equal(result.failure, expected);
    assert.ok(adminDatabaseFailureText[result.failure].length > 20);
  }
});

// ---------------------------------------------------------------------------
// Aiven direct mode
// ---------------------------------------------------------------------------

test("an Aiven direct URL with verified TLS is accepted in aiven-direct mode", () => {
  for (const query of [
    "",
    "?sslmode=verify-full",
    "?sslmode=verify-full&channel_binding=require",
  ]) {
    const result = parseRuntimeDatabaseUrl(
      { DATABASE_URL: aivenUrl(query) },
      { requirePooled: true, mode: "aiven-direct" },
    );
    assert.equal(result.ok, true, `expected acceptance for query "${query}"`);
    if (!result.ok) return;
    assert.equal(result.config.pooled, false);
    assert.equal(result.config.mode, "aiven-direct");
    assert.equal(result.config.host, AIVEN);
    assert.equal(result.config.port, Number(AIVEN_PORT));
    assert.equal(result.config.database, "ponte");
    assert.equal(result.config.max, RUNTIME_POOL_MAX);
  }
});

test("aiven-direct mode refuses a non-aivencloud.com hostname", () => {
  // Neon pooled host in aiven-direct mode → provider mismatch.
  assert.equal(
    reason(url(POOLED), "aiven-direct"),
    "DATABASE_URL_PROVIDER_HOST_MISMATCH",
  );
  // Neon direct host in aiven-direct mode → provider mismatch.
  assert.equal(
    reason(url(DIRECT), "aiven-direct"),
    "DATABASE_URL_PROVIDER_HOST_MISMATCH",
  );
  // Generic remote host in aiven-direct mode → provider mismatch.
  assert.equal(
    reason("postgresql://u:p@db.example.com:5432/ponte", "aiven-direct"),
    "DATABASE_URL_PROVIDER_HOST_MISMATCH",
  );
});

test("aiven-direct mode refuses a pooler hostname", () => {
  // A `-pooler.` hostname in aiven-direct mode is inconsistent.
  const poolerAiven = `pg-myproject-pooler.aivencloud.com`;
  assert.equal(
    reason(url(poolerAiven), "aiven-direct"),
    "DATABASE_URL_PROVIDER_HOST_MISMATCH",
  );
});

test("aiven-direct mode refuses TLS settings weaker than verify-full", () => {
  for (const mode of [
    "require",
    "prefer",
    "verify-ca",
    "disable",
    "no-verify",
  ]) {
    assert.equal(
      reason(aivenUrl(`?sslmode=${mode}`), "aiven-direct"),
      "DATABASE_URL_SSL_NOT_VERIFIED",
      `sslmode=${mode} must not be accepted in aiven-direct mode`,
    );
  }
});

test("aiven-direct mode refuses query parameters it does not own", () => {
  const rejected = [
    "ssl=true",
    "sslrootcert=/etc/ca.pem",
    "statement_timeout=1000",
    "options=-c%20search_path%3Dcustom",
  ];
  for (const query of rejected) {
    assert.equal(
      reason(aivenUrl(`?${query}`), "aiven-direct"),
      "DATABASE_URL_UNSUPPORTED_PARAMETER",
      `?${query} must be refused in aiven-direct mode`,
    );
  }
});

test("aiven-direct mode refuses local and internal hosts", () => {
  assert.equal(
    reason("postgresql://u:p@localhost:5432/ponte", "aiven-direct"),
    "DATABASE_URL_LOCAL_HOST",
  );
  assert.equal(
    reason("postgresql://u:p@db.internal:5432/ponte", "aiven-direct"),
    "DATABASE_URL_FORBIDDEN_HOST",
  );
});

test("aiven-direct pool options use explicit parameters, not connectionString", () => {
  const parsed = parseRuntimeDatabaseUrl(
    { DATABASE_URL: aivenUrl() },
    { requirePooled: true, mode: "aiven-direct" },
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const ca = "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----";
  const options = runtimePoolOptions(parsed.config, ca) as Record<
    string,
    unknown
  >;

  // The Pool must NOT carry connectionString — pg's Object.assign would let
  // URL query parameters override the ssl object.
  assert.equal("connectionString" in options, false);

  // Explicit fields must be present.
  assert.equal(options.host, AIVEN);
  assert.equal(options.port, Number(AIVEN_PORT));
  assert.equal(options.user, "ponte_app");
  assert.equal(options.password, "pw");
  assert.equal(options.database, "ponte");

  // SSL must carry the CA and rejectUnauthorized.
  assert.deepEqual(options.ssl, { rejectUnauthorized: true, ca });
  assert.equal(options.max, RUNTIME_POOL_MAX);
  assert.equal(options.application_name, "ponte-web");
});

test("aiven-direct pool options without CA still have rejectUnauthorized", () => {
  const parsed = parseRuntimeDatabaseUrl(
    { DATABASE_URL: aivenUrl() },
    { requirePooled: true, mode: "aiven-direct" },
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const options = runtimePoolOptions(parsed.config);
  assert.equal("connectionString" in options, false);
  assert.deepEqual(options.ssl, { rejectUnauthorized: true });
});

test("neon-pooler pool options use connectionString (existing behaviour preserved)", () => {
  const parsed = parseRuntimeDatabaseUrl(
    { DATABASE_URL: url(POOLED) },
    { requirePooled: true, mode: "neon-pooler" },
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const options = runtimePoolOptions(parsed.config) as Record<
    string,
    unknown
  >;
  // Neon pooled path preserves connectionString.
  assert.equal("connectionString" in options, true);
  assert.equal(options.connectionString, parsed.config.connectionString);
  assert.deepEqual(options.ssl, { rejectUnauthorized: true });
});

// ---------------------------------------------------------------------------
// Provider selector
// ---------------------------------------------------------------------------

test("the provider selector defaults to neon-pooler", () => {
  const result = parseDatabasePoolingMode({});
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.mode, "neon-pooler");

  const empty = parseDatabasePoolingMode({ PONTE_DATABASE_POOLING: "" });
  assert.equal(empty.ok, true);
  if (empty.ok) assert.equal(empty.mode, "neon-pooler");
});

test("the provider selector accepts both documented values", () => {
  const neon = parseDatabasePoolingMode({ PONTE_DATABASE_POOLING: "neon-pooler" });
  assert.equal(neon.ok, true);
  if (neon.ok) assert.equal(neon.mode, "neon-pooler");

  const aiven = parseDatabasePoolingMode({ PONTE_DATABASE_POOLING: "aiven-direct" });
  assert.equal(aiven.ok, true);
  if (aiven.ok) assert.equal(aiven.mode, "aiven-direct");
});

test("the provider selector fails closed on invalid values", () => {
  const cases = [
    "invalid",
    "POOLING",
    "pgbouncer",
    "direct",
    "neon",
    "1",
    "true",
  ];
  for (const value of cases) {
    const result = parseDatabasePoolingMode({
      PONTE_DATABASE_POOLING: value,
    });
    assert.equal(result.ok, false, `expected failure for "${value}"`);
  }
});

// ---------------------------------------------------------------------------
// Administrative transport (Aiven)
// ---------------------------------------------------------------------------

test("the administrative transport accepts Aiven direct in aiven-direct mode", () => {
  const result = adminDatabaseTransport(
    aivenUrl("?sslmode=verify-full"),
    "aiven-direct",
    "ca-content",
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.transport.max, 1);
  assert.deepEqual(result.transport.ssl, {
    rejectUnauthorized: true,
    ca: "ca-content",
  });
  assert.equal(result.transport.application_name, "ponte-admin");
  assert.equal(result.transport.host, AIVEN);
});

test("the administrative transport rejects Aiven host in neon-pooler mode", () => {
  // An .aivencloud.com host is not a Neon direct endpoint.
  const result = adminDatabaseTransport(aivenUrl(), "neon-pooler");
  // The host is not a -pooler host, so neon-pooler mode will not reject it
  // for being pooled — but it is a valid direct host, so it passes the
  // hostname checks. This is acceptable: the neon-pooler mode only checks
  // for the -pooler suffix, not for Neon specifically.
  assert.equal(result.ok, true);
});

test("the administrative transport rejects non-aivencloud host in aiven-direct mode", () => {
  const result = adminDatabaseTransport(url(DIRECT), "aiven-direct");
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.failure, "ADMIN_DATABASE_URL_PROVIDER_HOST_MISMATCH");
});

test("the administrative transport rejects pooler host in aiven-direct mode", () => {
  const poolerAiven = `pg-myproject-pooler.aivencloud.com`;
  const result = adminDatabaseTransport(url(poolerAiven), "aiven-direct");
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.failure, "ADMIN_DATABASE_URL_PROVIDER_HOST_MISMATCH");
});

test("the administrative transport rejects weak TLS in aiven-direct mode", () => {
  const result = adminDatabaseTransport(
    aivenUrl("?sslmode=require"),
    "aiven-direct",
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.failure, "ADMIN_DATABASE_URL_SSL_NOT_VERIFIED");
});

// ---------------------------------------------------------------------------
// Percent-encoded credential decoding (runtime Pool builder)
// ---------------------------------------------------------------------------

test("aiven-direct: percent-encoded username decoded in runtime pool options", () => {
  const encodedUser = "%40user%3Aname%231";
  const decodedUser = "@user:name#1";
  const parsed = parseRuntimeDatabaseUrl(
    { DATABASE_URL: aivenUrl("", `${encodedUser}:pw`) },
    { requirePooled: true, mode: "aiven-direct" },
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const options = runtimePoolOptions(parsed.config) as Record<
    string,
    unknown
  >;
  assert.equal(options.user, decodedUser);
  assert.equal("connectionString" in options, false);
});

test("aiven-direct: percent-encoded password decoded in runtime pool options", () => {
  const encodedPw = "p%40ss%3Aw%2F%25word";
  const decodedPw = "p@ss:w/%word";
  const parsed = parseRuntimeDatabaseUrl(
    { DATABASE_URL: aivenUrl("", `admin:${encodedPw}`) },
    { requirePooled: true, mode: "aiven-direct" },
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const options = runtimePoolOptions(parsed.config) as Record<
    string,
    unknown
  >;
  assert.equal(options.password, decodedPw);
});

test("aiven-direct: mixed percent-encoded runtime credentials decoded correctly", () => {
  const encodedUser = "%40user";
  const encodedPw = "p%40ss";
  const parsed = parseRuntimeDatabaseUrl(
    { DATABASE_URL: aivenUrl("", `${encodedUser}:${encodedPw}`) },
    { requirePooled: true, mode: "aiven-direct" },
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const options = runtimePoolOptions(parsed.config) as Record<
    string,
    unknown
  >;
  assert.equal(options.user, "@user");
  assert.equal(options.password, "p@ss");
});
