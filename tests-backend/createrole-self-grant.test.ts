import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Pool, type PoolClient } from "pg";
import { safePool } from "./helpers/safe-pool";
import { createRoleStatement } from "../src/server/database-provisioning";

const bootstrapUrl = process.env.PONTE_BOOTSTRAP_DATABASE_URL;

test(
  "createRoleStatement suppresses only the createrole_self_grant self-membership",
  {
    skip: bootstrapUrl
      ? false
      : "PONTE_BOOTSTRAP_DATABASE_URL not set (disposable test database required)",
  },
  async () => {
    if (!bootstrapUrl) return;

    const suffix = randomUUID().replaceAll("-", "");
    const adminRole = `ponte_cr_admin_${suffix}`;
    const targetRole = `ponte_cr_target_${suffix}`;
    const database = `ponte_cr_db_${suffix}`;
    const adminPassword = randomUUID();
    const parsed = new URL(bootstrapUrl);
    let bootstrap: Pool | undefined;
    let adminPool: Pool | undefined;
    let adminClient: PoolClient | undefined;
    let adminCreated = false;
    let databaseCreated = false;
    let targetCreated = false;

    try {
      bootstrap = safePool({ connectionString: bootstrapUrl, max: 1 });
      const bootstrapIdentity = await bootstrap.query(
        "SELECT current_user::text AS name",
      );
      const bootstrapUser = bootstrapIdentity.rows[0].name as string;

      await bootstrap.query(
        `CREATE ROLE ${adminRole} LOGIN CREATEROLE NOSUPERUSER NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${adminPassword}'`,
      );
      adminCreated = true;
      await bootstrap.query(`CREATE DATABASE ${database} OWNER ${adminRole}`);
      databaseCreated = true;

      adminPool = safePool({
        host: parsed.hostname,
        port: Number(parsed.port || 5432),
        user: adminRole,
        password: adminPassword,
        database,
        max: 1,
      });
      adminClient = await adminPool.connect();
      const identity = await adminClient.query(
        `SELECT current_user::text AS name, session_user::text AS session_name,
                rolsuper, rolcreaterole
           FROM pg_roles WHERE rolname = current_user`,
      );
      assert.deepEqual(identity.rows[0], {
        name: adminRole,
        session_name: adminRole,
        rolsuper: false,
        rolcreaterole: true,
      });

      const originalSetting = (
        await adminClient.query(
          "SELECT current_setting('createrole_self_grant') AS value",
        )
      ).rows[0].value as string;
      await adminClient.query("SET createrole_self_grant = 'inherit,set'");
      const configuredSetting = (
        await adminClient.query(
          "SELECT current_setting('createrole_self_grant') AS value",
        )
      ).rows[0].value as string;
      assert.equal(configuredSetting, "inherit,set");

      const targetExists = await bootstrap.query(
        "SELECT 1 FROM pg_roles WHERE rolname = $1",
        [targetRole],
      );
      assert.equal(targetExists.rowCount, 0, "target role must be unique");
      await adminClient.query(
        createRoleStatement(
          targetRole,
          "NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS",
        ).sql,
      );
      targetCreated = true;

      const restoredSetting = (
        await adminClient.query(
          "SELECT current_setting('createrole_self_grant') AS value",
        )
      ).rows[0].value as string;
      assert.equal(
        restoredSetting,
        configuredSetting,
        "the transaction-local override must restore the session value",
      );

      const memberships = await bootstrap.query(
        `SELECT m.rolname::text AS member, g.rolname::text AS grantor,
                g.rolsuper AS grantor_superuser,
                am.admin_option, am.inherit_option, am.set_option
           FROM pg_auth_members am
           JOIN pg_roles r ON r.oid = am.roleid
           JOIN pg_roles m ON m.oid = am.member
           JOIN pg_roles g ON g.oid = am.grantor
          WHERE r.rolname = $1
          ORDER BY m.rolname, g.rolname`,
        [targetRole],
      );
      assert.deepEqual(memberships.rows, [
        {
          member: adminRole,
          grantor: bootstrapUser,
          grantor_superuser: true,
          admin_option: true,
          inherit_option: false,
          set_option: false,
        },
      ]);
      assert.equal(
        memberships.rows.some(
          (row) =>
            row.member === adminRole &&
            row.grantor === adminRole &&
            row.admin_option === false &&
            row.inherit_option === true &&
            row.set_option === true,
        ),
        false,
        "the INHERIT/SET self-membership must be absent",
      );

      await adminClient.query("RESET createrole_self_grant");
      assert.equal(
        (
          await adminClient.query(
            "SELECT current_setting('createrole_self_grant') AS value",
          )
        ).rows[0].value,
        originalSetting,
        "RESET must restore the original session value",
      );
    } finally {
      adminClient?.release();
      await adminPool?.end().catch(() => {});
      if (bootstrap) {
        try {
          if (databaseCreated) {
            await bootstrap.query(
              `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`,
            );
          }
          if (targetCreated) {
            await bootstrap.query(
              `REVOKE ${targetRole} FROM ${adminRole} CASCADE`,
            );
            await bootstrap.query(`DROP ROLE ${targetRole}`);
          }
          if (adminCreated) {
            await bootstrap.query(`DROP ROLE ${adminRole}`);
          }
        } finally {
          await bootstrap.end().catch(() => {});
        }
      }
    }
  },
);
