import assert from "node:assert/strict";
import { test } from "node:test";
import registryApprovalRecord from "../../contracts/ponte-registry-p1-approval.json";
import registryBuildIdentity from "../../contracts/ponte-registry-build-identity.json";
import registryDeploymentManifest from "../../contracts/ponte-registry-deployment-manifest.json";
import * as approvalModule from "../../src/server/evidence/registry-approval";
import {
  canonicalJson,
  committedRegistryApprovalGate,
  evaluateRegistryApproval,
  sha256Canonical,
  SUPPORTED_AUTHENTICATION_METHODS,
} from "../../src/server/evidence/registry-approval";
import { resolveTrustedReaderConfig } from "../../src/server/evidence/trusted-reader-config";

/**
 * Tests for the P1 registry approval gate (review finding M-3).
 *
 * Every refusal is produced by `evaluateRegistryApproval`, which takes its inputs
 * explicitly, so the synthetic records here are evaluated without any configuration
 * change. The production gate is then checked against the committed, pending record.
 */

const ARTIFACTS = {
  manifest: registryDeploymentManifest,
  buildIdentity: registryBuildIdentity,
};

const COMMIT = "3ee4da962517f7c6b5f6d8da68bf23fd25317bff";
const MANIFEST_HASH = sha256Canonical(registryDeploymentManifest);
const BUILD_HASH = sha256Canonical(registryBuildIdentity);

function record(decision: "pending" | "rejected" | "approved" = "pending") {
  const base = {
    recordVersion: 1,
    reviewedCommit: COMMIT,
    fingerprints: {
      algorithm: "sha256",
      canonicalization: "sorted-keys-json-v1",
      deploymentManifest: MANIFEST_HASH,
      buildIdentity: BUILD_HASH,
    },
  };
  if (decision === "pending") {
    return {
      ...base,
      review: {
        decision,
        reviewer: null,
        decidedAt: null,
        approvalReference: null,
        authentication: null,
      },
    };
  }
  return {
    ...base,
    review: {
      decision,
      reviewer: {
        displayName: "Example Independent Reviewer",
        organisation: "Example Organisation",
        independenceDeclaration: "Not involved in authoring this change.",
      },
      decidedAt: "2026-12-30T09:00:00Z",
      approvalReference:
        "https://github.com/example/ponte/pull/1#pullrequestreview-1",
      authentication:
        decision === "approved"
          ? { method: "ed25519", keyId: "reviewer-key-1", signature: "AAAA" }
          : null,
    },
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function failureOf(value: unknown): string | null {
  const result = evaluateRegistryApproval(value, ARTIFACTS);
  return result.ok ? null : result.failure;
}

// ----------------------------------------------------- committed production gate

test("the committed approval record is pending and binds the committed artifacts", () => {
  assert.equal(registryApprovalRecord.reviewedCommit, COMMIT);
  assert.equal(registryApprovalRecord.review.decision, "pending");
  assert.equal(registryApprovalRecord.review.reviewer, null);
  assert.equal(registryApprovalRecord.review.authentication, null);
  // The stored fingerprints are recomputed here from the committed artifacts, so a
  // manifest or build-identity change without a record update fails this test.
  assert.equal(
    registryApprovalRecord.fingerprints.deploymentManifest,
    MANIFEST_HASH,
  );
  assert.equal(registryApprovalRecord.fingerprints.buildIdentity, BUILD_HASH);
});

test("the production gate refuses with CONFIG_APPROVAL_PENDING", () => {
  assert.deepEqual(committedRegistryApprovalGate(), {
    ok: false,
    failure: "CONFIG_APPROVAL_PENDING",
  });
});

test("the production reader configuration refuses while the gate refuses", () => {
  const resolved = resolveTrustedReaderConfig();
  assert.deepEqual(resolved, { ok: false, failure: "CONFIG_APPROVAL_PENDING" });
});

// ------------------------------------------------------------ refusal states

test("a missing approval record refuses production authority", () => {
  assert.equal(failureOf(undefined), "CONFIG_APPROVAL_MISSING");
  assert.equal(failureOf(null), "CONFIG_APPROVAL_MISSING");
});

test("a pending approval refuses production authority", () => {
  assert.equal(failureOf(record("pending")), "CONFIG_APPROVAL_PENDING");
});

test("a rejected approval refuses production authority", () => {
  assert.equal(failureOf(record("rejected")), "CONFIG_APPROVAL_REJECTED");
});

test("an approved record refuses while no authentication method is supported", () => {
  // The full approval shape, with a method name, is still refused: the method has no
  // verifier, so the approval is not authenticated.
  assert.equal(
    failureOf(record("approved")),
    "CONFIG_APPROVAL_UNAUTHENTICATED",
  );
  const unsigned = record("approved");
  unsigned.review.authentication = null as never;
  assert.equal(failureOf(unsigned), "CONFIG_APPROVAL_MALFORMED");
  const selfAsserted = record("approved");
  selfAsserted.review.authentication = {
    method: "self-asserted",
    keyId: "none",
    signature: "reviewer approved",
  } as never;
  assert.equal(failureOf(selfAsserted), "CONFIG_APPROVAL_UNAUTHENTICATED");
});

test("no supported authentication method exists, so no approval can succeed", () => {
  // This pins the permanent refusal state. Adding a method is a deliberate change to
  // the trust model, and this test must be updated with it.
  assert.deepEqual([...SUPPORTED_AUTHENTICATION_METHODS], []);
});

test("every approved shape is refused, whatever its authentication block says", () => {
  for (const method of ["ed25519", "ecdsa-p256", "gpg", "sigstore", "none"]) {
    const approved = record("approved");
    approved.review.authentication = {
      method,
      keyId: "reviewer-key-1",
      signature: "AAAA",
    } as never;
    const result = evaluateRegistryApproval(approved, ARTIFACTS);
    assert.equal(result.ok, false, `method ${method} must refuse`);
  }
});

// ------------------------------------------------------- fingerprint binding

test("a manifest fingerprint mismatch refuses, even for a pending record", () => {
  const tampered = clone(record("pending"));
  tampered.fingerprints.deploymentManifest = "0".repeat(64);
  assert.equal(failureOf(tampered), "CONFIG_APPROVAL_FINGERPRINT_MISMATCH");
});

test("a build-identity fingerprint mismatch refuses, even for an approved record", () => {
  const tampered = clone(record("approved"));
  tampered.fingerprints.buildIdentity = "1".repeat(64);
  assert.equal(failureOf(tampered), "CONFIG_APPROVAL_FINGERPRINT_MISMATCH");
});

test("a fingerprint is checked before the decision, so a stale approval cannot be read", () => {
  const stale = clone(record("rejected"));
  stale.fingerprints.deploymentManifest = "2".repeat(64);
  assert.equal(failureOf(stale), "CONFIG_APPROVAL_FINGERPRINT_MISMATCH");
});

test("a change to the artifacts changes the fingerprint the record must match", () => {
  const changed = sha256Canonical({
    ...registryDeploymentManifest,
    chainId: "1",
  });
  assert.notEqual(changed, MANIFEST_HASH);
  const result = evaluateRegistryApproval(record("pending"), {
    manifest: { ...registryDeploymentManifest, chainId: "1" },
    buildIdentity: registryBuildIdentity,
  });
  assert.deepEqual(result, {
    ok: false,
    failure: "CONFIG_APPROVAL_FINGERPRINT_MISMATCH",
  });
});

// --------------------------------------------------------- malformed records

test("malformed approval records refuse as CONFIG_APPROVAL_MALFORMED", () => {
  const mutations: Array<
    [string, (value: ReturnType<typeof record>) => unknown]
  > = [
    ["a string", () => "approved"],
    ["an array", () => []],
    ["an extra top-level key", (v) => ({ ...v, approvedBy: "someone" })],
    ["a missing review block", (v) => ({ ...v, review: undefined })],
    ["recordVersion 2", (v) => ({ ...v, recordVersion: 2 })],
    ["a short commit", (v) => ({ ...v, reviewedCommit: COMMIT.slice(1) })],
    [
      "an uppercase commit",
      (v) => ({ ...v, reviewedCommit: COMMIT.toUpperCase() }),
    ],
    [
      "a sha512 algorithm",
      (v) => ({
        ...v,
        fingerprints: { ...v.fingerprints, algorithm: "sha512" },
      }),
    ],
    [
      "a different canonicalization",
      (v) => ({
        ...v,
        fingerprints: { ...v.fingerprints, canonicalization: "raw-bytes" },
      }),
    ],
    [
      "an uppercase fingerprint",
      (v) => ({
        ...v,
        fingerprints: {
          ...v.fingerprints,
          deploymentManifest: MANIFEST_HASH.toUpperCase(),
        },
      }),
    ],
    [
      "a short build fingerprint",
      (v) => ({
        ...v,
        fingerprints: { ...v.fingerprints, buildIdentity: "ab" },
      }),
    ],
    [
      "an unknown decision",
      (v) => ({ ...v, review: { ...v.review, decision: "maybe" } }),
    ],
    [
      "a pending record carrying a reviewer",
      (v) => ({
        ...v,
        review: {
          ...v.review,
          reviewer: {
            displayName: "x",
            organisation: "y",
            independenceDeclaration: "z",
          },
        },
      }),
    ],
    [
      "a rejection without a reviewer",
      (v) => ({
        ...v,
        review: {
          decision: "rejected",
          reviewer: null,
          decidedAt: "2026-12-30T09:00:00Z",
          approvalReference: "https://example.com/r",
          authentication: null,
        },
      }),
    ],
    [
      "an approval without a timestamp",
      () => {
        const approved = record("approved");
        return { ...approved, review: { ...approved.review, decidedAt: null } };
      },
    ],
    [
      "a timestamp with a numeric offset",
      () => {
        const approved = record("approved");
        return {
          ...approved,
          review: {
            ...approved.review,
            decidedAt: "2026-12-30T09:00:00+01:00",
          },
        };
      },
    ],
    [
      "an impossible timestamp",
      () => {
        const approved = record("approved");
        return {
          ...approved,
          review: { ...approved.review, decidedAt: "2026-13-40T09:00:00Z" },
        };
      },
    ],
    [
      "an approval reference over http",
      () => {
        const approved = record("approved");
        return {
          ...approved,
          review: {
            ...approved.review,
            approvalReference: "http://example.com/r",
          },
        };
      },
    ],
    [
      "an approval reference with credentials",
      () => {
        const approved = record("approved");
        return {
          ...approved,
          review: {
            ...approved.review,
            approvalReference: "https://user:pw@example.com/r",
          },
        };
      },
    ],
    [
      "a reviewer with an extra key",
      () => {
        const approved = record("approved");
        return {
          ...approved,
          review: {
            ...approved.review,
            reviewer: { ...approved.review.reviewer, role: "admin" },
          },
        };
      },
    ],
    [
      "a blank reviewer name",
      () => {
        const approved = record("approved");
        return {
          ...approved,
          review: {
            ...approved.review,
            reviewer: { ...approved.review.reviewer, displayName: "   " },
          },
        };
      },
    ],
    [
      "an authentication block with an extra key",
      () => {
        const approved = record("approved");
        return {
          ...approved,
          review: {
            ...approved.review,
            authentication: {
              method: "ed25519",
              keyId: "k",
              signature: "s",
              algorithm: "x",
            },
          },
        };
      },
    ],
  ];
  for (const [label, mutate] of mutations) {
    const value = mutate(clone(record("pending")));
    const result = evaluateRegistryApproval(clone(value), ARTIFACTS);
    assert.equal(result.ok, false, `${label} must refuse`);
    if (result.ok) continue;
    assert.equal(result.failure, "CONFIG_APPROVAL_MALFORMED", label);
  }
});

// ------------------------------------------------------- canonical fingerprints

test("canonical JSON ignores key order and whitespace, and rejects non-JSON values", () => {
  assert.equal(
    canonicalJson({ b: 1, a: [true, null, "x"] }),
    '{"a":[true,null,"x"],"b":1}',
  );
  assert.equal(
    sha256Canonical({ b: 1, a: 2 }),
    sha256Canonical({ a: 2, b: 1 }),
  );
  assert.throws(() => canonicalJson({ n: Number.NaN }));
  assert.throws(() => canonicalJson({ u: undefined }));
});

test("the approval module exports only the gate, its validator and fingerprint helpers", () => {
  // Pins the export surface. A new export that issues configuration or a reader would
  // have to change this list, which is reviewed on its own.
  assert.deepEqual(Object.keys(approvalModule).sort(), [
    "APPROVAL_RECORD_VERSION",
    "FINGERPRINT_ALGORITHM",
    "FINGERPRINT_CANONICALIZATION",
    "SUPPORTED_AUTHENTICATION_METHODS",
    "canonicalJson",
    "committedRegistryApprovalGate",
    "evaluateRegistryApproval",
    "sha256Canonical",
  ]);
});

// ---------------------------------------------------------------------------
// Bypass regressions. No environment variable, process argument or test flag may open
// the production gate. These are behavioural and static checks; they exist so that a
// future "convenience" switch fails review and CI rather than reaching production.
// ---------------------------------------------------------------------------

/** Names that a bypass could plausibly use. Each is set in turn to an approving value. */
const BYPASS_ENVIRONMENT_CANDIDATES = [
  "PONTE_P1_APPROVED",
  "PONTE_P1_APPROVAL",
  "PONTE_REGISTRY_APPROVAL",
  "PONTE_REGISTRY_APPROVED",
  "PONTE_APPROVAL_OVERRIDE",
  "PONTE_SKIP_APPROVAL",
  "PONTE_SKIP_P1_APPROVAL",
  "PONTE_APPROVAL_RECORD_PATH",
  "PONTE_TRUSTED_READER_CONFIG",
  "PONTE_OPERATOR_RPC_URL",
  "PONTE_TEST_DATABASE",
  "PONTE_LOCAL_EVIDENCE_TEST_PROVIDER",
  "PONTE_LOCAL_EVIDENCE_TEST_REGISTRY_ADDRESS",
  "PONTE_DEV_AUTH",
  "GITHUB_ACTIONS",
  "P1_APPROVAL_SKIP",
] as const;

test("no environment variable can open the production gate", () => {
  const saved = new Map<string, string | undefined>();
  for (const name of BYPASS_ENVIRONMENT_CANDIDATES) {
    saved.set(name, process.env[name]);
    process.env[name] = "approved";
  }
  try {
    const gate = committedRegistryApprovalGate();
    assert.equal(gate.ok, false);
    assert.equal(gate.failure, "CONFIG_APPROVAL_PENDING");
    const config = resolveTrustedReaderConfig();
    assert.equal(config.ok, false);
    assert.equal(config.failure, "CONFIG_APPROVAL_PENDING");
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("no process argument can open the production gate", () => {
  const savedArgv = process.argv;
  process.argv = [
    ...savedArgv,
    "--approve",
    "--p1-approved",
    "--skip-approval",
    "--approval-record=approved",
  ];
  try {
    assert.equal(committedRegistryApprovalGate().ok, false);
    assert.equal(resolveTrustedReaderConfig().ok, false);
  } finally {
    process.argv = savedArgv;
  }
});

test("the gate and the reader-configuration resolver read no environment or argv", async () => {
  // Static check on the code, with comments removed. Comments may mention these names;
  // executable code may not read them.
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const stripComments = (source: string) =>
    source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  for (const file of [
    "src/server/evidence/registry-approval.ts",
    "src/server/evidence/trusted-reader-config.ts",
  ]) {
    const code = stripComments(readFileSync(join(process.cwd(), file), "utf8"));
    assert.equal(/process\.env\b/.test(code), false, `${file} reads process.env`);
    assert.equal(/process\.argv\b/.test(code), false, `${file} reads process.argv`);
    assert.equal(/import\.meta\b/.test(code), false, `${file} reads import.meta`);
  }
});
