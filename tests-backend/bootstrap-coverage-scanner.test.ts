/**
 * Regression tests for the TypeScript-compiler-API coverage scanner
 * (`helpers/bootstrap-coverage-scanner`): six unsafe bootstrap-safety
 * patterns must each be reported, and their properly guarded
 * counterparts must scan clean.
 *
 * The fixtures are source STRINGS, never executed as code — they pin
 * the scanner's static rules:
 *   1. a target gate that appears AFTER the construction does not count;
 *   2. identity verification on a different connection does not count
 *      for a mutation on the actual one;
 *   3. an intermediate variable that derives a URL needs the derived
 *      policy — a plain bootstrap assert is not sufficient;
 *   4. a params-configured pool pointing at another database is a
 *      derived connection and must be gated as one;
 *   5. source order matters: a destructive statement before its
 *      verification is reported even when a verification exists later;
 *   6. cleanup/teardown connections are scanned like any other code.
 *
 * This suite connects to nothing.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { scanBootstrapCoverage } from "./helpers/bootstrap-coverage-scanner";

/** Scan a fixture and return the finding kinds, in source order. */
function kinds(source: string): string[] {
  return scanBootstrapCoverage(source, { file: "fixture.test.ts" }).map(
    (f) => f.kind,
  );
}

describe("bootstrap coverage scanner fixtures", () => {
  test("1. guard-after-construction: a gate placed after the factory does not count", () => {
    const unsafe = `
const pool = safePool({ connectionString: bootstrapUrl });
await assertDisposableBootstrapTarget(bootstrapUrl);
await pool.query(\`SELECT 1\`);
`;
    assert.deepEqual(kinds(unsafe), [
      "construction-without-target-gate",
    ]);

    const guarded = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const pool = safePool({ connectionString: bootstrapUrl });
await pool.query(\`SELECT 1\`);
`;
    assert.deepEqual(kinds(guarded), []);
  });

  test("2. verify-on-different-connection: verification must run on the mutating connection", () => {
    const unsafe = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const pool = safePool({ connectionString: bootstrapUrl });
const other = await pool.connect();
await verifyDisposableBootstrapServer(bootstrapUrl, (sql) => other.query(sql));
const client = await pool.connect();
await client.query(\`DROP TABLE legacy_rows\`);
`;
    assert.deepEqual(kinds(unsafe), [
      "mutation-before-identity-verification",
    ]);

    const guarded = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const pool = safePool({ connectionString: bootstrapUrl });
const client = await pool.connect();
await verifyDisposableBootstrapServer(bootstrapUrl, (sql) => client.query(sql));
await client.query(\`DROP TABLE legacy_rows\`);
`;
    assert.deepEqual(kinds(guarded), []);
  });

  test("3. intermediate-var derived without the derived policy: a plain bootstrap assert is not enough", () => {
    const unsafe = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const derivedUrl = bootstrapUrl.replace(
  /^postgres:\\/\\/[^/]+\\//,
  "postgres://discovered-host:5432/",
);
const pool = safePool({ connectionString: derivedUrl });
await pool.query(\`SELECT 1\`);
`;
    assert.deepEqual(kinds(unsafe), [
      "derived-construction-without-derived-policy",
    ]);

    const viaGate = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const derivedUrl = bootstrapUrl.replace(
  /^postgres:\\/\\/[^/]+\\//,
  "postgres://discovered-host:5432/",
);
await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fix_gate", {
  databasePrefix: "ponte_fix_",
});
const pool = safePool({ connectionString: derivedUrl });
await pool.query(\`SELECT 1\`);
`;
    // Issue 1: the derive call's result is discarded and the pool's URL
    // comes from an independent `.replace` — the mere presence of a
    // derived-policy call never gates an unrelated construction.
    assert.deepEqual(kinds(viaGate), [
      "derived-construction-without-derived-policy",
    ]);

    const viaFactory = `
const pool = guardedDerivedBootstrapPool(
  bootstrapUrl,
  "ponte_fix_factory",
  { databasePrefix: "ponte_fix_" },
);
await pool.query(\`SELECT 1\`);
`;
    assert.deepEqual(kinds(viaFactory), []);
  });

  test("4. params-configured pool naming another database is a derived connection", () => {
    const unsafe = `
const params = bootstrapUrl ? parsePgUrl(bootstrapUrl) : null;
const pool = safePool({
  host: params.host,
  port: params.port,
  user: params.user,
  database: "ponte_some_other_db",
  max: 1,
});
await pool.query(\`SELECT 1\`);
`;
    assert.deepEqual(kinds(unsafe), [
      "derived-construction-without-derived-policy",
    ]);

    const guarded = `
const pool = guardedDerivedBootstrapPool(
  bootstrapUrl,
  "ponte_fix_params",
  { databasePrefix: "ponte_fix_" },
);
await pool.query(\`SELECT 1\`);
`;
    assert.deepEqual(kinds(guarded), []);
  });

  test("5. destructive-before-verify: source order is enforced, later verifies do not count", () => {
    const unsafe = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const pool = safePool({ connectionString: bootstrapUrl });
await pool.query(\`CREATE ROLE ponte_fix_role LOGIN\`);
await verifyDisposableBootstrapServer(bootstrapUrl, (sql) => pool.query(sql));
`;
    assert.deepEqual(kinds(unsafe), [
      "mutation-before-identity-verification",
    ]);

    const guarded = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const pool = safePool({ connectionString: bootstrapUrl });
await verifyDisposableBootstrapServer(bootstrapUrl, (sql) => pool.query(sql));
await pool.query(\`CREATE ROLE ponte_fix_role LOGIN\`);
`;
    assert.deepEqual(kinds(guarded), []);
  });

  test("6. unprotected cleanup/teardown connection: after() bodies are scanned", () => {
    const unsafe = `
after(async () => {
  const cleanup = safePool({ connectionString: bootstrapUrl });
  await cleanup.query(\`DROP DATABASE IF EXISTS ponte_leftover\`);
  await cleanup.end();
});
`;
    const reported = kinds(unsafe);
    assert.ok(
      reported.includes("construction-without-target-gate"),
      `cleanup construction must be gated (${reported.join(", ")})`,
    );
    assert.ok(
      reported.includes("mutation-before-identity-verification"),
      `cleanup mutation must be verified (${reported.join(", ")})`,
    );

    const guarded = `
after(async () => {
  await assertDisposableBootstrapTarget(bootstrapUrl);
  const cleanup = safePool({ connectionString: bootstrapUrl });
  await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
    cleanup.query(sql),
  );
  await cleanup.query(\`DROP DATABASE IF EXISTS ponte_leftover\`);
  await cleanup.end();
});
`;
    assert.deepEqual(kinds(guarded), []);
  });

  test("7. result-flow matrix: consumed, aliased, discarded, and swapped derive results", () => {
    // Positive: the construction consumes the derive result directly.
    const consumed = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a", {
  databasePrefix: "ponte_fx_",
});
const pool = safePool({ connectionString: url });
await pool.query(\`SELECT 1\`);
`;
    assert.deepEqual(kinds(consumed), []);

    // Positive: an alias of the derive result is the same derived value.
    const aliased = `
const url = deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_b", {
  databasePrefix: "ponte_fx_",
});
const alias = url;
const pool = safePool({ connectionString: alias });
await pool.query(\`SELECT 1\`);
`;
    assert.deepEqual(kinds(aliased), []);

    // The derive result is DISCARDED and the pool's URL is built
    // independently — the helper call never gates this construction.
    const discarded = `
await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_c", {
  databasePrefix: "ponte_fx_",
});
const other = bootstrapUrl.replace(
  /^postgres:\\/\\/[^/]+\\//,
  "postgres://discovered:5432/",
);
const pool = safePool({ connectionString: other });
await pool.query(\`SELECT 1\`);
`;
    assert.deepEqual(kinds(discarded), [
      "derived-construction-without-derived-policy",
    ]);

    // Post-check swap: the gated variable is reassigned to a different
    // URL after the validation, and the pool uses the swapped value.
    const swapped = `
let url = bootstrapUrl;
await assertDisposableBootstrapTarget(url);
url = bootstrapUrl.replace(
  /^postgres:\\/\\/[^/]+\\//,
  "postgres://discovered:5432/",
);
const pool = safePool({ connectionString: url });
await pool.query(\`SELECT 1\`);
`;
    assert.deepEqual(kinds(swapped), [
      "derived-construction-without-derived-policy",
    ]);
  });

  test("8. spread-hidden derived database: an intermediate config object cannot hide the derived target", () => {
    const hidden = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const base = {
  connectionString: bootstrapUrl.replace(
    /^postgres:\\/\\/[^/]+\\//,
    "postgres://discovered:5432/",
  ),
};
const pool = safePool({ ...base, max: 1 });
await pool.query(\`SELECT 1\`);
`;
    assert.deepEqual(kinds(hidden), [
      "derived-construction-without-derived-policy",
    ]);
  });

  test("9. an unknown \'user\' never exempts a construction from the bootstrap policy", () => {
    // Unproven role, ungated → must be reported (Round-10 silently
    // exempted any explicit user it could not resolve).
    const unknownUser = `
const pool = safePool({
  connectionString: bootstrapUrl,
  user: someImportedRole,
});
await pool.query(\`SELECT 1\`);
`;
    assert.deepEqual(kinds(unknownUser), [
      "construction-without-target-gate",
    ]);

    // A non-literal user expression is equally unproven.
    const propertyUser = `
const pool = safePool({
  connectionString: bootstrapUrl,
  user: params.user,
});
await pool.query(\`SELECT 1\`);
`;
    assert.deepEqual(kinds(propertyUser), [
      "construction-without-target-gate",
    ]);

    // With the gate the same construction is covered (it is treated as
    // bootstrap-role, which the gate protects).
    const gated = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const pool = safePool({
  connectionString: bootstrapUrl,
  user: someImportedRole,
});
await pool.query(\`SELECT 1\`);
`;
    assert.deepEqual(kinds(gated), []);
  });

  test("10. verification execution: unused, unawaited, branch-only, and never-invoked helpers do not count", () => {
    // The helper exists but is NEVER invoked.
    const unused = `
async function verifyThing(pool: unknown): Promise<void> {
  await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
    pool.query(sql),
  );
}
await assertDisposableBootstrapTarget(bootstrapUrl);
const pool = safePool({ connectionString: bootstrapUrl });
await pool.query(\`DROP TABLE legacy_rows\`);
`;
    assert.deepEqual(kinds(unused), [
      "mutation-before-identity-verification",
    ]);

    // Fire-and-forget: the verification is not awaited, so its success
    // is not established before the mutation.
    const unawaited = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const pool = safePool({ connectionString: bootstrapUrl });
void verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
  pool.query(sql),
);
await pool.query(\`DROP TABLE legacy_rows\`);
`;
    assert.deepEqual(kinds(unawaited), [
      "mutation-before-identity-verification",
    ]);

    // Verification inside an optional branch does not cover a mutation
    // that runs outside that branch.
    const branchOnly = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const pool = safePool({ connectionString: bootstrapUrl });
if (process.env.PONTE_EXTRA_CHECK) {
  await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
    pool.query(sql),
  );
}
await pool.query(\`DROP TABLE legacy_rows\`);
`;
    assert.deepEqual(kinds(branchOnly), [
      "mutation-before-identity-verification",
    ]);

    // The verification is only ever handed to a callback that nothing
    // invokes.
    const neverInvoked = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const pool = safePool({ connectionString: bootstrapUrl });
const check = () =>
  verifyDisposableBootstrapServer(bootstrapUrl, (sql) => pool.query(sql));
await pool.query(\`DROP TABLE legacy_rows\`);
`;
    assert.deepEqual(kinds(neverInvoked), [
      "mutation-before-identity-verification",
    ]);

    // Conditional-expression verification: the helper call is not the
    // awaited expression itself.
    const conditional = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const pool = safePool({ connectionString: bootstrapUrl });
await (process.env.PONTE_EXTRA_CHECK
  ? verifyDisposableBootstrapServer(bootstrapUrl, (sql) => pool.query(sql))
  : Promise.resolve());
await pool.query(\`DROP TABLE legacy_rows\`);
`;
    assert.deepEqual(kinds(conditional), [
      "mutation-before-identity-verification",
    ]);

    // Positive: the same helper, awaited on the mutating connection,
    // covers the mutation.
    const awaited = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const pool = safePool({ connectionString: bootstrapUrl });
await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
  pool.query(sql),
);
await pool.query(\`DROP TABLE legacy_rows\`);
`;
    assert.deepEqual(kinds(awaited), []);
  });

  test("11. a pool probe is not a verification for every client of that pool", () => {
    const probe = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const pool = safePool({ connectionString: bootstrapUrl });
const client = await pool.connect();
await pool.query(\`SELECT 1\`);
await client.query(\`DROP TABLE legacy_rows\`);
`;
    assert.deepEqual(kinds(probe), [
      "mutation-before-identity-verification",
    ]);
  });

  test("12. dynamic SQL on a bootstrap connection is reported when its status cannot be established", () => {
    const dynamic = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const pool = safePool({ connectionString: bootstrapUrl });
const ddl = process.env.PONTE_TEST_DDL;
await pool.query(ddl);
`;
    assert.deepEqual(kinds(dynamic), [
      "unclassified-query-on-derived-connection",
    ]);

    // A resolvable constant is classified: privileged SQL still needs
    // the same-connection verification.
    const resolved = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const pool = safePool({ connectionString: bootstrapUrl });
const ddl = "DROP TABLE legacy_rows";
await pool.query(ddl);
`;
    assert.deepEqual(kinds(resolved), [
      "mutation-before-identity-verification",
    ]);

    // Known non-privileged SQL needs no verification.
    const benign = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const pool = safePool({ connectionString: bootstrapUrl });
const stmt = "INSERT INTO audit_log VALUES (1)";
await pool.query(stmt);
`;
    assert.deepEqual(kinds(benign), []);
  });

  test("13. derived provenance: reassignment, shadowing, and unrelated properties invalidate (Round-12)", () => {
    // (1) Derive, then reassign the variable to an unrelated URL — the
    // later binding wins and the construction loses its provenance.
    const reassigned = [
      "await assertDisposableBootstrapTarget(bootstrapUrl);",
      'let url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_reassign", { databasePrefix: "ponte_fx_" });',
      "url = bootstrapUrl.replace(",
      "  /^postgres:\\/\\/[^/]+\\//,",
      '  "postgres://discovered:5432/",',
      ");",
      "const pool = safePool({ connectionString: url });",
      'await pool.query("SELECT 1");',
      "",
    ].join("\n");
    assert.deepEqual(kinds(reassigned), [
      "derived-construction-without-derived-policy",
    ]);

    // (2) Derive in one function; reuse the same identifier name in
    // another function with an unrelated origin-ish value — a derivation
    // in one scope never authorizes a same-named variable elsewhere.
    const shadowed = [
      "async function makeDerived() {",
      '  const url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_scoped", { databasePrefix: "ponte_fx_" });',
      "  return url;",
      "}",
      "async function unsafeConsumer() {",
      "  const url = bootstrapUrl.replace(",
      "    /^postgres:\\/\\/[^/]+\\//,",
      '    "postgres://discovered:5432/",',
      "  );",
      "  const pool = safePool({ connectionString: url });",
      '  await pool.query("SELECT 1");',
      "}",
      "",
    ].join("\n");
    assert.deepEqual(kinds(shadowed), [
      "derived-construction-without-derived-policy",
    ]);

    // (3) Discard the derivation and put its ARGUMENTS (source URL and
    // database name) elsewhere in the pool configuration — textual
    // argument matching is gone; only result flow counts.
    const argsElsewhere = [
      "await assertDisposableBootstrapTarget(bootstrapUrl);",
      'await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_args", { databasePrefix: "ponte_fx_" });',
      "const pool = safePool({",
      "  connectionString: bootstrapUrl.replace(",
      "    /^postgres:\\/\\/[^/]+\\//,",
      '    "postgres://discovered:5432/",',
      "  ),",
      '  database: "ponte_fx_args",',
      "});",
      'await pool.query("SELECT 1");',
      "",
    ].join("\n");
    assert.deepEqual(kinds(argsElsewhere), [
      "derived-construction-without-derived-policy",
    ]);

    // (4) A derivation placed in an UNRELATED configuration property
    // never covers a construction whose connection string remains unsafe.
    const unrelatedProp = [
      "await assertDisposableBootstrapTarget(bootstrapUrl);",
      'const derivedName = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_elsewhere", { databasePrefix: "ponte_fx_" });',
      "const pool = safePool({",
      "  connectionString: bootstrapUrl.replace(",
      "    /^postgres:\\/\\/[^/]+\\//,",
      '    "postgres://discovered:5432/",',
      "  ),",
      "  application_name: derivedName,",
      "});",
      'await pool.query("SELECT 1");',
      "",
    ].join("\n");
    assert.deepEqual(kinds(unrelatedProp), [
      "derived-construction-without-derived-policy",
    ]);

    // (5) Directly consumed derivation and the clean alias case still
    // pass — result flow through the connection string is honored.
    const clean = [
      "await assertDisposableBootstrapTarget(bootstrapUrl);",
      'const direct = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_direct", { databasePrefix: "ponte_fx_" });',
      "const poolA = safePool({ connectionString: direct });",
      'await poolA.query("SELECT 1");',
      "const alias = direct;",
      "const poolB = safePool({ connectionString: alias });",
      'await poolB.query("SELECT 1");',
      "",
    ].join("\n");
    assert.deepEqual(kinds(clean), []);
  });

  test("14. fail-closed SQL classification: DO, CALL, comments, and dynamic heads (Round-12)", () => {
    const setup = [
      "await assertDisposableBootstrapTarget(bootstrapUrl);",
      "const pool = safePool({ connectionString: bootstrapUrl });",
      "",
    ].join("\n");

    // A DO block containing dynamic DDL is potentially privileged — it
    // must require same-connection verification, never pass silently.
    const doBlock =
      setup +
      [
        "await pool.query(`DO $$ BEGIN EXECUTE '${process.env.PONTE_DDL}'; END $$;`);",
        "",
      ].join("\n");
    assert.deepEqual(kinds(doBlock), [
      "mutation-before-identity-verification",
    ]);

    // CALL statements can execute privileged procedures.
    const callStmt =
      setup +
      ["await pool.query(`CALL ${process.env.PONTE_PROC}()`);", ""].join(
        "\n",
      );
    assert.deepEqual(kinds(callStmt), [
      "mutation-before-identity-verification",
    ]);
    const callLiteral =
      setup + ['await pool.query("CALL ponte_probe()");', ""].join("\n");
    assert.deepEqual(kinds(callLiteral), [
      "mutation-before-identity-verification",
    ]);

    // Leading SQL comments never hide the effective DDL statement.
    const commentedDdl =
      setup +
      [
        'await pool.query("-- drift\\nCREATE TABLE ponte_drift(id int)");',
        "",
      ].join("\n");
    assert.deepEqual(kinds(commentedDdl), [
      "mutation-before-identity-verification",
    ]);

    // Dynamically interpolated SQL whose effective statement cannot be
    // established is unknown — reported, never silently accepted.
    const dynamicHead =
      setup +
      [
        "await pool.query(`${process.env.PONTE_FRAGMENT} FROM ponte_t`);",
        "",
      ].join("\n");
    assert.deepEqual(kinds(dynamicHead), [
      "unclassified-query-on-derived-connection",
    ]);
    const commentHead =
      setup +
      [
        "await pool.query(`-- ${process.env.PONTE_NOTE} CREATE TABLE ponte_t(id int)`);",
        "",
      ].join("\n");
    assert.deepEqual(kinds(commentHead), [
      "unclassified-query-on-derived-connection",
    ]);
    const completedBeforeInterpolation =
      setup +
      [
        "await pool.query(`SELECT 1; ${process.env.PONTE_MORE}`);",
        "",
      ].join("\n");
    assert.deepEqual(kinds(completedBeforeInterpolation), [
      "unclassified-query-on-derived-connection",
    ]);

    // Known-safe SQL keeps scanning clean.
    const knownSafe =
      setup +
      [
        'await pool.query("INSERT INTO ponte_audit VALUES (1)");',
        'await pool.query("SELECT 1");',
        'await pool.query("SET LOCAL ROLE ponte_owner");',
        "",
      ].join("\n");
    assert.deepEqual(kinds(knownSafe), []);
  });

  test("15. deferred-helper verification must dominate every parameterised query (Round-12)", () => {
    const caller = [
      "await assertDisposableBootstrapTarget(bootstrapUrl);",
      "const pool = safePool({ connectionString: bootstrapUrl });",
      'await runPrivileged(pool, "DROP TABLE ponte_legacy");',
      "",
    ].join("\n");
    const expected = ["unverified-helper-mutation"];

    // Conditional verification inside the helper does not count.
    const conditional =
      [
        "async function runPrivileged(target, stmt) {",
        "  if (process.env.PONTE_EXTRA_CHECK) {",
        "    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) => target.query(sql));",
        "  }",
        "  await target.query(stmt);",
        "}",
        "",
      ].join("\n") + caller;
    assert.deepEqual(kinds(conditional), expected);

    // Verification in a separate branch from the mutation does not count.
    const separateBranch =
      [
        "async function runPrivileged(target, stmt) {",
        "  if (process.env.PONTE_EXTRA_CHECK) {",
        "    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) => target.query(sql));",
        "  } else {",
        "    await target.query(stmt);",
        "  }",
        "}",
        "",
      ].join("\n") + caller;
    assert.deepEqual(kinds(separateBranch), expected);

    // Verification AFTER the mutation never authorises it.
    const afterMutation =
      [
        "async function runPrivileged(target, stmt) {",
        "  await target.query(stmt);",
        "  await verifyDisposableBootstrapServer(bootstrapUrl, (sql) => target.query(sql));",
        "}",
        "",
      ].join("\n") + caller;
    assert.deepEqual(kinds(afterMutation), expected);

    // An unawaited verification is not established before the query.
    const unawaited =
      [
        "async function runPrivileged(target, stmt) {",
        "  void verifyDisposableBootstrapServer(bootstrapUrl, (sql) => target.query(sql));",
        "  await target.query(stmt);",
        "}",
        "",
      ].join("\n") + caller;
    assert.deepEqual(kinds(unawaited), expected);

    // Correct unconditional verification before the mutation passes.
    const correct =
      [
        "async function runPrivileged(target, stmt) {",
        "  await verifyDisposableBootstrapServer(bootstrapUrl, (sql) => target.query(sql));",
        "  await target.query(stmt);",
        "}",
        "",
      ].join("\n") + caller;
    assert.deepEqual(kinds(correct), []);
  });

  test("the scanner never reports anything for an origin-free source", () => {
    const neutral = `
const pool = safePool({ connectionString: process.env.DATABASE_URL });
await pool.query(\`SELECT 1\`);
`;
    assert.deepEqual(kinds(neutral), []);
  });
});
