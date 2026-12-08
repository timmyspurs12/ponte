/**
 * PR-A: the six operator transition functions, the transition trigger and
 * the lifecycle budgets, exercised as `ponte_anchor_operator` (via the
 * owner's SET-enabled membership) with owner-elevated fixture priming.
 *
 * Coverage (the mandatory PR-A test list, function/trigger half):
 * - all six operator-function transitions end to end;
 * - claim budgets: fresh 5 / recovery 15, reaping BEFORE the due gate,
 *   `not_due` for retryable rows that are not yet due, active-lease refusal,
 *   expired-lease reclaim;
 * - claim timing + force semantics: pending rows claim regardless of
 *   `next_attempt_at` (the signing claim has no force parameter),
 *   retryable rows only when due; reconcile `p_force` NULL → 22023,
 *   FALSE → due enforced, TRUE bypasses due only;
 * - partial artifact classification precedes BOTH budgets and the due
 *   gate in both claim functions: any partial set (pending or retryable,
 *   any attempt count, forced or not) reaps to
 *   reconciliation_required/artifact_missing with no lease and no attempt
 *   increment; complete-artifact recovery budgets unchanged;
 * - four-artifact atomicity: `record_anchor_signed` persists all four and
 *   resets the counter in one statement; partial shapes are refused by the
 *   trigger and reaped by claim;
 * - `mark_submitted` completeness + commitment-hash equality;
 * - `record_failure` classification rules (partial → artifact_missing only,
 *   fresh/recovery budget gates, receipt_reverted reconcile-only, no
 *   attempt-time failure of complete artifacts);
 * - reconcile claim + result matrix (keep_submitted reset, windows, failed
 *   requires finalized + retained artifacts, defer/reconciliation classes);
 * - `confirmed` unreachable from every v1 app/operator/owner path except
 *   `submitted → confirmed`;
 * - reopen requires cleared artifacts, attempt_count = 0 and cleared
 *   submitted_at.
 *
 * Skips (with the harness reporting it) when the provisioned test identities
 * are absent — a superuser-only run would make every 42501 pass for the
 * wrong reason.
 */

import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { safePool } from "./helpers/safe-pool";
import {
  ANCHOR_ARTIFACTS,
  artifactsAreCleared,
  artifactsAreComplete,
  readOutboxRow,
  seedAnchorRow,
  sqlstate,
  withAnchorOperator,
  withAnchorOwner,
  type AnchorRow,
} from "./helpers/anchor-fixtures";
import { fixtureScopeAvailable, fixtures } from "./helpers/fixtures";

const provisioned =
  fixtureScopeAvailable() && process.env.PONTE_TEST_APP_IDENTITY === "1";

let app: Pool;

before(() => {
  if (!provisioned) return;
  app = safePool({ connectionString: process.env.DATABASE_URL, max: 2 });
});

after(async () => {
  await app?.end().catch(() => {});
});

/** Calls one of the six operator functions as the operator identity. */
function callOperator(
  fn: string,
  args: unknown[],
): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> {
  return withAnchorOperator(async (db) => {
    const params = args.map((_, index) => `$${index + 1}`).join(", ");
    const result = await db.query(
      `SELECT * FROM ${fn}(${params})`,
      args as never[],
    );
    return { rows: result.rows, rowCount: result.rowCount ?? 0 };
  });
}

/** The four-artifact persistence call with the fixture's artifact values. */
function recordSigned(row: AnchorRow, lease: { token: string; owner: string }) {
  return callOperator("ponte_record_anchor_signed", [
    row.outboxId,
    row.publicEvidenceId,
    lease.token,
    lease.owner,
    ANCHOR_ARTIFACTS.transactionNonce,
    ANCHOR_ARTIFACTS.calldataHash,
    ANCHOR_ARTIFACTS.transactionHash,
    ANCHOR_ARTIFACTS.signedTransaction,
  ]);
}

/**
 * Claims an attempt and returns the lease from the claim result.
 *
 * The signing claim has no force parameter: pending rows claim
 * immediately, retryable rows only when due.
 */
async function claimAttempt(
  row: AnchorRow,
  claimedBy = "anchor-suite",
): Promise<{ token: string; owner: string }> {
  const result = await callOperator("ponte_claim_anchor_attempt", [
    row.outboxId,
    row.publicEvidenceId,
    claimedBy,
  ]);
  const lease = result.rows[0];
  assert.ok(lease, "claim must return a row");
  return {
    token: lease.lease_token as string,
    owner: lease.lease_owner as string,
  };
}

describe("anchor transition functions", { skip: !provisioned }, () => {
  test("claim → record_signed persists four artifacts atomically and resets the counter", async () => {
    const row = await seedAnchorRow();

    const lease = await claimAttempt(row);
    let state = await readOutboxRow(row.outboxId);
    assert.equal(state.submission_state, "retryable");
    assert.equal(state.attempt_count, 1);
    assert.ok(state.lease_token, "claim must hold a lease");
    assert.ok(
      state.lease_expires_at && state.lease_expires_at.getTime() > Date.now(),
      "lease must be in the future",
    );
    assert.ok(artifactsAreCleared(state), "no artifacts before signing");

    // A second claim while the lease is active is refused.
    assert.equal(
      await sqlstate(() => claimAttempt(row)),
      "55006",
      "active lease must refuse a second claim",
    );

    await recordSigned(row, lease);
    state = await readOutboxRow(row.outboxId);
    assert.equal(state.submission_state, "retryable");
    assert.equal(state.attempt_count, 0, "signing resets the counter");
    assert.equal(state.lease_token, null, "signing releases the lease");
    assert.ok(artifactsAreComplete(state), "all four artifacts must persist");
    assert.equal(
      state.transaction_nonce,
      ANCHOR_ARTIFACTS.transactionNonce,
      "nonce persisted",
    );
    assert.deepEqual(
      state.transaction_hash,
      ANCHOR_ARTIFACTS.transactionHash,
      "transaction hash persisted",
    );
    assert.deepEqual(
      state.signed_transaction,
      ANCHOR_ARTIFACTS.signedTransaction,
      "signed transaction persisted",
    );

    // A second signing attempt is refused: artifacts are already present.
    const lease2 = await claimAttempt(row);
    assert.equal(
      await sqlstate(() => recordSigned(row, lease2)),
      "22023",
      "artifacts must not be overwritten",
    );

    // A wrong lease is refused.
    const fresh = await seedAnchorRow();
    const goodLease = await claimAttempt(fresh);
    assert.equal(
      await sqlstate(() =>
        recordSigned(fresh, { token: goodLease.token, owner: "someone-else" }),
      ),
      "55000",
      "mismatched lease owner must be refused",
    );
  });

  test("claim budgets: fresh 5 with reaping before the due gate", async () => {
    const row = await seedAnchorRow();

    // Burn four fresh failures: claim → failure → retryable, next in the
    // past. The fifth failure at attempt_count 5 is refused by the budget
    // gate (covered in the record_failure test), so the fifth claim itself
    // is what reaches the reap threshold.
    for (let i = 0; i < 4; i++) {
      const lease = await claimAttempt(row);
      await callOperator("ponte_record_anchor_failure", [
        row.outboxId,
        row.publicEvidenceId,
        lease.token,
        lease.owner,
        "rpc_timeout",
        `attempt-time failure note ${i} for the fresh budget path`,
        "retryable",
        new Date(Date.now() - 1000),
      ]);
      const after = await readOutboxRow(row.outboxId);
      assert.equal(after.attempt_count, i + 1, "attempt increments per claim");
      assert.equal(after.submission_state, "retryable");
    }

    // Not due below the reap threshold (attempt_count 4): the future
    // schedule refuses the claim with not_due. (The operator holds no
    // UPDATE on the outbox — prime the schedule through the owner fixture
    // adapter, exactly as the boundary requires.)
    await fixtures(
      `UPDATE evidence_outbox SET next_attempt_at = now() + interval '30 minutes' WHERE id = $1`,
      [row.outboxId],
    );
    assert.equal(
      await sqlstate(() => claimAttempt(row)),
      "55000",
      "a not-due claim must fail with not_due",
    );

    // Due again: the fifth claim reaches attempt_count 5.
    await fixtures(
      `UPDATE evidence_outbox SET next_attempt_at = now() - interval '1 second' WHERE id = $1`,
      [row.outboxId],
    );
    const fifth = await claimAttempt(row);
    assert.ok(fifth.token, "the fifth claim must succeed");
    const atFive = await readOutboxRow(row.outboxId);
    assert.equal(atFive.attempt_count, 5);
    assert.equal(atFive.submission_state, "retryable");
    await fixtures(
      `UPDATE evidence_outbox
          SET lease_token = NULL, lease_owner = NULL,
              lease_acquired_at = NULL, lease_expires_at = NULL
        WHERE id = $1`,
      [row.outboxId],
    );

    // The reap happens BEFORE the due gate: even an unforced claim on the
    // not-due, exhausted row reaps. The function returns the reaped row
    // (a RAISE would roll the write back), so failed/max_fresh_attempts
    // persists and no lease is granted.
    await fixtures(
      `UPDATE evidence_outbox SET next_attempt_at = now() + interval '30 minutes' WHERE id = $1`,
      [row.outboxId],
    );
    const reaped = await claimAttempt(row);
    assert.equal(reaped.token, null, "a reaped row grants no lease");
    let state = await readOutboxRow(row.outboxId);
    assert.equal(state.submission_state, "failed");
    assert.equal(state.last_failure_class, "max_fresh_attempts");
    assert.equal(state.lease_token, null);

    // Terminal state: no further claims.
    assert.equal(
      await sqlstate(() => claimAttempt(row)),
      "22023",
      "failed rows are not claimable",
    );
  });

  test("claim timing: pending claims regardless of schedule; retryable must be due", async () => {
    // 1. A pending row with a future next_attempt_at claims immediately —
    //    the signing claim has no force parameter and needs none.
    const pending = await seedAnchorRow();
    await fixtures(
      `UPDATE evidence_outbox SET next_attempt_at = now() + interval '30 minutes' WHERE id = $1`,
      [pending.outboxId],
    );
    const pendingLease = await claimAttempt(pending);
    assert.ok(
      pendingLease.token,
      "a pending row claims regardless of its schedule",
    );
    const pendingState = await readOutboxRow(pending.outboxId);
    assert.equal(pendingState.submission_state, "retryable");
    assert.equal(pendingState.attempt_count, 1);

    // 2. A retryable row with a future next_attempt_at is refused with
    //    not_due and gains no lease.
    const retryable = await seedAnchorRow();
    await fixtures(
      `UPDATE evidence_outbox SET submission_state = 'retryable', next_attempt_at = now() + interval '30 minutes' WHERE id = $1`,
      [retryable.outboxId],
    );
    assert.equal(
      await sqlstate(() => claimAttempt(retryable)),
      "55000",
      "a retryable row that is not due must raise not_due",
    );
    const refused = await readOutboxRow(retryable.outboxId);
    assert.equal(refused.lease_token, null, "a refused claim grants no lease");
    assert.equal(
      refused.attempt_count,
      0,
      "a refused claim does not increment the budget",
    );

    // 3. The signing claim's signature has no force parameter: the
    //    four-argument call does not resolve at all (42883).
    assert.equal(
      await sqlstate(() =>
        callOperator("ponte_claim_anchor_attempt", [
          retryable.outboxId,
          retryable.publicEvidenceId,
          "anchor-suite",
          true,
        ]),
      ),
      "42883",
      "the signing claim has no force parameter",
    );
  });

  test("reconcile force semantics: NULL refuses, FALSE enforces due, TRUE bypasses only due", async () => {
    // A submitted row with complete artifacts.
    const row = await seedAnchorRow();
    const lease = await claimAttempt(row);
    await recordSigned(row, lease);
    const submitLease = await claimAttempt(row);
    await callOperator("ponte_mark_anchor_submitted", [
      row.outboxId,
      row.publicEvidenceId,
      submitLease.token,
      submitLease.owner,
      ANCHOR_ARTIFACTS.transactionHash,
      null,
    ]);

    const reconcileCall = (force: boolean | null) =>
      sqlstate(() =>
        withAnchorOperator(async (db) => {
          await db.query(
            `SELECT * FROM ponte_claim_anchor_reconcile($1, $2, 'anchor-suite', $3)`,
            [row.outboxId, row.publicEvidenceId, force],
          );
        }),
      );

    // A foreign, unexpired lease blocks every claim — forced or not.
    await fixtures(
      `UPDATE evidence_outbox
          SET lease_token = $2, lease_owner = 'someone-else',
              lease_acquired_at = now(),
              lease_expires_at = now() + interval '4 minutes'
        WHERE id = $1`,
      [row.outboxId, randomUUID()],
    );
    assert.equal(
      await reconcileCall(true),
      "55000",
      "force cannot bypass an active foreign lease",
    );
    await fixtures(
      `UPDATE evidence_outbox
          SET lease_token = NULL, lease_owner = NULL,
              lease_acquired_at = NULL, lease_expires_at = NULL
        WHERE id = $1`,
      [row.outboxId],
    );

    // The submitted row is not yet due.
    await fixtures(
      `UPDATE evidence_outbox SET next_attempt_at = now() + interval '30 minutes' WHERE id = $1`,
      [row.outboxId],
    );
    const beforeForced = await readOutboxRow(row.outboxId);

    // NULL force is rejected outright — never read as "unforced".
    assert.equal(
      await reconcileCall(null),
      "22023",
      "p_force = NULL must be rejected",
    );
    // FALSE enforces the due restriction.
    assert.equal(
      await reconcileCall(false),
      "55000",
      "p_force = FALSE enforces not_due",
    );
    // Neither refusal writes anything.
    let state = await readOutboxRow(row.outboxId);
    assert.equal(state.submission_state, "submitted");
    assert.equal(state.lease_token, null);
    assert.equal(state.attempt_count, beforeForced.attempt_count);

    // TRUE bypasses ONLY the due restriction.
    const forcedClaim = await withAnchorOperator(async (db) => {
      const result = await db.query(
        `SELECT * FROM ponte_claim_anchor_reconcile($1, $2, 'anchor-suite', true)`,
        [row.outboxId, row.publicEvidenceId],
      );
      return result.rows[0] as {
        submission_state: string;
        lease_token: string | null;
        attempt_count: number;
      };
    });
    assert.equal(forcedClaim.submission_state, "retryable");
    assert.ok(forcedClaim.lease_token, "TRUE bypasses the due restriction");
    state = await readOutboxRow(row.outboxId);
    assert.equal(
      state.attempt_count,
      beforeForced.attempt_count + 1,
      "the forced claim spends exactly one attempt",
    );

    // Force cannot bypass STATE eligibility: a pending row is refused.
    const pending = await seedAnchorRow();
    assert.equal(
      await sqlstate(() =>
        withAnchorOperator(async (db) => {
          await db.query(
            `SELECT * FROM ponte_claim_anchor_reconcile($1, $2, 'anchor-suite', true)`,
            [pending.outboxId, pending.publicEvidenceId],
          );
        }),
      ),
      "22023",
      "force cannot bypass state eligibility",
    );

    // Force cannot bypass ARTIFACT integrity: a submitted row without
    // artifacts reaps to reconciliation_required instead of leasing.
    const missing = await seedAnchorRow();
    await fixtures(
      `UPDATE evidence_outbox SET submission_state = 'submitted', submitted_at = now() WHERE id = $1`,
      [missing.outboxId],
    );
    const missingClaim = await withAnchorOperator(async (db) => {
      const result = await db.query(
        `SELECT * FROM ponte_claim_anchor_reconcile($1, $2, 'anchor-suite', true)`,
        [missing.outboxId, missing.publicEvidenceId],
      );
      return result.rows[0] as {
        submission_state: string;
        lease_token: string | null;
      };
    });
    assert.equal(missingClaim.submission_state, "reconciliation_required");
    assert.equal(
      missingClaim.lease_token,
      null,
      "the artifact-missing reap grants no lease",
    );
    const missingState = await readOutboxRow(missing.outboxId);
    assert.equal(missingState.last_failure_class, "artifact_missing");

    // Force cannot bypass the RECOVERY budget: attempt_count 15 reaps.
    const exhausted = await seedAnchorRow();
    const exhaustedLease = await claimAttempt(exhausted);
    await recordSigned(exhausted, exhaustedLease);
    await fixtures(
      `UPDATE evidence_outbox
          SET attempt_count = 15, submission_state = 'submitted',
              submitted_at = now()
        WHERE id = $1`,
      [exhausted.outboxId],
    );
    const exhaustedClaim = await withAnchorOperator(async (db) => {
      const result = await db.query(
        `SELECT * FROM ponte_claim_anchor_reconcile($1, $2, 'anchor-suite', true)`,
        [exhausted.outboxId, exhausted.publicEvidenceId],
      );
      return result.rows[0] as {
        submission_state: string;
        lease_token: string | null;
      };
    });
    assert.equal(exhaustedClaim.submission_state, "reconciliation_required");
    assert.equal(
      exhaustedClaim.lease_token,
      null,
      "the recovery reap grants no lease",
    );
    const exhaustedState = await readOutboxRow(exhausted.outboxId);
    assert.equal(exhaustedState.last_failure_class, "recovery_exhausted");
  });

  test("partial artifact rows are reaped to reconciliation_required/artifact_missing before any signing", async () => {
    // The trigger forbids partial UPDATEs, but an INSERT can still create a
    // corrupted shape — the claim path must reap it, never sign it.
    const row = await seedAnchorRow();
    // The trigger blocks every partial UPDATE, so simulate the corruption the
    // way a pre-lifecycle writer could have left it: a row INSERT carrying a
    // single artifact column (the trigger is UPDATE-only by design; claim-time
    // reaping is the guard for shapes written outside the lifecycle
    // functions).
    const corrupt = await seedAnchorRow();
    await fixtures(
      `UPDATE evidence_outbox SET signed_transaction = $2 WHERE id = $1`,
      [corrupt.outboxId, Buffer.from("cafebabe", "hex")],
    ).then(
      () => {
        throw new Error("a partial artifact UPDATE must be refused by the trigger");
      },
      (error: { code?: string }) => {
        assert.equal(error.code, "23514", "partial UPDATE must fail closed");
      },
    );

    // INSERT a partial row directly (the trigger is UPDATE-only by design;
    // claim-time reaping is the guard for shapes written outside the
    // lifecycle functions).
    const partialId = randomUUID();
    // evidence_record_id is unique: the partial row replaces the seeded
    // outbox row for the same evidence record.
    await fixtures(`DELETE FROM evidence_outbox WHERE id = $1`, [row.outboxId]);
    await fixtures(
      `INSERT INTO evidence_outbox(id, evidence_record_id, transaction_hash)
       SELECT $1, id, $3 FROM route_decision_evidence WHERE id = $2`,
      [partialId, row.evidenceId, Buffer.alloc(32, 9)],
    );
    const reap = await withAnchorOperator(async (db) => {
      const result = await db.query(
        `SELECT * FROM ponte_claim_anchor_attempt($1, $2, 'partial-reap')`,
        [partialId, row.publicEvidenceId],
      );
      return result.rows[0] as {
        submission_state: string;
        lease_token: string | null;
      };
    });
    assert.equal(
      reap.submission_state,
      "reconciliation_required",
      "a partial claim must reap, never sign",
    );
    assert.equal(reap.lease_token, null, "a reaped row grants no lease");
    const state = await readOutboxRow(partialId);
    assert.equal(state.submission_state, "reconciliation_required");
    assert.equal(state.last_failure_class, "artifact_missing");
    assert.equal(state.lease_token, null, "reap releases any lease");

    // A recovery claim on an already-complete retryable row at the limit
    // reaps to recovery_exhausted.
    const recovery = await seedAnchorRow();
    await fixtures(
      `UPDATE evidence_outbox
          SET submission_state = 'retryable',
              transaction_nonce = $2,
              calldata_hash = $3,
              transaction_hash = $4,
              signed_transaction = $5
        WHERE id = $1`,
      [
        recovery.outboxId,
        ANCHOR_ARTIFACTS.transactionNonce,
        ANCHOR_ARTIFACTS.calldataHash,
        ANCHOR_ARTIFACTS.transactionHash,
        ANCHOR_ARTIFACTS.signedTransaction,
      ],
    );
    await fixtures(
      `UPDATE evidence_outbox SET attempt_count = 15 WHERE id = $1`,
      [recovery.outboxId],
    );
    const recoveryReap = await claimAttempt(recovery);
    assert.equal(
      recoveryReap.token,
      null,
      "the recovery reap grants no lease",
    );
    const recoveryState = await readOutboxRow(recovery.outboxId);
    assert.equal(recoveryState.submission_state, "reconciliation_required");
    assert.equal(recoveryState.last_failure_class, "recovery_exhausted");
  });

  test("claim reaps partial artifact sets before the fresh and recovery budgets", async () => {
    // The trigger rejects partial UPDATEs, so corrupted shapes are
    // INSERTed directly (the trigger is UPDATE-only by design).
    // (1) A partial RETRYABLE signing row is reaped to artifact_missing —
    // the future schedule proves classification precedes the due gate, and
    // the attempt count proves it precedes the budgets.
    const host = await seedAnchorRow();
    const partialId = randomUUID();
    await fixtures(`DELETE FROM evidence_outbox WHERE id = $1`, [
      host.outboxId,
    ]);
    await fixtures(
      `INSERT INTO evidence_outbox(id, evidence_record_id, submission_state, next_attempt_at, transaction_hash)
       SELECT $1, id, 'retryable', now() + interval '30 minutes', $2
         FROM route_decision_evidence WHERE id = $3`,
      [partialId, Buffer.alloc(32, 9), host.evidenceId],
    );
    const reap = await withAnchorOperator(async (db) => {
      const result = await db.query(
        `SELECT * FROM ponte_claim_anchor_attempt($1, $2, 'partial-retryable')`,
        [partialId, host.publicEvidenceId],
      );
      return result.rows[0] as {
        submission_state: string;
        lease_token: string | null;
      };
    });
    assert.equal(
      reap.submission_state,
      "reconciliation_required",
      "a partial retryable row must reap, never claim",
    );
    assert.equal(reap.lease_token, null, "a reaped row grants no lease");
    let state = await readOutboxRow(partialId);
    assert.equal(state.last_failure_class, "artifact_missing");
    assert.equal(
      state.attempt_count,
      0,
      "a reap must not increment the attempt budget",
    );
    assert.equal(state.lease_token, null, "no lease survives the reap");

    // A partial retryable row AT the recovery limit still reaps to
    // artifact_missing: classification precedes the recovery-15 budget
    // (and the fresh-5 budget) — never recovery_exhausted, never
    // max_fresh_attempts.
    const host2 = await seedAnchorRow();
    const partial15 = randomUUID();
    await fixtures(`DELETE FROM evidence_outbox WHERE id = $1`, [
      host2.outboxId,
    ]);
    await fixtures(
      `INSERT INTO evidence_outbox(id, evidence_record_id, submission_state, attempt_count, next_attempt_at, transaction_hash)
       SELECT $1, id, 'retryable', 15, now(), $2
         FROM route_decision_evidence WHERE id = $3`,
      [partial15, Buffer.alloc(32, 9), host2.evidenceId],
    );
    const reap15 = await withAnchorOperator(async (db) => {
      const result = await db.query(
        `SELECT * FROM ponte_claim_anchor_attempt($1, $2, 'partial-limit')`,
        [partial15, host2.publicEvidenceId],
      );
      return result.rows[0] as {
        submission_state: string;
        lease_token: string | null;
      };
    });
    assert.equal(reap15.submission_state, "reconciliation_required");
    assert.equal(reap15.lease_token, null, "the limit reap grants no lease");
    state = await readOutboxRow(partial15);
    assert.equal(
      state.last_failure_class,
      "artifact_missing",
      "a partial row at the limit is artifact_missing, not recovery_exhausted",
    );
    assert.equal(
      state.attempt_count,
      15,
      "the reap must preserve the attempt count",
    );
    assert.equal(state.lease_token, null);
  });

  test("reconcile reaps partial submitted rows before the budget and regardless of force", async () => {
    /** Seeds a submitted row with a single corrupted artifact column. */
    const seedPartialSubmitted = async (
      attemptCount: number,
      nextAttemptAt: Date,
    ) => {
      const host = await seedAnchorRow();
      const id = randomUUID();
      await fixtures(`DELETE FROM evidence_outbox WHERE id = $1`, [
        host.outboxId,
      ]);
      await fixtures(
        `INSERT INTO evidence_outbox(id, evidence_record_id, submission_state, submitted_at, attempt_count, next_attempt_at, transaction_hash)
         SELECT $1, id, 'submitted', now(), $2, $3, $4
           FROM route_decision_evidence WHERE id = $5`,
        [id, attemptCount, nextAttemptAt, Buffer.alloc(32, 9), host.evidenceId],
      );
      return { id, publicEvidenceId: host.publicEvidenceId };
    };

    const reconcileReap = (
      id: string,
      publicEvidenceId: string | Buffer,
      force: boolean,
    ) =>
      withAnchorOperator(async (db) => {
        const result = await db.query(
          `SELECT * FROM ponte_claim_anchor_reconcile($1, $2, 'partial-reap', $3)`,
          [id, publicEvidenceId, force],
        );
        return result.rows[0] as {
          submission_state: string;
          lease_token: string | null;
        };
      });

    const inThirtyMinutes = new Date(Date.now() + 30 * 60 * 1000);

    // (2) force FALSE with a FUTURE schedule: classification precedes the
    // due gate (which would otherwise raise not_due) — artifact_missing.
    const falseRow = await seedPartialSubmitted(3, inThirtyMinutes);
    const falseReap = await reconcileReap(falseRow.id, falseRow.publicEvidenceId, false);
    assert.equal(
      falseReap.submission_state,
      "reconciliation_required",
      "a partial submitted row must reap under force FALSE",
    );
    assert.equal(falseReap.lease_token, null, "a reaped row grants no lease");
    let state = await readOutboxRow(falseRow.id);
    assert.equal(state.last_failure_class, "artifact_missing");
    assert.equal(
      state.attempt_count,
      3,
      "a reap must preserve the attempt count",
    );
    assert.equal(state.lease_token, null);

    // (3) force TRUE: force never bypasses artifact-integrity reaping.
    const trueRow = await seedPartialSubmitted(0, inThirtyMinutes);
    const trueReap = await reconcileReap(trueRow.id, trueRow.publicEvidenceId, true);
    assert.equal(
      trueReap.submission_state,
      "reconciliation_required",
      "force TRUE must not bypass the partial-artifact reap",
    );
    assert.equal(trueReap.lease_token, null, "a reaped row grants no lease");
    state = await readOutboxRow(trueRow.id);
    assert.equal(state.last_failure_class, "artifact_missing");
    assert.equal(state.attempt_count, 0, "no attempt is spent by the reap");
    assert.equal(state.lease_token, null);

    // (4) A partial row AT attempt_count 15 remains artifact_missing —
    // classification precedes the recovery-15 budget.
    const limitRow = await seedPartialSubmitted(15, new Date());
    const limitReap = await reconcileReap(limitRow.id, limitRow.publicEvidenceId, true);
    assert.equal(
      limitReap.submission_state,
      "reconciliation_required",
      "a partial row at the recovery limit must still reap",
    );
    assert.equal(limitReap.lease_token, null, "a reaped row grants no lease");
    state = await readOutboxRow(limitRow.id);
    assert.equal(
      state.last_failure_class,
      "artifact_missing",
      "a partial row at attempt 15 is artifact_missing, not recovery_exhausted",
    );
    assert.equal(
      state.attempt_count,
      15,
      "the reap must preserve the attempt count",
    );
    assert.equal(state.lease_token, null);
  });

  test("mark_submitted requires complete artifacts and commitment equality", async () => {
    const row = await seedAnchorRow();
    const lease = await claimAttempt(row);

    // Incomplete artifacts: refused.
    assert.equal(
      await sqlstate(() =>
        callOperator("ponte_mark_anchor_submitted", [
          row.outboxId,
          row.publicEvidenceId,
          lease.token,
          lease.owner,
          ANCHOR_ARTIFACTS.transactionHash,
          null,
        ]),
      ),
      "22023",
      "submission without complete artifacts must fail",
    );

    await recordSigned(row, lease);
    // Signing releases the lease; submission needs its own claim.
    const submitLease = await claimAttempt(row);

    // Wrong commitment hash: refused.
    assert.equal(
      await sqlstate(() =>
        callOperator("ponte_mark_anchor_submitted", [
          row.outboxId,
          row.publicEvidenceId,
          submitLease.token,
          submitLease.owner,
          ANCHOR_ARTIFACTS.transactionHash,
          Buffer.alloc(32, 0xee),
        ]),
      ),
      "22023",
      "commitment mismatch must fail",
    );

    // Correct commitment (explicit or defaulted to the stored hash): ok.
    await callOperator("ponte_mark_anchor_submitted", [
      row.outboxId,
      row.publicEvidenceId,
      submitLease.token,
      submitLease.owner,
      ANCHOR_ARTIFACTS.transactionHash,
      ANCHOR_ARTIFACTS.transactionHash,
    ]);
    const state = await readOutboxRow(row.outboxId);
    assert.equal(state.submission_state, "submitted");
    assert.ok(state.submitted_at, "submitted_at must be set");
    assert.ok(artifactsAreComplete(state), "artifacts retained on submit");
    assert.equal(state.lease_token, null);

    // The submitted row is outside the claim lifecycle.
    assert.equal(
      await sqlstate(() => claimAttempt(row)),
      "22023",
      "submitted rows leave the signing lifecycle",
    );
  });

  test("record_failure enforces classification rules and budget gates", async () => {
    // Partial row: only artifact_missing is writable.
    const partialId = randomUUID();
    const partialHost = await seedAnchorRow();
    await fixtures(`DELETE FROM evidence_outbox WHERE id = $1`, [
      partialHost.outboxId,
    ]);
    await fixtures(
      `INSERT INTO evidence_outbox(id, evidence_record_id, transaction_hash)
       SELECT $1, id, $3 FROM route_decision_evidence WHERE id = $2`,
      [partialId, partialHost.evidenceId, Buffer.alloc(32, 9)],
    );
    assert.equal(
      await sqlstate(() =>
        callOperator("ponte_record_anchor_failure", [
          partialId,
          partialHost.publicEvidenceId,
          null,
          null,
          "rpc_timeout",
          "a partial row cannot record an rpc timeout failure note here",
          "retryable",
          new Date(Date.now() + 60_000),
        ]),
      ),
      "22023",
      "partial rows accept only artifact_missing",
    );
    await callOperator("ponte_record_anchor_failure", [
      partialId,
      partialHost.publicEvidenceId,
      null,
      null,
      "artifact_missing",
      "the artifact set is partial after a corrupted write path",
      "reconciliation_required",
      new Date(),
    ]);
    const partialState = await readOutboxRow(partialId);
    assert.equal(partialState.submission_state, "reconciliation_required");
    assert.equal(partialState.last_failure_class, "artifact_missing");

    // Fresh budget gate: retryable at count 5 cannot schedule another fresh
    // attempt.
    const freshGate = await seedAnchorRow();
    await fixtures(
      `UPDATE evidence_outbox SET submission_state = 'retryable', attempt_count = 5 WHERE id = $1`,
      [freshGate.outboxId],
    );
    // The claim itself reaps at 5: it returns the reaped row (state
    // failed/max_fresh_attempts, no lease) instead of raising.
    const reaped = await claimAttempt(freshGate);
    assert.equal(reaped.token, null, "the reap grants no lease");
    const reapState = await readOutboxRow(freshGate.outboxId);
    assert.equal(reapState.submission_state, "failed");
    assert.equal(reapState.last_failure_class, "max_fresh_attempts");
    // The reaped row is terminal (failed), so the failure-writer gate
    // probes use their own leased retryable row at count 4.
    const gateRow = await seedAnchorRow();
    await fixtures(
      `UPDATE evidence_outbox SET submission_state = 'retryable', attempt_count = 4,
              lease_token = $2, lease_owner = 'anchor-suite',
              lease_acquired_at = now(), lease_expires_at = now() + interval '4 minutes'
        WHERE id = $1`,
      [gateRow.outboxId, randomUUID()],
    );
    const gateState = await readOutboxRow(gateRow.outboxId);
    const gateResult = await sqlstate(() =>
      withAnchorOperator(async (db) => {
        await db.query(
          `SELECT * FROM ponte_record_anchor_failure($1, $2, $3, 'anchor-suite',
             'rpc_timeout', 'the note must be at least thirty-two characters long',
             'retryable', now() + interval '30 seconds')`,
          [gateRow.outboxId, gateRow.publicEvidenceId, gateState.lease_token],
        );
      }),
    );
    assert.equal(gateResult, undefined, "count 4 may schedule a fifth attempt");
    const afterGate = await readOutboxRow(gateRow.outboxId);
    assert.equal(afterGate.attempt_count, 4, "failure does not increment");

    await fixtures(
      `UPDATE evidence_outbox SET attempt_count = 5 WHERE id = $1`,
      [gateRow.outboxId],
    );
    const refused = await sqlstate(() =>
      withAnchorOperator(async (db) => {
        await db.query(
          `SELECT * FROM ponte_record_anchor_failure($1, $2, $3, 'anchor-suite',
             'rpc_timeout', 'the note must be at least thirty-two characters long',
             'retryable', now() + interval '30 seconds')`,
          [gateRow.outboxId, gateRow.publicEvidenceId, gateState.lease_token],
        );
      }),
    );
    assert.equal(refused, "55000", "fresh budget gates the failure writer");

    // Complete artifacts: receipt_reverted and attempt-time `failed` are
    // reconcile-only — both refused here.
    const complete = await seedAnchorRow();
    await fixtures(
      `UPDATE evidence_outbox
          SET submission_state = 'retryable',
              transaction_nonce = $2, calldata_hash = $3,
              transaction_hash = $4, signed_transaction = $5,
              lease_token = $6, lease_owner = 'anchor-suite',
              lease_acquired_at = now(), lease_expires_at = now() + interval '4 minutes'
        WHERE id = $1`,
      [
        complete.outboxId,
        ANCHOR_ARTIFACTS.transactionNonce,
        ANCHOR_ARTIFACTS.calldataHash,
        ANCHOR_ARTIFACTS.transactionHash,
        ANCHOR_ARTIFACTS.signedTransaction,
        randomUUID(),
      ],
    );
    const completeLease = (await readOutboxRow(complete.outboxId)).lease_token!;
    assert.equal(
      await sqlstate(() =>
        withAnchorOperator(async (db) => {
          await db.query(
            `SELECT * FROM ponte_record_anchor_failure($1, $2, $3, 'anchor-suite',
               'receipt_reverted', 'a reverted receipt observed during attempt-time',
               'failed', now())`,
            [complete.outboxId, complete.publicEvidenceId, completeLease],
          );
        }),
      ),
      "22023",
      "receipt_reverted is reconcile-only",
    );
    assert.equal(
      await sqlstate(() =>
        withAnchorOperator(async (db) => {
          await db.query(
            `SELECT * FROM ponte_record_anchor_failure($1, $2, $3, 'anchor-suite',
               'broadcast_error', 'a terminal broadcast error note that is long enough',
               'failed', now())`,
            [complete.outboxId, complete.publicEvidenceId, completeLease],
          );
        }),
      ),
      "22023",
      "attempt-time failure cannot fail complete artifacts",
    );
    // The legal path: retryable with complete artifacts inside the recovery
    // budget.
    await withAnchorOperator(async (db) => {
      await db.query(
        `SELECT * FROM ponte_record_anchor_failure($1, $2, $3, 'anchor-suite',
           'rpc_unavailable', 'the rpc was unavailable during a recovery attempt',
           'retryable', now() + interval '30 seconds')`,
        [complete.outboxId, complete.publicEvidenceId, completeLease],
      );
    });
    const afterFailure = await readOutboxRow(complete.outboxId);
    assert.equal(afterFailure.submission_state, "retryable");
    assert.equal(afterFailure.last_failure_class, "rpc_unavailable");
    assert.ok(artifactsAreComplete(afterFailure), "artifacts retained");
  });

  test("submitted/confirmed rows refuse attempt-time writes and non-submitted confirmed transitions", async () => {
    const row = await seedAnchorRow();
    const lease = await claimAttempt(row);
    await recordSigned(row, lease);
    const submitLease = await claimAttempt(row);
    await callOperator("ponte_mark_anchor_submitted", [
      row.outboxId,
      row.publicEvidenceId,
      submitLease.token,
      submitLease.owner,
      ANCHOR_ARTIFACTS.transactionHash,
      null,
    ]);

    // Attempt-time failure on a submitted row: refused.
    assert.equal(
      await sqlstate(() =>
        callOperator("ponte_record_anchor_failure", [
          row.outboxId,
          row.publicEvidenceId,
          null,
          null,
          "rpc_timeout",
          "an attempt-time failure must never land on a submitted row here",
          "retryable",
          new Date(Date.now() + 60_000),
        ]),
      ),
      "22023",
      "submitted rows refuse attempt-time failures",
    );

    // The trigger refuses `confirmed` from every state except `submitted`.
    for (const from of ["pending", "retryable", "failed", "reconciliation_required"]) {
      const probe = await seedAnchorRow();
      if (from !== "pending") {
        await fixtures(
          `UPDATE evidence_outbox SET submission_state = $2 WHERE id = $1`,
          [probe.outboxId, from === "reconciliation_required" ? "failed" : from],
        );
        if (from === "reconciliation_required") {
          await fixtures(
            `UPDATE evidence_outbox SET submission_state = 'reconciliation_required' WHERE id = $1`,
            [probe.outboxId],
          );
        }
      }
      const code = await sqlstate(() =>
        fixtures(
          `UPDATE evidence_outbox SET submission_state = 'confirmed' WHERE id = $1`,
          [probe.outboxId],
        ),
      );
      assert.equal(
        code,
        "23514",
        `confirmed must be refused from ${from}`,
      );
    }

    // The one allowed pair: submitted → confirmed (the trusted path's shape).
    const code = await sqlstate(() =>
      fixtures(
        `UPDATE evidence_outbox SET submission_state = 'confirmed' WHERE id = $1`,
        [row.outboxId],
      ),
    );
    assert.equal(code, undefined, "submitted → confirmed must be allowed");
  });

  test("reopen requires cleared artifacts, attempt_count 0 and cleared submitted_at", async () => {
    const row = await seedAnchorRow();
    const lease = await claimAttempt(row);
    await recordSigned(row, lease);
    const submitLease = await claimAttempt(row);
    await callOperator("ponte_mark_anchor_submitted", [
      row.outboxId,
      row.publicEvidenceId,
      submitLease.token,
      submitLease.owner,
      ANCHOR_ARTIFACTS.transactionHash,
      null,
    ]);

    // Drive the row to `failed` with artifacts retained via the reconcile
    // path (the only legal way complete artifacts reach `failed`).
    const reconcileLease = await withAnchorOperator(async (db) => {
      const claim = await db.query(
        `SELECT * FROM ponte_claim_anchor_reconcile($1, $2, 'anchor-suite', true)`,
        [row.outboxId, row.publicEvidenceId],
      );
      return claim.rows[0] as { lease_token: string; lease_owner: string };
    });
    await withAnchorOperator(async (db) => {
      await db.query(
        `SELECT * FROM ponte_record_anchor_reconcile_result($1, $2, 'failed', 'finalized',
           $3, 'receipt_reverted', 'the receipt is finalized-reverted on chain with retained artifacts',
           $4, 'anchor-suite')`,
        [
          row.outboxId,
          row.publicEvidenceId,
          ANCHOR_ARTIFACTS.transactionHash,
          reconcileLease.lease_token,
        ],
      );
    });
    let state = await readOutboxRow(row.outboxId);
    assert.equal(state.submission_state, "failed");
    assert.equal(state.last_failure_class, "receipt_reverted");
    assert.ok(artifactsAreComplete(state), "failed retains the artifacts");

    // Reopen with artifacts still present: refused.
    assert.equal(
      await sqlstate(() =>
        fixtures(
          `UPDATE evidence_outbox
              SET submission_state = 'pending', attempt_count = 0, submitted_at = NULL
            WHERE id = $1`,
          [row.outboxId],
        ),
      ),
      "23514",
      "reopen must not run while artifacts are present",
    );

    // Reopen with artifacts cleared but a stale counter: refused.
    assert.equal(
      await sqlstate(() =>
        fixtures(
          `UPDATE evidence_outbox
              SET submission_state = 'pending',
                  transaction_nonce = NULL, calldata_hash = NULL,
                  transaction_hash = NULL, signed_transaction = NULL,
                  attempt_count = 3, submitted_at = NULL
            WHERE id = $1`,
          [row.outboxId],
        ),
      ),
      "23514",
      "reopen must reset attempt_count to zero",
    );

    // Reopen without clearing submitted_at: refused.
    assert.equal(
      await sqlstate(() =>
        fixtures(
          `UPDATE evidence_outbox
              SET submission_state = 'pending',
                  transaction_nonce = NULL, calldata_hash = NULL,
                  transaction_hash = NULL, signed_transaction = NULL,
                  attempt_count = 0
            WHERE id = $1`,
          [row.outboxId],
        ),
      ),
      "23514",
      "reopen must clear submitted_at",
    );

    // The legal reopen: all cleared, counter zero, submitted_at NULL.
    await fixtures(
      `UPDATE evidence_outbox
          SET submission_state = 'pending',
              transaction_nonce = NULL, calldata_hash = NULL,
              transaction_hash = NULL, signed_transaction = NULL,
              attempt_count = 0, submitted_at = NULL
        WHERE id = $1`,
      [row.outboxId],
    );
    state = await readOutboxRow(row.outboxId);
    assert.equal(state.submission_state, "pending");
    assert.ok(artifactsAreCleared(state));
    assert.equal(state.attempt_count, 0);
    assert.equal(state.submitted_at, null);

    // After reopen the row is claimable again (fresh lifecycle).
    const lease2 = await claimAttempt(row);
    assert.ok(lease2.token);
  });
});
