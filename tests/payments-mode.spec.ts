import { test, expect } from "@playwright/test";
import { resetFixtures } from "./setup-database";

/**
 * Phase 3A.1 (D7): the simulated confirmation control is gated on the
 * server-reported payment mode and fails closed — disabled until the mode
 * read resolves, and disabled whenever the mode is not `simulation`.
 */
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

async function pendingInvoiceId(
  request: import("@playwright/test").APIRequestContext,
): Promise<string> {
  const response = await request.get("/api/v1/invoices", {
    headers: { authorization: `Bearer ${process.env.PONTE_DEV_TOKEN}` },
  });
  expect(response.status()).toBe(200);
  const { data } = await response.json();
  // The simulated-confirmation control only exists on the seeded invoice whose
  // reference carries a simulated payment record.
  const target = data.find(
    (i: { reference: string; status: string }) =>
      i.reference === "PNT-2026-1048" && i.status === "Pending payment",
  );
  expect(target).toBeTruthy();
  return target.id;
}

test("sandbox mode disables the simulated confirmation control", async ({
  page,
  request,
}) => {
  const invoiceId = await pendingInvoiceId(request);
  await page.route("**/api/v1/payments/mode", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: { mode: "sandbox" },
        requestId: "mode-mock-sandbox",
      }),
    }),
  );
  await page.goto(`/app/invoices/${invoiceId}`);
  await expect(
    page.getByRole("button", { name: "Simulate Pix payment received" }),
  ).toBeDisabled();
});

test("simulation mode (default server read) keeps the control enabled", async ({
  page,
  request,
}) => {
  const invoiceId = await pendingInvoiceId(request);
  // No mock: the real endpoint answers with the default `simulation` mode.
  await page.goto(`/app/invoices/${invoiceId}`);
  await expect(
    page.getByRole("button", { name: "Simulate Pix payment received" }),
  ).toBeEnabled();
});
