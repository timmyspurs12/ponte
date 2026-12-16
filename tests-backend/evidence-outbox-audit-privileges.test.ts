/**
 * PR-E1 — independent catalogue verification of the audit privilege surface
 * (provisioning item): role attributes, membership + SET ROLE options,
 * schema/database CREATE-TEMP denial, the exact audit column-INSERT grants,
 * function EXECUTE ACLs and ownership, trigger definitions, search-path and
 * volatility pinning, and default ACLs.
 *
 * These assertions read the catalogue directly (via the administrative
 * identity, which is non-superuser and has no elevated grants of its own), so
 * they do not reuse the provisioning report's own queries: an independent
 * check must not share code with the thing it checks.
 *
 * Approved surface under test (migration 019 + Phase 2):
 *
 *   - `evidence_outbox_audit` is owned by `ponte_owner`, holds no
 *     table-level privilege for anyone, and grants column-scoped INSERT to
 *     exactly the four writer identities — the application login among them,
 *     because it is a legitimate writer that must hold the audit INSERT
 *     grant for sealing (its capture trigger runs under that identity);
 *   - the digest helper's EXECUTE ACL is exactly owner + `ponte_app` +
 *     `ponte_anchor_transition` + `ponte_anchor_confirm` (the application
 *     session inherits through the group — direct function grants on the
 *     login remain drift);
 *   - PUBLIC holds nothing; no runtime role gained CREATE, TEMP or an
 *     additional SET ROLE capability from the audit work.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client, type PoolClient } from "pg";
import { fixtureScopeAvailable } from "./helpers/fixtures";
import { testDatabaseIdentities } from "./helpers/database-identities";
import { safePool } from "./helpers/safe-pool";
import {
  assertDisposableBootstrapTarget,
  assertDisposableTestAdminTarget,
  guardedBootstrapPool,
  guardedTestAdminClient,
  TEST_ADMIN_ROLE,
  verifyDisposableBootstrapServer,
} from "./helpers/bootstrap-target";
import { provisionDatabasePhase2 } from "../src/server/database-provisioning";

const provisioned =
  fixtureScopeAvailable() && process.env.PONTE_TEST_APP_IDENTITY === "1";

const { adminUrl } = testDatabaseIdentities();

/** The nine columns the capture trigger supplies explicitly. */
const AUDIT_COLS = [
  "evidence_id",
  "operation",
  "session_user_name",
  "current_user_name",
  "trigger_depth",
  "before_state",
  "after_state",
  "before_digest",
  "after_digest",
];

const WRITERS = [
  "ponte_app_login",
  "ponte_anchor_transition",
  "ponte_anchor_confirm",
  "ponte_owner",
] as const;

const NON_WRITERS = [
  "ponte_app",
  "ponte_anchor_operator",
  "ponte_anchor_confirmer",
  "ponte_rewrap_operator",
  "ponte_migrator",
  "ponte_routing_lock",
  "ponte_dek_rewrap",
] as const;

const MANAGED_ROLES = [
  "ponte_owner",
  "ponte_app",
  "ponte_app_login",
  "ponte_migrator",
  "ponte_rewrap_operator",
  "ponte_routing_lock",
  "ponte_dek_rewrap",
  "ponte_anchor_transition",
  "ponte_anchor_operator",
  "ponte_anchor_confirm",
  "ponte_anchor_confirmer",
] as const;

const LOGIN_ROLES = [
  "ponte_app_login",
  "ponte_migrator",
  "ponte_rewrap_operator",
  "ponte_anchor_operator",
  "ponte_anchor_confirmer",
] as const;

const NOLOGIN_ROLES = [
  "ponte_owner",
  "ponte_app",
  "ponte_routing_lock",
  "ponte_dek_rewrap",
  "ponte_anchor_transition",
  "ponte_anchor_confirm",
] as const;

/**
 * Independent test-admin target policy for `PONTE_TEST_ADMIN_DATABASE_URL`.
 *
 * The expected identity is the explicit {@link TEST_ADMIN_ROLE} literal —
 * never a role derived from the same environment-provided URL being
 * checked — and the target gate accepts only the documented endpoints
 * (CI: main service `ponte_test` on 5432 under the CI markers; local-dev:
 * `ponte` on 54329 under the development markers), rejecting host/port
 * query overrides, multi-host URLs and socket paths before any client
 * exists. This URL is never routed through the bootstrap-role guard, and
 * the bootstrap URL is never routed through this one.
 */
async function verifyAdminServer(client: Client): Promise<void> {
  if (!adminUrl) {
    throw new Error("PONTE_TEST_ADMIN_DATABASE_URL is required");
  }
  await verifyDisposableBootstrapServer(adminUrl, (sql) => client.query(sql), {
    expectedRole: TEST_ADMIN_ROLE,
  });
}

async function withAdmin<T>(run: (db: Client) => Promise<T>): Promise<T> {
  if (!adminUrl) {
    throw new Error("PONTE_TEST_ADMIN_DATABASE_URL is required");
  }
  // The independent test-admin profile gate runs before any client exists —
  // an unapproved endpoint is refused before the factory, hence before any
  // mutation. (Deliberately NOT assertDisposableBootstrapTarget: that gate
  // is bound to the bootstrap role by design.)
  assertDisposableTestAdminTarget(adminUrl);
  const client = guardedTestAdminClient(adminUrl);
  await client.connect();
  try {
    // Verify the server identity immediately before the caller's mutations
    // (ALTER TABLE TRIGGER, GRANT/REVOKE, elevated SET ROLE sessions).
    await verifyAdminServer(client);
    return await run(client);
  } finally {
    await client.end().catch(() => {});
  }
}

async function one<T extends Record<string, unknown>>(
  db: Client | PoolClient,
  sql: string,
  values: unknown[] = [],
): Promise<T> {
  const result = await db.query<T>(sql, values as never[]);
  assert.equal(result.rows.length, 1, `expected one row from: ${sql}`);
  return result.rows[0];
}

/**
 * Extract the committed migration019 verification block (the file holds
 * exactly one DO block; the function bodies are $function$-delimited).
 */
function loadMigrationVerify(): string {
  const migration019 = readFileSync(
    new URL("../migrations/019_evidence_outbox_audit.sql", import.meta.url),
    "utf8",
  );
  const verifyDo = migration019.match(/DO \$\$[\s\S]*?\$\$;/)?.[0];
  assert.ok(verifyDo, "migration019 verification block must be extractable");
  return verifyDo;
}

/**
 * The complete column ACL entry set for one grantee on the audit table,
 * encoded per entry as `attname:privilege_type:is_grantable`.
 */
async function auditColumnAclSet(
  db: Client | PoolClient,
  role: string,
): Promise<string | null> {
  const { actualSet } = await one<{ actualSet: string | null }>(
    db,
    `SELECT string_agg(att.attname || ':' || acl.privilege_type || ':'
                             || acl.is_grantable::text,
                      ',' ORDER BY att.attname, acl.privilege_type,
                                   acl.is_grantable) AS "actualSet"
       FROM pg_attribute att
       JOIN pg_class c ON c.oid = att.attrelid,
       LATERAL aclexplode(att.attacl) acl
      WHERE c.oid = 'evidence_outbox_audit'::regclass
        AND acl.grantee = to_regrole($1::text)`,
    [role],
  );
  return actualSet;
}

describe("audit privileges (independent catalogue checks)", { skip: !provisioned }, () => {
  test("managed role attributes: hardened, exact LOGIN/NOLOGIN split", async () => {
    await withAdmin(async (db) => {
      const { rows } = await db.query<{
        rolname: string;
        rolsuper: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolreplication: boolean;
        rolbypassrls: boolean;
        rolcanlogin: boolean;
      }>(
        `SELECT rolname, rolsuper, rolcreatedb, rolcreaterole,
                rolreplication, rolbypassrls, rolcanlogin
           FROM pg_roles
          WHERE rolname = ANY($1)`,
        [[...MANAGED_ROLES]],
      );
      assert.equal(
        rows.length,
        MANAGED_ROLES.length,
        `every managed role must exist (found ${rows
          .map((r) => r.rolname)
          .sort()
          .join(", ")})`,
      );
      for (const row of rows) {
        assert.equal(row.rolsuper, false, `${row.rolname} must not be superuser`);
        assert.equal(row.rolcreatedb, false, `${row.rolname} must not create databases`);
        assert.equal(row.rolcreaterole, false, `${row.rolname} must not create roles`);
        assert.equal(row.rolreplication, false, `${row.rolname} must not replicate`);
        assert.equal(row.rolbypassrls, false, `${row.rolname} must not bypass RLS`);
      }
      for (const role of LOGIN_ROLES) {
        const row = rows.find((r) => r.rolname === role);
        assert.ok(row, `${role} must exist`);
        assert.equal(row.rolcanlogin, true, `${role} must be LOGIN`);
      }
      for (const role of NOLOGIN_ROLES) {
        const row = rows.find((r) => r.rolname === role);
        assert.ok(row, `${role} must exist`);
        assert.equal(row.rolcanlogin, false, `${role} must be NOLOGIN`);
      }
      // Measured NOINHERIT set, derived from the Phase 1 `alter-role:*`
      // steps in database-provisioning (owner, app, and the anchor roles all
      // get explicit NOINHERIT): seven roles including `ponte_app`. The
      // remaining four managed roles (app_login, migrator, routing_lock,
      // dek_rewrap) keep the INHERIT default and are asserted below.
      const noinherit = [
        "ponte_owner",
        "ponte_app",
        "ponte_anchor_transition",
        "ponte_anchor_operator",
        "ponte_anchor_confirm",
        "ponte_anchor_confirmer",
        "ponte_rewrap_operator",
      ];
      for (const role of noinherit) {
        const { rolinherit } = await one<{ rolinherit: boolean }>(
          db,
          "SELECT rolinherit FROM pg_roles WHERE rolname = $1",
          [role],
        );
        assert.equal(rolinherit, false, `${role} must be NOINHERIT`);
      }
      for (const role of [
        "ponte_app_login",
        "ponte_migrator",
        "ponte_routing_lock",
        "ponte_dek_rewrap",
      ]) {
        const { rolinherit } = await one<{ rolinherit: boolean }>(
          db,
          "SELECT rolinherit FROM pg_roles WHERE rolname = $1",
          [role],
        );
        assert.equal(rolinherit, true, `${role} must be INHERIT`);
      }
    });
  });

  test("membership graph: the six approved rows with exact options, and SET ROLE walls", async () => {
    await withAdmin(async (db) => {
      const { rows } = await db.query<{
        member: string;
        granted_role: string;
        inherit_option: boolean;
        set_option: boolean;
        admin_option: boolean;
      }>(
        `SELECT m.rolname AS member, g.rolname AS granted_role,
                am.inherit_option, am.set_option, am.admin_option
           FROM pg_auth_members am
           JOIN pg_roles m ON m.oid = am.member
           JOIN pg_roles g ON g.oid = am.roleid
          WHERE m.rolname = ANY($1) OR g.rolname = ANY($1)`,
        [[...MANAGED_ROLES]],
      );
      const key = (r: { member: string; granted_role: string }) =>
        `${r.member}->${r.granted_role}`;
      const expected: Array<{
        member: string;
        granted_role: string;
        inherit_option: boolean;
        set_option: boolean;
      }> = [
        { member: "ponte_app_login", granted_role: "ponte_app", inherit_option: true, set_option: false },
        { member: "ponte_migrator", granted_role: "ponte_owner", inherit_option: false, set_option: true },
        { member: "ponte_owner", granted_role: "ponte_anchor_confirm", inherit_option: false, set_option: true },
        { member: "ponte_owner", granted_role: "ponte_anchor_operator", inherit_option: false, set_option: true },
        { member: "ponte_owner", granted_role: "ponte_anchor_transition", inherit_option: false, set_option: true },
        { member: "ponte_owner", granted_role: "ponte_routing_lock", inherit_option: false, set_option: true },
      ];
      for (const want of expected) {
        const found = rows.find(
          (r) => key(r) === `${want.member}->${want.granted_role}`,
        );
        assert.ok(
          found,
          `membership ${want.member}->${want.granted_role} must exist`,
        );
        assert.equal(found.inherit_option, want.inherit_option, `${key(want)} inherit`);
        assert.equal(found.set_option, want.set_option, `${key(want)} set`);
        assert.equal(found.admin_option, false, `${key(want)} admin`);
      }
      // No membership may hand the application identities SET or USAGE reach
      // into any privileged identity (the measured D1 walls).
      const walls: Array<[string, string]> = [
        ["ponte_app", "ponte_owner"],
        ["ponte_app", "ponte_anchor_transition"],
        ["ponte_app", "ponte_anchor_confirm"],
        ["ponte_app", "ponte_anchor_operator"],
        ["ponte_app_login", "ponte_owner"],
        ["ponte_app_login", "ponte_anchor_transition"],
        ["ponte_app_login", "ponte_anchor_confirm"],
        ["ponte_app_login", "ponte_anchor_operator"],
        ["ponte_anchor_confirmer", "ponte_owner"],
        ["ponte_anchor_confirmer", "ponte_anchor_transition"],
        ["ponte_anchor_confirmer", "ponte_anchor_confirm"],
        ["ponte_anchor_operator", "ponte_anchor_confirm"],
        ["ponte_anchor_operator", "ponte_owner"],
        ["ponte_anchor_transition", "ponte_anchor_confirm"],
      ];
      for (const [from, to] of walls) {
        for (const mode of ["SET", "USAGE"] as const) {
          const { reachable } = await one<{ reachable: boolean }>(
            db,
            "SELECT pg_has_role($1::name, $2::name, $3::text) AS reachable",
            [from, to, mode],
          );
          assert.equal(
            reachable,
            false,
            `${from} must not reach ${to} with ${mode}`,
          );
        }
      }
      // The administrative path stays intact: migrator -> owner -> anchors.
      for (const [from, to] of [
        ["ponte_migrator", "ponte_owner"],
        ["ponte_owner", "ponte_anchor_transition"],
        ["ponte_owner", "ponte_anchor_operator"],
        ["ponte_owner", "ponte_anchor_confirm"],
        ["ponte_owner", "ponte_routing_lock"],
      ] as const) {
        const { reachable } = await one<{ reachable: boolean }>(
          db,
          "SELECT pg_has_role($1::name, $2::name, 'SET') AS reachable",
          [from, to],
        );
        assert.equal(reachable, true, `${from} must SET ROLE to ${to}`);
      }
    });
  });

  test("schema and database: CREATE/TEMP denied for every runtime identity", async () => {
    await withAdmin(async (db) => {
      const runtime = [
        "ponte_app",
        "ponte_app_login",
        "ponte_migrator",
        "ponte_rewrap_operator",
        "ponte_anchor_transition",
        "ponte_anchor_operator",
        "ponte_anchor_confirm",
        "ponte_anchor_confirmer",
      ];
      for (const role of runtime) {
        const { usage, create } = await one<{ usage: boolean; create: boolean }>(
          db,
          `SELECT has_schema_privilege($1::name, 'public', 'USAGE') AS usage,
                  has_schema_privilege($1::name, 'public', 'CREATE') AS create`,
          [role],
        );
        assert.equal(usage, true, `${role} needs schema USAGE`);
        assert.equal(create, false, `${role} must not hold schema CREATE`);
        const { canCreate, canTemp } = await one<{
          canCreate: boolean;
          canTemp: boolean;
        }>(
          db,
          `SELECT has_database_privilege($1::name, current_database(), 'CREATE') AS "canCreate",
                  has_database_privilege($1::name, current_database(), 'TEMP') AS "canTemp"`,
          [role],
        );
        assert.equal(canCreate, false, `${role} must not hold database CREATE`);
        assert.equal(canTemp, false, `${role} must not hold database TEMP`);
      }
      // TEMP is denied for EVERY managed role — including the owner (the
      // measured matrix: only the bootstrap superuser may create temp
      // objects). This is the writer-with-CREATE residual's precondition.
      for (const role of MANAGED_ROLES) {
        const { canTemp } = await one<{ canTemp: boolean }>(
          db,
          `SELECT has_database_privilege($1::name, current_database(), 'TEMP') AS "canTemp"`,
          [role],
        );
        assert.equal(canTemp, false, `${role} must not hold database TEMP`);
      }
    });
  });

  test("audit table: exact column-INSERT grants to the four writers, nothing else", async () => {
    await withAdmin(async (db) => {
      const { owner } = await one<{ owner: string }>(
        db,
        `SELECT c.relowner::regrole::text AS owner
           FROM pg_class c
          WHERE c.oid = 'evidence_outbox_audit'::regclass`,
      );
      assert.equal(owner, "ponte_owner", "the audit table must be owner-owned");

      for (const role of WRITERS) {
        for (const col of AUDIT_COLS) {
          const { insert } = await one<{ insert: boolean }>(
            db,
            `SELECT has_column_privilege($1::name, 'evidence_outbox_audit'::regclass, $2::text, 'INSERT') AS insert`,
            [role, col],
          );
          assert.equal(insert, true, `${role} must hold INSERT on ${col}`);
        }
      }
      // The three runtime writers: the COMPLETE column-grant set must equal
      // the approved nine-column INSERT set with NO grant option —
      // presence-only checks would allow extra column grants (such as the
      // retired `captured_at` grant) or a leaked grant option.
      const expectedRuntimeSet = [...AUDIT_COLS]
        .sort()
        .map((c) => `${c}:INSERT:false`)
        .join(",");
      for (const role of WRITERS.filter((r) => r !== "ponte_owner")) {
        const actualSet = await auditColumnAclSet(db, role);
        assert.equal(
          actualSet,
          expectedRuntimeSet,
          `${role}'s complete audit column ACL must be exactly the approved non-grantable INSERT set`,
        );
      }
      // ponte_owner is handled separately: its EXPLICIT column grants must
      // be exactly the approved nine INSERT entries — inherent ownership
      // capabilities are not ordinary runtime grants, so grantability is
      // not asserted for the owner here.
      const { ownerSet } = await one<{ ownerSet: string | null }>(
        db,
        `SELECT string_agg(att.attname || ':' || acl.privilege_type,
                             ',' ORDER BY att.attname, acl.privilege_type)
                    AS "ownerSet"
             FROM pg_attribute att
             JOIN pg_class c ON c.oid = att.attrelid,
             LATERAL aclexplode(att.attacl) acl
            WHERE c.oid = 'evidence_outbox_audit'::regclass
              AND acl.grantee = to_regrole('ponte_owner')`,
      );
      const expectedOwnerSet = [...AUDIT_COLS]
        .sort()
        .map((c) => `${c}:INSERT`)
        .join(",");
      assert.equal(
        ownerSet,
        expectedOwnerSet,
        "ponte_owner's explicit audit column ACL must be exactly the approved INSERT set",
      );
      // The three column-grant writers hold INSERT and nothing more.
      for (const role of WRITERS.filter((r) => r !== "ponte_owner")) {
        for (const col of AUDIT_COLS) {
          for (const priv of ["SELECT", "UPDATE", "REFERENCES"] as const) {
            const { has } = await one<{ has: boolean }>(
              db,
              `SELECT has_column_privilege($1::name, 'evidence_outbox_audit'::regclass, $2::text, $3::text) AS has`,
              [role, col, priv],
            );
            assert.equal(
              has,
              false,
              `${role} must not hold ${priv} on ${col}`,
            );
          }
        }
        const { tableLevel } = await one<{ tableLevel: boolean }>(
          db,
          `SELECT has_table_privilege($1::name, 'evidence_outbox_audit'::regclass, 'INSERT')
                  OR has_table_privilege($1::name, 'evidence_outbox_audit'::regclass, 'SELECT')
                  OR has_table_privilege($1::name, 'evidence_outbox_audit'::regclass, 'UPDATE')
                  OR has_table_privilege($1::name, 'evidence_outbox_audit'::regclass, 'DELETE')
                  AS "tableLevel"`,
          [role],
        );
        assert.equal(
          tableLevel,
          false,
          `${role} must hold only column-scoped privileges`,
        );
      }
      // Untrusted identities hold ZERO column ACL entries across the
      // complete inventory of actual user columns — a privilege on `id` or
      // `captured_at` (outside the nine approved writer columns) must be
      // rejected too, for every privilege type, not just INSERT/SELECT.
      for (const role of NON_WRITERS) {
        const { entries } = await one<{ entries: number }>(
          db,
          `SELECT count(*)::int AS entries
             FROM pg_attribute att
             JOIN pg_class c ON c.oid = att.attrelid
            CROSS JOIN LATERAL aclexplode(att.attacl) acl
            WHERE c.oid = 'evidence_outbox_audit'::regclass
              AND att.attnum > 0
              AND NOT att.attisdropped
              AND acl.grantee = to_regrole($1::text)`,
          [role],
        );
        assert.equal(
          entries,
          0,
          `${role} must hold zero column ACL entries on the audit table`,
        );
      }
      // The complete set of column-ACL grantees is exactly the four
      // approved writer identities — no unexpected role may hold any
      // column privilege.
      const { grantees } = await one<{ grantees: string | null }>(
        db,
        `SELECT string_agg(g, ',' ORDER BY g) AS grantees
           FROM (
             SELECT DISTINCT CASE WHEN acl.grantee =0 THEN '<PUBLIC>'
                                  ELSE acl.grantee::regrole::text END AS g
               FROM pg_attribute att
               JOIN pg_class c ON c.oid = att.attrelid
              CROSS JOIN LATERAL aclexplode(att.attacl) acl
              WHERE c.oid = 'evidence_outbox_audit'::regclass
           ) s`,
      );
      assert.equal(
        grantees,
        "ponte_anchor_confirm,ponte_anchor_transition,ponte_app_login,ponte_owner",
        "the audit column ACL grantees must be exactly the four approved writers",
      );
      // No PUBLIC column ACL entry anywhere on the table.
      const { publicEntries } = await one<{ publicEntries: number }>(
        db,
        `SELECT count(*)::int AS "publicEntries"
           FROM pg_attribute att
           JOIN pg_class c ON c.oid = att.attrelid,
           LATERAL aclexplode(att.attacl) acl
          WHERE c.oid = 'evidence_outbox_audit'::regclass
            AND acl.grantee = 0`,
      );
      assert.equal(publicEntries, 0, "PUBLIC must hold no audit column ACL");

      // The application login's direct object surface is EXACTLY the
      // approved audit INSERT — no table-level grants, no function grants,
      // no sequence grants, nothing on any other relation.
      const { directTables } = await one<{ directTables: number }>(
        db,
        `SELECT count(*)::int AS "directTables"
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace,
           LATERAL aclexplode(c.relacl) acl
          WHERE n.nspname = 'public'
            AND c.relkind IN ('r','v','p','m','f','S')
            AND acl.grantee = to_regrole('ponte_app_login')`,
      );
      assert.equal(
        directTables,
        0,
        "ponte_app_login must hold no table/sequence-level ACL rows",
      );
      const { directFns } = await one<{ directFns: number }>(
        db,
        `SELECT count(*)::int AS "directFns"
           FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace,
           LATERAL aclexplode(p.proacl) acl
          WHERE n.nspname = 'public'
            AND acl.grantee = to_regrole('ponte_app_login')`,
      );
      assert.equal(
        directFns,
        0,
        "ponte_app_login must hold no direct function EXECUTE (the digest grant goes to the group)",
      );
      const { auditCols, privs } = await one<{ auditCols: number; privs: string }>(
        db,
        `SELECT count(*)::int AS "auditCols",
                string_agg(DISTINCT acl.privilege_type, ',' ORDER BY acl.privilege_type) AS privs
           FROM pg_attribute att
           JOIN pg_class c ON c.oid = att.attrelid,
           LATERAL aclexplode(att.attacl) acl
          WHERE c.oid = 'evidence_outbox_audit'::regclass
            AND acl.grantee = to_regrole('ponte_app_login')`,
      );
      assert.equal(
        auditCols,
        AUDIT_COLS.length,
        `ponte_app_login's direct audit surface must be exactly the ${AUDIT_COLS.length} approved INSERT columns (found ${auditCols})`,
      );
      assert.equal(
        auditCols === AUDIT_COLS.length && privs === "INSERT",
        true,
        `the login's audit ACL entries must all be INSERT (found ${privs})`,
      );
    });
  });

  test("digest helper: exact EXECUTE ACL, invoker mode, pinned search_path, IMMUTABLE", async () => {
    await withAdmin(async (db) => {
      const { count, grantees, grantable } = await one<{
        count: number;
        grantees: string;
        grantable: boolean;
      }>(
        db,
        `SELECT count(*)::int AS count,
                string_agg(a.grantee::regrole::text, ',' ORDER BY a.grantee::regrole::text) AS grantees,
                bool_or(a.is_grantable) AS grantable
           FROM pg_proc p,
                LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
          WHERE p.oid = to_regprocedure('ponte_evidence_outbox_digest(jsonb)')`,
      );
      assert.equal(count, 4, `digest ACL must have exactly4 entries (got ${count})`);
      assert.equal(
        grantees,
        "ponte_anchor_confirm,ponte_anchor_transition,ponte_app,ponte_owner",
        `digest EXECUTE grantees must be owner+app+transition+confirm (got ${grantees})`,
      );
      assert.equal(grantable, false, "no grant option on the digest helper");
      const { publicExec } = await one<{ publicExec: number }>(
        db,
        `SELECT count(*)::int AS "publicExec"
           FROM pg_proc p,
                LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
          WHERE p.oid = to_regprocedure('ponte_evidence_outbox_digest(jsonb)')
            AND a.grantee = 0`,
      );
      assert.equal(publicExec, 0, "PUBLIC must not EXECUTE the digest helper");

      // Effective EXECUTE for the writers (the login inherits via the group),
      // denial for every non-writer.
      for (const role of [
        "ponte_app",
        "ponte_app_login",
        "ponte_anchor_transition",
        "ponte_anchor_confirm",
        "ponte_owner",
      ]) {
        const { can } = await one<{ can: boolean }>(
          db,
          `SELECT has_function_privilege($1::name, 'ponte_evidence_outbox_digest(jsonb)', 'EXECUTE') AS can`,
          [role],
        );
        assert.equal(can, true, `${role} must EXECUTE the digest helper`);
      }
      // The application GROUP is a digest grantee by design (the login
      // inherits through it), so it is excluded from the denial list; every
      // other non-writer identity must be unable to execute the helper.
      for (const role of NON_WRITERS.filter((r) => r !== "ponte_app")) {
        const { can } = await one<{ can: boolean }>(
          db,
          `SELECT has_function_privilege($1::name, 'ponte_evidence_outbox_digest(jsonb)', 'EXECUTE') AS can`,
          [role],
        );
        assert.equal(can, false, `${role} must not EXECUTE the digest helper`);
      }

      for (const fn of [
        "ponte_evidence_outbox_digest(jsonb)",
        "audit_outbox_row()",
        "enforce_evidence_outbox_audit_insert()",
      ]) {
        const props = await one<{
          owner: string;
          prosecdef: boolean;
          proconfig: string[] | null;
        }>(
          db,
          `SELECT p.proowner::regrole::text AS owner,
                  p.prosecdef,
                  p.proconfig
             FROM pg_proc p
            WHERE p.oid = to_regprocedure($1)`,
          [fn],
        );
        assert.equal(props.owner, "ponte_owner", `${fn} must be owner-owned`);
        assert.equal(
          props.prosecdef,
          false,
          `${fn} must be SECURITY INVOKER`,
        );
        // The capture function pins DateStyle/TimeZone/bytea_output on top of
        // search_path so capture serialization is GUC-independent; the other
        // two helpers pin search_path only.
        assert.deepEqual(
          props.proconfig,
          fn === "audit_outbox_row()"
            ? [
                "search_path=pg_catalog, public, pg_temp",
                "DateStyle=ISO, MDY",
                "TimeZone=UTC",
                "bytea_output=hex",
              ]
            : ["search_path=pg_catalog, public, pg_temp"],
          `${fn} must carry its pinned GUC configuration`,
        );
      }
      const { volatility } = await one<{ volatility: string }>(
        db,
        `SELECT provolatile AS volatility
           FROM pg_proc WHERE oid = to_regprocedure('ponte_evidence_outbox_digest(jsonb)')`,
      );
      assert.equal(volatility, "i", "the digest helper must be IMMUTABLE");
      const { triggerVolatility } = await one<{ triggerVolatility: string }>(
        db,
        `SELECT string_agg(DISTINCT provolatile::text, '' ORDER BY provolatile::text) AS "triggerVolatility"
           FROM pg_proc
          WHERE oid IN (
            to_regprocedure('audit_outbox_row()'),
            to_regprocedure('enforce_evidence_outbox_audit_insert()')
          )`,
      );
      assert.equal(triggerVolatility, "v", "audit trigger functions must be VOLATILE");
    });
  });

  test("trigger functions: PUBLIC EXECUTE revoked, owner-only ACL", async () => {
    await withAdmin(async (db) => {
      for (const fn of ["audit_outbox_row()", "enforce_evidence_outbox_audit_insert()"]) {
        const { count, grantees, grantable } = await one<{
          count: number;
          grantees: string;
          grantable: boolean;
        }>(
          db,
          `SELECT count(*)::int AS count,
                  string_agg(a.grantee::regrole::text, ',' ORDER BY a.grantee::regrole::text) AS grantees,
                  bool_or(a.is_grantable) AS grantable
             FROM pg_proc p,
                  LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
            WHERE p.oid = to_regprocedure($1)`,
          [fn],
        );
        assert.equal(count, 1, `${fn} ACL must be owner-only`);
        assert.equal(grantees, "ponte_owner", `${fn} ACL must be owner-only`);
        assert.equal(grantable, false, `${fn}: no grant option`);
        const { canExecute } = await one<{ canExecute: boolean }>(
          db,
          `SELECT has_function_privilege('ponte_app', $1::text, 'EXECUTE') AS "canExecute"`,
          [fn],
        );
        assert.equal(
          canExecute,
          false,
          `no application identity may EXECUTE ${fn} directly`,
        );
      }
    });
  });

  test("trigger definitions: capture AFTER-row trigger and BEFORE-INSERT guard", async () => {
    await withAdmin(async (db) => {
      const capture = await one<{
        tgtype: number;
        tgenabled: string;
        tgfname: string;
        linked: boolean;
      }>(
        db,
        `SELECT t.tgtype, t.tgenabled, p.proname AS tgfname,
                t.tgfoid = to_regprocedure('audit_outbox_row()') AS linked
           FROM pg_trigger t
           JOIN pg_proc p ON p.oid = t.tgfoid
          WHERE t.tgrelid = 'evidence_outbox'::regclass
            AND t.tgname = 'audit_outbox_row'
            AND NOT t.tgisinternal`,
      );
      // Measured encoding: AFTER carries no bit (absence of BEFORE), so
      // ROW|AFTER|INSERT|UPDATE|DELETE = 1 + 4 + 8 + 16 = 29.
      assert.equal(capture.tgtype, 29, "capture trigger must be AFTER ROW INSERT/UPDATE/DELETE");
      // Exactly 'O' — 'R' (replica-only) and 'D' (disabled) are both wrong.
      assert.equal(capture.tgenabled, "O", "capture trigger must be tgenabled='O'");
      assert.equal(capture.tgfname, "audit_outbox_row");
      // Exact trigger-to-function linkage: tgfoid must be the identity of
      // audit_outbox_row() — a re-pointed or same-named-different-schema
      // function would not match.
      assert.equal(
        capture.linked,
        true,
        "capture trigger must reference exactly audit_outbox_row()",
      );

      const guard = await one<{
        tgtype: number;
        tgenabled: string;
        tgfname: string;
        linked: boolean;
      }>(
        db,
        `SELECT t.tgtype, t.tgenabled, p.proname AS tgfname,
                t.tgfoid
                  = to_regprocedure('enforce_evidence_outbox_audit_insert()')
                  AS linked
           FROM pg_trigger t
           JOIN pg_proc p ON p.oid = t.tgfoid
          WHERE t.tgrelid = 'evidence_outbox_audit'::regclass
            AND t.tgname = 'enforce_evidence_outbox_audit_insert'
            AND NOT t.tgisinternal`,
      );
      // ROW|BEFORE|INSERT = 1 + 2 + 4.
      assert.equal(guard.tgtype, 7, "guard trigger must be BEFORE ROW INSERT");
      // Exactly 'O' — 'R' (replica-only) and 'D' (disabled) are both wrong.
      assert.equal(guard.tgenabled, "O", "guard trigger must be tgenabled='O'");
      assert.equal(guard.tgfname, "enforce_evidence_outbox_audit_insert");
      // Exact trigger-to-function linkage for the guard as well.
      assert.equal(
        guard.linked,
        true,
        "guard trigger must reference exactly enforce_evidence_outbox_audit_insert()",
      );

      // The guard source still carries both halves of the strong guard.
      const { source } = await one<{ source: string }>(
        db,
        `SELECT pg_get_functiondef(oid) AS source
           FROM pg_proc WHERE oid = to_regprocedure('enforce_evidence_outbox_audit_insert()')`,
      );
      assert.ok(source.includes("pg_trigger_depth()"), "guard must check depth");
      assert.ok(
        source.includes("ponte_app_login") && source.includes("ponte_owner"),
        "guard must check the writer whitelist",
      );
    });
  });

  test("default ACLs: no PUBLIC default grant is handed to new objects", async () => {
    await withAdmin(async (db) => {
      const { publicDefaults } = await one<{ publicDefaults: number }>(
        db,
        `SELECT count(*)::int AS "publicDefaults"
           FROM pg_default_acl d,
                LATERAL aclexplode(d.defaclacl) a
          WHERE a.grantee = 0`,
      );
      assert.equal(
        publicDefaults,
        0,
        "no ALTER DEFAULT PRIVILEGES entry may grant PUBLIC anything",
      );
      // The hardening itself (a ponte_owner default with PUBLIC EXECUTE
      // revoked) is applied by Phase 1; here only the invariant that matters
      // is asserted: no default ACL entry anywhere grants PUBLIC anything.
      // The presence of the Phase 1 row is environment-dependent (a database
      // provisioned before that step has no row at all), so it is not pinned.
    });
  });

  test("outbox mutation privileges are unchanged by the audit work", async () => {
    await withAdmin(async (db) => {
      // Application: INSERT (id, evidence_record_id) only, no SELECT/UPDATE.
      for (const priv of ["SELECT", "UPDATE", "DELETE"] as const) {
        const { can } = await one<{ can: boolean }>(
          db,
          `SELECT has_table_privilege('ponte_app_login', 'evidence_outbox'::regclass, $1::text) AS can`,
          [priv],
        );
        assert.equal(can, false, `app must hold no table-level ${priv} on the outbox`);
      }
      for (const col of ["id", "evidence_record_id"]) {
        const { can } = await one<{ can: boolean }>(
          db,
          `SELECT has_column_privilege('ponte_app_login'::name, 'evidence_outbox'::regclass, $1::text, 'INSERT') AS can`,
          [col],
        );
        assert.equal(can, true, `app must INSERT outbox.${col}`);
      }
      const { stateInsert } = await one<{ stateInsert: boolean }>(
        db,
        `SELECT has_column_privilege('ponte_app_login'::name, 'evidence_outbox'::regclass, 'submission_state', 'INSERT') AS "stateInsert"`,
      );
      assert.equal(
        stateInsert,
        false,
        "the app must still be unable to INSERT submission_state directly",
      );
      // Operator stays SELECT-only on the outbox.
      for (const priv of ["INSERT", "UPDATE", "DELETE"] as const) {
        const { can } = await one<{ can: boolean }>(
          db,
          `SELECT has_table_privilege('ponte_anchor_operator', 'evidence_outbox'::regclass, $1::text) AS can`,
          [priv],
        );
        assert.equal(can, false, `operator must hold no ${priv} on the outbox`);
      }
      // No runtime identity holds direct TRUNCATE on the outbox: the
      // row-level capture trigger does not fire for TRUNCATE, so a direct
      // TRUNCATE would destroy rows without an audit record. ponte_owner
      // (the trusted-owner boundary, used by the fixture reset) is
      // excluded by design.
      for (const role of [
        ...WRITERS.filter((r) => r !== "ponte_owner"),
        ...NON_WRITERS,
      ]) {
        const { can } = await one<{ can: boolean }>(
          db,
          `SELECT has_table_privilege($1::name, 'evidence_outbox'::regclass, 'TRUNCATE') AS can`,
          [role],
        );
        assert.equal(
          can,
          false,
          `${role} must hold no TRUNCATE on the outbox`,
        );
      }
    });
  });

  test("audit verification rejects DISABLE and ENABLE REPLICA on either trigger, then recovers", async () => {
    if (!adminUrl) {
      throw new Error("PONTE_TEST_ADMIN_DATABASE_URL is required");
    }
    const verifyDo = loadMigrationVerify();

    // Baseline: the committed verification passes against the live state.
    await withAdmin(async (db) => {
      await db.query(verifyDo);
    });

    const cases = [
      { trigger: "audit_outbox_row", table: "evidence_outbox" },
      {
        trigger: "enforce_evidence_outbox_audit_insert",
        table: "evidence_outbox_audit",
      },
    ] as const;
    const states = ["DISABLE TRIGGER", "ENABLE REPLICA TRIGGER"] as const;

    for (const { trigger, table } of cases) {
      for (const state of states) {
        const label = `${state} ${trigger}`;
        // Commit the deliberate state change so the Phase2 pool (its own
        // connections) observes it. ALTER TABLE ... TRIGGER requires
        // table ownership, hence SET LOCAL ROLE ponte_owner.
        await withAdmin(async (db) => {
          await db.query("BEGIN");
          try {
            await db.query("SET LOCAL ROLE ponte_owner");
            await db.query(`ALTER TABLE ${table} ${state} ${trigger}`);
            await db.query("COMMIT");
          } catch (error) {
            await db.query("ROLLBACK");
            throw error;
          }
        });
        try {
          // The migration verification must reject the state...
          await withAdmin(async (db) => {
            await assert.rejects(
              () => db.query(verifyDo),
              (error: unknown) =>
                error instanceof Error && error.message.includes("tgenabled"),
              `${label}: migration019 verification must reject the state`,
            );
          });
          // ...and so must the bootstrap-gated Phase2 audit-objects:verify.
          // Phase2 elevates for its role/membership steps, so it runs on the
          // bootstrap superuser connection (the suite is gated on it).
          const bootstrap = process.env.PONTE_BOOTSTRAP_DATABASE_URL;
          if (!bootstrap) {
            throw new Error(
              "PONTE_BOOTSTRAP_DATABASE_URL is required for the phase2 rejection check",
            );
          }
          assertDisposableBootstrapTarget(bootstrap);
          const pool = guardedBootstrapPool(bootstrap);
          await verifyDisposableBootstrapServer(bootstrap, (sql) =>
            pool.query(sql),
          );
                    try {
            await assert.rejects(
              () =>
                provisionDatabasePhase2(pool, {
                  allowScratchSchemaCreates: true,
                }),
              (error: unknown) =>
                error instanceof Error && error.message.includes("tgenabled"),
              `${label}: phase2 audit-objects:verify must reject the state`,
            );
          } finally {
            await pool.end();
          }
        } finally {
          // ENABLE TRIGGER restores the ordinary 'O' state from either 'D'
          // or 'R'; run unconditionally so a failed assertion cannot leave
          // the shared database with a deliberately broken trigger.
          await withAdmin(async (db) => {
            await db.query("BEGIN");
            try {
              await db.query("SET LOCAL ROLE ponte_owner");
              await db.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
              await db.query("COMMIT");
            } catch (error) {
              await db.query("ROLLBACK");
              throw error;
            }
          });
        }
      }
    }

    // Recovery: both triggers are back in the ordinary 'O' state and the
    // committed verification passes again.
    const { states: restored } = await withAdmin(async (db) =>
      one<{ states: string[] }>(
        db,
        `SELECT array_agg(t.tgenabled::text ORDER BY t.tgname) AS states
           FROM pg_trigger t
          WHERE t.tgname IN (
                  'audit_outbox_row',
                  'enforce_evidence_outbox_audit_insert'
                )
            AND NOT t.tgisinternal`,
      ),
    );
    assert.deepEqual(restored, ["O", "O"], "both triggers must be 'O' again");
    await withAdmin(async (db) => {
      await db.query(verifyDo);
    });
  });

  test("audit verification rejects swapped trigger-function linkage, then recovers", async () => {
    if (!adminUrl) {
      throw new Error("PONTE_TEST_ADMIN_DATABASE_URL is required");
    }
    const verifyDo = loadMigrationVerify();

    // Baseline: the committed verification passes against the live state.
    await withAdmin(async (db) => {
      await db.query(verifyDo);
    });

    // Each case re-points one trigger at the OTHER audit trigger function
    // (a compatible zero-argument trigger function) while keeping the
    // original event specification, so tgtype and tgenabled stay exactly as
    // approved and only the tgfoid linkage is wrong.
    const cases = [
      {
        table: "evidence_outbox",
        trigger: "audit_outbox_row",
        wrong: "enforce_evidence_outbox_audit_insert",
        events:
          "AFTER INSERT OR UPDATE OR DELETE ON evidence_outbox FOR EACH ROW",
      },
      {
        table: "evidence_outbox_audit",
        trigger: "enforce_evidence_outbox_audit_insert",
        wrong: "audit_outbox_row",
        events: "BEFORE INSERT ON evidence_outbox_audit FOR EACH ROW",
      },
    ] as const;

    // PostgreSQL has no `ALTER TRIGGER ... FUNCTION`; DROP + CREATE (as the
    // table owner, same event spec) re-points the trigger and leaves it in
    // the ordinary enabled 'O' state.
    const rePoint = async (
      table: string,
      trigger: string,
      events: string,
      fn: string,
    ): Promise<void> => {
      await withAdmin(async (db) => {
        await db.query("BEGIN");
        try {
          await db.query("SET LOCAL ROLE ponte_owner");
          await db.query(`DROP TRIGGER ${trigger} ON ${table}`);
          await db.query(
            `CREATE TRIGGER ${trigger} ${events} EXECUTE FUNCTION ${fn}()`,
          );
          await db.query("COMMIT");
        } catch (error) {
          await db.query("ROLLBACK");
          throw error;
        }
      });
    };

    for (const { table, trigger, wrong, events } of cases) {
      const label = `${trigger} -> ${wrong}()`;
      await rePoint(table, trigger, events, wrong);
      try {
        // The migration verification must reject the swapped linkage...
        await withAdmin(async (db) => {
          await assert.rejects(
            () => db.query(verifyDo),
            (error: unknown) =>
              error instanceof Error &&
              error.message.includes("trigger references"),
            `${label}: migration019 verification must reject the swapped linkage`,
          );
        });
        // ...and so must the bootstrap-gated Phase2 audit-objects:verify.
        const bootstrap = process.env.PONTE_BOOTSTRAP_DATABASE_URL;
        if (!bootstrap) {
          throw new Error(
            "PONTE_BOOTSTRAP_DATABASE_URL is required for the phase2 rejection check",
          );
        }
        assertDisposableBootstrapTarget(bootstrap);
        const pool = guardedBootstrapPool(bootstrap);
        await verifyDisposableBootstrapServer(bootstrap, (sql) =>
          pool.query(sql),
        );
                try {
          await assert.rejects(
            () =>
              provisionDatabasePhase2(pool, {
                allowScratchSchemaCreates: true,
              }),
            (error: unknown) =>
              error instanceof Error &&
              error.message.includes("trigger references"),
            `${label}: phase2 audit-objects:verify must reject the swapped linkage`,
          );
        } finally {
          await pool.end();
        }
      } finally {
        // Restore the original trigger unconditionally: drop the swapped
        // one and re-create it against its own function (in both cases the
        // original function name equals the trigger name).
        await rePoint(table, trigger, events, trigger);
      }
    }

    // Recovery: both triggers reference their own function again...
    for (const { table, trigger } of cases) {
      const linked = await withAdmin(async (db) => {
        const { linked } = await one<{ linked: boolean }>(
          db,
          `SELECT t.tgfoid = to_regprocedure($1::text) AS linked
             FROM pg_trigger t
            WHERE t.tgrelid = $2::regclass
              AND t.tgname = $3
              AND NOT t.tgisinternal`,
          [`${trigger}()`, table, trigger],
        );
        return linked;
      });
      assert.equal(
        linked,
        true,
        `${trigger} must reference exactly ${trigger}() again`,
      );
    }
    // ...and the committed verification passes again.
    await withAdmin(async (db) => {
      await db.query(verifyDo);
    });
  });

  test("audit verification rejects a grant option on a runtime writer's column grant, then recovers", async () => {
    if (!adminUrl) {
      throw new Error("PONTE_TEST_ADMIN_DATABASE_URL is required");
    }
    const verifyDo = loadMigrationVerify();
    // ponte_anchor_transition is used as the target writer: unlike
    // ponte_app_login it has no blanket table revoke anywhere in the Phase2
    // plan, so an introduced grant option reaches audit-objects:verify
    // un-repaired and the verifier itself is what must reject it.
    const role = "ponte_anchor_transition";
    const col = "evidence_id";
    const runtimeWriters = WRITERS.filter((r) => r !== "ponte_owner");
    const expectedRuntimeSet = [...AUDIT_COLS]
      .sort()
      .map((c) => `${c}:INSERT:false`)
      .join(",");

    // Baseline: the committed verification passes against the live state.
    await withAdmin(async (db) => {
      await db.query(verifyDo);
    });

    // Introduce an unexpected grant option on one approved column (owner,
    // committed): the privilege itself is unchanged; only the grantable bit
    // flips, which a presence-only comparison would never notice.
    await withAdmin(async (db) => {
      await db.query("BEGIN");
      try {
        await db.query("SET LOCAL ROLE ponte_owner");
        await db.query(
          `GRANT INSERT (${col}) ON evidence_outbox_audit TO ${role} WITH GRANT OPTION`,
        );
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      }
    });
    try {
      // The migration verification must reject the grant option...
      await withAdmin(async (db) => {
        await assert.rejects(
          () => db.query(verifyDo),
          (error: unknown) =>
            error instanceof Error &&
            error.message.includes(role) &&
            error.message.includes("non-grantable"),
          `migration019 verification must reject the grant option on ${role}.${col}`,
        );
      });
      // ...and so must the bootstrap-gated Phase2 audit-objects:verify.
      const bootstrap = process.env.PONTE_BOOTSTRAP_DATABASE_URL;
      if (!bootstrap) {
        throw new Error(
          "PONTE_BOOTSTRAP_DATABASE_URL is required for the phase2 rejection check",
        );
      }
      assertDisposableBootstrapTarget(bootstrap);
      const pool = guardedBootstrapPool(bootstrap);
      await verifyDisposableBootstrapServer(bootstrap, (sql) =>
        pool.query(sql),
      );
            try {
        await assert.rejects(
          () =>
            provisionDatabasePhase2(pool, {
              allowScratchSchemaCreates: true,
            }),
          (error: unknown) =>
            error instanceof Error &&
            error.message.includes(role) &&
            error.message.includes("non-grantable"),
          `phase2 audit-objects:verify must reject the grant option on ${role}.${col}`,
        );
      } finally {
        await pool.end();
      }
    } finally {
      // Revoke the test grant option (the privilege itself stays granted);
      // this restores is_grantable = false on the existing entry.
      await withAdmin(async (db) => {
        await db.query("BEGIN");
        try {
          await db.query("SET LOCAL ROLE ponte_owner");
          await db.query(
            `REVOKE GRANT OPTION FOR INSERT (${col}) ON evidence_outbox_audit FROM ${role}`,
          );
          await db.query("COMMIT");
        } catch (error) {
          await db.query("ROLLBACK");
          throw error;
        }
      });
    }

    // Recovery: the committed verification passes again, and every runtime
    // writer's complete column ACL is exactly the nine non-grantable
    // INSERT entries.
    await withAdmin(async (db) => {
      await db.query(verifyDo);
      for (const writer of runtimeWriters) {
        const actualSet = await auditColumnAclSet(db, writer);
        assert.equal(
          actualSet,
          expectedRuntimeSet,
          `${writer}'s column ACL must be restored to the approved non-grantable set`,
        );
      }
    });
  });

  test("audit verification rejects a column privilege on an omitted column for an untrusted identity, then recovers", async () => {
    if (!adminUrl) {
      throw new Error("PONTE_TEST_ADMIN_DATABASE_URL is required");
    }
    const verifyDo = loadMigrationVerify();
    // ponte_anchor_operator is the deliberate-state identity: unlike
    // ponte_app / ponte_app_login / ponte_rewrap_operator it is never
    // covered by a blanket REVOKE ALL ON ALL TABLES anywhere in the
    // Phase2 plan, so the introduced column grant reaches
    // audit-objects:verify un-repaired (confirmed live — the entry
    // survived a full phase2 run) and the verifiers themselves must
    // reject it.
    const role = "ponte_anchor_operator";
    const col = "captured_at";
    const runtimeWriters = WRITERS.filter((r) => r !== "ponte_owner");
    const expectedRuntimeSet = [...AUDIT_COLS]
      .sort()
      .map((c) => `${c}:INSERT:false`)
      .join(",");
    const expectedGrantees =
      "ponte_anchor_confirm,ponte_anchor_transition,ponte_app_login,ponte_owner";

    // Baseline: the committed verification passes.
    await withAdmin(async (db) => {
      await db.query(verifyDo);
    });

    // Introduce a column-level privilege on an omitted column (committed).
    await withAdmin(async (db) => {
      await db.query("BEGIN");
      try {
        await db.query("SET LOCAL ROLE ponte_owner");
        await db.query(
          `GRANT SELECT (${col}) ON evidence_outbox_audit TO ${role}`,
        );
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      }
    });
    try {
      // 1. Migration019 verification rejects the untrusted column grant.
      await withAdmin(async (db) => {
        await assert.rejects(
          () => db.query(verifyDo),
          (error: unknown) =>
            error instanceof Error && error.message.includes(role),
          "migration019 verification must reject the untrusted column privilege",
        );
      });
      // 2. Phase2 audit-objects:verify rejects it too (no self-heal).
      const bootstrap = process.env.PONTE_BOOTSTRAP_DATABASE_URL;
      if (!bootstrap) {
        throw new Error(
          "PONTE_BOOTSTRAP_DATABASE_URL is required for the phase2 rejection check",
        );
      }
      assertDisposableBootstrapTarget(bootstrap);
      const pool = guardedBootstrapPool(bootstrap);
      await verifyDisposableBootstrapServer(bootstrap, (sql) =>
        pool.query(sql),
      );
            try {
        await assert.rejects(
          () =>
            provisionDatabasePhase2(pool, { allowScratchSchemaCreates: true }),
          (error: unknown) =>
            error instanceof Error && error.message.includes(role),
          "phase2 audit-objects:verify must reject the untrusted column privilege",
        );
      } finally {
        await pool.end();
      }
    } finally {
      // 3. The temporary grant is revoked unconditionally.
      await withAdmin(async (db) => {
        await db.query("BEGIN");
        try {
          await db.query("SET LOCAL ROLE ponte_owner");
          await db.query(
            `REVOKE SELECT (${col}) ON evidence_outbox_audit FROM ${role}`,
          );
          await db.query("COMMIT");
        } catch (error) {
          await db.query("ROLLBACK");
          throw error;
        }
      });
    }

    // 4. Migration verification passes again, and 5. the exact nine-column
    // writer grants and all other audit ACLs are restored.
    await withAdmin(async (db) => {
      await db.query(verifyDo);
      const { entries } = await one<{ entries: number }>(
        db,
        `SELECT count(*)::int AS entries
           FROM pg_attribute att
           JOIN pg_class c ON c.oid = att.attrelid
          CROSS JOIN LATERAL aclexplode(att.attacl) acl
          WHERE c.oid = 'evidence_outbox_audit'::regclass
            AND acl.grantee = to_regrole($1::text)`,
        [role],
      );
      assert.equal(
        entries,
        0,
        `${role} must hold zero column ACL entries after recovery`,
      );
      const { grantees } = await one<{ grantees: string | null }>(
        db,
        `SELECT string_agg(g, ',' ORDER BY g) AS grantees
           FROM (
             SELECT DISTINCT CASE WHEN acl.grantee =0 THEN '<PUBLIC>'
                                  ELSE acl.grantee::regrole::text END AS g
               FROM pg_attribute att
               JOIN pg_class c ON c.oid = att.attrelid
              CROSS JOIN LATERAL aclexplode(att.attacl) acl
              WHERE c.oid = 'evidence_outbox_audit'::regclass
           ) s`,
      );
      assert.equal(
        grantees,
        expectedGrantees,
        "all other audit ACLs must be restored",
      );
      for (const writer of runtimeWriters) {
        const actualSet = await auditColumnAclSet(db, writer);
        assert.equal(
          actualSet,
          expectedRuntimeSet,
          `${writer}'s column ACL must be restored to the approved nine-column set`,
        );
      }
    });
  });
});
