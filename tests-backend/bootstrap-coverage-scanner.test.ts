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
    assert.deepEqual(kinds(viaGate), []);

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

  test("the scanner never reports anything for an origin-free source", () => {
    const neutral = `
const pool = safePool({ connectionString: process.env.DATABASE_URL });
await pool.query(\`SELECT 1\`);
`;
    assert.deepEqual(kinds(neutral), []);
  });
});
