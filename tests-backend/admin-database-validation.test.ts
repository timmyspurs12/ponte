import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import {
  adminDatabaseTransport,
  type AdminDatabaseFailure,
} from "../src/server/admin-database";
import {
  canonicaliseUsername,
  resolveAdminTransport,
  type AdminTransportFailure,
} from "../scripts/admin-transport";
import { diagnoseAdminDatabaseUrls } from "../scripts/diagnose-admin-database";

const HOST = "pg-synthetic.aivencloud.com";
const OTHER_HOST = "pg-other-synthetic.aivencloud.com";
const PORT = "28633";
const DATABASE = "defaultdb";
const ADMIN_USER = "synthetic_admin";
const RUNTIME_USER = "synthetic_runtime";
const ADMIN_PASSWORD = "synthetic-admin-password";
const RUNTIME_PASSWORD = "synthetic-runtime-password";
const VERIFIED_QUERY = "?sslmode=verify-full";

function syntheticUrl(
  scheme = "postgresql",
  username = ADMIN_USER,
  password = ADMIN_PASSWORD,
  host = HOST,
  port = PORT,
  database = DATABASE,
  query = VERIFIED_QUERY,
): string {
  return `${scheme}://${username}:${password}@${host}:${port}/${database}${query}`;
}

function runtimeUrl(): string {
  return syntheticUrl(
    "postgresql",
    RUNTIME_USER,
    RUNTIME_PASSWORD,
    HOST,
    PORT,
    DATABASE,
    VERIFIED_QUERY,
  );
}

function transportFailure(
  connectionString: string,
  mode: "aiven-direct" | "neon-pooler" = "aiven-direct",
): AdminDatabaseFailure {
  const result = adminDatabaseTransport(connectionString, mode, "synthetic-ca");
  assert.equal(result.ok, false);
  if (result.ok) throw new Error("expected transport refusal");
  return result.failure;
}

function resolverFailure(
  environment: Record<string, string | undefined>,
): AdminTransportFailure {
  const result = resolveAdminTransport(environment);
  assert.equal(result.ok, false);
  if (result.ok) throw new Error("expected resolver refusal");
  return result.failure;
}

test("postgres and postgresql URLs with verified TLS are accepted", () => {
  for (const scheme of ["postgres", "postgresql"]) {
    const result = adminDatabaseTransport(
      syntheticUrl(scheme),
      "aiven-direct",
      "synthetic-ca",
    );
    assert.equal(result.ok, true);
  }
});

test("structural URL failures have distinct sanitized reason codes", () => {
  const cases: Array<[string, AdminDatabaseFailure]> = [
    [
      syntheticUrl("postgresql", "", ADMIN_PASSWORD),
      "ADMIN_DATABASE_URL_USERNAME_MISSING",
    ],
    [
      syntheticUrl("postgresql", ADMIN_USER, ""),
      "ADMIN_DATABASE_URL_PASSWORD_MISSING",
    ],
    [
      syntheticUrl("postgresql", ADMIN_USER, ADMIN_PASSWORD, HOST, PORT, ""),
      "ADMIN_DATABASE_URL_DATABASE_MISSING",
    ],
    [
      `postgresql://${ADMIN_USER}:${ADMIN_PASSWORD}@${HOST}:${PORT}?sslmode=verify-full`,
      "ADMIN_DATABASE_URL_DATABASE_MISSING",
    ],
    [syntheticUrl("mysql"), "ADMIN_DATABASE_URL_SCHEME_INVALID"],
    ["not a URL", "ADMIN_DATABASE_URL_PARSE_FAILED"],
    ["postgresql://", "ADMIN_DATABASE_URL_HOSTNAME_MISSING"],
    [
      `postgresql://:${ADMIN_PASSWORD}@${HOST}:${PORT}/${DATABASE}${VERIFIED_QUERY}`,
      "ADMIN_DATABASE_URL_USERNAME_MISSING",
    ],
  ];

  for (const [connectionString, expected] of cases) {
    assert.equal(transportFailure(connectionString), expected);
  }
});

test("unencoded reserved password characters are refused", () => {
  const cases: Array<[string, AdminDatabaseFailure]> = [
    [
      syntheticUrl("postgresql", ADMIN_USER, "p@ss"),
      "ADMIN_DATABASE_URL_ENCODING_INVALID",
    ],
    [
      syntheticUrl("postgresql", ADMIN_USER, "p:ss"),
      "ADMIN_DATABASE_URL_ENCODING_INVALID",
    ],
    [
      syntheticUrl("postgresql", ADMIN_USER, "p#ss"),
      "ADMIN_DATABASE_URL_PARSE_FAILED",
    ],
    [
      syntheticUrl("postgresql", ADMIN_USER, "p?ss"),
      "ADMIN_DATABASE_URL_PARSE_FAILED",
    ],
    [
      syntheticUrl("postgresql", ADMIN_USER, "p/ss"),
      "ADMIN_DATABASE_URL_PARSE_FAILED",
    ],
    [
      syntheticUrl("postgresql", ADMIN_USER, "p%ZZ"),
      "ADMIN_DATABASE_URL_ENCODING_INVALID",
    ],
  ];

  for (const [connectionString, expected] of cases) {
    assert.equal(transportFailure(connectionString), expected);
  }
});

test("percent-encoded reserved password characters are accepted", () => {
  const result = adminDatabaseTransport(
    syntheticUrl("postgresql", ADMIN_USER, "p%40ss%3Aword%23%3F%2F"),
    "aiven-direct",
    "synthetic-ca",
  );
  assert.equal(result.ok, true);
});

test("fragments, unsupported parameters, and SSL modes have distinct failures", () => {
  assert.equal(
    transportFailure(`${syntheticUrl()}#unexpected`),
    "ADMIN_DATABASE_URL_FRAGMENT_PRESENT",
  );
  assert.equal(
    transportFailure(
      syntheticUrl(
        "postgresql",
        ADMIN_USER,
        ADMIN_PASSWORD,
        HOST,
        PORT,
        DATABASE,
        "?sslmode=verify-full&application_name=synthetic",
      ),
    ),
    "ADMIN_DATABASE_URL_UNSUPPORTED_PARAMETER",
  );
  assert.equal(
    transportFailure(
      syntheticUrl(
        "postgresql",
        ADMIN_USER,
        ADMIN_PASSWORD,
        HOST,
        PORT,
        DATABASE,
        "?sslmode=require",
      ),
    ),
    "ADMIN_DATABASE_URL_SSL_NOT_VERIFIED",
  );
  assert.equal(
    transportFailure(
      syntheticUrl(
        "postgresql",
        ADMIN_USER,
        ADMIN_PASSWORD,
        HOST,
        PORT,
        DATABASE,
        "",
      ),
    ),
    "ADMIN_DATABASE_URL_SSL_NOT_VERIFIED",
  );
});

test("resolver preserves whitespace semantics and never falls back for padded input", () => {
  assert.equal(
    resolverFailure({
      PONTE_ADMIN_DATABASE_URL: ` ${syntheticUrl()} `,
      DATABASE_URL: runtimeUrl(),
      PONTE_DATABASE_POOLING: "aiven-direct",
    }),
    "ADMIN_DATABASE_URL_WHITESPACE",
  );
  assert.equal(
    resolverFailure({ PONTE_ADMIN_DATABASE_URL: " \t\n " }),
    "ADMIN_DATABASE_URL_UNCONFIGURED",
  );

  const local = "postgresql://synthetic:pw@localhost:54329/ponte";
  const fallback = resolveAdminTransport({
    PONTE_ADMIN_DATABASE_URL: " ",
    DATABASE_URL: local,
    NODE_ENV: "development",
    PONTE_DEV_AUTH: "1",
  });
  assert.equal(fallback.ok, true);
  if (fallback.ok) assert.equal(fallback.profile, "local-dev");
});

test("Aiven endpoint and username mismatches fail closed", () => {
  const cases: Array<Record<string, string | undefined>> = [
    {
      PONTE_ADMIN_DATABASE_URL: syntheticUrl(
        "postgresql",
        ADMIN_USER,
        ADMIN_PASSWORD,
        OTHER_HOST,
      ),
      DATABASE_URL: runtimeUrl(),
    },
    {
      PONTE_ADMIN_DATABASE_URL: syntheticUrl(
        "postgresql",
        ADMIN_USER,
        ADMIN_PASSWORD,
        HOST,
        "28634",
      ),
      DATABASE_URL: runtimeUrl(),
    },
    {
      PONTE_ADMIN_DATABASE_URL: syntheticUrl(
        "postgresql",
        ADMIN_USER,
        ADMIN_PASSWORD,
        HOST,
        PORT,
        "otherdb",
      ),
      DATABASE_URL: runtimeUrl(),
    },
    {
      PONTE_ADMIN_DATABASE_URL: syntheticUrl(
        "postgresql",
        RUNTIME_USER,
        ADMIN_PASSWORD,
      ),
      DATABASE_URL: runtimeUrl(),
    },
  ];

  for (const environment of cases) {
    assert.equal(
      resolverFailure({
        ...environment,
        PONTE_DATABASE_POOLING: "aiven-direct",
      }),
      "ADMIN_DATABASE_URL_ENDPOINT_MISMATCH",
    );
  }
});

test("diagnostic reports every requested check without disclosing values", () => {
  const environment = {
    PONTE_ADMIN_DATABASE_URL: syntheticUrl(),
    DATABASE_URL: runtimeUrl(),
    PONTE_DATABASE_POOLING: "aiven-direct",
  };
  const diagnostic = diagnoseAdminDatabaseUrls(environment);
  const requiredChecks = [
    "secretPresent",
    "surroundingWhitespaceAbsent",
    "urlParsingSuccessful",
    "postgresqlProtocolAccepted",
    "hostnamePresent",
    "usernamePresent",
    "passwordPresent",
    "databasePathPresent",
    "fragmentAbsent",
    "queryParametersSupported",
    "sslModeVerifyFull",
    "aivenHostnamePolicySatisfied",
    "runtimeAdminHostnameMatch",
    "runtimeAdminPortMatch",
    "runtimeAdminDatabaseMatch",
    "runtimeAdminUsernamesDistinct",
    "runtimeUrlParsingSuccessful",
    "poolingModeValid",
    "aivenDirectMode",
  ] as const;

  for (const check of requiredChecks) {
    assert.equal(diagnostic[check], true, check);
  }
  assert.equal(diagnostic.failure, null);

  // These are URL facts, not mode-gated policy results. A Neon-mode run must
  // still reveal that the synthetic Aiven URLs match each other.
  const neonDiagnostic = diagnoseAdminDatabaseUrls({
    ...environment,
    PONTE_DATABASE_POOLING: "neon-pooler",
  });
  assert.equal(neonDiagnostic.aivenHostnamePolicySatisfied, true);
  assert.equal(neonDiagnostic.runtimeAdminHostnameMatch, true);
  assert.equal(neonDiagnostic.runtimeAdminPortMatch, true);
  assert.equal(neonDiagnostic.runtimeAdminDatabaseMatch, true);
  assert.equal(neonDiagnostic.runtimeAdminUsernamesDistinct, true);
  assert.equal(neonDiagnostic.poolingModeValid, true);
  assert.equal(neonDiagnostic.aivenDirectMode, false);

  const serialized = JSON.stringify(diagnostic);
  const forbiddenValues = [
    syntheticUrl(),
    runtimeUrl(),
    ADMIN_USER,
    RUNTIME_USER,
    ADMIN_PASSWORD,
    RUNTIME_PASSWORD,
    HOST,
    DATABASE,
    "sslmode=verify-full",
    "postgresql://",
  ];
  for (const value of forbiddenValues) {
    assert.equal(
      serialized.includes(value),
      false,
      "diagnostic leaked a value",
    );
  }
});

test("diagnostic CLI emits only sanitized JSON", () => {
  const environment = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    NODE_ENV: "test" as const,
    PONTE_ADMIN_DATABASE_URL: syntheticUrl(),
    DATABASE_URL: runtimeUrl(),
    PONTE_DATABASE_POOLING: "aiven-direct",
  };
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/diagnose-admin-database.ts"],
    { env: environment, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const output = result.stdout + result.stderr;
  const diagnostic = JSON.parse(result.stdout) as ReturnType<
    typeof diagnoseAdminDatabaseUrls
  >;
  assert.equal(diagnostic.failure, null);
  for (const value of [
    syntheticUrl(),
    runtimeUrl(),
    ADMIN_USER,
    RUNTIME_USER,
    ADMIN_PASSWORD,
    RUNTIME_PASSWORD,
    HOST,
    DATABASE,
    "sslmode=verify-full",
    "postgresql://",
  ]) {
    assert.equal(output.includes(value), false, "CLI leaked a value");
  }

  const weakUrl = syntheticUrl(
    "postgresql",
    ADMIN_USER,
    ADMIN_PASSWORD,
    HOST,
    PORT,
    DATABASE,
    "?sslmode=require",
  );
  const weakResult = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/diagnose-admin-database.ts"],
    {
      env: { ...environment, PONTE_ADMIN_DATABASE_URL: weakUrl },
      encoding: "utf8",
    },
  );
  assert.equal(weakResult.status, 1);
  const weakOutput = weakResult.stdout + weakResult.stderr;
  const weakDiagnostic = JSON.parse(weakResult.stdout) as ReturnType<
    typeof diagnoseAdminDatabaseUrls
  >;
  assert.equal(weakDiagnostic.failure, "ADMIN_DATABASE_URL_SSL_NOT_VERIFIED");
  for (const value of [weakUrl, ADMIN_PASSWORD, HOST, "sslmode=require"]) {
    assert.equal(weakOutput.includes(value), false, "CLI leaked a value");
  }
});

test("diagnostic identifies structural and whitespace failures safely", () => {
  const missingPassword = diagnoseAdminDatabaseUrls({
    PONTE_ADMIN_DATABASE_URL: syntheticUrl("postgresql", ADMIN_USER, ""),
    DATABASE_URL: runtimeUrl(),
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  assert.equal(missingPassword.passwordPresent, false);
  assert.equal(missingPassword.failure, "ADMIN_DATABASE_URL_PASSWORD_MISSING");

  const malformedRuntime = diagnoseAdminDatabaseUrls({
    PONTE_ADMIN_DATABASE_URL: syntheticUrl(),
    DATABASE_URL: "not a URL",
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  assert.equal(malformedRuntime.runtimeUrlParsingSuccessful, false);
  assert.equal(
    malformedRuntime.failure,
    "ADMIN_DATABASE_URL_ENDPOINT_MISMATCH",
  );

  const padded = diagnoseAdminDatabaseUrls({
    PONTE_ADMIN_DATABASE_URL: ` ${syntheticUrl()} `,
    DATABASE_URL: runtimeUrl(),
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  assert.equal(padded.surroundingWhitespaceAbsent, false);
  assert.equal(padded.failure, "ADMIN_DATABASE_URL_WHITESPACE");

  const blank = diagnoseAdminDatabaseUrls({
    PONTE_ADMIN_DATABASE_URL: " \t\n ",
  });
  assert.equal(blank.secretPresent, true);
  assert.equal(blank.surroundingWhitespaceAbsent, false);
  assert.equal(blank.failure, "ADMIN_DATABASE_URL_UNCONFIGURED");

  // The driver parser reads sslrootcert files. The diagnostic must reject
  // that parameter before canonicalising either username, even though this
  // synthetic path is readable on the test runner.
  const fileLoadingRuntime = runtimeUrl().replace(
    VERIFIED_QUERY,
    `${VERIFIED_QUERY}&sslrootcert=%2Fdev%2Fnull`,
  );
  assert.equal(canonicaliseUsername(fileLoadingRuntime), null);
  const fileLoadingDiagnostic = diagnoseAdminDatabaseUrls({
    PONTE_ADMIN_DATABASE_URL: syntheticUrl(),
    DATABASE_URL: fileLoadingRuntime,
    PONTE_DATABASE_POOLING: "aiven-direct",
  });
  assert.equal(
    fileLoadingDiagnostic.failure,
    "ADMIN_DATABASE_URL_ENDPOINT_MISMATCH",
  );
  assert.equal(fileLoadingDiagnostic.runtimeAdminUsernamesDistinct, false);
});

test("diagnostic workflow is dispatch-only and contains no database operation", () => {
  const source = readFileSync(
    ".github/workflows/admin-database-diagnostics.yml",
    "utf8",
  );
  assert.match(source, /workflow_dispatch/);
  assert.match(
    source,
    /PONTE_ADMIN_DATABASE_URL: \$\{\{ secrets\.PONTE_DATABASE_URL_DIRECT \}\}/,
  );
  assert.match(source, /DATABASE_URL: \$\{\{ secrets\.PONTE_DATABASE_URL \}\}/);
  assert.match(source, /scripts\/diagnose-admin-database\.ts/);
  for (const forbidden of [
    "new Pool",
    "db:ops:run",
    "AIVEN_CA_CERT",
    "npm run db:",
  ]) {
    assert.equal(source.includes(forbidden), false);
  }
});
