import { expect, test, type Page } from "@playwright/test";

async function hideNextDevIndicator(page: Page) {
  await page.addStyleTag({
    content: "nextjs-portal { display: none !important; }",
  });
}

test("anonymous desktop visitor completes the full guided demo without calling an API", async ({
  page,
  context,
}) => {
  await context.clearCookies();
  await context.addCookies([
    { name: "ponte-locale", value: "en-US", domain: "localhost", path: "/" },
  ]);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const apiRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/")) apiRequests.push(url.pathname);
  });

  await page.goto("/demo");
  await hideNextDevIndicator(page);
  await expect(page.getByRole("heading", { name: "A complete payment journey, without a login." })).toBeVisible();
  await expect(page.getByText("Synthetic demonstration only", { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/Every amount, Pix event, FX rate, route, USDG output and settlement shown here is synthetic/)).toBeVisible();
  await expect(page.getByRole("link", { name: /GitHub sign-in · private workspace/ })).toHaveAttribute("href", "/sign-in");
  await expect(page.getByTestId("judge-step-0")).toBeVisible();
  await expect(page.getByText("PNT-DEMO-2026-1048")).toBeVisible();
  await page.screenshot({ path: "test-results/judge-demo-desktop-invoice.png", fullPage: true });

  await page.getByTestId("judge-next-pix").click();
  await expect(page.getByTestId("judge-step-1")).toBeVisible();
  await expect(page.getByText("PONTE-DEMO-PIX-1048")).toBeVisible();
  await page.getByTestId("judge-pix-confirm").click();

  await expect(page.getByTestId("judge-step-2")).toBeVisible();
  await expect(page.getByText("1 USDG = R$ 5.25")).toBeVisible();
  await page.getByTestId("judge-route-split").click();
  await expect(page.getByTestId("judge-route-split")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("473.33 USDG")).toBeVisible();
  await page.getByTestId("judge-route-continue").click();

  await expect(page.getByTestId("judge-step-3")).toBeVisible();
  await expect(page.getByText("SIM-RECEIPT-1048")).toBeVisible();
  await expect(page.getByText(/No blockchain transaction occurred\./)).toBeVisible();
  await expect(page.getByText(/No transaction hash/)).toBeVisible();
  await page.getByTestId("judge-receipt-evidence").click();

  await expect(page.getByTestId("judge-step-4")).toBeVisible();
  await expect(page.getByRole("heading", { name: "No application evidence has been anchored yet." })).toBeVisible();
  await expect(page.getByText(/does not create invoices, payments, evidence records or outbox entries/)).toBeVisible();
  await page.screenshot({ path: "test-results/judge-demo-desktop-evidence.png", fullPage: true });
  expect(apiRequests).toEqual([]);

  await page.getByTestId("judge-demo-restart").click();
  await expect(page.getByTestId("judge-step-0")).toBeVisible();
  expect(apiRequests).toEqual([]);
});

test("anonymous Portuguese mobile visitor can complete the walkthrough without horizontal overflow", async ({
  page,
  context,
}) => {
  await context.clearCookies();
  await context.addCookies([
    { name: "ponte-locale", value: "pt-BR", domain: "localhost", path: "/" },
  ]);
  await page.setViewportSize({ width: 390, height: 844 });
  const apiRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/")) apiRequests.push(url.pathname);
  });

  await page.goto("/demo");
  await hideNextDevIndicator(page);
  await expect(page.getByRole("heading", { name: "Uma jornada de pagamento completa, sem precisar entrar." })).toBeVisible();
  await expect(page.getByText("Somente demonstração sintética", { exact: true }).first()).toBeVisible();
  await page.getByTestId("judge-next-pix").click();
  await expect(page.getByTestId("judge-step-1")).toBeVisible();
  await page.getByTestId("judge-pix-confirm").click();
  await expect(page.getByTestId("judge-step-2")).toBeVisible();
  await page.getByTestId("judge-route-multi").click();
  await page.getByTestId("judge-route-continue").click();
  await expect(page.getByTestId("judge-step-3")).toBeVisible();
  await page.getByTestId("judge-receipt-evidence").click();
  await expect(page.getByRole("heading", { name: "Nenhuma evidência da aplicação foi ancorada até o momento." })).toBeVisible();

  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(390);

  const [logoBox, languageBox, privateLinkBox] = await Promise.all([
    page.locator(".judge-header .logo").boundingBox(),
    page.locator(".judge-header .judge-language-control").boundingBox(),
    page.locator(".judge-header .judge-private-link").boundingBox(),
  ]);
  expect(logoBox).not.toBeNull();
  expect(languageBox).not.toBeNull();
  expect(privateLinkBox).not.toBeNull();
  if (!logoBox || !languageBox || !privateLinkBox) {
    throw new Error("Mobile demo header controls must have visible layout boxes");
  }

  // Keep all three header controls separated and comfortably inside the viewport.
  expect(logoBox.x).toBeGreaterThanOrEqual(12);
  expect(logoBox.x + logoBox.width + 8).toBeLessThanOrEqual(languageBox.x);
  expect(languageBox.x + languageBox.width + 8).toBeLessThanOrEqual(privateLinkBox.x);
  expect(privateLinkBox.x + privateLinkBox.width).toBeLessThanOrEqual(378);

  const headerMetrics = await page.locator(".judge-header").evaluate((header) => ({
    clientWidth: header.clientWidth,
    scrollWidth: header.scrollWidth,
  }));
  expect(headerMetrics.scrollWidth).toBeLessThanOrEqual(headerMetrics.clientWidth);

  // The visible compact labels must fit, while assistive technology retains the full names.
  const compactLocale = page.locator(".judge-language-compact");
  const compactSignIn = page.locator(".judge-private-compact");
  await expect(compactLocale).toBeVisible();
  await expect(compactLocale).toHaveText("PT-BR");
  await expect(compactSignIn).toBeVisible();
  await expect(compactSignIn).toHaveText("GitHub");

  const [compactLocaleBox, compactSignInBox] = await Promise.all([
    compactLocale.boundingBox(),
    compactSignIn.boundingBox(),
  ]);
  expect(compactLocaleBox).not.toBeNull();
  expect(compactSignInBox).not.toBeNull();
  if (!compactLocaleBox || !compactSignInBox) {
    throw new Error("Compact mobile header labels must be visible");
  }
  expect(compactLocaleBox.x).toBeGreaterThanOrEqual(languageBox.x);
  expect(compactLocaleBox.x + compactLocaleBox.width).toBeLessThanOrEqual(
    languageBox.x + languageBox.width,
  );
  expect(compactSignInBox.x).toBeGreaterThanOrEqual(privateLinkBox.x);
  expect(compactSignInBox.x + compactSignInBox.width).toBeLessThanOrEqual(
    privateLinkBox.x + privateLinkBox.width,
  );

  const languageSelect = page.locator(".judge-header .language-selector select");
  await expect(languageSelect).toHaveAccessibleName("Idioma");
  await expect(languageSelect.locator('option[value="pt-BR"]')).toHaveText("Português (Brasil)");
  await expect(languageSelect.locator('option[value="en-US"]')).toHaveText("English");

  const privateSignInLink = page.locator('a[href="/sign-in"]');
  await expect(privateSignInLink).toBeVisible();
  await expect(privateSignInLink).toHaveAttribute("href", "/sign-in");
  await expect(privateSignInLink).toHaveAccessibleName(
    "Acesso com GitHub · ambiente privado",
  );
  expect(apiRequests).toEqual([]);
  await page.screenshot({ path: "test-results/judge-demo-mobile-evidence.png", fullPage: true });
});

test("every landing-page demo call to action opens /demo and GitHub sign-in stays separate", async ({
  page,
  context,
}) => {
  await context.clearCookies();
  await context.addCookies([
    { name: "ponte-locale", value: "en-US", domain: "localhost", path: "/" },
  ]);
  await page.goto("/");
  const demoLinks = page.locator('a[href="/demo"]');
  await expect(demoLinks).toHaveCount(5);
  const signIn = page.getByRole("link", { name: "Sign in", exact: true });
  await expect(signIn).toHaveAttribute("href", "/sign-in");
  await demoLinks.first().click();
  await expect(page).toHaveURL(/\/demo$/);
  await expect(page.getByTestId("judge-step-0")).toBeVisible();
});
