import assert from "node:assert/strict";
import { test } from "node:test";
import {
  EVIDENCE_ANCHORED_TOPIC,
  type ExpectedAnchorCommitment,
} from "../../src/server/evidence/anchor-verification";
import { confirmVerifiedAnchor } from "../../src/server/evidence/anchor-confirmation";
import type { AnchorConfirmationStore } from "../../src/server/evidence/confirmation-store";
import * as authorizationModule from "../../src/server/evidence/trusted-authorization";
import {
  evaluateAnchorPolicy,
  isTrustedAnchorVerification,
  rebindTrustedResult,
  runTrustedVerification,
  type SyntheticAcquisition,
} from "../../src/server/evidence/trusted-authorization";
import {
  isBrandedReaderConfig,
  resolveTrustedReaderConfig,
} from "../../src/server/evidence/trusted-reader-config";
import { REGISTRY_FIXTURE } from "./helpers/operator-reader-harness";
import { hex32 } from "./helpers/mock-rpc-server";
import { issueTestConfig } from "./helpers/test-config-bridge";
import {
  createTestReader,
  harnessConfigInput,
} from "./helpers/test-reader-factory";

/**
 * Security regression tests for the policy/acquisition split (review finding M-3,
 * Option A). They assert four properties:
 *
 * 1. the pure evaluator refuses malformed synthetic input and issues no authority;
 * 2. a policy result cannot pass confirmation authorization;
 * 3. test-scoped observations and test readers cannot become production authority;
 * 4. the export surface of the authorization module contains no issuer.
 */

const CHAIN_ID = REGISTRY_FIXTURE.chainId;
const REGISTRY = REGISTRY_FIXTURE.registryAddress;
const ATTESTOR = REGISTRY_FIXTURE.initialAttestor;
const RUNTIME_HASH = REGISTRY_FIXTURE.runtimeBytecodeHash;
const TX_HASH = hex32("boundary-transaction");
const BLOCK_HASH = hex32("boundary-block");
const EVIDENCE_ID = hex32("boundary-evidence");
const PAYLOAD_HASH = hex32("boundary-payload");
const PREVIOUS_HASH = `0x${"00".repeat(32)}`;
const RECEIPT_BLOCK = 12345678;

const EXPECTED: ExpectedAnchorCommitment = {
  chainId: CHAIN_ID,
  registryAddress: REGISTRY,
  evidenceId: EVIDENCE_ID,
  payloadHash: PAYLOAD_HASH,
  evidenceKind: 1,
  sequence: "1",
  previousPayloadHash: PREVIOUS_HASH,
};

function synthetic(): SyntheticAcquisition {
  return {
    transactionHash: TX_HASH,
    registryAddress: REGISTRY,
    runtimeBytecodeHash: RUNTIME_HASH,
    finality: {
      level: "finalized",
      finalizedBlockNumber: String(RECEIPT_BLOCK + 50),
      finalizedBlockHash: hex32("boundary-finalized"),
      receiptBlockHash: BLOCK_HASH,
      receiptBlockNumber: String(RECEIPT_BLOCK),
    },
    observation: {
      chainId: CHAIN_ID,
      transactionHash: TX_HASH,
      transactionFrom: ATTESTOR,
      transactionTo: REGISTRY,
      receipt: {
        transactionHash: TX_HASH,
        status: "success",
        from: ATTESTOR,
        to: REGISTRY,
        blockNumber: String(RECEIPT_BLOCK),
        blockHash: BLOCK_HASH,
        logs: [
          {
            address: REGISTRY,
            topics: [
              EVIDENCE_ANCHORED_TOPIC,
              EVIDENCE_ID,
              PAYLOAD_HASH,
              `0x${"00".repeat(12)}${ATTESTOR.slice(2).toLowerCase()}`,
            ],
            data: `0x${"0".repeat(63)}1${"0".repeat(63)}1${PREVIOUS_HASH.slice(2)}`,
          },
        ],
      },
      registryIdentity: "verified",
    },
  };
}

// --------------------------------------------- 1. pure evaluator, malformed input

test("the pure evaluator refuses malformed synthetic input without throwing", () => {
  const mutations: Array<[string, (input: SyntheticAcquisition) => unknown]> = [
    ["a non-object", () => "acquisition"],
    ["an array", () => []],
    ["a short transaction hash", (i) => ({ ...i, transactionHash: "0x1234" })],
    [
      "a zero transaction hash",
      (i) => ({ ...i, transactionHash: `0x${"0".repeat(64)}` }),
    ],
    [
      "an uppercase registry",
      (i) => ({
        ...i,
        registryAddress: REGISTRY.toUpperCase().replace("0X", "0x"),
      }),
    ],
    [
      "a zero registry",
      (i) => ({ ...i, registryAddress: `0x${"0".repeat(40)}` }),
    ],
    [
      "a zero runtime hash",
      (i) => ({ ...i, runtimeBytecodeHash: `0x${"0".repeat(64)}` }),
    ],
    [
      "a non-finalized level",
      (i) => ({ ...i, finality: { ...i.finality, level: "latest" } }),
    ],
    [
      "a decimal with a leading zero",
      (i) => ({
        ...i,
        finality: { ...i.finality, finalizedBlockNumber: "007" },
      }),
    ],
    [
      "a non-numeric block",
      (i) => ({ ...i, finality: { ...i.finality, receiptBlockNumber: "abc" } }),
    ],
    [
      "a bad finalized hash",
      (i) => ({
        ...i,
        finality: { ...i.finality, finalizedBlockHash: "0x12" },
      }),
    ],
    ["a missing observation", (i) => ({ ...i, observation: null })],
  ];
  for (const [label, mutate] of mutations) {
    const input = mutate(synthetic()) as SyntheticAcquisition;
    const evaluation = evaluateAnchorPolicy(EXPECTED, input);
    assert.equal(evaluation.ok, false, `${label} must refuse`);
    assert.equal(evaluation.authority, "none", label);
    assert.equal(isTrustedAnchorVerification(evaluation), false, label);
  }
});

test("a transaction mismatch between request and receipt is refused by the pure evaluator", () => {
  const input = synthetic();
  const other = hex32("boundary-other");
  const evaluation = evaluateAnchorPolicy(EXPECTED, {
    ...input,
    observation: {
      ...input.observation,
      receipt: { ...input.observation.receipt!, transactionHash: other },
    },
  });
  assert.equal(evaluation.ok, false);
  if (evaluation.ok) return;
  assert.equal(evaluation.failure, "TRANSACTION_MISMATCH");
});

test("a commitment mismatch is refused by the pure evaluator with its reason", () => {
  const evaluation = evaluateAnchorPolicy(
    { ...EXPECTED, payloadHash: hex32("some-other-payload") },
    synthetic(),
  );
  assert.equal(evaluation.ok, false);
  if (evaluation.ok) return;
  assert.equal(evaluation.failure, "EVALUATION_REJECTED");
  assert.ok(evaluation.evaluationFailure);
});

// ------------------------------------------- 2. policy results cannot authorize

test("a policy result cannot pass confirmation authorization", async () => {
  const evaluation = evaluateAnchorPolicy(EXPECTED, synthetic());
  assert.equal(evaluation.ok, true, "the synthetic observation is coherent");

  // The store is never reached, because the provenance gate runs first. A store that
  // throws on any access proves that no database work happens for a policy result.
  const trapStore = new Proxy(
    {},
    {
      get() {
        throw new Error("the confirmation store must not be touched");
      },
    },
  ) as AnchorConfirmationStore;
  const outcome = await confirmVerifiedAnchor(
    trapStore,
    {} as never,
    evaluation as never,
    new Date("2026-12-30T00:00:00Z"),
  );
  assert.deepEqual(outcome, {
    confirmed: false,
    failure: "TRUSTED_PROVENANCE_REQUIRED",
  });
});

test("no transformation of a policy result yields an authorization result", () => {
  const evaluation = evaluateAnchorPolicy(EXPECTED, synthetic());
  assert.equal(evaluation.ok, true);
  if (!evaluation.ok) return;
  const forgeries: unknown[] = [
    { ...evaluation, verified: true, status: "verified" },
    { ...evaluation, ok: true, result: evaluation },
    structuredClone(evaluation),
    JSON.parse(JSON.stringify(evaluation)),
    Object.assign(Object.create(null), evaluation),
  ];
  for (const forged of forgeries) {
    assert.equal(isTrustedAnchorVerification(forged), false);
    assert.equal(rebindTrustedResult(forged as never), null);
  }
});

// ----------------------------------------- 3. test capabilities stay test-scoped

test("a test-scoped observation source cannot issue production authority", async () => {
  // A test reader is built from a test-scoped configuration. Its observations may be
  // perfectly coherent, but the pipeline refuses the reader before any work is done.
  const reader = createTestReader({
    rpcUrl: "http://127.0.0.1:8545",
    registryAddress: REGISTRY,
    runtimeBytecodeHash: RUNTIME_HASH,
    administrator: REGISTRY_FIXTURE.administrator,
    initialAttestor: ATTESTOR,
  });
  const outcome = await runTrustedVerification(reader, EXPECTED, TX_HASH);
  assert.deepEqual(
    outcome.ok ? "authorized" : outcome.failure,
    "READER_NOT_TRUSTED",
  );
  // A coherent synthetic observation through the pure path is still non-authoritative.
  assert.equal(
    isTrustedAnchorVerification(evaluateAnchorPolicy(EXPECTED, synthetic())),
    false,
  );
});

test("a test-scoped configuration cannot be converted into a production configuration", () => {
  const input = harnessConfigInput({
    rpcUrl: "http://127.0.0.1:8545",
    registryAddress: REGISTRY,
    runtimeBytecodeHash: RUNTIME_HASH,
    administrator: REGISTRY_FIXTURE.administrator,
    initialAttestor: ATTESTOR,
  });
  const scoped = issueTestConfig(input);
  assert.equal(scoped.ok, true);
  if (!scoped.ok) return;
  assert.equal(scoped.config.testOnly, true);
  // Copying or re-issuing a test configuration never yields a production brand.
  assert.equal(isBrandedReaderConfig({ ...scoped.config }), false);
  assert.equal(
    isBrandedReaderConfig(JSON.parse(JSON.stringify(scoped.config))),
    false,
  );
  // The test issuer cannot be asked for operator scope.
  assert.equal(issueTestConfig({ ...input, testOnly: false }).ok, false);
  // And the production resolver takes no input, so nothing can hand it a test brand.
  assert.equal(resolveTrustedReaderConfig.length, 0);
  assert.equal(resolveTrustedReaderConfig().ok, false);
});

// ------------------------------------------------ 4. export surface has no issuer

test("the authorization module exports no issuer, seal or registration function", () => {
  assert.deepEqual(Object.keys(authorizationModule).sort(), [
    "evaluateAnchorPolicy",
    "isTrustedAnchorVerification",
    "isTrustedObservedAnchor",
    "rebindTrustedResult",
    "runTrustedVerification",
  ]);
  for (const name of Object.keys(authorizationModule)) {
    assert.ok(
      !/issue|mint|register|create|seal(?!ed)/i.test(name) ||
        name === "isTrustedObservedAnchor",
      `unexpected issuer-like export: ${name}`,
    );
  }
});
