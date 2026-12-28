import assert from "node:assert/strict";
import { test } from "node:test";
import { getAddress, toBeHex, zeroPadValue } from "ethers";
import {
  EVIDENCE_ANCHORED_TOPIC,
  evaluateAnchorObservation,
  isAnchorEvaluationProof,
  type ChainObservation,
  type ExpectedAnchorCommitment,
} from "../../src/server/evidence/anchor-verification";
import {
  evaluateAnchorPolicy,
  isTrustedAnchorVerification,
  isTrustedObservedAnchor,
  rebindTrustedResult,
  runTrustedVerification,
  type PolicyEvaluation,
  type SyntheticAcquisition,
} from "../../src/server/evidence/trusted-authorization";
import { REGISTRY_FIXTURE } from "./helpers/operator-reader-harness";
import { hex32 } from "./helpers/mock-rpc-server";
import { resolveTrustedEvidenceReader } from "../../src/server/evidence/chain-reader-runtime";
import { createTestReader } from "./helpers/test-reader-factory";

/**
 * Trusted-authorization policy tests (remediation of review finding M-3, Option A).
 *
 * Before this revision the eleven tests in this file obtained a genuine authorization
 * result through the production reader. The P1 approval gate now refuses that reader,
 * so the positive-path checks run through `evaluateAnchorPolicy`, the pure evaluator,
 * over synthetic chain-shaped observations. Those results are non-authoritative and the
 * tests assert that. Assertions that need a genuine `TrustedAnchorVerification` are
 * documented in `docs/PHASE2C2A_TRUSTED_ARBITRUM_READER.md` and are not reproduced here
 * with any test-only authority.
 */

const CHAIN_ID = Number(REGISTRY_FIXTURE.chainId);
const REGISTRY = REGISTRY_FIXTURE.registryAddress;
const ADMIN = REGISTRY_FIXTURE.administrator;
const ATTESTOR = REGISTRY_FIXTURE.initialAttestor;
const RUNTIME_HASH = REGISTRY_FIXTURE.runtimeBytecodeHash;
const TX_HASH = hex32("adv-transaction");
const OTHER_TX = hex32("adv-other-transaction");
const BLOCK_HASH = hex32("adv-block");
const EVIDENCE_ID = hex32("adv-evidence");
const PAYLOAD_HASH = hex32("adv-payload");
const PREVIOUS_HASH = `0x${"00".repeat(32)}`;
const RECEIPT_BLOCK = 12345678;

const EXPECTED: ExpectedAnchorCommitment = {
  chainId: String(CHAIN_ID),
  registryAddress: REGISTRY,
  evidenceId: EVIDENCE_ID,
  payloadHash: PAYLOAD_HASH,
  evidenceKind: 1,
  sequence: "1",
  previousPayloadHash: PREVIOUS_HASH,
};

function anchorLog(overrides: { evidenceId?: string; attestor?: string } = {}) {
  return {
    address: REGISTRY,
    topics: [
      EVIDENCE_ANCHORED_TOPIC,
      overrides.evidenceId ?? EVIDENCE_ID,
      PAYLOAD_HASH,
      zeroPadValue(getAddress(overrides.attestor ?? ATTESTOR), 32),
    ],
    data: `0x${toBeHex(1n, 32).slice(2)}${toBeHex(1n, 32).slice(2)}${PREVIOUS_HASH.slice(2)}`,
  };
}

/** A chain-shaped observation for `transactionHash`, with an optional log override. */
function observationFor(
  transactionHash: string,
  logOverrides: { evidenceId?: string; attestor?: string } = {},
  receiptTo: string = REGISTRY,
): ChainObservation {
  return {
    chainId: String(CHAIN_ID),
    transactionHash,
    transactionFrom: ATTESTOR,
    transactionTo: REGISTRY,
    receipt: {
      transactionHash,
      status: "success",
      from: ATTESTOR,
      to: receiptTo,
      blockNumber: String(RECEIPT_BLOCK),
      blockHash: BLOCK_HASH,
      logs: [anchorLog(logOverrides)],
    },
    registryIdentity: "verified",
  };
}

/** Validated synthetic acquisition data. Any caller can build this; it has no authority. */
function synthetic(overrides: Partial<SyntheticAcquisition> = {}): SyntheticAcquisition {
  return {
    transactionHash: TX_HASH,
    registryAddress: REGISTRY,
    runtimeBytecodeHash: RUNTIME_HASH,
    finality: {
      level: "finalized",
      finalizedBlockNumber: String(RECEIPT_BLOCK + 50),
      finalizedBlockHash: hex32("adv-finalized"),
      receiptBlockHash: BLOCK_HASH,
      receiptBlockNumber: String(RECEIPT_BLOCK),
    },
    observation: observationFor(TX_HASH),
    ...overrides,
  };
}

function evaluate(overrides: Partial<SyntheticAcquisition> = {}): PolicyEvaluation {
  return evaluateAnchorPolicy(EXPECTED, synthetic(overrides));
}

// ---------------------------------------------------------------- forgery

test("a plain object cannot pass the trusted-verification check", () => {
  assert.equal(isTrustedAnchorVerification({}), false);
  assert.equal(isTrustedAnchorVerification({ verified: true }), false);
  assert.equal(
    isTrustedAnchorVerification({
      verified: true,
      status: "verified",
      proof: {},
      seal: {},
      binding: {},
    }),
    false,
  );
  assert.equal(isTrustedAnchorVerification(null), false);
  assert.equal(isTrustedAnchorVerification("verified"), false);
});

test("a policy evaluation and its copies never pass the trusted-verification check", () => {
  // Positive policy coverage: a fully consistent synthetic observation evaluates.
  const evaluation = evaluate();
  assert.equal(evaluation.ok, true);
  assert.equal(evaluation.authority, "none");
  if (!evaluation.ok) return;
  assert.equal(isAnchorEvaluationProof(evaluation.proof), true);
  assert.equal(evaluation.binding.transactionHash, TX_HASH);

  // Even a valid evaluation is not an authorization result, and copies of it are not.
  assert.equal(isTrustedAnchorVerification(evaluation), false);
  assert.equal(isTrustedAnchorVerification({ ...evaluation }), false);
  assert.equal(isTrustedAnchorVerification(structuredClone(evaluation)), false);
  assert.equal(
    isTrustedAnchorVerification(
      JSON.parse(JSON.stringify({ verified: true, status: "verified" })),
    ),
    false,
  );
});

test("a proof for another transaction cannot be bound to this transaction", () => {
  // The policy requires the observation to name the requested transaction. A coherent
  // proof for OTHER_TX is refused for TX_HASH, and it is not authorizing even alone.
  const foreign = evaluate({
    transactionHash: OTHER_TX,
    observation: observationFor(OTHER_TX),
  });
  assert.equal(foreign.ok, true, "the foreign observation is coherent on its own terms");

  const mismatched = evaluate({
    transactionHash: TX_HASH,
    observation: observationFor(OTHER_TX),
  });
  assert.equal(mismatched.ok, false);
  if (mismatched.ok) return;
  assert.equal(mismatched.failure, "TRANSACTION_MISMATCH");

  // Splicing the foreign proof into a genuine-looking result is still not authority.
  if (!foreign.ok) return;
  const spliced = { ...evaluate(), proof: foreign.proof };
  assert.equal(isTrustedAnchorVerification(spliced), false);
  assert.equal(rebindTrustedResult(spliced as never), null);
});

test("two evaluations for different transactions never share a binding", () => {
  // Replaces the seal-swap test. Seals exist only inside the production pipeline, so
  // the cross-binding property is checked on the policy bindings instead.
  const a = evaluate({ transactionHash: TX_HASH, observation: observationFor(TX_HASH) });
  const b = evaluate({
    transactionHash: OTHER_TX,
    observation: observationFor(OTHER_TX),
  });
  assert.equal(a.ok && b.ok, true);
  if (!a.ok || !b.ok) return;
  assert.notEqual(a.binding.transactionHash, b.binding.transactionHash);
  // A result carrying A's proof with B's binding is not a trusted result, whatever the
  // two individually contain.
  const mixed = { ...a, binding: b.binding };
  assert.equal(isTrustedAnchorVerification(mixed), false);
});

test("nested observation data cannot be mutated after evaluation", () => {
  // Replaces the seal-freeze test. The policy result is frozen, and it does not alias
  // the caller's observation, so later mutation of the input changes nothing.
  const input = synthetic();
  const evaluation = evaluateAnchorPolicy(EXPECTED, input);
  assert.equal(evaluation.ok, true);
  if (!evaluation.ok) return;
  assert.equal(Object.isFrozen(evaluation), true);
  assert.equal(Object.isFrozen(evaluation.binding), true);

  assert.throws(() => {
    (evaluation as { ok: boolean }).ok = false;
  }, /read only|Cannot assign/i);
  assert.throws(() => {
    (evaluation.binding as { payloadHash: string }).payloadHash = hex32("changed");
  }, /read only|Cannot assign/i);

  (input.observation.receipt as { transactionHash: string }).transactionHash = OTHER_TX;
  assert.equal(evaluation.binding.transactionHash, TX_HASH);
});

test("the binding is deeply frozen and carries the evaluated facts", () => {
  const evaluation = evaluate();
  assert.equal(evaluation.ok, true);
  if (!evaluation.ok) return;
  const { binding } = evaluation;
  assert.equal(binding.transactionHash, TX_HASH);
  assert.equal(binding.chainId, String(CHAIN_ID));
  assert.equal(binding.registryAddress, REGISTRY);
  assert.equal(binding.evidenceId, EVIDENCE_ID);
  assert.equal(binding.payloadHash, PAYLOAD_HASH);
  assert.equal(binding.evidenceKind, 1);
  assert.equal(binding.sequence, "1");
  assert.equal(binding.previousPayloadHash, PREVIOUS_HASH);
  assert.equal(binding.receiptBlockNumber, String(RECEIPT_BLOCK));
  assert.equal(binding.receiptBlockHash, BLOCK_HASH);
  assert.equal(binding.attestor, ATTESTOR.toLowerCase());
  assert.equal(binding.finalizedBlockNumber, String(RECEIPT_BLOCK + 50));
  assert.equal(binding.runtimeBytecodeHash, RUNTIME_HASH);
  assert.equal(Object.isFrozen(binding), true);
});

test("rebindTrustedResult refuses a policy evaluation, which has no seal to re-derive", () => {
  // Replaces the rebind-of-a-genuine-result test. Rebinding is a property of issued
  // results only, and policy evaluations are never issued, so it must return null.
  const evaluation = evaluate();
  assert.equal(evaluation.ok, true);
  assert.equal(rebindTrustedResult(evaluation as never), null);
});

test("a tampered policy binding is refused, and its freeze holds", () => {
  const evaluation = evaluate();
  assert.equal(evaluation.ok, true);
  if (!evaluation.ok) return;
  assert.throws(() => {
    (evaluation.binding as { payloadHash: string }).payloadHash = hex32("tampered");
  }, /read only|Cannot assign/i);
  assert.equal(rebindTrustedResult({ ...evaluation } as never), null);
});

test("a valid synthetic observation evaluates end to end, without authority", () => {
  // Replaces the production end-to-end success test. The positive policy path is still
  // exercised in full, but its output is a non-authoritative evaluation.
  const evaluation = evaluate();
  assert.equal(evaluation.ok, true, JSON.stringify(evaluation));
  if (!evaluation.ok) return;
  assert.equal(isAnchorEvaluationProof(evaluation.proof), true);
  assert.equal(evaluation.proof.facts.transactionHash, TX_HASH);
  assert.equal(isTrustedAnchorVerification(evaluation), false);
  assert.equal(isTrustedObservedAnchor(evaluation), false);
});

test("an observation naming a different registry cannot authorize", () => {
  // The transaction and receipt name a foreign contract, so policy refuses before any
  // binding is considered. This replaces the production-reader version of the test.
  const foreignRegistry = `0x${"99".repeat(20)}`;
  const outcome = evaluate({
    observation: { ...observationFor(TX_HASH, {}, foreignRegistry), transactionTo: foreignRegistry },
  });
  assert.equal(outcome.ok, false);
  assert.equal(isTrustedAnchorVerification(outcome), false);
});

test("an event for a different evidence id cannot authorize", () => {
  // The coherent observation is accepted by the reader-level checks, and the commitment
  // evaluator rejects its event because the evidence ID does not match.
  const outcome = evaluate({
    observation: observationFor(TX_HASH, { evidenceId: hex32("different-evidence") }),
  });
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.failure, "EVALUATION_REJECTED");
  assert.ok(outcome.evaluationFailure, "the evaluator reports why it refused");
  assert.equal(isTrustedAnchorVerification(outcome), false);
});

// ------------------------------------------------ production route is closed

test("the production route refuses every reader while the approval is pending", async () => {
  // Nothing in production can produce an operator-scoped reader in this revision.
  assert.equal(resolveTrustedEvidenceReader(), null);

  // A test-scoped reader, the only kind a test can construct, is refused by the pipeline
  // whatever its configuration, so no test reader becomes production authority.
  const reader = createTestReader({
    rpcUrl: "http://127.0.0.1:8545",
    registryAddress: REGISTRY,
    runtimeBytecodeHash: RUNTIME_HASH,
    administrator: ADMIN,
    initialAttestor: ATTESTOR,
  });
  const outcome = await runTrustedVerification(reader, EXPECTED, TX_HASH);
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.failure, "READER_NOT_TRUSTED");
  assert.equal(isTrustedAnchorVerification(outcome), false);
});
