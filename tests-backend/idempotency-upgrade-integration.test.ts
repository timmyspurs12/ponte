import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Pool } from "pg";
import { applyMigrations, verifyMigrations } from "../scripts/migrate";
import {
  provisionDatabasePhase1,
  provisionDatabasePhase2,
} from "../src/server/database-provisioning";
import {
  assertDisposableBootstrapTarget,
  deriveDisposableDatabaseUrl,
  verifyDisposableBootstrapServer,
} from "./helpers/bootstrap-target";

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
  const maintenanceUrl = deriveDisposableDatabaseUrl(base, "postgres", policy);
  const url = deriveDisposableDatabaseUrl(base, name, policy);
  const maintenance = new Client({ connectionString: maintenanceUrl });
  const dir = await mkdtemp(join(tmpdir(), "ponte-021-upgrade-"));
  let upgrade: Pool | undefined;
  let servicePool: { end: () => Promise<void> } | undefined;
  const originalUrl = process.env.DATABASE_URL;
  await maintenance.connect();
  try {
    await verifyDisposableBootstrapServer(maintenanceUrl, (sql) =>
      maintenance.query(sql),
    );
    await maintenance.query(`CREATE DATABASE "${name}"`);
    upgrade = new Pool({ connectionString: url });
    await verifyDisposableBootstrapServer(url, (sql) => upgrade!.query(sql));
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
    await upgrade.query(
      "INSERT INTO businesses(id,name) VALUES($1,'upgrade test')",
      [business],
    );
    await upgrade.query("INSERT INTO users(id,email) VALUES($1,$2)", [
      user,
      `${user}@example.invalid`,
    ]);
    await upgrade.query(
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
    await upgrade.query(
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
    await upgrade.query(
      "INSERT INTO invoices(id,business_id,reference,funding_minor,status,data) VALUES($1,$2,$3,100,'Pending payment',$4)",
      [invoice, business, invoiceData.reference, JSON.stringify(invoiceData)],
    );
    const intentKey = randomUUID();
    await upgrade.query(
      "INSERT INTO payment_intents(id,business_id,invoice_id,provider,external_reference,amount_minor,status,idempotency_key,planned_expires_at) VALUES($1,$2,$3,'fake',$4,100,'creating',$5,now())",
      [intent, business, invoice, `${business}:${invoice}`, intentKey],
    );
    const next = await applyMigrations(upgrade);
    assert.deepEqual(next.applied, ["021_idempotency_actor_ownership"]);
    await provisionDatabasePhase2(upgrade, { allowScratchSchemaCreates: true });
    assert.deepEqual((await verifyMigrations(upgrade)).pending, []);
    assert.deepEqual((await applyMigrations(upgrade)).applied, []);
    const old = await upgrade.query(
      "SELECT actor_user_id,response FROM idempotency WHERE business_id=$1 AND key=$2",
      [business, legacyKey],
    );
    assert.deepEqual(old.rows[0], {
      actor_user_id: null,
      response: { legacy: true },
    });
    const previous = await upgrade.query(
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
      upgrade.query(
        "INSERT INTO idempotency(business_id,key,fingerprint,response) VALUES($1,$2,$3,'{}')",
        [business, randomUUID(), "a".repeat(64)],
      ),
      check,
    );
    await assert.rejects(
      upgrade.query(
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
    await upgrade.query(
      "UPDATE payment_intents SET status='creation_unknown' WHERE id=$1",
      [intent],
    );
    await assert.rejects(
      upgrade.query(
        "UPDATE payment_intents SET creation_actor_user_id=$2 WHERE id=$1",
        [intent, user],
      ),
      check,
    );
    // Use a separate invoice for a system intent to respect the live-intent index.
    const systemInvoice = randomUUID();
    const systemReference = `SYS-${randomUUID()}`;
    await upgrade.query(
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
    await upgrade.query(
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
  } finally {
    if (servicePool) await servicePool.end();
    if (originalUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalUrl;
    if (upgrade) await upgrade.end();
    await maintenance.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end();
    await rm(dir, { recursive: true, force: true });
  }
});
