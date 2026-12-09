/**
 * Anchor submission orchestration (PR-B).
 *
 * Coordinates the PR-A lifecycle without ever bypassing it: every state
 * transition goes through the SECURITY DEFINER functions of migration 017,
 * and this module contains no SQL at all. The sequence for one job:
 *
 * 1. Resolve trusted Registry configuration — fail closed BEFORE claiming.
 * 2. Require the signer, broadcaster and read-only lookup capabilities.
 * 3. Find an eligible outbox row (the operator's own SELECT projection).
 * 4. Claim it with `ponte_claim_anchor_attempt` (lease discipline enforced
 *    by the function; a held lease, a not-due row or a reaped row ends the
 *    run without any write from us).
 * 5. Read the exact persisted evidence commitment and validate it against
 *    the trusted configuration; build the frozen `anchor` calldata from
 *    those persisted fields only.
 * 6. Sign through the injected signer, then **persist** the four artifacts
 *    with `ponte_record_anchor_signed` — before any broadcast, always.
 * 7. Re-claim (persistence released the lease) and look the transaction up
 *    through the read-only RPC transport: a transaction a prior run already
 *    broadcast is marked submitted without a second broadcast.
 * 8. Broadcast the exact persisted bytes through the injected broadcaster;
 *    record `ponte_mark_anchor_submitted` on acceptance.
 * 9. Classify every failure with `ponte_record_anchor_failure` under the
 *    PR-A budgets: fresh rows stay within fresh-5, complete-artifact rows
 *    stay within recovery-15, terminal classification is left to the
 *    database (a partial row at the limit is `artifact_missing`, never a
 *    rebuild).
 *
 * Invariants this module is responsible for:
 *
 * - never a second evidence ID, salt, sequence, predecessor or payload
 *   hash: calldata is built once from the immutable persisted row, and on
 *   recovery the persisted signed bytes are reused verbatim;
 * - never a broadcast before the signed bytes are durably recorded;
 * - never a different transaction: retries re-broadcast the same bytes or
 *   skip to marking an already-known transaction;
 * - an ambiguous broadcast is recorded as `broadcast_ambiguous` (retryable)
 *   — not a definite failure — and the next run existence-checks first;
 * - never `confirmed`: confirmation belongs to the trusted verification
 *   pipeline and is out of scope here;
 * - no secret ever reaches the log sink: events carry only enums, uuids,
 *   integers and fixed text.
 */

import { Transaction } from "ethers";
import type { AnchorBroadcaster, AnchorBroadcastOutcome } from "./broadcaster";
import { AnchorFunctionError } from "./lifecycle-client";
import type { AnchorOperatorConfigResult } from "./operator-config";
import {
  AnchorCallValidationError,
  buildAnchorCalldata,
  calldataHashOf,
  validatePersistedEvidence,
} from "./registry-call";
import type {
  AnchorLifecycleClient,
  AnchorLogSink,
  AnchorTransactionLookup,
} from "./ports";
import { noopLog } from "./ports";
import type { AnchorSigner } from "./signer";

/** Delay before a fresh signing/broadcast retry (well under the 1h cap). */
const SIGNING_RETRY_MS = 60_000;
/** Delay before retrying after an RPC lookup failure. */
const RPC_RETRY_MS = 30_000;
/** Delay before re-checking/re-broadcasting an ambiguous outcome. */
const AMBIGUOUS_RETRY_MS = 30_000;

export type AnchorSubmissionDependencies = {
  readonly db: AnchorLifecycleClient;
  readonly resolveConfig: () => AnchorOperatorConfigResult;
  /** null in production until an approved signer exists. */
  readonly signer: AnchorSigner | null;
  /** null in production until an approved broadcaster exists. */
  readonly broadcaster: AnchorBroadcaster | null;
  /** Read-only transaction lookup; null until an RPC endpoint is approved. */
  readonly lookup: AnchorTransactionLookup | null;
  /** The lease owner recorded by every lifecycle call of this run. */
  readonly claimedBy: string;
  readonly now?: () => Date;
  readonly log?: AnchorLogSink;
};

export type AnchorRunStatus =
  | "config_unavailable"
  | "capability_unavailable"
  | "no_job"
  | "skipped"
  | "reaped"
  | "submitted"
  | "failure_recorded"
  | "broadcast_ambiguous"
  | "aborted"
  | "error";

export type AnchorRunResult = {
  readonly status: AnchorRunStatus;
  /** Fixed enum-like reason; never free text from an external system. */
  readonly reason?: string;
  readonly outboxId?: string;
  readonly failureClass?: string;
  readonly submissionState?: string;
  /** True when submission was recorded for a transaction already known. */
  readonly recovered?: boolean;
};

/** Fixed, non-sensitive notes for `ponte_record_anchor_failure`. */
const NOTES = Object.freeze({
  evidenceInvalid: "persisted evidence failed validation",
  registryMismatch:
    "persisted registry address differs from trusted configuration",
  signingFailed: "external signer did not produce a signed transaction",
  signingInvalid: "signed transaction failed local verification",
  signedPersistRejected: "signed artifact persistence was rejected",
  artifactIntegrity: "persisted artifacts failed local integrity verification",
  rpcUnavailable: "read-only transaction lookup unavailable",
  broadcastAmbiguous: "broadcast outcome unknown; transaction may exist",
  broadcastRejected: "broadcaster rejected the persisted transaction",
  broadcastHashMismatch:
    "broadcast acknowledgement hash differs from persisted hash",
});

/** Raised when raw signed bytes fail local structural verification. */
class SignedTransactionError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "SignedTransactionError";
  }
}

function isLeaseLoss(error: unknown): boolean {
  return error instanceof AnchorFunctionError && error.sqlstate === "55000";
}

function hex(buffer: Buffer): string {
  return `0x${buffer.toString("hex")}`;
}

function lower(value: string): string {
  return value.toLowerCase();
}

type LeaseBinding = {
  outboxId: string;
  evidencePublicKey: Buffer;
  leaseToken: string;
  claimedBy: string;
};

/**
 * Parses signed raw bytes and verifies them against the expected calldata,
 * Registry address and chain. Returns the derived transaction hash and
 * nonce — never trusting a signer-supplied hash.
 */
function parseSignedTransaction(options: {
  rawTransaction: string;
  expectedCalldata: string;
  expectedRegistry: string;
  expectedChainId: string;
  expectedAttestor: string;
}): { transactionHash: string; nonce: string; bytes: Buffer } {
  const {
    rawTransaction,
    expectedCalldata,
    expectedRegistry,
    expectedChainId,
    expectedAttestor,
  } = options;
  if (!/^0x[0-9a-fA-F]+$/.test(rawTransaction) || rawTransaction.length % 2 !== 0) {
    throw new SignedTransactionError("RAW_TX_HEX_INVALID");
  }
  const bytes = Buffer.from(rawTransaction.slice(2), "hex");
  if (bytes.length < 10 || bytes.length > 4096) {
    throw new SignedTransactionError("RAW_TX_LENGTH_INVALID");
  }
  let parsed: Transaction;
  try {
    parsed = Transaction.from(rawTransaction);
  } catch {
    throw new SignedTransactionError("RAW_TX_UNPARSEABLE");
  }
  if (!parsed.isSigned() || parsed.hash === null) {
    throw new SignedTransactionError("RAW_TX_UNSIGNED");
  }
  if (parsed.to === null || lower(parsed.to) !== expectedRegistry) {
    throw new SignedTransactionError("RAW_TX_TARGET_MISMATCH");
  }
  if (lower(parsed.data ?? "") !== lower(expectedCalldata)) {
    throw new SignedTransactionError("RAW_TX_DATA_MISMATCH");
  }
  if (parsed.chainId !== BigInt(expectedChainId)) {
    throw new SignedTransactionError("RAW_TX_CHAIN_MISMATCH");
  }
  // The sender is recovered from the actual signature over the actual
  // bytes: only the independently approved attestor may have signed this
  // transaction.
  if (
    parsed.from === null ||
    lower(parsed.from) !== lower(expectedAttestor)
  ) {
    throw new SignedTransactionError("RAW_TX_ATTESTOR_MISMATCH");
  }
  // The Registry's `anchor()` is non-payable; a transaction carrying value
  // is rejected before persistence or broadcast.
  if (parsed.value !== 0n) {
    throw new SignedTransactionError("RAW_TX_NON_ZERO_VALUE");
  }
  return {
    transactionHash: lower(parsed.hash),
    nonce: String(parsed.nonce),
    bytes,
  };
}

/**
 * Runs one submission job. Throws only on unexpected infrastructure errors
 * (database transport, programming mistakes); every domain outcome is
 * returned as an `AnchorRunResult`.
 */
export async function runAnchorSubmissionJob(
  deps: AnchorSubmissionDependencies,
): Promise<AnchorRunResult> {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? noopLog;

  // 1. Trusted configuration first: no claim happens without it.
  const resolved = deps.resolveConfig();
  if (!resolved.ok) {
    log({
      event: "config_unavailable",
      status: "config_unavailable",
      failure: resolved.failure,
    });
    return { status: "config_unavailable", reason: resolved.failure };
  }
  const config = resolved.config;

  // 2. Approved capabilities: without all three the run cannot proceed.
  if (!deps.signer || !deps.broadcaster || !deps.lookup) {
    log({ event: "capability_unavailable", status: "capability_unavailable" });
    return {
      status: "capability_unavailable",
      reason: "signer_broadcaster_lookup_required",
    };
  }
  const signer = deps.signer;
  const broadcaster = deps.broadcaster;
  const lookup = deps.lookup;

  // 3. The next eligible job. Due-time and lease comparisons are decided by
  // PostgreSQL's statement_timestamp(), not by a client-supplied clock.
  const job = await deps.db.findEligibleJob();
  if (!job) {
    log({ event: "no_job", status: "no_job" });
    return { status: "no_job" };
  }

  // 4. Claim (PR-A enforces state, schedule and lease rules).
  const claim = await deps.db.claimAttempt({
    outboxId: job.outboxId,
    evidencePublicKey: job.publicEvidenceId,
    claimedBy: deps.claimedBy,
  });
  if (claim.outcome === "unavailable") {
    log({ event: "claim_unavailable", outboxId: job.outboxId, reason: claim.failure });
    return { status: "skipped", reason: claim.failure, outboxId: job.outboxId };
  }
  if (claim.outcome === "reaped") {
    log({
      event: "claim_reaped",
      outboxId: job.outboxId,
      state: claim.submissionState,
      failureClass: claim.failureClass ?? undefined,
    });
    return {
      status: "reaped",
      reason: claim.failureClass ?? undefined,
      outboxId: job.outboxId,
      submissionState: claim.submissionState,
      failureClass: claim.failureClass ?? undefined,
    };
  }

  const firstLease = {
    outboxId: job.outboxId,
    evidencePublicKey: job.publicEvidenceId,
    leaseToken: claim.leaseToken,
    claimedBy: deps.claimedBy,
  };
  log({
    event: "claimed",
    outboxId: job.outboxId,
    attemptCount: claim.attemptCount,
    state: "retryable",
    artifacts: claim.artifacts.signedTransaction !== null ? "complete" : "fresh",
  });

  // 5. Read the exact persisted evidence commitment, validate it against
  //    the trusted configuration, and build the frozen calldata.
  const evidence = await deps.db.readEvidence(job.evidenceRecordId);
  let calldata: string;
  try {
    validatePersistedEvidence(evidence, config);
    calldata = buildAnchorCalldata(evidence, config);
  } catch (error) {
    const failureClass =
      error instanceof AnchorCallValidationError &&
      error.code === "REGISTRY_MISMATCH"
        ? "registry_mismatch"
        : "evidence_invalid";
    return await recordTerminalFailure(deps, firstLease, failureClass, now, log);
  }
  const calldataHash = Buffer.from(calldataHashOf(calldata).slice(2), "hex");

  const artifacts = claim.artifacts;
  const fresh =
    artifacts.transactionNonce === null &&
    artifacts.calldataHash === null &&
    artifacts.transactionHash === null &&
    artifacts.signedTransaction === null;
  const complete =
    artifacts.transactionNonce !== null &&
    artifacts.calldataHash !== null &&
    artifacts.transactionHash !== null &&
    artifacts.signedTransaction !== null;
  if (!fresh && !complete) {
    // PR-A reaps partial rows at claim time; reaching here would mean the
    // database's artifact-integrity guarantee broke. Never broadcast.
    log({ event: "aborted", outboxId: job.outboxId, reason: "partial_artifacts" });
    return { status: "aborted", reason: "partial_artifacts", outboxId: job.outboxId };
  }

  let rawTransaction: string;
  let parsedSigned: { transactionHash: string; nonce: string; bytes: Buffer };
  let activeLease = firstLease;

  if (complete) {
    // Recovery path: reuse the persisted bytes verbatim — never re-sign,
    // never rebuild a different transaction.
    rawTransaction = hex(artifacts.signedTransaction);
    try {
      parsedSigned = parseSignedTransaction({
        rawTransaction,
        expectedCalldata: calldata,
        expectedRegistry: config.registryAddress,
        expectedChainId: config.chainId,
        expectedAttestor: config.authorizedAttestor,
      });
    } catch {
      return await recordRetryableFailure(
        deps,
        firstLease,
        "artifact_integrity_mismatch",
        NOTES.artifactIntegrity,
        new Date(now().getTime() + SIGNING_RETRY_MS),
        log,
      );
    }
    if (
      lower(hex(artifacts.transactionHash!)) !== parsedSigned.transactionHash ||
      lower(hex(artifacts.calldataHash!)) !== lower(calldataHashOf(calldata)) ||
      String(artifacts.transactionNonce) !== parsedSigned.nonce
    ) {
      return await recordRetryableFailure(
        deps,
        firstLease,
        "artifact_integrity_mismatch",
        NOTES.artifactIntegrity,
        new Date(now().getTime() + SIGNING_RETRY_MS),
        log,
      );
    }
    log({ event: "recovered_artifacts", outboxId: job.outboxId });
  } else {
    // Fresh path: sign the frozen calldata through the injected signer.
    let signed: { rawTransaction: string };
    try {
      signed = await signer.signTransaction({
        to: config.registryAddress,
        data: calldata,
        chainId: config.chainId,
      });
    } catch {
      return await recordRetryableFailure(
        deps,
        firstLease,
        "signing_failed",
        NOTES.signingFailed,
        new Date(now().getTime() + SIGNING_RETRY_MS),
        log,
      );
    }
    try {
      parsedSigned = parseSignedTransaction({
        rawTransaction: signed.rawTransaction,
        expectedCalldata: calldata,
        expectedRegistry: config.registryAddress,
        expectedChainId: config.chainId,
        expectedAttestor: config.authorizedAttestor,
      });
    } catch {
      return await recordRetryableFailure(
        deps,
        firstLease,
        "signing_invalid",
        NOTES.signingInvalid,
        new Date(now().getTime() + SIGNING_RETRY_MS),
        log,
      );
    }
    rawTransaction = signed.rawTransaction;

    // 6. Persist BEFORE broadcast — a failure here means no broadcast.
    try {
      await deps.db.recordSigned({
        ...firstLease,
        transactionNonce: parsedSigned.nonce,
        calldataHash,
        transactionHash: Buffer.from(parsedSigned.transactionHash.slice(2), "hex"),
        signedTransaction: parsedSigned.bytes,
      });
    } catch (error) {
      if (isLeaseLoss(error)) {
        log({ event: "aborted", outboxId: job.outboxId, reason: "lease_lost_before_persist" });
        return {
          status: "aborted",
          reason: "lease_lost_before_persist",
          outboxId: job.outboxId,
        };
      }
      if (error instanceof AnchorFunctionError && error.sqlstate === "22023") {
        // A deterministic refusal (binding/format): classify it durably.
        try {
          await deps.db.recordFailure({
            ...firstLease,
            failureClass: "signed_persist_rejected",
            note: NOTES.signedPersistRejected,
            nextState: "reconciliation_required",
            nextAttemptAt: now(),
          });
          log({
            event: "failure_recorded",
            outboxId: job.outboxId,
            failureClass: "signed_persist_rejected",
          });
          return {
            status: "failure_recorded",
            failureClass: "signed_persist_rejected",
            outboxId: job.outboxId,
          };
        } catch {
          log({ event: "aborted", outboxId: job.outboxId, reason: "persist_and_record_failed" });
          return {
            status: "aborted",
            reason: "persist_and_record_failed",
            outboxId: job.outboxId,
          };
        }
      }
      // Unknown persistence outcome: never broadcast, never guess. The next
      // run re-reads the row — persisted bytes go through recovery, an
      // unchanged row through a fresh claim.
      log({ event: "error", outboxId: job.outboxId, reason: "persist_outcome_unknown" });
      return {
        status: "error",
        reason: "persist_outcome_unknown",
        outboxId: job.outboxId,
      };
    }
    log({ event: "signed_persisted", outboxId: job.outboxId });

    // Persistence released the lease; re-claim the complete-artifact row.
    const reclaim = await deps.db.claimAttempt({
      outboxId: job.outboxId,
      evidencePublicKey: job.publicEvidenceId,
      claimedBy: deps.claimedBy,
    });
    if (reclaim.outcome !== "claimed") {
      if (reclaim.outcome === "reaped") {
        log({
          event: "claim_reaped",
          outboxId: job.outboxId,
          state: reclaim.submissionState,
          failureClass: reclaim.failureClass ?? undefined,
        });
        return {
          status: "reaped",
          outboxId: job.outboxId,
          submissionState: reclaim.submissionState,
          failureClass: reclaim.failureClass ?? undefined,
        };
      }
      // Another owner holds the row now; they will existence-check before
      // any broadcast. We hold no lease, so we stop here.
      log({ event: "aborted", outboxId: job.outboxId, reason: reclaim.failure });
      return { status: "aborted", reason: reclaim.failure, outboxId: job.outboxId };
    }
    activeLease = {
      outboxId: job.outboxId,
      evidencePublicKey: job.publicEvidenceId,
      leaseToken: reclaim.leaseToken,
      claimedBy: deps.claimedBy,
    };
    log({ event: "reclaimed", outboxId: job.outboxId, attemptCount: reclaim.attemptCount });
  }

  const storedTransactionHash = Buffer.from(
    parsedSigned.transactionHash.slice(2),
    "hex",
  );

  // 7. Read-only existence check before any broadcast: a transaction a
  // prior run already submitted is marked submitted without rebroadcast.
  let known: "known" | "unknown";
  try {
    known = await lookup.getTransaction(parsedSigned.transactionHash);
  } catch {
    return await recordRetryableFailure(
      deps,
      activeLease,
      "rpc_unavailable",
      NOTES.rpcUnavailable,
      new Date(now().getTime() + RPC_RETRY_MS),
      log,
    );
  }

  if (known === "known") {
    try {
      await deps.db.markSubmitted({
        ...activeLease,
        transactionHash: storedTransactionHash,
      });
    } catch (error) {
      if (isLeaseLoss(error)) {
        log({ event: "aborted", outboxId: job.outboxId, reason: "lease_lost_after_broadcast" });
        return {
          status: "aborted",
          reason: "lease_lost_after_broadcast",
          outboxId: job.outboxId,
        };
      }
      throw error;
    }
    log({ event: "submitted", outboxId: job.outboxId, status: "submitted" });
    return { status: "submitted", recovered: true, outboxId: job.outboxId };
  }

  // 8. Broadcast the exact persisted bytes.
  let outcome: AnchorBroadcastOutcome;
  try {
    outcome = await broadcaster.broadcast({ rawTransaction });
  } catch {
    // A thrown broadcast may have reached the network before the error:
    // ambiguous, never a definite failure.
    outcome = { status: "ambiguous" };
  }

  if (outcome.status === "ambiguous") {
    return await recordRetryableFailure(
      deps,
      activeLease,
      "broadcast_ambiguous",
      NOTES.broadcastAmbiguous,
      new Date(now().getTime() + AMBIGUOUS_RETRY_MS),
      log,
      "broadcast_ambiguous",
    );
  }
  if (outcome.status === "rejected") {
    return await recordRetryableFailure(
      deps,
      activeLease,
      "broadcast_rejected",
      NOTES.broadcastRejected,
      new Date(now().getTime() + SIGNING_RETRY_MS),
      log,
    );
  }
  if (lower(outcome.transactionHash) !== parsedSigned.transactionHash) {
    return await recordRetryableFailure(
      deps,
      activeLease,
      "broadcast_hash_mismatch",
      NOTES.broadcastHashMismatch,
      new Date(now().getTime() + SIGNING_RETRY_MS),
      log,
    );
  }

  // 9. Record the submission. `confirmed` is never written here.
  try {
    await deps.db.markSubmitted({
      ...activeLease,
      transactionHash: storedTransactionHash,
    });
  } catch (error) {
    if (isLeaseLoss(error)) {
      // The transaction is broadcast; the next run existence-checks and
      // marks it submitted. We hold no lease, so nothing else is recorded.
      log({ event: "aborted", outboxId: job.outboxId, reason: "lease_lost_after_broadcast" });
      return {
        status: "aborted",
        reason: "lease_lost_after_broadcast",
        outboxId: job.outboxId,
      };
    }
    throw error;
  }
  log({ event: "submitted", outboxId: job.outboxId, status: "submitted" });
  return { status: "submitted", recovered: false, outboxId: job.outboxId };
}

/** Records a terminal (`reconciliation_required`) classification. */
async function recordTerminalFailure(
  deps: AnchorSubmissionDependencies,
  binding: LeaseBinding,
  failureClass: string,
  now: () => Date,
  log: AnchorLogSink,
): Promise<AnchorRunResult> {
  try {
    await deps.db.recordFailure({
      ...binding,
      failureClass,
      note:
        failureClass === "registry_mismatch"
          ? NOTES.registryMismatch
          : NOTES.evidenceInvalid,
      nextState: "reconciliation_required",
      nextAttemptAt: now(),
    });
  } catch (error) {
    if (isLeaseLoss(error)) {
      log({ event: "aborted", outboxId: binding.outboxId, reason: "lease_lost" });
      return { status: "aborted", reason: "lease_lost", outboxId: binding.outboxId };
    }
    throw error;
  }
  log({ event: "failure_recorded", outboxId: binding.outboxId, failureClass });
  return {
    status: "failure_recorded",
    failureClass,
    outboxId: binding.outboxId,
  };
}

/** Records a retryable classification and ends the run. */
async function recordRetryableFailure(
  deps: AnchorSubmissionDependencies,
  binding: LeaseBinding,
  failureClass: string,
  note: string,
  nextAttemptAt: Date,
  log: AnchorLogSink,
  resultStatus: AnchorRunStatus = "failure_recorded",
): Promise<AnchorRunResult> {
  try {
    await deps.db.recordFailure({
      ...binding,
      failureClass,
      note,
      nextState: "retryable",
      nextAttemptAt,
    });
  } catch (error) {
    if (isLeaseLoss(error)) {
      log({ event: "aborted", outboxId: binding.outboxId, reason: "lease_lost" });
      return { status: "aborted", reason: "lease_lost", outboxId: binding.outboxId };
    }
    throw error;
  }
  log({ event: "failure_recorded", outboxId: binding.outboxId, failureClass });
  return {
    status: resultStatus,
    failureClass,
    outboxId: binding.outboxId,
  };
}
