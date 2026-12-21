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
import { readFileSync } from "node:fs";
import { scanBootstrapCoverage } from "./helpers/bootstrap-coverage-scanner";

const POOL_WRAPPER_MODULES = {
  "./helpers/bootstrap-target": readFileSync(new URL("./helpers/bootstrap-target.ts", import.meta.url), "utf8"),
  "./helpers/safe-pool": readFileSync(new URL("./helpers/safe-pool.ts", import.meta.url), "utf8"),
  "./helpers/database-identities": readFileSync(new URL("./helpers/database-identities.ts", import.meta.url), "utf8"),
  "../src/server/rewrap/worker": readFileSync(new URL("../src/server/rewrap/worker.ts", import.meta.url), "utf8"),
  "../src/server/database-provisioning": readFileSync(new URL("../src/server/database-provisioning.ts", import.meta.url), "utf8"),
};

const verifiedPoolWrapperFixture = `
import { assertDisposableBootstrapTarget,
  verifyDisposableBootstrapServer, withPoolIdentityVerification } from "./helpers/bootstrap-target";
import { safePool } from "./helpers/safe-pool";
const ADMIN_ROLE = "avnadmin_test";
const bootstrapUrl = process.env.${"PONTE_BOOTSTRAP_" + "DATABASE_URL"};
await assertDisposableBootstrapTarget(bootstrapUrl);
const pool = safePool(withPoolIdentityVerification({
  connectionString: bootstrapUrl, user: ADMIN_ROLE,
}, (query) => verifyDisposableBootstrapServer(bootstrapUrl, query, { expectedRole: ADMIN_ROLE })));
await pool.query("DROP TABLE fixture_rows");
`;

const SCANNER_FIXTURE_IMPORTS = `
import { assertDisposableApplicationTarget, verifyDisposableBootstrapServer, verifyDerivedDisposableDatabase } from "./helpers/bootstrap-target";
`;

function wrapperFindings(
  source: string,
  moduleSources: Record<string, string> = POOL_WRAPPER_MODULES,
) {
  return scanBootstrapCoverage(source, {
    file: "verified-pool-wrapper.test.ts",
    moduleSources,
  });
}

/** Scan a fixture and return the finding kinds, in source order. */
function kinds(source: string): string[] {
  const fixtureSource = /\bverify(?:DerivedDisposableDatabase|DisposableBootstrapServer)\b/.test(source)
    ? SCANNER_FIXTURE_IMPORTS + source
    : source;
  return scanBootstrapCoverage(fixtureSource, {
    file: "fixture.test.ts",
    moduleSources: POOL_WRAPPER_MODULES,
  }).map(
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

    // INSERT may invoke triggers; its head alone does not establish safety.
    const insertWithPotentialTriggers = `
await assertDisposableBootstrapTarget(bootstrapUrl);
const pool = safePool({ connectionString: bootstrapUrl });
const stmt = "INSERT INTO audit_log VALUES (1)";
await pool.query(stmt);
`;
    assert.deepEqual(kinds(insertWithPotentialTriggers), ["mutation-before-identity-verification"]);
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

    // A literal read is supported, but an INSERT can run triggers and
    // transaction-local role changes are not harmless by definition.
    const mixedStatements =
      setup +
      [
        'await pool.query("INSERT INTO ponte_audit VALUES (1)");',
        'await pool.query("SELECT 1");',
        'await pool.query("SET LOCAL ROLE ponte_owner");',
        "",
      ].join("\n");
    assert.deepEqual(kinds(mixedStatements), [
      "mutation-before-identity-verification",
      "mutation-before-identity-verification",
    ]);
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

  test("16. nested block shadowing cannot borrow derive provenance", () => {
    const source = `
      const url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
      {
        const url = bootstrapUrl.replace("old", "new");
        const pool = safePool({ connectionString: url });
      }
    `;
    assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy"]);
    // A same-named plain bootstrap binding must not inherit the outer
    // binding's derived classification either.
    const plain = `
      const url = bootstrapUrl.replace("old", "new");
      { const url = bootstrapUrl; safePool({ connectionString: url }); }
    `;
    assert.deepEqual(kinds(plain), ["construction-without-target-gate"]);
  });

  test("17. an inner binding does not invalidate the outer derive result", () => {
    const source = `
      const url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
      { const url = bootstrapUrl.replace("old", "new"); }
      const pool = safePool({ connectionString: url, database: "ponte_fx_a" });
    `;
    assert.deepEqual(kinds(source), []);
  });

  test("18. reassignment invalidates only the resolved binding", () => {
    const source = `
      let url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
      { let url = bootstrapUrl.replace("old", "new"); url = bootstrapUrl.replace("a", "b"); }
      const clean = safePool({ connectionString: url, database: "ponte_fx_a" });
      url = bootstrapUrl.replace("a", "b");
      const unsafe = safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy"]);
  });

  test("19. function-scoped var shadows module derive even before its declaration", () => {
    const source = `
      const url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
      async function run() {
        const pool = safePool({ connectionString: url, database: "ponte_fx_a" });
        if (true) { var url = bootstrapUrl.replace("old", "new"); }
      }
    `;
    assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy"]);
  });

  test("20. hoisted var provenance belongs to its function, not a module binding", () => {
    const source = `
      const url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
      async function run() {
        if (true) { var url = bootstrapUrl.replace("old", "new"); }
        const pool = safePool({ connectionString: url });
      }
      const clean = safePool({ connectionString: url, database: "ponte_fx_a" });
    `;
    assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy"]);
  });

  test("21. same-named bindings in separate functions do not share origin metadata", () => {
    // The local var declarations resolve to a merged symbol, not the
    // similarly named tracked binding in another function.
    const ambiguous = `
      function source() { const target = bootstrapUrl.replace("old", "new"); }
      function use() {
        var target;
        var target;
        safePool({ connectionString: target });
      }
    `;
    assert.deepEqual(kinds(ambiguous), []);

    // An actually unresolved name still uses the legacy name fallback.
    const unresolved = `
      function source() { const target = bootstrapUrl.replace("old", "new"); }
      safePool({ connectionString: target });
    `;
    assert.deepEqual(kinds(unresolved), ["derived-construction-without-derived-policy"]);
  });

  test("22. assigning an untracked value clears binding origin metadata", () => {
    const cleared = `
      let target = bootstrapUrl.replace("old", "new");
      target = "ordinary";
      safePool({ connectionString: target });
    `;
    assert.deepEqual(kinds(cleared), []);

    const restored = `
      let target = bootstrapUrl.replace("old", "new");
      target = "ordinary";
      target = bootstrapUrl.replace("old", "new");
      safePool({ connectionString: target });
    `;
    assert.deepEqual(kinds(restored), ["derived-construction-without-derived-policy"]);
  });

  test("23. repeated var declarations share function and module bindings", () => {
    for (const wrap of [(body: string) => body, (body: string) => `async function run() { ${body} }`]) {
      const unsafe = wrap(`
        var url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
        if (condition) { var url = bootstrapUrl.replace("old", "new"); }
        safePool({ connectionString: url });
      `);
      assert.deepEqual(kinds(unsafe), ["derived-construction-without-derived-policy"]);
      const conditionalDerive = wrap(`
        var url = bootstrapUrl.replace("old", "new");
        if (condition) { var url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a"); }
        safePool({ connectionString: url });
      `);
      assert.deepEqual(kinds(conditionalDerive), ["derived-construction-without-derived-policy"]);
      const noInitializer = wrap(`
        var url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
        var url;
        safePool({ connectionString: url });
      `);
      assert.deepEqual(kinds(noInitializer), []);
    }
  });

  test("24. derive events must dominate and unsafe events invalidate", () => {
    const conditionalAssign = `
      let url = bootstrapUrl.replace("old", "new");
      if (condition) url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
      safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(conditionalAssign), ["derived-construction-without-derived-policy"]);
    const conditionalUnsafe = `
      let url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
      if (condition) url = bootstrapUrl.replace("old", "new");
      safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(conditionalUnsafe), ["derived-construction-without-derived-policy"]);
    const conditionalUnknown = `
      let url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
      if (condition) url = other;
      safePool({ connectionString: url, database: "ponte_fx_a" });
    `;
    assert.deepEqual(kinds(conditionalUnknown), ["derived-construction-without-derived-policy"]);
    const sameBranch = `
      let url = bootstrapUrl.replace("old", "new");
      if (condition) {
        url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
        safePool({ connectionString: url });
      }
    `;
    assert.deepEqual(kinds(sameBranch), []);
    const recovered = `
      var url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
      if (condition) { var url = bootstrapUrl.replace("old", "new"); }
      url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_b");
      safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(recovered), []);
  });

  test("25. short-circuit derive events do not dominate later use", () => {
    const source = `
      let url = bootstrapUrl.replace("old", "new");
      condition && (url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a"));
      safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy"]);
  });

  test("26. incompatible merged symbols do not inherit name-level origin metadata", () => {
    const source = `
      function source() { const target = bootstrapUrl.replace("old", "new"); }
      function use() {
        interface target { value: string }
        var target = "not an origin";
        safePool({ connectionString: target });
      }
    `;
    assert.deepEqual(kinds(source), []);
  });

  test("27. a parameter and compatible var declarations share one binding", () => {
    const unsafe = `
      const url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_outer");
      async function run(url) {
        var url;
        url = bootstrapUrl.replace("old", "new");
        safePool({ connectionString: url });
      }
    `;
    assert.deepEqual(kinds(unsafe), ["derived-construction-without-derived-policy"]);
    const clean = `
      async function run(url) {
        var url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
        var url;
        safePool({ connectionString: url });
      }
    `;
    assert.deepEqual(kinds(clean), []);
    const conditional = `
      async function run(url) {
        var url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
        if (condition) { var url = bootstrapUrl.replace("old", "new"); }
        safePool({ connectionString: url });
      }
    `;
    assert.deepEqual(kinds(conditional), ["derived-construction-without-derived-policy"]);
    const conditionalDerive = `
      async function run(url) {
        var url = bootstrapUrl.replace("old", "new");
        if (condition) { var url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a"); }
        safePool({ connectionString: url });
      }
    `;
    assert.deepEqual(kinds(conditionalDerive), ["derived-construction-without-derived-policy"]);
  });

  test("28. later loop writes may affect a subsequent iteration", () => {
    const source = `
      let url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
      while (condition) {
        safePool({ connectionString: url });
        url = bootstrapUrl.replace("old", "new");
      }
    `;
    assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy"]);
    const initiallyPlain = `
      let url = bootstrapUrl;
      await assertDisposableBootstrapTarget(bootstrapUrl);
      while (condition) {
        safePool({ connectionString: url });
        url = bootstrapUrl.replace("old", "new");
      }
    `;
    assert.deepEqual(kinds(initiallyPlain), ["derived-construction-without-derived-policy"]);
  });

  test("29. aliases cannot launder conditional derive provenance", () => {
    const source = `
      var url = bootstrapUrl.replace("old", "new");
      if (condition) { var url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a"); }
      const alias = url;
      safePool({ connectionString: alias });
    `;
    assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy"]);
  });

  test("30. origin classification follows individual write events", () => {
    const source = `
      let url = bootstrapUrl.replace("old", "new");
      safePool({ connectionString: url });
      url = "ordinary";
      safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy"]);
    const unknownVar = `
      var url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
      if (condition) { var url = other; }
      safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(unknownVar), ["derived-construction-without-derived-policy"]);
  });

  test("31. loop increment derivation does not dominate a later use", () => {
    const source = `
      let url = bootstrapUrl.replace("old", "new");
      for (; condition; url = deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a")) {}
      safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy"]);
  });

  test("32. compound writes invalidate prior derive results", () => {
    for (const write of [
      'url += "?application_name=unsafe";',
      'if (condition) url ||= bootstrapUrl.replace("old", "new");',
      'if (condition) url++;',
    ]) {
      const source = `
        let url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
        ${write}
        safePool({ connectionString: url });
      `;
      assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy"]);
    }
  });

  test("33. origin traversal continues past untracked identifiers", () => {
    const source = `
      const url = transform(bootstrapUrl).replace("old", "new");
      safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy"]);
    const laterArgument = `
      const url = transform(untracked, bootstrapUrl).replace("old", "new");
      safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(laterArgument), ["derived-construction-without-derived-policy"]);
    const shadowed = `
      const origin = bootstrapUrl.replace("old", "new");
      function run(origin) {
        const url = transform(origin).replace("old", "new");
        safePool({ connectionString: url });
      }
    `;
    assert.deepEqual(kinds(shadowed), []);
  });

  test("34. conditional mixed origins cannot be authorized by one origin guard", () => {
    const expected = ["construction-without-target-gate"];
    for (const [first, second] of [["adminUrl", "bootstrapUrl"], ["bootstrapUrl", "adminUrl"]]) {
      for (const guard of ["assertDisposableBootstrapTarget", "assertDisposableTestAdminTarget"]) {
        const source = `
          let target = ${first};
          if (condition) target = ${second};
          await ${guard}(target);
          safePool({ connectionString: target });
        `;
        assert.deepEqual(kinds(source), expected, `${first} -> ${second}, ${guard}`);
      }
    }
  });

  test("35. each single origin requires its corresponding guard", () => {
    for (const [origin, correct, wrong] of [
      ["bootstrapUrl", "assertDisposableBootstrapTarget", "assertDisposableTestAdminTarget"],
      ["adminUrl", "assertDisposableTestAdminTarget", "assertDisposableBootstrapTarget"],
    ]) {
      const source = (guard: string) => `
        let target = ${origin};
        await ${guard}(target);
        safePool({ connectionString: target });
      `;
      assert.deepEqual(kinds(source(correct)), []);
      assert.deepEqual(kinds(source(wrong)), ["construction-without-target-gate"]);
    }
  });

  test("36. mixed origins remain fail-closed through aliases and derivations", () => {
    const alias = `
      let target = adminUrl;
      if (condition) target = bootstrapUrl;
      const alias = target;
      await assertDisposableBootstrapTarget(alias);
      safePool({ connectionString: alias });
    `;
    assert.deepEqual(kinds(alias), ["construction-without-target-gate"]);
    const derived = `
      let target = bootstrapUrl.replace("old", "new");
      if (condition) target = adminUrl;
      await assertDisposableTestAdminTarget(target);
      safePool({ connectionString: target });
    `;
    assert.deepEqual(kinds(derived), ["derived-construction-without-derived-policy"]);
    const rewritten = `
      let target = adminUrl;
      if (condition) target = bootstrapUrl;
      const alias = target.replace("old", "new");
      safePool({ connectionString: alias });
    `;
    assert.deepEqual(kinds(rewritten), ["derived-construction-without-derived-policy"]);
    const reset = `
      let target = adminUrl;
      if (condition) target = bootstrapUrl;
      target = adminUrl;
      await assertDisposableTestAdminTarget(target);
      safePool({ connectionString: target });
    `;
    assert.deepEqual(kinds(reset), []);
    const bothGuards = `
      let target = adminUrl;
      if (condition) target = bootstrapUrl;
      await assertDisposableBootstrapTarget(target);
      await assertDisposableTestAdminTarget(target);
      safePool({ connectionString: target });
    `;
    assert.deepEqual(kinds(bothGuards), ["construction-without-target-gate"]);
    const wrapper = `
      const target = bootstrapUrl.replace("old", "new");
      const alias = transform(target);
      await assertDisposableBootstrapTarget(alias);
      safePool({ connectionString: alias });
    `;
    assert.deepEqual(kinds(wrapper), ["derived-construction-without-derived-policy"]);
    const loop = `
      let target = bootstrapUrl;
      await assertDisposableBootstrapTarget(target);
      while (condition) {
        safePool({ connectionString: target });
        target = adminUrl;
      }
    `;
    assert.deepEqual(kinds(loop), ["construction-without-target-gate"]);
    const returned = `
      function getTarget() {
        let target = adminUrl;
        if (condition) target = bootstrapUrl;
        return target;
      }
      const target = getTarget();
      await assertDisposableBootstrapTarget(target);
      safePool({ connectionString: target });
    `;
    assert.deepEqual(kinds(returned), ["construction-without-target-gate"]);
    const differentHelpers = `
      function getFirst() { return bootstrapUrl; }
      function getSecond() { return bootstrapUrl; }
      let target = getFirst();
      if (condition) target = getSecond();
      await assertDisposableBootstrapTarget(target);
      safePool({ connectionString: target });
    `;
    assert.deepEqual(kinds(differentHelpers), ["construction-without-target-gate"]);
    const sameHelper = `
      function getFirst() { return bootstrapUrl; }
      let target = getFirst();
      if (condition) target = getFirst();
      await assertDisposableBootstrapTarget(target);
      safePool({ connectionString: target });
    `;
    assert.deepEqual(kinds(sameHelper), []);
  });

  test("37. conditional unknown writes cannot inherit origin or role exemptions", () => {
    const config = {
      file: "fixture.test.ts",
      exceptions: [
        {
          file: "fixture.test.ts",
          snippet: 'safePool({ connectionString: target })',
          reason: "The known bootstrap endpoint is exempt for this fixture",
        },
        {
          file: "fixture.test.ts",
          snippet: 'safePool({ connectionString: bootstrapUrl, user: "operator" })',
          reason: "Known helper role is not the bootstrap role",
        },
        {
          file: "fixture.test.ts",
          snippet: 'safePool({ connectionString: target, user: "operator" })',
          reason: "Known helper role is not the bootstrap role",
        },
      ],
    };
    const withKnownOrigin = (write: string) => `
      let target = bootstrapUrl;
      ${write}
      await assertDisposableBootstrapTarget(target);
      safePool({ connectionString: target });
    `;
    assert.deepEqual(scanBootstrapCoverage(withKnownOrigin(""), config), []);
    const unknown = scanBootstrapCoverage(withKnownOrigin("if (condition) target = other;"), config);
    assert.equal(unknown.length, 1);
    assert.equal(unknown[0].kind, "derived-construction-without-derived-policy");
    assert.match(unknown[0].detail, /mixed origin/);

    const withExemptHelper = (write: string) => `
      function knownRoleExempt() {
        const pool = safePool({ connectionString: bootstrapUrl, user: "operator" });
        return pool;
      }
      let target = knownRoleExempt();
      ${write}
      safePool({ connectionString: target, user: "operator" });
    `;
    assert.deepEqual(scanBootstrapCoverage(withExemptHelper(""), config), []);
    const unknownExempt = scanBootstrapCoverage(withExemptHelper("if (condition) target = other;"), config);
    assert.equal(unknownExempt.length, 1);
    assert.equal(unknownExempt[0].kind, "derived-construction-without-derived-policy");
    assert.match(unknownExempt[0].detail, /mixed origin/);

    const loop = scanBootstrapCoverage(`
      let target = bootstrapUrl;
      await assertDisposableBootstrapTarget(target);
      while (condition) {
        safePool({ connectionString: target });
        target = other;
      }
    `, config);
    assert.equal(loop.length, 1);
    assert.match(loop[0].detail, /mixed origin/);

    // The unknown alternative could be bootstrap even when the known
    // branch is test-admin, so dynamic SQL remains fail-closed too.
    const possibleBootstrap = scanBootstrapCoverage(`
      let target = adminUrl;
      if (condition) target = other;
      await assertDisposableTestAdminTarget(target);
      const pool = safePool({ connectionString: target });
      await pool.query(process.env.DYNAMIC_SQL);
    `, config);
    assert.deepEqual(possibleBootstrap.map((f) => f.kind), [
      "derived-construction-without-derived-policy",
      "unclassified-query-on-derived-connection",
    ]);
  });

  test("38. for-of and for-in iteration targets invalidate derive provenance", () => {
    for (const header of ["url of urls", "url in object", "var url of urls", "var url in object"]) {
      const source = `
        async function run() {
          var url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
          for (${header}) {
            safePool({ connectionString: url });
          }
        }
      `;
      assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy"], header);
    }
  });

  test("39. loop-header writes do not establish provenance after a zero-iteration loop", () => {
    for (const header of ["url of urls", "url in object"]) {
      const source = `
        let url = bootstrapUrl.replace("old", "new");
        for (${header}) {
          url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
        }
        safePool({ connectionString: url });
      `;
      assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy"], header);
      const overwritten = `
        let url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
        for (${header}) {}
        safePool({ connectionString: url });
      `;
      assert.deepEqual(kinds(overwritten), ["derived-construction-without-derived-policy"], header);
    }
    const restored = `
      let url = bootstrapUrl.replace("old", "new");
      for (url of urls) {}
      url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
      safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(restored), []);
    const shadowed = `
      const url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
      for (const url of urls) {}
      safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(shadowed), []);
  });

  test("40. destructured iteration targets invalidate their own bindings", () => {
    for (const header of ["[url] of urls", "var [url] of urls", "({ url } of urls)", "({ value: url } of urls)"]) {
      const loop = header.startsWith("(") ? `for ${header}` : `for (${header})`;
      const source = `
        var url = await deriveDisposableDatabaseUrl(bootstrapUrl, "ponte_fx_a");
        ${loop} { safePool({ connectionString: url }); }
      `;
      assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy"], header);
    }
  });

  test("41. direct bootstrap iterable propagates its origin", () => {
    const source = `
      for (const url of [bootstrapUrl]) {
        safePool({ connectionString: url });
      }
    `;
    assert.deepEqual(kinds(source), ["construction-without-target-gate"]);
    const env = `
      for (const url of [process.env.PONTE_TEST_ADMIN_DATABASE_URL]) {
        await assertDisposableBootstrapTarget(url);
        safePool({ connectionString: url });
      }
    `;
    assert.deepEqual(kinds(env), ["construction-without-target-gate"]);
  });

  test("42. derived iterable requires the derived policy", () => {
    const source = `
      for (const url of [bootstrapUrl.replace("old", "new")]) {
        safePool({ connectionString: url });
      }
    `;
    assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy"]);
    const alias = `
      const urls = [bootstrapUrl.replace("old", "new")];
      for (const url of urls) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(alias), ["derived-construction-without-derived-policy"]);
  });

  test("43. iterable aliases preserve binding-aware origin", () => {
    const source = `
      const urls = [bootstrapUrl];
      for (const url of urls) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(source), ["construction-without-target-gate"]);
    const alias = `
      const original = [bootstrapUrl];
      const urls = original;
      for (const url of urls) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(alias), ["construction-without-target-gate"]);
    const gated = `
      const urls = [bootstrapUrl];
      await assertDisposableBootstrapTarget(bootstrapUrl);
      for (const url of urls) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(gated), []);
    const destructured = `
      for (const [url] of [[bootstrapUrl]]) safePool({ connectionString: url });
      for (const { url } of [{ url: bootstrapUrl }]) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(destructured), ["construction-without-target-gate", "construction-without-target-gate"]);
  });

  test("44. mixed and unknown iterable alternatives fail closed", () => {
    for (const elements of ["bootstrapUrl, adminUrl", "adminUrl, bootstrapUrl"]) {
      const source = `
        await assertDisposableBootstrapTarget(bootstrapUrl);
        for (const url of [${elements}]) safePool({ connectionString: url });
      `;
      assert.deepEqual(kinds(source), ["construction-without-target-gate"]);
    }
    const unknown = `
      await assertDisposableBootstrapTarget(bootstrapUrl);
      for (const url of [bootstrapUrl, other]) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(unknown), ["derived-construction-without-derived-policy"]);
    const exempt = `
      for (const url of [bootstrapUrl, other]) {
        safePool({ connectionString: url, user: "operator" });
      }
    `;
    const exemptFindings = scanBootstrapCoverage(exempt, {
      file: "fixture.test.ts",
      exceptions: [{
        file: "fixture.test.ts",
        snippet: 'safePool({ connectionString: url, user: "operator" })',
        reason: "Known bootstrap branch uses an operator role",
      }],
    });
    assert.deepEqual(exemptFindings.map((f) => f.kind), ["derived-construction-without-derived-policy"]);
    const mutated = `
      const urls = [bootstrapUrl];
      urls.push(other);
      await assertDisposableBootstrapTarget(bootstrapUrl);
      for (const url of urls) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(mutated), ["derived-construction-without-derived-policy"]);
    const spread = `
      const admins = [adminUrl];
      await assertDisposableBootstrapTarget(bootstrapUrl);
      for (const url of [bootstrapUrl, ...admins]) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(spread), ["construction-without-target-gate"]);
    const conditional = `
      await assertDisposableBootstrapTarget(bootstrapUrl);
      for (const url of [condition ? bootstrapUrl : adminUrl]) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(conditional), ["construction-without-target-gate"]);
    const opaque = `
      await assertDisposableBootstrapTarget(bootstrapUrl);
      for (const url of [choose(bootstrapUrl, adminUrl)]) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(opaque), ["derived-construction-without-derived-policy"]);
    const assigned = `
      let urls = other;
      urls = [bootstrapUrl];
      await assertDisposableBootstrapTarget(bootstrapUrl);
      for (const url of urls) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(assigned), ["derived-construction-without-derived-policy"]);
    const inserted = `
      const urls = [];
      urls.push(bootstrapUrl);
      await assertDisposableBootstrapTarget(bootstrapUrl);
      for (const url of urls) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(inserted), ["derived-construction-without-derived-policy"]);
    const insertedThroughAlias = `
      const urls = [];
      const alias = urls;
      alias.push(bootstrapUrl);
      await assertDisposableBootstrapTarget(bootstrapUrl);
      for (const url of urls) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(insertedThroughAlias), ["derived-construction-without-derived-policy"]);
    const opaqueIterable = `
      await assertDisposableBootstrapTarget(bootstrapUrl);
      for (const url of getUrls(bootstrapUrl)) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(opaqueIterable), ["derived-construction-without-derived-policy"]);
  });

  test("45. unknown and for-in iterables do not inherit unrelated provenance", () => {
    const shadowed = `
      const url = bootstrapUrl;
      for (const url of unknownUrls) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(shadowed), []);
    const inKeys = `
      for (const url in { key: bootstrapUrl }) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(inKeys), []);
    const inArrayKeys = `
      const urls = [bootstrapUrl];
      for (const url in urls) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(inArrayKeys), []);
    const aliasShadow = `
      const urls = [bootstrapUrl];
      { const urls = unknownUrls; for (const url of urls) safePool({ connectionString: url }); }
    `;
    assert.deepEqual(kinds(aliasShadow), []);
  });

  test("46. logical iterable elements retain unknown and mixed alternatives", () => {
    for (const operator of ["||", "&&", "??"]) {
      for (const expression of [
        `bootstrapUrl ${operator} fallbackUrl`,
        `fallbackUrl ${operator} bootstrapUrl`,
      ]) {
        for (const alias of [false, true]) {
          const setup = alias ? `const urls = [${expression}];` : "";
          const iterable = alias ? "urls" : `[${expression}]`;
          const source = `
            ${setup}
            await assertDisposableBootstrapTarget(bootstrapUrl);
            for (const url of ${iterable}) safePool({ connectionString: url });
          `;
          assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy"], `${expression}, alias=${alias}`);
        }
      }
      const nested = `
        await assertDisposableBootstrapTarget(bootstrapUrl);
        for (const url of [(bootstrapUrl ${operator} fallbackUrl).replace("old", "new")]) {
          safePool({ connectionString: url });
        }
      `;
      const nestedFindings = scanBootstrapCoverage(nested, { file: "fixture.test.ts" });
      assert.equal(nestedFindings.length, 1, operator);
      assert.match(nestedFindings[0].detail, /mixed origin/, operator);
      for (const expression of [
        `bootstrapUrl ${operator} adminUrl`,
        `adminUrl ${operator} bootstrapUrl`,
      ]) {
        for (const alias of [false, true]) {
          const setup = alias ? `const urls = [${expression}];` : "";
          const iterable = alias ? "urls" : `[${expression}]`;
          const source = `
            ${setup}
            await assertDisposableBootstrapTarget(bootstrapUrl);
            for (const url of ${iterable}) safePool({ connectionString: url });
          `;
          assert.deepEqual(kinds(source), ["construction-without-target-gate"], `${expression}, alias=${alias}`);
        }
      }
    }
  });

  test("47. fully known logical alternatives retain their origin", () => {
    for (const operator of ["||", "&&", "??"]) {
      for (const [origin, guard] of [
        ["bootstrapUrl", "assertDisposableBootstrapTarget"],
        ["adminUrl", "assertDisposableTestAdminTarget"],
      ]) {
        for (const alias of [false, true]) {
          const expression = `${origin} ${operator} ${origin}`;
          const setup = alias ? `const urls = [${expression}];` : "";
          const iterable = alias ? "urls" : `[${expression}]`;
          const source = `
            ${setup}
            await ${guard}(${origin});
            for (const url of ${iterable}) safePool({ connectionString: url });
          `;
          assert.deepEqual(kinds(source), [], `${expression}, alias=${alias}`);
        }
      }
      const arrayAlternatives = `
        await assertDisposableBootstrapTarget(bootstrapUrl);
        for (const url of ([bootstrapUrl] ${operator} [adminUrl])) safePool({ connectionString: url });
      `;
      assert.deepEqual(kinds(arrayAlternatives), ["construction-without-target-gate"], operator);
      const unknownArray = `
        await assertDisposableBootstrapTarget(bootstrapUrl);
        for (const url of ([bootstrapUrl] ${operator} fallbackUrls)) safePool({ connectionString: url });
      `;
      assert.deepEqual(kinds(unknownArray), ["derived-construction-without-derived-policy"], operator);
    }
  });

  test("48. for-of destructuring defaults carry their own possible origins", () => {
    for (const pattern of [
      "{ url = bootstrapUrl }",
      "[url = bootstrapUrl]",
      "{ connectionString: url = bootstrapUrl }",
    ]) {
      const source = `
        await assertDisposableBootstrapTarget(bootstrapUrl);
        for (const ${pattern} of unknownRows) safePool({ connectionString: url });
      `;
      const findings = scanBootstrapCoverage(source, { file: "fixture.test.ts" });
      assert.deepEqual(findings.map((f) => f.kind), ["derived-construction-without-derived-policy"], pattern);
      assert.match(findings[0].detail, /mixed origin/, pattern);
    }
    const unknownDefault = `
      for (const { url = other } of unknownRows) safePool({ connectionString: url });
      for (const [url = other] of unknownRows) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(unknownDefault), []);
    const exempt = `
      for (const { url = bootstrapUrl } of unknownRows) {
        safePool({ connectionString: url, user: "operator" });
      }
    `;
    const findings = scanBootstrapCoverage(exempt, {
      file: "fixture.test.ts",
      exceptions: [{
        file: "fixture.test.ts",
        snippet: 'safePool({ connectionString: url, user: "operator" })',
        reason: "The known branch has an operator role",
      }],
    });
    assert.deepEqual(findings.map((f) => f.kind), ["derived-construction-without-derived-policy"]);
    assert.match(findings[0].detail, /mixed origin/);
  });

  test("49. defaults merge with projected iterable origins without leaking to siblings", () => {
    for (const pattern of ["{ url = bootstrapUrl }", "{ connectionString: url = bootstrapUrl }"]) {
      const property = pattern.includes("connectionString") ? "connectionString" : "url";
      for (const guard of ["assertDisposableBootstrapTarget", "assertDisposableTestAdminTarget"]) {
        const source = `
          await ${guard}(adminUrl);
          for (const ${pattern} of [{ ${property}: adminUrl }]) safePool({ connectionString: url });
        `;
        const findings = scanBootstrapCoverage(source, { file: "fixture.test.ts" });
        assert.deepEqual(findings.map((f) => f.kind), ["construction-without-target-gate"], `${pattern}, ${guard}`);
        assert.match(findings[0].detail, /mixed origin/);
      }
    }
    const independent = `
      await assertDisposableBootstrapTarget(bootstrapUrl);
      for (const { url = bootstrapUrl, unrelated = other } of unknownRows) {
        safePool({ connectionString: url });
        safePool({ connectionString: unrelated });
      }
    `;
    assert.deepEqual(kinds(independent), ["derived-construction-without-derived-policy"]);
    const projected = `
      await assertDisposableBootstrapTarget(bootstrapUrl);
      for (const { url = bootstrapUrl, otherUrl } of [{ url: adminUrl, otherUrl: bootstrapUrl }]) {
        safePool({ connectionString: url });
        safePool({ connectionString: otherUrl });
      }
    `;
    assert.deepEqual(kinds(projected), ["construction-without-target-gate"]);
    const computedAlias = `
      const rows = [{ ["connectionString"]: adminUrl }];
      await assertDisposableTestAdminTarget(adminUrl);
      for (const { ["connectionString"]: url = bootstrapUrl } of rows) {
        safePool({ connectionString: url });
      }
    `;
    const aliasFindings = scanBootstrapCoverage(computedAlias, { file: "fixture.test.ts" });
    assert.deepEqual(aliasFindings.map((f) => f.kind), ["construction-without-target-gate"]);
    assert.match(aliasFindings[0].detail, /mixed origin/);
    const dynamicKey = `
      await assertDisposableTestAdminTarget(adminUrl);
      for (const { url = other } of [{ [dynamic]: adminUrl }]) {
        safePool({ connectionString: url });
      }
    `;
    const dynamicFindings = scanBootstrapCoverage(dynamicKey, { file: "fixture.test.ts" });
    assert.deepEqual(dynamicFindings.map((f) => f.kind), ["derived-construction-without-derived-policy"]);
    assert.match(dynamicFindings[0].detail, /mixed origin/);
  });

  test("50. assignment-pattern defaults and nested defaults retain binding identity", () => {
    const source = `
      let url;
      for ({ url = bootstrapUrl } of unknownRows) safePool({ connectionString: url });
      for ([url = bootstrapUrl] of unknownRows) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy", "derived-construction-without-derived-policy"]);
    const nested = `
      for (const { cfg: { url = bootstrapUrl, other = neutral } = {} } of unknownRows) {
        safePool({ connectionString: url });
        safePool({ connectionString: other });
      }
    `;
    assert.deepEqual(kinds(nested), ["derived-construction-without-derived-policy"]);
    const zeroIterations = `
      async function run(url) {
        for ({ url = bootstrapUrl } of []) {}
        await assertDisposableBootstrapTarget(url);
        safePool({ connectionString: url });
      }
    `;
    assert.deepEqual(kinds(zeroIterations), ["derived-construction-without-derived-policy"]);
    const inDefaults = `
      for (const { url = bootstrapUrl } in unknownRows) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(inDefaults), ["derived-construction-without-derived-policy"]);
  });

  test("51. dynamic object projections preserve all possible origins", () => {
    for (const properties of [
      "safe: adminUrl, other: bootstrapUrl",
      "other: bootstrapUrl, safe: adminUrl",
      "safe: adminUrl, other: unclassified",
      "other: unclassified, safe: adminUrl",
      "safe: adminUrl",
    ]) {
      const source = `
        await assertDisposableTestAdminTarget(adminUrl);
        for (const { [dynamicKey]: url } of [{ ${properties} }]) {
          safePool({ connectionString: url });
        }
      `;
      const findings = scanBootstrapCoverage(source, { file: "fixture.test.ts" });
      assert.deepEqual(findings.map((f) => f.kind), ["derived-construction-without-derived-policy"], properties);
      assert.match(findings[0].detail, /mixed origin/, properties);
      assert.match(findings[0].detail, /test-admin/, properties);
      if (properties.includes("bootstrapUrl")) {
        assert.match(findings[0].detail, /bootstrap/, properties);
      } else {
        assert.doesNotMatch(findings[0].detail, /bootstrap/, properties);
      }
    }
    const excepted = `
      await assertDisposableTestAdminTarget(adminUrl);
      for (const { [dynamicKey]: url } of [{ safe: adminUrl }]) {
        safePool({ connectionString: url, user: "operator" });
      }
    `;
    const exceptedFindings = scanBootstrapCoverage(excepted, {
      file: "fixture.test.ts",
      exceptions: [{
        file: "fixture.test.ts",
        snippet: 'safePool({ connectionString: url, user: "operator" })',
        reason: "Only the recognized admin branch has this exemption",
      }],
    });
    assert.deepEqual(exceptedFindings.map((f) => f.kind), ["derived-construction-without-derived-policy"]);
    assert.match(exceptedFindings[0].detail, /mixed origin/);
    const environmentOrigin = `
      await assertDisposableBootstrapTarget(bootstrapUrl);
      for (const { [dynamicKey]: url } of [
        { unrelated: other, selected: process.env.${"PONTE_BOOTSTRAP_" + "DATABASE_URL"} }
      ]) safePool({ connectionString: url });
    `;
    const envFindings = scanBootstrapCoverage(environmentOrigin, { file: "fixture.test.ts" });
    assert.deepEqual(envFindings.map((f) => f.kind), ["derived-construction-without-derived-policy"]);
    assert.match(envFindings[0].detail, /mixed origin/);
  });

  test("52. nested dynamic projections are uncertain and static siblings stay exact", () => {
    const nested = `
      await assertDisposableTestAdminTarget(adminUrl);
      for (const { [outer]: { [inner]: url } } of [
        { first: { safe: adminUrl, other: bootstrapUrl }, second: { safe: adminUrl } }
      ]) safePool({ connectionString: url });
    `;
    const nestedFindings = scanBootstrapCoverage(nested, { file: "fixture.test.ts" });
    assert.deepEqual(nestedFindings.map((f) => f.kind), ["derived-construction-without-derived-policy"]);
    assert.match(nestedFindings[0].detail, /mixed origin/);
    const nestedEnvironment = `
      await assertDisposableBootstrapTarget(bootstrapUrl);
      for (const { [outer]: { [inner]: url } } of [
        { group: { selected: process.env.${"PONTE_BOOTSTRAP_" + "DATABASE_URL"} } }
      ]) safePool({ connectionString: url });
    `;
    const nestedEnvFindings = scanBootstrapCoverage(nestedEnvironment, { file: "fixture.test.ts" });
    assert.deepEqual(nestedEnvFindings.map((f) => f.kind), ["derived-construction-without-derived-policy"]);
    assert.match(nestedEnvFindings[0].detail, /bootstrap/);
    const dynamicArray = `
      await assertDisposableTestAdminTarget(adminUrl);
      for (const { [dynamicKey]: url } of [[adminUrl, bootstrapUrl]]) {
        safePool({ connectionString: url });
      }
    `;
    const arrayFindings = scanBootstrapCoverage(dynamicArray, { file: "fixture.test.ts" });
    assert.deepEqual(arrayFindings.map((f) => f.kind), ["derived-construction-without-derived-policy"]);
    assert.match(arrayFindings[0].detail, /bootstrap.*test-admin/);

    const siblings = `
      await assertDisposableTestAdminTarget(adminUrl);
      for (const { [dynamicKey]: selected, fixed } of [
        { safe: adminUrl, other: bootstrapUrl, fixed: adminUrl }
      ]) {
        safePool({ connectionString: selected });
        safePool({ connectionString: fixed });
      }
    `;
    const findings = scanBootstrapCoverage(siblings, { file: "fixture.test.ts" });
    assert.deepEqual(findings.map((f) => f.kind), ["derived-construction-without-derived-policy"]);
    assert.match(findings[0].detail, /mixed origin/);
  });

  test("53. getter returns propagate through static destructuring", () => {
    for (const [origin, guard] of [
      ["bootstrapUrl", "assertDisposableBootstrapTarget"],
      ["adminUrl", "assertDisposableTestAdminTarget"],
    ]) {
      const source = (gate: string) => `
        ${gate}
        for (const { url } of [{ get url() { return ${origin}; } }]) {
          safePool({ connectionString: url });
        }
      `;
      assert.deepEqual(kinds(source("")), ["construction-without-target-gate"], origin);
      assert.deepEqual(kinds(source(`await ${guard}(${origin});`)), [], origin);
      const alias = `
        const rows = [{ get url() { return ${origin}; } }];
        await ${guard}(${origin});
        for (const { url } of rows) safePool({ connectionString: url });
      `;
      assert.deepEqual(kinds(alias), [], origin);
    }
    const wholeObject = `
      for (const item of [{ get url() { return bootstrapUrl; } }]) {
        safePool({ connectionString: item });
      }
    `;
    assert.deepEqual(kinds(wholeObject), ["construction-without-target-gate"]);
  });

  test("54. all getter return paths contribute provenance", () => {
    for (const guard of ["assertDisposableBootstrapTarget", "assertDisposableTestAdminTarget"]) {
      const mixed = `
        await ${guard}(bootstrapUrl);
        for (const { url } of [{ get url() {
          if (condition) return bootstrapUrl;
          return adminUrl;
        } }]) safePool({ connectionString: url });
      `;
      const findings = scanBootstrapCoverage(mixed, { file: "fixture.test.ts" });
      assert.deepEqual(findings.map((f) => f.kind), ["construction-without-target-gate"], guard);
      assert.match(findings[0].detail, /bootstrap.*test-admin/);
    }
    const completeBranches = `
      await assertDisposableBootstrapTarget(bootstrapUrl);
      for (const { url } of [{ get url() {
        if (condition) return bootstrapUrl;
        else return bootstrapUrl;
      } }]) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(completeBranches), []);
    for (const tail of ["return other;", ""]) {
      const unknown = `
        await assertDisposableBootstrapTarget(bootstrapUrl);
        for (const { url } of [{ get url() {
          if (condition) return bootstrapUrl;
          ${tail}
        } }]) safePool({ connectionString: url });
      `;
      const findings = scanBootstrapCoverage(unknown, { file: "fixture.test.ts" });
      assert.deepEqual(findings.map((f) => f.kind), ["derived-construction-without-derived-policy"]);
      assert.match(findings[0].detail, /mixed origin/);
    }
  });

  test("55. dynamic projection and nested paths include getter returns", () => {
    const dynamic = `
      await assertDisposableTestAdminTarget(adminUrl);
      for (const { [dynamicKey]: url } of [{ get url() { return adminUrl; }, other: bootstrapUrl }]) {
        safePool({ connectionString: url });
      }
    `;
    const findings = scanBootstrapCoverage(dynamic, { file: "fixture.test.ts" });
    assert.deepEqual(findings.map((f) => f.kind), ["derived-construction-without-derived-policy"]);
    assert.match(findings[0].detail, /bootstrap.*test-admin/);
    const nested = `
      for (const { cfg: { url } } of [{ get cfg() { return { url: bootstrapUrl }; } }]) {
        safePool({ connectionString: url });
      }
    `;
    assert.deepEqual(kinds(nested), ["construction-without-target-gate"]);
  });

  test("56. unrelated getters, methods and setters do not donate origins", () => {
    const selected = `
      await assertDisposableTestAdminTarget(adminUrl);
      for (const { url } of [{
        get url() { return adminUrl; },
        get unrelated() { return bootstrapUrl; },
        method() { return bootstrapUrl; },
        set other(value) { const ignored = bootstrapUrl; }
      }]) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(selected), []);
    const neutral = `
      for (const { url } of [{ url: ordinary, get unrelated() { return bootstrapUrl; } }]) {
        safePool({ connectionString: url });
      }
    `;
    assert.deepEqual(kinds(neutral), []);
    const methodsOnly = `
      for (const { url } of [{ url() { return bootstrapUrl; } }]) {
        safePool({ connectionString: url });
      }
      for (const item of [{ url() { return bootstrapUrl; } }]) {
        safePool({ connectionString: item });
      }
    `;
    assert.deepEqual(kinds(methodsOnly), []);
    const returnedClosures = `
      for (const { url } of [{ get url() { return () => bootstrapUrl; } }]) {
        safePool({ connectionString: url });
      }
      for (const { url } of [{ get url() { return wrap(() => bootstrapUrl); } }]) {
        safePool({ connectionString: url });
      }
    `;
    assert.deepEqual(kinds(returnedClosures), []);
    const nestedFunction = `
      await assertDisposableBootstrapTarget(bootstrapUrl);
      for (const { url } of [{ get url() {
        function helper() { return adminUrl; }
        return bootstrapUrl;
      } }]) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(nestedFunction), []);
    const inKeys = `
      for (const url in { get entry() { return bootstrapUrl; } }) safePool({ connectionString: url });
    `;
    assert.deepEqual(kinds(inKeys), []);
  });

  test("57. getter this-property references retain projected origins", () => {
    for (const fixture of [
      `{ target: bootstrapUrl, get url() { return this.target; } }`,
      `{ config: { url: bootstrapUrl }, get url() { return this.config.url; } }`,
    ]) {
      const source = `for (const { url } of [${fixture}]) safePool({ connectionString: url });`;
      assert.deepEqual(kinds(source), ["construction-without-target-gate"]);
    }
    const cycle = `for (const { url } of [{ get url() { return this.url; } }]) safePool({ connectionString: url });`;
    assert.deepEqual(kinds(cycle), []);
  });

  test("58. locally shadowed origin names do not become origins", () => {
    for (const name of ["bootstrapUrl", "adminUrl"]) {
      const source = `function run() { const ${name} = ordinary; safePool({ connectionString: ${name} }); }`;
      assert.deepEqual(kinds(source), [], name);
    }
  });

  test("59. collection fills and escaped arguments preserve possible origins", () => {
    for (const mutation of ["rows.fill(bootstrapUrl)", "change(rows, bootstrapUrl)"]) {
      const source = `
        const rows = [ordinary];
        ${mutation};
        for (const url of rows) safePool({ connectionString: url });
      `;
      assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy"], mutation);
    }
  });

  test("60. destructuring reassignment invalidates a derived policy result", () => {
    for (const assignment of ["({ u } = { u: adminUrl })", "[u] = [adminUrl]"]) {
      const source = `
        async function run() {
          let u = await deriveDisposableDatabaseUrl(bootstrapUrl, "fresh");
          ${assignment};
          safePool({ connectionString: u });
        }
      `;
      assert.deepEqual(kinds(source), ["construction-without-target-gate"], assignment);
    }
  });

  test("61. invoked and escaped closures invalidate captured derived provenance", () => {
    for (const operation of [
      "function update() { url = adminUrl; } update();",
      "const update = () => { url = adminUrl; }; update();",
      "(() => { url = adminUrl; })();",
      "function update() { url = adminUrl; } const alias = update; alias();",
      "function update() { if (condition) url = adminUrl; } register(update);",
      "function update() { url = adminUrl; } holder.callback = update;",
      "function update() { function nested() { url = adminUrl; } nested(); } update();",
      "function update() { url = bootstrapUrl; } update();",
    ]) {
      const source = `async function run() {
        let url = await deriveDisposableDatabaseUrl(bootstrapUrl, "fresh");
        ${operation}
        safePool({ connectionString: url });
      }`;
      assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy"], operation);
    }
    const unused = `async function run() {
      let url = await deriveDisposableDatabaseUrl(bootstrapUrl, "fresh");
      function unused() { url = adminUrl; }
      function shadow() { let url = adminUrl; return url; }
      shadow();
      safePool({ connectionString: url });
    }`;
    assert.deepEqual(kinds(unused), []);
    const before = `async function run() {
      let url = await deriveDisposableDatabaseUrl(bootstrapUrl, "fresh");
      function update() { url = adminUrl; }
      safePool({ connectionString: url });
      update();
      safePool({ connectionString: url });
    }`;
    assert.deepEqual(kinds(before), ["derived-construction-without-derived-policy"]);
  });

  test("62. helper summaries use callable bindings and merge return paths", () => {
    const shadow = `
      function get() { return bootstrapUrl; }
      function run() { function get() { return ordinary; } safePool({ connectionString: get() }); }
    `;
    assert.deepEqual(kinds(shadow), []);
    for (const declaration of [
      "function get() { if (condition) return bootstrapUrl; return adminUrl; }",
      "const get = function() { if (condition) return bootstrapUrl; return adminUrl; };",
      "const get = () => condition ? bootstrapUrl : adminUrl;",
    ]) {
      const source = `${declaration}
        async function run() { await assertDisposableBootstrapTarget(bootstrapUrl);
          const alias = get; safePool({ connectionString: alias() }); }`;
      const findings = scanBootstrapCoverage(source, { file: "fixture.test.ts" });
      assert.deepEqual(findings.map((f) => f.kind), ["construction-without-target-gate"], declaration);
      assert.match(findings[0].detail, /bootstrap.*test-admin/);
    }
    for (const end of ["return ordinary;", ""]) {
      const source = `function get() { if (condition) return bootstrapUrl; ${end} }
        async function run() { await assertDisposableBootstrapTarget(bootstrapUrl);
          safePool({ connectionString: get() }); }`;
      assert.deepEqual(kinds(source), ["derived-construction-without-derived-policy"]);
    }
    const passthrough = `function transform(value) { return value; }
      safePool({ connectionString: transform(bootstrapUrl) });`;
    assert.deepEqual(kinds(passthrough), ["derived-construction-without-derived-policy"]);
    const nested = `function get() { function unrelated() { return bootstrapUrl; } return ordinary; }
      safePool({ connectionString: get() });`;
    assert.deepEqual(kinds(nested), []);
    const closure = `function get() { return () => bootstrapUrl; } safePool({ connectionString: get() });`;
    assert.deepEqual(kinds(closure), []);
    const wrappedClosure = `function get() { return wrap(() => bootstrapUrl); } safePool({ connectionString: get() });`;
    assert.deepEqual(kinds(wrappedClosure), []);
  });

  test("63. SQL heads alone cannot establish safe SELECT, WITH or SET", () => {
    for (const query of [
      "SELECT dangerous_function()",
      "WITH x AS (DELETE FROM users RETURNING *) SELECT * FROM x",
      "SET ROLE privileged_role",
      "SET session_replication_role = replica",
    ]) {
      const source = `async function run() {
        await assertDisposableBootstrapTarget(bootstrapUrl);
        const db = safePool({ connectionString: bootstrapUrl });
        await db.query(${JSON.stringify(query)});
      }`;
      const expected = query === "SET session_replication_role = replica"
        ? "unclassified-query-on-derived-connection"
        : "mutation-before-identity-verification";
      assert.deepEqual(kinds(source), [expected], query);
    }
    const simple = `async function run() {
      await assertDisposableBootstrapTarget(bootstrapUrl);
      const db = safePool({ connectionString: bootstrapUrl });
      await db.query("SELECT 1");
      await db.query("SET TRANSACTION READ ONLY");
    }`;
    assert.deepEqual(kinds(simple), []);
  });

  test("64. executable and authority-changing SQL is not safe by its head", () => {
    const unknown = [
      "RESET ROLE", "  /* audit */ rEsEt  ROLE", "-- comment\nRESET SESSION AUTHORIZATION",
      "EXPLAIN ANALYZE DELETE FROM items", " /* x */ explain (analyze true) SELECT dangerous()",
      "EXECUTE something", " -- c\n eXeCuTe  something(1)",
      "PREPARE x AS SELECT 1", "COPY items TO PROGRAM 'sh'", "TRUNCATE items",
      "REFRESH MATERIALIZED VIEW items", "RESET ALL", "SET SESSION AUTHORIZATION owner",
      "COMMIT", "INSERT INTO items VALUES (1)", "UPDATE items SET x = 1", "DELETE FROM items",
      "DROP TABLE items; EXECUTE unknown", "SELECT 1; RESET ROLE",
      "SHOW all", "DISCARD ALL", "LISTEN channel", "UNLISTEN channel", "NOTIFY channel",
      "START TRANSACTION", "SAVEPOINT a", "RELEASE a", "CHECKPOINT", "LOCK TABLE items",
      "DEALLOCATE x", "FETCH ALL FROM c", "MOVE ALL FROM c", "ANALYZE items", "VACUUM items",
      "REINDEX TABLE items", "CLUSTER items", "COMMENT ON TABLE items IS 'x'", "CLOSE c",
      "DECLARE c CURSOR FOR SELECT 1", "VALUES (1)",
    ];
    for (const query of unknown) {
      const source = `async function run() {
        await assertDisposableBootstrapTarget(bootstrapUrl);
        const db = safePool({ connectionString: bootstrapUrl });
        await db.query(${JSON.stringify(query)});
      }`;
      const requiresIdentity = new Set([
        "RESET ROLE", "  /* audit */ rEsEt  ROLE", "COMMIT", "INSERT INTO items VALUES (1)",
        "UPDATE items SET x = 1", "DELETE FROM items", "SELECT 1; RESET ROLE",
      ]).has(query);
      assert.deepEqual(kinds(source), [
        requiresIdentity
          ? "mutation-before-identity-verification"
          : "unclassified-query-on-derived-connection",
      ], query);
    }
    const dynamic = `async function run() {
      await assertDisposableBootstrapTarget(bootstrapUrl);
      const db = safePool({ connectionString: bootstrapUrl });
      await db.query(\`INSERT INTO t VALUES (\${payload})\`);
    }`;
    assert.deepEqual(kinds(dynamic), ["unclassified-query-on-derived-connection"]);
  });

  test("65. SQL values follow binding identity and writes at each query", () => {
    const wrap = (body: string) => `async function run() {
      await assertDisposableBootstrapTarget(bootstrapUrl);
      const pool = safePool({ connectionString: bootstrapUrl });
      ${body}
    }`;
    const unclassified = "unclassified-query-on-derived-connection";
    for (const body of [
      `await pool.query("SELECT 1");`,
      `const sql = "SELECT 1"; await pool.query(sql);`,
      `let sql = unknown; sql = "SELECT 1"; await pool.query(sql);`,
      `let sql = "SELECT 1"; sql = "SELECT 2"; await pool.query(sql);`,
      `let sql = unknown; { const sql = "SELECT 1"; await pool.query(sql); }`,
      `let sql = unknown; sql = "SELECT 1"; sql = "SELECT 2"; await pool.query(sql);`,
      `let sql = "SELECT 1"; if (condition) sql = "SELECT 1"; await pool.query(sql);`,
      `const a = "SELECT "; const b = a + "1"; await pool.query(b);`,
    ]) assert.deepEqual(kinds(wrap(body)), [], body);
    for (const body of [
      `let sql = "SELECT 1"; sql = unknown; await pool.query(sql);`,
      `let sql = "SELECT 1"; if (condition) sql = unknown; await pool.query(sql);`,
      `const sql = "SELECT 1"; { const sql = unknown; await pool.query(sql); }`,
      `const sql = "SELECT 1"; await pool.query(transform(sql));`,
      `let sql = "SELECT 1"; sql += fragment; await pool.query(sql);`,
      `let sql = "SELECT 1"; sql = "SELECT 2"; sql = unknown; await pool.query(sql);`,
      `let sql = "SELECT 1"; ({ sql } = incoming); await pool.query(sql);`,
      `let sql = "SELECT 1"; for (sql of rows) {} await pool.query(sql);`,
      `let sql = "SELECT 1"; sql++; await pool.query(sql);`,
      `let sql = "SELECT 1"; while (condition) { await pool.query(sql); sql = unknown; }`,
      `let sql = "SELECT 1"; function later() { sql = unknown; } await pool.query(sql);`,
      `const outer = "SELECT 1"; let sql = helper(outer); await pool.query(sql);`,
    ]) assert.deepEqual(kinds(wrap(body)), [unclassified], body);
    const parameter = `async function run(sql) {
      await assertDisposableBootstrapTarget(bootstrapUrl);
      const pool = safePool({ connectionString: bootstrapUrl });
      await pool.query(sql);
    }`;
    assert.deepEqual(kinds(parameter), [unclassified]);
    const beforeAfter = wrap(`let sql = "SELECT 1"; await pool.query(sql); sql = unknown; await pool.query(sql);`);
    assert.deepEqual(kinds(beforeAfter), [unclassified]);
    const outerConstant = `const sql = "SELECT 1"; async function run() {
      await assertDisposableBootstrapTarget(bootstrapUrl);
      const pool = safePool({ connectionString: bootstrapUrl });
      await pool.query(sql);
    }`;
    assert.deepEqual(kinds(outerConstant), []);
  });

  test("66. SQL loop headers account for loop-carried writes", () => {
    const wrap = (body: string) => `async function run() {
      await assertDisposableBootstrapTarget(bootstrapUrl);
      const pool = safePool({ connectionString: bootstrapUrl }); ${body}
    }`;
    const unknown = ["unclassified-query-on-derived-connection"];
    for (const loop of [
      `while ((await pool.query(sql), condition)) { sql = other; }`,
      `for (; (await pool.query(sql), condition);) { sql = other; }`,
      `for (; condition; await pool.query(sql)) { sql = other; }`,
      `do { sql = other; } while ((await pool.query(sql), condition));`,
      `for (; condition; (noop(), await pool.query(sql))) { sql = other; }`,
    ]) assert.deepEqual(kinds(wrap(`let sql = "SELECT 1"; ${loop}`)), unknown, loop);
    for (const loop of [
      `while ((await pool.query(sql), condition)) { noop(); }`,
      `for (; (await pool.query(sql), condition);) { noop(); }`,
      `for (; condition; await pool.query(sql)) { noop(); }`,
      `do { noop(); } while ((await pool.query(sql), condition));`,
    ]) assert.deepEqual(kinds(wrap(`let sql = "SELECT 1"; ${loop}`)), [], loop);
  });

  test("67. optional chain writes merge the skipped path", () => {
    const wrap = (body: string) => `async function run() {
      await assertDisposableBootstrapTarget(bootstrapUrl);
      const pool = safePool({ connectionString: bootstrapUrl }); ${body}
    }`;
    const unknown = ["unclassified-query-on-derived-connection"];
    for (const body of [
      `let sql = other; obj?.[sql = "SELECT 1"]; await pool.query(sql);`,
      `let sql = other; fn?.(sql = "SELECT 1"); await pool.query(sql);`,
      `let sql = "SELECT 1"; obj?.[sql = other]; await pool.query(sql);`,
      `let sql = "SELECT 1"; fn?.(sql = other); await pool.query(sql);`,
    ]) assert.deepEqual(kinds(wrap(body)), unknown, body);
    for (const body of [
      `let sql = other; obj[sql = "SELECT 1"]; await pool.query(sql);`,
      `let sql = other; fn(sql = "SELECT 1"); await pool.query(sql);`,
      `let sql = "SELECT 1"; fn?.(sql = "SELECT 1"); await pool.query(sql);`,
    ]) assert.deepEqual(kinds(wrap(body)), [], body);
  });

  test("68. switch case expression writes do not dominate fallthrough", () => {
    const wrap = (body: string) => `async function run() {
      await assertDisposableBootstrapTarget(bootstrapUrl);
      const pool = safePool({ connectionString: bootstrapUrl }); ${body}
    }`;
    const unknown = ["unclassified-query-on-derived-connection"];
    for (const clauses of [
      `case "fall": case (sql = "SELECT 1"): await pool.query(sql); break;`,
      `case "a": case "b": case (sql = "SELECT 1"): await pool.query(sql); break;`,
      `default: case "b": case (sql = "SELECT 1"): await pool.query(sql); break;`,
      `case "a": case (sql = "SELECT 1"): default: await pool.query(sql); break;`,
    ]) assert.deepEqual(kinds(wrap(`let sql = other; switch (k) { ${clauses} }`)), unknown, clauses);
    assert.deepEqual(kinds(wrap(`let sql = other; switch (k) {
      case (sql = "SELECT 1"): await pool.query(sql); break;
    }`)), []);
  });

  test("69. direct eval invalidates visible SQL at later query sites", () => {
    const wrap = (body: string) => `async function run() {
      await assertDisposableBootstrapTarget(bootstrapUrl);
      const pool = safePool({ connectionString: bootstrapUrl }); ${body}
    }`;
    const unknown = ["unclassified-query-on-derived-connection"];
    for (const source of [`"sql = other"`, `dynamicSource`]) {
      assert.deepEqual(kinds(wrap(`let sql = "SELECT 1"; eval(${source}); await pool.query(sql);`)), unknown);
    }
    assert.deepEqual(kinds(wrap(`let sql = "SELECT 1"; (eval)(code); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(wrap(`let sql = "SELECT 1"; await pool.query(sql); eval(code); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(wrap(`let sql = "SELECT 1"; { let sql = other; eval(code); } await pool.query(sql);`)), []);
    assert.deepEqual(kinds(wrap(`let sql = "SELECT 1"; function eval(x) {} eval(code); await pool.query(sql);`)), []);
  });

  test("70. indirect eval and aliases invalidate only script-global SQL", () => {
    const script = (body: string, prefix = "") => `${prefix}function assertDisposableBootstrapTarget(x) {} function safePool(x) {}
      const code = "dynamic source"; let sql = "SELECT 1";
      async function run() {
        await assertDisposableBootstrapTarget("bootstrap");
        const pool = safePool({ connectionString: \`\${bootstrapUrl}\` }); ${body}
      }`;
    const unknown = ["unclassified-query-on-derived-connection"];
    for (const body of [
      `(0, eval)('sql = "RESET ROLE"'); await pool.query(sql);`,
      `globalThis.eval(code); await pool.query(sql);`,
      `const runEval = eval; runEval(code); await pool.query(sql);`,
      `const first = eval; const second = first; second(code); await pool.query(sql);`,
      `let fn = eval; fn = other; fn(code); await pool.query(sql);`,
      `let fn = other; if (condition) fn = eval; fn(code); await pool.query(sql);`,
      `const fn = condition ? eval : other; fn(code); await pool.query(sql);`,
      `eval.call(null, code); await pool.query(sql);`,
      `const fn = eval; fn.apply(null, [code]); await pool.query(sql);`,
      `globalThis.eval.apply(null, [code]); await pool.query(sql);`,
      `eval?.(code); await pool.query(sql);`,
      `Reflect.apply(eval, null, [code]); await pool.query(sql);`,
      `const fn = eval; Reflect.apply(fn, null, [code]); await pool.query(sql);`,
      `await pool.query(sql); (0, eval)(code); await pool.query(sql);`,
    ]) assert.deepEqual(kinds(script(body)), unknown, body);
    assert.deepEqual(kinds(script(`function eval(x) {} eval(code); await pool.query(sql);`)), []);
    assert.deepEqual(kinds(script(`function eval(x) {} const fn = eval; fn(code); await pool.query(sql);`)), []);
    assert.deepEqual(kinds(script(`(0, eval)(code); await pool.query(sql);`, `export {}; `)), []);
    assert.deepEqual(kinds(script(`const globalThis = other; globalThis.eval(code); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(script(`const Reflect = other; Reflect.apply(eval, null, [code]); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(script(`(0, eval)(code); sql = "SELECT 2"; await pool.query(sql);`)), []);
    assert.deepEqual(kinds(script(`await pool.query(sql); (0, eval)(code);`)), []);
    assert.deepEqual(kinds(script(`function eval(x) {} eval = globalThis.eval; eval(code); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(`var sql = "SELECT 1"; async function run() {
      await assertDisposableBootstrapTarget(bootstrapUrl);
      const pool = safePool({ connectionString: bootstrapUrl });
      (0, eval)(code); await pool.query(sql);
    }`), unknown);
    assert.deepEqual(kinds(`let {sql} = incoming; sql = "SELECT 1"; async function run() {
      await assertDisposableBootstrapTarget(bootstrapUrl);
      const pool = safePool({ connectionString: bootstrapUrl });
      (0, eval)(code); await pool.query(sql);
    }`), unknown);
    assert.deepEqual(kinds(`{ let sql = "SELECT 1"; async function run() {
      await assertDisposableBootstrapTarget(bootstrapUrl);
      const pool = safePool({ connectionString: bootstrapUrl });
      (0, eval)(code); await pool.query(sql);
    } }`), []);
    assert.deepEqual(kinds(`async function run() {
      await assertDisposableBootstrapTarget(bootstrapUrl);
      const pool = safePool({ connectionString: bootstrapUrl });
      let sql = "SELECT 1"; (0, eval)(code); await pool.query(sql);
    }`), []);
  });

  test("71. intrinsic eval destructuring, escapes and callee assignments", () => {
    const script = (body: string, module = false) => `${module ? "export {};" : ""}
      function assertDisposableBootstrapTarget(x) {} function safePool(x) {}
      const code = "dynamic source"; let sql = "SELECT 1";
      async function run() {
        await assertDisposableBootstrapTarget("bootstrap");
        const pool = safePool({ connectionString: \`\${bootstrapUrl}\` }); ${body}
      }`;
    const unknown = ["unclassified-query-on-derived-connection"];
    const calls = [
      `const { eval: runEval } = globalThis; runEval(code);`,
      `const { eval: first } = globalThis; const second = first; second(code);`,
      `let fn; ({eval: fn} = globalThis); fn(code);`,
      `globalThis["eval"](code);`,
      `const fn = eval; helper(fn);`,
      `helper(eval);`,
      `const box = { run: eval };`,
      `const fn = eval; const box = { fn };`,
      `box.run = eval;`,
      `const items = [eval];`,
      `let fn; (fn = eval)(code);`,
      `const {eval: fn} = globalThis; fn.call(null, code);`,
      `const {eval: fn} = globalThis; fn.apply(null, [code]);`,
      `const {eval: fn} = globalThis; Reflect.apply(fn, null, [code]);`,
    ];
    for (const call of calls) {
      assert.deepEqual(kinds(script(`${call} await pool.query(sql);`)), unknown, call);
      assert.deepEqual(kinds(script(`await pool.query(sql); ${call}`)), [], call);
      assert.deepEqual(kinds(script(`${call} await pool.query(sql);`, true)), [], call);
    }
    assert.deepEqual(kinds(script(`helper(eval); sql = "SELECT 1"; await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(script(`function helper(x) {} function eval(x) {} helper(eval); await pool.query(sql);`)), []);
    assert.deepEqual(kinds(script(`const globalThis = other; const {eval: fn} = globalThis; fn(code); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(`async function run() {
      await assertDisposableBootstrapTarget(bootstrapUrl);
      const pool = safePool({connectionString: bootstrapUrl});
      let sql = "SELECT 1"; helper(eval); await pool.query(sql);
    }`), []);
  });

  test("72. global object aliases and uncertain eval property lookups", () => {
    const script = (body: string, prefix = "") => `${prefix}function assertDisposableBootstrapTarget(x) {} function safePool(x) {}
      const code = "dynamic source"; let sql = "SELECT 1";
      async function run() {
        await assertDisposableBootstrapTarget("bootstrap");
        const pool = safePool({ connectionString: \`\${bootstrapUrl}\` }); ${body}
      }`;
    const unknown = ["unclassified-query-on-derived-connection"];
    for (const code of [
      `const root = globalThis; root.eval(code);`,
      `const root = globalThis; root["eval"](code);`,
      `const root = globalThis; const next = root; next.eval(code);`,
      `const root = globalThis; const runEval = root["eval"]; runEval(code);`,
      `const root = globalThis; const fn = root.eval; fn.call(null, code);`,
      `const root = globalThis; const fn = root.eval; fn.apply(null, [code]);`,
      `const root = globalThis; const fn = root.eval; Reflect.apply(fn, null, [code]);`,
      `const root = globalThis; root[propertyName](code);`,
      `const root = unknownObject; root["eval"](code);`,
      `const root = unknownObject; root[propertyName](code);`,
      `const unresolved = unknownFunction; unresolved(code);`,
      `let unresolved = () => {}; unresolved = unknownFunction; unresolved(code);`,
      `const unresolved = unknownFunction; unresolved.call(null, code);`,
      `const unresolved = unknownFunction; Reflect.apply(unresolved, null, [code]);`,
      `const unresolved = unknownFunction; helper(unresolved);`,
      `const root = globalThis; helper(root.eval);`,
      `const root = globalThis; const {eval: fn} = root; fn(code);`,
    ]) {
      assert.deepEqual(kinds(script(`${code} await pool.query(sql);`)), unknown, code);
      assert.deepEqual(kinds(script(`await pool.query(sql); ${code}`)), [], code);
      assert.deepEqual(kinds(script(`${code} await pool.query(sql);`, "export {};")), [], code);
    }
    assert.deepEqual(kinds(script(`const globalThis = {value: 1}; await pool.query(sql);`)), []);
    assert.deepEqual(kinds(`async function run() {
      await assertDisposableBootstrapTarget(bootstrapUrl);
      const pool = safePool({connectionString: bootstrapUrl});
      let sql = "SELECT 1"; const root = globalThis; root.eval(code); await pool.query(sql);
    }`), []);
  });

  test("73. unresolved external callables may be indirect eval", () => {
    // These locally resolved stubs ensure earlier calls cannot themselves be
    // the unknown external callable under test. The fixtures are never run.
    const script = (body: string, module = false) => `${module ? "export {};" : ""}
      function assertDisposableBootstrapTarget(x) {}
      function safePool(x) {}
      let sql = "SELECT 1";
      async function run() {
        await assertDisposableBootstrapTarget("bootstrap");
        const pool = safePool({ connectionString: \`\${bootstrapUrl}\` }); ${body}
      }`;
    const unknown = ["unclassified-query-on-derived-connection"];
    for (const invocation of [
      `externalEval('sql = "RESET ROLE"');`,
      `(0, externalEval)('sql = "RESET ROLE"');`,
      `externalEval.call(null, 'sql = "RESET ROLE"');`,
      `externalEval.apply(null, ['sql = "RESET ROLE"']);`,
      `Reflect.apply(externalEval, null, ['sql = "RESET ROLE"']);`,
      `unknownHelper(externalEval);`,
      `function localHelper(x) {} localHelper(externalEval);`,
      `target.fn = externalEval;`,
      `const box = { fn: externalEval };`,
    ]) {
      assert.deepEqual(kinds(script(`${invocation} await pool.query(sql);`)), unknown, invocation);
      assert.deepEqual(kinds(script(`await pool.query(sql); ${invocation}`)), [], invocation);
      assert.deepEqual(kinds(script(`${invocation} await pool.query(sql);`, true)), [], invocation);
    }
    // Merely reading or assigning an unresolved value is not an eval escape.
    assert.deepEqual(kinds(script(`const data = unrelatedValue; await pool.query(sql);`)), []);
    // A trusted-looking spelling does not authorize a shadowed unknown binding.
    assert.deepEqual(kinds(script(`{ const assertDisposableBootstrapTarget = externalEval;
      assertDisposableBootstrapTarget("code"); } await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(script(`function externalEval(x) {} externalEval("code"); await pool.query(sql);`)), []);
    assert.deepEqual(kinds(script(`function externalEval(x) {} externalEval.call(null, "code"); await pool.query(sql);`)), []);
    assert.deepEqual(kinds(script(`function externalEval(x) {} externalEval.apply(null, ["code"]); await pool.query(sql);`)), []);
    assert.deepEqual(kinds(script(`function externalEval(x) {} Reflect.apply(externalEval, null, ["code"]); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(script(`const Reflect = { apply() {} }; function externalEval(x) {} Reflect.apply(externalEval, null, ["code"]); await pool.query(sql);`)), []);
    assert.deepEqual(kinds(script(`await pool.query(sql); externalEval("code"); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(script(`unknownHelper(externalEval); sql = "SELECT 1"; await pool.query(sql);`)), unknown);
    // Unresolved setup calls are not silently trusted by spelling. They may
    // have invalidated SQL even before the later external call.
    assert.deepEqual(kinds(`let sql = "SELECT 1"; async function run() {
      await assertDisposableBootstrapTarget(bootstrapUrl);
      const pool = safePool({ connectionString: bootstrapUrl });
      await pool.query(sql); externalEval("code"); await pool.query(sql);
    }`), ["unclassified-query-on-derived-connection", "unclassified-query-on-derived-connection"]);
    assert.deepEqual(kinds(`async function run() {
      await assertDisposableBootstrapTarget(bootstrapUrl);
      const pool = safePool({ connectionString: bootstrapUrl });
      let sql = "SELECT 1"; externalEval("code"); await pool.query(sql);
    }`), []);
  });

  test("74. SQL invalidation follows potential local function execution", () => {
    const script = (declarations: string, body: string) => `
      function assertDisposableBootstrapTarget(x) {} function safePool(x) {}
      let sql = "SELECT 1"; ${declarations}
      async function run() {
        await assertDisposableBootstrapTarget("bootstrap");
        const pool = safePool({ connectionString: \`\${bootstrapUrl}\` }); ${body}
      }`;
    const mutate = `function mutate(){ externalEval('sql = "RESET ROLE"'); }`;
    const unknown = ["unclassified-query-on-derived-connection"];
    const exported = (declarations: string) => `
      function assertDisposableBootstrapTarget(x) {} function safePool(x) {}
      let sql = "SELECT 1"; ${declarations}
      async function run() {
        await assertDisposableBootstrapTarget("bootstrap");
        const pool = safePool({ connectionString: bootstrapUrl });
        await pool.query(sql);
      }`;
    for (const declarations of [
      `function mutate(){ eval('sql = "RESET ROLE"'); }
       export function trigger(){ mutate(); }`,
      `function mutate(){ eval('sql = "RESET ROLE"'); }
       export const trigger = () => mutate();`,
      `function mutate(){ eval('sql = "RESET ROLE"'); }
       export const trigger = function(){ mutate(); };`,
      `function mutate(){ eval('sql = "RESET ROLE"'); }
       export default function trigger(){ mutate(); }`,
      `function mutate(){ eval('sql = "RESET ROLE"'); }
       export { mutate as default };`,
      `function mutate(){ eval('sql = "RESET ROLE"'); }
       export let trigger; trigger = () => mutate();`,
      `function mutate(){ eval('sql = "RESET ROLE"'); }
       export let trigger; trigger = function(){ mutate(); };`,
      `function mutate(){ eval('sql = "RESET ROLE"'); }
       export let trigger; trigger = () => mutate(); const alias = trigger; alias();`,
      `export class PublicApi {
         mutate(){ eval('sql = "RESET ROLE"'); }
       }`,
      `export class PublicApi {
         get value(){ eval('sql = "RESET ROLE"'); return 1; }
         set value(next){ eval('sql = "RESET ROLE"'); }
       }`,
      `export const PublicApi = {
         mutate(){ eval('sql = "RESET ROLE"'); },
       };`,
      `export const PublicApi = {
         mutate: function(){ eval('sql = "RESET ROLE"'); },
         reset: () => eval('sql = "RESET ROLE"'),
       };`,
      `export default {
         mutate(){ eval('sql = "RESET ROLE"'); },
         get value(){ eval('sql = "RESET ROLE"'); return 1; },
         set value(next){ eval('sql = "RESET ROLE"'); },
       };`,
      `export default class PublicApi {
         mutate(){ eval('sql = "RESET ROLE"'); }
       }`,
      `export default class {
         mutate(){ eval('sql = "RESET ROLE"'); }
       }`,
    ]) assert.deepEqual(kinds(exported(declarations)), unknown, declarations);
    assert.deepEqual(kinds(script(
      `function mutate(){ eval('sql = "RESET ROLE"'); }
       let trigger; trigger = () => mutate();`,
      `await pool.query(sql);`)), []);
    assert.deepEqual(kinds(script(`
      class PrivateClass {
        mutate(){ eval('sql = "RESET ROLE"'); }
        get value(){ eval('sql = "RESET ROLE"'); return 1; }
        set value(next){ eval('sql = "RESET ROLE"'); }
      }
      const PrivateObject = {
        mutate(){ eval('sql = "RESET ROLE"'); },
        get value(){ eval('sql = "RESET ROLE"'); return 1; },
        set value(next){ eval('sql = "RESET ROLE"'); },
        reset: function(){ eval('sql = "RESET ROLE"'); },
        clear: () => eval('sql = "RESET ROLE"'),
      };`, `await pool.query(sql);`)), []);
    for (const declarations of [
      mutate,
      `const mutate = () => { externalEval('sql = "RESET ROLE"'); };`,
      `function outer(){ function unused(){ externalEval("code"); } }`,
      `function unused(){ helper(eval); }`,
    ]) assert.deepEqual(kinds(script(declarations, `await pool.query(sql);`)), [], declarations);
    // A same-spelled binding in another lexical scope is not a call or
    // escape of the outer function declaration.
    assert.deepEqual(kinds(script(mutate,
      `function wrapper(){ function mutate(){} mutate(); } await pool.query(sql);`)), []);
    assert.deepEqual(kinds(script(mutate,
      `function wrapper(){ mutate(); } await pool.query(sql);`)), []);
    assert.deepEqual(kinds(script(mutate,
      `const neverCalled = mutate; await pool.query(sql);`)), []);
    assert.deepEqual(kinds(script(mutate, `mutate(); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(script(mutate, `await pool.query(sql); mutate(); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(script('', `await pool.query(sql); function mutate(){ externalEval("code"); }`)), []);
    assert.deepEqual(kinds(script(mutate, `if (condition) mutate(); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(script(mutate, `const first = mutate; const second = first; second(); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(script(mutate, `let first = mutate; first(); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(script(mutate,
      `function outer(){ const first = mutate; function inner(){ const second = first; second(); } inner(); }
       outer(); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(script(mutate, `function outer(){ mutate(); } outer(); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(script(mutate, `unknownHelper(mutate); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(script(mutate, `registerCallback(() => mutate()); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(script(mutate, `target.fn = mutate; await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(script(mutate, `condition && mutate(); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(script(mutate, `while (condition) { await pool.query(sql); mutate(); }`)), unknown);
    assert.deepEqual(kinds(script(
      `function mutate(){ mutate(); externalEval("code"); }`,
      `mutate(); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(script(mutate,
      `function first(){ second(); } function second(){ first(); externalEval("code"); }
       first(); await pool.query(sql);`)), unknown);
    assert.deepEqual(kinds(script('',
      `function first(){ second(); } function second(){ first(); externalEval("code"); }
       await pool.query(sql);`)), []);
    assert.deepEqual(kinds(script(`function mutate(){}`, `mutate(); await pool.query(sql);`)), []);
  });

  test("application-login lock proof requires awaited same-client verification before effectful SELECT", () => {
    const setup = `
      const appUrl = process.env.DATABASE_URL;
      await assertDisposableApplicationTarget(appUrl);
      const db = safePool({ connectionString: appUrl });
      const client = await db.connect();
    `;
    const lock = 'await client.query("SELECT public.ponte_lock_routing_membership($1,$2)", [businessId, userId]);';
    const verified = setup + `
      await verifyDisposableBootstrapServer(
        appUrl,
        (sql) => client.query(sql),
        { expectedRole: "ponte_app_login" },
      );
      ${lock}
    `;
    const scan = (source: string) => scanBootstrapCoverage(
      SCANNER_FIXTURE_IMPORTS + `import { safePool } from "./helpers/safe-pool";\n` + source,
      {
        file: "application-login-proof.test.ts",
        moduleSources: POOL_WRAPPER_MODULES,
        roleConstants: { APP_LOGIN_ROLE: "ponte_app_login" },
      },
    ).map((finding) => finding.kind);
    assert.deepEqual(scan(verified), []);

    const differentClient = setup + `
      const verifierClient = await db.connect();
      await verifyDisposableBootstrapServer(
        appUrl,
        (sql) => verifierClient.query(sql),
        { expectedRole: "ponte_app_login" },
      );
      ${lock}
    `;
    assert.deepEqual(scan(differentClient), ["mutation-before-identity-verification"]);

    const missing = setup + lock;
    assert.deepEqual(scan(missing), ["mutation-before-identity-verification"]);

    const unawaited = setup + `
      const identityCheck = verifyDisposableBootstrapServer(
        appUrl,
        (sql) => client.query(sql),
        { expectedRole: "ponte_app_login" },
      );
      ${lock}
      await identityCheck;
    `;
    assert.deepEqual(scan(unawaited), ["mutation-before-identity-verification"]);

    const tooLate = setup + `
      ${lock}
      await verifyDisposableBootstrapServer(
        appUrl,
        (sql) => client.query(sql),
        { expectedRole: "ponte_app_login" },
      );
    `;
    assert.deepEqual(scan(tooLate), ["mutation-before-identity-verification"]);
  });

  test("operation resolution accepts only statically proven read-only SQL", () => {
    const setup = `
      await assertDisposableBootstrapTarget(bootstrapUrl);
      const db = safePool({ connectionString: bootstrapUrl });
    `;
    const catalogRead = setup + `
      const sql = "SELECT roleid, member FROM pg_auth_members WHERE roleid = $1";
      await db.query(sql, [roleId]);
      await db.query("SELECT current_database()");
    `;
    assert.deepEqual(kinds(catalogRead), []);

    const verifiedEffectfulCall = setup + `
      const client = await db.connect();
      await verifyDisposableBootstrapServer(
        bootstrapUrl,
        (identitySql) => client.query(identitySql),
        { expectedRole: "ponte" },
      );
      await client.query("SELECT public.test_effectful_operation($1)", [1]);
    `;
    assert.deepEqual(kinds(verifiedEffectfulCall), []);

    // The production lock function is an effectful SELECT, not a harmless
    // read just because its SQL begins with SELECT.
    const verifiedRoutingLock = setup + `
      const client = await db.connect();
      await verifyDisposableBootstrapServer(
        bootstrapUrl,
        (identitySql) => client.query(identitySql),
        { expectedRole: "ponte" },
      );
      await client.query("SELECT public.ponte_lock_routing_membership($1,$2)", [businessId, userId]);
    `;
    assert.deepEqual(kinds(verifiedRoutingLock), []);

    const otherClientProof = setup + `
      const verified = await db.connect();
      const mutating = await db.connect();
      await verifyDisposableBootstrapServer(
        bootstrapUrl,
        (identitySql) => verified.query(identitySql),
        { expectedRole: "ponte" },
      );
      await mutating.query("INSERT INTO scratch_rows(id) VALUES ($1)", [1]);
    `;
    assert.deepEqual(kinds(otherClientProof), ["mutation-before-identity-verification"]);

    const beforeVerificationCompletes = setup + `
      const client = await db.connect();
      const identityCheck = verifyDisposableBootstrapServer(
        bootstrapUrl,
        (identitySql) => client.query(identitySql),
        { expectedRole: "ponte" },
      );
      await client.query("SELECT public.ponte_lock_routing_membership($1,$2)", [businessId, userId]);
      await identityCheck;
    `;
    assert.deepEqual(kinds(beforeVerificationCompletes), ["mutation-before-identity-verification"]);

    const shadowedVerifier = setup + `
      function verifyDisposableBootstrapServer(_url: string, _query: unknown) {
        return Promise.resolve();
      }
      const client = await db.connect();
      await verifyDisposableBootstrapServer(bootstrapUrl, (identitySql) => client.query(identitySql));
      await client.query("INSERT INTO scratch_rows(id) VALUES ($1)", [1]);
    `;
    assert.deepEqual(kinds(shadowedVerifier), [
      "unclassified-query-on-derived-connection",
      "mutation-before-identity-verification",
    ]);

    for (const sql of [
      "SELECT pg_read_file('/etc/passwd')",
      "SELECT dangerous_function()",
      "INSERT INTO scratch_rows(id) VALUES ($1)",
      "UPDATE scratch_rows SET id = $1",
      "DELETE FROM scratch_rows WHERE id = $1",
      "SET session_replication_role = replica",
      "SET ROLE ponte_owner",
      "COMMIT",
      "RESET ROLE",
    ]) {
      const expected = sql.startsWith("SET session_replication_role")
        ? "unclassified-query-on-derived-connection"
        : "mutation-before-identity-verification";
      assert.deepEqual(kinds(setup + `await db.query(${JSON.stringify(sql)});`), [
        expected,
      ], `operation recognition must still require proof: ${sql}`);
    }

    const dynamic = setup + `
      const sql = ` + "`SELECT ${process.env.PONTE_SQL}`" + `;
      await db.query(sql);
    `;
    assert.deepEqual(kinds(dynamic), ["unclassified-query-on-derived-connection"]);

    const changedValue = setup + `
      let sql = "SELECT 1";
      sql = process.env.PONTE_SQL!;
      await db.query(sql);
    `;
    assert.deepEqual(kinds(changedValue), ["unclassified-query-on-derived-connection"]);
  });

  test("role and transaction controls require a verified same-client flow", () => {
    const prefix = `
      await assertDisposableBootstrapTarget(bootstrapUrl);
      const pool = safePool({ connectionString: bootstrapUrl });
      const client = await pool.connect();
    `;
    const verify = `await verifyDisposableBootstrapServer(
      bootstrapUrl,
      (sql) => client.query(sql),
      { expectedRole: "ponte" },
    );`;
    const verifyOwner = `await verifyDisposableBootstrapServer(
      bootstrapUrl,
      (sql) => client.query(sql),
      { expectedRole: "ponte_owner" },
    );`;
    const verifyBaseRole = verify;
    const valid = prefix + `
      ${verify}
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE ponte_owner");
      ${verifyOwner}
      await client.query("COMMIT");
      ${verifyBaseRole}
      await client.query("RESET ROLE");
    `;
    assert.deepEqual(kinds(valid), []);

    const mismatchedRole = valid.replace('{ expectedRole: "ponte" }', '{ expectedRole: "ponte_admin_test" }');
    assert.ok(kinds(mismatchedRole).some((kind) => kind === "mutation-before-identity-verification"));

    const changedRoleWithoutVerification = prefix + `
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE ponte_owner");
    `;
    assert.ok(kinds(changedRoleWithoutVerification).includes("mutation-before-identity-verification"));

    const changedRoleVerifiedAsBase = prefix + `
      ${verifyOwner}
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE ponte_owner");
    `;
    assert.ok(kinds(changedRoleVerifiedAsBase).includes("mutation-before-identity-verification"));

    const differentClient = prefix + `
      const other = await pool.connect();
      await verifyDisposableBootstrapServer(bootstrapUrl, (sql) => other.query(sql), { expectedRole: "ponte" });
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE ponte_owner");
    `;
    assert.ok(kinds(differentClient).includes("mutation-before-identity-verification"));

    const missingBegin = prefix + `
      ${verify}
      await client.query("COMMIT");
    `;
    assert.ok(kinds(missingBegin).includes("mutation-before-identity-verification"));

    const aliasVerification = prefix + `
      const alias = client;
      await verifyDisposableBootstrapServer(bootstrapUrl, (sql) => alias.query(sql), { expectedRole: "ponte" });
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE ponte_owner");
    `;
    assert.ok(kinds(aliasVerification).includes("mutation-before-identity-verification"));

    const unknownRole = prefix + `
      ${verify}
      await client.query("BEGIN");
      const role: string = process.env.PONTE_ROLE!;
      await client.query(` + "`SET LOCAL ROLE ${role}`" + `);
    `;
    assert.ok(kinds(unknownRole).includes("unclassified-query-on-derived-connection"));
  });

  test("verified pool wrapper is recognized only through imported bindings and its implementation", () => {
    assert.deepEqual(wrapperFindings(verifiedPoolWrapperFixture), []);

    // A same-spelled local function is not the imported implementation.
    const shadowed = verifiedPoolWrapperFixture.replace(
      'import { assertDisposableBootstrapTarget,\n  verifyDisposableBootstrapServer, withPoolIdentityVerification } from "./helpers/bootstrap-target";',
      'import { assertDisposableBootstrapTarget, verifyDisposableBootstrapServer } from "./helpers/bootstrap-target";\nfunction withPoolIdentityVerification(config, verify) { return config; }',
    );
    assert.ok(wrapperFindings(shadowed).some((f) => f.kind === "construction-without-target-gate"));

    // The actual helper binding is insufficient if its callback is no longer
    // awaited through the physical client's query method.
    const changedImplementation = POOL_WRAPPER_MODULES["./helpers/bootstrap-target"].replace(
      "await verify((sql) => client.query(sql));",
      "void verify((sql) => client.query(sql));",
    );
    assert.notEqual(changedImplementation, POOL_WRAPPER_MODULES["./helpers/bootstrap-target"]);
    assert.ok(wrapperFindings(verifiedPoolWrapperFixture, {
      ...POOL_WRAPPER_MODULES,
      "./helpers/bootstrap-target": changedImplementation,
    }).some((f) => f.kind === "construction-without-target-gate"));

    // A later onConnect override invalidates the provenance proof.
    const overridden = verifiedPoolWrapperFixture.replace(
      'await pool.query("DROP TABLE fixture_rows");',
      'pool.options.onConnect = async () => {};\nawait pool.query("DROP TABLE fixture_rows");',
    );
    assert.ok(wrapperFindings(overridden).some((f) => f.kind === "construction-without-target-gate"));

    // Aliasing the pool/options or passing the pool to unknown code could
    // mutate or bypass the installed hook, so those flows fail closed too.
    const aliasedOverride = verifiedPoolWrapperFixture.replace(
      'await pool.query("DROP TABLE fixture_rows");',
      'const poolAlias = pool;\nconst optionsAlias = poolAlias.options;\noptionsAlias.onConnect = async () => {};\nawait pool.query("DROP TABLE fixture_rows");',
    );
    assert.ok(wrapperFindings(aliasedOverride).some((f) => f.kind === "construction-without-target-gate"));
    const escapedPool = verifiedPoolWrapperFixture.replace(
      'await pool.query("DROP TABLE fixture_rows");',
      'unknownConsumer(pool);\nawait pool.query("DROP TABLE fixture_rows");',
    );
    assert.ok(wrapperFindings(escapedPool).some((f) => f.kind === "construction-without-target-gate"));

    // The credential URL is not role proof: a missing expectedRole fails closed.
    const unpinnedRole = verifiedPoolWrapperFixture.replace(
      "{ expectedRole: ADMIN_ROLE }",
      "{}",
    );
    assert.ok(wrapperFindings(unpinnedRole).some((f) => f.kind === "construction-without-target-gate"));

    // Keep the proof explicitly tied to the checked-out physical connection.
    const differentClient = verifiedPoolWrapperFixture.replace(
      "(query) => verifyDisposableBootstrapServer(bootstrapUrl, query, { expectedRole: ADMIN_ROLE })",
      "(query) => verifyDisposableBootstrapServer(bootstrapUrl, (sql) => otherClient.query(sql), { expectedRole: ADMIN_ROLE })",
    );
    assert.ok(wrapperFindings(differentClient).some((f) => f.kind === "construction-without-target-gate"));

    // A role that differs from the configured pool identity is not proof.
    const wrongRole = verifiedPoolWrapperFixture.replace(
      "{ expectedRole: ADMIN_ROLE }",
      '{ expectedRole: "ponte_wrong_role" }',
    );
    assert.ok(wrapperFindings(wrongRole).some((f) => f.kind === "construction-without-target-gate"));

    // URL/database verification must name the same endpoint as the pool.
    const wrongDatabase = verifiedPoolWrapperFixture.replace(
      "verifyDisposableBootstrapServer(bootstrapUrl, query, { expectedRole: ADMIN_ROLE })",
      'verifyDisposableBootstrapServer("postgres://localhost/ponte_wrong_database", query, { expectedRole: ADMIN_ROLE })',
    );
    assert.ok(wrapperFindings(wrongDatabase).some((f) => f.kind === "construction-without-target-gate"));

    // A different discovered-address variable does not prove the approved
    // server endpoint, even though the verifier is still awaited on-client.
    const wrongServerAddress = verifiedPoolWrapperFixture.replace(
      "{ expectedRole: ADMIN_ROLE }",
      '{ expectedRole: ADMIN_ROLE, addressVariable: "PONTE_CI_WRONG_SERVER_ADDR" }',
    );
    assert.ok(wrapperFindings(wrongServerAddress).some((f) => f.kind === "construction-without-target-gate"));

    // Constructing a safe pool without installing the hook is not identity proof.
    const missingHook = verifiedPoolWrapperFixture
      .replace("safePool(withPoolIdentityVerification({", "safePool({")
      .replace("verifyDisposableBootstrapServer(bootstrapUrl, query, { expectedRole: ADMIN_ROLE })));", "verifyDisposableBootstrapServer(bootstrapUrl, query, { expectedRole: ADMIN_ROLE }));");
    assert.ok(wrapperFindings(missingHook).some((f) => f.kind === "construction-without-target-gate"));
  });

  test("the scanner never reports anything for an origin-free source", () => {
    const neutral = `
const pool = safePool({ connectionString: process.env.DATABASE_URL });
await pool.query(\`SELECT 1\`);
`;
    assert.deepEqual(kinds(neutral), []);
  });
});
