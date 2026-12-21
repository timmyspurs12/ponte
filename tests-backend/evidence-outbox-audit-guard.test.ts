/**
 * PR-E1 — the depth-plus-identity guard on `evidence_outbox_audit`
 * (migration 019's `enforce_evidence_outbox_audit_insert`).
 *
 * Covered here:
 *
 *  1. direct audit-table INSERT is denied for EVERY identity that tries it —
 *     the four writers hit the depth-1 guard (they hold the column grant but
 *     may only reach the table through the capture trigger), untrusted
 *     identities are denied at the privilege layer;
 *  2. an alternative-trigger attack installed by an UNTRUSTED identity is
 *     denied by the identity whitelist even at trigger depth >= 2;
 *  3. characterization of the two documented residuals — a writer holding
 *     CREATE, and the trusted owner — which are NOT protection claims:
 *     those identities can write the audit surface by design of the residual,
 *     and this suite pins that behavior down so nobody mistakes it for a
 *     guarantee;
 *  4. permission-denied statements are not claimed as row-trigger-captured.
 *
 * The attack scaffolding uses the bootstrap superuser only to simulate the
 * over-grants the residuals assume (schema CREATE / audit INSERT on an
 * untrusted role); production state has neither, and every simulated grant is
 * revoked in `finally`.
 */

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client, Pool, type PoolClient } from "pg";
import { fixtureScopeAvailable, fixtures, fixturesRead } from "./helpers/fixtures";
import {
  APP_LOGIN_ROLE,
  testDatabaseIdentities,
} from "./helpers/database-identities";
import { safePool } from "./helpers/safe-pool";
import {
  assertDisposableBootstrapTarget,
  assertDisposableTestAdminTarget,
  guardedBootstrapClient,
  guardedBootstrapPool,
  verifyDisposableBootstrapServer,
  TEST_ADMIN_ROLE,
} from "./helpers/bootstrap-target";

const provisioned =
  fixtureScopeAvailable() && process.env.PONTE_TEST_APP_IDENTITY === "1";

const { appUrl } = testDatabaseIdentities(), adminUrl = process.env.PONTE_TEST_ADMIN_DATABASE_URL;
const bootstrapUrl = process.env.PONTE_BOOTSTRAP_DATABASE_URL;

const AUDIT_COLS = `evidence_id, operation, session_user_name, current_user_name,
            trigger_depth, before_state, after_state, before_digest, after_digest`;

/** A shape-valid direct INSERT row (so only privilege/guard can reject it). */
function directInsertArgs(): unknown[] {
  return [
    randomUUID(),
    "INSERT",
    "attack",
    "attack",
    1,
    null,
    { submission_state: "forged" },
    null,
    Buffer.alloc(32, 0xaa),
  ];
}

/** Shape-valid forged UPDATE row body for an attack trigger's INSERT. */
function forgedRowValues(evidenceId: string, tag: string): string {
  return `('${evidenceId}', 'UPDATE', '${tag}', '${tag}', 2,
          '{"submission_state":"pending"}'::jsonb,
          '{"submission_state":"forged"}'::jsonb,
          decode(repeat('00', 32), 'hex'),
          decode(repeat('aa', 32), 'hex'))`;
}

function attackTriggerBody(values: string): string {
  return `$$
    BEGIN
      INSERT INTO evidence_outbox_audit(${AUDIT_COLS})
      VALUES ${values};
      RETURN NEW;
    END $$`;
}

let app: Pool;

before(() => {
  if (!provisioned) return;
  if (!appUrl) throw new Error("DATABASE_URL is required");
  app = safePool({ connectionString: appUrl, max: 2 });
});

after(async () => {
  await app?.end().catch(() => {});
});

type Queryable = Pick<PoolClient, "query">;

function requireAdminUrl(): string {
  if (!adminUrl) {
    throw new Error("PONTE_TEST_ADMIN_DATABASE_URL is required");
  }
  return adminUrl;
}

function requireAppUrl(): string {
  if (!appUrl) throw new Error("DATABASE_URL is required");
  return appUrl;
}

async function withRole<T>(
  role: "ponte_owner" | "ponte_anchor_operator" | "ponte_anchor_transition" | "ponte_anchor_confirm" | "ponte_migrator",
  work: (db: Queryable) => Promise<T>,
): Promise<T> {
  await assertDisposableTestAdminTarget(adminUrl!);
  const client = new Client({ connectionString: adminUrl! });
  await client.connect();
  try {
    // URL/profile approval is not server identity: verify role, database and
    // server address on this exact client before beginning the role session.
    await verifyDisposableBootstrapServer(
      adminUrl!,
      (sql) => client.query(sql),
      { expectedRole: TEST_ADMIN_ROLE },
    );
    await client.query("BEGIN");
    await client.query(`SET LOCAL ROLE ${role}`);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

async function withBootstrap<T>(
  work: (db: Queryable) => Promise<T>,
): Promise<T> {
  if (!bootstrapUrl) {
    throw new Error(
      "PONTE_BOOTSTRAP_DATABASE_URL is required for the audit guard suite",
    );
  }
  // Fail closed before the client exists, then verify the bootstrap
  // server's identity on this exact connection immediately before the
  // caller's mutations (GRANT/REVOKE/SET ROLE sessions).
  assertDisposableBootstrapTarget(bootstrapUrl);
  const client = guardedBootstrapClient(bootstrapUrl);
  await client.connect();
  try {
    await verifyDisposableBootstrapServer(bootstrapUrl, (sql) =>
      client.query(sql),
    );
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

async function expectSqlState(
  run: () => Promise<unknown>,
  code: string,
  label: string,
  messagePart?: string,
): Promise<string> {
  try {
    await run();
  } catch (error) {
    const e = error as { code?: string; message?: string };
    assert.equal(
      e.code,
      code,
      `${label}: expected ${code}, got ${e.code}: ${e.message}`,
    );
    if (messagePart) {
      assert.ok(
        e.message?.includes(messagePart),
        `${label}: error must say "${messagePart}", got: ${e.message}`,
      );
    }
    return e.message ?? "";
  }
  throw new Error(`${label}: expected ${code} but the statement succeeded`);
}

describe("evidence_outbox_audit depth-plus-identity guard", { skip: !provisioned }, () => {
  test("direct audit INSERT is denied for every identity", async (t) => {
    await t.test("writers are stopped by the depth-1 guard", async () => {
      // The application login holds the column grant — the guard, not the
      // privilege layer, is what denies it.
      await expectSqlState(
        () =>
          app.query(
            `INSERT INTO evidence_outbox_audit(${AUDIT_COLS}) VALUES(${directInsertArgs()
              .map((_, i) => `$${i + 1}`)
              .join(", ")})`,
            directInsertArgs(),
          ),
        "42501",
        "app direct insert",
        "direct INSERT into evidence_outbox_audit is forbidden",
      );
      for (const role of [
        "ponte_owner",
        "ponte_anchor_transition",
        "ponte_anchor_confirm",
      ] as const) {
        await expectSqlState(
          () =>
            withRole(role, (db) =>
              db.query(
                `INSERT INTO evidence_outbox_audit(${AUDIT_COLS}) VALUES(${directInsertArgs()
                  .map((_, i) => `$${i + 1}`)
                  .join(", ")})`,
                directInsertArgs(),
              ),
            ),
          "42501",
          `${role} direct insert`,
          "direct INSERT into evidence_outbox_audit is forbidden",
        );
      }
    });

    await t.test(
      "untrusted identities are denied at the privilege layer",
      async () => {
        for (const role of ["ponte_anchor_operator", "ponte_migrator"] as const) {
          await expectSqlState(
            () =>
              withRole(role, (db) =>
                db.query(
                  `INSERT INTO evidence_outbox_audit(${AUDIT_COLS}) VALUES(${directInsertArgs()
                    .map((_, i) => `$${i + 1}`)
                    .join(", ")})`,
                  directInsertArgs(),
                ),
              ),
            "42501",
            `${role} direct insert`,
            "permission denied",
          );
        }
        // The confirmer login is not SET-ROLE-reachable from the migrator;
        // drive it from the bootstrap superuser with a session-level SET ROLE
        // (autocommit: the denied statement cannot poison a transaction).
        if (bootstrapUrl) {
          await withBootstrap(async (db) => {
            await db.query("SET ROLE ponte_anchor_confirmer");
            try {
              await expectSqlState(
                () =>
                  db.query(
                    `INSERT INTO evidence_outbox_audit(${AUDIT_COLS}) VALUES(${directInsertArgs()
                      .map((_, i) => `$${i + 1}`)
                      .join(", ")})`,
                    directInsertArgs(),
                  ),
                "42501",
                "confirmer direct insert",
                "permission denied",
              );
            } finally {
              await db.query("RESET ROLE");
            }
          });
        }
      },
    );

    await t.test("no denied statement leaves an audit row", async () => {
      const count = await fixturesRead(
        "SELECT count(*)::int AS n FROM evidence_outbox_audit WHERE current_user_name = 'attack'",
      );
      assert.equal(
        (count.rows[0] as { n: number }).n,
        0,
        "denied direct inserts must not be captured (they are not row-trigger-captured)",
      );
    });
  });

  test(
    "alternative-trigger attack by an untrusted identity is denied by the whitelist",
    { skip: bootstrapUrl ? false : "PONTE_BOOTSTRAP_DATABASE_URL not set" },
    async () => {
      // Simulated over-grants the attack assumes (the residual surface):
      // schema CREATE plus audit INSERT on the operator. Production state
      // holds neither — the simulation exists to prove the guard catches the
      // attack even when the privilege layer would allow it.
      await withBootstrap(async (db) => {
        await db.query("GRANT CREATE ON SCHEMA public TO ponte_anchor_operator");
        await db.query(
          `GRANT INSERT (${AUDIT_COLS}) ON evidence_outbox_audit TO ponte_anchor_operator`,
        );
      });
      try {
        await withRole("ponte_anchor_operator", async (db) => {
          await db.query("CREATE TABLE e1_guard_attack_op(id int)");
          await db.query(
            `CREATE FUNCTION e1_guard_attack_op_trg() RETURNS trigger
               LANGUAGE plpgsql SECURITY INVOKER
               SET search_path = pg_catalog, public, pg_temp
             AS ${attackTriggerBody(
               forgedRowValues(
                 "00000000-0000-4000-8000-000000000001",
                 "forged-operator",
               ),
             )}`,
          );
          await db.query(
            "CREATE TRIGGER e1_guard_attack AFTER INSERT ON e1_guard_attack_op FOR EACH ROW EXECUTE FUNCTION e1_guard_attack_op_trg()",
          );
          // The forged trigger fires at depth1; its audit INSERT reaches the
          // guard at depth >= 2 — the identity check must deny it.
          await expectSqlState(
            () => db.query("INSERT INTO e1_guard_attack_op VALUES (1)"),
            "42501",
            "untrusted alternative-trigger attack",
            "identity outside the approved writer whitelist",
          );
        });
      } finally {
        await withBootstrap(async (db) => {
          await db
            .query("DROP TABLE IF EXISTS e1_guard_attack_op")
            .catch(() => {});
          await db
            .query("DROP FUNCTION IF EXISTS e1_guard_attack_op_trg()")
            .catch(() => {});
          await db
            .query("REVOKE CREATE ON SCHEMA public FROM ponte_anchor_operator")
            .catch(() => {});
          await db
            .query(
              `REVOKE INSERT (${AUDIT_COLS}) ON evidence_outbox_audit FROM ponte_anchor_operator`,
            )
            .catch(() => {});
        });
      }
      const leftover = await fixturesRead(
        "SELECT count(*)::int AS n FROM evidence_outbox_audit WHERE session_user_name = 'forged-operator'",
      );
      assert.equal(
        (leftover.rows[0] as { n: number }).n,
        0,
        "the blocked attack must leave no forged audit row",
      );
    },
  );

  test(
    "residual characterization: a writer holding CREATE can land forged audit rows (not a protection claim)",
    { skip: bootstrapUrl ? false : "PONTE_BOOTSTRAP_DATABASE_URL not set" },
    async () => {
      // Documented residual: the application login is a whitelisted writer
      // AND, if it ever held schema CREATE (it must not — provisioning denies
      // it), it could install its own trigger path into the audit table. This
      // test PINS the residual: it proves the documented boundary, it does
      // NOT claim protection against it.
      await withBootstrap(async (db) => {
        await db.query("GRANT CREATE ON SCHEMA public TO ponte_app_login");
      });
      try {
        const client = new Client({ connectionString: requireAppUrl() });
        await client.connect();
        // Same-connection identity verification: the app login is the
        // approved non-bootstrap role for this suite, asserted on this
        // exact client before its first statement.
        await verifyDisposableBootstrapServer(
          requireAppUrl(),
          (sql) => client.query(sql),
          { expectedRole: APP_LOGIN_ROLE },
        );
        try {
          await client.query("CREATE TABLE e1_guard_attack_app(id int)");
          await client.query(
            `CREATE FUNCTION e1_guard_attack_app_trg() RETURNS trigger
               LANGUAGE plpgsql SECURITY INVOKER
               SET search_path = pg_catalog, public, pg_temp
             AS ${attackTriggerBody(
               forgedRowValues(
                 "00000000-0000-4000-8000-000000000002",
                 "forged-app",
               ),
             )}`,
          );
          await client.query(
            "CREATE TRIGGER e1_guard_attack AFTER INSERT ON e1_guard_attack_app FOR EACH ROW EXECUTE FUNCTION e1_guard_attack_app_trg()",
          );
          // The residual LANDS: the app identity is whitelisted, so the
          // depth+identity guard permits its forged path. This is the
          // documented writer-with-CREATE residual, characterized here.
          const before = await fixturesRead(
            "SELECT count(*)::int AS n FROM evidence_outbox_audit WHERE session_user_name = 'forged-app'",
          );
          await client.query("INSERT INTO e1_guard_attack_app VALUES (1)");
          const landed = await fixturesRead(
            "SELECT count(*)::int AS n FROM evidence_outbox_audit WHERE session_user_name = 'forged-app'",
          );
          assert.equal(
            (landed.rows[0] as { n: number }).n,
            (before.rows[0] as { n: number }).n + 1,
            "characterization: the writer-with-CREATE residual must still land (this is NOT a protection claim)",
          );
        } finally {
          // The finally path is not covered by the verification above.
          await verifyDisposableBootstrapServer(
            requireAppUrl(),
            (sql) => client.query(sql),
            { expectedRole: APP_LOGIN_ROLE },
          );
          await client
            .query("DROP TABLE IF EXISTS e1_guard_attack_app")
            .catch(() => {});
          await client
            .query("DROP FUNCTION IF EXISTS e1_guard_attack_app_trg()")
            .catch(() => {});
          await client.end().catch(() => {});
        }
      } finally {
        await withBootstrap(async (db) => {
          await db
            .query("REVOKE CREATE ON SCHEMA public FROM ponte_app_login")
            .catch(() => {});
        });
        await fixtures(
          "DELETE FROM evidence_outbox_audit WHERE session_user_name = 'forged-app'",
        ).catch(() => {});
      }
    },
  );

  test(
    "residual characterization: the trusted owner can bypass the audit (not a protection claim)",
    async () => {
      // Documented residual: `ponte_owner` owns the audit objects. It can
      // install its own trigger path (it holds schema CREATE in the test
      // environment) and it can disable the guard outright. Both behaviors
      // are pinned here as residuals — no protection is claimed against the
      // trusted owner or a superuser.
      await assertDisposableTestAdminTarget(requireAdminUrl());
      const client = new Client({ connectionString: requireAdminUrl() });
      await client.connect();
      await verifyDisposableBootstrapServer(
        requireAdminUrl(),
        (sql) => client.query(sql),
        { expectedRole: TEST_ADMIN_ROLE },
      );
      const before = await fixturesRead(
        "SELECT count(*)::int AS n FROM evidence_outbox_audit WHERE session_user_name = 'forged-owner'",
      );
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE ponte_owner");
        await client.query("CREATE TABLE e1_guard_attack_owner(id int)");
        await client.query(
          `CREATE FUNCTION e1_guard_attack_owner_trg() RETURNS trigger
             LANGUAGE plpgsql SECURITY INVOKER
             SET search_path = pg_catalog, public, pg_temp
           AS ${attackTriggerBody(
             forgedRowValues(
               "00000000-0000-4000-8000-000000000003",
               "forged-owner",
             ),
           )}`,
        );
        await client.query(
          "CREATE TRIGGER e1_guard_attack AFTER INSERT ON e1_guard_attack_owner FOR EACH ROW EXECUTE FUNCTION e1_guard_attack_owner_trg()",
        );
        await client.query("INSERT INTO e1_guard_attack_owner VALUES (1)");
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        try {
          await verifyDisposableBootstrapServer(
            requireAdminUrl(),
            (sql) => client.query(sql),
            { expectedRole: TEST_ADMIN_ROLE },
          );
          await client.query("BEGIN");
          await client.query("SET LOCAL ROLE ponte_owner");
          await client
            .query("DROP TABLE IF EXISTS e1_guard_attack_owner")
            .catch(() => {});
          await client
            .query("DROP FUNCTION IF EXISTS e1_guard_attack_owner_trg()")
            .catch(() => {});
          await client.query("COMMIT");
        } catch {
          await client.query("ROLLBACK").catch(() => {});
        }
        await client.end().catch(() => {});
      }
      const landed = await fixturesRead(
        "SELECT count(*)::int AS n FROM evidence_outbox_audit WHERE session_user_name = 'forged-owner'",
      );
      assert.equal(
        (landed.rows[0] as { n: number }).n,
        (before.rows[0] as { n: number }).n + 1,
        "characterization: the trusted-owner residual must still land (this is NOT a protection claim)",
      );
      await fixtures(
        "DELETE FROM evidence_outbox_audit WHERE session_user_name = 'forged-owner'",
      ).catch(() => {});
    },
  );

  test(
    "residual characterization: the trusted owner can disable the guard (not a protection claim)",
    async () => {
      await assertDisposableTestAdminTarget(requireAdminUrl());
      const client = new Client({ connectionString: requireAdminUrl() });
      await client.connect();
      await verifyDisposableBootstrapServer(
        requireAdminUrl(),
        (sql) => client.query(sql),
        { expectedRole: TEST_ADMIN_ROLE },
      );
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE ponte_owner");
        await client.query(
          "ALTER TABLE evidence_outbox_audit DISABLE TRIGGER enforce_evidence_outbox_audit_insert",
        );
        // With the guard disabled the owner's direct INSERT succeeds — the
        // exact residual: no protection is claimed against ponte_owner. The
        // transaction rolls back, so no row survives this demonstration.
        await client.query(
          `INSERT INTO evidence_outbox_audit(${AUDIT_COLS}) VALUES(${directInsertArgs()
            .map((_, i) => `$${i + 1}`)
            .join(", ")})`,
          directInsertArgs(),
        );
        await client.query("ROLLBACK");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        // Re-enable unconditionally, in its own transaction, whatever happened.
        try {
          await verifyDisposableBootstrapServer(
            requireAdminUrl(),
            (sql) => client.query(sql),
            { expectedRole: TEST_ADMIN_ROLE },
          );
          await client.query("BEGIN");
          await client.query("SET LOCAL ROLE ponte_owner");
          await client.query(
            "ALTER TABLE evidence_outbox_audit ENABLE TRIGGER enforce_evidence_outbox_audit_insert",
          );
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK").catch(() => {});
          throw error;
        }
        await client.end().catch(() => {});
      }
      // The guard must be live again after the residual demonstration.
      await expectSqlState(
        () =>
          withRole("ponte_owner", (db) =>
            db.query(
              `INSERT INTO evidence_outbox_audit(${AUDIT_COLS}) VALUES(${directInsertArgs()
                .map((_, i) => `$${i + 1}`)
                .join(", ")})`,
              directInsertArgs(),
            ),
          ),
        "42501",
        "guard re-enabled after residual demonstration",
        "direct INSERT into evidence_outbox_audit is forbidden",
      );
    },
  );
});
