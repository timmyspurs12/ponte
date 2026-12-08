/**
 * PR-B: anchor operator CLI and real-database integration coverage.
 *
 * These tests exercise the production `createAnchorOperatorClient` against a
 * disposable local database under the real `ponte_anchor_operator` LOGIN —
 * the connection URL names the operator, `current_user` is asserted, and the
 * provisioning grants are what make the run possible. Signing, broadcasting
 * and the read-only lookup stay injected fakes: no network, no chain, no
 * approved production capability is simulated as working.
 *
 * The suite requires `PONTE_BOOTSTRAP_DATABASE_URL` (to grant the operator
 * role a login password for the test) and the fixture scope; it skips with
 * an explanation when either is absent.
 */

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Wallet, Transaction, keccak256 } from "ethers";
import {
  createAnchorOperatorClient,
  type AnchorOperatorClient,
} from "../src/server/anchor/lifecycle-client";
import type { AnchorBroadcaster } from "../src/server/anchor/broadcaster";
import type { AnchorSigner } from "../src/server/anchor/signer";
import type { AnchorTransactionLookup } from "../src/server/anchor/ports";
import {
  buildAnchorCalldata,
  calldataHashOf,
  type PersistedAnchorEvidence,
} from "../src/server/anchor/registry-call";
import { runAnchorSubmissionJob } from "../src/server/anchor/submission-orchestrator";
import { fixtureScopeAvailable, fixtures } from "./helpers/fixtures";
import {
  artifactsAreComplete,
  readOutboxRow,
  seedAnchorRow,
  type AnchorRow,
} from "./helpers/anchor-fixtures";
import { safePool } from "./helpers/safe-pool";

const bootstrapUrl = process.env.PONTE_BOOTSTRAP_DATABASE_URL;
const integrationEnabled = Boolean(bootstrapUrl) && fixtureScopeAvailable();
const skip = integrationEnabled
  ? false
  : "requires PONTE_BOOTSTRAP_DATABASE_URL and PONTE_TEST_ADMIN_DATABASE_URL";

const CLAIMANT = "ponte_anchor_operator";
/** Matches `seedAnchorRow`'s registry (0x02…02); injected as trusted config. */
const TRUSTED_CONFIG = {
  registryAddress: `0x${"02".repeat(20)}`,
  chainId: "421614",
};

function operatorConnectionString(base: string, password: string): string {
  const url = new URL(base);
  url.username = CLAIMANT;
  url.password = password;
  url.search = "";
  url.hash = "";
  return url.toString();
}

/** An ephemeral wallet signer: no key material exists outside the process. */
function walletSigner(): { signer: AnchorSigner; requests: string[] } {
  const wallet = Wallet.createRandom();
  const requests: string[] = [];
  return {
    requests,
    signer: {
      async signTransaction(request) {
        requests.push(request.data);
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
}

function acceptedBroadcaster(): {
  broadcaster: AnchorBroadcaster;
  rawTransactions: string[];
} {
  const rawTransactions: string[] = [];
  return {
    rawTransactions,
    broadcaster: {
      async broadcast(request) {
        rawTransactions.push(request.rawTransaction);
        return {
          status: "accepted",
          transactionHash: keccak256(request.rawTransaction),
        };
      },
    },
  };
}

function lookupDouble(mode: "known" | "unknown"): AnchorTransactionLookup {
  return {
    async getTransaction() {
      return mode;
    },
  };
}

/**
 * Pushes every other eligible row out of the claim window so an
 * orchestrator run in these tests claims exactly the seeded row (earlier
 * suites leave their own pending rows behind; production would happily
 * claim those instead).
 */
async function scopeEligibleRow(outboxId: string): Promise<void> {
  await fixtures(
    `UPDATE evidence_outbox
        SET next_attempt_at = now() + interval '1 day'
      WHERE submission_state IN ('pending', 'retryable') AND id <> $1`,
    [outboxId],
  );
}

function baseDeps(overrides: {
  db: AnchorOperatorClient;
  signer: AnchorSigner;
  broadcaster: AnchorBroadcaster;
  lookup: AnchorTransactionLookup;
}) {
  return {
    resolveConfig: () => ({ ok: true as const, config: TRUSTED_CONFIG }),
    claimedBy: CLAIMANT,
    now: () => new Date(),
    ...overrides,
  };
}

describe("anchor operator — CLI fail-closed entry point", () => {
  it("refuses to run without an approved deployment manifest", () => {
    const result = spawnSync(
      process.execPath,
      ["--env-file-if-exists=.env.local", "--import", "tsx", "scripts/anchor-operator.ts"],
      { encoding: "utf8", cwd: process.cwd(), env: { ...process.env } },
    );
    assert.equal(result.status, 1, "the CLI must refuse with a non-zero exit");
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    assert.match(output, /CONFIG_MISSING/);
    assert.ok(!output.includes("postgres://"), "no database URL may be printed");
    assert.ok(!output.includes("password"), "no credential material may be printed");
  });
});

describe("anchor operator — production client against the real database", { skip }, () => {
  const password = randomUUID();
  let operatorUrl: string;
  let client!: AnchorOperatorClient;

  before(async () => {
    const admin = safePool({ connectionString: bootstrapUrl, max: 1 });
    try {
      await admin.query(`ALTER ROLE ${CLAIMANT} PASSWORD '${password}'`);
    } finally {
      await admin.end();
    }
    assert.ok(process.env.DATABASE_URL, "DATABASE_URL is required");
    operatorUrl = operatorConnectionString(process.env.DATABASE_URL, password);
    client = createAnchorOperatorClient(operatorUrl);
    await client.assertIdentity();
  });

  after(async () => {
    await client?.close().catch(() => {});
    const admin = safePool({ connectionString: bootstrapUrl, max: 1 });
    try {
      await admin.query(`ALTER ROLE ${CLAIMANT} PASSWORD NULL`);
    } finally {
      await admin.end();
    }
  });

  it("the connection asserts current_user = ponte_anchor_operator", async () => {
    const pool = safePool({ connectionString: operatorUrl, max: 1 });
    try {
      const result = await pool.query("SELECT current_user AS principal");
      assert.equal(result.rows[0].principal, CLAIMANT);
    } finally {
      await pool.end();
    }
  });

  it("the operator cannot UPDATE or DELETE lifecycle tables directly (42501)", async () => {
    const row = await seedAnchorRow();
    const pool = safePool({ connectionString: operatorUrl, max: 1 });
    try {
      await assert.rejects(
        pool.query("UPDATE evidence_outbox SET attempt_count = 0 WHERE id = $1", [
          row.outboxId,
        ]),
        (error: { code?: string }) => error.code === "42501",
      );
      await assert.rejects(
        pool.query("UPDATE route_decision_evidence SET sequence = 2 WHERE id = $1", [
          row.evidenceId,
        ]),
        (error: { code?: string }) => error.code === "42501",
      );
      await assert.rejects(
        pool.query("DELETE FROM evidence_outbox WHERE id = $1", [row.outboxId]),
        (error: { code?: string }) => error.code === "42501",
      );
    } finally {
      await pool.end();
      await fixtures("DELETE FROM evidence_outbox WHERE id = $1", [row.outboxId]);
    }
  });

  it("runs the full lifecycle through the real client: claim → persist → submitted", async () => {
    const row = await seedAnchorRow();
    await scopeEligibleRow(row.outboxId);
    const signer = walletSigner();
    const broadcaster = acceptedBroadcaster();

    const result = await runAnchorSubmissionJob(
      baseDeps({
        db: client,
        signer: signer.signer,
        broadcaster: broadcaster.broadcaster,
        lookup: lookupDouble("unknown"),
      }),
    );
    assert.equal(result.status, "submitted");
    assert.equal(result.recovered, false);

    // The signed bytes were persisted before the (fake) broadcast: the
    // broadcaster received exactly what the row now stores.
    const stored = await readOutboxRow(row.outboxId);
    assert.equal(stored.submission_state, "submitted");
    assert.ok(artifactsAreComplete(stored));
    assert.equal(stored.lease_token, null, "mark_submitted releases the lease");
    assert.equal(stored.attempt_count, 1, "one fresh claim");
    assert.ok(stored.submitted_at !== null);
    assert.equal(stored.last_failure_class, null);
    assert.equal(
      broadcaster.rawTransactions[0],
      `0x${(stored.signed_transaction as Buffer).toString("hex")}`,
      "broadcast bytes are the persisted bytes",
    );

    // Confirmation is never written from a broadcast response.
    const confirmations = await fixtures(
      "SELECT confirmed_at, confirmed_block_number FROM evidence_outbox WHERE id = $1",
      [row.outboxId],
    );
    assert.equal(confirmations.rows[0].confirmed_at, null);
    assert.equal(confirmations.rows[0].confirmed_block_number, null);

    // The persisted evidence commitment was never regenerated.
    const evidence = await fixtures(
      "SELECT public_evidence_id, sequence, payload_hash, previous_payload_hash FROM route_decision_evidence WHERE id = $1",
      [row.evidenceId],
    );
    assert.equal(
      (evidence.rows[0].public_evidence_id as Buffer).toString("hex"),
      row.publicEvidenceId.toString("hex"),
    );
    // `sequence` is a 64-bit integer: node-pg surfaces it as a string.
    assert.equal(Number(evidence.rows[0].sequence), 1);

    // The submitted row is no longer eligible for another claim.
    const next = await client.findEligibleJob(new Date());
    assert.ok(next === null || next.outboxId !== row.outboxId);
  });

  it("classifies a signer failure through the real record function", async () => {
    const row = await seedAnchorRow();
    await scopeEligibleRow(row.outboxId);
    const failingSigner: AnchorSigner = {
      async signTransaction() {
        throw new Error("signer unavailable");
      },
    };
    const result = await runAnchorSubmissionJob(
      baseDeps({
        db: client,
        signer: failingSigner,
        broadcaster: acceptedBroadcaster().broadcaster,
        lookup: lookupDouble("unknown"),
      }),
    );
    assert.equal(result.status, "failure_recorded");
    assert.equal(result.failureClass, "signing_failed");

    const stored = await readOutboxRow(row.outboxId);
    assert.equal(stored.submission_state, "retryable");
    assert.equal(stored.last_failure_class, "signing_failed");
    assert.equal(stored.lease_token, null, "the failure record releases the lease");
    assert.ok(stored.next_attempt_at !== null);
    assert.ok(
      stored.next_attempt_at!.getTime() > Date.now(),
      "retry is scheduled in the future",
    );
    assert.ok(
      stored.next_attempt_at!.getTime() <= Date.now() + 3_600_000,
      "retry stays within the one-hour cap",
    );
  });

  it("recovers an interrupted-after-persist run without re-signing", async () => {
    const row = await seedAnchorRow();
    await scopeEligibleRow(row.outboxId);

    // Simulate the interruption boundary: the orchestrator claimed and
    // persisted, then died before any broadcast.
    const evidence = evidenceFromSeed(row);
    const calldata = buildAnchorCalldata(evidence, TRUSTED_CONFIG);
    const wallet = Wallet.createRandom();
    const raw = await wallet.signTransaction({
      to: TRUSTED_CONFIG.registryAddress,
      data: calldata,
      chainId: 421614n,
      nonce: 3,
      gasLimit: 500_000n,
      gasPrice: 1_000_000_000n,
      value: 0,
    });
    const parsed = Transaction.from(raw);
    const claim = await client.claimAttempt({
      outboxId: row.outboxId,
      evidencePublicKey: row.publicEvidenceId,
      claimedBy: CLAIMANT,
    });
    assert.equal(claim.outcome, "claimed");
    await client.recordSigned({
      outboxId: row.outboxId,
      evidencePublicKey: row.publicEvidenceId,
      leaseToken: claim.outcome === "claimed" ? claim.leaseToken : "",
      claimedBy: CLAIMANT,
      transactionNonce: String(parsed.nonce),
      calldataHash: Buffer.from(calldataHashOf(calldata).slice(2), "hex"),
      transactionHash: Buffer.from(parsed.hash!.slice(2), "hex"),
      signedTransaction: Buffer.from(raw.slice(2), "hex"),
    });
    // `record_signed` released the lease; the row is retryable with
    // complete artifacts — exactly the recovery shape.

    // The next run: no signer call, no rebroadcast of anything else, and
    // the known transaction is marked submitted.
    const signer = walletSigner();
    const broadcaster = acceptedBroadcaster();
    const result = await runAnchorSubmissionJob(
      baseDeps({
        db: client,
        signer: signer.signer,
        broadcaster: broadcaster.broadcaster,
        lookup: lookupDouble("known"),
      }),
    );
    assert.equal(result.status, "submitted");
    assert.equal(result.recovered, true);
    assert.equal(signer.requests.length, 0, "recovery must never re-sign");
    assert.equal(broadcaster.rawTransactions.length, 0, "known tx is not rebroadcast");

    const stored = await readOutboxRow(row.outboxId);
    assert.equal(stored.submission_state, "submitted");
    assert.equal(
      stored.transaction_hash!.toString("hex"),
      parsed.hash!.slice(2),
      "the persisted transaction hash is unchanged",
    );
  });

  it("takes over an expired lease but refuses an active one", async () => {
    const row = await seedAnchorRow();
    const first = await client.claimAttempt({
      outboxId: row.outboxId,
      evidencePublicKey: row.publicEvidenceId,
      claimedBy: "anchor-test-owner-a",
    });
    assert.equal(first.outcome, "claimed");

    // A second claimant must be refused while the lease is live.
    const second = await client.claimAttempt({
      outboxId: row.outboxId,
      evidencePublicKey: row.publicEvidenceId,
      claimedBy: "anchor-test-owner-b",
    });
    assert.deepEqual(second, { outcome: "unavailable", failure: "lease_active" });

    // After expiry the row is claimable by the next owner.
    await fixtures(
      `UPDATE evidence_outbox
          SET lease_acquired_at = now() - interval '2 minutes',
              lease_expires_at = now() - interval '1 minute'
        WHERE id = $1`,
      [row.outboxId],
    );
    const third = await client.claimAttempt({
      outboxId: row.outboxId,
      evidencePublicKey: row.publicEvidenceId,
      claimedBy: "anchor-test-owner-b",
    });
    assert.equal(third.outcome, "claimed");
    if (third.outcome === "claimed") {
      assert.notEqual(third.leaseToken, first.outcome === "claimed" ? first.leaseToken : null);
    }

    // Cleanup: back to a pristine pending row for the rest of the suite.
    await fixtures(
      `UPDATE evidence_outbox
          SET submission_state = 'pending', attempt_count = 0, next_attempt_at = now(),
              lease_token = NULL, lease_owner = NULL, lease_acquired_at = NULL,
              lease_expires_at = NULL, last_failure_class = NULL, last_failure_at = NULL
        WHERE id = $1`,
      [row.outboxId],
    );
  });
});

/** Rebuilds the persisted evidence view from a seeded anchor row. */
function evidenceFromSeed(row: AnchorRow): PersistedAnchorEvidence {
  return {
    id: row.evidenceId,
    publicEvidenceId: row.publicEvidenceId,
    chainId: "421614",
    registryAddress: row.registryAddress,
    sequence: "1",
    evidenceKind: 1,
    previousPayloadHash: Buffer.alloc(32, 0),
    payloadHash: Buffer.alloc(32, 4),
  };
}
