import { expect, test } from "@playwright/test";
import { resetFixtures } from "./setup-database";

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

test("lost committed responses replay the original keys across reload without duplicate effects", async ({
  page,
  request,
}) => {
  const headers = { authorization: `Bearer ${process.env.PONTE_DEV_TOKEN}` };
  const list = await request.get("/api/v1/invoices", { headers });
  expect(list.status()).toBe(200);
  const invoices = (await list.json()).data as Array<{
    id: string;
    reference: string;
  }>;
  const id = invoices.find(
    (invoice) => invoice.reference === "PNT-2026-1048",
  )!.id;
  const keys: Record<string, string[]> = {};
  const lost = new Set<string>();
  let quoteRequests = 0;
  await page.route(`**/api/v1/invoices/${id}/quotes`, async (route) => {
    if (route.request().method() === "POST") quoteRequests++;
    await route.continue();
  });
  await page.route(`**/api/v1/invoices/${id}/transitions`, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const status = route.request().postDataJSON().status as string;
    const key = route.request().headers()["idempotency-key"];
    (keys[status] ??= []).push(key);
    if (
      ["Funded", "Routing", "Settled"].includes(status) &&
      !lost.has(status)
    ) {
      // Send the real request and wait for its successful committed response,
      // then drop that response before the browser receives it.
      const response = await route.fetch();
      expect(response.ok()).toBeTruthy();
      lost.add(status);
      await route.abort("failed");
      return;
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
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Compare illustrative routes" }),
  ).toBeVisible();
  await page.getByRole("radio", { name: /Split liquidity/ }).click();
  await page.getByRole("button", { name: "Select route & continue" }).click();
  await expect(
    page.getByText("Could not save demo state. Please try again."),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Ready for settlement" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Simulate settlement" }).click();
  await page.getByRole("button", { name: "Confirm simulation" }).click();
  await expect(
    page.getByText("Could not save demo state. Please try again."),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Settlement receipt" }),
  ).toBeVisible();
  await expect(
    page.getByText("No blockchain transaction occurred."),
  ).toBeVisible();

  for (const status of ["Funded", "Routing", "Settled"]) {
    expect(keys[status]).toHaveLength(2);
    expect(keys[status][0]).toBe(keys[status][1]);
  }
  expect(new Set([keys.Funded[0], keys.Routing[0], keys.Settled[0]]).size).toBe(
    3,
  );
  expect(quoteRequests).toBe(1);
  const get = async (suffix: string) =>
    (
      await (
        await request.get(`/api/v1/invoices/${id}/${suffix}`, { headers })
      ).json()
    ).data;
  const payments = await get("payments");
  const settlements = await get("settlements");
  const activity = (await get("activity")) as Array<{ kind: string }>;
  expect(payments).toHaveLength(1);
  expect(settlements).toHaveLength(1);
  for (const kind of [
    "invoice.Funded",
    "quote.created",
    "invoice.Routing",
    "invoice.Settled",
  ])
    expect(activity.filter((event) => event.kind === kind)).toHaveLength(1);

  const conflict = await request.post(`/api/v1/invoices/${id}/transitions`, {
    headers: { ...headers, "idempotency-key": keys.Funded[0] },
    data: { status: "Failed" },
  });
  expect(conflict.status()).toBe(409);
  expect((await conflict.json()).error.code).toBe("IDEMPOTENCY_CONFLICT");
});

test("a committed quote with a lost response is replayed rather than recreated", async ({
  page,
  request,
}) => {
  const headers = { authorization: `Bearer ${process.env.PONTE_DEV_TOKEN}` };
  const rows = (
    await (await request.get("/api/v1/invoices", { headers })).json()
  ).data as Array<{ id: string; reference: string }>;
  const id = rows.find((invoice) => invoice.reference === "PNT-2026-1048")!.id;
  const quoteKeys: string[] = [];
  await page.route(`**/api/v1/invoices/${id}/quotes`, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    quoteKeys.push(route.request().headers()["idempotency-key"]);
    if (quoteKeys.length === 1) {
      const response = await route.fetch();
      expect(response.ok()).toBeTruthy();
      return route.abort("failed");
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
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Ready for settlement" }),
  ).toBeVisible();
  expect(quoteKeys).toHaveLength(2);
  expect(quoteKeys[0]).toBe(quoteKeys[1]);
  const quotes = (
    await (
      await request.get(`/api/v1/invoices/${id}/quotes`, { headers })
    ).json()
  ).data;
  const activity = (
    await (
      await request.get(`/api/v1/invoices/${id}/activity`, { headers })
    ).json()
  ).data as Array<{ kind: string }>;
  expect(quotes).toHaveLength(1);
  expect(
    activity.filter((event) => event.kind === "quote.created"),
  ).toHaveLength(1);
  expect(
    activity.filter((event) => event.kind === "invoice.Routing"),
  ).toHaveLength(1);
});

test("two concurrent browser submissions share one logical operation", async ({
  page,
  request,
}) => {
  const headers = { authorization: `Bearer ${process.env.PONTE_DEV_TOKEN}` };
  const rows = (
    await (await request.get("/api/v1/invoices", { headers })).json()
  ).data as Array<{ id: string; reference: string }>;
  const id = rows.find((invoice) => invoice.reference === "PNT-2026-1048")!.id;
  let submissions = 0;
  await page.route(`**/api/v1/invoices/${id}/transitions`, async (route) => {
    if (
      route.request().method() === "POST" &&
      route.request().postDataJSON().status === "Funded"
    ) {
      submissions++;
      const response = await route.fetch();
      await new Promise((resolve) => setTimeout(resolve, 300));
      return route.fulfill({ response });
    }
    await route.continue();
  });
  await page.goto(`/app/invoices/${id}`);
  const button = page.getByRole("button", {
    name: "Simulate Pix payment received",
  });
  await expect(button).toBeEnabled();
  await button.evaluate((element) => {
    (element as HTMLButtonElement).click();
    (element as HTMLButtonElement).click();
  });
  await expect(
    page.getByRole("heading", { name: "Compare illustrative routes" }),
  ).toBeVisible();
  expect(submissions).toBe(1);
  const payments = (
    await (
      await request.get(`/api/v1/invoices/${id}/payments`, { headers })
    ).json()
  ).data;
  const events = (
    await (
      await request.get(`/api/v1/invoices/${id}/activity`, { headers })
    ).json()
  ).data as Array<{ kind: string }>;
  expect(payments).toHaveLength(1);
  expect(
    events.filter((event) => event.kind === "invoice.Funded"),
  ).toHaveLength(1);
});

test("invoice creation and payment-request transition recover lost committed responses", async ({
  page,
  request,
}) => {
  const headers = { authorization: `Bearer ${process.env.PONTE_DEV_TOKEN}` };
  const reference = `RETRY-${Date.now()}`;
  const createKeys: string[] = [];
  const transitionKeys: string[] = [];
  let invoiceId = "";
  await page.route("**/api/v1/invoices", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    createKeys.push(route.request().headers()["idempotency-key"]);
    if (createKeys.length === 1) {
      const response = await route.fetch();
      expect(response.ok()).toBeTruthy();
      invoiceId = (await response.json()).data.id;
      return route.abort("failed");
    }
    await route.continue();
  });
  await page.route("**/api/v1/invoices/*/transitions", async (route) => {
    if (
      route.request().method() !== "POST" ||
      route.request().postDataJSON().status !== "Pending payment"
    )
      return route.continue();
    transitionKeys.push(route.request().headers()["idempotency-key"]);
    if (transitionKeys.length === 1) {
      const response = await route.fetch();
      expect(response.ok()).toBeTruthy();
      return route.abort("failed");
    }
    await route.continue();
  });
  await page.goto("/app/invoices/new");
  await page.getByLabel("Supplier / business name").fill("Retry Supplier");
  await page.getByLabel("Supplier wallet address").fill(`0x${"a".repeat(40)}`);
  await page.getByLabel("Invoice reference").fill(reference);
  await page.getByLabel("Due date").fill("2027-12-20");
  await page.getByLabel("Invoice amount (BRL)").fill("100");
  await page.getByRole("button", { name: "Create demo invoice" }).click();
  await expect(
    page.getByText("Could not save demo state. Please try again."),
  ).toBeVisible();
  await page.reload();
  await expect.poll(() => transitionKeys.length).toBe(1);
  await page.reload();
  await expect.poll(() => transitionKeys.length).toBe(2);
  await expect(
    page.getByRole("heading", { name: "Create an invoice" }),
  ).toBeVisible();
  expect(createKeys).toHaveLength(2);
  expect(createKeys[0]).toBe(createKeys[1]);
  expect(transitionKeys[0]).toBe(transitionKeys[1]);
  expect(createKeys[0]).not.toBe(transitionKeys[0]);
  const list = (
    await (await request.get("/api/v1/invoices", { headers })).json()
  ).data as Array<{ reference: string; id: string; status: string }>;
  const matches = list.filter((invoice) => invoice.reference === reference);
  expect(matches).toHaveLength(1);
  expect(matches[0]).toMatchObject({
    id: invoiceId,
    status: "Pending payment",
  });
  const events = (
    await (
      await request.get(`/api/v1/invoices/${invoiceId}/activity`, { headers })
    ).json()
  ).data as Array<{ kind: string }>;
  expect(
    events.filter((event) => event.kind === "invoice.created"),
  ).toHaveLength(1);
  expect(
    events.filter((event) => event.kind === "invoice.Pending payment"),
  ).toHaveLength(1);
});

test("a pending operation from another user scope is not replayed or reused", async ({
  page,
  request,
}) => {
  const headers = { authorization: `Bearer ${process.env.PONTE_DEV_TOKEN}` };
  const rows = (
    await (await request.get("/api/v1/invoices", { headers })).json()
  ).data as Array<{ id: string; reference: string }>;
  const id = rows.find((invoice) => invoice.reference === "PNT-2026-1048")!.id;
  const oldScope = "a".repeat(64);
  const oldKey = "11111111-1111-4111-8111-111111111111";
  await page.addInitScript(
    ({ id, oldScope, oldKey }) => {
      const storageKey = `ponte-payment-operation-v1:${oldScope}:${id}`;
      if (!sessionStorage.getItem(storageKey))
        sessionStorage.setItem(
          storageKey,
          JSON.stringify({
            version: 1,
            scope: oldScope,
            invoiceId: id,
            status: "Funded",
            route: "direct",
            key: oldKey,
            quoteKey: "22222222-2222-4222-8222-222222222222",
          }),
        );
    },
    { id, oldScope, oldKey },
  );
  const sent: Array<{ key: string; scope: string }> = [];
  await page.route(`**/api/v1/invoices/${id}/transitions`, async (route) => {
    if (route.request().method() === "POST")
      sent.push({
        key: route.request().headers()["idempotency-key"],
        scope: route.request().headers()["x-ponte-operation-scope"],
      });
    await route.continue();
  });
  await page.goto(`/app/invoices/${id}`);
  const button = page.getByRole("button", {
    name: "Simulate Pix payment received",
  });
  await expect(button).toBeEnabled();
  expect(sent).toHaveLength(0);
  await button.click();
  await expect(
    page.getByRole("heading", { name: "Compare illustrative routes" }),
  ).toBeVisible();
  expect(sent).toHaveLength(1);
  expect(sent[0].scope).not.toBe(oldScope);
  expect(sent[0].key).not.toBe(oldKey);
});
