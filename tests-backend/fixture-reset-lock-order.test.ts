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
 * Invoice-first additions: the reset takes `invoices` before the evidence
 * tables, matching the invoice-detail read, which reads `invoices` before its
 * evidence join. Positive scenarios run session A as the application identity
 * with bounded pg_locks synchronization. Discriminating controls put `invoices`
 * after the evidence tables and must reproduce SQLSTATE 40P01. The original
 * evidence-table tests above are kept unchanged.
 *
 * Scope: this proves the demonstrated inversion is gone under the verified
 * no-overlap invariant documented beside both reset helpers. It is not a
 * universal deadlock fix — see the invariant comments in
 * `tests/setup-database.ts` and `tests-backend/helpers/admin-fixtures.ts`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "pg";
import {
  FIXTURE_TABLES,
  fixtureTruncateStatement,
} from "./helpers/admin-fixtures";
import {
  ADMIN_LOGIN_ROLE,
  APP_LOGIN_ROLE,
  testDatabaseIdentities,
} from "./helpers/database-identities";
import { BROWSER_FIXTURE_TABLES } from "../tests/setup-database";
import { resolveAdminTransport } from "../scripts/admin-transport";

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

  const reader = new Client({ connectionString: adminUrl }); // session A
  const reset = new Client({ connectionString: adminUrl }); // session B
  const observer = new Client({ connectionString: adminUrl });
  const state: SyncState = {
    truncationSettled: false,
    truncationError: undefined,
  };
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

test("fixture reset behind an in-flight evidence read completes without 40P01", async (t) => {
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
});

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
    truncation = reset.query(`TRUNCATE ${EO}, ${AUDIT}, ${RDE}`).then(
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

test("an evidence_outbox-first fixture-reset order still deadlocks with 40P01", async () => {
  await runInvertedLockOrderScenario("inverted evidence_outbox-first order");
});

// ---------------------------------------------------------------------------
// Invoice-first lock order.
//
// The invoice-detail read (`GET /invoices/{id}/evidence`) reads `invoices`
// through `get()` before `findInvoiceEvidenceStatus` joins
// `route_decision_evidence` to `evidence_outbox`. The reset therefore takes
// `invoices` before the evidence tables. The scenarios below use the real
// application identity for session A, the administrative identity for the
// reset, and bounded waits with pg_locks synchronization.
// ---------------------------------------------------------------------------

const INVOICES = "invoices";

type DatabaseTarget = {
  host: string;
  port: number;
  database: string;
};

/**
 * Validates one URL through the repository's own administrative transport
 * resolver. Only the recognised disposable profiles are accepted.
 */
function validatedDatabaseTarget(
  connectionString: string,
  label: string,
): DatabaseTarget {
  const result = resolveAdminTransport({
    ...process.env,
    PONTE_ADMIN_DATABASE_URL: connectionString,
    DATABASE_URL: connectionString,
  });
  if (!result.ok) {
    throw new Error(
      `${label}: database target failed the administrative transport validation`,
    );
  }
  if (result.profile !== "ci-test" && result.profile !== "local-dev") {
    throw new Error(
      `${label}: database target is not a recognised disposable endpoint`,
    );
  }
  const { host, port, database } = result.transport;
  return { host: host.toLowerCase(), port, database };
}

/** Both URLs must identify the same disposable server and database. */
function assertSameDatabaseTarget(
  appUrl: string,
  adminUrl: string,
  label: string,
): DatabaseTarget {
  const appTarget = validatedDatabaseTarget(appUrl, `${label}: application`);
  const adminTarget = validatedDatabaseTarget(
    adminUrl,
    `${label}: administrative`,
  );
  assert.deepEqual(
    appTarget,
    adminTarget,
    `${label}: application and administrative URLs must identify the same database server and database`,
  );
  return appTarget;
}

/**
 * Verifies a live session: the role it authenticated as, the database it is
 * using, and the server port. This checks the session that actually runs, not
 * only the configured URL.
 */
async function assertSessionIdentity(
  client: Client,
  expectedRole: string,
  target: DatabaseTarget,
  label: string,
): Promise<void> {
  const { rows } = await client.query<{
    role: string;
    database: string;
    port: number | null;
  }>(
    `SELECT current_user AS role,
            current_database() AS database,
            inet_server_port() AS port`,
  );
  const row = rows[0];
  assert.ok(row, `${label}: session identity is unavailable`);
  assert.equal(
    row.role,
    expectedRole,
    `${label}: session must authenticate as ${expectedRole}`,
  );
  assert.equal(
    row.database,
    target.database,
    `${label}: session must use the approved database`,
  );
  assert.equal(
    row.port,
    target.port,
    `${label}: session must use the approved port`,
  );
}

const outcome = (promise: Promise<unknown>) =>
  promise.then(
    () => ({ code: null as string | null }),
    (error: { code?: string }) => ({ code: error.code ?? "UNKNOWN" }),
  );

/** Resolves to the promise's outcome, or "timeout" after `ms`. */
async function within<T>(
  promise: Promise<T>,
  ms: number = WAIT_TIMEOUT_MS,
): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Waits until the reset backend is queued for ACCESS EXCLUSIVE on `table`.
 * Fails if the reset has already finished or is queued on another table.
 */
async function waitForResetQueuedOn(
  resetPid: number,
  observer: Client,
  table: string,
  state: SyncState,
  label: string,
): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  for (;;) {
    if (state.truncationSettled) {
      throw new Error(
        `${label}: the fixture-reset TRUNCATE finished before the synchronization point` +
          (state.truncationError ? `: ${state.truncationError.message}` : ""),
      );
    }
    const { rows } = await observer.query<{ waiting: number }>(
      `SELECT count(*) FILTER (
         WHERE c.relname = $2
           AND l.mode = 'AccessExclusiveLock'
           AND l.granted = false
       )::int AS waiting
       FROM pg_locks l
       JOIN pg_class c ON c.oid = l.relation
       WHERE l.pid = $1`,
      [resetPid, table],
    );
    if (rows[0].waiting === 1) return;
    if (Date.now() > deadline) {
      throw new Error(
        `${label}: timed out waiting for the fixture-reset TRUNCATE to queue on ${table}`,
      );
    }
    await sleep(WAIT_INTERVAL_MS);
  }
}

/** The reset must hold no ACCESS EXCLUSIVE lock on any evidence table yet. */
async function assertNoEvidenceExclusiveLock(
  resetPid: number,
  observer: Client,
  label: string,
): Promise<void> {
  const { rowCount } = await observer.query(
    `SELECT c.relname
       FROM pg_locks l
       JOIN pg_class c ON c.oid = l.relation
      WHERE l.pid = $1
        AND c.relname = ANY($2::text[])
        AND l.mode = 'AccessExclusiveLock'`,
    [resetPid, [RDE, EO, AUDIT]],
  );
  assert.equal(
    rowCount,
    0,
    `${label}: the reset acquired an evidence-table ACCESS EXCLUSIVE lock before ${INVOICES}`,
  );
}

/**
 * Positive scenario. Session A is the application identity. It holds ACCESS
 * SHARE on `invoices` (the detail read's first lock), while session B, the
 * administrative identity, runs the real reset statement. B must queue on
 * `invoices` without holding any evidence lock. A then reads the evidence
 * tables and commits, and B must complete without SQLSTATE 40P01.
 */
async function runInvoiceFirstScenario(
  label: string,
  statement: string,
): Promise<void> {
  const { appUrl, adminUrl } = testDatabaseIdentities();
  assert.ok(appUrl, `${label}: application database URL is required`);
  assert.ok(adminUrl, `${label}: administrative database URL is required`);
  const target = assertSameDatabaseTarget(appUrl, adminUrl, label);

  const reader = new Client({ connectionString: appUrl }); // session A
  const reset = new Client({ connectionString: adminUrl }); // session B
  const observer = new Client({ connectionString: adminUrl });
  const state: SyncState = {
    truncationSettled: false,
    truncationError: undefined,
  };
  let truncation: Promise<unknown> | undefined;
  let readerInTransaction = false;
  let resetInTransaction = false;

  try {
    await Promise.all([reader.connect(), reset.connect(), observer.connect()]);
    await assertSessionIdentity(
      reader,
      APP_LOGIN_ROLE,
      target,
      `${label}: session A`,
    );
    await assertSessionIdentity(
      reset,
      ADMIN_LOGIN_ROLE,
      target,
      `${label}: session B`,
    );
    await assertSessionIdentity(
      observer,
      ADMIN_LOGIN_ROLE,
      target,
      `${label}: observer`,
    );

    const pidOf = async (client: Client): Promise<number> =>
      (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
        .rows[0].pid;
    const resetPid = await pidOf(reset);

    // Session A: the detail read's first lock, held until its transaction ends.
    await reader.query("BEGIN");
    readerInTransaction = true;
    await reader.query(`SELECT id FROM ${INVOICES} LIMIT 1`);

    // Session B: the actual reset statement, inside a transaction that is
    // rolled back so no fixture data is destroyed.
    await reset.query("BEGIN");
    resetInTransaction = true;
    await reset.query("SET LOCAL ROLE ponte_owner");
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

    // Synchronize: B is queued on invoices and holds no evidence ACCESS EXCLUSIVE.
    await waitForResetQueuedOn(resetPid, observer, INVOICES, state, label);
    await assertNoEvidenceExclusiveLock(resetPid, observer, label);

    // Session A completes the read: route_decision_evidence, then
    // evidence_outbox, then COMMIT, which releases every lock it holds.
    const readOutcome = await within(
      outcome(
        (async () => {
          await reader.query(`SELECT id FROM ${RDE} LIMIT 1`);
          await reader.query(`SELECT id FROM ${EO} LIMIT 1`);
          await reader.query("COMMIT");
        })(),
      ),
    );
    if (readOutcome !== "timeout" && readOutcome.code === null) {
      readerInTransaction = false;
    }

    // The reset must complete without 40P01.
    const resetOutcome = await within(outcome(truncation));
    assert.notEqual(
      readOutcome,
      "timeout",
      `${label}: evidence read remained blocked`,
    );
    assert.deepEqual(
      readOutcome,
      { code: null },
      `${label}: evidence read failed`,
    );
    assert.notEqual(
      resetOutcome,
      "timeout",
      `${label}: fixture reset remained blocked`,
    );
    assert.deepEqual(
      resetOutcome,
      { code: null },
      `${label}: fixture reset must complete without 40P01`,
    );

    await reset.query("ROLLBACK");
    resetInTransaction = false;
  } finally {
    if (readerInTransaction) await reader.query("ROLLBACK").catch(() => {});
    await truncation?.catch(() => {});
    if (resetInTransaction) await reset.query("ROLLBACK").catch(() => {});
    await Promise.all(
      [reader, reset, observer].map((client) => client.end().catch(() => {})),
    );
  }
}

test("fixture reset behind an invoice-first evidence read completes without 40P01", async (t) => {
  const scenarios = [
    {
      label: "backend helper (tests-backend/helpers/admin-fixtures.ts)",
      statement: fixtureTruncateStatement(),
    },
    {
      label: "browser helper (tests/setup-database.ts)",
      statement: `TRUNCATE ${BROWSER_FIXTURE_TABLES.join(",")}`,
    },
  ];
  for (const { label, statement } of scenarios) {
    await t.test(label, () => runInvoiceFirstScenario(label, statement));
  }
});

/**
 * Returns the reset list with `invoices` moved to just after the audit table,
 * which is after the whole evidence block. Every other table keeps its order.
 * This is the intentionally incorrect order for the discriminating control.
 */
function withInvoicesAfterEvidence(tables: readonly string[]): string[] {
  const without = tables.filter((table) => table !== INVOICES);
  const auditIndex = without.indexOf(AUDIT);
  assert.ok(
    auditIndex !== -1,
    `${AUDIT} must be listed to build the control order`,
  );
  return [
    ...without.slice(0, auditIndex + 1),
    INVOICES,
    ...without.slice(auditIndex + 1),
  ];
}

/**
 * Discriminating control for the invoice lock. Session A holds ACCESS SHARE on
 * `invoices`. Session B runs the reset with the evidence tables before
 * `invoices`, so it takes ACCESS EXCLUSIVE on route_decision_evidence and then
 * waits for `invoices`. When session A requests route_decision_evidence,
 * PostgreSQL must abort one side with SQLSTATE 40P01. Every wait is bounded: a
 * session still blocked after the timeout is cancelled, and the test fails.
 */
async function runInvoiceAfterEvidenceControl(
  label: string,
  tables: readonly string[],
): Promise<void> {
  const { appUrl, adminUrl } = testDatabaseIdentities();
  assert.ok(appUrl, `${label}: application database URL is required`);
  assert.ok(adminUrl, `${label}: administrative database URL is required`);
  const target = assertSameDatabaseTarget(appUrl, adminUrl, label);
  assert.ok(
    tables.indexOf(INVOICES) > tables.indexOf(RDE),
    `${label}: the control order must place ${INVOICES} after ${RDE}`,
  );
  const statement = `TRUNCATE ${tables.join(",")}`;

  const reader = new Client({ connectionString: appUrl }); // session A
  const reset = new Client({ connectionString: adminUrl }); // session B
  const observer = new Client({ connectionString: adminUrl });
  let truncation: Promise<unknown> | undefined;
  let resetError: Error | undefined;
  let readerError: Error | undefined;
  let readerInTransaction = false;
  let resetInTransaction = false;

  try {
    await Promise.all([reader.connect(), reset.connect(), observer.connect()]);
    await assertSessionIdentity(
      reader,
      APP_LOGIN_ROLE,
      target,
      `${label}: session A`,
    );
    await assertSessionIdentity(
      reset,
      ADMIN_LOGIN_ROLE,
      target,
      `${label}: session B`,
    );
    await assertSessionIdentity(
      observer,
      ADMIN_LOGIN_ROLE,
      target,
      `${label}: observer`,
    );

    const pidOf = async (client: Client): Promise<number> =>
      (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
        .rows[0].pid;
    const readerPid = await pidOf(reader);
    const resetPid = await pidOf(reset);

    // Session A: the detail read's first lock.
    await reader.query("BEGIN");
    readerInTransaction = true;
    await reader.query(`SELECT id FROM ${INVOICES} LIMIT 1`);

    // Session B: the reset in the wrong order, rolled back at the end.
    await reset.query("BEGIN");
    resetInTransaction = true;
    await reset.query("SET LOCAL ROLE ponte_owner");
    truncation = reset.query(statement).then(
      (result) => result,
      (error: Error) => {
        resetError = error;
        throw error;
      },
    );
    truncation.catch(() => {});

    // Synchronize through pg_locks: B holds ACCESS EXCLUSIVE on
    // route_decision_evidence and is waiting for ACCESS EXCLUSIVE on invoices.
    const deadline = Date.now() + WAIT_TIMEOUT_MS;
    for (;;) {
      const { rows } = await observer.query<{
        waiting_on_invoices: number;
        holds_evidence: number;
      }>(
        `SELECT count(*) FILTER (
           WHERE c.relname = $2
             AND l.mode = 'AccessExclusiveLock'
             AND l.granted = false
         )::int AS waiting_on_invoices,
         count(*) FILTER (
           WHERE c.relname = $3
             AND l.mode = 'AccessExclusiveLock'
             AND l.granted = true
         )::int AS holds_evidence
       FROM pg_locks l
       JOIN pg_class c ON c.oid = l.relation
       WHERE l.pid = $1`,
        [resetPid, INVOICES, RDE],
      );
      const waiting = rows[0].waiting_on_invoices;
      const holds = rows[0].holds_evidence;
      if (waiting === 1 && holds === 1) break;
      if (Date.now() > deadline) {
        throw new Error(
          `${label}: timed out waiting for the reset to hold ${RDE} while queued on ${INVOICES} (waiting=${waiting}, holds=${holds})`,
        );
      }
      await sleep(WAIT_INTERVAL_MS);
    }

    // Session A requests the evidence table B holds, closing the wait cycle.
    // Bounded: if neither side is aborted in time, cancel session A.
    const readerRequest = reader.query(`SELECT id FROM ${RDE} LIMIT 1`).then(
      () => undefined,
      (error: Error) => {
        readerError = error;
      },
    );
    const readerSettled = await within(readerRequest);
    if (readerSettled === "timeout") {
      await observer.query("SELECT pg_cancel_backend($1)", [readerPid]);
    }
    await readerRequest;
    readerInTransaction = false;

    // Bounded settle for the reset: cancel it if it is still blocked.
    const resetSettled = await within(
      truncation.then(
        () => undefined,
        () => undefined,
      ),
    );
    if (resetSettled === "timeout") {
      await observer.query("SELECT pg_cancel_backend($1)", [resetPid]);
      await truncation.catch(() => {});
    }

    const codes = [resetError, readerError]
      .filter((error): error is Error => Boolean(error))
      .map((error) => (error as { code?: string }).code);
    assert.ok(
      codes.includes("40P01"),
      `${label}: the invoices-after-evidence order must reproduce a 40P01 deadlock, got: ` +
        [
          resetError
            ? `reset=${(resetError as { code?: string }).code}: ${resetError.message}`
            : "reset=ok",
          readerError
            ? `reader=${(readerError as { code?: string }).code}: ${readerError.message}`
            : "reader=ok",
        ].join("; "),
    );
  } finally {
    if (readerInTransaction) await reader.query("ROLLBACK").catch(() => {});
    await truncation?.catch(() => {});
    if (resetInTransaction) await reset.query("ROLLBACK").catch(() => {});
    await Promise.all(
      [reader, reset, observer].map((client) => client.end().catch(() => {})),
    );
  }
}

test("an invoices-after-evidence fixture-reset order deadlocks with 40P01", async (t) => {
  const scenarios = [
    {
      label:
        "backend helper list (FIXTURE_TABLES, invoices after the evidence tables)",
      tables: FIXTURE_TABLES,
    },
    {
      label:
        "browser helper list (BROWSER_FIXTURE_TABLES, invoices after the evidence tables)",
      tables: BROWSER_FIXTURE_TABLES,
    },
  ];
  for (const { label, tables } of scenarios) {
    await t.test(label, () =>
      runInvoiceAfterEvidenceControl(label, withInvoicesAfterEvidence(tables)),
    );
  }
});

test("both fixture-reset lists order invoices < route_decision_evidence < evidence_outbox < evidence_outbox_audit", () => {
  const chain = [INVOICES, RDE, EO, AUDIT];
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
    const indices = chain.map((table) => {
      const index = tables.indexOf(table);
      assert.ok(index !== -1, `${name}: ${table} must be listed`);
      return index;
    });
    for (let i = 1; i < chain.length; i += 1) {
      assert.ok(
        indices[i - 1]! < indices[i]!,
        `${name}: ${chain[i - 1]} (index ${indices[i - 1]}) must precede ${chain[i]} (index ${indices[i]})`,
      );
    }
  }
});
