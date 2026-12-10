/**
 * PR-E1 — audit-table reset semantics (provisioning item):
 * a fixture reset empties `evidence_outbox_audit` together with the outbox,
 * the reset's paired TRUNCATE lists the audit table immediately after the
 * outbox, and TRUNCATE fires no row-level triggers (the reset itself writes
 * no audit rows).
 *
 * The approved ORDER of the paired TRUNCATE — `evidence_outbox` immediately
 * followed by `evidence_outbox_audit` — is verified statically and under a
 * live ACCESS-SHARE block in `fixture-reset-lock-order.test.ts` (the inverted
 * order fails with 40P01 there); the statement the reset issues is asserted
 * here as well, directly on the fixture statement builder.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { fixtureScopeAvailable, fixturesRead } from "./helpers/fixtures";
import {
  resetFixturesAdmin,
  fixtureTruncateStatement,
} from "./helpers/admin-fixtures";
import { adminPool } from "./helpers/database-identities";
import {
  seedAnchorRow,
  withAnchorOwner,
  readOutboxRow,
} from "./helpers/anchor-fixtures";

const provisioned =
  fixtureScopeAvailable() && process.env.PONTE_TEST_APP_IDENTITY === "1";

async function auditCount(): Promise<number> {
  const result = await fixturesRead(
    `SELECT count(*)::int AS n FROM evidence_outbox_audit`,
  );
  return (result.rows[0] as { n: number }).n;
}

async function outboxCount(): Promise<number> {
  const result = await fixturesRead(
    `SELECT count(*)::int AS n FROM evidence_outbox`,
  );
  return (result.rows[0] as { n: number }).n;
}

describe("audit fixture reset semantics", { skip: !provisioned }, () => {
  test("TRUNCATE fires no row-level audit trigger", async () => {
    // Start from a known-empty audit table (tests share the database).
    await resetFixturesAdmin(adminPool());
    assert.equal(await auditCount(), 0, "precondition: empty audit table");

    const row = await seedAnchorRow();
    const seeded = await auditCount();
    assert.ok(seeded >= 1, "the seed INSERT into the outbox is captured");
    await withAnchorOwner(async (owner) => {
      await owner.query(
        `UPDATE evidence_outbox
            SET attempt_count = attempt_count + 1,
                next_attempt_at = now()
          WHERE id = $1`,
        [row.outboxId],
      );
    });
    assert.equal(
      await auditCount(),
      seeded + 1,
      "the mutation must be captured before the truncation",
    );

    // The paired TRUNCATE must not add audit rows: AFTER-row triggers never
    // fire for TRUNCATE (it is not an INSERT/UPDATE/DELETE), so the reset
    // leaves the audit empty without synthesising a 'truncated' record.
    await resetFixturesAdmin(adminPool());
    assert.equal(await auditCount(), 0, "the audit must be empty after reset");
    assert.equal(await outboxCount(), 0, "the outbox must be empty after reset");

    // Re-seed and mutate: captures still work after the reset (the trigger
    // was neither disabled nor dropped by the truncation).
    const fresh = await seedAnchorRow();
    const reseeded = await auditCount();
    await withAnchorOwner(async (owner) => {
      await owner.query(
        `UPDATE evidence_outbox
            SET attempt_count = attempt_count + 1,
                next_attempt_at = now()
          WHERE id = $1`,
        [fresh.outboxId],
      );
    });
    assert.equal(
      await auditCount(),
      reseeded + 1,
      "post-reset mutations must be captured again (trigger still live)",
    );
    const captured = await fixturesRead(
      `SELECT before_state, after_state
         FROM evidence_outbox_audit
        ORDER BY id DESC
        LIMIT 1`,
    );
    assert.ok(
      (captured.rows[0] as { before_state: unknown }).before_state,
      "the UPDATE capture carries its before image",
    );
    assert.ok(
      (captured.rows[0] as { after_state: unknown }).after_state,
      "the after image must be present",
    );
    await readOutboxRow(fresh.outboxId);
  });

  test("resetFixturesAdmin truncates the outbox and the audit as one ordered pair", async () => {
    const result = await resetFixturesAdmin(adminPool());
    assert.ok(
      result.truncated.includes("evidence_outbox"),
      "the outbox must be truncated",
    );
    assert.ok(
      result.truncated.includes("evidence_outbox_audit"),
      "the audit must be truncated with it",
    );
    assert.equal(
      result.truncated.indexOf("evidence_outbox_audit"),
      result.truncated.indexOf("evidence_outbox") + 1,
      "the audit truncate must immediately follow the outbox truncate",
    );
    // The statement builder itself carries the approved order.
    const statement = fixtureTruncateStatement([
      "route_decision_evidence",
      "evidence_outbox",
      "evidence_outbox_audit",
    ]);
    const outboxAt = statement.indexOf("evidence_outbox");
    const auditAt = statement.indexOf("evidence_outbox_audit");
    assert.ok(outboxAt >= 0 && auditAt > outboxAt, statement);
    assert.equal(
      await auditCount(),
      0,
      "the audit must be empty after the reset",
    );
    assert.equal(await outboxCount(), 0, "the outbox must be empty after reset");
  });
});
