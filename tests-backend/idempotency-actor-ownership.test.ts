import assert from "node:assert/strict";
import { after, test } from "node:test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { adminWrite } from "./helpers/admin-database";
import { adminPool } from "./helpers/database-identities";
import { encode } from "next-auth/jwt";
import { NextRequest } from "next/server";
import { POST } from "../src/app/api/v1/[...path]/route";
import { GET as contextRoute } from "../src/app/api/auth/context/route";
import { authSessionCookieName } from "../src/server/auth-config";
import { pool } from "../src/server/repository";
import { fixtures } from "./helpers/fixtures";
import { closeAdminPool } from "./helpers/database-identities";

after(async () => {
  await closeAdminPool();
  await pool.end();
});

test("real Auth.js sessions enforce same-business replay ownership and preserve isolation", async () => {
  const previous = { ...process.env };
  const business = randomUUID(),
    otherBusiness = randomUUID();
  const a = randomUUID(),
    b = randomUUID(),
    viewer = randomUUID(),
    other = randomUUID();
  const suffix =
    BigInt(Date.now()) * 100n + BigInt(Math.floor(Math.random() * 20));
  const subjects = [0n, 1n, 2n, 3n].map((n) =>
    (90000000000000000n + suffix + n).toString(),
  );
  try {
    await fixtures("INSERT INTO businesses(id,name) VALUES($1,$2),($3,$4)", [
      business,
      "Ownership test",
      otherBusiness,
      "Other test",
    ]);
    for (const [index, user] of [a, b, viewer, other].entries()) {
      await fixtures("INSERT INTO users(id,email) VALUES($1,$2)", [
        user,
        `${user}@example.invalid`,
      ]);
      await fixtures(
        "INSERT INTO external_identities(provider,subject,user_id,display_name) VALUES('github',$1,$2,'test-user')",
        [subjects[index], user],
      );
      await fixtures(
        "INSERT INTO memberships(business_id,user_id,role,status) VALUES($1,$2,$3,'active')",
        [
          index === 3 ? otherBusiness : business,
          user,
          index === 2 ? "viewer" : "operator",
        ],
      );
    }
    Object.assign(process.env, {
      NODE_ENV: "production",
      AUTH_SECRET: "s".repeat(48),
      AUTH_GITHUB_ID: "Ov23liPonte123456",
      AUTH_GITHUB_SECRET: "c".repeat(40),
      NEXTAUTH_URL: "https://ponte.example.test",
      PONTE_AUTH_BUSINESS_ID: business,
      PONTE_AUTH_ADMIN_GITHUB_IDS: subjects[0],
      PONTE_PUBLIC_DEMO_READ_ONLY: "0",
      PONTE_PAYMENTS_MODE: "simulation",
    });
    const cookie = async (subject: string) =>
      `${authSessionCookieName()}=${await encode({ secret: process.env.AUTH_SECRET!, salt: authSessionCookieName(), token: { githubSubject: subject, githubLogin: "test-user" } })}`;
    const [cookieA, cookieB, cookieV, cookieOther] = await Promise.all(
      subjects.map(cookie),
    );
    const context = async (value: string) => {
      const response = await contextRoute(
        new NextRequest("https://ponte.example.test/api/auth/context", {
          headers: { cookie: value },
        }),
      );
      assert.equal(response.status, 200);
      return (await response.json()).data.access
        .paymentOperationScope as string;
    };
    const scopeA = await context(cookieA),
      scopeB = await context(cookieB);
    assert.notEqual(scopeA, scopeB);
    const post = async (
      value: string,
      parts: string[],
      key: string,
      body: unknown,
      scope?: string,
    ) =>
      POST(
        new NextRequest(
          `https://ponte.example.test/api/v1/${parts.join("/")}`,
          {
            method: "POST",
            headers: {
              cookie: value,
              origin: "https://ponte.example.test",
              "content-type": "application/json",
              "idempotency-key": key,
              ...(scope ? { "x-ponte-operation-scope": scope } : {}),
            },
            body: JSON.stringify(body),
          },
        ),
        { params: Promise.resolve({ path: parts }) },
      );
    const reference = `OWNER-${randomUUID()}`;
    const createBody = {
      reference,
      supplier: "Ownership supplier",
      wallet: `0x${"a".repeat(40)}`,
      fundingMinor: "10000",
      due: "2099-12-20",
      description: "",
    };
    const createKey = randomUUID();
    const created = await post(
      cookieA,
      ["invoices"],
      createKey,
      createBody,
      scopeA,
    );
    assert.equal(created.status, 201);
    const invoice = (await created.json()).data as { id: string };
    const replay = await post(
      cookieA,
      ["invoices"],
      createKey,
      createBody,
      scopeA,
    );
    assert.equal(replay.status, 201);
    assert.deepEqual((await replay.json()).data, invoice);
    for (const [scope, code] of [
      [undefined, "IDEMPOTENCY_CONFLICT"],
      [scopeB, "IDEMPOTENCY_CONFLICT"],
      [scopeA, "OPERATION_SCOPE_MISMATCH"],
    ] as const) {
      const response = await post(
        cookieB,
        ["invoices"],
        createKey,
        createBody,
        scope,
      );
      assert.equal(
        response.status,
        code === "OPERATION_SCOPE_MISMATCH" ? 403 : 409,
      );
      const result = await response.json();
      assert.equal(result.error.code, code);
      assert.equal(result.data, undefined);
      assert.equal(JSON.stringify(result).includes(invoice.id), false);
    }
    const pending = await post(
      cookieA,
      ["invoices", invoice.id, "transitions"],
      randomUUID(),
      { status: "Pending payment" },
      scopeA,
    );
    assert.equal(pending.status, 200);
    const fundingKey = randomUUID(),
      fundingBody = { status: "Funded" };
    const funding = await post(
      cookieA,
      ["invoices", invoice.id, "transitions"],
      fundingKey,
      fundingBody,
      scopeA,
    );
    assert.equal(funding.status, 200);
    const funded = (await funding.json()).data;
    const same = await post(
      cookieA,
      ["invoices", invoice.id, "transitions"],
      fundingKey,
      fundingBody,
      scopeA,
    );
    assert.deepEqual((await same.json()).data, funded);
    const snapshot = async () =>
      (
        await pool.query(
          "SELECT (SELECT count(*)::int FROM payments WHERE invoice_id=$1) payments, (SELECT count(*)::int FROM settlements WHERE invoice_id=$1) settlements, (SELECT count(*)::int FROM payment_events WHERE invoice_id=$1) activity",
          [invoice.id],
        )
      ).rows[0];
    const before = await snapshot();
    assert.equal(before.payments, 1);
    for (const scope of [undefined, scopeB, scopeA]) {
      const response = await post(
        cookieB,
        ["invoices", invoice.id, "transitions"],
        fundingKey,
        fundingBody,
        scope,
      );
      assert.ok([403, 409].includes(response.status));
      const result = await response.json();
      assert.equal(result.data, undefined);
      assert.equal(JSON.stringify(result).includes(invoice.id), false);
    }
    assert.deepEqual(await snapshot(), before);
    const deniedViewer = await post(
      cookieV,
      ["invoices", invoice.id, "transitions"],
      fundingKey,
      fundingBody,
    );
    assert.equal(deniedViewer.status, 403);
    assert.equal((await deniedViewer.json()).error.code, "FORBIDDEN");
    const independent = await post(
      cookieB,
      ["invoices"],
      randomUUID(),
      { ...createBody, reference: `INDEPENDENT-${randomUUID()}` },
      scopeB,
    );
    assert.equal(independent.status, 201);
    process.env.PONTE_AUTH_BUSINESS_ID = otherBusiness;
    const cross = await post(
      cookieOther,
      ["invoices", invoice.id, "transitions"],
      fundingKey,
      fundingBody,
    );
    assert.equal(cross.status, 404);
    assert.equal((await cross.json()).error.code, "NOT_FOUND");
    assert.deepEqual(await snapshot(), before);
  } finally {
    for (const key of Object.keys(process.env))
      if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  }
});

test("Routing replay and an in-flight provider charge enforce actor ownership", async () => {
  const { execute, ApiError } = await import("../src/server/service");
  const { __testOnlySetFakeCreateChargeFault, __testOnlyResetFakeProvider } =
    await import("../src/server/payments/fake");
  const original = { ...process.env };
  const business = process.env.PONTE_DEV_BUSINESS_ID!,
    a = process.env.PONTE_DEV_USER_ID!,
    b = randomUUID();
  const token = process.env.PONTE_DEV_TOKEN!;
  await fixtures("INSERT INTO users(id,email) VALUES($1,$2)", [
    b,
    `${b}@example.invalid`,
  ]);
  await fixtures(
    "INSERT INTO memberships(business_id,user_id,role,status) VALUES($1,$2,'operator','active')",
    [business, b],
  );
  const fails = (code: string) => (e: unknown) =>
    e instanceof ApiError && e.code === code;
  const call = async (
    user: string,
    path: string,
    body: unknown,
    key = randomUUID(),
  ) => {
    process.env.PONTE_DEV_USER_ID = user;
    return execute(
      new Request(`http://localhost/api/v1/invoices${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "idempotency-key": key,
        },
        body: JSON.stringify(body),
      }),
      ["invoices", ...path.split("/").filter(Boolean)],
    );
  };
  const input = () => ({
    reference: `ACTOR-${randomUUID()}`,
    supplier: "Actor test",
    wallet: `0x${"b".repeat(40)}`,
    fundingMinor: "10000",
    due: "2099-01-01",
    description: "",
  });
  try {
    process.env.PONTE_PAYMENTS_MODE = "simulation";
    const invoice = (await call(a, "", input())) as { id: string };
    await call(a, `/${invoice.id}/transitions`, { status: "Pending payment" });
    await call(a, `/${invoice.id}/transitions`, { status: "Funded" });
    const quote = (await call(a, `/${invoice.id}/quotes`, {})) as {
      id: string;
    };
    const key = randomUUID(),
      body = { status: "Routing", route: "direct", quoteId: quote.id };
    const routed = await call(a, `/${invoice.id}/transitions`, body, key);
    assert.deepEqual(
      await call(a, `/${invoice.id}/transitions`, body, key),
      routed,
    );
    const counts = async () =>
      (
        await pool.query(
          "SELECT (SELECT count(*)::int FROM payments WHERE invoice_id=$1) payments,(SELECT count(*)::int FROM settlements WHERE invoice_id=$1) settlements,(SELECT count(*)::int FROM payment_events WHERE invoice_id=$1) activity",
          [invoice.id],
        )
      ).rows[0];
    const before = await counts();
    assert.equal(before.payments, 1);
    assert.equal(before.settlements, 1);
    await assert.rejects(
      call(b, `/${invoice.id}/transitions`, body, key),
      fails("IDEMPOTENCY_CONFLICT"),
    );
    assert.deepEqual(await counts(), before);

    const invoice2 = (await call(a, "", input())) as { id: string };
    await call(a, `/${invoice2.id}/transitions`, { status: "Pending payment" });
    Object.assign(process.env, {
      PONTE_PAYMENTS_MODE: "sandbox",
      PONTE_PIX_PROVIDER: "fake",
      PONTE_FAKE_WEBHOOK_SECRET: "local-test-webhook-secret-0123456789",
    });
    const chargeKey = randomUUID();
    __testOnlySetFakeCreateChargeFault("timeout_after_create");
    await assert.rejects(
      call(a, `/${invoice2.id}/charges`, {}, chargeKey),
      fails("PROVIDER_UNAVAILABLE"),
    );
    __testOnlySetFakeCreateChargeFault("none");
    const beforeCharge = (
      await pool.query(
        "SELECT id,status,creation_actor_user_id,creation_request_fingerprint FROM payment_intents WHERE business_id=$1 AND idempotency_key=$2",
        [business, chargeKey],
      )
    ).rows[0];
    assert.equal(beforeCharge.creation_actor_user_id, a);
    assert.match(beforeCharge.creation_request_fingerprint, /^[0-9a-f]{64}$/);
    await assert.rejects(
      call(b, `/${invoice2.id}/charges`, {}, chargeKey),
      fails("IDEMPOTENCY_CONFLICT"),
    );
    await assert.rejects(
      call(b, "", input(), chargeKey),
      fails("IDEMPOTENCY_CONFLICT"),
    );
    await assert.rejects(
      call(
        b,
        `/${invoice2.id}/transitions`,
        { status: "Routing", route: "direct", quoteId: randomUUID() },
        chargeKey,
      ),
      fails("IDEMPOTENCY_CONFLICT"),
    );
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int n FROM idempotency WHERE business_id=$1 AND key=$2",
          [business, chargeKey],
        )
      ).rows[0].n,
      0,
    );
    const recovered = (await call(
      a,
      `/${invoice2.id}/charges`,
      {},
      chargeKey,
    )) as { id: string };
    assert.equal(recovered.id, beforeCharge.id);
    assert.deepEqual(
      await call(a, `/${invoice2.id}/charges`, {}, chargeKey),
      recovered,
    );
    await assert.rejects(
      call(b, `/${invoice2.id}/charges`, {}, chargeKey),
      fails("IDEMPOTENCY_CONFLICT"),
    );
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int n FROM payment_intents WHERE business_id=$1 AND idempotency_key=$2",
          [business, chargeKey],
        )
      ).rows[0].n,
      1,
    );
  } finally {
    __testOnlyResetFakeProvider();
    for (const key of Object.keys(process.env))
      if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
  }
});

test("direct inserts reject ownerless API replay records and intents", async () => {
  const business = process.env.PONTE_DEV_BUSINESS_ID!;
  const bad = (e: unknown) => (e as { code?: string }).code === "23514";
  await assert.rejects(
    pool.query(
      "INSERT INTO idempotency(business_id,key,fingerprint,response) VALUES($1,$2,$3,$4)",
      [business, randomUUID(), "a".repeat(64), "{}"],
    ),
    bad,
  );
  const { execute } = await import("../src/server/service");
  const user = process.env.PONTE_DEV_USER_ID!;
  const create = async () =>
    execute(
      new Request("http://localhost/api/v1/invoices", {
        method: "POST",
        headers: {
          authorization: `Bearer ${process.env.PONTE_DEV_TOKEN}`,
          "content-type": "application/json",
          "idempotency-key": randomUUID(),
        },
        body: JSON.stringify({
          reference: `GUARD-${randomUUID()}`,
          supplier: "Guard Test",
          wallet: `0x${"a".repeat(40)}`,
          fundingMinor: "100",
          due: "2099-01-01",
          description: "",
        }),
      }),
      ["invoices"],
    ) as Promise<{ id: string }>;
  const invoice = await create();
  const insert =
    "INSERT INTO payment_intents(id,business_id,invoice_id,provider,external_reference,amount_minor,status,idempotency_key,creation_actor_user_id,creation_request_fingerprint) VALUES($1,$2,$3,'fake',$4,100,'creating',$5,$6,$7)";
  const params = (
    key: string | null,
    actor: string | null,
    fingerprint: string | null,
  ) => [
    randomUUID(),
    business,
    invoice.id,
    `${business}:${invoice.id}`,
    key,
    actor,
    fingerprint,
  ];
  await assert.rejects(
    pool.query(insert, params(randomUUID(), null, null)),
    bad,
  );
  await assert.rejects(
    pool.query(insert, params(randomUUID(), user, null)),
    bad,
  );
  await assert.rejects(
    pool.query(insert, params(randomUUID(), user, "invalid")),
    bad,
  );
  await assert.rejects(
    pool.query(insert, params(null, user, "a".repeat(64))),
    bad,
  );
  const valid = params(randomUUID(), user, "a".repeat(64));
  await pool.query(insert, valid);
  await assert.rejects(
    pool.query(
      "UPDATE payment_intents SET creation_actor_user_id=NULL WHERE id=$1",
      [valid[0]],
    ),
    (e: unknown) => (e as { code?: string }).code === "42501" || bad(e),
  );
  const system = await create();
  await pool.query(insert, [
    randomUUID(),
    business,
    system.id,
    `${business}:${system.id}`,
    null,
    null,
    null,
  ]);
});

test("migration 021 preserves legacy data without inventing owners", async () => {
  const sql = await readFile(
    "migrations/021_idempotency_actor_ownership.sql",
    "utf8",
  );
  await adminWrite(adminPool(), async ({ db }) => {
    // An isolated scratch schema exercises the exact migration without touching application tables.
    const schema = `ownership_upgrade_${randomUUID().replaceAll("-", "")}`;
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.query(`SET LOCAL search_path TO "${schema}"`);
    await db.query("CREATE TABLE users(id uuid PRIMARY KEY)");
    await db.query(
      "CREATE TABLE idempotency(key text PRIMARY KEY, fingerprint text NOT NULL, response jsonb NOT NULL)",
    );
    await db.query(
      "CREATE TABLE payment_intents(id uuid PRIMARY KEY, status text NOT NULL, idempotency_key text)",
    );
    const id = randomUUID();
    await db.query(
      "INSERT INTO idempotency VALUES('old-key','old-fingerprint',$1)",
      [JSON.stringify({ preserved: true })],
    );
    await db.query(
      "INSERT INTO payment_intents(id,status,idempotency_key) VALUES($1,'creating','legacy-key')",
      [id],
    );
    await db.query(sql);
    const replay = await db.query(
      "SELECT * FROM idempotency WHERE key='old-key'",
    );
    const intent = await db.query("SELECT * FROM payment_intents WHERE id=$1", [
      id,
    ]);
    assert.equal(replay.rows[0].actor_user_id, null);
    assert.equal(replay.rows[0].response.preserved, true);
    assert.equal(intent.rows[0].status, "creating");
    assert.equal(intent.rows[0].creation_actor_user_id, null);
    assert.equal(intent.rows[0].creation_request_fingerprint, null);
    await db.query(`DROP SCHEMA "${schema}" CASCADE`);
  });
});
