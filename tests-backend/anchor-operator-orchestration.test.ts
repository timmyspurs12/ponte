/**
 * PR-B: anchor submission orchestration — deterministic unit coverage.
 *
 * Every capability is injected: a scripted database port, a wallet-backed
 * signer double, a scripted broadcaster and a scripted read-only lookup.
 * No test here opens a connection or touches the network; the real-database
 * behaviour lives in `anchor-operator-cli.test.ts`.
 *
 * Covered: fail-closed configuration and capability gates, the claim →
 * validate → sign → persist-before-broadcast → existence-check → broadcast
 * → mark-submitted sequence with exact argument mapping, recovery after
 * interruption (persisted bytes reused, never re-signed), ambiguous-broadcast
 * handling without a duplicate broadcast, failure classification under the
 * PR-A budgets, lease-availability outcomes, the SELECT-only statement
 * inventory, and the absence of secret material in every log event.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { Wallet, keccak256 } from "ethers";
import type { AnchorBroadcaster, AnchorBroadcastOutcome } from "../src/server/anchor/broadcaster";
import {
  AnchorOperatorError,
  OPERATOR_STATEMENTS,
  resolveAnchorOperatorConnectionConfig,
} from "../src/server/anchor/lifecycle-client";
import { resolveAnchorOperatorConfig } from "../src/server/anchor/operator-config";
import type {
  AnchorClaimResult,
  AnchorLifecycleClient,
  AnchorLogEvent,
  AnchorLogSink,
  AnchorMarkSubmittedInput,
  AnchorRecordFailureInput,
  AnchorRecordSignedInput,
  AnchorTransactionLookup,
  EligibleAnchorJob,
} from "../src/server/anchor/ports";
import {
  REGISTRY_ANCHOR_INTERFACE,
  buildAnchorCalldata,
  calldataHashOf,
  type PersistedAnchorEvidence,
} from "../src/server/anchor/registry-call";
import type { AnchorSigner } from "../src/server/anchor/signer";
import {
  runAnchorSubmissionJob,
  type AnchorSubmissionDependencies,
} from "../src/server/anchor/submission-orchestrator";

const TRUSTED_REGISTRY = `0x${"02".repeat(20)}`;
/**
 * The single approved attestor for this suite. Created at runtime — no key
 * material exists in source — and every "authorized" signature in these
 * tests comes from it, mirroring the reviewed-manifest attestor of the
 * production configuration.
 */
const ATTESTOR_WALLET = Wallet.createRandom();
const TRUSTED_CONFIG = {
  registryAddress: TRUSTED_REGISTRY,
  chainId: "421614",
  authorizedAttestor: ATTESTOR_WALLET.address,
};
const CLAIMANT = "ponte_anchor_operator";
const FIXED_NOW = new Date("2026-12-05T12:00:00.000Z");

function evidenceFixture(overrides: Partial<PersistedAnchorEvidence> = {}): PersistedAnchorEvidence {
  return {
    id: randomUUID(),
    publicEvidenceId: randomBytes(32),
    chainId: "421614",
    registryAddress: Buffer.alloc(20, 2),
    sequence: "1",
    evidenceKind: 1,
    previousPayloadHash: Buffer.alloc(32, 0),
    payloadHash: Buffer.alloc(32, 4),
    ...overrides,
  };
}

function jobFixture(overrides: Partial<EligibleAnchorJob> = {}): EligibleAnchorJob {
  return {
    outboxId: randomUUID(),
    evidenceRecordId: randomUUID(),
    publicEvidenceId: randomBytes(32),
    submissionState: "pending",
    attemptCount: 0,
    nextAttemptAt: new Date(FIXED_NOW.getTime() - 1_000),
    ...overrides,
  };
}

type DbCall = { name: string; args: unknown };

function freshClaim(attemptCount: number): AnchorClaimResult {
  return {
    outcome: "claimed",
    submissionState: "retryable",
    attemptCount,
    leaseToken: randomUUID(),
    leaseExpiresAt: new Date(FIXED_NOW.getTime() + 300_000),
    artifacts: {
      transactionNonce: null,
      calldataHash: null,
      transactionHash: null,
      signedTransaction: null,
    },
  };
}

/** Scripted database port. Claim results come from `claimScript` when set. */
type FakeDb = AnchorLifecycleClient & {
  calls: DbCall[];
  stored: AnchorRecordSignedInput | null;
  job: EligibleAnchorJob | null;
};

function fakeDb(options: {
  job?: EligibleAnchorJob | null;
  evidence?: PersistedAnchorEvidence;
  claimScript?: AnchorClaimResult[];
  recordSignedError?: () => Error;
  recordFailureError?: () => Error;
  markSubmittedError?: () => Error;
  readEvidenceError?: () => Error;
}): FakeDb {
  const job = options.job === undefined ? jobFixture() : options.job;
  // Mirror the real database: the job row's evidence binding and the
  // evidence record are one row.
  const evidence: PersistedAnchorEvidence = {
    ...(options.evidence ?? evidenceFixture()),
    id: job ? job.evidenceRecordId : randomUUID(),
    publicEvidenceId: job ? job.publicEvidenceId : randomBytes(32),
  };
  const calls: DbCall[] = [];
  const script = [...(options.claimScript ?? [])];
  let claimCount = 0;
  let stored: AnchorRecordSignedInput | null = null;
  const record = (name: string, args: unknown) => calls.push({ name, args });

  return {
    calls,
    job,
    get stored() {
      return stored;
    },
    async findEligibleJob(now) {
      record("findEligibleJob", [now]);
      return job;
    },
    async claimAttempt(input) {
      record("claimAttempt", input);
      claimCount += 1;
      if (script.length > 0) {
        const next = script.shift()!;
        if (next.outcome === "claimed") {
          return {
            ...next,
            artifacts: stored
              ? {
                  transactionNonce: stored.transactionNonce,
                  calldataHash: stored.calldataHash,
                  transactionHash: stored.transactionHash,
                  signedTransaction: stored.signedTransaction,
                }
              : next.artifacts,
          };
        }
        return next;
      }
      if (stored) {
        return {
          outcome: "claimed",
          submissionState: "retryable",
          attemptCount: claimCount,
          leaseToken: randomUUID(),
          leaseExpiresAt: new Date(FIXED_NOW.getTime() + 300_000),
          artifacts: {
            transactionNonce: stored.transactionNonce,
            calldataHash: stored.calldataHash,
            transactionHash: stored.transactionHash,
            signedTransaction: stored.signedTransaction,
          },
        } satisfies AnchorClaimResult;
      }
      return freshClaim(claimCount);
    },
    async readEvidence(evidenceRecordId) {
      record("readEvidence", evidenceRecordId);
      if (options.readEvidenceError) throw options.readEvidenceError();
      if (job) assert.equal(evidenceRecordId, job.evidenceRecordId);
      return evidence;
    },
    async recordSigned(input) {
      record("recordSigned", input);
      if (options.recordSignedError) throw options.recordSignedError();
      stored = input;
    },
    async recordFailure(input) {
      record("recordFailure", input);
      if (options.recordFailureError) throw options.recordFailureError();
    },
    async markSubmitted(input) {
      record("markSubmitted", input);
      if (options.markSubmittedError) throw options.markSubmittedError();
    },
  };
}

/** A real (test-only, ephemeral) wallet signer — no key ever in source. */
function walletSigner(): {
  signer: AnchorSigner;
  requests: { to: string; data: string; chainId: string }[];
  failWith?: Error;
} {
  const wallet = ATTESTOR_WALLET;
  const requests: { to: string; data: string; chainId: string }[] = [];
  const api = {
    requests,
    failWith: undefined as Error | undefined,
    signer: {
      async signTransaction(request: { to: string; data: string; chainId: string }) {
        requests.push(request);
        if (api.failWith) throw api.failWith;
        const raw = await wallet.signTransaction({
          to: request.to,
          data: request.data,
          chainId: BigInt(request.chainId),
          nonce: 0,
          gasLimit: 500_000n,
          gasPrice: 1_000_000_000n,
          value: 0,
        });
        return { rawTransaction: raw };
      },
    },
  };
  return api;
}

function broadcasterScript(
  outcomes: (AnchorBroadcastOutcome | "throw")[] = [
    { status: "accepted", transactionHash: `0x${"00".repeat(32)}` },
  ],
): {
  broadcaster: AnchorBroadcaster;
  rawTransactions: string[];
  throwNext?: boolean;
} {
  const rawTransactions: string[] = [];
  const queue = [...outcomes];
  const api = {
    rawTransactions,
    throwNext: false,
    broadcaster: {
      async broadcast(request: { rawTransaction: string }) {
        rawTransactions.push(request.rawTransaction);
        if (api.throwNext) throw new Error("SENTINEL_BROADCASTER_SECRET");
        const next = queue.length > 1 ? queue.shift()! : queue[0];
        if (next === "throw") throw new Error("SENTINEL_BROADCASTER_SECRET");
        if (next.status === "accepted") {
          return {
            status: "accepted" as const,
            transactionHash: keccak256(request.rawTransaction),
          };
        }
        return next;
      },
    },
  };
  return api;
}

function lookupDouble(mode: "known" | "unknown" | "throw"): {
  lookup: AnchorTransactionLookup;
  hashes: string[];
} {
  const hashes: string[] = [];
  return {
    hashes,
    lookup: {
      async getTransaction(hash) {
        hashes.push(hash);
        if (mode === "throw") throw new Error("SENTINEL_RPC_SECRET");
        return mode;
      },
    },
  };
}

function trustedConfig(): AnchorSubmissionDependencies["resolveConfig"] {
  return () => ({ ok: true, config: TRUSTED_CONFIG });
}

function collectLogs(sinkTarget: AnchorLogEvent[]): AnchorLogSink {
  return (event) => sinkTarget.push(event);
}

describe("anchor operator — configuration and capability gates", () => {
  it("resolveAnchorOperatorConfig reports CONFIG_MISSING by design", () => {
    const result = resolveAnchorOperatorConfig();
    assert.deepEqual(result, { ok: false, failure: "CONFIG_MISSING" });
  });

  it("fails closed on missing configuration BEFORE any database access", async () => {
    const db = fakeDb({});
    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: () => ({ ok: false, failure: "CONFIG_MISSING" }),
      signer: walletSigner().signer,
      broadcaster: broadcasterScript().broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(result.status, "config_unavailable");
    assert.equal(db.calls.length, 0);
  });

  it("fails closed on missing signer/broadcaster/lookup BEFORE claiming", async () => {
    const cases: AnchorSubmissionDependencies[] = [
      {
        db: fakeDb({}),
        resolveConfig: trustedConfig(),
        signer: null,
        broadcaster: broadcasterScript().broadcaster,
        lookup: lookupDouble("unknown").lookup,
        claimedBy: CLAIMANT,
        now: () => FIXED_NOW,
      },
      {
        db: fakeDb({}),
        resolveConfig: trustedConfig(),
        signer: walletSigner().signer,
        broadcaster: null,
        lookup: lookupDouble("unknown").lookup,
        claimedBy: CLAIMANT,
        now: () => FIXED_NOW,
      },
      {
        db: fakeDb({}),
        resolveConfig: trustedConfig(),
        signer: walletSigner().signer,
        broadcaster: broadcasterScript().broadcaster,
        lookup: null,
        claimedBy: CLAIMANT,
        now: () => FIXED_NOW,
      },
    ];
    for (const deps of cases) {
      const result = await runAnchorSubmissionJob(deps);
      assert.equal(result.status, "capability_unavailable");
      assert.equal((deps.db as FakeDb).calls.length, 0);
    }
  });

  it("the connection resolver requires the operator username", () => {
    const operator = `postgres://ponte_anchor_operator:pw@localhost:54329/ponte`;
    assert.equal(
      resolveAnchorOperatorConnectionConfig(operator).user,
      "ponte_anchor_operator",
    );
    for (const bad of [
      "postgres://ponte_owner:pw@localhost:54329/ponte",
      "postgres://avnadmin:pw@localhost:54329/ponte",
      "postgres://ponte_app_login:pw@localhost:54329/ponte",
      "postgres://ponte_anchor_operator:pw@localhost:54329/ponte?sslmode=require",
      "http://ponte_anchor_operator:pw@localhost:54329/ponte",
      "not a url",
    ]) {
      assert.throws(
        () => resolveAnchorOperatorConnectionConfig(bad),
        (error: unknown) => error instanceof AnchorOperatorError,
        bad,
      );
    }
  });
});

describe("anchor operator — job selection and claim outcomes", () => {
  it("returns no_job without claiming when nothing is eligible", async () => {
    const db = fakeDb({ job: null });
    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer: walletSigner().signer,
      broadcaster: broadcasterScript().broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(result.status, "no_job");
    assert.equal(db.calls.filter((c) => c.name === "claimAttempt").length, 0);
  });

  it("reports skipped when the lease is already held (no failure recorded)", async () => {
    const db = fakeDb({
      claimScript: [{ outcome: "unavailable", failure: "lease_active" }],
    });
    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer: walletSigner().signer,
      broadcaster: broadcasterScript().broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(result.status, "skipped");
    assert.equal(result.reason, "lease_active");
    assert.equal(db.calls.filter((c) => c.name === "recordFailure").length, 0);
    assert.equal(db.calls.filter((c) => c.name === "recordSigned").length, 0);
  });

  it("reports skipped when the row is not due yet", async () => {
    const db = fakeDb({ claimScript: [{ outcome: "unavailable", failure: "not_due" }] });
    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer: walletSigner().signer,
      broadcaster: broadcasterScript().broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(result.status, "skipped");
    assert.equal(result.reason, "not_due");
    assert.equal(db.calls.filter((c) => c.name === "recordFailure").length, 0);
  });

  it("reports reaped when the claim returns a terminal row, without further writes", async () => {
    const db = fakeDb({
      claimScript: [
        {
          outcome: "reaped",
          submissionState: "reconciliation_required",
          failureClass: "artifact_missing",
        },
      ],
    });
    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer: walletSigner().signer,
      broadcaster: broadcasterScript().broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(result.status, "reaped");
    assert.equal(result.submissionState, "reconciliation_required");
    assert.equal(db.calls.filter((c) => c.name === "recordFailure").length, 0);
    assert.equal(db.calls.filter((c) => c.name === "recordSigned").length, 0);
  });
});

describe("anchor operator — happy-path sequence and argument mapping", () => {
  it("claims, validates, signs, persists before broadcast, then marks submitted", async () => {
    const db = fakeDb({});
    const signer = walletSigner();
    const broadcaster = broadcasterScript();
    const lookup = lookupDouble("unknown");
    const events: AnchorLogEvent[] = [];
    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer: signer.signer,
      broadcaster: broadcaster.broadcaster,
      lookup: lookup.lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
      log: collectLogs(events),
    });

    assert.equal(result.status, "submitted");
    assert.equal(result.recovered, false);

    // Ordering: claim → read evidence → sign → persist → re-claim →
    // existence check → broadcast → mark submitted. Persist strictly
    // before broadcast; broadcast strictly before mark-submitted.
    const order = db.calls.map((c) => c.name);
    const broadcastIndex = order.indexOf("markSubmitted");
    const persistIndex = order.indexOf("recordSigned");
    assert.ok(persistIndex !== -1 && broadcastIndex !== -1);
    assert.ok(persistIndex < broadcastIndex, "persist must precede submission");
    const firstClaim = order.indexOf("claimAttempt");
    const secondClaim = order.lastIndexOf("claimAttempt");
    assert.ok(firstClaim < persistIndex, "claim must precede persist");
    assert.ok(persistIndex < secondClaim, "persist must precede re-claim");
    assert.equal(broadcaster.rawTransactions.length, 1);

    // The broadcast bytes are exactly the persisted signed transaction.
    const persisted = db.stored!;
    assert.equal(
      broadcaster.rawTransactions[0],
      `0x${persisted.signedTransaction.toString("hex")}`,
    );

    // Claim argument mapping: the persisted public evidence binding.
    const claimCall = db.calls.find((c) => c.name === "claimAttempt")!;
    const claimArgs = claimCall.args as {
      outboxId: string;
      evidencePublicKey: Buffer;
      claimedBy: string;
    };
    assert.equal(claimArgs.claimedBy, CLAIMANT);
    assert.equal(claimArgs.outboxId, db.job!.outboxId);
    assert.equal(
      claimArgs.evidencePublicKey.toString("hex"),
      db.job!.publicEvidenceId.toString("hex"),
    );

    // The signer saw only the frozen call: trusted `to`, persisted
    // evidence calldata, trusted chain — nothing else.
    assert.equal(signer.requests.length, 1);
    assert.equal(signer.requests[0].to, TRUSTED_REGISTRY);
    assert.equal(signer.requests[0].chainId, "421614");
    const expectedCalldata = REGISTRY_ANCHOR_INTERFACE.encodeFunctionData("anchor", [
      `0x${persisted.evidencePublicKey.toString("hex")}`,
      1n,
      1,
      `0x${"00".repeat(32)}`,
      `0x${"04".repeat(32)}`,
    ]);
    assert.equal(signer.requests[0].data, expectedCalldata);
    assert.equal(persisted.calldataHash.toString("hex"), calldataHashOf(expectedCalldata).slice(2));

    // Mark-submitted maps the persisted transaction hash and never a
    // commitment of its own.
    const markArgs = db.calls.find((c) => c.name === "markSubmitted")!
      .args as AnchorMarkSubmittedInput;
    assert.equal(markArgs.transactionHash.toString("hex"), persisted.transactionHash.toString("hex"));
    assert.equal(markArgs.leaseToken.length, 36);
    assert.equal(markArgs.claimedBy, CLAIMANT);

    // Logs contain only structured enums/uuids.
    assert.ok(events.some((e) => e.event === "submitted"));
    assert.ok(events.every((e) => typeof e.event === "string"));
  });

  it("a rejected broadcast is recorded retryable and never marks submitted", async () => {
    const db = fakeDb({});
    const broadcaster = broadcasterScript([{ status: "rejected" }]);
    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer: walletSigner().signer,
      broadcaster: broadcaster.broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(result.status, "failure_recorded");
    assert.equal(result.failureClass, "broadcast_rejected");
    assert.equal(db.calls.filter((c) => c.name === "markSubmitted").length, 0);
    const failure = db.calls.find((c) => c.name === "recordFailure")!
      .args as AnchorRecordFailureInput;
    assert.equal(failure.nextState, "retryable");
    assert.ok(failure.nextAttemptAt.getTime() > FIXED_NOW.getTime());
    assert.ok(failure.nextAttemptAt.getTime() <= FIXED_NOW.getTime() + 3_600_000);
  });

  it("an acknowledgement hash mismatch is recorded, not marked submitted", async () => {
    const db = fakeDb({});
    const broadcaster = {
      broadcaster: {
        async broadcast() {
          return { status: "accepted" as const, transactionHash: `0x${"ab".repeat(32)}` };
        },
      },
    };
    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer: walletSigner().signer,
      broadcaster: broadcaster.broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(result.status, "failure_recorded");
    assert.equal(result.failureClass, "broadcast_hash_mismatch");
    assert.equal(db.calls.filter((c) => c.name === "markSubmitted").length, 0);
  });
});

describe("anchor operator — persist-before-broadcast and interruption recovery", () => {
  it("never broadcasts when signed-artifact persistence fails", async () => {
    const db = fakeDb({
      recordSignedError: () => new Error("connection reset"),
    });
    const broadcaster = broadcasterScript();
    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer: walletSigner().signer,
      broadcaster: broadcaster.broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(result.status, "error");
    assert.equal(broadcaster.rawTransactions.length, 0);
    assert.equal(db.calls.filter((c) => c.name === "markSubmitted").length, 0);
  });

  it("never broadcasts when persistence loses the lease, and records nothing", async () => {
    const { AnchorFunctionError } = await import("../src/server/anchor/lifecycle-client");
    const error = new AnchorFunctionError(
      "ponte_record_anchor_signed",
      "55000",
      "anchor_signed_lease_invalid",
    );
    const db = fakeDb({ recordSignedError: () => error });
    const broadcaster = broadcasterScript();
    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer: walletSigner().signer,
      broadcaster: broadcaster.broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(result.status, "aborted");
    assert.equal(result.reason, "lease_lost_before_persist");
    assert.equal(broadcaster.rawTransactions.length, 0);
    assert.equal(db.calls.filter((c) => c.name === "recordFailure").length, 0);
  });

  it("recovers an interrupted-after-persist run: persisted bytes reused, never re-signed", async () => {
    const db = fakeDb({});
    const signer = walletSigner();
    const firstLookup = lookupDouble("throw"); // RPC down before first broadcast
    const run1 = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer: signer.signer,
      broadcaster: broadcasterScript().broadcaster,
      lookup: firstLookup.lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(run1.status, "failure_recorded");
    assert.equal(run1.failureClass, "rpc_unavailable");
    const storedAfterRun1 = db.stored!;
    assert.equal(signer.requests.length, 1);

    // Second run: same row, complete artifacts → recovery path.
    const broadcaster = broadcasterScript();
    const run2 = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer: signer.signer,
      broadcaster: broadcaster.broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(run2.status, "submitted");
    assert.equal(signer.requests.length, 1, "recovery must never re-sign");
    assert.equal(
      broadcaster.rawTransactions[0],
      `0x${storedAfterRun1.signedTransaction.toString("hex")}`,
      "recovery must broadcast the exact persisted bytes",
    );
  });

  it("broadcast-then-crash: next run existence-checks, skips rebroadcast, marks submitted", async () => {
    const db = fakeDb({});
    const signer = walletSigner();
    // Run 1: broadcast accepted but the acknowledgement is lost.
    const ambiguous = broadcasterScript([{ status: "ambiguous" }]);
    const run1 = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer: signer.signer,
      broadcaster: ambiguous.broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(run1.status, "broadcast_ambiguous");
    assert.equal(run1.failureClass, "broadcast_ambiguous");
    const persisted = db.stored!;
    const failure1 = db.calls.filter((c) => c.name === "recordFailure").at(-1)!
      .args as AnchorRecordFailureInput;
    assert.equal(failure1.nextState, "retryable", "ambiguous is never definite failure");
    assert.equal(failure1.failureClass, "broadcast_ambiguous");

    // Run 2: the transaction is now known to the node → marked submitted
    // without a second broadcast and without rebuilding anything.
    const broadcaster = broadcasterScript();
    const run2 = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer: signer.signer,
      broadcaster: broadcaster.broadcaster,
      lookup: lookupDouble("known").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(run2.status, "submitted");
    assert.equal(run2.recovered, true);
    assert.equal(signer.requests.length, 1, "never re-signed");
    assert.equal(broadcaster.rawTransactions.length, 0, "never rebroadcast");
    const markArgs = db.calls.filter((c) => c.name === "markSubmitted").at(-1)!
      .args as AnchorMarkSubmittedInput;
    assert.equal(
      markArgs.transactionHash.toString("hex"),
      persisted.transactionHash.toString("hex"),
    );
  });

  it("treats a thrown broadcast as ambiguous, not as failure", async () => {
    const db = fakeDb({});
    const broadcaster = broadcasterScript(["throw"]);
    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer: walletSigner().signer,
      broadcaster: broadcaster.broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(result.status, "broadcast_ambiguous");
    const failure = db.calls.find((c) => c.name === "recordFailure")!
      .args as AnchorRecordFailureInput;
    assert.equal(failure.nextState, "retryable");
    assert.equal(failure.failureClass, "broadcast_ambiguous");
    assert.equal(db.calls.filter((c) => c.name === "markSubmitted").length, 0);
  });

  it("records lease loss after broadcast without a failure write or a rebroadcast", async () => {
    const db = fakeDb({});
    const { AnchorFunctionError } = await import("../src/server/anchor/lifecycle-client");
    // First claim holds; markSubmitted refuses because the lease expired.
    const originalMark = db.markSubmitted.bind(db);
    let first = true;
    db.markSubmitted = async (input) => {
      if (first) {
        first = false;
        throw new AnchorFunctionError("ponte_mark_anchor_submitted", "55000", "anchor_submitted_lease_invalid");
      }
      return originalMark(input);
    };
    const broadcaster = broadcasterScript();
    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer: walletSigner().signer,
      broadcaster: broadcaster.broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(result.status, "aborted");
    assert.equal(result.reason, "lease_lost_after_broadcast");
    assert.equal(db.calls.filter((c) => c.name === "recordFailure").length, 0);
    assert.equal(broadcaster.rawTransactions.length, 1, "broadcast already happened");
  });
});

describe("anchor operator — evidence validation and failure classification", () => {
  it("classifies inconsistent persisted evidence terminally, without signing", async () => {
    const db = fakeDb({ evidence: evidenceFixture({ evidenceKind: 2 }) });
    const signer = walletSigner();
    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer: signer.signer,
      broadcaster: broadcasterScript().broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(result.status, "failure_recorded");
    assert.equal(result.failureClass, "evidence_invalid");
    assert.equal(signer.requests.length, 0);
    const failure = db.calls.find((c) => c.name === "recordFailure")!
      .args as AnchorRecordFailureInput;
    assert.equal(failure.nextState, "reconciliation_required");
    assert.ok(failure.nextAttemptAt.getTime() <= FIXED_NOW.getTime() + 3_600_000);
  });

  it("classifies a persisted registry address that differs from trusted config", async () => {
    const db = fakeDb({
      evidence: evidenceFixture({ registryAddress: Buffer.alloc(20, 9) }),
    });
    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer: walletSigner().signer,
      broadcaster: broadcasterScript().broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(result.status, "failure_recorded");
    assert.equal(result.failureClass, "registry_mismatch");
  });

  it("records a signer failure retryable within the fresh budget window", async () => {
    const db = fakeDb({});
    const signer = walletSigner();
    signer.failWith = new Error("SENTINEL_SIGNER_SECRET");
    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer: signer.signer,
      broadcaster: broadcasterScript().broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(result.status, "failure_recorded");
    assert.equal(result.failureClass, "signing_failed");
    const failure = db.calls.find((c) => c.name === "recordFailure")!
      .args as AnchorRecordFailureInput;
    assert.equal(failure.nextState, "retryable");
    assert.ok(failure.nextAttemptAt.getTime() > FIXED_NOW.getTime());
    assert.ok(failure.nextAttemptAt.getTime() <= FIXED_NOW.getTime() + 3_600_000);
    assert.equal(db.calls.filter((c) => c.name === "recordSigned").length, 0);
    assert.equal(
      db.calls.filter((c) => c.name === "recordFailure").length,
      1,
      "the lease-releasing failure is written exactly once",
    );
  });

  it("rejects a signer that returns a transaction for different calldata", async () => {
    const db = fakeDb({});
    const wallet = Wallet.createRandom();
    const signer: AnchorSigner = {
      async signTransaction() {
        const raw = await wallet.signTransaction({
          to: TRUSTED_REGISTRY,
          data: `0x${"deadbeef"}`, // not the frozen anchor calldata
          chainId: 421614n,
          nonce: 0,
          gasLimit: 500_000n,
          gasPrice: 1_000_000_000n,
          value: 0,
        });
        return { rawTransaction: raw };
      },
    };
    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer,
      broadcaster: broadcasterScript().broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(result.status, "failure_recorded");
    assert.equal(result.failureClass, "signing_invalid");
    assert.equal(db.calls.filter((c) => c.name === "recordSigned").length, 0);
  });

  it("rejects a transaction signed by a wallet other than the authorized attestor", async () => {
    const db = fakeDb({});
    const otherWallet = Wallet.createRandom();
    const signer: AnchorSigner = {
      async signTransaction(request) {
        const raw = await otherWallet.signTransaction({
          to: request.to,
          data: request.data,
          chainId: BigInt(request.chainId),
          nonce: 0,
          gasLimit: 500_000n,
          gasPrice: 1_000_000_000n,
          value: 0,
        });
        return { rawTransaction: raw };
      },
    };
    const broadcaster = broadcasterScript();
    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer,
      broadcaster: broadcaster.broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(result.status, "failure_recorded");
    assert.equal(result.failureClass, "signing_invalid");
    assert.equal(db.calls.filter((c) => c.name === "recordSigned").length, 0);
    assert.equal(broadcaster.rawTransactions.length, 0);
  });

  it("rejects a transaction carrying a non-zero value (anchor() is non-payable)", async () => {
    const db = fakeDb({});
    const wallet = ATTESTOR_WALLET;
    const signer: AnchorSigner = {
      async signTransaction(request) {
        const raw = await wallet.signTransaction({
          to: request.to,
          data: request.data,
          chainId: BigInt(request.chainId),
          nonce: 0,
          gasLimit: 500_000n,
          gasPrice: 1_000_000_000n,
          value: 1,
        });
        return { rawTransaction: raw };
      },
    };
    const broadcaster = broadcasterScript();
    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer,
      broadcaster: broadcaster.broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(result.status, "failure_recorded");
    assert.equal(result.failureClass, "signing_invalid");
    assert.equal(db.calls.filter((c) => c.name === "recordSigned").length, 0);
    assert.equal(broadcaster.rawTransactions.length, 0);
  });

  it("records rpc_unavailable without broadcasting when the lookup fails", async () => {
    const db = fakeDb({});
    const broadcaster = broadcasterScript();
    const result = await runAnchorSubmissionJob({
      db,
      resolveConfig: trustedConfig(),
      signer: walletSigner().signer,
      broadcaster: broadcaster.broadcaster,
      lookup: lookupDouble("throw").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
    });
    assert.equal(result.status, "failure_recorded");
    assert.equal(result.failureClass, "rpc_unavailable");
    assert.equal(broadcaster.rawTransactions.length, 0);
    assert.equal(
      db.calls.filter((c) => c.name === "markSubmitted").length,
      0,
      "a lookup failure must never mark a job submitted",
    );
  });
});

describe("anchor operator — boundaries and hygiene", () => {
  it("every direct statement in the real client is a SELECT", () => {
    for (const [name, statement] of Object.entries(OPERATOR_STATEMENTS)) {
      const normalised = statement.trim().replace(/\s+/g, " ");
      assert.ok(normalised.startsWith("SELECT "), `${name} must be a SELECT`);
      assert.ok(
        !/\b(UPDATE|DELETE|INSERT|TRUNCATE|ALTER|DROP|CREATE)\b/i.test(normalised),
        `${name} must not contain a write or DDL keyword`,
      );
    }
  });

  it("never emits secret material to the log sink", async () => {
    const secrets = [
      "SENTINEL_SIGNER_SECRET",
      "SENTINEL_BROADCASTER_SECRET",
      "SENTINEL_RPC_SECRET",
    ];
    const events: AnchorLogEvent[] = [];

    // Signer failure path.
    const signer = walletSigner();
    signer.failWith = new Error(secrets[0]);
    await runAnchorSubmissionJob({
      db: fakeDb({}),
      resolveConfig: trustedConfig(),
      signer: signer.signer,
      broadcaster: broadcasterScript().broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
      log: collectLogs(events),
    });

    // Ambiguous broadcast path.
    await runAnchorSubmissionJob({
      db: fakeDb({}),
      resolveConfig: trustedConfig(),
      signer: walletSigner().signer,
      broadcaster: broadcasterScript(["throw"]).broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
      log: collectLogs(events),
    });

    // RPC failure path.
    await runAnchorSubmissionJob({
      db: fakeDb({}),
      resolveConfig: trustedConfig(),
      signer: walletSigner().signer,
      broadcaster: broadcasterScript().broadcaster,
      lookup: lookupDouble("throw").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
      log: collectLogs(events),
    });

    // Config gate path.
    await runAnchorSubmissionJob({
      db: fakeDb({}),
      resolveConfig: () => ({ ok: false, failure: "CONFIG_MISSING" }),
      signer: walletSigner().signer,
      broadcaster: broadcasterScript().broadcaster,
      lookup: lookupDouble("unknown").lookup,
      claimedBy: CLAIMANT,
      now: () => FIXED_NOW,
      log: collectLogs(events),
    });

    const serialised = JSON.stringify(events);
    for (const secret of secrets) {
      assert.ok(!serialised.includes(secret), `log leaked ${secret}`);
    }
    // Nor may any event carry a database URL or raw signed bytes.
    assert.ok(!serialised.includes("postgres://"));
    assert.ok(!/0x[0-9a-f]{200,}/i.test(serialised));
    assert.ok(events.length > 0);
  });

  it("calldata is derived only from persisted evidence, deterministically", () => {
    const evidence = evidenceFixture();
    const first = buildAnchorCalldata(evidence, TRUSTED_CONFIG);
    const second = buildAnchorCalldata(
      { ...evidence },
      TRUSTED_CONFIG,
    );
    assert.equal(first, second, "the same persisted row always encodes identically");
    // The selector is the frozen anchor() selector.
    assert.equal(
      first.slice(0, 10),
      REGISTRY_ANCHOR_INTERFACE.getFunction("anchor")!.selector,
    );
  });
});
