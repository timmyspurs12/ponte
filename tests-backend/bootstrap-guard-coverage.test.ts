/**
 * Structural coverage inventory — bootstrap test suites cannot silently
 * bypass the fail-closed guard.
 *
 * Two layers run here:
 *
 * I.  The TypeScript-compiler-API scanner
 *     (`helpers/bootstrap-coverage-scanner`) parses every live bootstrap
 *     suite and reports, in SOURCE ORDER:
 *       - constructions of bootstrap-derived connections without a
 *         target gate that runs BEFORE the factory (a later gate or a
 *         gate in another function does not count);
 *       - derived connections (URL rewrites, `base/name` templates,
 *         params-configured databases) that bypass the
 *         derived-disposable-database policy — a plain bootstrap assert
 *         is not sufficient for them;
 *       - privileged statements (CREATE/ALTER/DROP/GRANT/REVOKE —
 *         covering template clones, ownership and privilege changes)
 *         issued on a bootstrap-origin connection without an identity
 *         verification bound to THAT SAME connection before them —
 *         verification on some other pool does not count, and a
 *         verification that appears later in the file does not count;
 *       - privileged statements handed to local helpers that run them
 *         through a parameterised query without verifying first.
 *     Connections configured for an explicit NON-bootstrap role are
 *     outside the bootstrap-role policy and must appear in the narrow
 *     exception table below, each with its reason and exact source
 *     snippet — there is no wildcard exemption, and an exception entry
 *     that no longer matches any finding fails this suite (stale
 *     entries must be deleted when protections land).
 *
 * II. The legacy textual inventory (regex layer) — cheap tripwires for
 *     whole-suite properties: the suite list, gate/verify/guarded-
 *     factory presence, and the recorded parity exception.
 *
 * Recorded exceptions:
 *   - `bootstrap-target-guard.test.ts` is the policy suite itself (it
 *     exercises the guard against synthetic URLs and connects nowhere);
 *   - every remaining `SCANNER_EXCEPTIONS` entry names one exact
 *     construction snippet whose explicit non-bootstrap role (or
 *     derived target) is independently established at the site, with
 *     the evidence recorded in its reason.
 *
 * The two separate-target findings are asserted here rather than being
 * silently marked as bootstrap-protected:
 *   - `evidence-outbox-audit-privileges.test.ts` uses
 *     `PONTE_TEST_ADMIN_DATABASE_URL` (role `ponte_migrator`): protected
 *     role-specifically via `expectedRole`, never via the bootstrap gate;
 *   - `rewrap-worker-auth.test.ts` uses the isolated cluster (host port
 *     5433): protected with its own exact-address discovery variable,
 *     never the main service's.
 *
 * This test connects to nothing; it only reads source files.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  scanBootstrapCoverage,
  type ExceptionEntry,
} from "./helpers/bootstrap-coverage-scanner";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(TESTS_DIR, "..");

/** The policy suite itself — no live connections, synthetic URLs only. */
const EXEMPT_POLICY_SUITE = "bootstrap-target-guard.test.ts";

/**
 * Role constants imported from application code (Issue 4B): the scanner
 * must resolve them to their values so an explicit non-bootstrap role is
 * proven, never assumed.
 */
const ROLE_CONSTANTS: Record<string, string> = {
  AIVEN_ADMIN_ROLE: "avnadmin",
  APP_LOGIN_ROLE: "ponte_app_login",
  TEST_ADMIN_ROLE: "ponte_migrator",
};

/**
 * Suites excluded from the scanner universe, each with its reason
 * (Issue 4E: the universe is every `*.test.ts` file, not one hard-coded
 * variable name; exclusions are explicit and reviewable).
 */
const SCANNER_UNIVERSE_EXCLUSIONS = new Map([
  [
    "bootstrap-guard-coverage.test.ts",
    "this structural inventory itself — reads sources, connects nowhere",
  ],
  [
    "bootstrap-target-guard.test.ts",
    "the policy suite itself — synthetic URLs only, connects nowhere",
  ],
]);

/**
 * Narrow scanner exceptions — every entry names the exact construction
 * snippet it covers and why that connection sits outside the
 * bootstrap-role policy. The scanner test below fails if an entry stops
 * matching a live finding (stale) or if a finding matches no entry.
 */
const SCANNER_EXCEPTIONS: ExceptionEntry[] = [
  {
    file: "aiven-phase1-provisioning.test.ts",
    snippet:
      'safePool({ host: bootstrapParams!.host, port: bootstrapParams!.port, ' +
      'user: ADMIN_ROLE, database: new URL(bootstrapUrl!).pathname.slice(1) ' +
      '|| "postgres", max: 1, })',
    reason:
      "adminPool authenticates as the explicit ADMIN_ROLE on the bootstrap " +
      "database — never the bootstrap role; its endpoint derives from the " +
      "bootstrap profile gated at the top of before()",
  },
  {
    file: "aiven-phase1-provisioning.test.ts",
    snippet:
      "safePool({ host: bootstrapParams!.host, port: bootstrapParams!.port, " +
      'user: ADMIN_ROLE, database: name, max: 1, })',
    reason:
      "createFreshDb's owner-context pool authenticates as the explicit " +
      "ADMIN_ROLE (documented at the construction); endpoint authority " +
      "traced to the assertDisposableBootstrapTarget gate in before()",
  },
  {
    file: "aiven-provisioning-mode.test.ts",
    snippet:
      "safePool({ host: new URL(bootstrapUrl!).hostname, port: " +
      "new URL(bootstrapUrl!).port ? Number(new URL(bootstrapUrl!).port) " +
      ': 5432, user: ownerRole, database: name, max: 1, })',
    reason:
      "createFreshDb's fixture pool authenticates as the per-suite owner " +
      "role (explicit `user`), never the bootstrap role; endpoint derives " +
      "from the gated bootstrap profile (exception comment at the site)",
  },
  {
    file: "migration-identity-preflight.test.ts",
    snippet:
      "safePool({ host: bootstrapParams!.host, port: bootstrapParams!.port, " +
      "user: roleName, database: name, max: 2, options: " +
      "`-c search_path=${name}_schema`, })",
    reason:
      "roleName pool runs as the migration identity under test (explicit " +
      "`user`), never the bootstrap role; endpoint from the suite's gated " +
      "bootstrap profile (exception comment at the site)",
  },
  {
    file: "rewrap-worker-auth.test.ts",
    snippet: "safePool({ connectionString: wrongUrl, max: 1 })",
    reason:
      "deliberate wrong-password variant of the operator URL — must fail " +
      "authentication and never carries the bootstrap role; same approved " +
      "isolated profile database (exception comment at the site)",
  },
];

function suiteFiles(): string[] {
  return readdirSync(TESTS_DIR)
    .filter((f) => f.endsWith(".test.ts"))
    // This inventory reads sources and connects nowhere; it is not itself
    // a live bootstrap suite (it only references the variables in docs
    // and assertions), so it is excluded from its own universe.
    .filter((f) => f !== "bootstrap-guard-coverage.test.ts")
    .sort();
}

/** Removes whole-line `//` comments before source-order assertions. */
function stripLineComments(src: string): string {
  return src
    .split("\n")
    .filter((line) => !/^\s*\//.test(line))
    .join("\n");
}

function read(file: string): string {
  return readFileSync(join(TESTS_DIR, file), "utf8");
}

function readRepo(file: string): string {
  return readFileSync(join(REPO_ROOT, file), "utf8");
}

const SCANNER_MODULE_SOURCES = {
  "./helpers/bootstrap-target": read("helpers/bootstrap-target.ts"),
  "./helpers/safe-pool": read("helpers/safe-pool.ts"),
  "./helpers/database-identities": read("helpers/database-identities.ts"),
  "../src/server/rewrap/worker": readRepo("src/server/rewrap/worker.ts"),
  "../src/server/database-provisioning": readRepo("src/server/database-provisioning.ts"),
};

/**
 * Raw bootstrap constructions: `new Pool`/`new Client`/`safePool` wired
 * straight to the bootstrap URL variable — including authority-preserving
 * derivations (`bootstrapUrl!.replace(...)`), which must go through the
 * derived-disposable-database policy instead of being constructed raw.
 */
function rawBootstrapConstructions(src: string): string[] {
  const flagged: string[] = [];
  const re =
    /(new Pool|new Client|safePool)\(\{\s*connectionString:\s*(bootstrapUrl|bootstrap)!?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const line = src.slice(0, m.index).split("\n").length;
    flagged.push(`line ${line}: ${m[1]} on \`${m[2]}\``);
  }
  return flagged;
}

describe("bootstrap guard coverage inventory", () => {
  const files = suiteFiles();
  const bootstrapFiles = files.filter((f) =>
    read(f).includes("PONTE_BOOTSTRAP_DATABASE_URL"),
  );
  // Issue 4E: the scanner's universe is every test suite in the
  // directory except the explicitly excluded structural files — a new
  // suite cannot dodge the scanner by renaming its bootstrap variable.
  const scannerUniverse = files.filter(
    (f) => !SCANNER_UNIVERSE_EXCLUSIONS.has(f),
  );

  test("the inventory discovers every live bootstrap suite", () => {
    const expected = [
      "aiven-phase1-provisioning.test.ts",
      "aiven-provisioning-mode.test.ts",
      "aiven-verify-owner-context.test.ts",
      "anchor-confirmation-boundary.test.ts",
      "anchor-operator-cli.test.ts",
      "anchor-submission-provisioning.test.ts",
      "bootstrap-pool-lifecycle.test.ts",
      "bootstrap-target-guard.test.ts",
      "dek-wrapping-revision.test.ts",
      "evidence-outbox-audit-guard.test.ts",
      "evidence-outbox-audit-privileges.test.ts",
      "evidence-outbox-value-guards.test.ts",
      "idempotency-upgrade-integration.test.ts",
      "migration-identity-preflight.test.ts",
      "phase2-owner-contexts.test.ts",
      "production-parity-inventory.test.ts",
      "provisioning.test.ts",
      "rewrap-worker-identity.test.ts",
      "routing-lock-provisioning.test.ts",
    ];
    assert.deepEqual(
      bootstrapFiles,
      expected,
      "a file referencing PONTE_BOOTSTRAP_DATABASE_URL was added or removed — " +
        "extend this inventory and apply the guard to any new suite",
    );
  });

  test("the TypeScript compiler-API scanner retains the unresolved SQL inventory", () => {
    const unmatched: { file: string; line: number; kind: string; detail: string; snippet: string }[] = [];
    for (const file of scannerUniverse) {
      const findings = scanBootstrapCoverage(read(file), {
        file,
        exceptions: SCANNER_EXCEPTIONS,
        roleConstants: ROLE_CONSTANTS,
        moduleSources: SCANNER_MODULE_SOURCES,
      });
      for (const finding of findings) {
        const excepted = SCANNER_EXCEPTIONS.some(
          (e) =>
            e.file === file && finding.snippet.includes(e.snippet),
        );
        if (!excepted) {
          unmatched.push({ file, line: finding.line, kind: finding.kind, detail: finding.detail, snippet: finding.snippet });
        }
      }
    }
    const targetedFiles = new Set([
      "aiven-phase1-provisioning.test.ts",
      "dek-wrapping-revision.test.ts",
      "evidence-outbox-audit-guard.test.ts",
      "idempotency-upgrade-integration.test.ts",
      "phase2-owner-contexts.test.ts",
      "production-parity-inventory.test.ts",
      "public-demo-bootstrap.test.ts",
      "routing-lock-provisioning.test.ts",
      "rewrap-worker-auth.test.ts",
    ]);
    const privilegeBoundaryFindings = unmatched.filter(
      (finding) => finding.file === "privilege-boundary.test.ts" &&
        finding.kind === "mutation-before-identity-verification",
    );
    assert.deepEqual(
      privilegeBoundaryFindings.map((finding) => finding.snippet).sort(),
      [
        'client.query("COMMIT")',
        'client.query("SET LOCAL ROLE ponte_owner")',
      ],
      "only the explicitly deferred M32-M33 scanner-proof limitations remain in privilege-boundary.test.ts",
    );
    for (const file of ["public-demo-bootstrap.test.ts", "routing-lock-provisioning.test.ts"]) {
      assert.deepEqual(
        unmatched.filter((finding) =>
          finding.file === file && finding.kind === "mutation-before-identity-verification",
        ),
        [],
        `${file} must have no outstanding mutation finding`,
      );
    }
    const unclassified = unmatched.filter(
      (finding) => finding.kind === "unclassified-query-on-derived-connection",
    );
    const newTargetedSecurityFindings = unmatched.filter(
      (finding) => targetedFiles.has(finding.file) &&
        finding.kind !== "unclassified-query-on-derived-connection",
    );
    assert.deepEqual(
      newTargetedSecurityFindings,
      [],
      "the 35 statically identified target sites must pass their operation-specific proof",
    );
    const deferred = unclassified.filter((finding) =>
      (finding.file === "evidence-outbox-audit-guard.test.ts" &&
        finding.snippet.includes("directInsertArgs()")) ||
      (finding.file === "production-parity-inventory.test.ts" &&
        finding.line === 383 && finding.snippet.includes("client.query(statement)")),
    );
    assert.deepEqual(
      deferred.map(({ file, snippet }) => `${file}::${snippet.includes("directInsertArgs()") ? "generated-evidence-insert" : "file-fed-inventory"}`).sort(),
      [
        "evidence-outbox-audit-guard.test.ts::generated-evidence-insert",
        "production-parity-inventory.test.ts::file-fed-inventory",
      ],
      "the generated evidence INSERT and file-fed inventory statement remain deferred",
    );
    assert.deepEqual(
      unclassified.map(({ file, snippet }) =>
        `${file}::${snippet.includes("directInsertArgs()") ? "generated-evidence-insert" : snippet.includes("client.query(statement)") ? "file-fed-inventory" : "unexpected"}`,
      ).sort(),
      [
        "evidence-outbox-audit-guard.test.ts::generated-evidence-insert",
        "production-parity-inventory.test.ts::file-fed-inventory",
      ],
      "only the two expressly deferred dynamic SQL sites remain unclassified",
    );
    // Broader operation recognition surfaced mutations outside the original
    // Round 3A inventory. Round 3C1 removed M01, M03–M06 and M10–M12;
    // Round 3C2 removed M13–M16; Round 3C3 removed ten payments findings;
    // Round 3C4 removed ten privilege-boundary gaps while M32-M33 remain
    // explicit scanner-proof limitations; Round 3C5 removes one public-demo
    // and eleven routing-lock identity gaps. Keep every remaining finding
    // count-pinned; recognition alone never makes SQL safe.
    const broaderMutations = unmatched.filter(
      (finding) => finding.kind === "mutation-before-identity-verification",
    );
    const mutationBreakdown = Object.fromEntries(
      [...new Set(broaderMutations.map((finding) => finding.file))].sort().map((file) => [
        file,
        broaderMutations.filter((finding) => finding.file === file).length,
      ]),
    );
    assert.equal(broaderMutations.length, 6, "retain the six scanner-proof mutation findings");
    assert.equal(unmatched.length, 8, "retain six mutations plus two deferred dynamic-SQL findings");
    assert.deepEqual(mutationBreakdown, {
      "anchor-confirmation-boundary.test.ts": 4,
      "privilege-boundary.test.ts": 2,
    }, "retain the six scanner-proof mutation findings by suite");
  });

  test("every scanner exception is narrow, justified, and still matches a live finding", () => {
    assert.ok(SCANNER_EXCEPTIONS.length > 0);
    const entryKeys = new Set(
      SCANNER_EXCEPTIONS.map((e) => `${e.file}::${e.snippet}`),
    );
    const matched = new Set<string>();
    for (const file of scannerUniverse) {
      const all = scanBootstrapCoverage(read(file), {
        file,
        roleConstants: ROLE_CONSTANTS,
        moduleSources: SCANNER_MODULE_SOURCES,
      });
      for (const finding of all) {
        for (const entry of SCANNER_EXCEPTIONS) {
          if (
            entry.file === file &&
            finding.snippet.includes(entry.snippet)
          ) {
            matched.add(`${entry.file}::${entry.snippet}`);
          }
        }
      }
    }
    const stale = [...entryKeys].filter((k) => !matched.has(k));
    assert.deepEqual(
      stale,
      [],
      "stale scanner exceptions must be deleted once the protection lands",
    );
    for (const entry of SCANNER_EXCEPTIONS) {
      assert.ok(
        entry.file.endsWith(".test.ts"),
        `exception file must be a test suite (${entry.file})`,
      );
      assert.ok(
        entry.snippet.length > 10 && entry.snippet !== "*",
        `exception snippet must be the exact construction (${entry.file})`,
      );
      assert.ok(
        entry.reason.length > 40,
        `exception must carry a real reason (${entry.file})`,
      );
      assert.ok(
        !/everything|all suites|any/i.test(entry.reason),
        `exception reason must not be a blanket exemption (${entry.reason})`,
      );
      // The recorded rationale must exist at the cited site too.
      const src = read(entry.file);
      const normalized = entry.snippet.replace(/\s+/g, " ");
      const srcNormalized = src.replace(/\s+/g, " ");
      assert.ok(
        srcNormalized.includes(normalized),
        `${entry.file}: exception snippet no longer appears verbatim in ` +
          "the source (update or delete the entry)",
      );
    }
  });

  test("every non-exempt bootstrap suite gates the URL before any connection", () => {
    for (const file of bootstrapFiles) {
      if (file === EXEMPT_POLICY_SUITE) continue;
      assert.match(
        read(file),
        /assertDisposableBootstrapTarget\(/,
        `${file} must gate PONTE_BOOTSTRAP_DATABASE_URL with ` +
          "assertDisposableBootstrapTarget() before creating a pool/client",
      );
    }
  });

  test("every non-exempt bootstrap suite verifies server identity before mutations", () => {
    for (const file of bootstrapFiles) {
      if (file === EXEMPT_POLICY_SUITE) continue;
      assert.match(
        read(file),
        /verifyDisposableBootstrapServer\(|verifyDerivedDisposableDatabase\(/,
        `${file} must verify server identity before bootstrap-server ` +
          "mutations",
      );
    }
  });

  test("every bootstrap suite uses a guarded factory", () => {
    for (const file of bootstrapFiles) {
      if (file === EXEMPT_POLICY_SUITE) continue;
      assert.match(
        read(file),
        /guardedBootstrapPool\(|guardedBootstrapClient\(|guardedDerivedBootstrapPool\(|guardedDerivedBootstrapClient\(/,
        `${file} must construct bootstrap connections through ` +
          "the guarded factories",
      );
    }
  });

  test("no suite wires a raw pool/client straight to the bootstrap URL", () => {
    for (const file of bootstrapFiles) {
      if (file === EXEMPT_POLICY_SUITE) continue;
      const flagged = rawBootstrapConstructions(read(file));
      assert.deepEqual(
        flagged,
        [],
        `${file}: raw bootstrap connections bypass the guarded factory ` +
          `(${flagged.join("; ")})`,
      );
    }
  });

  test("phase2-owner-contexts verifies identity before startup cleanup and ponte_p2_% drops", () => {
    const src = read("phase2-owner-contexts.test.ts");
    const firstVerify = src.indexOf("await verifyBootstrap();");
    // The real cleanup statement, not a prose mention in a comment.
    const startupCleanup = src.indexOf("LIKE 'ponte_p2_%'");
    assert.ok(firstVerify >= 0, "startup verification must exist");
    assert.ok(startupCleanup >= 0, "startup cleanup marker must exist");
    assert.ok(
      firstVerify < startupCleanup,
      "verifyDisposableBootstrapServer must run before the startup " +
        "ponte_p2_% cleanup, not after it",
    );
    // Teardown/cleanup paths carry verifies too (DROP ROLE, REVOKE, DROP DATABASE).
    assert.ok(
      (src.match(/await verifyBootstrap\(\);/g) ?? []).length >= 10,
      "per-mutation verifies expected across freshDatabase/dropDatabase/after()",
    );
  });

  test("the administrative identity uses the independent test-admin policy, never a URL-derived role or the bootstrap gate", () => {
    const src = read("evidence-outbox-audit-privileges.test.ts");
    const code = stripLineComments(src);
    assert.match(
      code,
      /assertDisposableTestAdminTarget\(/,
      "PONTE_TEST_ADMIN_DATABASE_URL must be gated by the independent " +
        "test-admin target policy before any client exists",
    );
    assert.match(
      code,
      /guardedTestAdminClient\(/,
      "test-admin clients must be constructed through the guarded factory",
    );
    assert.match(
      code,
      /expectedRole: TEST_ADMIN_ROLE/,
      "the expected role must be the explicit ponte_migrator literal, " +
        "never derived from the environment-provided URL",
    );
    assert.ok(
      !/new URL\(adminUrl\)\.username/.test(code),
      "a role derived from the same URL being checked is not an " +
        "independent expected identity",
    );
    assert.ok(
      !/assertDisposableBootstrapTarget\(\s*adminUrl/.test(code),
      "PONTE_TEST_ADMIN_DATABASE_URL must never enter the bootstrap " +
        "profile gate (its role would be rejected by design)",
    );
    assert.match(
      code,
      /guardedBootstrapPool\(bootstrap\)/,
      "the suite's inline bootstrap pools must use the guarded factory",
    );
    // The two variables stay distinct: the bootstrap gate appears only for
    // the suite's bootstrap pools, the test-admin gate only for adminUrl.
    assert.ok(
      code.includes("assertDisposableBootstrapTarget(bootstrap)"),
      "bootstrap pools keep the bootstrap gate",
    );
  });

  test("phase2-owner-contexts protects its derived disposable-database connection with the derived policy", () => {
    const src = read("phase2-owner-contexts.test.ts");
    const code = stripLineComments(src);
    assert.match(
      code,
      /guardedDerivedBootstrapPool\(/,
      "the derived fresh-database pool must be constructed through the " +
        "derived-disposable-database policy",
    );
    assert.match(
      code,
      /verifyDerivedDisposableDatabase\(/,
      "the derived connection must verify server identity on the actual " +
        "connection before its first mutation",
    );
    assert.match(
      code,
      /databasePrefix: "ponte_p2_"/,
      "the derived-database prefix must be pinned to the suite's " +
        "ponte_p2_ test prefix",
    );
    assert.ok(
      !rawBootstrapConstructions(code).length,
      "no raw bootstrap construction may remain in phase2-owner-contexts " +
        `(${rawBootstrapConstructions(code).join("; ")})`,
    );
  });

  test("the isolated rewrap-auth cluster requires its own exact-address variable", () => {
    const src = read("rewrap-worker-auth.test.ts");
    assert.match(
      src,
      /PONTE_CI_ISOLATED_POSTGRES_SERVER_ADDR/,
      "the isolated cluster (host port 5433) needs its own discovered " +
        "address variable",
    );
    assert.ok(
      !src.includes('"PONTE_CI_POSTGRES_SERVER_ADDR"'),
      "the main service's discovered address must never be accepted as " +
        "proof of the isolated cluster",
    );
    assert.match(src, /assertDisposableBootstrapTarget\(/);
    assert.match(src, /guardedBootstrapPool\(/);
    assert.match(src, /addressVariable: ISOLATED_CI_ADDRESS_VARIABLE/);
    // The suite is the only reader of the isolated variable (this
    // inventory mentions it in prose only and is excluded from `files`).
    const readers = files.filter((f) =>
      read(f).includes("PONTE_ISOLATED_REWRAP_AUTH_DATABASE_URL"),
    );
    assert.deepEqual(readers, ["rewrap-worker-auth.test.ts"]);
  });

  test("the workflow discovers and exports an exact address for both services", () => {
    const workflow = readFileSync(
      join(REPO_ROOT, ".github", "workflows", "frontend.yml"),
      "utf8",
    );
    assert.ok(
      workflow.includes("PONTE_CI_POSTGRES_SERVER_ADDR"),
      "workflow must export the main service's discovered address",
    );
    assert.ok(
      workflow.includes("PONTE_CI_ISOLATED_POSTGRES_SERVER_ADDR"),
      "workflow must export the isolated service's discovered address",
    );
    assert.ok(
      workflow.includes("ipaddress.IPv4Address"),
      "workflow discovery must validate a single IPv4 address",
    );
    assert.ok(
      workflow.includes("PONTE_ISOLATED_REWRAP_AUTH_DATABASE_URL"),
      "workflow must provide the isolated cluster URL",
    );
  });
});
