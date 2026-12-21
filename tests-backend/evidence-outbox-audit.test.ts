/**
 * PR-E1 — `evidence_outbox` audit capture (Mechanism 2): every committed row
 * mutation of `evidence_outbox` is recorded by the migration-019 SECURITY
 * INVOKER capture trigger with genuine provenance and canonical digests.
 *
 * Covered here:
 *
 *  1. all seven legitimate identity paths (the D1 acceptance matrix):
 *     app sealing INSERT, claim #1, record-signed, claim #2, mark-submitted,
 *     trusted confirmation, and a direct owner UPDATE — each must produce an
 *     audit row under the expected `current_user`;
 *  2. digest integrity: every recorded `before_digest`/`after_digest` must
 *     equal the independent TypeScript oracle over the recorded state;
 *  3. transactional capture: a rolled-back mutation leaves no audit row
 *     (only committed transitions are recorded — no fabricated history);
 *  4. privilege denials on the outbox itself for non-writer identities;
 *  5. fixture reset empties `evidence_outbox_audit` together with
 *     `evidence_outbox`.
 *
 * Auditing begins at migration 019: nothing here reconstructs pre-019
 * history, and none of these assertions claim protection against
 * `ponte_owner` or a superuser (covered as residuals in the guard suite).
 */

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { Client, Pool, type PoolClient } from "pg";
import {
  fixtureScopeAvailable,
  fixtures,
  fixturesRead,
} from "./helpers/fixtures";
import {
  ANCHOR_ARTIFACTS,
  seedAnchorRow,
  withAnchorOperator,
} from "./helpers/anchor-fixtures";
import {
  markOutboxSubmitted,
  resetFixturesAdmin,
} from "./helpers/admin-fixtures";
import { adminPool, testDatabaseIdentities } from "./helpers/database-identities";
import {
  assertDisposableApplicationTarget,
  assertDisposableTestAdminTarget,
  verifyDisposableBootstrapServer,
  withPoolIdentityVerification,
} from "./helpers/bootstrap-target";
import { safePool } from "./helpers/safe-pool";
import { auditDigest } from "./helpers/audit-digest";

const provisioned =
  fixtureScopeAvailable() && process.env.PONTE_TEST_APP_IDENTITY === "1";

const { appUrl, adminUrl } = testDatabaseIdentities();

let app: Pool;

before(() => {
  if (!provisioned) return;
  if (!appUrl) throw new Error("DATABASE_URL is required");
  assertDisposableApplicationTarget(appUrl);
  app = safePool(
    withPoolIdentityVerification(
      { connectionString: appUrl, user: "ponte_app_login", max: 2 },
      (query) =>
        verifyDisposableBootstrapServer(appUrl, query, {
          expectedRole: "ponte_app_login",
        }),
    ),
  );
});

after(async () => {
  await app?.end().catch(() => {});
});

type AuditRow = {
  id: number;
  evidence_id: string;
  operation: string;
  session_user_name: string;
  current_user_name: string;
  trigger_depth: number;
  before_state: Record<string, unknown> | null;
  after_state: Record<string, unknown> | null;
  before_digest: Buffer | null;
  after_digest: Buffer | null;
};

/** Every audit row for one outbox id, oldest first (owner-elevated read). */
async function auditRowsFor(outboxId: string): Promise<AuditRow[]> {
  const result = await fixturesRead(
    `SELECT id, evidence_id, operation, session_user_name, current_user_name,
            trigger_depth, before_state, after_state, before_digest, after_digest
       FROM evidence_outbox_audit
      WHERE evidence_id = $1
      ORDER BY id`,
    [outboxId],
  );
  return result.rows as unknown as AuditRow[];
}

/**
 * Digest integrity: each recorded digest must equal the independent oracle
 * over the recorded state (the SQL side produced it inside PostgreSQL; this
 * is the byte-for-byte SQL/TS parity check on real captured rows).
 */
function assertDigestIntegrity(row: AuditRow): void {
  assert.equal(
    row.before_state === null,
    row.before_digest === null,
    `row ${row.id}: before digest presence must mirror before state`,
  );
  assert.equal(
    row.after_state === null,
    row.after_digest === null,
    `row ${row.id}: after digest presence must mirror after state`,
  );
  if (row.before_state) {
    assert.ok(row.before_digest, `row ${row.id}: before digest missing`);
    assert.equal(
      row.before_digest.toString("hex"),
      auditDigest(row.before_state),
      `row ${row.id}: before_digest must match the TS oracle`,
    );
  }
  if (row.after_state) {
    assert.ok(row.after_digest, `row ${row.id}: after digest missing`);
    assert.equal(
      row.after_digest.toString("hex"),
      auditDigest(row.after_state),
      `row ${row.id}: after_digest must match the TS oracle`,
    );
  }
}

/** Asserts at least one captured row with the expected shape. */
function assertCaptured(
  rows: AuditRow[],
  expected: { operation: string; current: string; session?: string },
): AuditRow {
  const match = rows.find(
    (row) =>
      row.operation === expected.operation &&
      row.current_user_name === expected.current &&
      (expected.session === undefined ||
        row.session_user_name === expected.session),
  );
  assert.ok(
    match,
    `expected a captured ${expected.operation} as current_user=${expected.current}` +
      (expected.session ? ` session_user=${expected.session}` : "") +
      `, got: ${JSON.stringify(
        rows.map((r) => ({
          op: r.operation,
          session: r.session_user_name,
          current: r.current_user_name,
        })),
      )}`,
  );
  // The stored depth is read from the audit INSERT's VALUES while the AFTER
  // capture trigger is the only trigger on the stack (the audit-table guard
  // fires afterwards), so every legitimate writer path records exactly 1.
  assert.equal(
    match.trigger_depth,
    1,
    `capture must record trigger depth 1 (got ${match.trigger_depth})`,
  );
  assertDigestIntegrity(match);
  return match;
}

/** Runs `work` with `SET LOCAL ROLE <role>` on the administrative identity. */
async function withRole<T>(
  role: string,
  work: (db: PoolClient) => Promise<T>,
): Promise<T> {
  if (!adminUrl) throw new Error("PONTE_TEST_ADMIN_DATABASE_URL is required");
  await assertDisposableTestAdminTarget(adminUrl);
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL ROLE ${role}`);
    const result = await work(client as unknown as PoolClient);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

/** Claims an attempt as the operator identity (fn runs as transition). */
async function claimAttempt(
  outboxId: string,
  publicEvidenceId: Buffer,
  claimedBy = "e1-audit-suite",
): Promise<{ token: string; owner: string }> {
  const result = await withAnchorOperator(async (db) => {
    const lease = await db.query(
      "SELECT * FROM ponte_claim_anchor_attempt($1, $2, $3)",
      [outboxId, publicEvidenceId, claimedBy],
    );
    return lease.rows[0] as { lease_token: string; lease_owner: string };
  });
  assert.ok(result, "claim must return a lease");
  return { token: result.lease_token, owner: result.lease_owner };
}

describe("evidence_outbox audit capture", { skip: !provisioned }, () => {
  test("all seven legitimate identity paths are captured with intact digests", async (t) => {
    // Path1 — application sealing INSERT, captured as ponte_app_login.
    await t.test("1. app sealing INSERT (ponte_app_login)", async () => {
      const row = await seedAnchorRow();
      // The scaffolding INSERT ran as the fixture owner; replace it with the
      // application's own two-column sealing INSERT.
      await fixtures("DELETE FROM evidence_outbox WHERE id = $1", [row.outboxId]);
      const appInsertClient = await app.connect();
      try {
        await verifyDisposableBootstrapServer(
          appUrl,
          (sql) => appInsertClient.query(sql),
          { expectedRole: "ponte_app_login" },
        );
        await appInsertClient.query(
          "INSERT INTO evidence_outbox(id, evidence_record_id) VALUES($1, $2)",
          [row.outboxId, row.evidenceId],
        );
      } finally {
        appInsertClient.release();
      }
      const rows = await auditRowsFor(row.outboxId);
      assertCaptured(rows, {
        operation: "INSERT",
        current: "ponte_app_login",
        session: "ponte_app_login",
      });
      // The owner scaffolding DELETE is captured too (owner path).
      assertCaptured(rows, { operation: "DELETE", current: "ponte_owner" });
    });

    // Path 2 — claim #1 through the SECURITY DEFINER claim function: called
    // as the operator, executed as ponte_anchor_transition.
    await t.test("2. claim #1 (ponte_anchor_transition)", async () => {
      const row = await seedAnchorRow();
      await claimAttempt(row.outboxId, row.publicEvidenceId);
      const rows = await auditRowsFor(row.outboxId);
      const claimed = rows.filter((r) => r.operation === "UPDATE");
      assert.ok(claimed.length >= 1, "claim must capture an UPDATE");
      assertCaptured(rows, {
        operation: "UPDATE",
        current: "ponte_anchor_transition",
      });
    });

    // Path 3 — record-signed: four artifacts persisted atomically, captured
    // as ponte_anchor_transition.
    await t.test("3. record-signed (ponte_anchor_transition)", async () => {
      const row = await seedAnchorRow();
      const lease = await claimAttempt(row.outboxId, row.publicEvidenceId);
      await withAnchorOperator(async (db) => {
        await db.query(
          "SELECT * FROM ponte_record_anchor_signed($1, $2, $3, $4, $5, $6, $7, $8)",
          [
            row.outboxId,
            row.publicEvidenceId,
            lease.token,
            lease.owner,
            ANCHOR_ARTIFACTS.transactionNonce,
            ANCHOR_ARTIFACTS.calldataHash,
            ANCHOR_ARTIFACTS.transactionHash,
            ANCHOR_ARTIFACTS.signedTransaction,
          ],
        );
      });
      const rows = await auditRowsFor(row.outboxId);
      const signed = rows.filter(
        (r) =>
          r.operation === "UPDATE" &&
          r.current_user_name === "ponte_anchor_transition" &&
          r.after_state !== null &&
          (r.after_state as { signed_transaction: unknown }).signed_transaction !==
            null,
      );
      assert.ok(
        signed.length >= 1,
        "record-signed must capture an UPDATE whose after state carries the signed transaction",
      );
      signed.forEach(assertDigestIntegrity);
    });

    // Path 4 — claim #2 after the retry deadline: a second transition-path
    // capture on the same row.
    await t.test("4. claim #2 (ponte_anchor_transition)", async () => {
      const row = await seedAnchorRow();
      await claimAttempt(row.outboxId, row.publicEvidenceId);
      // Release the claim-1 lease and move the retry deadline into the past
      // so claim #2 is due (the claim function rejects an active lease).
      await fixtures(
        `UPDATE evidence_outbox
            SET next_attempt_at = now() - interval '1 second',
                lease_token = NULL, lease_owner = NULL,
                lease_acquired_at = NULL, lease_expires_at = NULL
          WHERE id = $1`,
        [row.outboxId],
      );
      await claimAttempt(row.outboxId, row.publicEvidenceId, "e1-audit-suite-2");
      const rows = await auditRowsFor(row.outboxId);
      const claims = rows.filter(
        (r) =>
          r.operation === "UPDATE" &&
          r.current_user_name === "ponte_anchor_transition",
      );
      assert.ok(
        claims.length >= 2,
        `claim #1 and claim #2 must both be captured as ponte_anchor_transition (got ${claims.length})`,
      );
      claims.forEach(assertDigestIntegrity);
      // The due-time prime between them is an owner-path capture.
      assertCaptured(rows, {
        operation: "UPDATE",
        current: "ponte_owner",
      });
    });

    // Path 5 — mark-submitted: administrative priming, elevated to
    // ponte_owner (session stays ponte_migrator — provenance records both).
    await t.test("5. mark-submitted (ponte_owner)", async () => {
      const row = await seedAnchorRow();
      await markOutboxSubmitted(adminPool(), row.outboxId);
      const rows = await auditRowsFor(row.outboxId);
      const submitted = assertCaptured(rows, {
        operation: "UPDATE",
        current: "ponte_owner",
        session: "ponte_migrator",
      });
      assert.equal(
        (submitted.after_state as { submission_state: string }).submission_state,
        "submitted",
      );
    });

    // Path 6 — trusted confirmation: ponte_anchor_confirm (SECURITY DEFINER,
    // owned by ponte_anchor_confirm) called under that identity.
    await t.test("6. trusted confirmation (ponte_anchor_confirm)", async () => {
      const row = await seedAnchorRow();
      const txHash = Buffer.from(ANCHOR_ARTIFACTS.transactionHash);
      const blockHash = Buffer.alloc(32, 9);
      const attestor = Buffer.alloc(20, 10);
      // Prime the complete submitted state (the confirmation path requires
      // the persisted transaction hash to match).
      await fixtures(
        `UPDATE evidence_outbox
            SET submission_state='submitted',
                transaction_nonce=1,
                calldata_hash=$3,
                transaction_hash=$2,
                signed_transaction=$4,
                submitted_at=now()
          WHERE id=$1`,
        [
          row.outboxId,
          txHash,
          Buffer.from("ab".repeat(32), "hex"),
          Buffer.from("deadbeef".repeat(4), "hex"),
        ],
      );
      await withRole("ponte_anchor_confirm", async (db) => {
        await db.query(
          "SELECT ponte_anchor_confirm($1, $2, $3, now(), $4, $5, $6)",
          [
            row.outboxId,
            row.publicEvidenceId,
            txHash,
            12345678,
            blockHash,
            attestor,
          ],
        );
      });
      const rows = await auditRowsFor(row.outboxId);
      const confirmed = assertCaptured(rows, {
        operation: "UPDATE",
        current: "ponte_anchor_confirm",
      });
      assert.equal(
        (confirmed.after_state as { submission_state: string }).submission_state,
        "confirmed",
        "the captured after state must be the confirmed row",
      );
    });

    // Path 7 — direct owner UPDATE (fixture/state work under SET LOCAL ROLE
    // ponte_owner).
    await t.test("7. owner-direct UPDATE (ponte_owner)", async () => {
      const row = await seedAnchorRow();
      const before = (await auditRowsFor(row.outboxId)).length;
      await fixtures(
        "UPDATE evidence_outbox SET attempt_count = attempt_count + 1 WHERE id = $1",
        [row.outboxId],
      );
      const rows = await auditRowsFor(row.outboxId);
      assert.equal(rows.length, before + 1, "exactly one row captured");
      assertCaptured(rows, {
        operation: "UPDATE",
        current: "ponte_owner",
        session: "ponte_migrator",
      });
    });
  });

  test("capture is transactional: a rolled-back mutation leaves no audit row", async () => {
    const row = await seedAnchorRow();
    const before = (await auditRowsFor(row.outboxId)).length;
    if (!adminUrl) throw new Error("PONTE_TEST_ADMIN_DATABASE_URL is required");
    await assertDisposableTestAdminTarget(adminUrl);
    const client = new Client({ connectionString: adminUrl });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE ponte_owner");
      await client.query(
        "UPDATE evidence_outbox SET attempt_count = attempt_count + 7 WHERE id = $1",
        [row.outboxId],
      );
      // The capture row exists inside the transaction…
      const inTxn = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM evidence_outbox_audit WHERE evidence_id = $1",
        [row.outboxId],
      );
      assert.equal(
        inTxn.rows[0].n,
        before + 1,
        "the capture must be written in the mutating transaction",
      );
      await client.query("ROLLBACK");
    } finally {
      await client.end().catch(() => {});
    }
    // …and disappears with it: only committed transitions are recorded.
    const after = await auditRowsFor(row.outboxId);
    assert.equal(
      after.length,
      before,
      "a rolled-back mutation must leave no audit row",
    );
  });

  test("non-writer identities cannot mutate evidence_outbox", async () => {
    const row = await seedAnchorRow();
    assert.equal(
      await (async () => {
        try {
          await app.query(
            "SELECT transaction_hash FROM evidence_outbox WHERE id = $1",
            [row.outboxId],
          );
          return undefined;
        } catch (error) {
          return (error as { code?: string }).code;
        }
      })(),
      "42501",
      "the application identity holds no SELECT on the outbox's protected columns",
    );
    assert.equal(
      await (async () => {
        const appUpdateClient = await app.connect();
        try {
          await verifyDisposableBootstrapServer(
            appUrl,
            (sql) => appUpdateClient.query(sql),
            { expectedRole: "ponte_app_login" },
          );
          await appUpdateClient.query(
            "UPDATE evidence_outbox SET attempt_count = 99 WHERE id = $1",
            [row.outboxId],
          );
          return undefined;
        } catch (error) {
          return (error as { code?: string }).code;
        } finally {
          appUpdateClient.release();
        }
      })(),
      "42501",
      "the application identity holds no UPDATE on the outbox",
    );
    const operatorCode = await (async () => {
      try {
        await withAnchorOperator((db) =>
          db.query(
            "UPDATE evidence_outbox SET attempt_count = 99 WHERE id = $1",
            [row.outboxId],
          ),
        );
        return undefined;
      } catch (error) {
        return (error as { code?: string }).code;
      }
    })();
    assert.equal(
      operatorCode,
      "42501",
      "the anchor operator holds no UPDATE on the outbox",
    );
    // Denied statements are not captured: no audit row may exist for them.
    const rows = await auditRowsFor(row.outboxId);
    assert.ok(
      rows.every(
        (r) =>
          !(
            r.operation === "UPDATE" &&
            (r.after_state as { attempt_count?: number } | null)?.attempt_count ===
              99
          ),
      ),
      "a denied statement must never appear as a captured row",
    );
  });

  test("fixture reset empties evidence_outbox_audit together with evidence_outbox", async () => {
    const row = await seedAnchorRow();
    await markOutboxSubmitted(adminPool(), row.outboxId);
    const populated = await auditRowsFor(row.outboxId);
    assert.ok(populated.length >= 1, "sanity: the audit table is populated");
    await resetFixturesAdmin(adminPool());
    const remaining = await auditRowsFor(row.outboxId);
    assert.equal(
      remaining.length,
      0,
      "resetFixturesAdmin must empty the audit table with the outbox",
    );
    const outboxLeft = await fixturesRead(
      "SELECT count(*)::int AS n FROM evidence_outbox WHERE id = $1",
      [row.outboxId],
    );
    assert.equal(
      (outboxLeft.rows[0] as { n: number }).n,
      0,
      "the outbox row itself must be gone",
    );
  });

  test("capture serialization is GUC-independent under hostile session settings", async () => {
    const row = await seedAnchorRow();
    const transactionHash = "11".repeat(32);
    const attestorAddress = "aa".repeat(20);
    const confirmedAt = "2026-12-05T01:02:03.123456Z";

    const before = await auditRowsFor(row.outboxId);
    const maxId = before.reduce((m, r) => Math.max(m, r.id), 0);

    // The UPDATE runs inside one transaction whose session GUCs are hostile
    // to the serialization contract. The capture function pins its own
    // DateStyle/TimeZone/bytea_output, so the committed after_state must
    // still be ISO/UTC with hex bytea regardless of these settings. SET
    // LOCAL keeps the GUCs scoped to this transaction.
    await withRole("ponte_owner", async (db) => {
      await db.query("SET LOCAL DateStyle = 'SQL, DMY'");
      await db.query("SET LOCAL TimeZone = 'Asia/Tokyo'");
      await db.query("SET LOCAL bytea_output = 'escape'");
      // The four artifact columns must move together (all-or-nothing
      // CHECK); the confirmation fields ride along as a full shape.
      await db.query(
        `UPDATE evidence_outbox
            SET transaction_nonce = $1::numeric,
                calldata_hash = $2::bytea,
                transaction_hash = $3::bytea,
                signed_transaction = $4::bytea,
                submitted_at = $5::timestamptz,
                confirmed_at = $6::timestamptz,
                confirmed_block_number = $7::numeric,
                confirmed_block_hash = $8::bytea,
                attestor_address = $9::bytea
          WHERE id = $10`,
        [
          7,
          `\\x${"22".repeat(32)}`,
          `\\x${transactionHash}`,
          `\\x${"33".repeat(64)}`,
          confirmedAt,
          confirmedAt,
          12345678,
          `\\x${"44".repeat(32)}`,
          `\\x${attestorAddress}`,
          row.outboxId,
        ],
      );
    });

    const captured = (await auditRowsFor(row.outboxId)).filter(
      (r) => r.id > maxId,
    );
    const update = captured.find((r) => r.operation === "UPDATE");
    assert.ok(update, "the hostile-GUC UPDATE must be captured");
    const state = update.after_state as Record<string, unknown>;

    // bytea_output pinning: unpinned, 'escape' would serialize bytea as
    // octal escapes instead of \x-prefixed hex.
    assert.equal(
      typeof state.transaction_hash === "string" &&
        state.transaction_hash.startsWith("\\x") &&
        state.transaction_hash.length === 2 + 64,
      true,
      `after_state.transaction_hash must be \\x-hex (got ${String(
        state.transaction_hash,
      ).slice(0, 32)})`,
    );
    assert.equal(
      typeof state.attestor_address === "string" &&
        state.attestor_address.startsWith("\\x") &&
        state.attestor_address.length === 2 + 40,
      true,
      `after_state.attestor_address must be \\x-hex (got ${String(
        state.attestor_address,
      ).slice(0, 32)})`,
    );
    // DateStyle/TimeZone pinning: timestamptz serializes as canonical ISO
    // UTC text (+00:00), not the session's local spelling — under
    // TimeZone='Asia/Tokyo' an unpinned capture would say +09:00.
    assert.equal(
      state.confirmed_at,
      "2026-12-05T01:02:03.123456+00:00",
      "after_state.confirmed_at must be canonical ISO UTC text",
    );
    // The recorded digests match the TypeScript oracle for the captured
    // states — SQL/TS parity holds under the hostile GUCs too.
    assertDigestIntegrity(update);
  });
});
