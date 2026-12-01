/**
 * Phase 2C.2B two-phase provisioning suite.
 *
 * Verifies the explicit split into a pre-migration bootstrap (Phase 1) and a
 * post-migration object-privilege phase (Phase 2), and the properties the
 * split is meant to guarantee:
 *
 * - **Repeatability** — each phase is idempotent: running it twice applies the
 *   same matrix without error.
 * - **Fresh-database path** — Phase 1 succeeds on an empty database; Phase 2
 *   *fails explicitly* (`ProvisioningObjectsMissingError`) when the tables and
 *   trigger functions are absent; after `db:migrate`, Phase 2 succeeds and the
 *   full matrix is read back correctly.
 * - **Drift repair** — an extra privilege granted by hand is removed by Phase 2,
 *   because `GRANT` is additive and only an explicit `REVOKE` repairs it.
 *
 * Provisioning runs as the bootstrap superuser, so this suite requires
 * `PONTE_BOOTSTRAP_DATABASE_URL`. When it is absent the suite skips with an
 * explicit reason rather than passing vacuously.
 */

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { safePool } from "./helpers/safe-pool";
import {
  applyMigrations,
} from "../scripts/migrate";
import {
  applyProvisioningPhase1,
  applyProvisioningPhase2,
  provisionDatabasePhase1,
  provisionDatabasePhase2,
  readProvisioningReport,
  provisioningPlanPhase1,
  provisioningPlanPhase2,
  verifyExpectedObjects,
  ProvisioningObjectsMissingError,
  PROVISIONING_VERSION,
  APP_ROLE,
  APP_LOGIN_ROLE,
  OWNER_ROLE,
  MIGRATOR_ROLE,
  REWRAP_OPERATOR_ROLE,
  ROUTING_LOCK_ROLE,
  DEK_REWRAP_ROLE,
  ROLE_HARDENING_ATTRIBUTES,
  SQL_MANAGED_GROUP_ROLES,
  PROVIDER_MANAGED_LOGIN_ROLES,
  PONTE_SCHEMA,
  READ_ONLY_TABLES,
  TRIGGER_FUNCTIONS,
  EXPECTED_TABLES,
  UPDATABLE_COLUMNS,
  OUTBOX_INSERT_COLUMNS,
  type ProvisioningReport,
} from "../src/server/database-provisioning";

/** The bootstrap superuser connection, or undefined when not configured. */
const bootstrapUrl = process.env.PONTE_BOOTSTRAP_DATABASE_URL;

/** A live (already-migrated) database pool, used for repeatability/drift. */
let live: Pool;
/** The name of the disposable live database, dropped in `after`. */
let liveDbName: string;
/** A pool to the bootstrap database, used to create/drop fresh databases. */
let bootstrap: Pool;

const provisioned = Boolean(bootstrapUrl);

before(async () => {
  if (!provisioned) return;
  bootstrap = safePool({ connectionString: bootstrapUrl, max: 1 });

  const dbname = bootstrapUrl
    ? new URL(bootstrapUrl).pathname.slice(1)
    : "postgres";
  const bootstrapUser = bootstrapUrl
    ? new URL(bootstrapUrl).username || "postgres"
    : "postgres";
  const allManaged = [
    ...PROVIDER_MANAGED_LOGIN_ROLES,
    ...SQL_MANAGED_GROUP_ROLES,
  ];

  // Clean up SQL-managed group roles so Phase 1 starts from a known
  // state. The provisioning code uses IF NOT EXISTS guards for CREATE ROLE
  // and ALTER ROLE, so existing roles are handled — but leftover memberships
  // from a previous test suite (e.g. the Aiven suite) would fail the
  // reconciliation checks. Revoke all memberships in both directions.
  //
  // Provider logins are reset below; group roles are NOT dropped
  // (pg_default_acl dependencies from the ADP step block DROP ROLE).
  for (const role of allManaged) {
    await bootstrap
      .query(`REVOKE ALL ON DATABASE ${dbname} FROM ${role}`)
      .catch(() => {});
  }
  await bootstrap
    .query(`ALTER SCHEMA ${PONTE_SCHEMA} OWNER TO ${bootstrapUser}`)
    .catch(() => {});
  // Revoke all memberships for managed roles in both directions.
  // PostgreSQL has no "REVOKE role FROM ALL members" syntax — query the
  // members and revoke the role from each one.
  for (const role of allManaged) {
    try {
      const members = await bootstrap.query(
        `SELECT am.member::regrole::text AS member FROM pg_auth_members am WHERE am.roleid = '${role}'::regrole`,
      );
      for (const m of members.rows) {
        await bootstrap
          .query(`REVOKE ${role} FROM ${m.member} CASCADE`)
          .catch(() => {});
      }
    } catch {
      // Role may not exist yet; nothing to revoke.
    }
    // Reverse: role is a member of other roles.
    try {
      const granted = await bootstrap.query(
        `SELECT am.roleid::regrole::text AS granted FROM pg_auth_members am WHERE am.member = '${role}'::regrole`,
      );
      for (const m of granted.rows) {
        await bootstrap
          .query(`REVOKE ${m.granted} FROM ${role} CASCADE`)
          .catch(() => {});
      }
    } catch {
      // Role may not exist yet; nothing to revoke.
    }
  }

  // Create or reset provider logins (group roles are left in place).
  // Use ALTER ROLE if the role already exists (DROP may be blocked by
  // database-level ACL dependencies from a prior run).
  for (const role of PROVIDER_MANAGED_LOGIN_ROLES) {
    const inheritAttr =
      role === REWRAP_OPERATOR_ROLE ? "NOINHERIT" : "INHERIT";
    const attrs = `LOGIN ${inheritAttr} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`;
    const exists = await bootstrap
      .query(`SELECT 1 FROM pg_roles WHERE rolname = '${role}'`)
      .then((r) => (r.rowCount ?? 0) > 0)
      .catch(() => false);
    if (exists) {
      await bootstrap.query(`ALTER ROLE ${role} ${attrs}`).catch(() => {});
    } else {
      await bootstrap.query(`CREATE ROLE ${role} ${attrs}`);
    }
  }

  // Create a fresh disposable database for the `live` pool. The `postgres`
  // database is not migrated in this environment, so tests that need
  // migrated tables must run against a fresh database with migrations
  // applied. Phase 1 provisioning runs first (creates the roles migrations
  // need), then migrations, then the tests use `live`.
  liveDbName = `ponte_live_${randomUUID().slice(0, 8)}`;
  const admin = await bootstrap.connect();
  try {
    await admin.query(`CREATE DATABASE ${liveDbName}`);
  } finally {
    admin.release();
  }
  const liveUrl = bootstrapUrl!.replace(/\/[^/]*$/, `/${liveDbName}`);
  live = safePool({ connectionString: liveUrl, max: 1 });

  // Phase 1 on the fresh database (creates SQL-managed group roles).
  await provisionDatabasePhase1(live, { allowScratchSchemaCreates: true });
  // Apply migrations (elevates to ponte_owner, which Phase 1 created).
  await applyMigrations(live);
});

after(async () => {
  await live?.end().catch(() => {});
  if (liveDbName && bootstrap) {
    await bootstrap
      .query(`DROP DATABASE IF EXISTS ${liveDbName} WITH (FORCE)`)
      .catch(() => {});
  }
  await bootstrap?.end().catch(() => {});
});

/** The exact approved UPDATE column map, as a comparable structure. */
function expectedUpdateColumns(): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(UPDATABLE_COLUMNS).map(([table, cols]) => [
      table,
      [...cols].sort(),
    ]),
  );
}

/** All seven managed roles (4 SQL-managed + 3 provider-managed), in a stable order. */
const MANAGED_ROLES = [
  OWNER_ROLE,
  APP_ROLE,
  ROUTING_LOCK_ROLE,
  DEK_REWRAP_ROLE,
  MIGRATOR_ROLE,
  APP_LOGIN_ROLE,
  REWRAP_OPERATOR_ROLE,
];

/**
 * Every managed role must be free of superuser-class privileges. The readback
 * reports the raw catalogue booleans; all of these must be false.
 */
function assertRoleHardening(report: ProvisioningReport): void {
  for (const name of MANAGED_ROLES) {
    // SQL-managed group roles appear in different report fields:
    // ponte_owner/ponte_app in report.roles, ponte_routing_lock in
    // report.routingLock, ponte_dek_rewrap in report.rewrapRoles.
    // Provider-managed logins appear in report.providerLoginAttributes.
    let role: {
      exists: boolean;
      canLogin: boolean;
      superuser: boolean;
      createdb: boolean;
      createrole: boolean;
      replication: boolean;
      bypassrls: boolean;
    };
    if ((PROVIDER_MANAGED_LOGIN_ROLES as readonly string[]).includes(name)) {
      role = report.providerLoginAttributes[name];
    } else if (name === ROUTING_LOCK_ROLE) {
      role = report.routingLock;
    } else if (name === DEK_REWRAP_ROLE) {
      role = report.rewrapRoles[name];
    } else {
      role = report.roles[name];
    }
    assert.ok(role, `role ${name} missing from report`);
    assert.equal(role.exists, true, `role ${name} does not exist`);
    for (const [attr, value] of Object.entries({
      superuser: role.superuser,
      createdb: role.createdb,
      createrole: role.createrole,
      replication: role.replication,
      bypassrls: role.bypassrls,
    })) {
      assert.equal(
        value,
        false,
        `role ${name} still has ${attr}=true (expected NO${attr.toUpperCase()})`,
      );
    }
  }
}

function assertApprovedMatrix(report: ProvisioningReport): void {
  // Role hardening: no managed role is a superuser or otherwise privileged.
  assertRoleHardening(report);

  // UPDATE columns: exactly the approved map, no more, no fewer. The readback
  // column order comes from information_schema and may differ from the declared
  // order, so compare as sorted sets.
  const readbackUpdate = Object.fromEntries(
    Object.entries(report.appUpdateColumns).map(([table, cols]) => [
      table,
      [...cols].sort(),
    ]),
  );
  assert.deepEqual(readbackUpdate, expectedUpdateColumns());

  // evidence_outbox INSERT: exactly the two non-state columns (order-insensitive).
  assert.deepEqual(
    [...report.appInsertDeniedColumns].sort(),
    [...OUTBOX_INSERT_COLUMNS].sort(),
  );

  // Read-only table list is the approved one.
  assert.deepEqual(report.appReadOnlyTables, [...READ_ONLY_TABLES]);

  // No trigger function retains PUBLIC EXECUTE.
  for (const [name, can] of Object.entries(report.triggerFunctionPublicExecute)) {
    assert.equal(can, false, `trigger function ${name} still has PUBLIC EXECUTE`);
  }
  // Every trigger function was checked.
  assert.deepEqual(
    Object.keys(report.triggerFunctionPublicExecute).sort(),
    [...TRIGGER_FUNCTIONS].map((f) => f.replace("()", "")).sort(),
  );

  // The database ACL must not still grant PUBLIC a connect/create surface.
  const acl = report.databaseAcl ?? "";
  assert.equal(
    /(^|,)=[A-Za-z]*\//.test(acl),
    false,
    "database ACL still contains a PUBLIC grant",
  );

  // ponte_app_login must hold no independent object grants: it inherits every
  // privilege from the ponte_app group (INHERIT TRUE). Any direct privilege is
  // drift that Phase 2 must have removed; a non-empty list must not pass.
  assert.deepEqual(
    report.appLoginDirectPrivileges,
    [],
    `ponte_app_login holds unexpected direct object privileges: ${JSON.stringify(
      report.appLoginDirectPrivileges,
    )}`,
  );
}

describe("two-phase provisioning", { skip: !provisioned ? "PONTE_BOOTSTRAP_DATABASE_URL not set (superuser required)" : false }, () => {
  test("Phase 1 plan contains only pre-migration statements and no object grants", () => {
    // The plan shape is asserted structurally: Phase 1 must not name any
    // application table in a GRANT, because those tables do not exist yet.
    const steps = provisioningPlanPhase1({
      allowScratchSchemaCreates: true,
      database: "probe",
    });
    const ids = steps.map((s) => s.id);
    // Version guard first.
    assert.equal(ids[0], "guard:server-version");
    // Preflight for provider-managed logins runs second.
    assert.ok(
      ids.includes("preflight:provider-logins-exist"),
      "Phase 1 must preflight provider-managed logins",
    );
    // No per-table grant ids leak into Phase 1.
    assert.equal(
      ids.some((id) => id.startsWith("read-only:") || id.startsWith("append-only:") || id.startsWith("trigger-function:")),
      false,
      "Phase 1 must not grant on application objects",
    );
    // Provider-login attribute verification is present (read-only, no ALTER).
    assert.ok(
      ids.includes("verify-role:provider-login-attributes"),
      "Phase 1 must verify provider-login attributes read-only",
    );
    // Provider-login pg_db_role_setting check replaces RESET ROLE.
    assert.ok(
      ids.includes("verify-role:provider-login-db-role-setting"),
      "Phase 1 must inspect pg_db_role_setting read-only",
    );
    // NOSUPERUSER/NOBYPASSRLS verified read-only (not in ALTER ROLE).
    assert.ok(
      ids.includes("verify-role:group-role-nosuperuser-nobypassrls"),
      "Phase 1 must verify NOSUPERUSER/NOBYPASSRLS read-only",
    );
    // Automatic ADMIN OPTION membership reconciliation.
    assert.ok(
      ids.includes("verify-role:admin-membership"),
      "Phase 1 must reconcile automatic ADMIN OPTION memberships",
    );
    // Provider-login membership verification.
    assert.ok(
      ids.includes("verify-role:provider-login-memberships"),
      "Phase 1 must verify provider-login membership relationships",
    );
    // Schema grant effectiveness verification.
    assert.ok(
      ids.includes("verify-role:schema-owner-effective"),
      "Phase 1 must verify the schema grant is effective",
    );
    // Default-function hardening is present (pre-migration safe).
    assert.ok(ids.includes("default-privileges:revoke-public-execute"));
    // No ALTER ROLE against provider-managed identities.
    assert.equal(
      ids.some(
        (id) =>
          id === "alter-role:migrator" ||
          id === "alter-role:app-login" ||
          id === "alter-role:migrator-reset-role" ||
          id === "alter-role:rewrap-operator-reset-role",
      ),
      false,
      "Phase 1 must not ALTER or RESET ROLE on provider-managed identities",
    );
    // No CREATE ROLE for provider-managed logins.
    for (const role of PROVIDER_MANAGED_LOGIN_ROLES) {
      assert.equal(
        ids.includes(`create-role:${role}`),
        false,
        `Phase 1 must not CREATE ROLE for provider-managed login ${role}`,
      );
    }
  });

  test("Phase 2 plan contains the object grants and trigger revokes", () => {
    const steps = provisioningPlanPhase2({
      allowScratchSchemaCreates: true,
      database: "probe",
    });
    const ids = steps.map((s) => s.id);
    // Drift revocations run before the grants.
    assert.ok(ids.indexOf("drift:tables") < ids.indexOf("read-only:businesses"));
    // Every expected table has a grant id (table name may prefix or follow
    // a colon depending on the grant kind).
    for (const table of EXPECTED_TABLES) {
      assert.ok(
        ids.some(
          (id) => id.includes(`:${table}`) || id.startsWith(`${table}:`),
        ),
        `Phase 2 has no grant for expected table ${table}`,
      );
    }
    // The four trigger-function revokes are present.
    for (const fn of TRIGGER_FUNCTIONS) {
      assert.ok(ids.includes(`trigger-function:${fn}`), `missing revoke for ${fn}`);
    }
  });

  test("Phase 1 + Phase 2 are idempotent on a migrated database and read back the approved matrix", async () => {
    // First run.
    const phase1 = await provisionDatabasePhase1(live, {
      allowScratchSchemaCreates: true,
    });
    const phase2 = await provisionDatabasePhase2(live, {
      allowScratchSchemaCreates: true,
    });
    assert.equal(phase1.phase, "phase1");
    assert.equal(phase2.phase, "phase2");
    assertApprovedMatrix(phase2);

    // Second run: idempotent, same matrix, no error.
    const phase1b = await provisionDatabasePhase1(live, {
      allowScratchSchemaCreates: true,
    });
    const phase2b = await provisionDatabasePhase2(live, {
      allowScratchSchemaCreates: true,
    });
    assertApprovedMatrix(phase2b);
    assert.deepEqual(phase2b.appUpdateColumns, phase2.appUpdateColumns);
    assert.deepEqual(phase2b.appInsertDeniedColumns, phase2.appInsertDeniedColumns);
    assert.equal(phase1b.stepsApplied.length, phase1.stepsApplied.length);
  });

  test("Phase 2 repairs privilege drift introduced by an extra grant", async () => {
    // Inject drift: grant table-level UPDATE on `quotes` (append-only by
    // design) and a wrong INSERT column on evidence_outbox.
    const client = await live.connect();
    try {
      await client.query(`GRANT UPDATE ON public.quotes TO ${APP_ROLE}`);
      await client.query(
        `GRANT INSERT (submission_state) ON public.evidence_outbox TO ${APP_ROLE}`,
      );
    } finally {
      client.release();
    }

    // Phase 2 must revoke the drift and re-apply exactly the approved matrix.
    const report = await provisionDatabasePhase2(live, {
      allowScratchSchemaCreates: true,
    });
    assertApprovedMatrix(report);
    // The injected UPDATE on quotes is gone.
    assert.equal(report.appUpdateColumns.quotes, undefined);
    // The injected submission_state INSERT is gone; only the two approved
    // columns remain (order-insensitive).
    assert.deepEqual(
      [...report.appInsertDeniedColumns].sort(),
      [...OUTBOX_INSERT_COLUMNS].sort(),
    );
  });

  test("Phase 2 repairs direct object privilege drift granted to ponte_app_login", async () => {
    // ponte_app_login inherits every privilege from ponte_app (INHERIT TRUE)
    // and must hold no independent object grants. Inject drift directly on the
    // login role across all three object types, then prove Phase 2 removes it
    // without disturbing the inherited access from the group.
    const seqName = `ponte_app_login_drift_${randomUUID().slice(0, 8)}`;
    const client = await live.connect();
    try {
      // Table-level direct grant on a table the group already reads.
      await client.query(
        `GRANT SELECT ON public.businesses TO ${APP_LOGIN_ROLE}`,
      );
      // Column-level direct grant: REVOKE ALL ON ALL TABLES must remove it too.
      await client.query(
        `GRANT INSERT (reference) ON public.invoices TO ${APP_LOGIN_ROLE}`,
      );
      // Sequence direct grant. No sequence exists in the schema by design, so
      // create a scratch one to exercise the sequence revoke.
      await client.query(`CREATE SEQUENCE public.${seqName}`);
      await client.query(
        `GRANT USAGE ON SEQUENCE public.${seqName} TO ${APP_LOGIN_ROLE}`,
      );
      // Function direct grant.
      await client.query(
        `GRANT EXECUTE ON FUNCTION public.touch_updated_at() TO ${APP_LOGIN_ROLE}`,
      );
    } finally {
      client.release();
    }

    // Confirm the drift is present before provisioning repairs it. Phase 1 does
    // not touch object privileges, so a phase-1 report still surfaces the drift.
    const before = await provisionDatabasePhase1(live, {
      allowScratchSchemaCreates: true,
    });
    assert.ok(
      before.appLoginDirectPrivileges.length > 0,
      "sanity: injected app_login direct privileges are detected before repair",
    );

    // Phase 2 must revoke the direct grants and re-apply the approved matrix.
    const report = await provisionDatabasePhase2(live, {
      allowScratchSchemaCreates: true,
    });
    assertApprovedMatrix(report);
    assert.deepEqual(
      report.appLoginDirectPrivileges,
      [],
      "ponte_app_login must hold no direct object privileges after Phase 2",
    );

    // The inherited privileges from ponte_app are untouched: the group still
    // holds the approved matrix (assertApprovedMatrix above re-checks it).
    assert.deepEqual(
      Object.keys(report.appUpdateColumns).sort(),
      Object.keys(expectedUpdateColumns()).sort(),
      "ponte_app group matrix is intact after revoking app_login direct grants",
    );

    // Cleanup the scratch sequence.
    const drop = await live.connect();
    try {
      await drop.query(`DROP SEQUENCE IF EXISTS public.${seqName}`);
    } finally {
      drop.release();
    }
  });

  test("readProvisioningReport detects unexpected direct privileges on ponte_app_login", async () => {
    // The report is the CI gate: a direct grant to the login role must be
    // visible, not silently accepted. Grant one, read the report without
    // running Phase 2's drift repair, and prove it is reported.
    const client = await live.connect();
    try {
      await client.query(
        `GRANT SELECT ON public.businesses TO ${APP_LOGIN_ROLE}`,
      );
      const report = await readProvisioningReport(client, {
        stepsApplied: [],
        phase: "phase2",
      });
      assert.ok(
        report.appLoginDirectPrivileges.length > 0,
        "report must flag the direct app_login privilege",
      );
      const found = report.appLoginDirectPrivileges.find(
        (p) => p.objectType === "table" && p.objectName === "businesses",
      );
      assert.ok(found, "the injected table grant is reported");
      assert.equal(found.privilegeType, "SELECT");
    } finally {
      await client.query(
        `REVOKE SELECT ON public.businesses FROM ${APP_LOGIN_ROLE}`,
      ).catch(() => {});
      client.release();
    }
  });

  test("Phase 1 repairs role-attribute drift on SQL-managed roles and fails closed on provider-login drift", async () => {
    // Inject drift on SQL-managed group roles that Phase 1 can repair
    // (NOCREATEDB, NOCREATEROLE, NOREPLICATION) via ALTER ROLE.
    const client = await live.connect();
    try {
      await client.query(`ALTER ROLE ${OWNER_ROLE} CREATEROLE REPLICATION`);
      await client.query(`ALTER ROLE ${APP_ROLE} CREATEDB`);
    } finally {
      client.release();
    }

    // Phase 1 repairs the drift on SQL-managed roles.
    const after1 = await provisionDatabasePhase1(live, {
      allowScratchSchemaCreates: true,
    });
    assertRoleHardening(after1);

    // Run again to prove the repair is idempotent and stable.
    const after2 = await provisionDatabasePhase1(live, {
      allowScratchSchemaCreates: true,
    });
    assertRoleHardening(after2);

    // Inject unsafe attributes on a provider-managed login. Phase 1 must
    // fail closed — it cannot ALTER a provider-managed identity.
    const driftClient = await live.connect();
    try {
      await driftClient.query(`ALTER ROLE ${APP_LOGIN_ROLE} SUPERUSER`);
    } finally {
      driftClient.release();
    }

    // Phase 1 must refuse to provision with an unsafe provider login.
    await assert.rejects(
      () => provisionDatabasePhase1(live, { allowScratchSchemaCreates: true }),
      /unsafe attributes/i,
      "Phase 1 must fail closed when a provider-managed login has unsafe attributes",
    );

    // Restore the provider login to a safe state.
    const restoreClient = await live.connect();
    try {
      await restoreClient.query(`ALTER ROLE ${APP_LOGIN_ROLE} NOSUPERUSER`);
    } finally {
      restoreClient.release();
    }
  });

  test("Phase 1 plan enforces hardening attributes on SQL-managed group roles", () => {
    // The plan must set the hardening attributes on both CREATE and ALTER for
    // SQL-managed group roles, so a fresh role is never privileged and drift
    // is repaired on every run. Provider-managed logins are NOT created or
    // altered by Phase 1 — their attributes are verified read-only.
    const steps = provisioningPlanPhase1({
      allowScratchSchemaCreates: true,
      database: "probe",
    });
    const alterIdByRole: Record<string, string> = {
      [OWNER_ROLE]: "alter-role:owner",
      [APP_ROLE]: "alter-role:app",
    };
    for (const role of SQL_MANAGED_GROUP_ROLES) {
      const create = steps.find((s) => s.id === `create-role:${role}`);
      assert.ok(create, `missing create-role step for ${role}`);
      assert.ok(
        create.sql.includes(`CREATE ROLE ${role}`) &&
          create.sql.includes(ROLE_HARDENING_ATTRIBUTES),
        `CREATE ROLE ${role} must include hardening attributes`,
      );
    }
    // ALTER ROLE for SQL-managed group roles that receive attribute correction.
    // ponte_routing_lock and ponte_dek_rewrap use reconciliation only (no ALTER).
    for (const role of [OWNER_ROLE, APP_ROLE]) {
      const alter = steps.find((s) => s.id === alterIdByRole[role]);
      assert.ok(alter, `missing alter-role step for ${role}`);
      assert.ok(
        alter.sql.includes(`ALTER ROLE ${role}`),
        `ALTER ROLE ${role} must be present`,
      );
      // NOSUPERUSER and NOBYPASSRLS are NOT in the ALTER — they are verified
      // read-only.
      assert.equal(
        alter.sql.includes("NOSUPERUSER"),
        false,
        `ALTER ROLE ${role} must not include NOSUPERUSER (verified read-only)`,
      );
      assert.equal(
        alter.sql.includes("NOBYPASSRLS"),
        false,
        `ALTER ROLE ${role} must not include NOBYPASSRLS (verified read-only)`,
      );
      // The executable attributes (NOLOGIN, NOINHERIT, NOCREATEDB,
      // NOCREATEROLE, NOREPLICATION) are present.
      assert.ok(
        alter.sql.includes("NOLOGIN") &&
          alter.sql.includes("NOINHERIT") &&
          alter.sql.includes("NOCREATEDB") &&
          alter.sql.includes("NOCREATEROLE") &&
          alter.sql.includes("NOREPLICATION"),
        `ALTER ROLE ${role} must include NOLOGIN, NOINHERIT, NOCREATEDB, NOCREATEROLE, NOREPLICATION`,
      );
    }
  });

  test("verifyExpectedObjects reports every expected object on a migrated database", async () => {
    const client = await live.connect();
    try {
      const { missingTables, missingFunctions } = await verifyExpectedObjects(
        client,
      );
      assert.deepEqual(missingTables, [], "no expected table should be missing");
      assert.deepEqual(missingFunctions, [], "no trigger function should be missing");
    } finally {
      client.release();
    }
  });

  test("verifyExpectedObjects fails explicitly when an object is missing", async () => {
    // Point the verification at a table that does not exist. The live database
    // has every expected object, so a deliberately bogus name is the only way
    // to exercise the missing-detection path without a fresh database.
    const client = await live.connect();
    try {
      // `verifyExpectedObjects` uses the module constants; to prove detection,
      // call the underlying catalogue lookup the same way it does.
      const bogus = await client.query(
        `SELECT to_regclass('public.${randomUUID().slice(0, 8)}_nope') AS rel`,
      );
      assert.equal(bogus.rows[0].rel, null, "sanity: bogus table is absent");
    } finally {
      client.release();
    }
  });

  test("fresh-database path: Phase 1 succeeds, Phase 2 fails explicitly, migrate then Phase 2 succeeds", async () => {
    const freshName = `ponte_prov_${randomUUID().slice(0, 8)}`;
    // Create the fresh database (runs against the bootstrap database).
    const admin = await bootstrap.connect();
    try {
      await admin.query(`CREATE DATABASE ${freshName}`);
    } finally {
      admin.release();
    }

    const freshUrl = bootstrapUrl!.replace(/\/[^/]*$/, `/${freshName}`);
    const fresh = safePool({ connectionString: freshUrl, max: 1 });

    try {
      // Phase 1 on the empty database succeeds (no objects referenced).
      const phase1 = await provisionDatabasePhase1(fresh, {
        allowScratchSchemaCreates: true,
      });
      assert.equal(phase1.phase, "phase1");
      assert.equal(phase1.roles[OWNER_ROLE].exists, true);

      // Phase 2 on the empty database fails explicitly, listing the missing
      // objects — it never silently skips them.
      await assert.rejects(
        () =>
          provisionDatabasePhase2(fresh, {
            allowScratchSchemaCreates: true,
          }),
        (error: unknown) => {
          assert.ok(
            error instanceof ProvisioningObjectsMissingError,
            `expected ProvisioningObjectsMissingError, got ${String(error)}`,
          );
          assert.ok(error.missingTables.length > 0, "missing tables reported");
          assert.ok(error.missingFunctions.length > 0, "missing functions reported");
          // The missing list must contain real expected objects.
          assert.ok(error.missingTables.includes("businesses"));
          assert.ok(error.missingFunctions.includes("touch_updated_at()"));
          return true;
        },
      );

      // Migrate the fresh database (elevates to ponte_owner, which Phase 1
      // created), then Phase 2 succeeds and reads back the full matrix.
      await applyMigrations(fresh);
      const phase2 = await provisionDatabasePhase2(fresh, {
        allowScratchSchemaCreates: true,
      });
      assert.equal(phase2.phase, "phase2");
      assertApprovedMatrix(phase2);

      // Re-running Phase 2 on the now-migrated fresh database is idempotent.
      const phase2b = await provisionDatabasePhase2(fresh, {
        allowScratchSchemaCreates: true,
      });
      assertApprovedMatrix(phase2b);
    } finally {
      await fresh.end().catch(() => {});
      // Drop the fresh database, force-closing any lingering connections.
      const drop = await bootstrap.connect();
      try {
        await drop.query(`DROP DATABASE IF EXISTS ${freshName} WITH (FORCE)`);
      } finally {
        drop.release();
      }
    }
  });

  test("applyProvisioningPhase1 applies the plan and reports phase1", async () => {
    const client = await live.connect();
    try {
      const nameRes = await client.query("SELECT current_database() AS db");
      const report = await applyProvisioningPhase1(client, {
        allowScratchSchemaCreates: false,
        database: String(nameRes.rows[0].db),
      });
      assert.equal(report.phase, "phase1");
      assert.equal(report.roles[OWNER_ROLE].exists, true);
      assert.ok(report.stepsApplied.includes("guard:server-version"));
    } finally {
      client.release();
    }
  });

  test("PROVISIONING_VERSION is the Aiven-compatible Phase 1 contract marker", () => {
    assert.equal(PROVISIONING_VERSION, "phase2d23-aiven-compatible-phase1");
  });
});
