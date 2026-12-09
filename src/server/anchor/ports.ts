import type { PersistedAnchorEvidence } from "./registry-call";

/**
 * Ports the anchor submission orchestrator runs against (PR-B).
 *
 * The orchestration is pure coordination: every capability — database,
 * configuration, signing, broadcasting, transaction lookup, logging — is
 * injected, so the whole lifecycle is deterministically testable with fakes
 * and the production wiring can fail closed on any missing capability.
 *
 * The database port intentionally contains **no writes**: state transitions
 * happen exclusively through the SECURITY DEFINER lifecycle functions of
 * migration 017, and the only direct SQL the real client issues is `SELECT`.
 */

/** The four artifact columns of `evidence_outbox`, as returned by a claim. */
export type AnchorArtifactSnapshot = {
  readonly transactionNonce: string | null;
  readonly calldataHash: Buffer | null;
  readonly transactionHash: Buffer | null;
  readonly signedTransaction: Buffer | null;
};

/**
 * Result of `ponte_claim_anchor_attempt`, classified from the returned row
 * and the function's documented SQLSTATEs:
 *
 * - `claimed` — an active lease was granted; artifacts are either all NULL
 *   (fresh claim) or all present (recovery claim after durable persistence);
 * - `reaped` — the function's own artifact/budget classification reaped the
 *   row to a terminal state and returned it (no lease, no attempt spent by
 *   the reap);
 * - `unavailable` — the claim raised: someone else holds an unexpired lease,
 *   the row is not due yet, or the row is no longer claimable.
 */
export type AnchorClaimResult =
  | {
      readonly outcome: "claimed";
      readonly submissionState: "retryable";
      readonly attemptCount: number;
      readonly leaseToken: string;
      readonly leaseExpiresAt: Date;
      readonly artifacts: AnchorArtifactSnapshot;
    }
  | {
      readonly outcome: "reaped";
      readonly submissionState: "failed" | "reconciliation_required";
      readonly failureClass: string | null;
    }
  | {
      readonly outcome: "unavailable";
      readonly failure: "lease_active" | "not_due" | "invalid_state" | "outbox_not_found";
    };

/** One eligible outbox row, read through the operator's SELECT projection. */
export type EligibleAnchorJob = {
  readonly outboxId: string;
  readonly evidenceRecordId: string;
  /** The binding `ponte_claim_anchor_attempt` requires. */
  readonly publicEvidenceId: Buffer;
  readonly submissionState: "pending" | "retryable";
  readonly attemptCount: number;
  readonly nextAttemptAt: Date;
};

export type AnchorRecordSignedInput = {
  readonly outboxId: string;
  readonly evidencePublicKey: Buffer;
  readonly leaseToken: string;
  readonly claimedBy: string;
  readonly transactionNonce: string;
  readonly calldataHash: Buffer;
  readonly transactionHash: Buffer;
  readonly signedTransaction: Buffer;
};

export type AnchorRecordFailureInput = {
  readonly outboxId: string;
  readonly evidencePublicKey: Buffer;
  readonly leaseToken: string;
  readonly claimedBy: string;
  readonly failureClass: string;
  readonly note: string;
  readonly nextState: "retryable" | "failed" | "reconciliation_required";
  readonly nextAttemptAt: Date;
};

export type AnchorMarkSubmittedInput = {
  readonly outboxId: string;
  readonly evidencePublicKey: Buffer;
  readonly leaseToken: string;
  readonly claimedBy: string;
  readonly transactionHash: Buffer;
};

/**
 * The operator's database surface. The real implementation issues only
 * `SELECT` statements (directly or as `SELECT * FROM ponte_*(...)`); it has
 * no `UPDATE`, `DELETE` or `INSERT` capability by construction.
 */
export interface AnchorLifecycleClient {
  /**
   * The next claimable row, or null when no job is eligible. The due and
   * lease comparisons run against PostgreSQL's `statement_timestamp()`, so
   * no caller-supplied timestamp participates in the decision.
   */
  findEligibleJob(): Promise<EligibleAnchorJob | null>;
  claimAttempt(input: {
    readonly outboxId: string;
    readonly evidencePublicKey: Buffer;
    readonly claimedBy: string;
  }): Promise<AnchorClaimResult>;
  /** Reads the eight operator-visible evidence columns for one record. */
  readEvidence(evidenceRecordId: string): Promise<PersistedAnchorEvidence>;
  recordSigned(input: AnchorRecordSignedInput): Promise<void>;
  recordFailure(input: AnchorRecordFailureInput): Promise<void>;
  markSubmitted(input: AnchorMarkSubmittedInput): Promise<void>;
}

/**
 * Read-only recovery lookup. The production implementation is bound to the
 * existing `ReadOnlyRpcClient` (its method allowlist already includes
 * `eth_getTransactionByHash` and is never widened).
 */
export interface AnchorTransactionLookup {
  /** "known" when the node already knows the transaction, "unknown" if not. */
  getTransaction(transactionHash: string): Promise<"known" | "unknown">;
}

/** Structured log events. Values are pre-sanitised by the orchestrator. */
export type AnchorLogEvent = {
  readonly event: string;
  readonly outboxId?: string;
  readonly state?: string;
  readonly failureClass?: string;
  readonly attemptCount?: number;
  readonly status?: string;
  readonly [key: string]: string | number | boolean | null | undefined;
};

export type AnchorLogSink = (event: AnchorLogEvent) => void;

export const noopLog: AnchorLogSink = () => {};
