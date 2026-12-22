/**
 * PR-A: migration 017 + anchor-submission provisioning suite.
 *
 * Covers the required verification surface for the Anchor Submission
 * Lifecycle database layer:
 *
 * - **Migration 017 through the real runner** — `applyMigrations()` against a
 *   fresh database applies `017_anchor_submission_recovery.sql` and the
 *   resulting catalogue state is asserted field by field (column + format
 *   CHECK, approval table + both indexes, ten functions with exact
 *   signatures/owners/SECURITY DEFINER/search_path, PUBLIC EXECUTE revoked,
 *   the pre-Phase-2 grant surface).
 * - **Rollback after a forced failure** — a conflicting approval table makes
 *   migration 017 fail mid-file; the whole batch rolls back with no ledger
 *   entry, no `signed_transaction` column and no migration-017 functions.
 * - **Phase 1 idempotency + memberships** — repeated Phase 1 produces the
 *   same step list, and both anchor memberships read back with all three
 *   options (INHERIT FALSE, SET TRUE, ADMIN FALSE); the roles carry the
 *   approved attributes and stay leaves.
 * - **Phase 2 ACL matrix** — after migrations, Phase 2 grants EXECUTE on
 *   exactly the six operator functions to `ponte_anchor_operator`, the
 *   destructive function to `ponte_owner` only (one ACL entry), the
 *   fingerprint helper to `ponte_owner`, the approval-table column matrix to
 *   `ponte_anchor_transition`, and the SELECT-only lifecycle projections to
 *   the operator — with drift revokes repairing both directions.
 * - **Drift reconciliation** — revoking an approved grant or injecting a
 *   wrong one is repaired by a repeated Phase 2 run.
 * - **Role/reachability readback** — attributes, memberships, leaf
 *   property, schema reachability and the application's inability to reach
 *   either anchor role are asserted from the catalogue.
 *
 * The suite requires `PONTE_BOOTSTRAP_DATABASE_URL` and skips with an
 * explicit reason when it is absent (same contract as the routing-lock
 * provisioning suite).
 */

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { safePool } from "./helpers/safe-pool";
import { applyMigrations } from "../scripts/migrate";
import {
  identityTypesOnly,
  ANCHOR_CLEARANCE_INSERT_COLUMNS,
  ANCHOR_CLEARANCE_SELECT_COLUMNS,
  ANCHOR_CLEAR_FUNCTION,
  ANCHOR_CONFIRM_ROLE,
  ANCHOR_FINGERPRINT_FUNCTION,
  ANCHOR_FUNCTIONS,
  ANCHOR_OPERATOR_EVIDENCE_COLUMNS,
  ANCHOR_OPERATOR_FUNCTIONS,
  ANCHOR_OPERATOR_OUTBOX_COLUMNS,
  ANCHOR_OPERATOR_ROLE,
  ANCHOR_SEARCH_PATH,
  ANCHOR_TRANSITION_ROLE,
  APP_ROLE,
  APP_LOGIN_ROLE,
  DEK_REWRAP_ROLE,
  OWNER_ROLE,
  PONTE_SCHEMA,
  REWRAP_OPERATOR_ROLE,
  ROUTING_LOCK_ROLE,
  AIVEN_GRANTOR_ROLE,
  TRIGGER_FUNCTIONS,
  provisionDatabasePhase1,
  provisionDatabasePhase2,
  provisioningPlanPhase1,
  provisioningPlanPhase2,
} from "../src/server/database-provisioning";
import { fixtureScopeAvailable } from "./helpers/fixtures";

const bootstrapUrl = process.env.PONTE_BOOTSTRAP_DATABASE_URL;

const provisioned = Boolean(bootstrapUrl) && fixtureScopeAvailable();

let bootstrap: Pool;

before(() => {
  if (!provisioned) return;
  bootstrap = safePool({ connectionString: bootstrapUrl, max: 1 });
});

after(async () => {
  await bootstrap?.end().catch(() => {});
});

/** Quote a role name used as a SQL identifier in test-only fixture setup. */
function quoteRole(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Creates a fresh disposable database and returns its connection pool. */
async function freshDatabase(prefix: string): Promise<{ name: string; pool: Pool }> {
  const name = `ponte_anc_${prefix}_${randomUUID().slice(0, 8)}`;
  const admin = await bootstrap.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    admin.release();
  }
  const url = bootstrapUrl!.replace(/\/[^/]*$/, `/${name}`);
  return { name, pool: safePool({ connectionString: url, max: 1 }) };
}

async function dropDatabase(name: string): Promise<void> {
  const admin = new Client({ connectionString: bootstrapUrl });
  try {
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } finally {
    await admin.end().catch(() => {});
  }
}

/** Runs one statement as the bootstrap superuser. */
async function superuser(pool: Pool, sql: string, values: unknown[] = []) {
  const client = await pool.connect();
  try {
    return await client.query(sql, values as never[]);
  } finally {
    client.release();
  }
}

/** The catalogue row for one migration-017 function. */
type AnchorFunctionRow = {
  proname: string;
  args: string;
  result: string;
  owner: string;
  secdef: boolean;
  searchPath: string[] | null;
  publicExec: boolean;
  operatorExec: boolean;
  ownerExec: boolean;
  appExec: boolean;
};

async function anchorFunctionRows(pool: Pool): Promise<AnchorFunctionRow[]> {
  const result = await superuser(
    pool,
    `SELECT p.proname,
            pg_get_function_identity_arguments(p.oid) AS args,
            pg_get_function_result(p.oid) AS result,
            p.proowner::regrole::text AS owner,
            p.prosecdef AS secdef,
            p.proconfig AS "searchPath",
            has_function_privilege('public', p.oid, 'EXECUTE') AS "publicExec",
            has_function_privilege('${ANCHOR_OPERATOR_ROLE}', p.oid, 'EXECUTE') AS "operatorExec",
            has_function_privilege('${OWNER_ROLE}', p.oid, 'EXECUTE') AS "ownerExec",
            has_function_privilege('${APP_ROLE}', p.oid, 'EXECUTE') AS "appExec"
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = $1
        AND p.proname = ANY($2::text[])
      ORDER BY p.proname`,
    [
      PONTE_SCHEMA,
      [
        ...ANCHOR_FUNCTIONS.map((fn) => fn.name),
        "enforce_evidence_outbox_transition",
        "enforce_anchor_artifact_clearance_immutable",
      ],
    ],
  );
  return result.rows as AnchorFunctionRow[];
}

describe("anchor submission provisioning", { skip: !provisioned }, () => {
  test("migration 017 applies through the real runner and leaves the approved catalogue", async () => {
    const { name, pool } = await freshDatabase("migrate");
    try {
      await provisionDatabasePhase1(pool, { allowScratchSchemaCreates: true });
      const result = await applyMigrations(pool);
      assert.ok(
        result.applied.includes("017_anchor_submission_recovery"),
        "017 must be recorded in the ledger",
      );

      // The signed-transaction column and its format CHECK.
      const column = await superuser(
        pool,
        `SELECT a.attname, col.typname AS type, con.conname
           FROM pg_attribute a
           JOIN pg_class c ON c.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_type col ON col.oid = a.atttypid
           LEFT JOIN pg_constraint con
             ON con.conrelid = c.oid
            AND con.contype = 'c'
            AND pg_get_constraintdef(con.oid) LIKE '%signed_transaction%'
          WHERE n.nspname = $1
            AND c.relname = 'evidence_outbox'
            AND a.attname = 'signed_transaction'
            AND a.attnum > 0
            AND NOT a.attisdropped`,
        [PONTE_SCHEMA],
      );
      assert.equal(column.rowCount, 1, "signed_transaction column must exist");
      assert.equal(
        (column.rows[0] as { type: string }).type,
        "bytea",
        "signed_transaction must be BYTEA",
      );
      assert.ok(
        (column.rows[0] as { conname: string | null }).conname,
        "the signed_transaction format CHECK must exist",
      );

      // The approval table and both indexes.
      const table = await superuser(
        pool,
        `SELECT to_regclass($1) AS reg`,
        [`${PONTE_SCHEMA}.anchor_artifact_clearance`],
      );
      assert.ok(
        (table.rows[0] as { reg: string | null }).reg,
        "anchor_artifact_clearance must exist",
      );
      const indexes = await superuser(
        pool,
        `SELECT indexname FROM pg_indexes
          WHERE schemaname = $1 AND tablename = 'anchor_artifact_clearance'
          ORDER BY indexname`,
        [PONTE_SCHEMA],
      );
      assert.deepEqual(
        indexes.rows.map((row) => (row as { indexname: string }).indexname),
        [
          "anchor_artifact_clearance_history",
          "anchor_artifact_clearance_one_pending",
          "anchor_artifact_clearance_pkey",
        ],
        "both clearance indexes must exist",
      );
      const pendingIndex = await superuser(
        pool,
        `SELECT indexdef FROM pg_indexes
          WHERE schemaname = $1 AND indexname = 'anchor_artifact_clearance_one_pending'`,
        [PONTE_SCHEMA],
      );
      assert.match(
        (pendingIndex.rows[0] as { indexdef: string }).indexdef,
        /WHERE \(consumed_at IS NULL\)/,
        "the uniqueness index must be partial on consumed_at IS NULL",
      );

      // Ten functions: exact signatures, post-transfer owners, pinned
      // search_path, PUBLIC revoked, and the pre-Phase-2 EXECUTE surface
      // (Phase 2 has NOT run: the operator must hold nothing yet). Both
      // trigger functions stay ponte_owner-owned and invoker-mode.
      const rows = await anchorFunctionRows(pool);
      assert.equal(rows.length, 10, "ten migration-017 functions must exist");
      for (const row of rows) {
        if (
          row.proname === "enforce_evidence_outbox_transition" ||
          row.proname === "enforce_anchor_artifact_clearance_immutable"
        ) {
          assert.equal(row.owner, OWNER_ROLE, "trigger fn owner");
          assert.equal(row.secdef, false, "trigger fn must be invoker mode");
        } else {
          assert.equal(
            row.owner,
            ANCHOR_TRANSITION_ROLE,
            `${row.proname} must be owned by ${ANCHOR_TRANSITION_ROLE} after transfer`,
          );
          assert.equal(
            row.secdef,
            row.proname === ANCHOR_FINGERPRINT_FUNCTION.name ? false : true,
            `${row.proname} SECURITY DEFINER mode`,
          );
        }
        assert.deepEqual(
          row.searchPath,
          [ANCHOR_SEARCH_PATH],
          `${row.proname} must pin exactly [${ANCHOR_SEARCH_PATH}]`,
        );
        assert.equal(row.publicExec, false, `${row.proname} PUBLIC EXECUTE`);
        assert.equal(
          row.operatorExec,
          false,
          `${row.proname}: Phase 2 has not granted the operator anything yet`,
        );
        assert.equal(
          row.appExec,
          false,
          `${row.proname} must never grant EXECUTE to the application`,
        );
      }
      for (const expected of ANCHOR_FUNCTIONS) {
        const row = rows.find((entry) => entry.proname === expected.name);
        assert.ok(row, `${expected.name} must exist`);
        assert.equal(row.args, expected.args, `${expected.name} identity args`);
        if ("result" in expected) {
          assert.equal(
            row.result,
            (expected as { result: string }).result,
            `${expected.name} return type`,
          );
        }
      }

      // The signing claim carries NO force parameter: its constant-driven
      // identity args (above) are the three-argument form, and no boolean
      // overload of the function may exist in the catalogue.
      const claimOverloads = await superuser(
        pool,
        `SELECT count(*) AS overloads
           FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = $1
            AND p.proname = 'ponte_claim_anchor_attempt'
            AND pg_get_function_identity_arguments(p.oid) LIKE '%boolean%'`,
        [PONTE_SCHEMA],
      );
      assert.equal(
        Number((claimOverloads.rows[0] as { overloads: string }).overloads),
        0,
        "the signing claim must have no force (boolean) parameter",
      );

      // The trigger itself exists on the outbox and is owned by ponte_owner.
      const trigger = await superuser(
        pool,
        `SELECT t.tgname, p.proowner::regrole::text AS owner
           FROM pg_trigger t
           JOIN pg_proc p ON p.oid = t.tgfoid
           JOIN pg_class c ON c.oid = t.tgrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1
            AND c.relname = 'evidence_outbox'
            AND t.tgname = 'enforce_evidence_outbox_transition'
            AND NOT t.tgisinternal`,
        [PONTE_SCHEMA],
      );
      assert.equal(trigger.rowCount, 1, "transition trigger must exist");
      assert.equal(
        (trigger.rows[0] as { owner: string }).owner,
        OWNER_ROLE,
        "trigger function must stay owned by ponte_owner",
      );

      // The irreversible-consumption guard is attached to the approval
      // table as a non-internal, row-level BEFORE UPDATE trigger whose
      // function stays owned by ponte_owner with PUBLIC EXECUTE revoked.
      const guard = await superuser(
        pool,
        `SELECT t.tgtype, p.proowner::regrole::text AS owner,
                has_function_privilege('public', p.oid, 'EXECUTE') AS "publicExec"
           FROM pg_trigger t
           JOIN pg_proc p ON p.oid = t.tgfoid
           JOIN pg_class c ON c.oid = t.tgrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1
            AND c.relname = 'anchor_artifact_clearance'
            AND t.tgname = 'enforce_anchor_artifact_clearance_immutable'
            AND NOT t.tgisinternal`,
        [PONTE_SCHEMA],
      );
      assert.equal(guard.rowCount, 1, "clearance guard trigger must exist");
      const guardRow = guard.rows[0] as {
        tgtype: number;
        owner: string;
        publicExec: boolean;
      };
      // pg_trigger.tgtype bits: ROW=1, BEFORE=2, INSERT=4, DELETE=8,
      // UPDATE=16 — a row-level BEFORE UPDATE trigger is exactly 19.
      assert.equal(guardRow.tgtype & 1, 1, "guard trigger must be row-level");
      assert.equal(guardRow.tgtype & 2, 2, "guard trigger must fire BEFORE");
      assert.equal(guardRow.tgtype & 16, 16, "guard trigger must fire on UPDATE");
      assert.equal(guardRow.tgtype & 4, 0, "guard trigger must not fire on INSERT");
      assert.equal(guardRow.tgtype & 8, 0, "guard trigger must not fire on DELETE");
      assert.equal(
        guardRow.owner,
        OWNER_ROLE,
        "guard trigger function must stay owned by ponte_owner",
      );
      assert.equal(
        guardRow.publicExec,
        false,
        "guard trigger PUBLIC EXECUTE must be revoked",
      );

      // The migration's own table grants to the transition role.
      const grants = await superuser(
        pool,
        `SELECT (SELECT bool_and(has_column_privilege('${ANCHOR_TRANSITION_ROLE}', 'anchor_artifact_clearance', col, 'SELECT')) FROM unnest($1::text[]) AS col) AS sel,
                (SELECT bool_and(has_column_privilege('${ANCHOR_TRANSITION_ROLE}', 'anchor_artifact_clearance', col, 'INSERT')) FROM unnest($2::text[]) AS col) AS ins,
                has_column_privilege('${ANCHOR_TRANSITION_ROLE}', 'anchor_artifact_clearance', 'consumed_at', 'UPDATE') AS upd,
                has_table_privilege('${ANCHOR_TRANSITION_ROLE}', 'anchor_artifact_clearance', 'DELETE') AS del`,
        [[...ANCHOR_CLEARANCE_SELECT_COLUMNS], [...ANCHOR_CLEARANCE_INSERT_COLUMNS]],
      );
      const grantRow = grants.rows[0] as {
        sel: boolean; ins: boolean; upd: boolean; del: boolean;
      };
      assert.equal(grantRow.sel, true, "transition SELECT columns");
      assert.equal(grantRow.ins, true, "transition INSERT columns");
      assert.equal(grantRow.upd, true, "transition UPDATE (consumed_at)");
      assert.equal(grantRow.del, false, "transition must not hold DELETE");

      // The ledger records 017 exactly once, with every prior migration.
      const ledger = await superuser(pool, `SELECT name FROM schema_migrations ORDER BY name`);
      assert.deepEqual(
        ledger.rows.map((row) => (row as { name: string }).name),
        result.applied,
      );
    } finally {
      await pool.end().catch(() => {});
      await dropDatabase(name);
    }
  });

  test("a forced failure in migration 017 rolls back the whole batch", async () => {
    const { name, pool } = await freshDatabase("rollback");
    try {
      await provisionDatabasePhase1(pool, { allowScratchSchemaCreates: true });

      // Force a failure inside 017: a pre-existing table with the approval
      // table's name makes `CREATE TABLE` fail with 42P07.
      await superuser(
        pool,
        `CREATE TABLE ${PONTE_SCHEMA}.anchor_artifact_clearance (id uuid PRIMARY KEY)`,
      );

      await assert.rejects(
        () => applyMigrations(pool),
        (error: unknown) => {
          assert.equal(
            (error as { code?: string }).code,
            "42P07",
            `expected 42P07 from the blocked CREATE TABLE, got ${String(error)}`,
          );
          return true;
        },
      );

      // The whole batch is one transaction: no ledger table at all, no
      // signed_transaction column, no migration-017 functions.
      const ledger = await superuser(
        pool,
        `SELECT to_regclass('schema_migrations') AS reg`,
      );
      assert.equal(
        (ledger.rows[0] as { reg: string | null }).reg,
        null,
        "the failed batch must not leave a schema_migrations table behind",
      );
      const column = await superuser(
        pool,
        `SELECT count(*) AS n
           FROM pg_attribute a
           JOIN pg_class c ON c.oid = a.attrelid
           JOIN pg_namespace ns ON ns.oid = c.relnamespace
          WHERE ns.nspname = $1 AND c.relname = 'evidence_outbox'
            AND a.attname = 'signed_transaction' AND a.attnum > 0
            AND NOT a.attisdropped`,
        [PONTE_SCHEMA],
      );
      assert.equal(
        Number((column.rows[0] as { n: string }).n),
        0,
        "no signed_transaction column may survive the rollback",
      );
      const fns = await superuser(
        pool,
        `SELECT count(*) AS n
           FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
          WHERE ns.nspname = $1 AND p.proname = ANY($2::text[])`,
        [PONTE_SCHEMA, ANCHOR_FUNCTIONS.map((fn) => fn.name)],
      );
      assert.equal(
        Number((fns.rows[0] as { n: string }).n),
        0,
        "no migration-017 function may survive the rollback",
      );
    } finally {
      await pool.end().catch(() => {});
      await dropDatabase(name);
    }
  });

  test("Phase 1 is idempotent and the anchor memberships read back with all three options", async () => {
    const { name, pool } = await freshDatabase("phase1");
    try {
      const first = await provisionDatabasePhase1(pool, {
        allowScratchSchemaCreates: true,
      });
      const second = await provisionDatabasePhase1(pool, {
        allowScratchSchemaCreates: true,
      });
      assert.deepEqual(second.stepsApplied, first.stepsApplied);

      for (const role of [ANCHOR_TRANSITION_ROLE, ANCHOR_OPERATOR_ROLE]) {
        const membership = await superuser(
          pool,
          `SELECT inherit_option, set_option, admin_option
             FROM pg_auth_members
            WHERE roleid = $1::regrole AND member = '${OWNER_ROLE}'::regrole`,
          [role],
        );
        assert.equal(membership.rowCount, 1, `${role} membership must exist`);
        const row = membership.rows[0] as {
          inherit_option: boolean; set_option: boolean; admin_option: boolean;
        };
        assert.equal(row.inherit_option, false, `${role} INHERIT must be false`);
        assert.equal(row.set_option, true, `${role} SET must be true`);
        assert.equal(row.admin_option, false, `${role} ADMIN must be false`);
      }

      const attrs = await superuser(
        pool,
        `SELECT rolname, rolcanlogin, rolinherit, rolsuper, rolcreatedb,
                rolcreaterole, rolreplication, rolbypassrls
           FROM pg_roles
          WHERE rolname = ANY($1::text[])`,
        [[ANCHOR_TRANSITION_ROLE, ANCHOR_OPERATOR_ROLE]],
      );
      assert.equal(attrs.rowCount, 2, "both anchor roles must exist");
      for (const entry of attrs.rows as {
        rolname: string; rolcanlogin: boolean; rolinherit: boolean;
        rolsuper: boolean; rolcreatedb: boolean; rolcreaterole: boolean;
        rolreplication: boolean; rolbypassrls: boolean;
      }[]) {
        assert.equal(entry.rolsuper, false, `${entry.rolname} NOSUPERUSER`);
        assert.equal(entry.rolcreatedb, false, `${entry.rolname} NOCREATEDB`);
        assert.equal(entry.rolcreaterole, false, `${entry.rolname} NOCREATEROLE`);
        assert.equal(entry.rolreplication, false, `${entry.rolname} NOREPLICATION`);
        assert.equal(entry.rolbypassrls, false, `${entry.rolname} NOBYPASSRLS`);
        assert.equal(entry.rolinherit, false, `${entry.rolname} NOINHERIT`);
        assert.equal(
          entry.rolcanlogin,
          entry.rolname === ANCHOR_OPERATOR_ROLE,
          `${entry.rolname} LOGIN shape`,
        );
      }

      // Leaves in both directions: no parent memberships on either role.
      const parents = await superuser(
        pool,
        `SELECT g.rolname FROM pg_auth_members am
           JOIN pg_roles g ON g.oid = am.roleid
          WHERE am.member = ANY($1::regrole[])`,
        [[ANCHOR_TRANSITION_ROLE, ANCHOR_OPERATOR_ROLE]],
      );
      assert.deepEqual(
        parents.rows.map((row) => (row as { rolname: string }).rolname),
        [],
        "the anchor roles must have no parent memberships",
      );
    } finally {
      await pool.end().catch(() => {});
      await dropDatabase(name);
    }
  });

  test("Phase 2 removes every invalid anchor self-membership across grantors and preserves valid rows", async () => {
    const { name, pool } = await freshDatabase("phase2_memberships");
    const invalidGrantors = [
      "ponte_cleanup_grantor_a",
      "ponte_cleanup_grantor_b",
    ] as const;
    const targets = [ANCHOR_TRANSITION_ROLE, ANCHOR_OPERATOR_ROLE];
    let provisioner = "";
    let postgresMember = "";
    let postgresMemberCreated = false;
    let grantorsCreated = false;
    let postgresGrantorCreated = false;
    const postgresTargetMembershipsCreated = new Set<string>();
    const postgresMemberMembershipsCreated = new Set<string>();
    try {
      await provisionDatabasePhase1(pool, { allowScratchSchemaCreates: true });
      await applyMigrations(pool);
      provisioner = (
        await superuser(pool, "SELECT current_user AS name")
      ).rows[0].name as string;
      postgresMember = `ponte_postgres_member_${randomUUID().slice(0, 8)}`;
      await superuser(pool, `CREATE ROLE ${quoteRole(postgresMember)} NOLOGIN`);
      postgresMemberCreated = true;

      // Model the production membership shape: a legitimate ADMIN-OPTION-only
      // row plus multiple unexpected INHERIT/SET-enabled rows for the
      // provisioner on each anchor role, each with a distinct grantor.
      // Phase 1's permanent ponte_owner membership is also retained in the
      // complete catalogue snapshots below.
      grantorsCreated = true;
      for (const grantor of invalidGrantors) {
        await superuser(pool, `CREATE ROLE ${quoteRole(grantor)} NOLOGIN`);
      }
      const postgresRole = await superuser(
        pool,
        `SELECT rolsuper FROM pg_roles WHERE rolname = '${AIVEN_GRANTOR_ROLE}'`,
      );
      if (postgresRole.rowCount === 0) {
        await superuser(
          pool,
          `CREATE ROLE ${AIVEN_GRANTOR_ROLE} SUPERUSER NOLOGIN`,
        );
        postgresGrantorCreated = true;
      } else {
        assert.equal(
          postgresRole.rows[0].rolsuper,
          true,
          "postgres grantor fixture must be a superuser",
        );
      }
      for (const target of targets) {
        for (const grantor of invalidGrantors) {
          await superuser(
            pool,
            `GRANT ${target} TO ${quoteRole(grantor)} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`,
          );
        }

        // PostgreSQL requires an explicit GRANTED BY identity to hold
        // ADMIN OPTION on the target. Install this prerequisite, then use
        // postgres as the named grantor for a legitimate ADMIN-OPTION-only
        // row on the provisioner. The cleanup under test must preserve that
        // row while deleting only the provisioner's SET-enabled rows.
        const postgresMembership = await superuser(
          pool,
          `SELECT admin_option, inherit_option, set_option
             FROM pg_auth_members
            WHERE roleid = '${target}'::regrole
              AND member = '${AIVEN_GRANTOR_ROLE}'::regrole`,
        );
        if (postgresMembership.rowCount === 0) {
          const postgresMembershipClient = await pool.connect();
          try {
            await postgresMembershipClient.query("SET ROLE ponte_cleanup_grantor_a");
            try {
              await postgresMembershipClient.query(
                `GRANT ${target} TO ${AIVEN_GRANTOR_ROLE} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE GRANTED BY ponte_cleanup_grantor_a`,
              );
              postgresTargetMembershipsCreated.add(target);
            } finally {
              await postgresMembershipClient.query("RESET ROLE");
            }
          } finally {
            postgresMembershipClient.release();
          }
        } else {
          assert.ok(
            postgresMembership.rows.some(
              (row) => row.admin_option && !row.inherit_option && !row.set_option,
            ),
            `${target}: postgres must already have an ADMIN-OPTION-only grant path`,
          );
        }
        const postgresGrantClient = await pool.connect();
        try {
          await postgresGrantClient.query("SET ROLE postgres");
          try {
            const existing = await postgresGrantClient.query(
              `SELECT 1 FROM pg_auth_members
                WHERE roleid = $1::regrole
                  AND member = $2::regrole
                  AND grantor = 'postgres'::regrole`,
              [target, postgresMember],
            );
            if (existing.rowCount === 0) {
              await postgresGrantClient.query(
                `GRANT ${target} TO ${quoteRole(postgresMember)} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE GRANTED BY ${AIVEN_GRANTOR_ROLE}`,
              );
              postgresMemberMembershipsCreated.add(target);
            }
          } finally {
            await postgresGrantClient.query("RESET ROLE");
          }
        } finally {
          postgresGrantClient.release();
        }
      }

      const grantMembershipAsA = async (target: string) => {
        const client = await pool.connect();
        try {
          await client.query("SET ROLE ponte_cleanup_grantor_a");
          try {
            await client.query(
              `GRANT ${target} TO ${quoteRole(provisioner)} WITH INHERIT TRUE, SET TRUE, ADMIN FALSE`,
            );
          } finally {
            await client.query("RESET ROLE");
          }
        } finally {
          client.release();
        }
      };
      const grantMembershipAsB = async (target: string) => {
        const client = await pool.connect();
        try {
          await client.query("SET ROLE ponte_cleanup_grantor_b");
          try {
            await client.query(
              `GRANT ${target} TO ${quoteRole(provisioner)} WITH INHERIT TRUE, SET TRUE, ADMIN FALSE`,
            );
          } finally {
            await client.query("RESET ROLE");
          }
        } finally {
          client.release();
        }
      };
      for (const target of targets) {
        await grantMembershipAsA(target);
        await grantMembershipAsB(target);
      }

      const membershipState = async () =>
        (await superuser(
          pool,
          `SELECT am.roleid::regrole::text AS role_name,
                  am.member::regrole::text AS member_name,
                  am.grantor::regrole::text AS grantor_name,
                  am.admin_option, am.inherit_option, am.set_option
             FROM pg_auth_members am
            WHERE am.roleid = ANY($1::regrole[])
            ORDER BY role_name, member_name, grantor_name`,
          [targets],
        )).rows;
      const before = await membershipState();
      for (const target of targets) {
        assert.ok(
          before.some(
            (row) =>
              row.role_name === target &&
              row.member_name === OWNER_ROLE &&
              !row.admin_option &&
              !row.inherit_option &&
              row.set_option,
          ),
          `${target}: permanent ponte_owner SET-only membership must exist before cleanup`,
        );
        const matching = before.filter(
          (row) => row.role_name === target && row.member_name === provisioner,
        );
        assert.ok(matching.length >= 2, `${target}: both injected provisioner grantor rows must exist`);
        assert.equal(
          matching.filter((row) => row.inherit_option && row.set_option && !row.admin_option).length,
          2,
          `${target}: both unexpected INHERIT/SET rows must exist before Phase 2`,
        );
        assert.ok(
          before.some(
            (row) =>
              row.role_name === target &&
              row.member_name === postgresMember &&
              row.grantor_name === AIVEN_GRANTOR_ROLE &&
              row.admin_option &&
              !row.inherit_option &&
              !row.set_option,
          ),
          `${target}: postgres-granted ADMIN-OPTION-only membership must exist before cleanup`,
        );
      }

      const cleanupStep = provisioningPlanPhase2({
        allowScratchSchemaCreates: true,
        database: name,
      }).find((step) => step.id === "membership:cleanup-anchor-self-set-memberships");
      assert.ok(cleanupStep, "Phase 2 plan must include anchor self-membership cleanup");
      await superuser(pool, cleanupStep.sql);

      const expectedAfterCleanup = before.filter(
        (row) => row.member_name !== provisioner || !row.set_option,
      );
      assert.deepEqual(
        await membershipState(),
        expectedAfterCleanup,
        "anchor cleanup must remove every SET-enabled provisioner row while preserving all other pg_auth_members state",
      );

      // The temporary grantor identities were fixture prerequisites for
      // producing distinct grantor rows. Once those rows have been cleaned,
      // remove their ADMIN OPTION memberships so the full Phase 2 verifier
      // sees only the approved member graph.
      for (const target of targets) {
        for (const grantor of invalidGrantors) {
          await superuser(
            pool,
            `REVOKE ${target} FROM ${quoteRole(provisioner)} GRANTED BY ${quoteRole(grantor)}`,
          );
        }
        if (postgresMemberMembershipsCreated.has(target)) {
          await superuser(
            pool,
            `REVOKE ${target} FROM ${quoteRole(postgresMember)} GRANTED BY ${AIVEN_GRANTOR_ROLE}`,
          );
        }
        if (postgresTargetMembershipsCreated.has(target)) {
          await superuser(
            pool,
            `REVOKE ${target} FROM ${AIVEN_GRANTOR_ROLE} GRANTED BY ponte_cleanup_grantor_a`,
          );
        }
      }
      for (const target of targets) {
        for (const grantor of invalidGrantors) {
          await superuser(
            pool,
            `REVOKE ${target} FROM ${quoteRole(grantor)} GRANTED BY ${quoteRole(provisioner)}`,
          );
        }
      }
      await superuser(pool, `DROP ROLE ${quoteRole(postgresMember)}`);
      postgresMemberCreated = false;
      const cleanMembershipState = await membershipState();

      await provisionDatabasePhase2(pool, { allowScratchSchemaCreates: true });
      assert.deepEqual(
        await membershipState(),
        cleanMembershipState,
        "first complete Phase 2 run must preserve the post-cleanup membership catalogue state",
      );

      await provisionDatabasePhase2(pool, { allowScratchSchemaCreates: true });
      assert.deepEqual(
        await membershipState(),
        cleanMembershipState,
        "repeated Phase 2 must preserve the same complete membership catalogue state",
      );
    } finally {
      if (grantorsCreated && provisioner) {
        for (const target of targets) {
          for (const grantor of invalidGrantors) {
            await superuser(
              pool,
              `REVOKE ${target} FROM ${quoteRole(provisioner)} GRANTED BY ${quoteRole(grantor)}`,
            ).catch(() => {});
          }
          if (postgresMemberMembershipsCreated.has(target)) {
            await superuser(
              pool,
              `REVOKE ${target} FROM ${quoteRole(postgresMember)} GRANTED BY ${AIVEN_GRANTOR_ROLE}`,
            ).catch(() => {});
          }
          if (postgresTargetMembershipsCreated.has(target)) {
            await superuser(
              pool,
              `REVOKE ${target} FROM ${AIVEN_GRANTOR_ROLE} GRANTED BY ponte_cleanup_grantor_a`,
            ).catch(() => {});
          }
        }
        for (const target of targets) {
          for (const grantor of invalidGrantors) {
            await superuser(
              pool,
              `REVOKE ${target} FROM ${quoteRole(grantor)} GRANTED BY ${quoteRole(provisioner)}`,
            ).catch(() => {});
          }
        }
        for (const grantor of invalidGrantors) {
          await superuser(pool, `DROP ROLE IF EXISTS ${quoteRole(grantor)}`).catch(() => {});
        }
      }
      if (postgresMemberCreated) {
        await superuser(pool, `DROP ROLE IF EXISTS ${quoteRole(postgresMember)}`).catch(() => {});
      }
      if (postgresGrantorCreated) {
        await superuser(pool, `DROP ROLE IF EXISTS ${AIVEN_GRANTOR_ROLE}`).catch(() => {});
      }
      await pool.end().catch(() => {});
      await dropDatabase(name);
    }
  });

  /**
   * Regression: `regrole::text` already quotes names that need it, so passing
   * it to `format('%I')` quoted hyphenated names twice and cleanup failed with
   * 42704. Every membership-cleanup step in the real plans runs here as a
   * hyphenated administrator. Each scenario is rolled back, so the cluster-wide
   * roles and memberships it creates never reach other suites.
   */
  test("membership cleanup handles administrator and grantor names that need quoting", async () => {
    const { name, pool } = await freshDatabase("quoted_roles");
    const suffix = randomUUID().slice(0, 8);
    const admin = `probe-admin-${suffix}`;
    const grantor = `probe-grantor-${suffix}`;
    const targets = [ANCHOR_TRANSITION_ROLE, ANCHOR_OPERATOR_ROLE];
    // Every role a cleanup step touches; the administrator needs ADMIN OPTION on each.
    const adminRoles = [
      OWNER_ROLE,
      ROUTING_LOCK_ROLE,
      DEK_REWRAP_ROLE,
      ANCHOR_CONFIRM_ROLE,
      ...targets,
    ];
    const options = { allowScratchSchemaCreates: true, database: name };
    const anchorCleanupId = "membership:cleanup-anchor-self-set-memberships";
    try {
      await provisionDatabasePhase1(pool, { allowScratchSchemaCreates: true });
      await applyMigrations(pool);
      await provisionDatabasePhase2(pool, { allowScratchSchemaCreates: true });

      const usesTemporaryGrant = (step: { sql: string }) =>
        step.sql.includes("ponte_membership_snapshot");
      const phase1Steps = provisioningPlanPhase1(options).filter(usesTemporaryGrant);
      const phase2Steps = provisioningPlanPhase2(options).filter(usesTemporaryGrant);
      const anchorCleanup = provisioningPlanPhase2(options).find(
        (step) => step.id === anchorCleanupId,
      );
      assert.equal(phase1Steps.length, 1, "Phase 1 must have one temporary-grant step");
      assert.ok(phase2Steps.length > 0, "Phase 2 must have owner-context steps");
      assert.ok(anchorCleanup, "Phase 2 must include the anchor cleanup step");

      const scenarios = [
        // The self-grant makes the quoted name both member and grantor.
        { label: "non-superuser", attributes: "NOSUPERUSER CREATEROLE", injectAs: admin },
        // A superuser's temporary grant updates its existing ADMIN row, which
        // exercises the restore path; its anchor rows come from another role.
        { label: "superuser", attributes: "SUPERUSER", injectAs: grantor },
      ];
      const cleanupSteps = [...phase1Steps, ...phase2Steps, anchorCleanup];
      for (const scenario of scenarios) {
        for (const step of cleanupSteps) {
          const context: string = `${scenario.label}, ${step.id}`;
          const client = await pool.connect();
          try {
            await client.query("BEGIN");
            await client.query(
              `CREATE ROLE ${quoteRole(admin)} LOGIN ${scenario.attributes}`,
            );
            await client.query(`CREATE ROLE ${quoteRole(grantor)} NOLOGIN`);
            await client.query(
              `GRANT TEMPORARY ON DATABASE ${name} TO ${quoteRole(admin)}`,
            );
            for (const role of adminRoles) {
              await client.query(
                `GRANT ${role} TO ${quoteRole(admin)} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`,
              );
            }
            for (const target of targets) {
              await client.query(
                `GRANT ${target} TO ${quoteRole(grantor)} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`,
              );
            }
            const memberships = async () =>
              (
                await client.query(
                  `SELECT r.rolname AS role_name, g.rolname AS grantor_name,
                          am.admin_option, am.inherit_option, am.set_option
                     FROM pg_auth_members am
                     JOIN pg_roles r ON r.oid = am.roleid
                     JOIN pg_roles m ON m.oid = am.member
                     JOIN pg_roles g ON g.oid = am.grantor
                    WHERE m.rolname = $1
                    ORDER BY role_name, grantor_name`,
                  [admin],
                )
              ).rows;
            const expected = await memberships();
            assert.equal(expected.length, adminRoles.length, `${context}: ADMIN-only rows must exist`);

            if (step.id === anchorCleanupId) {
              await client.query(
                `SET LOCAL SESSION AUTHORIZATION ${quoteRole(scenario.injectAs)}`,
              );
              for (const target of targets) {
                await client.query(
                  `GRANT ${target} TO ${quoteRole(admin)} WITH INHERIT TRUE, SET TRUE, ADMIN FALSE`,
                );
              }
              const injected = (await memberships()).filter((row) => row.set_option);
              assert.deepEqual(
                injected.map((row) => [row.role_name, row.grantor_name]),
                [...targets].sort().map((target) => [target, scenario.injectAs]),
                `${context}: stale rows must be recorded under the quoted grantor`,
              );
            }

            await client.query(`SET LOCAL SESSION AUTHORIZATION ${quoteRole(admin)}`);
            await client.query(step.sql);
            assert.deepEqual(
              await memberships(),
              expected,
              `${context}: cleanup must leave exactly the original ADMIN-only rows`,
            );
          } finally {
            await client.query("ROLLBACK").catch(() => {});
            client.release();
          }
        }
      }

      const leftovers = await superuser(
        pool,
        "SELECT 1 FROM pg_roles WHERE rolname = ANY($1::text[])",
        [[admin, grantor]],
      );
      assert.equal(leftovers.rowCount, 0, "rollback must remove the test roles");
    } finally {
      await pool.end().catch(() => {});
      await dropDatabase(name);
    }
  });

  test("Phase 2 grants the exact anchor ACL matrix and repairs drift in both directions", async () => {
    const { name, pool } = await freshDatabase("phase2");
    try {
      await provisionDatabasePhase1(pool, { allowScratchSchemaCreates: true });
      await applyMigrations(pool);
      const report = await provisionDatabasePhase2(pool, {
        allowScratchSchemaCreates: true,
      });
      assert.ok(
        report.stepsApplied.includes("verify:anchor-submission-acl-and-roles"),
        "the anchor verify step must have run",
      );

      const assertMatrix = async () => {
        const rows = await anchorFunctionRows(pool);
        assert.equal(rows.length, 10);
        for (const row of rows) {
          assert.equal(row.publicExec, false, `${row.proname} PUBLIC EXECUTE`);
          assert.equal(row.appExec, false, `${row.proname} app EXECUTE`);
        }
        for (const fn of ANCHOR_OPERATOR_FUNCTIONS) {
          const row = rows.find((entry) => entry.proname === fn.name)!;
          assert.equal(row.operatorExec, true, `${fn.name} operator EXECUTE`);
          assert.equal(row.ownerExec, false, `${fn.name} owner direct EXECUTE`);
        }
        const clear = rows.find(
          (entry) => entry.proname === ANCHOR_CLEAR_FUNCTION.name,
        )!;
        assert.equal(clear.operatorExec, false, "operator must not EXECUTE clear");
        assert.equal(clear.ownerExec, true, "owner must EXECUTE clear");
        const fingerprint = rows.find(
          (entry) => entry.proname === ANCHOR_FINGERPRINT_FUNCTION.name,
        )!;
        assert.equal(
          fingerprint.operatorExec,
          false,
          "operator must not EXECUTE the fingerprint helper",
        );
        assert.equal(fingerprint.ownerExec, true, "owner EXECUTE fingerprint");

        // Exact ACL grantee sets (ownership is implicit, not an ACL row).
        const acl = await superuser(
          pool,
          `SELECT p.proname,
                  a.grantee::regrole::text AS grantee,
                  a.is_grantable
             FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace,
                  LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
            WHERE n.nspname = $1
              AND a.privilege_type = 'EXECUTE'
              AND p.proname = ANY($2::text[])
            ORDER BY p.proname`,
          [
            PONTE_SCHEMA,
            [
              ...ANCHOR_OPERATOR_FUNCTIONS.map((fn) => fn.name),
              ANCHOR_CLEAR_FUNCTION.name,
              ANCHOR_FINGERPRINT_FUNCTION.name,
            ],
          ],
        );
        const byName = new Map<string, { grantee: string; is_grantable: boolean }[]>();
        for (const entry of acl.rows as {
          proname: string; grantee: string; is_grantable: boolean;
        }[]) {
          const list = byName.get(entry.proname) ?? [];
          list.push({ grantee: entry.grantee, is_grantable: entry.is_grantable });
          byName.set(entry.proname, list);
        }
        // The ownership transfer materialises an owner entry for the
        // transition role; each function then carries exactly one additional
        // granted entry — the operator for the six, ponte_owner for the
        // destructive function and the fingerprint helper — never grantable.
        const granteesOf = (name: string) =>
          (byName.get(name) ?? [])
            .map((entry) => entry.grantee)
            .sort()
            .join(",");
        for (const fn of ANCHOR_OPERATOR_FUNCTIONS) {
          const entries = byName.get(fn.name) ?? [];
          assert.equal(entries.length, 2, `${fn.name} must have two ACL entries`);
          assert.equal(
            granteesOf(fn.name),
            [ANCHOR_OPERATOR_ROLE, ANCHOR_TRANSITION_ROLE].sort().join(","),
            `${fn.name} grantees`,
          );
          assert.ok(
            entries.every((entry) => !entry.is_grantable),
            `${fn.name} entries must not be grantable`,
          );
        }
        const clearEntries = byName.get(ANCHOR_CLEAR_FUNCTION.name) ?? [];
        assert.equal(clearEntries.length, 2, "clear fn must have two ACL entries");
        assert.equal(
          granteesOf(ANCHOR_CLEAR_FUNCTION.name),
          [ANCHOR_TRANSITION_ROLE, OWNER_ROLE].sort().join(","),
          "clear fn grantees: transition owner entry + ponte_owner only",
        );
        assert.ok(clearEntries.every((entry) => !entry.is_grantable));
        const fpEntries = byName.get(ANCHOR_FINGERPRINT_FUNCTION.name) ?? [];
        assert.equal(fpEntries.length, 2, "fingerprint must have two ACL entries");
        assert.equal(
          granteesOf(ANCHOR_FINGERPRINT_FUNCTION.name),
          [ANCHOR_TRANSITION_ROLE, OWNER_ROLE].sort().join(","),
          "fingerprint grantees: transition owner entry + ponte_owner only",
        );
        assert.ok(fpEntries.every((entry) => !entry.is_grantable));

        // Approval-table matrix.
        const clearance = await superuser(
          pool,
          `SELECT (SELECT bool_and(has_column_privilege('${ANCHOR_TRANSITION_ROLE}', 'anchor_artifact_clearance', col, 'SELECT')) FROM unnest($1::text[]) AS col) AS sel,
                  (SELECT bool_and(has_column_privilege('${ANCHOR_TRANSITION_ROLE}', 'anchor_artifact_clearance', col, 'INSERT')) FROM unnest($2::text[]) AS col) AS ins,
                  has_column_privilege('${ANCHOR_TRANSITION_ROLE}', 'anchor_artifact_clearance', 'consumed_at', 'UPDATE') AS upd,
                  has_column_privilege('${ANCHOR_TRANSITION_ROLE}', 'anchor_artifact_clearance', 'clearance_note', 'UPDATE') AS bad_upd,
                  has_table_privilege('${ANCHOR_TRANSITION_ROLE}', 'anchor_artifact_clearance', 'DELETE') AS del,
                  has_table_privilege('${ANCHOR_OPERATOR_ROLE}', 'anchor_artifact_clearance', 'SELECT') AS op_sel,
                  has_table_privilege('${APP_ROLE}', 'anchor_artifact_clearance', 'SELECT') AS app_sel,
                  has_table_privilege('${APP_LOGIN_ROLE}', 'anchor_artifact_clearance', 'INSERT') AS app_login_ins,
                  has_table_privilege('${REWRAP_OPERATOR_ROLE}', 'anchor_artifact_clearance', 'SELECT') AS rewrap_sel`,
          [[...ANCHOR_CLEARANCE_SELECT_COLUMNS], [...ANCHOR_CLEARANCE_INSERT_COLUMNS]],
        );
        const c = clearance.rows[0] as Record<string, boolean>;
        assert.equal(c.sel, true, "transition SELECT");
        assert.equal(c.ins, true, "transition INSERT");
        assert.equal(c.upd, true, "transition UPDATE (consumed_at)");
        assert.equal(c.bad_upd, false, "transition UPDATE beyond consumed_at");
        assert.equal(c.del, false, "transition DELETE");
        assert.equal(c.op_sel, false, "operator approval SELECT");
        assert.equal(c.app_sel, false, "app approval SELECT");
        assert.equal(c.app_login_ins, false, "app-login approval INSERT");
        assert.equal(c.rewrap_sel, false, "rewrap operator approval SELECT");

        // Operator lifecycle projections: SELECT-only.
        const operatorSurfaces = await superuser(
          pool,
          `SELECT (SELECT bool_and(has_column_privilege('${ANCHOR_OPERATOR_ROLE}', 'route_decision_evidence', col, 'SELECT')) FROM unnest($1::text[]) AS col) AS ev_sel,
                  (SELECT bool_and(has_column_privilege('${ANCHOR_OPERATOR_ROLE}', 'evidence_outbox', col, 'SELECT')) FROM unnest($2::text[]) AS col) AS ob_sel,
                  has_table_privilege('${ANCHOR_OPERATOR_ROLE}', 'evidence_outbox', 'UPDATE') AS ob_upd,
                  has_table_privilege('${ANCHOR_OPERATOR_ROLE}', 'evidence_outbox', 'INSERT') AS ob_ins,
                  has_table_privilege('${ANCHOR_OPERATOR_ROLE}', 'evidence_outbox', 'DELETE') AS ob_del,
                  has_table_privilege('${ANCHOR_OPERATOR_ROLE}', 'route_decision_evidence', 'UPDATE') AS ev_upd,
                  has_column_privilege('${ANCHOR_TRANSITION_ROLE}', 'evidence_outbox', 'confirmed_at', 'UPDATE') AS tr_confirmed_upd,
                  has_column_privilege('${ANCHOR_TRANSITION_ROLE}', 'evidence_outbox', 'submission_state', 'UPDATE') AS tr_state_upd,
                  has_table_privilege('${ANCHOR_TRANSITION_ROLE}', 'evidence_outbox', 'DELETE') AS tr_del`,
          [[...ANCHOR_OPERATOR_EVIDENCE_COLUMNS], [...ANCHOR_OPERATOR_OUTBOX_COLUMNS]],
        );
        const o = operatorSurfaces.rows[0] as Record<string, boolean>;
        assert.equal(o.ev_sel, true, "operator evidence SELECT");
        assert.equal(o.ob_sel, true, "operator outbox SELECT");
        assert.equal(o.ob_upd, false, "operator outbox UPDATE");
        assert.equal(o.ob_ins, false, "operator outbox INSERT");
        assert.equal(o.ob_del, false, "operator outbox DELETE");
        assert.equal(o.ev_upd, false, "operator evidence UPDATE");
        assert.equal(o.tr_confirmed_upd, false, "transition confirmed_at UPDATE");
        assert.equal(o.tr_state_upd, true, "transition submission_state UPDATE");
        assert.equal(o.tr_del, false, "transition outbox DELETE");

        // Reachability walls.
        const reach = await superuser(
          pool,
          `SELECT pg_has_role('${APP_ROLE}', '${ANCHOR_OPERATOR_ROLE}', 'SET') AS app_op_set,
                  pg_has_role('${APP_ROLE}', '${ANCHOR_TRANSITION_ROLE}', 'SET') AS app_tr_set,
                  pg_has_role('${APP_ROLE}', '${ANCHOR_OPERATOR_ROLE}', 'USAGE') AS app_op_inh,
                  pg_has_role('${APP_LOGIN_ROLE}', '${ANCHOR_TRANSITION_ROLE}', 'SET') AS login_tr_set,
                  pg_has_role('${APP_LOGIN_ROLE}', '${ANCHOR_OPERATOR_ROLE}', 'USAGE') AS login_op_inh,
                  has_schema_privilege('${ANCHOR_OPERATOR_ROLE}', '${PONTE_SCHEMA}', 'USAGE') AS op_usage,
                  has_schema_privilege('${ANCHOR_OPERATOR_ROLE}', '${PONTE_SCHEMA}', 'CREATE') AS op_create`,
        );
        const r = reach.rows[0] as Record<string, boolean>;
        assert.equal(r.app_op_set, false, "app SET ROLE operator");
        assert.equal(r.app_tr_set, false, "app SET ROLE transition");
        assert.equal(r.app_op_inh, false, "app inherits operator");
        assert.equal(r.login_tr_set, false, "app-login SET ROLE transition");
        assert.equal(r.login_op_inh, false, "app-login inherits operator");
        assert.equal(r.op_usage, true, "operator schema USAGE");
        assert.equal(r.op_create, false, "operator schema CREATE");
      };

      await assertMatrix();

      // Drift direction 1: an approved grant disappears — Phase 2 repairs it.
      const six = ANCHOR_OPERATOR_FUNCTIONS[0];
      await superuser(
        pool,
        `REVOKE EXECUTE ON FUNCTION ${PONTE_SCHEMA}.${six.name}(${six.args}) FROM ${ANCHOR_OPERATOR_ROLE}`,
      );
      const afterRevoke = await superuser(
        pool,
        `SELECT has_function_privilege('${ANCHOR_OPERATOR_ROLE}', $1, 'EXECUTE') AS ok`,
        [`${PONTE_SCHEMA}.${six.name}(${identityTypesOnly(six.args)})`],
      );
      assert.equal(
        (afterRevoke.rows[0] as { ok: boolean }).ok,
        false,
        "drift revoke must take effect first",
      );
      await provisionDatabasePhase2(pool, { allowScratchSchemaCreates: true });
      const afterRepair = await superuser(
        pool,
        `SELECT has_function_privilege('${ANCHOR_OPERATOR_ROLE}', $1, 'EXECUTE') AS ok`,
        [`${PONTE_SCHEMA}.${six.name}(${identityTypesOnly(six.args)})`],
      );
      assert.equal(
        (afterRepair.rows[0] as { ok: boolean }).ok,
        true,
        "Phase 2 must re-grant the operator function",
      );

      // Drift direction 2: the destructive function is wrongly granted to
      // the operator — Phase 2 revokes it again.
      await superuser(
        pool,
        `GRANT EXECUTE ON FUNCTION ${PONTE_SCHEMA}.${ANCHOR_CLEAR_FUNCTION.name}(${ANCHOR_CLEAR_FUNCTION.args}) TO ${ANCHOR_OPERATOR_ROLE}`,
      );
      const poisoned = await superuser(
        pool,
        `SELECT has_function_privilege('${ANCHOR_OPERATOR_ROLE}', $1, 'EXECUTE') AS ok`,
        [`${PONTE_SCHEMA}.${ANCHOR_CLEAR_FUNCTION.name}(${identityTypesOnly(ANCHOR_CLEAR_FUNCTION.args)})`],
      );
      assert.equal((poisoned.rows[0] as { ok: boolean }).ok, true);
      await provisionDatabasePhase2(pool, { allowScratchSchemaCreates: true });
      const repaired = await superuser(
        pool,
        `SELECT has_function_privilege('${ANCHOR_OPERATOR_ROLE}', $1, 'EXECUTE') AS ok`,
        [`${PONTE_SCHEMA}.${ANCHOR_CLEAR_FUNCTION.name}(${identityTypesOnly(ANCHOR_CLEAR_FUNCTION.args)})`],
      );
      assert.equal(
        (repaired.rows[0] as { ok: boolean }).ok,
        false,
        "Phase 2 must revoke the destructive function from the operator",
      );

      // Full matrix still holds after both repairs.
      await assertMatrix();

      // Repeated Phase 2 is idempotent (same step list).
      const again = await provisionDatabasePhase2(pool, {
        allowScratchSchemaCreates: true,
      });
      assert.deepEqual(again.stepsApplied, report.stepsApplied);

      // Both migration-017 trigger functions are in the revoked-PUBLIC
      // trigger list, and PUBLIC EXECUTE stays revoked after Phase 2.
      assert.ok(
        TRIGGER_FUNCTIONS.includes("enforce_evidence_outbox_transition()"),
        "the transition trigger must be covered by TRIGGER_FUNCTIONS",
      );
      assert.ok(
        TRIGGER_FUNCTIONS.includes("enforce_anchor_artifact_clearance_immutable()"),
        "the clearance guard trigger must be covered by TRIGGER_FUNCTIONS",
      );
      const triggerPublic = await superuser(
        pool,
        `SELECT has_function_privilege('public', $1, 'EXECUTE') AS ok`,
        [`${PONTE_SCHEMA}.enforce_evidence_outbox_transition()`],
      );
      assert.equal(
        (triggerPublic.rows[0] as { ok: boolean }).ok,
        false,
        "trigger function PUBLIC EXECUTE must be revoked",
      );
      const guardPublic = await superuser(
        pool,
        `SELECT has_function_privilege('public', $1, 'EXECUTE') AS ok`,
        [`${PONTE_SCHEMA}.enforce_anchor_artifact_clearance_immutable()`],
      );
      assert.equal(
        (guardPublic.rows[0] as { ok: boolean }).ok,
        false,
        "clearance guard PUBLIC EXECUTE must stay revoked after Phase 2",
      );
    } finally {
      await pool.end().catch(() => {});
      await dropDatabase(name);
    }
  });
});
