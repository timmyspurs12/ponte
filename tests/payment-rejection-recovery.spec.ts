import { expect, test } from "@playwright/test";
import { resetFixtures } from "./setup-database";
import { adminWrite } from "../tests-backend/helpers/admin-database";
import { adminPool } from "../tests-backend/helpers/database-identities";

test.beforeEach(async ({ context }) => {
  await resetFixtures();
  await context.addCookies([
    {
      name: "ponte-dev-session",
      value: process.env.PONTE_DEV_TOKEN!,
      domain: "localhost",
      path: "/",
    },
    { name: "ponte-locale", value: "en-US", domain: "localhost", path: "/" },
  ]);
});

async function journal(page: import("@playwright/test").Page) {
  return page.evaluate(() =>
    Object.entries(sessionStorage).filter(
      ([key]) =>
        key.startsWith("ponte-invoice-creation-v1:") ||
        key.startsWith("ponte-payment-operation-v1:"),
    ),
  );
}

test("a recovered duplicate rejection releases the creation journal and permits a corrected invoice", async ({
  page,
  request,
}) => {
  const keys: string[] = [];
  await page.route("**/api/v1/invoices", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    keys.push(route.request().headers()["idempotency-key"]);
    if (keys.length === 1) {
      const response = await route.fetch();
      expect(response.status()).toBe(409);
      expect((await response.json()).error.code).toBe("DUPLICATE_REFERENCE");
      return route.abort();
    }
    await route.continue();
  });
  await page.goto("/app/invoices/new");
  await page.getByLabel("Supplier / business name").fill("Recovery Supplier");
  await page.getByLabel("Supplier wallet address").fill(`0x${"a".repeat(40)}`);
  await page.getByLabel("Invoice reference").fill("PNT-2026-1048");
  await page.getByLabel("Due date").fill("2099-12-20");
  await page.getByLabel("Invoice amount (BRL)").fill("100");
  await page.getByRole("button", { name: "Create demo invoice" }).click();
  await expect(
    page.getByText("Could not save demo state. Please try again."),
  ).toBeVisible();
  expect(await journal(page)).toHaveLength(1);
  await page.reload();
  await expect(page.getByText(/pending invoice was rejected/)).toBeVisible();
  expect(await journal(page)).toHaveLength(0);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(
    page.getByRole("heading", { name: "Create an invoice" }),
  ).toBeVisible();
  const reference = `RECOVER-${Date.now()}`;
  await page.getByLabel("Supplier / business name").fill("Recovery Supplier");
  await page.getByLabel("Supplier wallet address").fill(`0x${"a".repeat(40)}`);
  await page.getByLabel("Invoice reference").fill(reference);
  await page.getByLabel("Due date").fill("2099-12-20");
  await page.getByLabel("Invoice amount (BRL)").fill("100");
  await page.getByRole("button", { name: "Create demo invoice" }).click();
  await expect.poll(() => keys.length).toBe(3);
  expect(keys[0]).toBe(keys[1]);
  expect(keys[2]).not.toBe(keys[1]);
  await expect
    .poll(
      async () =>
        (
          await (
            await request.get("/api/v1/invoices", {
              headers: {
                authorization: `Bearer ${process.env.PONTE_DEV_TOKEN}`,
              },
            })
          ).json()
        ).data.filter((x: { reference: string }) => x.reference === reference)
          .length,
    )
    .toBe(1);
  await expect.poll(() => journal(page)).toEqual([]);
});

test("expired routing recovery clears the stale journal and a fresh quote routes and settles once", async ({
  page,
  request,
}) => {
  const headers = { authorization: `Bearer ${process.env.PONTE_DEV_TOKEN}` };
  const invoices = (
    await (await request.get("/api/v1/invoices", { headers })).json()
  ).data as Array<{ id: string; reference: string }>;
  const id = invoices.find((x) => x.reference === "PNT-2026-1048")!.id;
  let routingCalls = 0;
  const routeKeys: string[] = [];
  const quoteKeys: string[] = [];
  await page.route(`**/api/v1/invoices/${id}/quotes`, async (route) => {
    if (route.request().method() === "POST")
      quoteKeys.push(route.request().headers()["idempotency-key"]);
    await route.continue();
  });
  await page.route(`**/api/v1/invoices/${id}/transitions`, async (route) => {
    if (
      route.request().method() === "POST" &&
      route.request().postDataJSON().status === "Routing"
    ) {
      routingCalls++;
      routeKeys.push(route.request().headers()["idempotency-key"]);
      if (routingCalls === 1) return route.abort();
      if (routingCalls === 2) {
        const response = await route.fetch();
        expect(response.status()).toBe(409);
        expect((await response.json()).error.code).toBe(
          "QUOTE_EXPIRED_OR_MISSING",
        );
        return route.fulfill({ response });
      }
    }
    await route.continue();
  });
  await page.goto(`/app/invoices/${id}`);
  await page
    .getByRole("button", { name: "Simulate Pix payment received" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Compare illustrative routes" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Select route & continue" }).click();
  await expect(
    page.getByText("Could not save demo state. Please try again."),
  ).toBeVisible();
  const pending = await journal(page);
  expect(pending).toHaveLength(1);
  const old = JSON.parse(pending[0][1]);
  expect(old.quoteId).toBeTruthy();
  await adminWrite(adminPool(), async ({ db }) => {
    await db.query(
      "UPDATE quotes SET expires_at = date_trunc('milliseconds', now()) - interval '1 hour' WHERE id=$1",
      [old.quoteId],
    );
  });
  await page.reload();
  await expect(page.getByText(/pending route was rejected/)).toBeVisible();
  expect(await journal(page)).toHaveLength(0);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(
    page.getByRole("heading", { name: "Compare illustrative routes" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Select route & continue" }).click();
  await expect(
    page.getByRole("heading", { name: "Ready for settlement" }),
  ).toBeVisible();
  expect(routeKeys[0]).toBe(routeKeys[1]);
  expect(routeKeys[2]).not.toBe(routeKeys[1]);
  expect(quoteKeys).toHaveLength(2);
  expect(quoteKeys[1]).not.toBe(quoteKeys[0]);
  await page.getByRole("button", { name: "Simulate settlement" }).click();
  await expect
    .poll(
      async () =>
        (
          await (
            await request.get(`/api/v1/invoices/${id}/settlements`, { headers })
          ).json()
        ).data.length,
    )
    .toBe(1);
  expect(
    (
      await (
        await request.get(`/api/v1/invoices/${id}/payments`, { headers })
      ).json()
    ).data,
  ).toHaveLength(1);
  expect(await journal(page)).toHaveLength(0);
});

test("an ambiguous server failure preserves and reuses the payment key", async ({
  page,
  request,
}) => {
  const headers = { authorization: `Bearer ${process.env.PONTE_DEV_TOKEN}` };
  const invoices = (
    await (await request.get("/api/v1/invoices", { headers })).json()
  ).data as Array<{ id: string; reference: string }>;
  const id = invoices.find((x) => x.reference === "PNT-2026-1048")!.id;
  const keys: string[] = [];
  await page.route(`**/api/v1/invoices/${id}/transitions`, async (route) => {
    if (
      route.request().method() === "POST" &&
      route.request().postDataJSON().status === "Funded"
    ) {
      keys.push(route.request().headers()["idempotency-key"]);
      if (keys.length === 1) {
        const response = await route.fetch();
        expect(response.ok()).toBeTruthy();
        return route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "INTERNAL_ERROR" } }),
        });
      }
    }
    await route.continue();
  });
  await page.goto(`/app/invoices/${id}`);
  await page
    .getByRole("button", { name: "Simulate Pix payment received" })
    .click();
  await expect(
    page.getByText("Could not save demo state. Please try again."),
  ).toBeVisible();
  expect(JSON.parse((await journal(page))[0][1]).key).toBe(keys[0]);
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Compare illustrative routes" }),
  ).toBeVisible();
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  expect(await journal(page)).toHaveLength(0);
  expect(
    (
      await (
        await request.get(`/api/v1/invoices/${id}/payments`, { headers })
      ).json()
    ).data,
  ).toHaveLength(1);
});

test("a real idempotency conflict retains the journal on repeated recovery", async ({
  page,
  request,
}) => {
  const headers = { authorization: `Bearer ${process.env.PONTE_DEV_TOKEN}` };
  const invoices = (
    await (await request.get("/api/v1/invoices", { headers })).json()
  ).data as Array<{ id: string; reference: string }>;
  const id = invoices.find((x) => x.reference === "PNT-2026-1048")!.id;
  const key = crypto.randomUUID();
  const prior = await request.post(`/api/v1/invoices/${id}/quotes`, {
    headers: { ...headers, "idempotency-key": key },
    data: {},
  });
  expect(prior.status()).toBe(201);
  await page.addInitScript(
    ({ id, key }) => {
      if (sessionStorage.length) return;
      void fetch("/api/auth/context")
        .then((r) => r.json())
        .then(({ data }) => {
          const scope = data.access.paymentOperationScope;
          sessionStorage.setItem(
            `ponte-payment-operation-v1:${scope}:${id}`,
            JSON.stringify({
              version: 1,
              scope,
              invoiceId: id,
              status: "Funded",
              key,
              quoteKey: crypto.randomUUID(),
            }),
          );
          location.reload();
        });
    },
    { id, key },
  );
  const statuses: number[] = [];
  await page.route(`**/api/v1/invoices/${id}/transitions`, async (route) => {
    const response = await route.fetch();
    statuses.push(response.status());
    expect((await response.json()).error.code).toBe("IDEMPOTENCY_CONFLICT");
    await route.fulfill({ response });
  });
  await page.goto(`/app/invoices/${id}`);
  await expect(
    page.getByText("Could not load the workspace. Please try again."),
  ).toBeVisible();
  expect(JSON.parse((await journal(page))[0][1]).key).toBe(key);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => statuses.length).toBe(2);
  expect(statuses).toEqual([409, 409]);
  expect(JSON.parse((await journal(page))[0][1]).key).toBe(key);
  expect(
    (
      await (
        await request.get(`/api/v1/invoices/${id}/payments`, { headers })
      ).json()
    ).data,
  ).toHaveLength(0);
});
