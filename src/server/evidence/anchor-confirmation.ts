import "server-only";

import type { PoolClient } from "pg";
import {
  ARBITRUM_SEPOLIA_CHAIN_ID,
  commitmentDigest,
  isAnchorEvaluationProof,
  evaluateAnchorObservation,
} from "./anchor-verification";
import type {
  AnchorVerificationFailure,
  AnchorEvaluationProof,
  AnchorEvaluationResult,
  EvidenceChainReader,
  ExpectedAnchorCommitment,
} from "./anchor-verification";
import {
  isTrustedAnchorVerification,
  rebindTrustedResult,
  type TrustedAnchorVerification,
} from "./trusted-authorization";
import {
  AnchorConfirmationError,
  type AnchorConfirmationStore,
} from "./confirmation-store";

/**
 * The confirmed-state boundary for `evidence_outbox`.
 *
 * `submission_state = 'confirmed'` may only be written after a receipt has been
 * independently verified. That rule is enforced in three places, deliberately:
 *
 * 1. This module offers exactly one confirmation entry point, and it takes a
 *    verification *result* that the caller obtained from a chain reader — not a
 *    transaction hash, and not a caller-supplied receipt. All trusted-result,
 *    provenance, binding, commitment and state checks run here, on the
 *    application side, before the database write is attempted at all.
 * 2. The write itself is no longer a direct `UPDATE`: it is
 *    `ponte_anchor_confirm(...)`, invoked through the confirmation store on
 *    the `ponte_anchor_confirmer` connection (PR-C). The function carries
 *    `submission_state = 'submitted'` in its own WHERE clause, so a row can
 *    only transition submitted -> confirmed, never pending -> confirmed, and
 *    a repeated attempt is refused with a fixed classification.
 * 3. The function independently re-reads the persisted evidence binding
 *    (chain exactly 421614, public evidence id equal to the supplied one)
 *    and the persisted transaction hash inside the write, so an evidence row
 *    cannot be confirmed against a receipt that proves something else — even
 *    if the in-memory row this module compared against were stale.
 *
 * The application identity never writes: `readConfirmableOutboxRow` stays on
 * the existing app read identity, and the confirmation store holds the only
 * credential that can invoke the function.
 */

export type AnchorConfirmationFailure =
  /**
   * Phase 2C.2A. The result was a genuine verification proof, but it was not
   * produced by the trusted reader pipeline — so nothing vouches for where its
   * observation came from. Phase 2C.1 accepted such a proof; this boundary no
   * longer does.
   */
  | "TRUSTED_PROVENANCE_REQUIRED"
  /**
   * The trusted result's proof and seal no longer describe the same acquisition, or
   * a bound field was altered after issuance.
   */
  | "PROVENANCE_BINDING_MISMATCH"
  | AnchorVerificationFailure
  | "CHAIN_READ_FAILED"
  | "OUTBOX_NOT_CONFIRMABLE"
  | "PROOF_REQUIRED"
  | "COMMITMENT_MISMATCH"
  | "CONFIRMATION_METADATA_INCONSISTENT";

export type AnchorConfirmationOutcome =
  | {
      readonly confirmed: true;
      readonly transactionHash: string;
      /** Digest binding this confirmation to one exact evidence commitment. */
      readonly commitmentDigest: string;
    }
  | { readonly confirmed: false; readonly failure: AnchorConfirmationFailure };

export interface ConfirmableOutboxRow {
  readonly outboxId: string;
  readonly evidenceRecordId: string;
  readonly submissionState: string;
  readonly chainId: string;
  readonly registryAddress: string;
  readonly evidenceId: string;
  readonly payloadHash: string;
  readonly evidenceKind: number;
  readonly sequence: string;
  readonly previousPayloadHash: string;
}

/**
 * Maximum rows a single confirmation pass may enumerate. Concurrency remains
 * separately gated by P6; this limit does not authorize parallel workers.
 */
export const DEFAULT_CONFIRMATION_ENUMERATION_LIMIT = 25;
export const MAX_CONFIRMATION_ENUMERATION_LIMIT = 100;

type ConfirmationEnumerationClient = Pick<PoolClient, "query">;

/**
 * Lists submitted outbox identifiers only. It uses the application's existing
 * (id, submission_state) read projection, deterministic primary-key ordering,
 * a parameterised LIMIT, and no row locks or writes. Confirmation metadata
 * remains inaccessible to the application identity.
 */
export async function listSubmittedOutboxIds(
  db: ConfirmationEnumerationClient,
  limit = DEFAULT_CONFIRMATION_ENUMERATION_LIMIT,
): Promise<string[]> {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_CONFIRMATION_ENUMERATION_LIMIT
  ) {
    throw new RangeError(
      `confirmation enumeration limit must be an integer from 1 to ${MAX_CONFIRMATION_ENUMERATION_LIMIT}`,
    );
  }

  const result = await db.query<{ id: string }>(
    `SELECT id
       FROM evidence_outbox
      WHERE submission_state = 'submitted'
      ORDER BY id ASC
      LIMIT $1`,
    [limit],
  );
  return result.rows.map((row) => row.id);
}

/** Reads the persisted outbox row plus its evidence commitment, without locking. */
export async function readConfirmableOutboxRow(
  db: PoolClient,
  outboxId: string,
): Promise<ConfirmableOutboxRow | null> {
  const result = await db.query<{
    outbox_id: string;
    evidence_record_id: string;
    submission_state: string;
    chain_id: string;
    registry_address: Buffer;
    public_evidence_id: Buffer;
    payload_hash: Buffer;
    evidence_kind: number;
    sequence: string;
    previous_payload_hash: Buffer;
  }>(
    `SELECT o.id AS outbox_id,
            o.evidence_record_id,
            o.submission_state,
            e.chain_id,
            e.registry_address,
            e.public_evidence_id,
            e.payload_hash,
            e.evidence_kind,
            e.sequence,
            e.previous_payload_hash
       FROM evidence_outbox o
       JOIN route_decision_evidence e ON e.id = o.evidence_record_id
      WHERE o.id = $1`,
    [outboxId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    outboxId: row.outbox_id,
    evidenceRecordId: row.evidence_record_id,
    submissionState: row.submission_state,
    chainId: row.chain_id,
    registryAddress: `0x${row.registry_address.toString("hex")}`,
    evidenceId: `0x${row.public_evidence_id.toString("hex")}`,
    payloadHash: `0x${row.payload_hash.toString("hex")}`,
    evidenceKind: row.evidence_kind,
    sequence: row.sequence,
    previousPayloadHash: `0x${row.previous_payload_hash.toString("hex")}`,
  };
}

export function commitmentFromRow(
  row: ConfirmableOutboxRow,
): ExpectedAnchorCommitment {
  return {
    chainId: row.chainId,
    registryAddress: row.registryAddress,
    evidenceId: row.evidenceId,
    payloadHash: row.payloadHash,
    evidenceKind: row.evidenceKind,
    sequence: row.sequence,
    previousPayloadHash: row.previousPayloadHash,
  };
}

/**
 * Reads one observation through a supplied reader and evaluates it.
 *
 * **This is evaluation only.** Its result is an `AnchorEvaluationResult`, which
 * `confirmVerifiedAnchor` rejects with `TRUSTED_PROVENANCE_REQUIRED` because nothing
 * vouches for where the observation came from. The reader passed here is not
 * authenticated in any way: a caller can supply any implementation, so a fabricated
 * observation yields an evaluation of the check, not of the chain. It exists to
 * exercise the evaluation path and is not a confirmation route; use
 * `runTrustedVerification` for that.
 *
 * A reader failure is mapped to a non-confirming outcome rather than an exception,
 * so a transient RPC error can never be mistaken for success.
 */
export async function verifyOutboxAgainstChain(
  reader: EvidenceChainReader,
  row: ConfirmableOutboxRow,
  transactionHash: string,
): Promise<AnchorEvaluationResult> {
  const expected = commitmentFromRow(row);
  let observation;
  try {
    observation = await reader.readAnchorObservation({
      transactionHash,
      registryAddress: expected.registryAddress,
    });
  } catch {
    return {
      verified: false,
      status: "not_verified",
      failure: "NO_OBSERVATION",
    };
  }
  // A reader must not be able to answer with a different — even individually
  // valid — transaction and have it represented as verification of the one we
  // asked about. `evaluateAnchorObservation` also compares the receipt hash, but
  // the check is asserted here so the request itself is pinned.
  if (
    typeof observation?.transactionHash !== "string" ||
    observation.transactionHash.toLowerCase() !== transactionHash.toLowerCase()
  )
    return {
      verified: false,
      status: "not_verified",
      failure: "RECEIPT_TRANSACTION_MISMATCH",
    };
  return evaluateAnchorObservation(expected, observation);
}

/**
 * Confirms an outbox row, but only from an issued verification proof.
 *
 * The parameter type is the proof class, and it is checked again at runtime, so a
 * caller cannot pass a hand-built `{ verified: true }` object, a spread copy, a
 * JSON round-trip, or a prototype imitation. Only `evaluateAnchorObservation` can
 * mint a proof.
 *
 * Every trusted-result, provenance, binding, commitment and state check below
 * runs before the store is touched — the database write is only ever attempted
 * after all application-side gates pass. The write itself is the
 * `ponte_anchor_confirm(...)` call through the supplied store (PR-C): the
 * function locks the row, re-reads the persisted evidence binding and the
 * transaction hash inside the write, and refuses any mismatch with a fixed
 * classification, so a proof obtained for a different evidence record cannot
 * confirm this row even if an earlier in-memory read were stale or wrong.
 * An expected rejection maps to `OUTBOX_NOT_CONFIRMABLE` — the same outcome
 * the previous zero-row `UPDATE` produced; configuration, transport and other
 * database failures propagate as typed store errors, exactly as a failed
 * query propagated before.
 */
export async function confirmVerifiedAnchor(
  store: AnchorConfirmationStore,
  row: ConfirmableOutboxRow,
  trusted: TrustedAnchorVerification,
  now: Date,
): Promise<AnchorConfirmationOutcome> {
  // Gate 1: is this a result the authorization module actually issued?
  if (!isTrustedAnchorVerification(trusted))
    return { confirmed: false, failure: "TRUSTED_PROVENANCE_REQUIRED" };

  const proof = trusted.proof;
  // Gate 2: is the proof itself genuinely minted by the evaluator?
  if (!isAnchorEvaluationProof(proof))
    return { confirmed: false, failure: "PROOF_REQUIRED" };

  // Gate 3: re-derive the binding from the proof and the seal's own observation and
  // require it to equal what was recorded at issuance. This does not trust the
  // stored binding, so a mutated nested observation or finality value is caught
  // here even if the result object itself passed gate 1.
  const binding = rebindTrustedResult(trusted);
  if (!binding)
    return { confirmed: false, failure: "PROVENANCE_BINDING_MISMATCH" };

  const facts = proof.facts;

  // Gate 4: compare the re-derived binding against the proof's facts and the seal's
  // own evidence directly, rather than trusting that gate 3 covered it. This is the
  // check the review asked for explicitly: the boundary independently verifies that
  // the seal describes the same transaction, chain, Registry, evidence record, block,
  // attestor and measured bytecode as the proof.
  const seal = trusted.seal;
  if (
    binding.transactionHash !== facts.transactionHash ||
    binding.chainId !== facts.chainId ||
    binding.registryAddress !== facts.registryAddress ||
    binding.evidenceId !== facts.commitment.evidenceId ||
    binding.payloadHash !== facts.commitment.payloadHash ||
    binding.evidenceKind !== facts.commitment.evidenceKind ||
    binding.sequence !== facts.commitment.sequence ||
    binding.previousPayloadHash !== facts.commitment.previousPayloadHash ||
    binding.receiptBlockNumber !== facts.blockNumber ||
    binding.receiptBlockHash !== facts.blockHash ||
    binding.attestor !== facts.attestor ||
    binding.runtimeBytecodeHash !== seal.runtimeBytecodeHash ||
    binding.registryAddress !== seal.registryAddress ||
    binding.transactionHash !== seal.transactionHash ||
    seal.finality.level !== "finalized" ||
    binding.finalizedBlockNumber !== seal.finality.finalizedBlockNumber ||
    binding.finalizedBlockHash !== seal.finality.finalizedBlockHash
  )
    return { confirmed: false, failure: "PROVENANCE_BINDING_MISMATCH" };
  const committed = facts.commitment;

  // Compare the proof's OWN commitment — captured inside the verification
  // pipeline — against the persisted row. Nothing the caller passes can widen or
  // redirect this binding, so a proof minted for another evidence record cannot
  // be married to this one.
  if (
    committed.chainId !== row.chainId ||
    committed.registryAddress !== row.registryAddress.toLowerCase() ||
    committed.evidenceId !== row.evidenceId.toLowerCase() ||
    committed.payloadHash !== row.payloadHash.toLowerCase() ||
    committed.evidenceKind !== row.evidenceKind ||
    committed.sequence !== row.sequence ||
    committed.previousPayloadHash !== row.previousPayloadHash.toLowerCase()
  )
    return { confirmed: false, failure: "COMMITMENT_MISMATCH" };

  if (row.submissionState !== "submitted")
    return { confirmed: false, failure: "OUTBOX_NOT_CONFIRMABLE" };
  if (row.chainId !== ARBITRUM_SEPOLIA_CHAIN_ID.toString())
    return { confirmed: false, failure: "COMMITMENT_MISMATCH" };
  if (
    facts.chainId !== row.chainId ||
    facts.registryAddress !== row.registryAddress.toLowerCase()
  )
    return { confirmed: false, failure: "COMMITMENT_MISMATCH" };
  if (!now || !Number.isFinite(now.getTime()))
    return { confirmed: false, failure: "CONFIRMATION_METADATA_INCONSISTENT" };

  // Every commitment field was compared against the persisted evidence row
  // above, on the application side, and the proof's own commitment was
  // captured inside the verification pipeline. The store call below is the
  // write: `ponte_anchor_confirm(...)` independently locks the row,
  // re-reads the persisted evidence binding (chain, public evidence id) and
  // the persisted transaction hash, and refuses any mismatch with a fixed
  // `confirm_*` classification — so a stale in-memory row cannot marry a
  // proof to the wrong persisted state.
  try {
    await store.confirm({
      outboxId: row.outboxId,
      evidencePublicId: Buffer.from(committed.evidenceId.slice(2), "hex"),
      transactionHash: Buffer.from(facts.transactionHash.slice(2), "hex"),
      confirmedAt: now,
      confirmedBlockNumber: facts.blockNumber.toString(),
      confirmedBlockHash: Buffer.from(facts.blockHash.slice(2), "hex"),
      attestorAddress: Buffer.from(facts.attestor.slice(2), "hex"),
    });
  } catch (error) {
    // An expected fixed-text rejection from the function (wrong state, wrong
    // transaction hash, evidence-id mismatch, concurrent confirmation, ...)
    // is the exact zero-match outcome the previous `UPDATE ... WHERE` row
    // count expressed: this row is not confirmable. Everything else —
    // configuration, TLS, identity or unexpected database failures —
    // propagates, as the failed query did before.
    if (
      error instanceof AnchorConfirmationError &&
      error.code === "CONFIRMATION_FUNCTION_REJECTED"
    ) {
      return { confirmed: false, failure: "OUTBOX_NOT_CONFIRMABLE" };
    }
    throw error;
  }
  const digest = commitmentDigest(facts);
  return {
    confirmed: true,
    transactionHash: facts.transactionHash,
    commitmentDigest: digest,
  };
}
