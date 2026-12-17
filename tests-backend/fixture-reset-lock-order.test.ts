/**
 * Fixture-reset lock-order regression — database tests.
 *
 * Reproduces the deadlock observed in CI run 48273677250
 * (`tests/payments-mode.spec.ts:61`, SQLSTATE 40P01) where an in-flight
 * application evidence read overlapped the fixture reset:
 *
 * - the application read (`findInvoiceEvidenceStatus`, `src/server/repository.ts`)
 *   acquires `ACCESS SHARE` on `route_decision_evidence` first and then on
 *   `evidence_outbox`;
 * - the reset truncates both tables in one statement, which acquires
 *   `ACCESS EXCLUSIVE` in list order. With `evidence_outbox` first the two
 *   sides form a wait cycle and PostgreSQL aborts one transaction with 40P01.
 *
 * The tests here:
 *
 * 1. assert both fixture-reset helpers keep `route_decision_evidence` before
 *    `evidence_outbox` in their table lists, and
 * 2. exercise the **actual reset statement** (the same statement builder
 *    `resetFixturesAdmin` issues, plus the browser-suite list) in a
 *    two-independent-session scenario: session A (the demonstrated read's
 *    lock footprint) holds `ACCESS SHARE` on `route_decision_evidence`;
 *    session B starts the reset TRUNCATE and is synchronized on while it
 *    waits for `ACCESS EXCLUSIVE` on `route_decision_evidence` and holds
 *    nothing on `evidence_outbox`; session A then acquires `ACCESS SHARE` on
 *    `evidence_outbox` and commits; session B must complete without 40P01.
 *
 * Under the previous (`evidence_outbox`-first) order the scenario fails —
 * either at the "holds nothing on evidence_outbox" synchronization assertion
 * or with a detected deadlock — so the test is genuinely discriminating, not
 * a source-code string check. Both sessions and transactions are rolled back
 * and disconnected in `finally`, on success or failure; the reset's TRUNCATE
 * never commits, so no fixture data is destroyed.
 *
 * Scope: this proves the demonstrated inversion is gone under the verified
 * no-overlap invariant documented beside both reset helpers. It is not a
 * universal deadlock fix — see the invariant comments in
 * `tests/setup-database.ts` and `tests-backend/helpers/admin-fixtures.ts`.
 */

import { test } from "node:test";
import { assertDisposableTestAdminTarget } from "./helpers/bootstrap-target";
import assert from "node:assert/strict";
import { Client } from "pg";
import {
  FIXTURE_TABLES,
  fixtureTruncateStatement,
} from "./helpers/admin-fixtures";
import { testDatabaseIdentities } from "./helpers/database-identities";
import { BROWSER_FIXTURE_TABLES } from "../tests/setup-database";

const WAIT_INTERVAL_MS = 25;
const WAIT_TIMEOUT_MS = 10_000;
const RDE = "route_decision_evidence";
const EO = "evidence_outbox";
// PR-E1 (migration 019): the audit trail sits directly after the outbox in
// both fixture-reset lists.
const AUDIT = "evidence_outbox_audit";

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

test("both fixture-reset helpers truncate route_decision_evidence before evidence_outbox", () => {
  const lists: ReadonlyArray<{ name: string; tables: readonly string[] }> = [
    {
      name: "tests-backend/helpers/admin-fixtures.ts FIXTURE_TABLES",
      tables: FIXTURE_TABLES,
    },
    {
      name: "tests/setup-database.ts BROWSER_FIXTURE_TABLES",
      tables: BROWSER_FIXTURE_TABLES,
    },
  ];
  for (const { name, tables } of lists) {
    const rde = tables.indexOf(RDE);
    const eo = tables.indexOf(EO);
    const audit = tables.indexOf(AUDIT);
    assert.ok(rde !== -1 && eo !== -1, `${name}: both tables must be listed`);
    assert.ok(
      rde < eo,
      `${name}: ${RDE} (index ${rde}) must precede ${EO} (index ${eo})`,
    );
    // PR-E1: the audit trail must be listed, immediately after the outbox, so
    // it is emptied together with the rows it describes and never inverts the
    // established rde -> eo lock order.
    assert.ok(
      audit !== -1,
      `${name}: ${AUDIT} must be listed (audit begins at migration 019)`,
    );
    assert.ok(
      eo < audit,
      `${name}: ${EO} (index ${eo}) must precede ${AUDIT} (index ${audit})`,
    );
  }
});

type SyncState = {
  truncationSettled: boolean;
  truncationError: Error | undefined;
};

async function waitForResetBlockedOnEvidence(
  resetPid: number,
  observer: Client,
  state: SyncState,
): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  for (;;) {
    if (state.truncationSettled) {
      throw new Error(
        "the fixture-reset TRUNCATE finished before reaching the synchronization point" +
          (state.truncationError ? `: ${state.truncationError.message}` : ""),
      );
    }
    const { rows } = await observer.query<{
      waiting: number;
      holds_outbox: number;
    }>(
      `SELECT count(*) FILTER (
 WHERE c.relname = $2
           AND l.mode = 'AccessExclusiveLock'
           AND l.granted = false
         )::int AS waiting,
         count(*) FILTER (
           WHERE c.relname = $3
             AND l.granted = true
         )::int AS holds_outbox
       FROM pg_locks l
       JOIN pg_class c ON c.oid = l.relation
       WHERE l.pid = $1`,
      [resetPid, RDE, EO],
    );
    const { waiting, holds_outbox: holdsOutbox } = rows[0];
    if (waiting === 1) {
      assert.equal(
        holdsOutbox,
        0,
        `fixture reset acquired ${EO} before ${RDE} — lock-order regression`,
      );
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for the fixture-reset TRUNCATE to queue on ${RDE}`,
      );
    }
    await sleep(WAIT_INTERVAL_MS);
  }
}

async function runLockOrderScenario(
  statement: string,
  label: string,
): Promise<void> {
  const { adminUrl } = testDatabaseIdentities();
  if (!adminUrl)
    throw new Error(
      "PONTE_TEST_ADMIN_DATABASE_URL is required for the fixture-reset lock-order test",
    );

  await assertDisposableTestAdminTarget(adminUrl);
  const reader = new Client({ connectionString: adminUrl }); // session A
  const reset = new Client({ connectionString: adminUrl }); // session B
  const observer = new Client({ connectionString: adminUrl });
  const state: SyncState = { truncationSettled: false, truncationError: undefined };
  let truncation: Promise<unknown> | undefined;
  let readerInTransaction = false;
  let resetInTransaction = false;

  try {
    await Promise.all([reader.connect(), reset.connect(), observer.connect()]);
    const pidOf = async (client: Client): Promise<number> => {
      const { rows } = await client.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid",
      );
      return rows[0].pid;
    };
    const readerPid = await pidOf(reader);
    const resetPid = await pidOf(reset);
    const observerPid = await pidOf(observer);

    // Session A — the demonstrated application read's lock footprint: open
    // route_decision_evidence first, hold ACCESS SHARE until commit.
    await reader.query("BEGIN");
    await reader.query("SET LOCAL ROLE ponte_owner");
    await reader.query(`SELECT id FROM ${RDE} LIMIT 1`);
    readerInTransaction = true;

    // Session B — the actual fixture-reset truncation (the same statement
    // builder / table list the reset helpers issue), inside a transaction
    // that will be rolled back so no fixture data is destroyed.
    await reset.query("BEGIN");
    await reset.query("SET LOCAL ROLE ponte_owner");
    resetInTransaction = true;
    truncation = reset.query(statement).then(
      (result) => {
        state.truncationSettled = true;
        return result;
      },
      (error: Error) => {
        state.truncationSettled = true;
        state.truncationError = error;
        throw error;
      },
    );
    truncation.catch(() => {}); // observed below; never left unhandled

    // Synchronize: session B is queued for ACCESS EXCLUSIVE on
    // route_decision_evidence and holds nothing on evidence_outbox yet.
    await waitForResetBlockedOnEvidence(resetPid, observer, state);

    // Session A completes the demonstrated read: ACCESS SHARE on
    // evidence_outbox (granted — the reset has not reached it), then COMMIT,
    // releasing both locks so the reset can proceed.
    await reader.query(`SELECT id FROM ${EO} LIMIT 1`);
    await reader.query("COMMIT");
    readerInTransaction = false;

    // The reset must complete without SQLSTATE 40P01.
    const result = (await truncation) as { command: string };
    assert.equal(result.command, "TRUNCATE", label);
    await reset.query("ROLLBACK");
    resetInTransaction = false;

    // Both sessions hold no locks on the two relations after cleanup.
    const { rows } = await observer.query<{ n: number }>(
      `SELECT count(*)::int AS n
         FROM pg_locks l
         JOIN pg_class c ON c.oid = l.relation
        WHERE l.pid = ANY($1::int[])
          AND c.relname IN ($2, $3)`,
      [[readerPid, resetPid, observerPid], RDE, EO],
    );
    assert.equal(rows[0].n, 0, `${label}: sessions must release all locks`);
  } finally {
    // Reliable cleanup on success or failure: free session A first so a
    // still-queued TRUNCATE can finish, drain session B, roll back both
    // transactions, disconnect all three sessions.
    await reader.query("ROLLBACK").catch(() => {});
    await truncation?.catch(() => {});
    await reset.query("ROLLBACK").catch(() => {});
    await Promise.all(
      [reader, reset, observer].map((client) => client.end().catch(() => {})),
    );
  }
}

test(
  "fixture reset behind an in-flight evidence read completes without 40P01",
  async (t) => {
    const scenarios = [
      {
        label: "backend helper (tests-backend/helpers/admin-fixtures.ts)",
        statement: fixtureTruncateStatement(),
      },
      {
        label: "browser helper (tests/setup-database.ts)",
        // The identical expression `resetFixtures` builds from the shared
        // list; the ordering source is `BROWSER_FIXTURE_TABLES` itself.
        statement: `TRUNCATE ${BROWSER_FIXTURE_TABLES.join(",")}`,
      },
    ];
    for (const { label, statement } of scenarios) {
      await t.test(label, async () => runLockOrderScenario(statement, label));
    }
  },
);

/**
 * The discriminating half of the regression: the SAME scenario run against an
 * `evidence_outbox`-first (wrong) TRUNCATE order must reproduce the deadlock
 * this test exists to prevent — one of the two sessions is aborted with
 * SQLSTATE 40P01. This proves the approved-order assertions above are
 * load-bearing rather than vacuous.
 */
async function runInvertedLockOrderScenario(label: string): Promise<void> {
  const { adminUrl } = testDatabaseIdentities();
  if (!adminUrl)
    throw new Error(
      "PONTE_TEST_ADMIN_DATABASE_URL is required for the fixture-reset lock-order test",
    );

  await assertDisposableTestAdminTarget(adminUrl);
  const reader = new Client({ connectionString: adminUrl });
  const reset = new Client({ connectionString: adminUrl });
  const observer = new Client({ connectionString: adminUrl });
  let truncation: Promise<unknown> | undefined;
  let deadlockError: Error | undefined;

  try {
    await Promise.all([reader.connect(), reset.connect(), observer.connect()]);
    const pidOf = async (client: Client): Promise<number> => {
      const { rows } = await client.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid",
      );
      return rows[0].pid;
    };
    const readerPid = await pidOf(reader);
    const resetPid = await pidOf(reset);

    // Session A holds ACCESS SHARE on route_decision_evidence.
    await reader.query("BEGIN");
    await reader.query("SET LOCAL ROLE ponte_owner");
    await reader.query(`SELECT id FROM ${RDE} LIMIT 1`);

    // Session B truncates in the WRONG order: evidence_outbox first. It takes
    // ACCESS EXCLUSIVE on evidence_outbox immediately, then queues on
    // route_decision_evidence behind session A.
    await reset.query("BEGIN");
    await reset.query("SET LOCAL ROLE ponte_owner");
    truncation = reset
      .query(`TRUNCATE ${EO}, ${AUDIT}, ${RDE}`)
      .then(
        (result) => result,
        (error: Error) => {
          deadlockError = error;
          throw error;
        },
      );
    truncation.catch(() => {}); // observed below; never left unhandled

    // Synchronize: session B waits on route_decision_evidence while holding
    // ACCESS EXCLUSIVE on evidence_outbox.
    const deadline = Date.now() + WAIT_TIMEOUT_MS;
    for (;;) {
      const { rows } = await observer.query<{
        waiting: number;
        holds_outbox: number;
      }>(
        `SELECT count(*) FILTER (
           WHERE c.relname = $2
             AND l.mode = 'AccessExclusiveLock'
             AND l.granted = false
         )::int AS waiting,
         count(*) FILTER (
           WHERE c.relname = $3
             AND l.mode = 'AccessExclusiveLock'
             AND l.granted = true
         )::int AS holds_outbox
       FROM pg_locks l
       JOIN pg_class c ON c.oid = l.relation
       WHERE l.pid = $1`,
        [resetPid, RDE, EO],
      );
      if (rows[0].waiting === 1 && rows[0].holds_outbox === 1) break;
      if (Date.now() > deadline)
        throw new Error(
          `${label}: timed out waiting for the inverted TRUNCATE to queue on ${RDE} while holding ${EO} (waiting=${rows[0].waiting}, holds_outbox=${rows[0].holds_outbox})`,
        );
      await new Promise((resolve) => setTimeout(resolve, WAIT_INTERVAL_MS));
    }

    // Session A now requests ACCESS SHARE on evidence_outbox — blocked by
    // session B — completing the wait cycle: A waits for B, B waits for A.
    // PostgreSQL's deadlock detector must abort one of them with 40P01.
    let readerError: Error | undefined;
    await reader.query(`SELECT id FROM ${EO} LIMIT 1`).catch((error: Error) => {
      readerError = error;
    });
    await truncation.catch(() => {});

    const codes = [deadlockError, readerError]
      .filter((error): error is Error => Boolean(error))
      .map((error) => (error as { code?: string }).code);
    assert.ok(
      codes.includes("40P01"),
      `${label}: the inverted lock order must reproduce a40P01 deadlock, got: ` +
        [
          deadlockError
            ? `reset=${(deadlockError as { code?: string }).code}: ${deadlockError.message}`
            : "reset=ok",
          readerError
            ? `reader=${(readerError as { code?: string }).code}: ${readerError.message}`
            : "reader=ok",
        ].join("; "),
    );
  } finally {
    await reader.query("ROLLBACK").catch(() => {});
    await truncation?.catch(() => {});
    await reset.query("ROLLBACK").catch(() => {});
    await Promise.all(
      [reader, reset, observer].map((client) => client.end().catch(() => {})),
    );
  }
}

test(
  "an evidence_outbox-first fixture-reset order still deadlocks with 40P01",
  async () => {
    await runInvertedLockOrderScenario("inverted evidence_outbox-first order");
  },
);
