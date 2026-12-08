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
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wallet, Transaction, keccak256 } from "ethers";
import {
  AnchorOperatorError,
  createAnchorOperatorClient,
  resolveAnchorOperatorConnectionConfig,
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
import { DATABASE_CA_CERT_PATH_VARIABLE } from "../src/server/database-config";
import {
  RpcLookupFailure,
  createRpcTransactionLookup,
} from "../src/server/anchor/rpc-transaction-lookup";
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
/**
 * The approved attestor for this suite, created at runtime — no key
 * material exists in source. Every authorized signature (fresh, recovery
 * and integration) comes from it, mirroring the reviewed-manifest attestor.
 */
const ATTESTOR_WALLET = Wallet.createRandom();
/** Matches `seedAnchorRow`'s registry (0x02…02); injected as trusted config. */
const TRUSTED_CONFIG = {
  registryAddress: `0x${"02".repeat(20)}`,
  chainId: "421614",
  authorizedAttestor: ATTESTOR_WALLET.address,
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
  const wallet = ATTESTOR_WALLET;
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
  // Convert every other eligible row to retryable + tomorrow: `pending`
  // rows are claimable regardless of schedule (PR-A claim semantics), so
  // only a state+schedule change actually removes them from selection.
  await fixtures(
    `UPDATE evidence_outbox
        SET submission_state = 'retryable', next_attempt_at = now() + interval '1 day'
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
    const wallet = ATTESTOR_WALLET;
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
    // the known transaction is marked submitted. First prove the recovery
    // row is the only selectable job — a foreign row here would silently
    // turn this into a fresh-sign run.
    const preselected = await client.findEligibleJob(new Date());
    assert.equal(
      preselected?.outboxId,
      row.outboxId,
      "only the persisted recovery row may be eligible",
    );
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

  it("selects a pending row with a future schedule but never a not-due retryable one", async () => {
    const pendingRow = await seedAnchorRow();
    const retryableRow = await seedAnchorRow();

    // Move every other eligible row out of selection (retryable + tomorrow
    // is excluded by the due gate), then place the two test rows in the
    // required shapes: pending + future schedule (claimable without a due
    // gate) and retryable + future schedule (not claimable yet).
    await fixtures(
      `UPDATE evidence_outbox
          SET submission_state = 'retryable', next_attempt_at = now() + interval '1 day'
        WHERE submission_state IN ('pending', 'retryable')
          AND id <> ALL($1::uuid[])`,
      [[pendingRow.outboxId, retryableRow.outboxId]],
    );
    await fixtures(
      `UPDATE evidence_outbox
          SET submission_state = 'pending', next_attempt_at = now() + interval '2 hours'
        WHERE id = $1`,
      [pendingRow.outboxId],
    );
    await fixtures(
      `UPDATE evidence_outbox
          SET submission_state = 'retryable', next_attempt_at = now() + interval '1 day'
        WHERE id = $1`,
      [retryableRow.outboxId],
    );

    const selected = await client.findEligibleJob(new Date());
    assert.equal(
      selected?.outboxId,
      pendingRow.outboxId,
      "a pending row with a future next_attempt_at must be selected",
    );

    // The database claim function is authoritative and claims pending rows
    // without a due gate — so the selection is claimable, not a dead end.
    const claim = await client.claimAttempt({
      outboxId: pendingRow.outboxId,
      evidencePublicKey: pendingRow.publicEvidenceId,
      claimedBy: CLAIMANT,
    });
    assert.equal(
      claim.outcome,
      "claimed",
      "pending rows must be claimable regardless of next_attempt_at",
    );

    const afterClaim = await client.findEligibleJob(new Date());
    assert.ok(
      afterClaim === null || afterClaim.outboxId !== retryableRow.outboxId,
      "a retryable row with a future next_attempt_at must not be selected",
    );

    await fixtures("DELETE FROM evidence_outbox WHERE id = $1", [
      pendingRow.outboxId,
    ]);
    await fixtures("DELETE FROM evidence_outbox WHERE id = $1", [
      retryableRow.outboxId,
    ]);
  });
});

describe("anchor operator — connection TLS policy", () => {
  const environment: Record<string, string | undefined> = {};
  /** The approved local-development profile environment. */
  const localDev: Record<string, string | undefined> = {
    NODE_ENV: "test",
    PONTE_DEV_AUTH: "1",
  };
  /** The approved CI test profile environment. */
  const ciTest: Record<string, string | undefined> = {
    GITHUB_ACTIONS: "true",
    PONTE_TEST_DATABASE: "1",
  };
  const remote = (params = "") =>
    `postgres://ponte_anchor_operator:pw@db.example.com:5432/ponte${params}`;
  const local = (params = "") =>
    `postgres://ponte_anchor_operator:pw@localhost:54329/ponte${params}`;
  const ci = (params = "") =>
    `postgres://ponte_anchor_operator:pw@localhost:5432/ponte_test${params}`;

  function expectCode(fn: () => unknown, code: string): void {
    assert.throws(
      fn,
      (error: unknown) =>
        error instanceof AnchorOperatorError && error.code === code,
      `expected ${code}`,
    );
  }

  it("accepts a remote verify-full connection with explicit TLS", () => {
    const config = resolveAnchorOperatorConnectionConfig(
      remote("?sslmode=verify-full"),
      { environment },
    );
    assert.ok(config.ssl, "verify-full must produce an explicit ssl object");
    assert.equal(config.ssl?.rejectUnauthorized, true);
    assert.equal(config.user, CLAIMANT);
    assert.ok(
      !("connectionString" in config),
      "the Pool config never carries a raw connectionString",
    );
  });

  it("refuses a remote connection without TLS", () => {
    expectCode(() => resolveAnchorOperatorConnectionConfig(remote(""), { environment }), "TLS_REQUIRED");
  });

  it("refuses sslmode=require", () => {
    expectCode(
      () => resolveAnchorOperatorConnectionConfig(remote("?sslmode=require"), { environment }),
      "TLS_REQUIRED",
    );
  });

  it("refuses sslmode=verify-ca", () => {
    expectCode(
      () => resolveAnchorOperatorConnectionConfig(remote("?sslmode=verify-ca"), { environment }),
      "TLS_REQUIRED",
    );
  });

  it("refuses sslmode=disable on a remote connection", () => {
    expectCode(
      () => resolveAnchorOperatorConnectionConfig(remote("?sslmode=disable"), { environment }),
      "TLS_REQUIRED",
    );
  });

  it("refuses URL parameters outside the approved transport set", () => {
    expectCode(
      () =>
        resolveAnchorOperatorConnectionConfig(
          remote("?sslmode=verify-full&statement_timeout=1s"),
          { environment },
        ),
      "OPERATOR_URL_UNSUPPORTED",
    );
  });

  it("permits the approved local-dev plaintext profile", () => {
    const plain = resolveAnchorOperatorConnectionConfig(local(""), {
      environment: localDev,
    });
    assert.equal(plain.ssl, undefined);
    const disabled = resolveAnchorOperatorConnectionConfig(
      local("?sslmode=disable"),
      { environment: localDev },
    );
    assert.equal(disabled.ssl, undefined);
  });

  it("permits the approved CI test plaintext profile", () => {
    const plain = resolveAnchorOperatorConnectionConfig(ci(""), {
      environment: ciTest,
    });
    assert.equal(plain.ssl, undefined);
  });

  it("refuses localhost:54329/ponte without the local-dev environment flags", () => {
    expectCode(
      () => resolveAnchorOperatorConnectionConfig(local(""), { environment }),
      "TLS_REQUIRED",
    );
    expectCode(
      () =>
        resolveAnchorOperatorConnectionConfig(local(""), {
          environment: { NODE_ENV: "test" },
        }),
      "TLS_REQUIRED",
    );
    expectCode(
      () =>
        resolveAnchorOperatorConnectionConfig(local(""), {
          environment: { PONTE_DEV_AUTH: "1" },
        }),
      "TLS_REQUIRED",
    );
  });

  it("refuses an incorrect local port as plaintext", () => {
    expectCode(
      () =>
        resolveAnchorOperatorConnectionConfig(
          "postgres://ponte_anchor_operator:pw@localhost:54330/ponte",
          { environment: localDev },
        ),
      "TLS_REQUIRED",
    );
  });

  it("refuses an incorrect local database as plaintext", () => {
    expectCode(
      () =>
        resolveAnchorOperatorConnectionConfig(
          "postgres://ponte_anchor_operator:pw@localhost:54329/ponte_test",
          { environment: localDev },
        ),
      "TLS_REQUIRED",
    );
  });

  it("refuses CI endpoints without both required CI flags", () => {
    for (const incomplete of [
      environment,
      { GITHUB_ACTIONS: "true" },
      { PONTE_TEST_DATABASE: "1" },
    ]) {
      expectCode(
        () => resolveAnchorOperatorConnectionConfig(ci(""), { environment: incomplete }),
        "TLS_REQUIRED",
      );
    }
  });

  it("does not treat 0.0.0.0 or arbitrary 127.x addresses as local exceptions", () => {
    expectCode(
      () =>
        resolveAnchorOperatorConnectionConfig(
          "postgres://ponte_anchor_operator:pw@0.0.0.0:54329/ponte",
          { environment: localDev },
        ),
      "TLS_REQUIRED",
    );
    expectCode(
      () =>
        resolveAnchorOperatorConnectionConfig(
          "postgres://ponte_anchor_operator:pw@127.5.5.5:54329/ponte",
          { environment: localDev },
        ),
      "TLS_REQUIRED",
    );
  });

  it("still enforces verify-full when a local URL declares it", () => {
    const config = resolveAnchorOperatorConnectionConfig(
      local("?sslmode=verify-full"),
      { environment: localDev },
    );
    assert.equal(config.ssl?.rejectUnauthorized, true);
  });

  it("refuses the loopback profile on a hosted runtime", () => {
    expectCode(
      () =>
        resolveAnchorOperatorConnectionConfig(local(""), {
          environment: { RENDER: "true" },
        }),
      "LOCAL_HOST_IN_HOSTED_RUNTIME",
    );
  });

  it("refuses a hosted remote connection without verify-full", () => {
    expectCode(
      () =>
        resolveAnchorOperatorConnectionConfig(remote(""), {
          environment: { RENDER: "true" },
        }),
      "TLS_REQUIRED",
    );
  });

  describe("trusted CA handling", () => {
    let dir: string;
    let validCa: string;
    let garbageCa: string;

    before(() => {
      dir = mkdtempSync(join(tmpdir(), "ponte-operator-ca-"));
      validCa = join(dir, "ca.pem");
      writeFileSync(
        validCa,
        "-----BEGIN CERTIFICATE-----\nMIIBtestca\n-----END CERTIFICATE-----\n",
      );
      garbageCa = join(dir, "garbage.pem");
      writeFileSync(garbageCa, "not a certificate\n");
    });

    after(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it("loads a trusted CA from sslrootcert", () => {
      const config = resolveAnchorOperatorConnectionConfig(
        remote(`?sslmode=verify-full&sslrootcert=${validCa}`),
        { environment },
      );
      assert.ok(config.ssl?.ca?.includes("BEGIN CERTIFICATE"));
      assert.equal(config.ssl?.rejectUnauthorized, true);
    });

    it("refuses a missing or structurally invalid CA file", () => {
      expectCode(
        () =>
          resolveAnchorOperatorConnectionConfig(
            remote(`?sslmode=verify-full&sslrootcert=${join(dir, "missing.pem")}`),
            { environment },
          ),
        "CA_INVALID",
      );
      expectCode(
        () =>
          resolveAnchorOperatorConnectionConfig(
            remote(`?sslmode=verify-full&sslrootcert=${garbageCa}`),
            { environment },
          ),
        "CA_INVALID",
      );
    });

    it("applies the Aiven CA convention and requires a CA for Aiven hosts", () => {
      const withEnvCa = resolveAnchorOperatorConnectionConfig(
        remote("?sslmode=verify-full"),
        { environment: { [DATABASE_CA_CERT_PATH_VARIABLE]: validCa } },
      );
      assert.ok(withEnvCa.ssl?.ca?.includes("BEGIN CERTIFICATE"));

      const aivenUrl =
        "postgres://ponte_anchor_operator:pw@pg-project.aivencloud.com:5432/ponte?sslmode=verify-full";
      expectCode(
        () => resolveAnchorOperatorConnectionConfig(aivenUrl, { environment }),
        "CA_REQUIRED",
      );
      const aivenWithCa = resolveAnchorOperatorConnectionConfig(aivenUrl, {
        environment: { [DATABASE_CA_CERT_PATH_VARIABLE]: validCa },
      });
      assert.ok(aivenWithCa.ssl?.ca?.includes("BEGIN CERTIFICATE"));

      expectCode(
        () =>
          resolveAnchorOperatorConnectionConfig(remote("?sslmode=verify-full"), {
            environment: { [DATABASE_CA_CERT_PATH_VARIABLE]: garbageCa },
          }),
        "CA_INVALID",
      );
    });
  });
});

describe("anchor operator — read-only lookup hardening", () => {
  const REQUESTED = `0x${"cd".repeat(32)}`;
  const EXPECTED_CHAIN_HEX = "0x66eee"; // 421614

  function fakeFetch(
    respond: (method: string, params: unknown[]) => unknown,
  ): typeof fetch {
    return (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        id: number;
        method: string;
        params: unknown[];
      };
      // A throw from the responder simulates a network timeout/error.
      const result = respond(body.method, body.params);
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
  }

  function lookupWith(
    respond: (method: string, params: unknown[]) => unknown,
  ) {
    return createRpcTransactionLookup({
      url: "https://rpc.example.invalid",
      fetchImpl: fakeFetch(respond),
    });
  }

  const chainThen =
    (next: (method: string, params: unknown[]) => unknown) =>
    (method: string, params: unknown[]) =>
      method === "eth_chainId" ? EXPECTED_CHAIN_HEX : next(method, params);

  /** A well-formed `eth_getTransactionByHash` response for `hash`. */
  function structuredTx(
    hash: string,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      hash,
      from: `0x${"11".repeat(20)}`,
      to: `0x${"02".repeat(20)}`,
      nonce: "0x3",
      gas: "0x7a120",
      value: "0x0",
      input: `0x${"ab".repeat(8)}`,
      type: "0x2",
      maxFeePerGas: "0x59682f00",
      maxPriorityFeePerGas: "0x3b9aca00",
      blockHash: `0x${"cd".repeat(32)}`,
      blockNumber: "0x10",
      transactionIndex: "0x1",
      ...overrides,
    };
  }

  it("reports unknown for a null result", async () => {
    const lookup = lookupWith(chainThen(() => null));
    assert.equal(await lookup.getTransaction(REQUESTED), "unknown");
  });

  it("accepts a well-formed transaction with a matching hash, case-insensitively", async () => {
    const lookup = lookupWith(
      chainThen(() => structuredTx(`0x${"CD".repeat(32)}`)),
    );
    assert.equal(await lookup.getTransaction(REQUESTED), "known");
  });

  it("accepts a pending transaction whose block metadata is null", async () => {
    const lookup = lookupWith(
      chainThen(() =>
        structuredTx(REQUESTED, {
          blockHash: null,
          blockNumber: null,
          transactionIndex: null,
        }),
      ),
    );
    assert.equal(await lookup.getTransaction(REQUESTED), "known");
  });

  it("fails on a mismatched transaction hash — never reports known", async () => {
    const lookup = lookupWith(
      chainThen(() => structuredTx(`0x${"ef".repeat(32)}`)),
    );
    await assert.rejects(
      lookup.getTransaction(REQUESTED),
      (error: unknown) =>
        error instanceof RpcLookupFailure &&
        error.code === "RPC_TRANSACTION_HASH_MISMATCH",
    );
  });

  it("rejects a response carrying only the requested hash", async () => {
    const lookup = lookupWith(chainThen(() => ({ hash: REQUESTED })));
    await assert.rejects(
      lookup.getTransaction(REQUESTED),
      (error: unknown) =>
        error instanceof RpcLookupFailure &&
        error.code === "RPC_TRANSACTION_MALFORMED",
    );
  });

  it("fails on a malformed transaction response — never reports known", async () => {
    for (const malformed of [
      "0x123",
      42,
      { notHash: true },
      { hash: "0xshort" },
      { hash: 42 },
      structuredTx(REQUESTED, { from: "0x123" }),
      structuredTx(REQUESTED, { nonce: "3" }),
      structuredTx(REQUESTED, { to: "0xnope" }),
      structuredTx(REQUESTED, { value: "0x00" }),
      structuredTx(REQUESTED, { input: "0xabc" }),
      structuredTx(REQUESTED, { blockNumber: "16" }),
      structuredTx(REQUESTED, { maxFeePerGas: undefined }),
      structuredTx(REQUESTED, { gasPrice: "not-a-quantity" }),
      structuredTx(REQUESTED, { blockHash: undefined }),
    ]) {
      const lookup = lookupWith(chainThen(() => malformed));
      await assert.rejects(
        lookup.getTransaction(REQUESTED),
        (error: unknown) =>
          error instanceof RpcLookupFailure &&
          error.code === "RPC_TRANSACTION_MALFORMED",
        JSON.stringify(malformed),
      );
    }
  });

  it("fails when the endpoint reports another chain", async () => {
    const lookup = lookupWith(() => "0x1");
    await assert.rejects(
      lookup.getTransaction(REQUESTED),
      (error: unknown) =>
        error instanceof RpcLookupFailure &&
        error.code === "RPC_CHAIN_ID_MISMATCH",
    );
  });

  it("fails closed on an RPC timeout or error", async () => {
    const networkDown = createRpcTransactionLookup({
      url: "https://rpc.example.invalid",
      fetchImpl: (async () => {
        throw new Error("ETIMEDOUT");
      }) as typeof fetch,
    });
    await assert.rejects(
      networkDown.getTransaction(REQUESTED),
      (error: unknown) =>
        error instanceof RpcLookupFailure &&
        error.code === "RPC_CHAIN_ID_UNAVAILABLE",
    );

    const txPhaseDown = lookupWith(
      chainThen(() => {
        throw new Error("ETIMEDOUT");
      }),
    );
    await assert.rejects(txPhaseDown.getTransaction(REQUESTED));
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
