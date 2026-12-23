/**
 * Managed-role membership guard — regression suite.
 *
 * Phase 1 and Phase 2 must reject every membership row that touches
 * `ponte_owner`, `ponte_app`, `ponte_migrator`, `ponte_app_login` or
 * `ponte_rewrap_operator` and is not part of the approved graph: wrong
 * member, wrong parent, wrong options or wrong grantor. A rejection must be
 * read-only — the full membership catalogue is compared before and after
 * every failed run.
 *
 * Role memberships are cluster-wide, so each test undoes what it injected and
 * the suite asserts at the end that it left the shared graph as it found it.
 */

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { safePool } from "./helpers/safe-pool";
import { applyMigrations } from "../scripts/migrate";
import { runDatabaseOperation } from "../scripts/database-operation-runner";
import {
  AIVEN_ADMIN_ROLE,
  AIVEN_GRANTOR_ROLE,
  ANCHOR_CONFIRMER_ROLE,
  ANCHOR_CONFIRM_ROLE,
  ANCHOR_OPERATOR_ROLE,
  ANCHOR_TRANSITION_ROLE,
  APP_LOGIN_ROLE,
  APP_ROLE,
  MEMBERSHIP_GUARDED_ROLES,
  MEMBERSHIP_PREFLIGHT_STEP,
  MEMBERSHIP_VERIFY_STEP,
  MIGRATOR_ROLE,
  OWNER_ROLE,
  PERMANENT_MEMBERSHIPS,
  PROVIDER_MANAGED_LOGIN_ROLES,
  REWRAP_OPERATOR_ROLE,
  SQL_MANAGED_GROUP_ROLES,
  applyProvisioningPhase1,
  applyProvisioningPhase2,
  provisionDatabasePhase1,
  provisionDatabasePhase2,
  provisioningPlanPhase1,
  provisioningPlanPhase2,
} from "../src/server/database-provisioning";
import { ProvisioningFailureError } from "../src/server/provisioning-failure";

const bootstrapUrl = process.env.PONTE_BOOTSTRAP_DATABASE_URL;
const OUTSIDER = "ponte_guard_outsider";
const NEON_ADMIN = "ponte_guard_neon_admin";
const HARD = "NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS";
const ADMIN_ATTRIBUTES =
  "LOGIN CREATEROLE CREATEDB REPLICATION NOSUPERUSER NOBYPASSRLS";
const SQL_CREATED_ROLES = [
  ...SQL_MANAGED_GROUP_ROLES,
  ANCHOR_TRANSITION_ROLE,
  ANCHOR_OPERATOR_ROLE,
  ANCHOR_CONFIRM_ROLE,
  ANCHOR_CONFIRMER_ROLE,
];
const MANAGED_ROLES = [...SQL_CREATED_ROLES, ...PROVIDER_MANAGED_LOGIN_ROLES];
const options = { allowScratchSchemaCreates: true };

type Row = {
  role: string;
  member: string;
  grantor: string;
  admin: boolean;
  inherit: boolean;
  set: boolean;
};
type Shape = { inherit: boolean; set: boolean; admin: boolean };

let bootstrap: Pool;
let bootstrapUser = "";
let createdPostgres = false;
let initialGraph: Row[] = [];

/** Every membership row involving a managed role, in either direction. */
async function graph(): Promise<Row[]> {
  const result = await bootstrap.query(
    `SELECT r.rolname::text AS role, m.rolname::text AS member,
            g.rolname::text AS grantor, am.admin_option AS admin,
            am.inherit_option AS inherit, am.set_option AS set
       FROM pg_auth_members am
       JOIN pg_roles r ON r.oid = am.roleid
       JOIN pg_roles m ON m.oid = am.member
       JOIN pg_roles g ON g.oid = am.grantor
      WHERE r.rolname = ANY($1) OR m.rolname = ANY($1)
      ORDER BY 1, 2, 3`,
    [MANAGED_ROLES],
  );
  return result.rows as Row[];
}

const withOptions = (shape: Shape) =>
  `WITH INHERIT ${shape.inherit}, SET ${shape.set}, ADMIN ${shape.admin}`;

/** Runs statements on one connection, optionally as another role. */
async function run(statements: string[], asRole?: string): Promise<void> {
  const client = await bootstrap.connect();
  try {
    if (asRole) await client.query(`SET ROLE ${asRole}`);
    for (const sql of statements) await client.query(sql);
  } finally {
    await client.query("RESET ROLE").catch(() => {});
    client.release();
  }
}

/** Asserts a run is refused by the preflight and changed no membership. */
async function assertRefused(
  provision: () => Promise<unknown>,
  expected: RegExp,
  label: string,
): Promise<void> {
  const injected = await graph();
  await assert.rejects(provision, (error: unknown) => {
    assert.ok(error instanceof ProvisioningFailureError, `${label}: ${error}`);
    assert.equal(error.stage, MEMBERSHIP_PREFLIGHT_STEP, label);
    assert.match(error.message, expected, label);
    assert.match(error.message, /nothing was revoked/, label);
    return true;
  });
  assert.deepEqual(
    await graph(),
    injected,
    `${label}: a refused run must not change any membership`,
  );
}

/** Injects drift, asserts both phases refuse it, then undoes it. */
async function refusedByBothPhases(input: {
  label: string;
  inject: () => Promise<void>;
  undo: () => Promise<void>;
  expected: RegExp;
}): Promise<void> {
  const clean = await graph();
  try {
    await input.inject();
    await assertRefused(
      () => provisionDatabasePhase1(bootstrap, options),
      input.expected,
      `${input.label} (Phase 1)`,
    );
    await assertRefused(
      () => provisionDatabasePhase2(bootstrap, options),
      input.expected,
      `${input.label} (Phase 2)`,
    );
  } finally {
    await input.undo();
  }
  assert.deepEqual(await graph(), clean, `${input.label}: fixture not undone`);
}

function poolAs(user: string, database: string): Pool {
  const url = new URL(bootstrapUrl!);
  return safePool({
    host: url.hostname,
    port: Number(url.port || 5432),
    user,
    database,
    max: 1,
  });
}

async function dropRole(role: string): Promise<void> {
  const exists = await bootstrap.query(
    "SELECT 1 FROM pg_roles WHERE rolname = $1",
    [role],
  );
  if (!exists.rowCount) return;
  for (const managed of MANAGED_ROLES) {
    await run([`REVOKE ${managed} FROM ${role} CASCADE`]);
  }
  await run([`DROP OWNED BY ${role} CASCADE`, `DROP ROLE ${role}`]);
}

/**
 * Runs `body` with a genuinely non-superuser administrator that owns a fresh
 * database, holding the automatic ADMIN-only row on every SQL-created role.
 * The superuser-granted permanent edges are removed first, so the ones under
 * test are those the administrator itself grants, as in production.
 */
async function withAdministrator(
  admin: string,
  grantLogins: () => Promise<void>,
  body: (pool: Pool) => Promise<void>,
): Promise<void> {
  const database = `ponte_guard_${randomUUID().slice(0, 8)}`;
  let pool: Pool | undefined;
  try {
    await run([`CREATE ROLE ${admin} ${ADMIN_ATTRIBUTES}`]);
    for (const edge of PERMANENT_MEMBERSHIPS) {
      await run([`REVOKE ${edge.role} FROM ${edge.member} CASCADE`]);
    }
    for (const role of SQL_CREATED_ROLES) {
      await run([
        `GRANT ${role} TO ${admin} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`,
      ]);
    }
    await grantLogins();
    await run([`CREATE DATABASE ${database} OWNER ${admin}`]);
    pool = poolAs(admin, database);
    const identity = await pool.query(
      "SELECT rolsuper FROM pg_roles WHERE rolname = current_user",
    );
    assert.equal(identity.rows[0].rolsuper, false);
    await body(pool);
  } finally {
    await pool?.end().catch(() => {});
    await run([`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`]);
    await dropRole(admin);
    await provisionDatabasePhase1(bootstrap, options);
  }
  assert.deepEqual(await graph(), initialGraph, "shared graph not restored");
}

/** The observed Aiven control-plane rows, optionally with one deviation. */
async function grantAivenLogins(
  deviation?: { role: string } & Partial<Shape>,
): Promise<void> {
  for (const role of PROVIDER_MANAGED_LOGIN_ROLES) {
    const shape = { inherit: true, set: true, admin: true };
    if (deviation?.role === role) Object.assign(shape, deviation);
    await run(
      [
        `GRANT ${role} TO ${AIVEN_ADMIN_ROLE} ${withOptions(shape)} GRANTED BY ${AIVEN_GRANTOR_ROLE}`,
      ],
      AIVEN_GRANTOR_ROLE,
    );
  }
}

async function removePostgresFixture(): Promise<void> {
  for (const role of PROVIDER_MANAGED_LOGIN_ROLES) {
    await run([`REVOKE ${role} FROM ${AIVEN_GRANTOR_ROLE} CASCADE`]);
  }
}

async function installPostgresFixture(): Promise<void> {
  for (const role of PROVIDER_MANAGED_LOGIN_ROLES) {
    await run([`GRANT ${role} TO ${AIVEN_GRANTOR_ROLE} WITH ADMIN TRUE`]);
  }
}

before(async () => {
  if (!bootstrapUrl) return;
  bootstrap = safePool({ connectionString: bootstrapUrl, max: 2 });
  bootstrapUser = (await bootstrap.query("SELECT current_user::text AS u"))
    .rows[0].u;
  for (const role of [OUTSIDER, NEON_ADMIN]) await dropRole(role);
  await run([`CREATE ROLE ${OUTSIDER} NOLOGIN ${HARD}`]);
  const postgres = await bootstrap.query(
    "SELECT 1 FROM pg_roles WHERE rolname = $1",
    [AIVEN_GRANTOR_ROLE],
  );
  if (!postgres.rowCount) {
    await run([`CREATE ROLE ${AIVEN_GRANTOR_ROLE} SUPERUSER NOLOGIN`]);
    createdPostgres = true;
  }
  await provisionDatabasePhase1(bootstrap, options);
  initialGraph = await graph();
});

after(async () => {
  if (!bootstrap) return;
  try {
    assert.deepEqual(
      await graph(),
      initialGraph,
      "the suite must leave the shared membership graph as it found it",
    );
  } finally {
    await dropRole(OUTSIDER);
    if (createdPostgres) await run([`DROP ROLE ${AIVEN_GRANTOR_ROLE}`]);
    await bootstrap.end().catch(() => {});
  }
});

test("the guard is read-only and brackets both phases", () => {
  const planOptions = { ...options, database: "unused", aivenDirect: true };
  for (const plan of [
    provisioningPlanPhase1(planOptions),
    provisioningPlanPhase2(planOptions),
  ]) {
    const ids = plan.map((step) => step.id);
    const preflight = ids.indexOf(MEMBERSHIP_PREFLIGHT_STEP);
    assert.ok(preflight >= 0);
    assert.equal(ids.at(-1), MEMBERSHIP_VERIFY_STEP);
    const mutation = /^\s*(GRANT|REVOKE|ALTER|CREATE|DROP|SET)\b/m;
    for (const step of plan.slice(0, preflight)) {
      assert.doesNotMatch(step.sql, mutation, `${step.id} precedes the guard`);
    }
    for (const step of plan) {
      if (
        step.id === MEMBERSHIP_PREFLIGHT_STEP ||
        step.id === MEMBERSHIP_VERIFY_STEP
      ) {
        assert.doesNotMatch(step.sql, mutation);
        assert.doesNotMatch(step.sql, /\bEXECUTE\b/);
      }
    }
  }
});

test("NOINHERIT on ponte_rewrap_operator is the only provider-login ALTER ROLE", () => {
  const planOptions = { ...options, database: "unused", aivenDirect: true };
  const statements = [
    ...provisioningPlanPhase1(planOptions),
    ...provisioningPlanPhase2(planOptions),
  ].flatMap((step) =>
    // Drop SQL comments, then collect ALTER ROLE statements.
    (step.sql.replace(/--.*$/gm, "").match(/ALTER (?:ROLE|USER)[^;]*;/g) ?? []),
  );
  const providerAlters = statements.filter((sql) =>
    PROVIDER_MANAGED_LOGIN_ROLES.some((role) =>
      new RegExp(`\\b${role}\\b`).test(sql),
    ),
  );
  assert.deepEqual(providerAlters, [
    `ALTER ROLE ${REWRAP_OPERATOR_ROLE} NOINHERIT;`,
  ]);
});

describe(
  "managed-role membership guard",
  { skip: bootstrapUrl ? false : "PONTE_BOOTSTRAP_DATABASE_URL not set" },
  () => {
    test("superuser (Neon-style) provisioning passes both phases twice with an unchanged graph", async () => {
      for (let i = 0; i < 2; i += 1) {
        await provisionDatabasePhase1(bootstrap, options);
        await provisionDatabasePhase2(bootstrap, options);
        assert.deepEqual(await graph(), initialGraph);
      }
      assert.deepEqual(
        initialGraph.map((row) => `${row.member}->${row.role}`).sort(),
        PERMANENT_MEMBERSHIPS.map((e) => `${e.member}->${e.role}`).sort(),
      );
    });

    for (const role of MEMBERSHIP_GUARDED_ROLES) {
      test(`an unexpected member of ${role} is refused, whatever its options`, async () => {
        for (const shape of [
          { inherit: true, set: true, admin: false },
          { inherit: true, set: false, admin: false },
          { inherit: false, set: true, admin: false },
          { inherit: false, set: false, admin: false },
          { inherit: false, set: false, admin: true },
        ]) {
          await refusedByBothPhases({
            label: `${OUTSIDER} in ${role} ${withOptions(shape)}`,
            inject: () =>
              run([`GRANT ${role} TO ${OUTSIDER} ${withOptions(shape)}`]),
            undo: () => run([`REVOKE ${role} FROM ${OUTSIDER}`]),
            expected: new RegExp(
              `${role} has unexpected members: member ${OUTSIDER}, role ${role}, grantor ${bootstrapUser}, ADMIN=${shape.admin}, INHERIT=${shape.inherit}, SET=${shape.set}`,
            ),
          });
        }
      });

      test(`an unexpected parent membership of ${role} is refused`, async () => {
        for (const shape of [
          { inherit: true, set: true, admin: false },
          { inherit: false, set: false, admin: true },
        ]) {
          await refusedByBothPhases({
            label: `${role} in ${OUTSIDER}`,
            inject: () =>
              run([`GRANT ${OUTSIDER} TO ${role} ${withOptions(shape)}`]),
            undo: () => run([`REVOKE ${OUTSIDER} FROM ${role}`]),
            expected: new RegExp(
              `${role} has an unexpected parent membership: member ${role}, role ${OUTSIDER}`,
            ),
          });
        }
      });
    }

    test("an unapproved edge between two managed roles is refused", async () => {
      for (const [member, role] of [
        [APP_LOGIN_ROLE, OWNER_ROLE],
        [APP_ROLE, OWNER_ROLE],
        [APP_LOGIN_ROLE, MIGRATOR_ROLE],
        [MIGRATOR_ROLE, APP_ROLE],
        [REWRAP_OPERATOR_ROLE, OWNER_ROLE],
        [OWNER_ROLE, REWRAP_OPERATOR_ROLE],
      ]) {
        await refusedByBothPhases({
          label: `${member} in ${role}`,
          inject: () =>
            run([`GRANT ${role} TO ${member} WITH INHERIT FALSE, SET TRUE`]),
          undo: () => run([`REVOKE ${role} FROM ${member}`]),
          expected: new RegExp(`${role} has unexpected members: member ${member}`),
        });
      }
    });

    test("an approved edge with any wrong option is refused, not corrected", async () => {
      for (const edge of PERMANENT_MEMBERSHIPS) {
        const approved = { inherit: edge.inherit, set: edge.set, admin: false };
        for (const wrong of [
          { ...approved, inherit: !approved.inherit },
          { ...approved, set: !approved.set },
          { ...approved, admin: true },
        ]) {
          const regrant = (shape: Shape) =>
            run([
              `REVOKE ${edge.role} FROM ${edge.member}`,
              `GRANT ${edge.role} TO ${edge.member} ${withOptions(shape)}`,
            ]);
          await refusedByBothPhases({
            label: `${edge.member} in ${edge.role} ${withOptions(wrong)}`,
            inject: () => regrant(wrong),
            undo: () => regrant(approved),
            expected: new RegExp(
              `${edge.member} membership of ${edge.role} has unexpected options or an unexpected grantor`,
            ),
          });
        }
      }
    });

    test("an approved edge duplicated by an unexpected grantor is refused", async () => {
      for (const edge of PERMANENT_MEMBERSHIPS.filter(
        (e) => e.role === APP_ROLE || e.role === OWNER_ROLE,
      )) {
        await refusedByBothPhases({
          label: `${edge.member} in ${edge.role} granted by ${OUTSIDER}`,
          inject: async () => {
            await run([
              `GRANT ${edge.role} TO ${OUTSIDER} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`,
            ]);
            await run(
              [
                `GRANT ${edge.role} TO ${edge.member} WITH INHERIT ${edge.inherit}, SET ${edge.set}`,
              ],
              OUTSIDER,
            );
          },
          undo: () => run([`REVOKE ${edge.role} FROM ${OUTSIDER} CASCADE`]),
          // Two rows: the grantor's own membership AND the correctly-shaped
          // duplicate edge, which only its grantor gives away.
          expected: /2 unexpected row\(s\)/,
        });
      }
    });

    test("Phase 2 refuses a missing approved edge and points to Phase 1", async () => {
      for (const edge of PERMANENT_MEMBERSHIPS) {
        await run([`REVOKE ${edge.role} FROM ${edge.member}`]);
        try {
          await assert.rejects(
            () => provisionDatabasePhase2(bootstrap, options),
            new RegExp(
              `approved membership of ${edge.member} in ${edge.role} is missing; run Phase 1`,
            ),
          );
        } finally {
          await provisionDatabasePhase1(bootstrap, options);
        }
        assert.deepEqual(await graph(), initialGraph);
      }
    });

    test("the superuser provisioner may not be a member of ponte_rewrap_operator", async () => {
      for (const shape of [
        { inherit: true, set: true, admin: false },
        { inherit: true, set: false, admin: false },
        { inherit: false, set: true, admin: false },
        { inherit: true, set: true, admin: true },
      ]) {
        await refusedByBothPhases({
          label: `provisioner in ${REWRAP_OPERATOR_ROLE} ${withOptions(shape)}`,
          inject: () =>
            run([
              `GRANT ${REWRAP_OPERATOR_ROLE} TO ${bootstrapUser} ${withOptions(shape)}`,
            ]),
          undo: () =>
            run([`REVOKE ${REWRAP_OPERATOR_ROLE} FROM ${bootstrapUser}`]),
          expected: new RegExp(
            `${REWRAP_OPERATOR_ROLE} has unexpected members: member ${bootstrapUser}`,
          ),
        });
      }
    });

    test("a non-avnadmin provisioner needs exactly the automatic ADMIN-only row on ponte_rewrap_operator", async () => {
      const grant = (shape: Shape) =>
        run([
          `GRANT ${REWRAP_OPERATOR_ROLE} TO ${NEON_ADMIN} ${withOptions(shape)}`,
        ]);
      const automatic = { inherit: false, set: false, admin: true };
      await withAdministrator(
        NEON_ADMIN,
        () => grant(automatic),
        async (pool) => {
          for (const wrong of [
            { ...automatic, inherit: true },
            { ...automatic, set: true },
            { inherit: true, set: true, admin: true },
          ]) {
            await grant(wrong);
            await assertRefused(
              () => provisionDatabasePhase1(pool, options),
              new RegExp(
                `${REWRAP_OPERATOR_ROLE} has unexpected members: member ${NEON_ADMIN}`,
              ),
              `${NEON_ADMIN} ${withOptions(wrong)}`,
            );
          }
          await grant(automatic);
          await provisionDatabasePhase1(pool, options);
          await applyMigrations(pool);
          await provisionDatabasePhase2(pool, options);
        },
      );
    });

    test("the superuser provisioner's own ponte_owner row must be exactly the temporary elevation", async () => {
      // Revoking an ADMIN row cascades to the migrator edge, which the same
      // superuser granted, so the fixture puts that edge back.
      const undoOwnRow = () =>
        run([
          `REVOKE ${OWNER_ROLE} FROM ${bootstrapUser} CASCADE`,
          `GRANT ${OWNER_ROLE} TO ${MIGRATOR_ROLE} WITH INHERIT FALSE, SET TRUE`,
        ]);

      // Every option combination except the elevation itself (SET only) and
      // PostgreSQL's automatic ADMIN-only row.
      for (const shape of [
        { inherit: false, set: false, admin: false },
        { inherit: true, set: false, admin: false },
        { inherit: true, set: true, admin: false },
        { inherit: false, set: true, admin: true },
        { inherit: true, set: false, admin: true },
        { inherit: true, set: true, admin: true },
      ]) {
        await refusedByBothPhases({
          label: `provisioner in ${OWNER_ROLE} ${withOptions(shape)}`,
          inject: () =>
            run([
              `GRANT ${OWNER_ROLE} TO ${bootstrapUser} ${withOptions(shape)}`,
            ]),
          undo: undoOwnRow,
          expected: new RegExp(
            `${OWNER_ROLE} has unexpected members: member ${bootstrapUser}, role ${OWNER_ROLE}, grantor ${bootstrapUser}, ADMIN=${shape.admin}, INHERIT=${shape.inherit}, SET=${shape.set}`,
          ),
        });
      }

      // Exact options, but granted by a third party. Its own ADMIN row is the
      // second unexpected row; the elevation-shaped one must be counted too.
      await refusedByBothPhases({
        label: `provisioner in ${OWNER_ROLE} granted by ${OUTSIDER}`,
        inject: async () => {
          await run([
            `GRANT ${OWNER_ROLE} TO ${OUTSIDER} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`,
          ]);
          await run(
            [`GRANT ${OWNER_ROLE} TO ${bootstrapUser} WITH INHERIT FALSE, SET TRUE`],
            OUTSIDER,
          );
        },
        undo: () => run([`REVOKE ${OWNER_ROLE} FROM ${OUTSIDER} CASCADE`]),
        expected: /2 unexpected row\(s\)/,
      });

      // The exact elevation is still tolerated and cleaned up by both phases.
      for (const provision of [provisionDatabasePhase1, provisionDatabasePhase2]) {
        await run([
          `GRANT ${OWNER_ROLE} TO ${bootstrapUser} WITH INHERIT FALSE, SET TRUE`,
        ]);
        assert.equal((await graph()).length, initialGraph.length + 1);
        await provision(bootstrap, options);
        assert.deepEqual(await graph(), initialGraph);
      }
    });

    test("a non-superuser provisioner's own ponte_owner row must be exactly the temporary elevation", async () => {
      await withAdministrator(
        NEON_ADMIN,
        () =>
          run([
            `GRANT ${REWRAP_OPERATOR_ROLE} TO ${NEON_ADMIN} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`,
          ]),
        async (pool) => {
          await provisionDatabasePhase1(pool, options);
          await applyMigrations(pool);
          await provisionDatabasePhase2(pool, options);
          const clean = await graph();
          const phases = [
            ["Phase 1", () => provisionDatabasePhase1(pool, options)],
            ["Phase 2", () => provisionDatabasePhase2(pool, options)],
          ] as const;
          const refused = async (label: string, expected: RegExp) => {
            for (const [phase, provision] of phases) {
              await assertRefused(provision, expected, `${label} (${phase})`);
            }
          };

          // Self-granted, as the real elevation is, with wrong options.
          for (const [inherit, set] of [
            [true, true],
            [true, false],
            [false, false],
          ]) {
            await pool.query(
              `GRANT ${OWNER_ROLE} TO current_user WITH INHERIT ${inherit}, SET ${set}`,
            );
            await refused(
              `self-grant INHERIT ${inherit}, SET ${set}`,
              new RegExp(
                `${OWNER_ROLE} has unexpected members: member ${NEON_ADMIN}, role ${OWNER_ROLE}, grantor ${NEON_ADMIN}, ADMIN=false, INHERIT=${inherit}, SET=${set}; 1 unexpected`,
              ),
            );
            await pool.query(
              `REVOKE ${OWNER_ROLE} FROM ${NEON_ADMIN} GRANTED BY ${NEON_ADMIN}`,
            );
          }
          assert.deepEqual(await graph(), clean);

          // Exact options, wrong grantor: a third party.
          await run([
            `GRANT ${OWNER_ROLE} TO ${OUTSIDER} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`,
          ]);
          await run(
            [`GRANT ${OWNER_ROLE} TO ${NEON_ADMIN} WITH INHERIT FALSE, SET TRUE`],
            OUTSIDER,
          );
          await refused(`granted by ${OUTSIDER}`, /2 unexpected row\(s\)/);
          await run([`REVOKE ${OWNER_ROLE} FROM ${OUTSIDER} CASCADE`]);
          assert.deepEqual(await graph(), clean);

          // The exact elevation is tolerated and cleaned up by both phases.
          for (const [phase, provision] of phases) {
            await pool.query(
              `GRANT ${OWNER_ROLE} TO current_user WITH INHERIT FALSE, SET TRUE`,
            );
            assert.equal((await graph()).length, clean.length + 1, phase);
            await provision();
            assert.deepEqual(await graph(), clean, phase);
          }

          // Exact options, wrong grantor: the bootstrap superuser. That grant
          // would merge into the automatic ADMIN row, so replace the row.
          await run([
            `REVOKE ${OWNER_ROLE} FROM ${NEON_ADMIN} CASCADE`,
            `GRANT ${OWNER_ROLE} TO ${NEON_ADMIN} WITH INHERIT FALSE, SET TRUE`,
          ]);
          await refused(
            `granted by ${bootstrapUser}`,
            new RegExp(
              `${OWNER_ROLE} has unexpected members: member ${NEON_ADMIN}, role ${OWNER_ROLE}, grantor ${bootstrapUser}, ADMIN=false, INHERIT=false, SET=true`,
            ),
          );
        },
      );
    });

    test("provisioner exceptions never cover a managed role, so they cannot mask a wrong permanent edge", async () => {
      const database = new URL(bootstrapUrl!).pathname.slice(1);
      const guards = [
        ...provisioningPlanPhase1({ ...options, database }),
        ...provisioningPlanPhase2({ ...options, database }),
      ].filter(
        (step) =>
          step.id === MEMBERSHIP_PREFLIGHT_STEP ||
          step.id === MEMBERSHIP_VERIFY_STEP,
      );
      assert.equal(guards.length, 4);

      const connectedAs = async (member: string, selfGrants: string[]) => {
        const pool = poolAs(member, database);
        try {
          await run([
            `REVOKE ${OWNER_ROLE} FROM ${member}`,
            `GRANT ${OWNER_ROLE} TO ${member} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`,
          ]);
          for (const selfGrant of ["", ...selfGrants]) {
            if (selfGrant) {
              await pool.query(
                `GRANT ${OWNER_ROLE} TO current_user WITH ${selfGrant}`,
              );
            }
            const label = `${member} connected, self-grant "${selfGrant}"`;
            const expected = new RegExp(
              `member ${member}, role ${OWNER_ROLE}, grantor`,
            );
            await assertRefused(
              () => provisionDatabasePhase1(pool, options),
              expected,
              `${label} (Phase 1)`,
            );
            await assertRefused(
              () => provisionDatabasePhase2(pool, options),
              expected,
              `${label} (Phase 2)`,
            );
            // The strict final checks must refuse it on their own as well.
            for (const guard of guards) {
              await assert.rejects(() => pool.query(guard.sql), expected, label);
            }
          }
        } finally {
          await pool.end().catch(() => {});
          await run([`REVOKE ${OWNER_ROLE} FROM ${member} CASCADE`]);
          await provisionDatabasePhase1(bootstrap, options);
        }
        assert.deepEqual(await graph(), initialGraph);
      };
      const selfGrants = [
        "INHERIT FALSE, SET TRUE",
        "INHERIT TRUE, SET TRUE",
      ];
      await connectedAs(MIGRATOR_ROLE, selfGrants);
      await connectedAs(APP_LOGIN_ROLE, selfGrants);

      // A login wrongly made superuser needs no ADMIN row, so this
      // elevation-shaped row stands alone and only the exclusion refuses it.
      const pool = poolAs(APP_LOGIN_ROLE, database);
      try {
        await run([
          `ALTER ROLE ${APP_LOGIN_ROLE} SUPERUSER`,
          `GRANT ${OWNER_ROLE} TO ${APP_LOGIN_ROLE} WITH INHERIT FALSE, SET TRUE`,
        ]);
        const injected = await graph();
        const expected = new RegExp(
          `${OWNER_ROLE} has unexpected members: member ${APP_LOGIN_ROLE}, .*; 1 unexpected`,
        );
        for (const guard of guards) {
          await assert.rejects(() => pool.query(guard.sql), expected);
        }
        await assertRefused(
          () => provisionDatabasePhase2(pool, options),
          expected,
          "superuser ponte_app_login (Phase 2)",
        );
        assert.deepEqual(await graph(), injected);
      } finally {
        await pool.end().catch(() => {});
        await run([
          `ALTER ROLE ${APP_LOGIN_ROLE} NOSUPERUSER`,
          `REVOKE ${OWNER_ROLE} FROM ${APP_LOGIN_ROLE}`,
        ]);
      }
      assert.deepEqual(await graph(), initialGraph);
    });

    test("the exact Aiven avnadmin pattern passes both phases twice with an unchanged graph", async () => {
      await installPostgresFixture();
      try {
        // Restored to `initialGraph` only after the fixture rows are gone.
        const shared = initialGraph;
        initialGraph = await graph();
        try {
          await withAdministrator(
            AIVEN_ADMIN_ROLE,
            () => grantAivenLogins(),
            async (pool) => {
              const aiven = { ...options, aivenDirect: true };
              await provisionDatabasePhase1(pool, aiven);
              const provisioned = await graph();
              for (const role of PROVIDER_MANAGED_LOGIN_ROLES) {
                assert.deepEqual(
                  provisioned.filter(
                    (r) => r.role === role && r.member === AIVEN_ADMIN_ROLE,
                  ),
                  [
                    {
                      role,
                      member: AIVEN_ADMIN_ROLE,
                      grantor: AIVEN_GRANTOR_ROLE,
                      admin: true,
                      inherit: true,
                      set: true,
                    },
                  ],
                );
              }
              await applyMigrations(pool);
              await provisionDatabasePhase2(pool, options);
              await provisionDatabasePhase1(pool, aiven);
              await provisionDatabasePhase2(pool, options);
              assert.deepEqual(await graph(), provisioned);

              // avnadmin's own ponte_owner self-grant: refused and left alone
              // with INHERIT TRUE, cleaned up when it is the exact elevation.
              for (const provision of [
                () => provisionDatabasePhase1(pool, aiven),
                () => provisionDatabasePhase2(pool, options),
              ]) {
                await pool.query(
                  `GRANT ${OWNER_ROLE} TO current_user WITH INHERIT TRUE, SET TRUE`,
                );
                await assertRefused(
                  provision,
                  new RegExp(
                    `${OWNER_ROLE} has unexpected members: member ${AIVEN_ADMIN_ROLE}, role ${OWNER_ROLE}, grantor ${AIVEN_ADMIN_ROLE}, ADMIN=false, INHERIT=true, SET=true`,
                  ),
                  "avnadmin self-grant with INHERIT TRUE",
                );
                await pool.query(
                  `GRANT ${OWNER_ROLE} TO current_user WITH INHERIT FALSE, SET TRUE`,
                );
                assert.equal((await graph()).length, provisioned.length + 1);
                await provision();
                assert.deepEqual(await graph(), provisioned);
              }
            },
          );
        } finally {
          initialGraph = shared;
        }
      } finally {
        await removePostgresFixture();
      }
    });

    test("avnadmin rows with any wrong option or grantor are refused on every provider login", async (t) => {
      if (bootstrapUser === AIVEN_GRANTOR_ROLE) {
        t.skip("needs a bootstrap superuser that is not named postgres");
        return;
      }
      await installPostgresFixture();
      const shared = initialGraph;
      initialGraph = await graph();
      try {
        await withAdministrator(
          AIVEN_ADMIN_ROLE,
          () => grantAivenLogins(),
          async (pool) => {
            for (const role of PROVIDER_MANAGED_LOGIN_ROLES) {
              const refused = (label: string) =>
                assertRefused(
                  () =>
                    provisionDatabasePhase1(pool, {
                      ...options,
                      aivenDirect: true,
                    }),
                  new RegExp(
                    `${role} has an Aiven administrator membership with unexpected options or an unexpected grantor`,
                  ),
                  label,
                );
              const revoke = () =>
                run([
                  `REVOKE ${role} FROM ${AIVEN_ADMIN_ROLE} GRANTED BY ${AIVEN_GRANTOR_ROLE}`,
                ], AIVEN_GRANTOR_ROLE);
              for (const wrong of ["inherit", "set", "admin"] as const) {
                await revoke();
                await grantAivenLogins({ role, [wrong]: false });
                await refused(`avnadmin in ${role} with ${wrong}=false`);
              }
              // Correct options, but granted by the bootstrap superuser.
              await revoke();
              await run([
                `GRANT ${role} TO ${AIVEN_ADMIN_ROLE} WITH INHERIT TRUE, SET TRUE, ADMIN TRUE`,
              ]);
              await refused(`avnadmin in ${role} granted by ${bootstrapUser}`);
              await run([`REVOKE ${role} FROM ${AIVEN_ADMIN_ROLE}`]);
              await grantAivenLogins();
            }
          },
        );
      } finally {
        initialGraph = shared;
        await removePostgresFixture();
      }
    });

    test("a failure inside any temporary elevation leaves no membership or privilege behind", async () => {
      const database = new URL(bootstrapUrl!).pathname.slice(1);
      const planOptions = { ...options, database };
      const elevated = [
        ...provisioningPlanPhase1(planOptions).map((step) => ({
          step,
          apply: applyProvisioningPhase1,
        })),
        ...provisioningPlanPhase2(planOptions).map((step) => ({
          step,
          apply: applyProvisioningPhase2,
        })),
      ].filter(({ step }) => /^SET LOCAL ROLE /m.test(step.sql));
      assert.ok(elevated.length >= 4, "every owner context must be covered");

      const privileges = async () =>
        (
          await bootstrap.query(
            `SELECT (SELECT nspacl::text FROM pg_namespace WHERE nspname = 'public') AS schema_acl,
                    (SELECT datacl::text FROM pg_database WHERE datname = current_database()) AS database_acl,
                    (SELECT array_agg(defaclacl::text ORDER BY oid) FROM pg_default_acl) AS default_acl`,
          )
        ).rows[0];

      const before = await privileges();
      for (const { step, apply } of elevated) {
        const client = await bootstrap.connect();
        try {
          const failing = {
            query: (sql: string, values?: unknown[]) =>
              client.query(
                sql === step.sql
                  ? sql.replace("\nRESET ROLE;", "\nSELECT 1/0;\nRESET ROLE;")
                  : sql,
                values as never[],
              ),
          };
          await assert.rejects(
            () => apply(failing, planOptions),
            /division by zero/,
            step.id,
          );
          const state = await client.query(
            `SELECT current_user = session_user AS reset,
                    to_regclass('pg_temp.ponte_membership_snapshot') IS NULL AS no_snapshot`,
          );
          assert.deepEqual(state.rows[0], { reset: true, no_snapshot: true });
        } finally {
          client.release();
        }
        assert.deepEqual(await graph(), initialGraph, step.id);
        assert.deepEqual(await privileges(), before, step.id);
      }
      await provisionDatabasePhase1(bootstrap, options);
      await provisionDatabasePhase2(bootstrap, options);
    });

    test("the operations runner reports the row for both phases without leaking an unusual role name", async () => {
      const odd = `"ponte guard password=hunter2"`;
      await run([
        `CREATE ROLE ${odd} NOLOGIN`,
        `GRANT ${OWNER_ROLE} TO ${odd}`,
      ]);
      try {
        for (const [operation, phase] of [
          ["provision-roles-phase-1", 1],
          ["provision-roles-phase-2", 2],
        ] as const) {
          const result = await runDatabaseOperation(
            bootstrap,
            { operation },
            {
              verifyMigrations: async () => ({
                recorded: [],
                pending: [],
                ledgerPresent: true,
              }),
              provisionRoles: (pool, which) =>
                which === "phase1"
                  ? provisionDatabasePhase1(pool, options)
                  : provisionDatabasePhase2(pool, options),
            },
          );
          assert.equal(result.ok, false);
          const line = result.lines.join("\n");
          assert.match(
            line,
            new RegExp(
              `phase ${phase} failed during ${MEMBERSHIP_PREFLIGHT_STEP} \\[P0001\\]: ${OWNER_ROLE} has unexpected members: member <non-standard role name>`,
            ),
          );
          assert.match(line, /reconcile manually/);
          assert.doesNotMatch(line, /hunter2|postgres:\/\/|SELECT|pg_roles/);
        }
      } finally {
        await run([`REVOKE ${OWNER_ROLE} FROM ${odd}`, `DROP ROLE ${odd}`]);
      }
    });
  },
);
