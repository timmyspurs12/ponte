import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { applyMigrations, verifyMigrations } from "../scripts/migrate";
import {
  provisionDatabasePhase1,
  provisionDatabasePhase2,
} from "../src/server/database-provisioning";
import {
  assertDisposableBootstrapTarget,
  deriveDisposableDatabaseUrl,
  guardedDerivedBootstrapClient,
  guardedDerivedBootstrapPool,
  verifyDerivedDisposableDatabase,
} from "./helpers/bootstrap-target";

// The same state machine drives the real test and the database-independent
// failure-injection tests below. The generated database is never dropped:
// an OID check and a name-based DROP cannot establish atomic identity, and
// exclusive control over all privileged sessions is not established here.
type CleanupSteps = {
  connect: () => Promise<void>;
  verifyMaintenance: () => Promise<void>;
  create: () => Promise<void>;
  captureOwnership: () => Promise<void>;
  verifyTarget: (invalidate: () => void) => Promise<void>;
  closeApplication: () => Promise<void>;
  closeUpgrade: () => Promise<void>;
  verifyOwnership: () => Promise<void>;
  closeMaintenance: () => Promise<void>;
  diagnostic: (message: string) => void;
};

async function withVerifiedCleanup(
  name: string,
  steps: CleanupSteps,
  body: () => Promise<void>,
): Promise<void> {
  let created = false;
  let identitiesVerified = false;
  let identityFailed = false;
  const errors: unknown[] = [];
  try {
    await steps.connect();
    await steps.verifyMaintenance();
    await steps.create();
    created = true;
    await steps.captureOwnership();
    await steps.verifyTarget(() => {
      identityFailed = true;
    });
    identitiesVerified = true;
    await body();
  } catch (error) {
    errors.push(error);
  }

  let poolsClosed = true;
  for (const close of [steps.closeApplication, steps.closeUpgrade]) {
    try {
      await close();
    } catch (error) {
      poolsClosed = false;
      errors.push(error);
    }
  }

  if (created && identitiesVerified && !identityFailed && poolsClosed) {
    try {
      // These are diagnostic identity checks only, not authorization to drop.
      await steps.verifyMaintenance();
      await steps.verifyOwnership();
    } catch (error) {
      steps.diagnostic(
        `Cleanup not confirmed for ${name}; leave it untouched for operator review.`,
      );
      errors.push(error);
    }
  } else {
    steps.diagnostic(
      `Cleanup skipped for ${name}: creation, identity, or pool closure was not confirmed; leave it untouched for operator review.`,
    );
    if (errors.length === 0) {
      errors.push(new Error(`Cleanup safety was not confirmed for ${name}`));
    }
  }
  // Never issue DROP, even after successful verification: a privileged actor
  // could replace the database after an OID check and before a name-based DROP.
  steps.diagnostic(
    `Automatic database cleanup disabled for ${name}; leave it untouched for operator review.`,
  );
  try {
    await steps.closeMaintenance();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1)
    throw new AggregateError(
      errors,
      `Upgrade test or cleanup failed for ${name}`,
    );
}

test("upgrade cleanup decisions fail closed without a database", async (t) => {
  const cases = [
    { name: "connection failure", fail: "connect", drops: 0 },
    { name: "failure before creation", fail: "verifyMaintenance", drops: 0 },
    { name: "creation failure", fail: "create", drops: 0 },
    { name: "ownership capture failure", fail: "captureOwnership", drops: 0 },
    { name: "target identity failure", fail: "verifyTarget", drops: 0 },
    { name: "verified success", fail: "", drops: 0 },
    { name: "assertion failure after verification", fail: "body", drops: 0 },
    { name: "cleanup identity failure", fail: "reverify", drops: 0 },
    {
      name: "application pool close failure",
      fail: "closeApplication",
      drops: 0,
    },
    { name: "pool close failure", fail: "closeUpgrade", drops: 0 },
    { name: "database identity changed", fail: "verifyOwnership", drops: 0 },
    { name: "later target identity failure", fail: "laterIdentity", drops: 0 },
    {
      name: "swallowed target identity failure",
      fail: "swallowedIdentity",
      drops: 0,
    },
    { name: "drop failure injection is never reached", fail: "drop", drops: 0 },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const events: string[] = [];
      const diagnostics: string[] = [];
      let verificationCount = 0;
      let invalidate = () => {};
      const step = async (event: string) => {
        events.push(event);
        if (scenario.fail === event) throw new Error(`injected ${event}`);
      };
      const steps: CleanupSteps & { drop: () => Promise<void> } = {
        connect: () => step("connect"),
        verifyMaintenance: async () => {
          verificationCount++;
          await step(
            verificationCount === 1 ? "verifyMaintenance" : "reverify",
          );
        },
        create: () => step("create"),
        captureOwnership: () => step("captureOwnership"),
        verifyTarget: async (markInvalid) => {
          invalidate = markInvalid;
          await step("verifyTarget");
        },
        closeApplication: () => step("closeApplication"),
        closeUpgrade: () => step("closeUpgrade"),
        verifyOwnership: () => step("verifyOwnership"),
        drop: () => step("drop"),
        closeMaintenance: () => step("closeMaintenance"),
        diagnostic: (message) => diagnostics.push(message),
      };
      const run = () =>
        withVerifiedCleanup("ponte_inv_upgrade_fixture", steps, async () => {
          if (
            scenario.fail === "laterIdentity" ||
            scenario.fail === "swallowedIdentity"
          ) {
            invalidate();
            if (scenario.fail === "laterIdentity")
              throw new Error("later identity failure");
          }
          await step("body");
        });
      if (scenario.fail && scenario.fail !== "drop")
        await assert.rejects(run());
      else await run();
      assert.equal(
        events.filter((event) => event === "drop").length,
        scenario.drops,
      );
      assert.ok(events.includes("closeApplication"));
      assert.ok(events.includes("closeUpgrade"));
      assert.ok(events.includes("closeMaintenance"));
      if (
        scenario.fail === "connect" ||
        scenario.fail === "verifyMaintenance"
      ) {
        assert.ok(!events.includes("create"));
      }
      if (scenario.fail === "create")
        assert.ok(!events.includes("verifyTarget"));
      assert.ok(
        diagnostics.some((message) =>
          message.includes(
            "Automatic database cleanup disabled for ponte_inv_upgrade_fixture",
          ),
        ),
      );
      if (["", "body", "drop"].includes(scenario.fail)) {
        assert.ok(
          events.indexOf("closeApplication") < events.indexOf("reverify"),
        );
        assert.ok(events.indexOf("closeUpgrade") < events.indexOf("reverify"));
        assert.ok(
          events.indexOf("reverify") < events.indexOf("verifyOwnership"),
        );
      }
    });
  }
});

// Run separately: service's singleton pool is initialized only after this test
// has verified and selected its newly created disposable upgrade database.
test("021 upgrade preserves legacy rows and enforces new ownership", async (t) => {
  const base = process.env.PONTE_BOOTSTRAP_DATABASE_URL;
  if (!base) {
    t.skip(
      "PONTE_BOOTSTRAP_DATABASE_URL required for disposable upgrade database",
    );
    return;
  }
  assertDisposableBootstrapTarget(base);
  const name = `ponte_inv_upgrade_${randomUUID().replaceAll("-", "")}`;
  const policy = {
    databasePrefix: "ponte_inv_",
    exactDatabaseNames: ["postgres"],
  };
  const url = deriveDisposableDatabaseUrl(base, name, policy);
  const maintenance = guardedDerivedBootstrapClient(base, "postgres", policy);
  const dir = await mkdtemp(join(tmpdir(), "ponte-021-upgrade-"));
  let upgrade: Pool | undefined;
  let servicePool: { end: () => Promise<void> } | undefined;
  let createdOid: string | undefined;
  const databaseOid = async () => {
    const result = await maintenance.query<{ oid: string }>(
      "SELECT oid::text AS oid FROM pg_database WHERE datname = $1",
      [name],
    );
    if (result.rows.length !== 1 || !/^\d+$/.test(result.rows[0].oid)) {
      throw new Error(`Cannot confirm database identity for ${name}`);
    }
    return result.rows[0].oid;
  };
  const originalUrl = process.env.DATABASE_URL;
  const runUpgrade = async () => {
    assert.ok(upgrade);
    const queryUpgrade = async (sql: string, values: unknown[] = []) => {
      const client = await upgrade!.connect();
      try {
        // Verify the disposable target on the exact client that executes
        // each parameterized query; a pool-level probe cannot cover a later
        // checkout or a different physical connection.
        await verifyDerivedDisposableDatabase(
          base,
          name,
          (identitySql) => client.query(identitySql),
          policy,
        );
        return await client.query(sql, values as never[]);
      } finally {
        client.release();
      }
    };
    await provisionDatabasePhase1(upgrade, { allowScratchSchemaCreates: true });
    for (const file of await readdir("migrations"))
      if (/^0(?:0[1-9]|1[0-9]|20)_[a-z_]+\.sql$/.test(file))
        await copyFile(join("migrations", file), join(dir, file));
    const initial = await applyMigrations(upgrade, dir);
    assert.equal(initial.applied.length, 20);
    const business = process.env.PONTE_DEV_BUSINESS_ID!,
      user = process.env.PONTE_DEV_USER_ID!,
      invoice = randomUUID(),
      intent = randomUUID();
    await queryUpgrade(
      "INSERT INTO businesses(id,name) VALUES($1,'upgrade test')",
      [business],
    );
    await queryUpgrade("INSERT INTO users(id,email) VALUES($1,$2)", [
      user,
      `${user}@example.invalid`,
    ]);
    await queryUpgrade(
      "INSERT INTO memberships(business_id,user_id,role,status) VALUES($1,$2,'admin','active')",
      [business, user],
    );
    const legacyBody = {
      reference: `LEGACY-${randomUUID()}`,
      supplier: "Legacy",
      wallet: `0x${"a".repeat(40)}`,
      fundingMinor: "100",
      due: "2099-01-01",
      description: "",
    };
    const { createRoutingRequestFingerprint } =
      await import("../src/server/routing-boundary");
    const legacyKey = randomUUID();
    const fp = createRoutingRequestFingerprint({
      method: "POST",
      pathname: "/api/v1/invoices",
      text: JSON.stringify(legacyBody),
    });
    await queryUpgrade(
      "INSERT INTO idempotency(business_id,key,fingerprint,response) VALUES($1,$2,$3,$4)",
      [business, legacyKey, fp, JSON.stringify({ legacy: true })],
    );
    const invoiceData = {
      id: invoice,
      reference: `OLD-${randomUUID()}`,
      supplier: "Legacy",
      wallet: `0x${"a".repeat(40)}`,
      fundingCurrency: "BRL",
      settlementCurrency: "USDG",
      fundingMinor: "100",
      amount: 1,
      due: "2099-01-01",
      description: "",
      status: "Pending payment",
    };
    await queryUpgrade(
      "INSERT INTO invoices(id,business_id,reference,funding_minor,status,data) VALUES($1,$2,$3,100,'Pending payment',$4)",
      [invoice, business, invoiceData.reference, JSON.stringify(invoiceData)],
    );
    const intentKey = randomUUID();
    await queryUpgrade(
      "INSERT INTO payment_intents(id,business_id,invoice_id,provider,external_reference,amount_minor,status,idempotency_key,planned_expires_at) VALUES($1,$2,$3,'fake',$4,100,'creating',$5,now())",
      [intent, business, invoice, `${business}:${invoice}`, intentKey],
    );
    const next = await applyMigrations(upgrade);
    assert.deepEqual(next.applied, ["021_idempotency_actor_ownership"]);
    await provisionDatabasePhase2(upgrade, { allowScratchSchemaCreates: true });
    assert.deepEqual((await verifyMigrations(upgrade)).pending, []);
    assert.deepEqual((await applyMigrations(upgrade)).applied, []);
    const old = await queryUpgrade(
      "SELECT actor_user_id,response FROM idempotency WHERE business_id=$1 AND key=$2",
      [business, legacyKey],
    );
    assert.deepEqual(old.rows[0], {
      actor_user_id: null,
      response: { legacy: true },
    });
    const previous = await queryUpgrade(
      "SELECT creation_actor_user_id,creation_request_fingerprint,status FROM payment_intents WHERE id=$1",
      [intent],
    );
    assert.deepEqual(previous.rows[0], {
      creation_actor_user_id: null,
      creation_request_fingerprint: null,
      status: "creating",
    });
    const check = (e: unknown) => (e as { code?: string }).code === "23514";
    await assert.rejects(
      queryUpgrade(
        "INSERT INTO idempotency(business_id,key,fingerprint,response) VALUES($1,$2,$3,'{}')",
        [business, randomUUID(), "a".repeat(64)],
      ),
      check,
    );
    await assert.rejects(
      queryUpgrade(
        "INSERT INTO payment_intents(id,business_id,invoice_id,provider,external_reference,amount_minor,status,idempotency_key) VALUES($1,$2,$3,'fake',$4,100,'creating',$5)",
        [
          randomUUID(),
          business,
          invoice,
          `${business}:${invoice}`,
          randomUUID(),
        ],
      ),
      check,
    );
    await queryUpgrade(
      "UPDATE payment_intents SET status='creation_unknown' WHERE id=$1",
      [intent],
    );
    await assert.rejects(
      queryUpgrade(
        "UPDATE payment_intents SET creation_actor_user_id=$2 WHERE id=$1",
        [intent, user],
      ),
      check,
    );
    // Use a separate invoice for a system intent to respect the live-intent index.
    const systemInvoice = randomUUID();
    const systemReference = `SYS-${randomUUID()}`;
    await queryUpgrade(
      "INSERT INTO invoices(id,business_id,reference,funding_minor,status,data) VALUES($1,$2,$3,100,'Pending payment',$4)",
      [
        systemInvoice,
        business,
        systemReference,
        JSON.stringify({
          ...invoiceData,
          id: systemInvoice,
          reference: systemReference,
        }),
      ],
    );
    await queryUpgrade(
      "INSERT INTO payment_intents(id,business_id,invoice_id,provider,external_reference,amount_minor,status) VALUES($1,$2,$3,'fake',$4,100,'creating')",
      [randomUUID(), business, systemInvoice, `${business}:${systemInvoice}`],
    );
    const appUrl = new URL(url);
    appUrl.username = "ponte_app_login";
    appUrl.password = process.env.PONTE_TEST_APP_PASSWORD!;
    assert.ok(appUrl.password, "PONTE_TEST_APP_PASSWORD required");
    process.env.DATABASE_URL = appUrl.toString();
    const { execute, ApiError } = await import("../src/server/service");
    const { pool } = await import("../src/server/repository");
    servicePool = pool;
    const request = (path: string, body: unknown, key: string) =>
      execute(
        new Request(`http://localhost/api/v1/invoices${path}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${process.env.PONTE_DEV_TOKEN}`,
            "content-type": "application/json",
            "idempotency-key": key,
          },
          body: JSON.stringify(body),
        }),
        ["invoices", ...path.split("/").filter(Boolean)],
      );
    await assert.rejects(
      request("", legacyBody, legacyKey),
      (e) => e instanceof ApiError && e.code === "IDEMPOTENCY_CONFLICT",
    );
    const normalKey = randomUUID(),
      body = { ...legacyBody, reference: `NEW-${randomUUID()}` };
    const created = await request("", body, normalKey);
    assert.deepEqual(await request("", body, normalKey), created);
    process.env.PONTE_PAYMENTS_MODE = "sandbox";
    process.env.PONTE_PIX_PROVIDER = "fake";
    process.env.PONTE_FAKE_WEBHOOK_SECRET =
      "local-upgrade-only-test-secret-0123456789";
    await assert.rejects(
      request(`/${invoice}/charges`, {}, intentKey),
      (e) => e instanceof ApiError && e.code === "IDEMPOTENCY_CONFLICT",
    );
  };
  try {
    await withVerifiedCleanup(
      name,
      {
        connect: async () => {
          await maintenance.connect();
        },
        verifyMaintenance: () =>
          verifyDerivedDisposableDatabase(
            base,
            "postgres",
            (sql) => maintenance.query(sql),
            policy,
          ),
        create: async () => {
          // Bind verification to the same physical client and immediately
          // precede the privileged mutation; do not rely on callback ordering
          // alone as evidence for the structural scanner.
          await verifyDerivedDisposableDatabase(
            base,
            "postgres",
            (sql) => maintenance.query(sql),
            policy,
          );
          await maintenance.query(`CREATE DATABASE "${name}"`);
        },
        captureOwnership: async () => {
          createdOid = await databaseOid();
        },
        verifyTarget: async (invalidate) => {
          // Preserve the guard's per-physical-connection identity check, and
          // invalidate cleanup if any subsequent pool connection fails it.
          upgrade = guardedDerivedBootstrapPool(
            base,
            name,
            policy,
            (config) => {
              const verify = config.onConnect!;
              return new Pool({
                ...config,
                onConnect: async (client) => {
                  try {
                    await verify(client);
                  } catch (error) {
                    invalidate();
                    throw error;
                  }
                },
              });
            },
          );
          await verifyDerivedDisposableDatabase(
            base,
            name,
            (sql) => upgrade!.query(sql),
            policy,
          );
        },
        closeApplication: async () => {
          if (servicePool) await servicePool.end();
        },
        closeUpgrade: async () => {
          if (upgrade) await upgrade.end();
        },
        verifyOwnership: async () => {
          if (!createdOid || (await databaseOid()) !== createdOid) {
            throw new Error(`Database identity changed for ${name}`);
          }
        },
        closeMaintenance: () => maintenance.end(),
        diagnostic: (message) => console.error(message),
      },
      runUpgrade,
    );
  } finally {
    if (originalUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalUrl;
    await rm(dir, { recursive: true, force: true });
  }
});
