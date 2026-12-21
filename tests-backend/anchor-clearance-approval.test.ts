/**
 * PR-A: artifact-clearance approvals — the one-time, fingerprint-bound,
 * atomic approval that is the ONLY path to destructive artifact clearing.
 *
 * Coverage (the mandatory PR-A test list, approval half):
 * - `ponte_clear_anchor_artifacts` end to end as the owner identity:
 *   metadata gates → approval INSERT → artifact clear → consumption, all in
 *   one transaction, with `approved_by` = the invoking session user;
 * - SQL ↔ TypeScript fingerprint equality over the canonical encoding;
 * - atomicity: a rollback between clear and consumption restores the
 *   artifacts and leaves no approval row; a duplicate unconsumed approval
 *   fails with 23505 and leaves the row untouched;
 * - concurrent insertion: two transactions inserting the same approval —
 *   one commits, the other fails with SQLSTATE 23505;
 * - the trigger refuses manual clearing without exactly one matching
 *   unconsumed approval, and allows it with one;
 * - consumed approvals are permanent: the partial unique index exempts
 *   them, a new approval for the same fingerprint is possible, and no
 *   runtime role holds DELETE;
 * - lifecycle A/B: fingerprints are recomputed from the exact OLD artifact
 *   values, and correctness never depends on fingerprints differing across
 *   lifecycles;
 * - privilege boundaries: neither the operator nor the application can read
 *   or write the approval table or EXECUTE the destructive function; the
 *   operator cannot UPDATE the outbox at all.
 * - irreversible consumption: the BEFORE UPDATE guard rejects consumed→NULL,
 *   a moved consumed timestamp, and any identity/audit-metadata mutation
 *   (23514 `clearance_approval_immutable` /
 *   `clearance_consumption_irreversible`), while the legitimate owner
 *   clearance keeps inserting, clearing and consuming atomically; runtime
 *   roles hold no UPDATE/DELETE on the approval table at all.
 *
 * Skips when the provisioned test identities are absent.
 */

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { safePool } from "./helpers/safe-pool";
import {
  ANCHOR_ARTIFACTS,
  artifactsAreCleared,
  artifactsAreComplete,
  expectedFingerprint,
  readOutboxRow,
  seedAnchorRow,
  sqlstate,
  withAnchorOperator,
  withAnchorOwner,
  withAnchorTransition,
  type AnchorRow,
} from "./helpers/anchor-fixtures";
import { fixtureScopeAvailable, fixtures, fixturesRead } from "./helpers/fixtures";
import {
  assertDisposableApplicationTarget,
  verifyDisposableBootstrapServer,
  withPoolIdentityVerification,
} from "./helpers/bootstrap-target";

const provisioned =
  fixtureScopeAvailable() && process.env.PONTE_TEST_APP_IDENTITY === "1";
const appUrl = process.env.DATABASE_URL;

let app: Pool;

before(() => {
  if (!provisioned) return;
  assert.ok(appUrl, "DATABASE_URL is required for the application identity");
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

/** The approved remote-push metadata for a clearance call. */
function clearanceMetadata(row: AnchorRow, overrides: Record<string, unknown> = {}) {
  return {
    path: `docs/demo/verification/revert-${row.outboxId}.json`,
    commitSha: "a".repeat(40),
    blobSha: "b".repeat(40),
    remoteRef: "refs/heads/main",
    verifiedAt: new Date(),
    note: "pushed and remote-verified before destructive clearing",
    ...overrides,
  };
}

/** Calls the destructive clearance function under an elevated identity. */
async function callClear(
  row: AnchorRow,
  identity: "owner" | "operator",
  overrides: Record<string, unknown> = {},
): Promise<string | undefined> {
  const meta = clearanceMetadata(row, overrides);
  const run = (db: { query: (sql: string, values?: unknown[]) => Promise<unknown> }) =>
    db.query(
      `SELECT * FROM ponte_clear_anchor_artifacts($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        row.outboxId,
        row.publicEvidenceId,
        overrides.transactionHash ?? ANCHOR_ARTIFACTS.transactionHash,
        overrides.registryAddress ?? row.registryAddress,
        meta.path,
        meta.commitSha,
        meta.blobSha,
        meta.remoteRef,
        meta.verifiedAt,
        meta.note,
      ],
    );
  if (identity === "owner") {
    return sqlstate(() => withAnchorOwner((db) => run(db)));
  }
  return sqlstate(() => withAnchorOperator((db) => run(db)));
}

/**
 * Runs `run` and returns the raised error's SQLSTATE and message; fails the
 * test if the statement unexpectedly succeeds. Used for the guard's negative
 * mutation probes, where the exact refusal (not just "some error") matters.
 */
async function raised(
  run: () => Promise<unknown>,
): Promise<{ code?: string; message: string }> {
  try {
    await run();
  } catch (error) {
    const e = error as { code?: string; message: string };
    return { code: e.code, message: e.message };
  }
  return assert.fail("expected the statement to be rejected");
}

/** Seeds an outbox row already in `failed` with the complete artifact set. */
async function seedFailedRow(): Promise<AnchorRow> {
  const row = await seedAnchorRow();
  await fixtures(
    `UPDATE evidence_outbox
        SET submission_state = 'failed',
            transaction_nonce = $2,
            calldata_hash = $3,
            transaction_hash = $4,
            signed_transaction = $5,
            last_failure_class = 'receipt_reverted',
            last_failure_at = now()
      WHERE id = $1`,
    [
      row.outboxId,
      ANCHOR_ARTIFACTS.transactionNonce,
      ANCHOR_ARTIFACTS.calldataHash,
      ANCHOR_ARTIFACTS.transactionHash,
      ANCHOR_ARTIFACTS.signedTransaction,
    ],
  );
  return row;
}

/** The stored fingerprint of a row's exact OLD artifact values (via SQL). */
async function storedFingerprint(row: AnchorRow): Promise<Buffer> {
  const result = await fixturesRead(
    `SELECT ponte_anchor_artifact_fingerprint(
              o.id, e.public_evidence_id, e.chain_id, e.registry_address,
              o.transaction_nonce::text, o.calldata_hash, o.transaction_hash,
              o.signed_transaction) AS fp
       FROM evidence_outbox o
       JOIN route_decision_evidence e ON e.id = o.evidence_record_id
      WHERE o.id = $1`,
    [row.outboxId],
  );
  return result.rows[0].fp as Buffer;
}

/** The expected TypeScript fingerprint for a row's current artifact values. */
async function tsFingerprint(row: AnchorRow): Promise<Buffer> {
  const state = await readOutboxRow(row.outboxId);
  const evidence = await fixturesRead(
    `SELECT public_evidence_id, chain_id, registry_address
       FROM route_decision_evidence WHERE id = $1`,
    [row.evidenceId],
  );
  const e = evidence.rows[0];
  return expectedFingerprint({
    outboxId: row.outboxId,
    publicEvidenceId: e.public_evidence_id as Buffer,
    chainId: String(e.chain_id),
    registryAddress: e.registry_address as Buffer,
    transactionNonce: state.transaction_nonce,
    calldataHash: state.calldata_hash,
    transactionHash: state.transaction_hash,
    signedTransaction: state.signed_transaction,
  });
}

describe("anchor artifact clearance", { skip: !provisioned }, () => {
  test("SQL and TypeScript fingerprints agree over the canonical encoding", async () => {
    const row = await seedFailedRow();
    const fromSql = await storedFingerprint(row);
    const fromTs = await tsFingerprint(row);
    assert.equal(fromSql.length, 32, "fingerprint is 32 bytes");
    assert.deepEqual(
      fromSql,
      fromTs,
      "the SQL fingerprint must equal the TypeScript mirror byte for byte",
    );

    // NULL fields contribute a zero length, not a 4-byte zero value: a NULL
    // nonce must not equal nonce '0'. The lifecycle trigger forbids partial
    // artifact rows on evidence_outbox, so the distinction is proven at the
    // canonical encoder itself over otherwise identical inputs.
    const encode = (nonce: string | null): Promise<Buffer> =>
      fixturesRead(
        `SELECT ponte_anchor_artifact_fingerprint(
                  $1::uuid, $2::bytea, $3::numeric, $4::bytea, $5::text,
                  $6::bytea, $7::bytea, $8::bytea) AS fp`,
        [
          row.outboxId,
          row.publicEvidenceId,
          421614,
          row.registryAddress,
          nonce,
          ANCHOR_ARTIFACTS.calldataHash,
          ANCHOR_ARTIFACTS.transactionHash,
          ANCHOR_ARTIFACTS.signedTransaction,
        ],
      ).then((result) => result.rows[0].fp as Buffer);
    const mirror = (nonce: string | null): Buffer =>
      expectedFingerprint({
        outboxId: row.outboxId,
        publicEvidenceId: row.publicEvidenceId,
        chainId: 421614,
        registryAddress: row.registryAddress,
        transactionNonce: nonce,
        calldataHash: ANCHOR_ARTIFACTS.calldataHash,
        transactionHash: ANCHOR_ARTIFACTS.transactionHash,
        signedTransaction: ANCHOR_ARTIFACTS.signedTransaction,
      });
    const nullFp = await encode(null);
    const zeroFp = await encode("0");
    assert.notDeepEqual(
      nullFp,
      zeroFp,
      "NULL nonce and '0' nonce must produce different fingerprints",
    );
    assert.deepEqual(nullFp, mirror(null));
    assert.deepEqual(zeroFp, mirror("0"));
  });

  test("clearance as the owner: metadata gates, approval, clear and consume in one transaction", async () => {
    const row = await seedFailedRow();
    const fingerprint = await storedFingerprint(row);

    // Metadata gates — every one fails closed before any write.
    assert.equal(
      await callClear(row, "owner", { path: "docs/demo/verification/other.json" }),
      "22023",
      "artifact path pattern is enforced",
    );
    assert.equal(
      await callClear(row, "owner", { commitSha: "not-a-sha" }),
      "22023",
      "40-hex commit sha is enforced",
    );
    assert.equal(
      await callClear(row, "owner", { blobSha: "xyz" }),
      "22023",
      "40..64-hex blob sha is enforced",
    );
    assert.equal(
      await callClear(row, "owner", { remoteRef: "   " }),
      "22023",
      "non-empty remote ref is enforced",
    );
    assert.equal(
      await callClear(row, "owner", { verifiedAt: new Date(Date.now() - 48 * 3600_000) }),
      "22023",
      "stale remote verification is refused",
    );
    assert.equal(
      await callClear(row, "owner", { note: " " }),
      "22023",
      "clearance note is required",
    );
    assert.equal(
      await callClear(row, "owner", { transactionHash: Buffer.alloc(32, 1) }),
      "22023",
      "the approval binds the exact OLD transaction hash",
    );

    // No approval or clearing happened during the gate failures.
    let state = await readOutboxRow(row.outboxId);
    assert.ok(artifactsAreComplete(state), "gates must not clear anything");
    const approvals = await fixturesRead(
      `SELECT count(*)::int AS n FROM anchor_artifact_clearance WHERE outbox_id = $1`,
      [row.outboxId],
    );
    assert.equal(approvals.rows[0].n, 0, "no approval row may exist yet");

    // The successful clearance: one transaction — approval INSERT, four
    // artifact NULLs, consumption — with approved_by = session user.
    const sessionUser = await withAnchorOwner(async (db) => {
      const result = await db.query("SELECT session_user AS u");
      return (result.rows[0] as { u: string }).u;
    });
    assert.equal(await callClear(row, "owner"), undefined, "clearance must succeed");

    state = await readOutboxRow(row.outboxId);
    assert.ok(artifactsAreCleared(state), "all four artifacts must be cleared");
    assert.equal(
      state.submission_state,
      "failed",
      "clearance does not change the lifecycle state",
    );

    const stored = await fixturesRead(
      `SELECT approved_by, consumed_at, artifact_fingerprint, clearance_note,
              artifact_path, git_commit_sha, git_blob_sha, git_remote_ref,
              remote_verified_at, transaction_hash
         FROM anchor_artifact_clearance WHERE outbox_id = $1`,
      [row.outboxId],
    );
    assert.equal(stored.rowCount, 1, "exactly one approval row");
    const approval = stored.rows[0];
    assert.equal(approval.approved_by, sessionUser, "approved_by = session user");
    assert.ok(approval.consumed_at, "the approval must be consumed");
    assert.deepEqual(
      approval.artifact_fingerprint,
      fingerprint,
      "the approval stores the fingerprint of the exact OLD artifacts",
    );
    assert.deepEqual(
      approval.transaction_hash,
      ANCHOR_ARTIFACTS.transactionHash,
      "the approval stores the OLD transaction hash",
    );
    assert.equal(
      approval.artifact_path,
      `docs/demo/verification/revert-${row.outboxId}.json`,
    );

    // Re-clearing an already-cleared row fails: no artifacts remain.
    assert.equal(
      await callClear(row, "owner"),
      "22023",
      "clearance requires present artifacts",
    );
  });

  test("clearance is refused to the operator and the application identities", async () => {
    const row = await seedFailedRow();

    // The operator cannot EXECUTE the destructive function at all.
    assert.equal(
      await callClear(row, "operator"),
      "42501",
      "operator must not EXECUTE ponte_clear_anchor_artifacts",
    );
    // ...and holds no privilege on the approval table or the outbox writes.
    assert.equal(
      await sqlstate(() =>
        withAnchorOperator((db) =>
          db.query(`SELECT count(*) FROM anchor_artifact_clearance`),
        ),
      ),
      "42501",
      "operator must not read the approval table",
    );
    assert.equal(
      await sqlstate(() =>
        withAnchorOperator((db) =>
          db.query(
            `INSERT INTO anchor_artifact_clearance(outbox_id, evidence_public_id, chain_id, registry_address, artifact_fingerprint, artifact_path, git_commit_sha, git_blob_sha, git_remote_ref, remote_verified_at, clearance_note, approved_by)
             VALUES($1,$2,421614,$3,$4,'docs/demo/verification/revert-x.json','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','refs/heads/main',now(),'note','operator')`,
            [row.outboxId, row.publicEvidenceId, row.registryAddress, Buffer.alloc(32, 1)],
          ),
        ),
      ),
      "42501",
      "operator must not insert approvals",
    );
    assert.equal(
      await sqlstate(() =>
        withAnchorOperator((db) =>
          db.query(`UPDATE evidence_outbox SET submission_state = 'pending' WHERE id = $1`, [
            row.outboxId,
          ]),
        ),
      ),
      "42501",
      "operator must not UPDATE the outbox directly",
    );

    // The application identity: same walls.
    const appClient = await app.connect();
    try {
      assertDisposableApplicationTarget(appUrl);
      await verifyDisposableBootstrapServer(appUrl, (sql) => appClient.query(sql), {
        expectedRole: "ponte_app_login",
      });
      await assert.rejects(
        () => appClient.query(`SELECT count(*) FROM anchor_artifact_clearance`),
        (error: unknown) => {
          assert.equal((error as { code?: string }).code, "42501");
          return true;
        },
        "app approval-table SELECT must fail closed",
      );
      await assert.rejects(
        async () => {
          await verifyDisposableBootstrapServer(
            appUrl,
            (sql) => appClient.query(sql),
            { expectedRole: "ponte_app_login" },
          );
          return appClient.query(
            `SELECT ponte_clear_anchor_artifacts($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              row.outboxId,
              row.publicEvidenceId,
              ANCHOR_ARTIFACTS.transactionHash,
              row.registryAddress,
              `docs/demo/verification/revert-${row.outboxId}.json`,
              "a".repeat(40),
              "b".repeat(40),
              "refs/heads/main",
              new Date(),
              "an application attempt to clear artifacts must be refused",
            ],
          );
        },
        (error: unknown) => {
          assert.equal((error as { code?: string }).code, "42501");
          return true;
        },
        "app clear call must fail closed",
      );
    } finally {
      appClient.release();
    }
  });

  test("the trigger refuses manual clearing without an approval and allows it with exactly one", async () => {
    const row = await seedFailedRow();
    const fingerprint = await storedFingerprint(row);

    // Without an approval: the UPDATE is refused and nothing changes.
    assert.equal(
      await sqlstate(() =>
        fixtures(
          `UPDATE evidence_outbox
              SET transaction_nonce = NULL, calldata_hash = NULL,
                  transaction_hash = NULL, signed_transaction = NULL
            WHERE id = $1`,
          [row.outboxId],
        ),
      ),
      "23514",
      "manual clearing without an approval must fail closed",
    );
    let state = await readOutboxRow(row.outboxId);
    assert.ok(artifactsAreComplete(state), "artifacts must be untouched");

    // With exactly one matching unconsumed approval (inserted directly by
    // the owner, as the CLI would never do — the function is the only
    // supported writer, this proves the trigger's positive path): allowed.
    await fixtures(
      `INSERT INTO anchor_artifact_clearance(
         outbox_id, evidence_public_id, chain_id, registry_address,
         transaction_hash, artifact_fingerprint, artifact_path, git_commit_sha,
         git_blob_sha, git_remote_ref, remote_verified_at, clearance_note,
         approved_by, approved_at, consumed_at)
       VALUES($1,$2,421614,$3,$4,$5,$6,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','refs/heads/main',now(),
              'manual positive-path approval for the trigger','ponte_owner',now(),NULL)`,
      [
        row.outboxId,
        row.publicEvidenceId,
        row.registryAddress,
        ANCHOR_ARTIFACTS.transactionHash,
        fingerprint,
        `docs/demo/verification/revert-${row.outboxId}.json`,
      ],
    );
    await fixtures(
      `UPDATE evidence_outbox
          SET transaction_nonce = NULL, calldata_hash = NULL,
              transaction_hash = NULL, signed_transaction = NULL
        WHERE id = $1`,
      [row.outboxId],
    );
    state = await readOutboxRow(row.outboxId);
    assert.ok(artifactsAreCleared(state), "one approval allows the clear");

    // The approval is still unconsumed (the manual path never consumes), so
    // a second approval for the same fingerprint is impossible: the partial
    // unique index fails with 23505.
    assert.equal(
      await sqlstate(() =>
        fixtures(
          `INSERT INTO anchor_artifact_clearance(
             outbox_id, evidence_public_id, chain_id, registry_address,
             transaction_hash, artifact_fingerprint, artifact_path, git_commit_sha,
             git_blob_sha, git_remote_ref, remote_verified_at, clearance_note,
             approved_by, approved_at, consumed_at)
           VALUES($1,$2,421614,$3,$4,$5,$6,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                  'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','refs/heads/main',now(),
                  'duplicate approval attempt','ponte_owner',now(),NULL)`,
          [
            row.outboxId,
            row.publicEvidenceId,
            row.registryAddress,
            ANCHOR_ARTIFACTS.transactionHash,
            fingerprint,
            `docs/demo/verification/revert-${row.outboxId}.json`,
          ],
        ),
      ),
      "23505",
      "a second unconsumed approval for the same fingerprint must collide",
    );
  });

  test("two concurrent transactions inserting the same approval: one succeeds, the other gets 23505", async () => {
    const row = await seedFailedRow();
    const fingerprint = await storedFingerprint(row);
    const insertApproval = async (db: {
      query: (sql: string, values?: unknown[]) => Promise<unknown>;
    }) =>
      db.query(
        `INSERT INTO anchor_artifact_clearance(
           outbox_id, evidence_public_id, chain_id, registry_address,
           transaction_hash, artifact_fingerprint, artifact_path, git_commit_sha,
           git_blob_sha, git_remote_ref, remote_verified_at, clearance_note,
           approved_by, approved_at, consumed_at)
         VALUES($1,$2,421614,$3,$4,$5,$6,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','refs/heads/main',now(),
                'concurrent approval','ponte_owner',now(),NULL)`,
        [
          row.outboxId,
          row.publicEvidenceId,
          row.registryAddress,
          ANCHOR_ARTIFACTS.transactionHash,
          fingerprint,
          `docs/demo/verification/revert-${row.outboxId}.json`,
        ],
      );

    // Two elevated transactions on separate connections: the first inserts
    // and holds the unique index; the second blocks on the index wait, then
    // fails with 23505 when the first commits.
    const results = await Promise.allSettled([
      withAnchorOwner(insertApproval),
      (async () => {
        // Give T1 a moment to take the index entry first.
        await new Promise((resolve) => setTimeout(resolve, 250));
        return withAnchorOwner(insertApproval);
      })(),
    ]);

    const [first, second] = results;
    assert.equal(first.status, "fulfilled", "the first insertion must succeed");
    if (second.status === "rejected") {
      assert.equal(
        (second.reason as { code?: string }).code,
        "23505",
        "the concurrent duplicate must fail with 23505",
      );
    } else {
      // Both fulfilled only if the second ran entirely after the first
      // committed AND the index still rejected nothing — impossible for the
      // same (outbox, fingerprint) while unconsumed; fail loudly.
      assert.fail("the concurrent duplicate must not succeed");
    }

    const stored = await fixturesRead(
      `SELECT count(*)::int AS n FROM anchor_artifact_clearance
        WHERE outbox_id = $1 AND artifact_fingerprint = $2 AND consumed_at IS NULL`,
      [row.outboxId, fingerprint],
    );
    assert.equal(stored.rows[0].n, 1, "exactly one unconsumed approval");
  });

  test("a rollback between approval and consumption restores the artifacts atomically", async () => {
    const row = await seedFailedRow();

    // Run the whole clearance inside an explicit transaction and roll it
    // back: the four artifacts must be present again and no approval row
    // may remain — insert → clear → consume is one atomic unit.
    // The metadata (including `verifiedAt`) is minted BEFORE the transaction
    // opens, as everywhere else: a Date created inside the transaction can
    // land in a later millisecond than the transaction's `now()`, which the
    // function's `p_remote_verified_at > now()` gate rejects as "future".
    const meta = clearanceMetadata(row);
    await withAnchorOwner(async (db) => {
      await db.query(
        `SELECT * FROM ponte_clear_anchor_artifacts($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          row.outboxId,
          row.publicEvidenceId,
          ANCHOR_ARTIFACTS.transactionHash,
          row.registryAddress,
          meta.path,
          meta.commitSha,
          meta.blobSha,
          meta.remoteRef,
          meta.verifiedAt,
          meta.note,
        ],
      );
      // Prove the in-transaction effect before the rollback.
      const inside = await db.query(
        `SELECT transaction_nonce, calldata_hash, transaction_hash, signed_transaction
           FROM evidence_outbox WHERE id = $1`,
        [row.outboxId],
      );
      const insideRow = inside.rows[0] as Record<string, unknown>;
      assert.equal(insideRow.transaction_nonce, null, "cleared inside the txn");
      throw new Error("forced-rollback");
    }).catch((error: unknown) => {
      assert.equal((error as Error).message, "forced-rollback");
    });

    const state = await readOutboxRow(row.outboxId);
    assert.ok(
      artifactsAreComplete(state),
      "a rollback must restore all four artifacts",
    );
    const stored = await fixturesRead(
      `SELECT count(*)::int AS n FROM anchor_artifact_clearance WHERE outbox_id = $1`,
      [row.outboxId],
    );
    assert.equal(stored.rows[0].n, 0, "no approval row may survive the rollback");
  });

  test("consumed approvals are permanent and lifecycle B may approve the same fingerprint again", async () => {
    const row = await seedFailedRow();
    const fingerprint = await storedFingerprint(row);

    // Lifecycle A: full clearance (approval consumed).
    assert.equal(await callClear(row, "owner"), undefined);
    const first = await fixturesRead(
      `SELECT consumed_at FROM anchor_artifact_clearance WHERE outbox_id = $1`,
      [row.outboxId],
    );
    assert.equal(first.rowCount, 1);
    assert.ok(first.rows[0].consumed_at, "lifecycle A approval is consumed");

    // Reopen + re-sign the SAME artifact values (lifecycle B): the
    // fingerprint over the identical OLD values is identical by design —
    // correctness must not depend on fingerprints differing across
    // lifecycles. The consumed row does not block a fresh approval.
    await fixtures(
      `UPDATE evidence_outbox
          SET submission_state = 'pending', attempt_count = 0, submitted_at = NULL
        WHERE id = $1`,
      [row.outboxId],
    );
    await fixtures(
      `UPDATE evidence_outbox
          SET submission_state = 'retryable',
              transaction_nonce = $2, calldata_hash = $3,
              transaction_hash = $4, signed_transaction = $5
        WHERE id = $1`,
      [
        row.outboxId,
        ANCHOR_ARTIFACTS.transactionNonce,
        ANCHOR_ARTIFACTS.calldataHash,
        ANCHOR_ARTIFACTS.transactionHash,
        ANCHOR_ARTIFACTS.signedTransaction,
      ],
    );
    await fixtures(
      `UPDATE evidence_outbox SET submission_state = 'failed' WHERE id = $1`,
      [row.outboxId],
    );
    const fingerprintB = await storedFingerprint(row);
    assert.deepEqual(
      fingerprintB,
      fingerprint,
      "the same OLD artifact values must fingerprint identically in lifecycle B",
    );

    assert.equal(
      await callClear(row, "owner"),
      undefined,
      "a consumed approval must not block the next lifecycle's approval",
    );
    const all = await fixturesRead(
      `SELECT consumed_at FROM anchor_artifact_clearance
        WHERE outbox_id = $1 ORDER BY approved_at`,
      [row.outboxId],
    );
    assert.equal(all.rowCount, 2, "both approvals are stored permanently");
    for (const entry of all.rows) {
      assert.ok(entry.consumed_at, "every stored approval is consumed");
    }

    // No runtime role holds DELETE on the approval table.
    const dels = await fixturesRead(
      `SELECT has_table_privilege('ponte_anchor_operator', 'anchor_artifact_clearance', 'DELETE') AS op,
              has_table_privilege('ponte_app', 'anchor_artifact_clearance', 'DELETE') AS app,
              has_table_privilege('ponte_app_login', 'anchor_artifact_clearance', 'DELETE') AS login,
              has_table_privilege('ponte_rewrap_operator', 'anchor_artifact_clearance', 'DELETE') AS rewrap,
              has_table_privilege('ponte_anchor_transition', 'anchor_artifact_clearance', 'DELETE') AS tr`,
    );
    const row0 = dels.rows[0] as Record<string, boolean>;
    for (const [name, value] of Object.entries(row0)) {
      assert.equal(value, false, `${name} must not hold DELETE`);
    }
  });

  test("lifecycle A/B: a wrong binding or foreign evidence identity can never consume an approval", async () => {
    const row = await seedFailedRow();
    const other = await seedFailedRow();
    const fingerprint = await storedFingerprint(row);

    // An approval bound to another outbox's evidence cannot clear this row.
    assert.equal(
      await sqlstate(() =>
        withAnchorOwner((db) =>
          db.query(
            `SELECT * FROM ponte_clear_anchor_artifacts($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              row.outboxId,
              other.publicEvidenceId, // wrong evidence identity
              ANCHOR_ARTIFACTS.transactionHash,
              row.registryAddress,
              `docs/demo/verification/revert-${row.outboxId}.json`,
              "a".repeat(40),
              "b".repeat(40),
              "refs/heads/main",
              new Date(),
              "a cross-row binding attempt must fail closed",
            ],
          ),
        ),
      ),
      "22023",
      "the evidence identity must bind to the outbox row",
    );

    // A matching approval whose transaction_hash differs from the stored OLD
    // value never matches the trigger's fingerprint equality.
    await fixtures(
      `INSERT INTO anchor_artifact_clearance(
         outbox_id, evidence_public_id, chain_id, registry_address,
         transaction_hash, artifact_fingerprint, artifact_path, git_commit_sha,
         git_blob_sha, git_remote_ref, remote_verified_at, clearance_note,
         approved_by, approved_at, consumed_at)
       VALUES($1,$2,421614,$3,$4,$5,$6,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','refs/heads/main',now(),
              'binding mismatch probe','ponte_owner',now(),NULL)`,
      [
        row.outboxId,
        row.publicEvidenceId,
        row.registryAddress,
        Buffer.alloc(32, 0x99), // transaction_hash differs from the OLD value
        fingerprint,
        `docs/demo/verification/revert-${row.outboxId}.json`,
      ],
    );
    assert.equal(
      await sqlstate(() =>
        fixtures(
          `UPDATE evidence_outbox
              SET transaction_nonce = NULL, calldata_hash = NULL,
                  transaction_hash = NULL, signed_transaction = NULL
            WHERE id = $1`,
          [row.outboxId],
        ),
      ),
      "23514",
      "an approval with a mismatched OLD transaction_hash must not unlock clearing",
    );
    const state = await readOutboxRow(row.outboxId);
    assert.ok(artifactsAreComplete(state), "artifacts must be untouched");
  });

  test("an approval is consumed exactly once and the transition is irreversible", async () => {
    const row = await seedFailedRow();
    const fingerprint = await storedFingerprint(row);

    // Setup: one UNCONSUMED approval, inserted directly (the trigger under
    // test is a row trigger — INSERTs are unaffected by design).
    await fixtures(
      `INSERT INTO anchor_artifact_clearance(
         outbox_id, evidence_public_id, chain_id, registry_address,
         transaction_hash, artifact_fingerprint, artifact_path, git_commit_sha,
         git_blob_sha, git_remote_ref, remote_verified_at, clearance_note,
         approved_by, approved_at, consumed_at)
       VALUES($1,$2,421614,$3,$4,$5,$6,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','refs/heads/main',now(),
              'irreversibility probe','ponte_owner',now(),NULL)`,
      [
        row.outboxId,
        row.publicEvidenceId,
        row.registryAddress,
        ANCHOR_ARTIFACTS.transactionHash,
        fingerprint,
        `docs/demo/verification/revert-${row.outboxId}.json`,
      ],
    );

    // (1) An unconsumed approval CAN be consumed — by the restricted
    // transition role, the only identity holding UPDATE (consumed_at).
    const consumed = (await withAnchorTransition((db) =>
      db.query(
        `UPDATE anchor_artifact_clearance
            SET consumed_at = now()
          WHERE outbox_id = $1 AND consumed_at IS NULL`,
        [row.outboxId],
      ),
    )) as { rowCount: number };
    assert.equal(consumed.rowCount, 1, "exactly one row consumed once");
    const afterConsume = await fixturesRead(
      `SELECT consumed_at FROM anchor_artifact_clearance WHERE outbox_id = $1`,
      [row.outboxId],
    );
    const original = afterConsume.rows[0].consumed_at;
    assert.ok(original, "the approval must now be consumed");

    // (2) Resetting a consumed approval back to NULL is rejected by the
    // database guard — the row keeps its exact timestamp.
    const reset = await raised(() =>
      withAnchorTransition((db) =>
        db.query(
          `UPDATE anchor_artifact_clearance
              SET consumed_at = NULL
            WHERE outbox_id = $1`,
          [row.outboxId],
        ),
      ),
    );
    assert.equal(reset.code, "23514", "the guard refuses with a CHECK-class error");
    assert.match(
      reset.message,
      /clearance_consumption_irreversible/,
      "the refusal must come from the irreversible-consumption guard",
    );

    // (3) Moving an already-consumed timestamp is equally rejected.
    const move = await raised(() =>
      withAnchorTransition((db) =>
        db.query(
          `UPDATE anchor_artifact_clearance
              SET consumed_at = consumed_at + interval '1 microsecond'
            WHERE outbox_id = $1`,
          [row.outboxId],
        ),
      ),
    );
    assert.equal(move.code, "23514");
    assert.match(move.message, /clearance_consumption_irreversible/);

    // Neither refusal changed anything.
    const unchanged = await fixturesRead(
      `SELECT consumed_at FROM anchor_artifact_clearance WHERE outbox_id = $1`,
      [row.outboxId],
    );
    assert.deepEqual(
      unchanged.rows[0].consumed_at,
      original,
      "the consumed timestamp must be exactly what the consumption wrote",
    );
  });

  test("approval identity and audit metadata are immutable; runtime roles cannot touch the table", async () => {
    const row = await seedFailedRow();
    const fingerprint = await storedFingerprint(row);
    await fixtures(
      `INSERT INTO anchor_artifact_clearance(
         outbox_id, evidence_public_id, chain_id, registry_address,
         transaction_hash, artifact_fingerprint, artifact_path, git_commit_sha,
         git_blob_sha, git_remote_ref, remote_verified_at, clearance_note,
         approved_by, approved_at, consumed_at)
       VALUES($1,$2,421614,$3,$4,$5,$6,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','refs/heads/main',now(),
              'immutability probe','ponte_owner',now(),NULL)`,
      [
        row.outboxId,
        row.publicEvidenceId,
        row.registryAddress,
        ANCHOR_ARTIFACTS.transactionHash,
        fingerprint,
        `docs/demo/verification/revert-${row.outboxId}.json`,
      ],
    );

    // The restricted transition role cannot even reach the metadata columns:
    // its column-level UPDATE grant is consumed_at only (42501 before any
    // trigger runs).
    const tNote = await raised(() =>
      withAnchorTransition((db) =>
        db.query(
          `UPDATE anchor_artifact_clearance
              SET clearance_note = 'tampered by the transition role'
            WHERE outbox_id = $1`,
          [row.outboxId],
        ),
      ),
    );
    assert.equal(tNote.code, "42501", "transition may only UPDATE consumed_at");

    // (4) The table owner — a restricted, non-superuser role — hits the
    // DATABASE GUARD: every identity/audit column is immutable.
    const note = await raised(() =>
      withAnchorOwner((db) =>
        db.query(
          `UPDATE anchor_artifact_clearance
              SET clearance_note = 'tampered'
            WHERE outbox_id = $1`,
          [row.outboxId],
        ),
      ),
    );
    assert.equal(note.code, "23514");
    assert.match(
      note.message,
      /clearance_approval_immutable/,
      "the refusal must come from the approval-immutability guard",
    );
    const by = await raised(() =>
      withAnchorOwner((db) =>
        db.query(
          `UPDATE anchor_artifact_clearance
              SET approved_by = 'someone-else'
            WHERE outbox_id = $1`,
          [row.outboxId],
        ),
      ),
    );
    assert.equal(by.code, "23514");
    assert.match(by.message, /clearance_approval_immutable/);
    const at = await raised(() =>
      withAnchorOwner((db) =>
        db.query(
          `UPDATE anchor_artifact_clearance
              SET approved_at = now() - interval '1 day'
            WHERE outbox_id = $1`,
          [row.outboxId],
        ),
      ),
    );
    assert.equal(at.code, "23514");
    assert.match(at.message, /clearance_approval_immutable/);

    // (6) The operator cannot directly manipulate the approval table at all
    // — not UPDATE (even on consumed_at), not DELETE.
    const opUpdate = await raised(() =>
      withAnchorOperator((db) =>
        db.query(
          `UPDATE anchor_artifact_clearance
              SET consumed_at = now()
            WHERE outbox_id = $1`,
          [row.outboxId],
        ),
      ),
    );
    assert.equal(opUpdate.code, "42501", "operator must not UPDATE approvals");
    const opDelete = await raised(() =>
      withAnchorOperator((db) =>
        db.query(`DELETE FROM anchor_artifact_clearance WHERE outbox_id = $1`, [
          row.outboxId,
        ]),
      ),
    );
    assert.equal(opDelete.code, "42501", "operator must not DELETE approvals");

    // DELETE is unavailable to the transition role too (the clear function
    // only INSERTs and UPDATEs consumed_at).
    const transitionDelete = await raised(() =>
      withAnchorTransition((db) =>
        db.query(`DELETE FROM anchor_artifact_clearance WHERE outbox_id = $1`, [
          row.outboxId,
        ]),
      ),
    );
    assert.equal(
      transitionDelete.code,
      "42501",
      "transition must not DELETE approvals",
    );

    // Nothing moved: the row still carries its original audit metadata.
    const stored = await fixturesRead(
      `SELECT clearance_note, approved_by, approved_at, consumed_at
         FROM anchor_artifact_clearance WHERE outbox_id = $1`,
      [row.outboxId],
    );
    assert.equal(stored.rowCount, 1, "the approval row must survive every probe");
    assert.equal(
      stored.rows[0].clearance_note,
      "immutability probe",
      "clearance_note must be untouched",
    );
    assert.equal(stored.rows[0].approved_by, "ponte_owner");
    assert.equal(stored.rows[0].consumed_at, null, "still unconsumed");
  });

  test("the owner clearance still inserts, clears and consumes atomically — and its result is frozen", async () => {
    const row = await seedFailedRow();

    // (5) The legitimate path is untouched by the guard: approval INSERT,
    // four-artifact clear, consume — one transaction, as the owner.
    assert.equal(
      await callClear(row, "owner"),
      undefined,
      "the legitimate clearance must still succeed",
    );
    const state = await readOutboxRow(row.outboxId);
    assert.ok(artifactsAreCleared(state), "the artifacts must be cleared");
    const approval = await fixturesRead(
      `SELECT consumed_at FROM anchor_artifact_clearance WHERE outbox_id = $1`,
      [row.outboxId],
    );
    assert.equal(approval.rowCount, 1, "exactly one approval row");
    assert.ok(approval.rows[0].consumed_at, "the approval must be consumed");

    // The legitimately consumed approval is immediately frozen.
    const reset = await raised(() =>
      withAnchorTransition((db) =>
        db.query(
          `UPDATE anchor_artifact_clearance
              SET consumed_at = NULL
            WHERE outbox_id = $1`,
          [row.outboxId],
        ),
      ),
    );
    assert.equal(reset.code, "23514");
    assert.match(reset.message, /clearance_consumption_irreversible/);
    const meta = await raised(() =>
      withAnchorOwner((db) =>
        db.query(
          `UPDATE anchor_artifact_clearance
              SET clearance_note = 'tampered after legitimate consumption'
            WHERE outbox_id = $1`,
          [row.outboxId],
        ),
      ),
    );
    assert.equal(meta.code, "23514");
    assert.match(meta.message, /clearance_approval_immutable/);

    const frozen = await fixturesRead(
      `SELECT consumed_at, clearance_note FROM anchor_artifact_clearance
        WHERE outbox_id = $1`,
      [row.outboxId],
    );
    assert.ok(frozen.rows[0].consumed_at, "consumption must survive the probes");
    assert.notEqual(frozen.rows[0].clearance_note, "tampered after legitimate consumption");
  });
});
