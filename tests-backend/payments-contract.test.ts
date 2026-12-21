import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { PoolClient } from "pg";
import type { Invoice } from "../src/lib/models";
import {
  findBlockingAdjustment,
  findPaymentIntentById,
  pool,
  transaction,
} from "../src/server/repository";
import { execute, ApiError, __testOnlyExecute } from "../src/server/service";
import { fixtures } from "./helpers/fixtures";
import { adminPool, testDatabaseIdentities } from "./helpers/database-identities";
import {
  assertDisposableApplicationTarget,
  assertDisposableTestAdminTarget,
  verifyDisposableBootstrapServer,
  TEST_ADMIN_ROLE,
} from "./helpers/bootstrap-target";
import { openDbTransactionDepth } from "../src/server/tx-boundary";
import {
  __testOnlyGetFakeCharge,
  __testOnlyGetFakeCreateChargeInputs,
  __testOnlyResetFakeProvider,
  __testOnlySetFakeCallObserver,
  __testOnlySetFakeChargeState,
  __testOnlySetFakeCreateChargeFault,
  __testOnlySetFakeProviderDown,
  __testOnlySetFakeWebhookShape,
  fakeAdapter,
  fakeWebhookSignature,
  type FakeCallKind,
} from "../src/server/payments/fake";
import { POST as webhookPOST } from "../src/app/api/webhooks/pix/[provider]/route";
import {
  applyAuthoritativeObservation,
  processVerifiedEvent,
  recoveryObservationId,
} from "../src/server/payments/webhook";

/**
 * Phase 3A.1 payment-provider contract suite (readiness §7):
 * mode gate (D7), charge creation (D1/§5.2), verified webhook processing
 * (D5/D6/§5.3), audit actors (D3), database constraints (010), tenant
 * isolation, and fail-closed configuration. Tests are sequential and share
 * one process: the fake adapter's charge state and the process environment
 * are saved/restored around the suite.
 */

const token = process.env.PONTE_DEV_TOKEN!;
const business = process.env.PONTE_DEV_BUSINESS_ID!;
const devUser = process.env.PONTE_DEV_USER_ID!;
const FAKE_SECRET = "ponte-contract-webhook-secret-0123456789";
const REGISTRY = "0x1111111111111111111111111111111111111111";
const { appUrl, adminUrl } = testDatabaseIdentities();

const originalEnv = {
  PONTE_PAYMENTS_MODE: process.env.PONTE_PAYMENTS_MODE,
  PONTE_PIX_PROVIDER: process.env.PONTE_PIX_PROVIDER,
  PONTE_FAKE_WEBHOOK_SECRET: process.env.PONTE_FAKE_WEBHOOK_SECRET,
  PONTE_LOCAL_EVIDENCE_TEST_PROVIDER:
    process.env.PONTE_LOCAL_EVIDENCE_TEST_PROVIDER,
  PONTE_LOCAL_EVIDENCE_TEST_REGISTRY_ADDRESS:
    process.env.PONTE_LOCAL_EVIDENCE_TEST_REGISTRY_ADDRESS,
};

function restoreEnv(): void {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

/** Full sandbox configuration: mode + fake adapter + local routing evidence. */
function useSandbox(): void {
  process.env.PONTE_PAYMENTS_MODE = "sandbox";
  process.env.PONTE_PIX_PROVIDER = "fake";
  process.env.PONTE_FAKE_WEBHOOK_SECRET = FAKE_SECRET;
  process.env.PONTE_LOCAL_EVIDENCE_TEST_PROVIDER = "1";
  process.env.PONTE_LOCAL_EVIDENCE_TEST_REGISTRY_ADDRESS =
    process.env.PONTE_LOCAL_EVIDENCE_TEST_REGISTRY_ADDRESS ?? REGISTRY;
}

/**
 * This suite is a deliberate burst of authenticated calls against the
 * development identity. The production rate limiter (120 hits/minute,
 * covered by foundation.test.ts) would otherwise trip mid-suite and poison
 * the shared window for later suites on this disposable database — so the
 * window is cleared at suite start and suite end, same cleanup pattern
 * foundation.test.ts uses after its own limiter assertion.
 */
async function clearRateLimitWindow(): Promise<void> {
  await fixtures("DELETE FROM rate_limits WHERE identity=$1", [
    `${business}:${devUser}`,
  ]);
}

before(async () => {
  await clearRateLimitWindow();
});

after(async () => {
  await clearRateLimitWindow();
  restoreEnv();
  __testOnlyResetFakeProvider();
  await pool.end();
});

const fails = (code: string) => (error: unknown) =>
  error instanceof ApiError && error.code === code;

function input() {
  return {
    reference: `PAYCON-${randomUUID()}`,
    supplier: "Contract supplier",
    wallet: `0x${"a".repeat(40)}`,
    fundingMinor: "2500001",
    due: "2027-12-20",
    description: "Phase 3A.1 contract test",
  };
}

function apiRequest(
  resource: string,
  path: string,
  body?: unknown,
  key = randomUUID(),
  method = "POST",
) {
  return execute(
    new Request(`http://localhost/api/v1/${resource}${path}`, {
      method: body === undefined ? "GET" : method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "idempotency-key": key,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    [resource, ...path.split("/").filter(Boolean)],
  );
}

function request(path: string, body?: unknown, key = randomUUID()) {
  return apiRequest("invoices", path, body, key);
}

async function createPending(): Promise<Invoice> {
  const invoice = (await request("", input())) as Invoice;
  await request(`/${invoice.id}/transitions`, { status: "Pending payment" });
  return invoice;
}

interface ChargeResult {
  id: string;
  provider: string;
  providerPaymentId: string;
  status: string;
  qrPayload: string;
  expiresAt: string;
}

async function createCharge(invoiceId: string): Promise<ChargeResult> {
  return (await request(`/${invoiceId}/charges`, {})) as ChargeResult;
}

interface WebhookBody {
  eventId: string;
  providerPaymentId: string;
  eventType: string;
}

async function deliver(
  body: WebhookBody,
  opts: { secret?: string | null; provider?: string } = {},
): Promise<{ status: number; body: Record<string, any> }> {
  const text = JSON.stringify(body);
  const provider = opts.provider ?? "fake";
  const secret = opts.secret === undefined ? FAKE_SECRET : opts.secret;
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (secret !== null)
    headers["x-fake-signature"] = fakeWebhookSignature(text, secret);
  const response = await webhookPOST(
    new Request(`http://localhost/api/webhooks/pix/${provider}`, {
      method: "POST",
      headers,
      body: text,
    }),
    { params: Promise.resolve({ provider }) },
  );
  return { status: response.status, body: (await response.json()) as any };
}

async function invoiceStatus(id: string): Promise<string | undefined> {
  const result = await pool.query<{ status: string }>(
    "SELECT status FROM invoices WHERE business_id=$1 AND id=$2",
    [business, id],
  );
  return result.rows[0]?.status;
}

async function paymentRows(invoiceId: string) {
  const result = await pool.query(
    "SELECT id,provider,provider_reference,funding_minor FROM payments WHERE business_id=$1 AND invoice_id=$2",
    [business, invoiceId],
  );
  return result.rows;
}

async function intentRow(intentId: string) {
  const result = await pool.query<Record<string, any>>(
    "SELECT * FROM payment_intents WHERE business_id=$1 AND id=$2",
    [business, intentId],
  );
  return result.rows[0];
}

async function invoiceEventRows(invoiceId: string, kind: string) {
  const result = await pool.query<Record<string, any>>(
    "SELECT actor_kind,actor_id,actor_ref,correlation_id,kind,previous_state,new_state FROM payment_events WHERE business_id=$1 AND invoice_id=$2 AND kind=$3 ORDER BY created_at,id",
    [business, invoiceId, kind],
  );
  return result.rows;
}

async function adjustmentRows(invoiceId: string) {
  const result = await pool.query<Record<string, any>>(
    "SELECT id,kind,status,amount_minor,provider_reference,payment_id,provider_event_id,provider_observation_id FROM payment_adjustments WHERE business_id=$1 AND invoice_id=$2 ORDER BY created_at,id",
    [business, invoiceId],
  );
  return result.rows;
}

async function inboxRow(eventId: string) {
  const result = await pool.query<{
    outcome: string | null;
    processed_at: Date | null;
  }>(
    "SELECT outcome,processed_at FROM provider_webhook_events WHERE provider='fake' AND event_id=$1",
    [eventId],
  );
  return result.rows[0];
}

async function inboxCount(): Promise<number> {
  const result = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM provider_webhook_events WHERE provider='fake'",
  );
  return Number(result.rows[0].count);
}

async function evidenceCount(invoiceId: string): Promise<number> {
  const result = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM route_decision_evidence WHERE business_id=$1 AND invoice_id=$2",
    [business, invoiceId],
  );
  return Number(result.rows[0].count);
}

/** Create a Pending-payment invoice, a charge, and fund it via webhook. */
async function fundedCharge() {
  const invoice = await createPending();
  const charge = await createCharge(invoice.id);
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "paid",
    paidAt: new Date().toISOString(),
  });
  const result = await deliver({
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.paid",
  });
  assert.equal(result.body.data.outcome, "processed");
  assert.equal(await invoiceStatus(invoice.id), "Funded");
  return { invoice, charge };
}

async function createQuote(invoiceId: string): Promise<{ id: string }> {
  return (await request(`/${invoiceId}/quotes`, {})) as { id: string };
}

function routingBody(quoteId: string) {
  return { status: "Routing", route: "split", quoteId };
}

// ---------------------------------------------------------------------------

test("payment mode defaults to simulation and reads through the API", async () => {
  delete process.env.PONTE_PAYMENTS_MODE;
  assert.deepEqual(await apiRequest("payments", "/mode"), {
    mode: "simulation",
  });
});

test("sandbox mode rejects browser confirmations server-side (D7)", async () => {
  process.env.PONTE_PAYMENTS_MODE = "sandbox";
  const invoice = await createPending();
  await assert.rejects(
    request(`/${invoice.id}/payments`, {}),
    fails("SIMULATION_DISABLED"),
  );
  await assert.rejects(
    request(`/${invoice.id}/transitions`, { status: "Funded" }),
    fails("SIMULATION_DISABLED"),
  );
  assert.equal(await invoiceStatus(invoice.id), "Pending payment");
  assert.equal((await paymentRows(invoice.id)).length, 0);
  assert.deepEqual(await apiRequest("payments", "/mode"), { mode: "sandbox" });
});

test("off mode disables payment writes, charges, and webhooks; reads keep working", async () => {
  process.env.PONTE_PAYMENTS_MODE = "off";
  const invoice = await createPending();
  await assert.rejects(
    request(`/${invoice.id}/payments`, {}),
    fails("PAYMENTS_OFF"),
  );
  await assert.rejects(
    request(`/${invoice.id}/charges`, {}),
    fails("CHARGES_DISABLED"),
  );
  const hook = await deliver({
    eventId: randomUUID(),
    providerPaymentId: "fake_off",
    eventType: "charge.paid",
  });
  assert.equal(hook.status, 409);
  assert.equal(hook.body.error.code, "WEBHOOKS_DISABLED");
  assert.deepEqual(await apiRequest("payments", "/mode"), { mode: "off" });
  const read = (await request(`/${invoice.id}`)) as Invoice;
  assert.equal(read.status, "Pending payment");
});

test("an invalid payment mode fails closed as 503", async () => {
  process.env.PONTE_PAYMENTS_MODE = "not-a-mode";
  await assert.rejects(
    apiRequest("payments", "/mode"),
    fails("PAYMENTS_MODE_INVALID"),
  );
  const invoice = await createPending();
  await assert.rejects(
    request(`/${invoice.id}/payments`, {}),
    fails("PAYMENTS_MODE_INVALID"),
  );
});

test("charges and webhooks fail closed without complete provider configuration", async () => {
  process.env.PONTE_PAYMENTS_MODE = "sandbox";
  delete process.env.PONTE_PIX_PROVIDER;
  delete process.env.PONTE_FAKE_WEBHOOK_SECRET;
  const invoice = await createPending();
  await assert.rejects(
    request(`/${invoice.id}/charges`, {}),
    fails("PROVIDER_NOT_CONFIGURED"),
  );
  const noProvider = await deliver({
    eventId: randomUUID(),
    providerPaymentId: "fake_x",
    eventType: "charge.paid",
  });
  assert.equal(noProvider.status, 503);
  assert.equal(noProvider.body.error.code, "PROVIDER_NOT_CONFIGURED");

  process.env.PONTE_PIX_PROVIDER = "fake";
  process.env.PONTE_FAKE_WEBHOOK_SECRET = "too-short";
  await assert.rejects(
    request(`/${invoice.id}/charges`, {}),
    fails("PROVIDER_NOT_CONFIGURED"),
  );

  process.env.PONTE_FAKE_WEBHOOK_SECRET = FAKE_SECRET;
  const body: WebhookBody = {
    eventId: randomUUID(),
    providerPaymentId: "fake_x",
    eventType: "charge.paid",
  };
  const unknownSegment = await deliver(body, { provider: "bogus" });
  assert.equal(unknownSegment.status, 404);
  const mismatched = await deliver(body, { provider: "woovi" });
  assert.equal(mismatched.status, 503);
  assert.equal(mismatched.body.error.code, "PROVIDER_NOT_CONFIGURED");
});

test("charge lifecycle: create, idempotent replay, duplicate blocked, GET 404 (§5.2)", async () => {
  useSandbox();
  const invoice = await createPending();
  const key = randomUUID();
  const charge = (await request(`/${invoice.id}/charges`, {}, key)) as ChargeResult;
  assert.equal(charge.provider, "fake");
  assert.equal(charge.status, "pending");
  assert.equal(charge.providerPaymentId, `fake_${charge.id}`);
  assert.ok(charge.qrPayload.includes(charge.providerPaymentId));
  assert.ok(Date.parse(charge.expiresAt) > Date.now());

  const intent = await intentRow(charge.id);
  assert.equal(intent.status, "pending");
  assert.equal(intent.provider, "fake");
  assert.equal(intent.provider_payment_id, charge.providerPaymentId);
  assert.equal(intent.external_reference, `${business}:${invoice.id}`);
  assert.equal(intent.amount_minor, "2500001");
  assert.equal(intent.qr_payload, charge.qrPayload);
  assert.ok(intent.provider_expires_at);

  const events = await invoiceEventRows(invoice.id, "payment_intent.created");
  assert.equal(events.length, 1);
  assert.equal(events[0].actor_kind, "user");
  assert.equal(events[0].actor_id, devUser);
  assert.equal(events[0].actor_ref, null);
  assert.equal(events[0].correlation_id, charge.id);
  assert.equal(events[0].previous_state, "Pending payment");
  assert.equal(events[0].new_state, "Pending payment");

  // Idempotent replay returns the stored response verbatim.
  const replay = await request(`/${invoice.id}/charges`, {}, key);
  assert.deepEqual(replay, charge);

  // One live charge per invoice.
  await assert.rejects(
    request(`/${invoice.id}/charges`, {}),
    fails("LIVE_INTENT_EXISTS"),
  );
  await assert.rejects(
    apiRequest("invoices", `/${invoice.id}/charges`, undefined, randomUUID(), "GET"),
    fails("NOT_FOUND"),
  );

  // Status gate: charges exist only for Pending payment.
  const draft = (await request("", input())) as Invoice;
  await assert.rejects(
    request(`/${draft.id}/charges`, {}),
    fails("INVALID_TRANSITION"),
  );

  // Route-level 201 for POST …/charges.
  const { POST } = await import("../src/app/api/v1/[...path]/route");
  const second = await createPending();
  const response = await POST(
    new Request(`http://localhost/api/v1/invoices/${second.id}/charges`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      body: "{}",
    }),
    { params: Promise.resolve({ path: ["invoices", second.id, "charges"] }) },
  );
  assert.equal(response.status, 201);
});


test("duplicate charge-creation requests collapse onto one charge (§5.9)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  const key = randomUUID();
  const first = (await request(`/${invoice.id}/charges`, {}, key)) as ChargeResult;
  const second = (await request(`/${invoice.id}/charges`, {}, key)) as ChargeResult;
  assert.deepEqual(second, first);
  const intents = await fixtures(
    "SELECT id,status,provider_payment_id,idempotency_key FROM payment_intents WHERE invoice_id=$1",
    [invoice.id],
  );
  assert.equal(intents.rowCount, 1);
  assert.equal(intents.rows[0].status, "pending");
  assert.equal(intents.rows[0].idempotency_key, key);
  assert.equal(intents.rows[0].provider_payment_id, first.providerPaymentId);
  // Exactly one provider-side charge and one audit event.
  assert.equal(
    (await fixtures(
      "SELECT id FROM payment_intents WHERE provider_payment_id=$1",
      [first.providerPaymentId],
    )).rowCount,
    1,
  );
  assert.equal(
    (await invoiceEventRows(invoice.id, "payment_intent.created")).length,
    1,
  );
  // A DIFFERENT key is still refused while the charge is live.
  await assert.rejects(
    request(`/${invoice.id}/charges`, {}),
    fails("LIVE_INTENT_EXISTS"),
  );
});

test("concurrent charge requests: one live charge per invoice; same key converges (§5.9)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  // Different keys race: the invoice lock + live index admit exactly one.
  const results = await Promise.allSettled([
    request(`/${invoice.id}/charges`, {}, randomUUID()),
    request(`/${invoice.id}/charges`, {}, randomUUID()),
  ]);
  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const rejected = results.filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1, "exactly one concurrent request wins");
  assert.equal(rejected.length, 1);
  const reason = (rejected[0] as PromiseRejectedResult).reason;
  assert.ok(reason instanceof ApiError);
  assert.equal(reason.code, "LIVE_INTENT_EXISTS");
  assert.equal(
    (await fixtures(
      "SELECT id FROM payment_intents WHERE invoice_id=$1",
      [invoice.id],
    )).rowCount,
    1,
  );

  // Same key races: both converge on ONE provider charge and one response.
  const invoice2 = await createPending();
  const key = randomUUID();
  const pair = await Promise.all([
    request(`/${invoice2.id}/charges`, {}, key),
    request(`/${invoice2.id}/charges`, {}, key),
  ]);
  assert.deepEqual(pair[0], pair[1]);
  assert.equal(
    (await fixtures(
      "SELECT id FROM payment_intents WHERE invoice_id=$1",
      [invoice2.id],
    )).rowCount,
    1,
  );
  assert.equal(
    (await invoiceEventRows(invoice2.id, "payment_intent.created")).length,
    1,
  );
});

test("provider success with a lost response recovers by idempotency key — no second charge (§5.9)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  const key = randomUUID();
  __testOnlySetFakeCreateChargeFault("timeout_after_create");
  try {
    await assert.rejects(
      request(`/${invoice.id}/charges`, {}, key),
      fails("PROVIDER_UNAVAILABLE"),
    );
  } finally {
    __testOnlySetFakeCreateChargeFault("none");
  }
  // The uncertain outcome is explicit; the provider already has the charge.
  const inFlight = await fixtures(
    "SELECT id,status,provider_payment_id FROM payment_intents WHERE invoice_id=$1",
    [invoice.id],
  );
  assert.equal(inFlight.rowCount, 1);
  assert.equal(inFlight.rows[0].status, "creation_unknown");
  assert.equal(inFlight.rows[0].provider_payment_id, null);
  const orphanId = `fake_${inFlight.rows[0].id}`;
  assert.ok(__testOnlyGetFakeCharge(orphanId), "provider kept the charge");

  // Retry with the ORIGINAL idempotency key: consult by key first, adopt the
  // existing charge, complete Phase C — same provider id, still one charge.
  const recovered = (await request(`/${invoice.id}/charges`, {}, key)) as ChargeResult;
  assert.equal(recovered.providerPaymentId, orphanId);
  assert.equal(recovered.status, "pending");
  const after = await fixtures(
    "SELECT status,provider_payment_id,qr_payload FROM payment_intents WHERE id=$1",
    [inFlight.rows[0].id],
  );
  assert.equal(after.rows[0].status, "pending");
  assert.equal(after.rows[0].provider_payment_id, orphanId);
  assert.equal(after.rows[0].qr_payload, recovered.qrPayload);
  assert.equal(
    (await invoiceEventRows(invoice.id, "payment_intent.created")).length,
    1,
  );
});

test("provider timeout with unknown outcome creates nothing and retries with the same key (§5.9)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  const key = randomUUID();
  __testOnlySetFakeCreateChargeFault("timeout_before_create");
  try {
    await assert.rejects(
      request(`/${invoice.id}/charges`, {}, key),
      fails("PROVIDER_UNAVAILABLE"),
    );
  } finally {
    __testOnlySetFakeCreateChargeFault("none");
  }
  const inFlight = await fixtures(
    "SELECT id,status FROM payment_intents WHERE invoice_id=$1",
    [invoice.id],
  );
  assert.equal(inFlight.rows[0].status, "creation_unknown");
  // Nothing reached the provider: a blind retry would be harmless, but the
  // flow still consults by key first (findChargeByIdempotencyKey → not
  // found) and only then re-creates with the SAME idempotency key.
  const recovered = (await request(`/${invoice.id}/charges`, {}, key)) as ChargeResult;
  assert.equal(recovered.providerPaymentId, `fake_${inFlight.rows[0].id}`);
  assert.equal(
    (await fixtures(
      "SELECT status FROM payment_intents WHERE id=$1",
      [inFlight.rows[0].id],
    )).rows[0].status,
    "pending",
  );
  assert.equal(
    (await invoiceEventRows(invoice.id, "payment_intent.created")).length,
    1,
  );
});

test("database failure after provider success leaves a recoverable creating intent (§5.9)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  const key = randomUUID();
  const chargeRequest = (hookKey: string) =>
    __testOnlyExecute(
      new Request(`http://localhost/api/v1/invoices/${invoice.id}/charges`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "idempotency-key": hookKey,
        },
        body: "{}",
      }),
      ["invoices", invoice.id, "charges"],
      {
        chargeCreationTestHooks: {
          beforePhaseC: () => {
            throw new Error("injected phase C persistence failure");
          },
        },
      },
    );
  // Phase B succeeded at the provider; Phase C's transaction dies.
  await assert.rejects(chargeRequest(key), /injected phase C persistence failure/);
  const stuck = await fixtures(
    "SELECT id,status,provider_payment_id FROM payment_intents WHERE invoice_id=$1",
    [invoice.id],
  );
  assert.equal(stuck.rowCount, 1);
  assert.equal(stuck.rows[0].status, "creating");
  assert.equal(stuck.rows[0].provider_payment_id, null);
  // No audit event and no idempotency row were committed by the failed tail.
  assert.equal(
    (await invoiceEventRows(invoice.id, "payment_intent.created")).length,
    0,
  );
  const providerId = `fake_${stuck.rows[0].id}`;
  assert.ok(__testOnlyGetFakeCharge(providerId), "provider charge survived");

  // Retry with the original key: consult finds the charge, Phase C commits —
  // one charge, one intent, exactly one audit event.
  const recovered = (await request(`/${invoice.id}/charges`, {}, key)) as ChargeResult;
  assert.equal(recovered.providerPaymentId, providerId);
  assert.equal(
    (await fixtures(
      "SELECT status FROM payment_intents WHERE id=$1",
      [stuck.rows[0].id],
    )).rows[0].status,
    "pending",
  );
  assert.equal(
    (await invoiceEventRows(invoice.id, "payment_intent.created")).length,
    1,
  );
});

test("transaction-boundary audit: no provider call runs inside a database transaction (§5.9)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const observed: Array<{ kind: FakeCallKind; depth: number }> = [];
  __testOnlySetFakeCallObserver((kind) =>
    observed.push({ kind, depth: openDbTransactionDepth() }),
  );
  try {
    // createCharge: Phase B of a fresh creation.
    const invoice = await createPending();
    const first = await request(`/${invoice.id}/charges`, {}, randomUUID());
    // fetchCharge: the pre-transaction webhook re-read.
    __testOnlySetFakeChargeState((first as ChargeResult).providerPaymentId, {
      status: "paid",
      paidAt: new Date().toISOString(),
    });
    const delivered = await deliver({
      eventId: randomUUID(),
      providerPaymentId: (first as ChargeResult).providerPaymentId,
      eventType: "charge.paid",
    });
    assert.equal(delivered.status, 200);
    // findChargeByIdempotencyKey: the recovery consult after an uncertain
    // attempt (consult-before-retry runs outside every transaction too).
    const invoice2 = await createPending();
    const key = randomUUID();
    __testOnlySetFakeCreateChargeFault("timeout_before_create");
    try {
      await assert.rejects(
        request(`/${invoice2.id}/charges`, {}, key),
        fails("PROVIDER_UNAVAILABLE"),
      );
    } finally {
      __testOnlySetFakeCreateChargeFault("none");
    }
    await request(`/${invoice2.id}/charges`, {}, key);
  } finally {
    __testOnlySetFakeCallObserver(null);
  }
  const kinds = new Set(observed.map((entry) => entry.kind));
  assert.ok(kinds.has("createCharge"), "createCharge was observed");
  assert.ok(kinds.has("fetchCharge"), "fetchCharge was observed");
  assert.ok(
    kinds.has("findChargeByIdempotencyKey"),
    "recovery consult was observed",
  );
  for (const entry of observed)
    assert.equal(
      entry.depth,
      0,
      `${entry.kind} ran at transaction depth ${entry.depth}`,
    );

  // The audit fails closed: a provider call issued from INSIDE a
  // transaction throws instead of silently holding row locks across it.
  await assert.rejects(
    transaction(async () => {
      await fakeAdapter.fetchCharge("fake_boundary_audit_never");
    }),
    /TX_BOUNDARY_VIOLATION/,
  );
});

test("forged webhook deliveries write nothing (401)", async () => {
  useSandbox();
  const invoice = await createPending();
  const charge = await createCharge(invoice.id);
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "paid",
    paidAt: new Date().toISOString(),
  });
  const body: WebhookBody = {
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.paid",
  };

  const forged = await deliver(body, { secret: "wrong-secret-wrong-secret-x" });
  assert.equal(forged.status, 401);
  assert.equal(forged.body.error.code, "WEBHOOK_SIGNATURE_INVALID");
  assert.equal(await inboxRow(body.eventId), undefined);

  const unsigned = await deliver(
    { ...body, eventId: randomUUID() },
    { secret: null },
  );
  assert.equal(unsigned.status, 401);

  const text = "{not-json";
  const malformed = await webhookPOST(
    new Request("http://localhost/api/webhooks/pix/fake", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-fake-signature": fakeWebhookSignature(text, FAKE_SECRET),
      },
      body: text,
    }),
    { params: Promise.resolve({ provider: "fake" }) },
  );
  assert.equal(malformed.status, 400);
  assert.equal(((await malformed.json()) as any).error.code, "INVALID_WEBHOOK_EVENT");

  assert.equal(await invoiceStatus(invoice.id), "Pending payment");
  assert.equal((await paymentRows(invoice.id)).length, 0);
  assert.equal((await intentRow(charge.id)).status, "pending");
});

test("signed webhook deliveries with non-object JSON roots fail closed (400)", async () => {
  useSandbox();
  const invoice = await createPending();
  const charge = await createCharge(invoice.id);
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "paid",
    paidAt: new Date().toISOString(),
  });
  const before = await inboxCount();
  // Correctly signed raw bodies whose root is NOT a JSON object: `null`,
  // array, string, number and boolean must all fail through
  // WebhookPayloadError (400 INVALID_WEBHOOK_EVENT) — never an uncaught
  // TypeError surfaced as 500 INTERNAL_ERROR, and never a write of any
  // kind (inbox row, payment, adjustment, or state change).
  const roots = ["null", "[1,2,3]", '"a-string"', "42", "true"];
  for (const text of roots) {
    const response = await webhookPOST(
      new Request("http://localhost/api/webhooks/pix/fake", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-fake-signature": fakeWebhookSignature(text, FAKE_SECRET),
        },
        body: text,
      }),
      { params: Promise.resolve({ provider: "fake" }) },
    );
    assert.equal(response.status, 400, `root ${text}`);
    const payload = (await response.json()) as any;
    assert.equal(
      payload.error.code,
      "INVALID_WEBHOOK_EVENT",
      `root ${text}`,
    );

    assert.equal(await inboxCount(), before, `root ${text} wrote no inbox row`);
    assert.equal(
      await invoiceStatus(invoice.id),
      "Pending payment",
      `root ${text}`,
    );
    assert.equal((await paymentRows(invoice.id)).length, 0, `root ${text}`);
    assert.equal((await adjustmentRows(invoice.id)).length, 0, `root ${text}`);
    assert.equal((await intentRow(charge.id)).status, "pending", `root ${text}`);
  }
});

test("verified paid webhook funds exactly once with provider audit attribution (D3/D5)", async () => {
  useSandbox();
  const invoice = await createPending();
  const charge = await createCharge(invoice.id);
  const paidAt = "2026-12-05T12:00:00.000Z";
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "paid",
    paidAt,
  });
  const body: WebhookBody = {
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.paid",
  };

  const first = await deliver(body);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.data, {
    outcome: "processed",
    eventId: body.eventId,
    providerPaymentId: charge.providerPaymentId,
  });

  const funded = (await request(`/${invoice.id}`)) as Invoice;
  assert.equal(funded.status, "Funded");
  assert.equal(funded.payment?.simulated, false);
  assert.equal(funded.payment?.provider, "fake");
  assert.equal(funded.payment?.receivedAt, paidAt);

  const payments = await paymentRows(invoice.id);
  assert.equal(payments.length, 1);
  assert.equal(payments[0].provider, "fake");
  assert.equal(payments[0].provider_reference, charge.providerPaymentId);
  assert.equal(String(payments[0].funding_minor), "2500001");

  const events = await invoiceEventRows(invoice.id, "invoice.Funded");
  assert.equal(events.length, 1);
  assert.equal(events[0].actor_kind, "provider");
  assert.equal(events[0].actor_id, null);
  assert.equal(events[0].actor_ref, "provider:fake");
  assert.equal(events[0].correlation_id, payments[0].id);
  assert.equal(events[0].previous_state, "Pending payment");
  assert.equal(events[0].new_state, "Funded");

  const intent = await intentRow(charge.id);
  assert.equal(intent.status, "paid");
  assert.ok(intent.paid_at);

  const inbox = await inboxRow(body.eventId);
  assert.equal(inbox?.outcome, "processed");
  assert.ok(inbox?.processed_at);

  // Duplicate delivery of the same event id is a no-op.
  const duplicate = await deliver(body);
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.data.outcome, "duplicate");
  assert.equal((await paymentRows(invoice.id)).length, 1);
  assert.equal((await invoiceEventRows(invoice.id, "invoice.Funded")).length, 1);

  // A distinct second paid event records processed but never double-funds.
  const second = await deliver({ ...body, eventId: randomUUID() });
  assert.equal(second.body.data.outcome, "processed");
  assert.equal((await paymentRows(invoice.id)).length, 1);
  assert.equal((await invoiceEventRows(invoice.id, "invoice.Funded")).length, 1);
});

test("unknown event types are recorded and ignored (no state change)", async () => {
  useSandbox();
  const invoice = await createPending();
  const charge = await createCharge(invoice.id);
  const body: WebhookBody = {
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.mystery",
  };
  const result = await deliver(body);
  assert.equal(result.status, 200);
  assert.equal(result.body.data.outcome, "ignored");
  assert.equal((await inboxRow(body.eventId))?.outcome, "ignored");
  assert.equal(await invoiceStatus(invoice.id), "Pending payment");
  assert.equal((await intentRow(charge.id)).status, "pending");
  assert.equal((await paymentRows(invoice.id)).length, 0);
  assert.equal((await adjustmentRows(invoice.id)).length, 0);
});

test("correlation mismatch flags reconciliation and writes no invoice/payment state (D5)", async () => {
  useSandbox();
  const invoice = await createPending();
  const charge = await createCharge(invoice.id);
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "paid",
    amountMinor: "9999999",
  });
  const body: WebhookBody = {
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.paid",
  };
  const result = await deliver(body);
  assert.equal(result.status, 200);
  assert.equal(result.body.data.outcome, "reconciliation_required");
  assert.equal((await intentRow(charge.id)).status, "reconciliation_required");
  assert.equal((await inboxRow(body.eventId))?.outcome, "reconciliation_required");
  assert.equal(await invoiceStatus(invoice.id), "Pending payment");
  assert.equal((await paymentRows(invoice.id)).length, 0);

  // Reconciliation is sticky: fixing the provider facts does not silently
  // resume automation on a flagged intent.
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    amountMinor: "2500001",
  });
  const retry = await deliver({ ...body, eventId: randomUUID() });
  assert.equal(retry.body.data.outcome, "reconciliation_required");
  assert.equal(await invoiceStatus(invoice.id), "Pending payment");
  assert.equal((await paymentRows(invoice.id)).length, 0);
});

test("early confirmation records funds_pending on the intent and never funds (D5)", async () => {
  useSandbox();
  const invoice = await createPending();
  const charge = await createCharge(invoice.id);
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "confirmed_no_funds",
  });
  const result = await deliver({
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.confirmed",
  });
  assert.equal(result.body.data.outcome, "processed");
  assert.equal((await intentRow(charge.id)).status, "funds_pending");
  assert.equal(await invoiceStatus(invoice.id), "Pending payment");
  assert.equal((await paymentRows(invoice.id)).length, 0);
});

test("expired intent leaves the invoice Pending payment and allows a replacement charge (D4)", async () => {
  useSandbox();
  const invoice = await createPending();
  const charge = await createCharge(invoice.id);
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "expired",
  });
  const result = await deliver({
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.expired",
  });
  assert.equal(result.body.data.outcome, "processed");
  assert.equal((await intentRow(charge.id)).status, "expired");
  assert.equal(await invoiceStatus(invoice.id), "Pending payment");
  assert.equal((await paymentRows(invoice.id)).length, 0);

  const replacement = await createCharge(invoice.id);
  assert.notEqual(replacement.id, charge.id);
  assert.equal((await intentRow(replacement.id)).status, "pending");
  const count = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM payment_intents WHERE business_id=$1 AND invoice_id=$2",
    [business, invoice.id],
  );
  assert.equal(Number(count.rows[0].count), 2);
});

test("provider outage during the authoritative fetch fails with zero writes; the retry succeeds (503)", async () => {
  useSandbox();
  const invoice = await createPending();
  const charge = await createCharge(invoice.id);
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "paid",
    paidAt: new Date().toISOString(),
  });
  const body: WebhookBody = {
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.paid",
  };
  __testOnlySetFakeProviderDown(true);
  try {
    const result = await deliver(body);
    assert.equal(result.status, 503);
    assert.equal(result.body.error.code, "PROVIDER_UNAVAILABLE");
    // The fetch runs before any claim exists: outage → zero writes at all.
    assert.equal(await inboxRow(body.eventId), undefined);
    assert.equal(await invoiceStatus(invoice.id), "Pending payment");
  } finally {
    __testOnlySetFakeProviderDown(false);
  }
  const retry = await deliver(body);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.data.outcome, "processed");
  assert.equal(await invoiceStatus(invoice.id), "Funded");
  assert.equal((await paymentRows(invoice.id)).length, 1);
});


test("same event id delivered before Phase C defers, then correlates and funds exactly once (§5.9)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  const key = randomUUID();
  // Provider success, response lost: the charge EXISTS at the provider but
  // our row has no provider_payment_id yet (creation_unknown).
  __testOnlySetFakeCreateChargeFault("timeout_after_create");
  try {
    await assert.rejects(
      request(`/${invoice.id}/charges`, {}, key),
      fails("PROVIDER_UNAVAILABLE"),
    );
  } finally {
    __testOnlySetFakeCreateChargeFault("none");
  }
  const stuck = await fixtures(
    "SELECT id,status,provider_payment_id FROM payment_intents WHERE invoice_id=$1",
    [invoice.id],
  );
  assert.equal(stuck.rows[0].status, "creation_unknown");
  const intentId = stuck.rows[0].id as string;
  const providerId = `fake_${intentId}`;

  // (1)+(2) THE event (id X) arrives while the intent cannot be correlated:
  // claimed as DEFERRED — it must not fund, and unlike the old
  // ON CONFLICT DO NOTHING claim it must stay re-claimable by the SAME
  // event id (a genuine provider retry of X was previously a permanent
  // duplicate and could never correlate).
  const eventId = randomUUID();
  const event: WebhookBody = {
    eventId,
    providerPaymentId: providerId,
    eventType: "charge.paid",
  };
  const early = await deliver(event);
  // The committed deferred claim is NEVER acknowledged as success: the
  // route answers a retryable 503 so a real provider redelivers the same
  // event id (a 200 would let it stop retrying and strand the event).
  assert.equal(early.status, 503);
  assert.equal(early.body.error.code, "WEBHOOK_DEFERRED");
  assert.equal((await inboxRow(eventId))?.outcome, "deferred");
  assert.equal(await invoiceStatus(invoice.id), "Pending payment");
  assert.equal((await paymentRows(invoice.id)).length, 0);

  // (3) Phase C completes through the ORIGINAL payment-intent idempotency
  // key — same intent UUID, no second logical charge.
  const recovered = (await request(`/${invoice.id}/charges`, {}, key)) as ChargeResult;
  assert.equal(recovered.providerPaymentId, providerId);
  assert.equal(await invoiceStatus(invoice.id), "Pending payment");
  assert.equal(
    (await fixtures(
      "SELECT count(*)::int AS c FROM payment_intents WHERE invoice_id=$1",
      [invoice.id],
    )).rows[0].c,
    1,
  );

  // The provider observes payment now (the notification that arrived too
  // early); the redelivery below is the one that may fund.
  __testOnlySetFakeChargeState(providerId, {
    status: "paid",
    paidAt: new Date().toISOString(),
  });

  // (4)+(5) THE EXACT SAME event — same id X, same provider event identity
  // — is delivered again: it re-claims the deferred row, correlates, and
  // funds exactly once.
  const late = await deliver(event);
  assert.equal(late.status, 200);
  assert.equal(late.body.data.outcome, "processed");
  assert.equal((await inboxRow(eventId))?.outcome, "processed");
  assert.equal(await invoiceStatus(invoice.id), "Funded");
  assert.equal((await paymentRows(invoice.id)).length, 1);
  assert.equal(
    (await invoiceEventRows(invoice.id, "invoice.Funded")).length,
    1,
  );
  // Exactly one Phase C audit event — one logical charge completion.
  assert.equal(
    (await invoiceEventRows(invoice.id, "payment_intent.created")).length,
    1,
  );

  // (7) Another redelivery of X is a terminal no-op: processed stays
  // processed, nothing funds again.
  const again = await deliver(event);
  assert.equal(again.status, 200);
  assert.equal(again.body.data.outcome, "duplicate");
  assert.equal((await inboxRow(eventId))?.outcome, "processed");
  assert.equal(await invoiceStatus(invoice.id), "Funded");
  assert.equal((await paymentRows(invoice.id)).length, 1);
});

/** Apply one authoritative charge-recovery observation through the exact
 * pipeline Phase C recovery uses (D6 sync → classification), in its own
 * transaction. Used to prove replay protection and thread history for
 * recovery-sourced adjustment identities. */
async function applyRecoveryObservation(
  intentId: string,
  providerPaymentId: string,
): Promise<string> {
  const charge = await fakeAdapter.findChargeByIdempotencyKey(intentId);
  return transaction(async (db) => {
    const rows = await findPaymentIntentById(db, [intentId]);
    return applyAuthoritativeObservation(db, {
      provider: "fake",
      providerPaymentId,
      intent: rows.rows[0],
      charge,
      observation: {
        source: "intent_recovery",
        observationId: recoveryObservationId(intentId, charge),
      },
    });
  });
}

test("operator recovery reprocesses a deferred event without provider redelivery (D8)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  const key = randomUUID();
  __testOnlySetFakeCreateChargeFault("timeout_after_create");
  try {
    await assert.rejects(
      request(`/${invoice.id}/charges`, {}, key),
      fails("PROVIDER_UNAVAILABLE"),
    );
  } finally {
    __testOnlySetFakeCreateChargeFault("none");
  }
  const stuck = await fixtures(
    "SELECT id FROM payment_intents WHERE invoice_id=$1",
    [invoice.id],
  );
  const intentId = stuck.rows[0].id as string;
  const providerId = `fake_${intentId}`;
  const eventId = randomUUID();
  const event: WebhookBody = {
    eventId,
    providerPaymentId: providerId,
    eventType: "charge.paid",
  };
  const early = await deliver(event);
  assert.equal(early.status, 503);
  assert.equal(early.body.error.code, "WEBHOOK_DEFERRED");

  // Phase C completes via the original key. NO provider redelivery ever
  // happens — the operator is the only remaining recovery path.
  const recovered = (await request(`/${invoice.id}/charges`, {}, key)) as ChargeResult;
  assert.equal(recovered.providerPaymentId, providerId);
  __testOnlySetFakeChargeState(providerId, {
    status: "paid",
    paidAt: new Date().toISOString(),
  });

  // Discovery: this business's recoverable deferred event is listed.
  const list = (await apiRequest(
    "payments",
    "/webhooks/deferred",
  )) as Array<Record<string, any>>;
  assert.ok(
    list.some((row) => row.eventId === eventId),
    "deferred event not discoverable",
  );

  // Operator recovery — original persisted event id + verified payload.
  const op = (await apiRequest(
    "payments",
    "/webhooks/deferred",
    { provider: "fake", eventId },
    randomUUID(),
    "POST",
  )) as Record<string, any>;
  assert.equal(op.outcome, "processed");
  assert.equal(await invoiceStatus(invoice.id), "Funded");
  assert.equal((await paymentRows(invoice.id)).length, 1);
  assert.equal((await inboxRow(eventId))?.outcome, "processed");

  // Repeated operator attempts cannot fund twice: the row is terminal.
  await assert.rejects(
    apiRequest(
      "payments",
      "/webhooks/deferred",
      { provider: "fake", eventId },
      randomUUID(),
      "POST",
    ),
    fails("EVENT_NOT_DEFERRED"),
  );
  assert.equal((await paymentRows(invoice.id)).length, 1);
  assert.equal((await invoiceEventRows(invoice.id, "invoice.Funded")).length, 1);

  // Never an unauthenticated endpoint…
  await assert.rejects(
    execute(
      new Request("http://localhost/api/v1/payments/webhooks/deferred", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "fake", eventId }),
      }),
      ["payments", "webhooks", "deferred"],
    ),
    fails("UNAUTHENTICATED"),
  );
  // …and never a viewer (operator role required).
  await assert.rejects(
    __testOnlyExecute(
      new Request("http://localhost/api/v1/payments/webhooks/deferred", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "fake", eventId }),
      }),
      ["payments", "webhooks", "deferred"],
      {
        authenticate: async () => ({
          business,
          user: devUser,
          role: "viewer" as const,
          authMode: "development" as const,
          isPublicDemo: false,
        }),
      },
    ),
    fails("FORBIDDEN"),
  );
});

test("concurrent provider redelivery and operator recovery process the event exactly once", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  const key = randomUUID();
  __testOnlySetFakeCreateChargeFault("timeout_after_create");
  try {
    await assert.rejects(
      request(`/${invoice.id}/charges`, {}, key),
      fails("PROVIDER_UNAVAILABLE"),
    );
  } finally {
    __testOnlySetFakeCreateChargeFault("none");
  }
  const stuck = await fixtures(
    "SELECT id FROM payment_intents WHERE invoice_id=$1",
    [invoice.id],
  );
  const intentId = stuck.rows[0].id as string;
  const providerId = `fake_${intentId}`;
  const eventId = randomUUID();
  const event: WebhookBody = {
    eventId,
    providerPaymentId: providerId,
    eventType: "charge.paid",
  };
  const early = await deliver(event);
  assert.equal(early.status, 503);
  const recovered = (await request(`/${invoice.id}/charges`, {}, key)) as ChargeResult;
  assert.equal(recovered.providerPaymentId, providerId);
  __testOnlySetFakeChargeState(providerId, {
    status: "paid",
    paidAt: new Date().toISOString(),
  });

  // Provider redelivery and operator recovery race on the SAME event id.
  const [prov, op] = await Promise.all([
    deliver(event),
    apiRequest(
      "payments",
      "/webhooks/deferred",
      { provider: "fake", eventId },
      randomUUID(),
      "POST",
    )
      .then((data) => ({ ok: true as const, outcome: (data as { outcome: string }).outcome }))
      .catch((error) => ({
        ok: false as const,
        code: (error as { code?: string }).code ?? "UNKNOWN",
      })),
  ]);
  const outcomes = [
    prov.status === 200
      ? (prov.body.data.outcome as string)
      : (prov.body.error.code as string),
    op.ok ? op.outcome : op.code,
  ];
  assert.equal(
    outcomes.filter((outcome) => outcome === "processed").length,
    1,
    `expected exactly one processed, got: ${outcomes.join(", ")}`,
  );
  assert.ok(
    outcomes.some(
      (outcome) => outcome === "duplicate" || outcome === "EVENT_NOT_DEFERRED",
    ),
    `loser must be a no-op, got: ${outcomes.join(", ")}`,
  );
  assert.equal(await invoiceStatus(invoice.id), "Funded");
  assert.equal((await paymentRows(invoice.id)).length, 1);
  assert.equal((await invoiceEventRows(invoice.id, "invoice.Funded")).length, 1);
  assert.equal((await inboxRow(eventId))?.outcome, "processed");
});

test("operator recovery of a permanent correlation mismatch stays terminal and never funds", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  const key = randomUUID();
  __testOnlySetFakeCreateChargeFault("timeout_after_create");
  try {
    await assert.rejects(
      request(`/${invoice.id}/charges`, {}, key),
      fails("PROVIDER_UNAVAILABLE"),
    );
  } finally {
    __testOnlySetFakeCreateChargeFault("none");
  }
  const stuck = await fixtures(
    "SELECT id FROM payment_intents WHERE invoice_id=$1",
    [invoice.id],
  );
  const intentId = stuck.rows[0].id as string;
  const providerId = `fake_${intentId}`;
  const eventId = randomUUID();
  const early = await deliver({
    eventId,
    providerPaymentId: providerId,
    eventType: "charge.paid",
  });
  assert.equal(early.status, 503);
  const recovered = (await request(`/${invoice.id}/charges`, {}, key)) as ChargeResult;
  assert.equal(recovered.providerPaymentId, providerId);

  // Permanent integrity conflict (D5): the provider's amount disagrees
  // with the amount we authorised.
  __testOnlySetFakeChargeState(providerId, {
    amountMinor: "2500002",
    status: "paid",
    paidAt: new Date().toISOString(),
  });
  const op = (await apiRequest(
    "payments",
    "/webhooks/deferred",
    { provider: "fake", eventId },
    randomUUID(),
    "POST",
  )) as Record<string, any>;
  assert.equal(op.outcome, "reconciliation_required");
  assert.equal((await inboxRow(eventId))?.outcome, "reconciliation_required");
  assert.equal(
    (await fixtures("SELECT status FROM payment_intents WHERE id=$1", [intentId]))
      .rows[0].status,
    "reconciliation_required",
  );
  assert.equal(await invoiceStatus(invoice.id), "Pending payment");
  assert.equal((await paymentRows(invoice.id)).length, 0);

  // Terminal: the mismatch is NEVER auto-retried into funding — not by the
  // operator, not by anyone.
  await assert.rejects(
    apiRequest(
      "payments",
      "/webhooks/deferred",
      { provider: "fake", eventId },
      randomUUID(),
      "POST",
    ),
    fails("EVENT_NOT_DEFERRED"),
  );
  assert.equal(await invoiceStatus(invoice.id), "Pending payment");
  assert.equal((await paymentRows(invoice.id)).length, 0);
});

test("concurrent delivery of one event funds exactly once (§5.9)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  const charge = await createCharge(invoice.id);
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "paid",
    paidAt: new Date().toISOString(),
  });
  const eventId = randomUUID();
  const event: WebhookBody = {
    eventId,
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.paid",
  };
  const [a, b] = await Promise.all([deliver(event), deliver(event)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  const outcomes = [a.body.data.outcome, b.body.data.outcome].sort();
  // Exactly one delivery claims and processes; the other is a duplicate
  // no-op (the claim serialises on the inbox row).
  assert.deepEqual(outcomes, ["duplicate", "processed"]);
  assert.equal((await inboxRow(eventId))?.outcome, "processed");
  assert.equal(await invoiceStatus(invoice.id), "Funded");
  assert.equal((await paymentRows(invoice.id)).length, 1);
  assert.equal(
    (await invoiceEventRows(invoice.id, "invoice.Funded")).length,
    1,
  );
});

test("an already-processed event stays a no-op on redelivery (§5.9)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  const charge = await createCharge(invoice.id);
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "paid",
    paidAt: new Date().toISOString(),
  });
  const eventId = randomUUID();
  const event: WebhookBody = {
    eventId,
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.paid",
  };
  const first = await deliver(event);
  assert.equal(first.body.data.outcome, "processed");
  assert.equal(await invoiceStatus(invoice.id), "Funded");
  const second = await deliver(event);
  assert.equal(second.body.data.outcome, "duplicate");
  assert.equal((await inboxRow(eventId))?.outcome, "processed");
  assert.equal(await invoiceStatus(invoice.id), "Funded");
  assert.equal((await paymentRows(invoice.id)).length, 1);
  assert.equal(
    (await invoiceEventRows(invoice.id, "invoice.Funded")).length,
    1,
  );
});

test("permanent amount mismatch is fail-closed and can never be retried into funding (§5.9)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  const charge = await createCharge(invoice.id);
  // Permanent integrity conflict: the provider's charge amount disagrees
  // with the amount we authorised (D5).
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    amountMinor: "2500002",
    status: "paid",
    paidAt: new Date().toISOString(),
  });
  const eventId = randomUUID();
  const event: WebhookBody = {
    eventId,
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.paid",
  };
  const bad = await deliver(event);
  assert.equal(bad.status, 200);
  assert.equal(bad.body.data.outcome, "reconciliation_required");
  assert.equal((await inboxRow(eventId))?.outcome, "reconciliation_required");
  assert.equal(await invoiceStatus(invoice.id), "Pending payment");
  assert.equal((await paymentRows(invoice.id)).length, 0);
  const intent = await intentRow(charge.id);
  assert.equal(intent.status, "reconciliation_required");

  // The SAME event id redelivered must stay a terminal no-op — a permanent
  // mismatch is NEVER auto-retried into a funding operation.
  const retry = await deliver(event);
  assert.equal(retry.body.data.outcome, "duplicate");
  assert.equal((await inboxRow(eventId))?.outcome, "reconciliation_required");
  assert.equal(await invoiceStatus(invoice.id), "Pending payment");
  assert.equal((await paymentRows(invoice.id)).length, 0);
  assert.equal(
    (await invoiceEventRows(invoice.id, "invoice.Funded")).length,
    0,
  );
});

test("definite rejection on the initial attempt fails the intent terminally (§5.9)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  const key = randomUUID();
  __testOnlySetFakeCreateChargeFault("rejected");
  try {
    await assert.rejects(
      request(`/${invoice.id}/charges`, {}, key),
      fails("PROVIDER_REJECTED"),
    );
  } finally {
    __testOnlySetFakeCreateChargeFault("none");
  }
  const rows = await fixtures(
    "SELECT id,status,provider_payment_id FROM payment_intents WHERE invoice_id=$1",
    [invoice.id],
  );
  assert.equal(rows.rows[0].status, "failed");
  assert.equal(rows.rows[0].provider_payment_id, null);
  // The SAME logical request replays the definite rejection — it can never
  // silently create another logical intent under the same key.
  await assert.rejects(
    request(`/${invoice.id}/charges`, {}, key),
    fails("PROVIDER_REJECTED"),
  );
  assert.equal(
    (await fixtures(
      "SELECT count(*)::int AS c FROM payment_intents WHERE invoice_id=$1",
      [invoice.id],
    )).rows[0].c,
    1,
  );
  // A NEW logical attempt (new idempotency key) still works — D4
  // replacement after a definite rejection.
  const retry = (await request(
    `/${invoice.id}/charges`,
    {},
    randomUUID(),
  )) as ChargeResult;
  assert.ok(retry.providerPaymentId);
});

test("recovery re-create rejection moves creation_unknown to failed terminally (§5.9)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  const key = randomUUID();
  // Timeout before the provider has anything: durable intent, no charge.
  __testOnlySetFakeCreateChargeFault("timeout_before_create");
  try {
    await assert.rejects(
      request(`/${invoice.id}/charges`, {}, key),
      fails("PROVIDER_UNAVAILABLE"),
    );
  } finally {
    __testOnlySetFakeCreateChargeFault("none");
  }
  let rows = await fixtures(
    "SELECT id,status,provider_payment_id FROM payment_intents WHERE invoice_id=$1",
    [invoice.id],
  );
  assert.equal(rows.rows[0].status, "creation_unknown");
  const intentId = rows.rows[0].id as string;

  // Recovery: the consult confirms NO charge exists (safe to re-create),
  // and the re-create receives a DEFINITE provider rejection. The failure
  // transition must match creation_unknown too — the old clause matched
  // only 'creating' and left the uncertain state stuck.
  __testOnlySetFakeCreateChargeFault("rejected");
  try {
    await assert.rejects(
      request(`/${invoice.id}/charges`, {}, key),
      fails("PROVIDER_REJECTED"),
    );
  } finally {
    __testOnlySetFakeCreateChargeFault("none");
  }
  rows = await fixtures(
    "SELECT id,status,provider_payment_id FROM payment_intents WHERE invoice_id=$1",
    [invoice.id],
  );
  assert.equal(rows.rows[0].status, "failed");
  assert.equal(rows.rows[0].provider_payment_id, null);

  // Same key: immediate rejection with NO further provider call — the
  // failed intent can never silently become another logical charge.
  const attempts = __testOnlyGetFakeCreateChargeInputs(intentId).length;
  assert.equal(attempts, 2); // initial timeout attempt + recovery re-create
  await assert.rejects(
    request(`/${invoice.id}/charges`, {}, key),
    fails("PROVIDER_REJECTED"),
  );
  assert.equal(
    __testOnlyGetFakeCreateChargeInputs(intentId).length,
    attempts,
    "a same-key replay must not reach the provider again",
  );
  // A NEW logical attempt (new key) still works.
  const retry = (await request(
    `/${invoice.id}/charges`,
    {},
    randomUUID(),
  )) as ChargeResult;
  assert.ok(retry.providerPaymentId);
});

test("recovery applies an authoritative paid charge through the validated funding path (§5.9)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  const key = randomUUID();
  __testOnlySetFakeCreateChargeFault("timeout_after_create");
  try {
    await assert.rejects(
      request(`/${invoice.id}/charges`, {}, key),
      fails("PROVIDER_UNAVAILABLE"),
    );
  } finally {
    __testOnlySetFakeCreateChargeFault("none");
  }
  const stuck = await fixtures(
    "SELECT id FROM payment_intents WHERE invoice_id=$1",
    [invoice.id],
  );
  const intentId = stuck.rows[0].id as string;
  const providerId = `fake_${intentId}`;

  // The provider charge is ALREADY PAID before recovery completes Phase C.
  __testOnlySetFakeChargeState(providerId, {
    status: "paid",
    paidAt: new Date().toISOString(),
  });

  // Recovery persists Phase C first, then applies the authoritative paid
  // status through the same correlation + classify logic the webhook uses
  // (invoice lock, D3 audit attribution, D4/D6 guards) — the payment must
  // not stay pending just because the notification arrived too early.
  const recovered = (await request(`/${invoice.id}/charges`, {}, key)) as ChargeResult;
  assert.equal(recovered.providerPaymentId, providerId);
  assert.equal(recovered.status, "paid");
  assert.equal(await invoiceStatus(invoice.id), "Funded");
  assert.equal((await paymentRows(invoice.id)).length, 1);
  const intent = await intentRow(intentId);
  assert.equal(intent.status, "paid");
  const funded = await invoiceEventRows(invoice.id, "invoice.Funded");
  assert.equal(funded.length, 1);
  assert.equal(funded[0].actor_kind, "provider");
  assert.equal(funded[0].actor_ref, "provider:fake");
  // Same-key replay collapses onto the stored response — still one payment.
  const replay = (await request(`/${invoice.id}/charges`, {}, key)) as ChargeResult;
  assert.equal(replay.status, "paid");
  assert.equal((await paymentRows(invoice.id)).length, 1);
});

test("recovery persists a completed refund observation and never funds past D6", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  const key = randomUUID();
  __testOnlySetFakeCreateChargeFault("timeout_after_create");
  try {
    await assert.rejects(
      request(`/${invoice.id}/charges`, {}, key),
      fails("PROVIDER_UNAVAILABLE"),
    );
  } finally {
    __testOnlySetFakeCreateChargeFault("none");
  }
  const stuck = await fixtures(
    "SELECT id FROM payment_intents WHERE invoice_id=$1",
    [invoice.id],
  );
  const intentId = stuck.rows[0].id as string;
  const providerId = `fake_${intentId}`;
  const refundRef = `rf_rec_${intentId.slice(0, 8)}`;
  __testOnlySetFakeChargeState(providerId, {
    status: "paid",
    paidAt: new Date().toISOString(),
    refunds: [{ id: refundRef, amountMinor: "100000", status: "completed" }],
  });

  // Recovery applies the authoritative observation through the SAME
  // pipeline as the webhook: D6 ledger FIRST, then the funding decision.
  const recovered = (await request(`/${invoice.id}/charges`, {}, key)) as ChargeResult;
  assert.ok(recovered.providerPaymentId);

  const adjustments = await adjustmentRows(invoice.id);
  assert.equal(adjustments.length, 1);
  assert.equal(adjustments[0].kind, "refund");
  assert.equal(adjustments[0].status, "completed");
  assert.equal(String(adjustments[0].amount_minor), "100000");
  assert.equal(adjustments[0].provider_reference, refundRef);
  // NOT a webhook delivery: explicit recovery observation identity (013) —
  // never a fabricated provider event id, and the FK stays untouched.
  assert.equal(adjustments[0].provider_event_id, null);
  assert.match(
    String(adjustments[0].provider_observation_id),
    new RegExp(`^recovery:${intentId}:`),
  );
  // Provider-attributed mirror in the same transaction (D3).
  const mirrors = await invoiceEventRows(invoice.id, "payment.refund");
  assert.equal(mirrors.length, 1);
  assert.equal(mirrors[0].actor_kind, "provider");
  assert.equal(mirrors[0].actor_ref, "provider:fake");
  assert.equal(mirrors[0].correlation_id, adjustments[0].id);

  // Funding safeguard: a completed refund blocks → no payment, invoice
  // untouched, routing guard sees the thread.
  assert.equal(await invoiceStatus(invoice.id), "Pending payment");
  assert.equal((await paymentRows(invoice.id)).length, 0);
  const blocking = await transaction((db) =>
    findBlockingAdjustment(db, [business, invoice.id]),
  );
  assert.ok(blocking.rowCount, "recovery refund must block routing");

  // Same observation replayed twice → one row, one mirror.
  const replay = await applyRecoveryObservation(intentId, providerId);
  assert.equal(replay, "reconciliation_required");
  assert.equal((await adjustmentRows(invoice.id)).length, 1);
  assert.equal((await invoiceEventRows(invoice.id, "payment.refund")).length, 1);

  // Same-key API replay collapses onto the stored response — still no
  // duplicate payment and no duplicate adjustment.
  await request(`/${invoice.id}/charges`, {}, key);
  assert.equal((await paymentRows(invoice.id)).length, 0);
  assert.equal((await adjustmentRows(invoice.id)).length, 1);
});

test("recovery persists an open dispute and keeps money movement blocked (D6)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  const key = randomUUID();
  __testOnlySetFakeCreateChargeFault("timeout_after_create");
  try {
    await assert.rejects(
      request(`/${invoice.id}/charges`, {}, key),
      fails("PROVIDER_UNAVAILABLE"),
    );
  } finally {
    __testOnlySetFakeCreateChargeFault("none");
  }
  const stuck = await fixtures(
    "SELECT id FROM payment_intents WHERE invoice_id=$1",
    [invoice.id],
  );
  const intentId = stuck.rows[0].id as string;
  const providerId = `fake_${intentId}`;
  const disputeRef = `dp_rec_${intentId.slice(0, 8)}`;
  __testOnlySetFakeChargeState(providerId, {
    status: "disputed",
    disputes: [{ id: disputeRef, status: "open" }],
  });

  const recovered = (await request(`/${invoice.id}/charges`, {}, key)) as ChargeResult;
  // Intent records the authoritative money state; the invoice never funds.
  assert.equal(recovered.status, "disputed");
  assert.equal(await invoiceStatus(invoice.id), "Pending payment");
  assert.equal((await paymentRows(invoice.id)).length, 0);

  const adjustments = await adjustmentRows(invoice.id);
  assert.equal(adjustments.length, 1);
  assert.equal(adjustments[0].kind, "dispute");
  assert.equal(adjustments[0].status, "open");
  assert.equal(adjustments[0].provider_reference, disputeRef);
  assert.equal(adjustments[0].provider_event_id, null);
  assert.match(
    String(adjustments[0].provider_observation_id),
    new RegExp(`^recovery:${intentId}:`),
  );
  const mirrors = await invoiceEventRows(invoice.id, "payment.dispute");
  assert.equal(mirrors.length, 1);
  assert.equal(mirrors[0].actor_kind, "provider");
  assert.equal(mirrors[0].correlation_id, adjustments[0].id);

  // The dispute thread's latest state is open → the routing guard blocks.
  const blocking = await transaction((db) =>
    findBlockingAdjustment(db, [business, invoice.id]),
  );
  assert.ok(blocking.rowCount, "open dispute must block routing");
});

test("resolved-dispute recovery funds once, preserves thread history, and blocks routing while open (D6)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  const key = randomUUID();
  __testOnlySetFakeCreateChargeFault("timeout_after_create");
  try {
    await assert.rejects(
      request(`/${invoice.id}/charges`, {}, key),
      fails("PROVIDER_UNAVAILABLE"),
    );
  } finally {
    __testOnlySetFakeCreateChargeFault("none");
  }
  const stuck = await fixtures(
    "SELECT id FROM payment_intents WHERE invoice_id=$1",
    [invoice.id],
  );
  const intentId = stuck.rows[0].id as string;
  const providerId = `fake_${intentId}`;
  const disputeRef = `dp_res_${intentId.slice(0, 8)}`;

  // The dispute is already RESOLVED when recovery observes it: the ledger
  // records it, a resolved thread does not block, funding proceeds once.
  __testOnlySetFakeChargeState(providerId, {
    status: "paid",
    paidAt: new Date().toISOString(),
    disputes: [{ id: disputeRef, status: "resolved" }],
  });
  const recovered = (await request(`/${invoice.id}/charges`, {}, key)) as ChargeResult;
  assert.equal(recovered.status, "paid");
  assert.equal(await invoiceStatus(invoice.id), "Funded");
  assert.equal((await paymentRows(invoice.id)).length, 1);
  assert.equal((await invoiceEventRows(invoice.id, "invoice.Funded")).length, 1);

  let adjustments = await adjustmentRows(invoice.id);
  assert.equal(adjustments.length, 1);
  assert.equal(adjustments[0].kind, "dispute");
  assert.equal(adjustments[0].status, "resolved");
  assert.equal(adjustments[0].provider_event_id, null);
  assert.match(
    String(adjustments[0].provider_observation_id),
    new RegExp(`^recovery:${intentId}:`),
  );
  assert.equal((await invoiceEventRows(invoice.id, "payment.dispute")).length, 1);

  // Same observation replayed → no second row, no second mirror, and no
  // duplicate payment or funding event.
  await applyRecoveryObservation(intentId, providerId);
  adjustments = await adjustmentRows(invoice.id);
  assert.equal(adjustments.length, 1);
  assert.equal((await invoiceEventRows(invoice.id, "payment.dispute")).length, 1);
  assert.equal((await paymentRows(invoice.id)).length, 1);
  assert.equal((await invoiceEventRows(invoice.id, "invoice.Funded")).length, 1);

  // The dispute REOPENS: a distinct observation APPENDS to the same thread
  // — history is never erased.
  __testOnlySetFakeChargeState(providerId, {
    status: "disputed",
    disputes: [{ id: disputeRef, status: "open" }],
  });
  const reopened = await applyRecoveryObservation(intentId, providerId);
  assert.equal(reopened, "processed");
  adjustments = await adjustmentRows(invoice.id);
  assert.equal(adjustments.length, 2);
  assert.deepEqual(
    adjustments.map((row) => row.status).sort(),
    ["open", "resolved"],
  );
  assert.ok(
    adjustments.every((row) => row.provider_reference === disputeRef),
    "both observations must update the SAME dispute thread",
  );

  // While the thread's latest state is open, routing is blocked (D6).
  const quote = await createQuote(invoice.id);
  await assert.rejects(
    request(`/${invoice.id}/transitions`, routingBody(quote.id)),
    fails("FUNDS_UNAVAILABLE"),
  );
  assert.equal(await invoiceStatus(invoice.id), "Funded");
  assert.equal((await paymentRows(invoice.id)).length, 1);
});

test("every retry of one logical charge sends identical provider creation parameters (§5.9)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  const key = randomUUID();
  // First attempt times out BEFORE the provider stores anything — the
  // attempt's INPUT is still recorded by the fake.
  __testOnlySetFakeCreateChargeFault("timeout_before_create");
  try {
    await assert.rejects(
      request(`/${invoice.id}/charges`, {}, key),
      fails("PROVIDER_UNAVAILABLE"),
    );
  } finally {
    __testOnlySetFakeCreateChargeFault("none");
  }
  const rows = await fixtures(
    "SELECT id,created_at,planned_expires_at FROM payment_intents WHERE invoice_id=$1",
    [invoice.id],
  );
  const intentId = rows.rows[0].id as string;

  // Recovery consult confirms no charge → re-create with the SAME intent
  // UUID idempotency key. Both attempts must be byte-identical logical
  // requests — the intended expiry is the durable planned_expires_at
  // persisted by Phase A (014), never Date.now() at retry time.
  const recovered = (await request(`/${invoice.id}/charges`, {}, key)) as ChargeResult;
  assert.ok(recovered.providerPaymentId);
  const inputs = __testOnlyGetFakeCreateChargeInputs(intentId);
  assert.equal(inputs.length, 2, "initial attempt + recovery re-create");
  assert.deepEqual(inputs[0], inputs[1]);
  const plannedMs = new Date(
    rows.rows[0].planned_expires_at as Date | string,
  ).getTime();
  const expectedExpiry = new Date(plannedMs).toISOString();
  assert.equal(inputs[0].expiresAt, expectedExpiry);
  assert.equal(inputs[1].expiresAt, expectedExpiry);
  // And the response the service persisted uses that same expiry.
  assert.equal(recovered.expiresAt, expectedExpiry);
  // clock_timestamp() at the insert is never earlier than the
  // transaction-start created_at + 30 min.
  const createdMs = new Date(rows.rows[0].created_at as Date | string).getTime();
  assert.ok(plannedMs >= createdMs + 30 * 60000);
});

test("planned expiry uses the actual intent insertion instant, not the transaction start (014)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  let hookAtMs = 0;
  const created = (await __testOnlyExecute(
    new Request(`http://localhost/api/v1/invoices/${invoice.id}/charges`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      body: "{}",
    }),
    ["invoices", invoice.id, "charges"],
    {
      chargeCreationTestHooks: {
        beforeIntentInsert: async () => {
          hookAtMs = Date.now();
          // Delay INSIDE the Phase A transaction, before the INSERT:
          // created_at (transaction-start now()) is already fixed at t0.
          await new Promise((resolve) => setTimeout(resolve, 1200));
        },
      },
    },
  )) as ChargeResult;
  const row = (
    await fixtures(
      "SELECT created_at, planned_expires_at FROM payment_intents WHERE id=$1",
      [created.id],
    )
  ).rows[0] as { created_at: Date | string; planned_expires_at: Date | string };
  const createdMs = new Date(row.created_at).getTime();
  const plannedMs = new Date(row.planned_expires_at).getTime();
  // The planned expiry reflects clock_timestamp() at the ACTUAL insertion
  // (≥1.2s after the transaction-start created_at), not created_at + 30min.
  assert.ok(
    plannedMs - createdMs >= 1100,
    `planned - created = ${plannedMs - createdMs}ms (expected ≥ the injected delay)`,
  );
  assert.ok(plannedMs >= hookAtMs + 30 * 60000 - 100);
  // The provider request carried exactly the persisted planned value.
  assert.equal(new Date(created.expiresAt).getTime(), plannedMs);
});

test("delayed out-of-order observations never regress a funded invoice (§5.9)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const { invoice, charge } = await fundedCharge();
  // A stale, earlier observation arrives AFTER funding: the provider now
  // reports the pre-payment vocabulary. Classification must not walk the
  // paid intent backwards and the invoice must never leave Funded.
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "confirmed_no_funds",
    paidAt: null,
  });
  const stale = await deliver({
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.confirmed",
  });
  assert.equal(stale.status, 200);
  assert.equal(stale.body.data.outcome, "processed");
  assert.equal(await invoiceStatus(invoice.id), "Funded");
  const intent = await intentRow(charge.id);
  assert.equal(intent.status, "paid");
  assert.equal((await paymentRows(invoice.id)).length, 1);
});

test("refund adjustments block routing until operator reconciliation (D6)", async () => {
  useSandbox();
  const { invoice, charge } = await fundedCharge();
  const refundRef = `fake_refund_${charge.providerPaymentId}`;
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "refunded",
    refunds: [{ id: refundRef, amountMinor: "2500001", status: "completed" }],
  });
  const result = await deliver({
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.refunded",
  });
  assert.equal(result.body.data.outcome, "processed");

  const adjustments = await adjustmentRows(invoice.id);
  assert.equal(adjustments.length, 1);
  assert.equal(adjustments[0].kind, "refund");
  assert.equal(adjustments[0].status, "completed");
  assert.equal(String(adjustments[0].amount_minor), "2500001");
  // The adjustment reference is the refund's own identity, not the payment's.
  assert.equal(adjustments[0].provider_reference, refundRef);
  assert.notEqual(adjustments[0].provider_reference, charge.providerPaymentId);
  // Refunds never reverse invoice state (D6).
  assert.equal(await invoiceStatus(invoice.id), "Funded");
  // The mirror event is visible in the business activity history, attributed
  // to the provider, with the unchanged invoice state.
  const refundActivity = (
    (await apiRequest("activity", "")) as Array<Record<string, any>>
  ).find(
    (row) => row.kind === "payment.refund" && row.invoice_id === invoice.id,
  );
  assert.ok(refundActivity, "refund activity event missing");
  assert.equal(refundActivity.actor_kind, "provider");
  assert.equal(refundActivity.actor_ref, "provider:fake");
  assert.equal(refundActivity.new_state, "Funded");
  assert.equal(refundActivity.correlation_id, adjustments[0].id);
  assert.equal((await intentRow(charge.id)).status, "refunded");
  assert.equal((await paymentRows(invoice.id)).length, 1);

  const quote = await createQuote(invoice.id);
  await assert.rejects(
    request(`/${invoice.id}/transitions`, routingBody(quote.id)),
    fails("FUNDS_UNAVAILABLE"),
  );
  assert.equal(await invoiceStatus(invoice.id), "Funded");
  assert.equal(await evidenceCount(invoice.id), 0);
});

test("dispute open blocks routing; dispute resolved unblocks the latest row (D6)", async () => {
  useSandbox();
  const { invoice, charge } = await fundedCharge();
  const disputeRef = `fake_dispute_${charge.providerPaymentId}`;

  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "disputed",
    disputes: [{ id: disputeRef, status: "open" }],
  });
  const opened = await deliver({
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.dispute_opened",
  });
  assert.equal(opened.body.data.outcome, "processed");
  let adjustments = await adjustmentRows(invoice.id);
  assert.equal(adjustments.length, 1);
  assert.equal(adjustments[0].kind, "dispute");
  assert.equal(adjustments[0].status, "open");
  // The dispute keeps its own reference, distinct from the payment's.
  assert.equal(adjustments[0].provider_reference, disputeRef);
  assert.notEqual(adjustments[0].provider_reference, charge.providerPaymentId);
  assert.equal(await invoiceStatus(invoice.id), "Funded");
  assert.equal((await intentRow(charge.id)).status, "disputed");

  const quote = await createQuote(invoice.id);
  await assert.rejects(
    request(`/${invoice.id}/transitions`, routingBody(quote.id)),
    fails("FUNDS_UNAVAILABLE"),
  );
  assert.equal(await invoiceStatus(invoice.id), "Funded");

  // Resolution: the charge returns to paid and the latest dispute row is
  // `resolved`, so the guard no longer blocks this thread.
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "paid",
    disputes: [{ id: disputeRef, status: "resolved" }],
  });
  const resolved = await deliver({
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.dispute_resolved",
  });
  assert.equal(resolved.body.data.outcome, "processed");
  adjustments = await adjustmentRows(invoice.id);
  assert.equal(adjustments.length, 2);
  assert.equal(adjustments[1].kind, "dispute");
  assert.equal(adjustments[1].status, "resolved");
  // Intent recovers to paid; the payment row is never written twice.
  assert.equal((await intentRow(charge.id)).status, "paid");
  assert.equal((await paymentRows(invoice.id)).length, 1);
  assert.equal(await invoiceStatus(invoice.id), "Funded");

  const routed = (await request(
    `/${invoice.id}/transitions`,
    routingBody(quote.id),
  )) as Invoice;
  assert.equal(routed.status, "Routing");
});

test("successive refund observations append: 200 partial then 500 cumulative (D6)", async () => {
  useSandbox();
  const { invoice, charge } = await fundedCharge();
  const refundRef = `fake_refund_${charge.providerPaymentId}`;

  // First observation: a partial refund of 200.
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "partially_refunded",
    refunds: [{ id: refundRef, amountMinor: "200", status: "completed" }],
  });
  const partial = await deliver({
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.refunded",
  });
  assert.equal(partial.body.data.outcome, "processed");
  let adjustments = await adjustmentRows(invoice.id);
  assert.equal(adjustments.length, 1);
  assert.equal(String(adjustments[0].amount_minor), "200");

  // Second observation: the same refund thread now reports 500 cumulative.
  // A different delivery, so the row must APPEND — the old
  // (provider, reference, status) identity would have silently dropped it.
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "refunded",
    refunds: [{ id: refundRef, amountMinor: "500", status: "completed" }],
  });
  const cumulative = await deliver({
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.refunded",
  });
  assert.equal(cumulative.body.data.outcome, "processed");
  adjustments = await adjustmentRows(invoice.id);
  assert.equal(adjustments.length, 2);
  assert.deepEqual(
    adjustments.map((row) => String(row.amount_minor)),
    ["200", "500"],
  );
  assert.equal(adjustments[1].provider_reference, refundRef);

  // Invoice unchanged (D6); the latest cumulative amount blocks routing.
  const blocked = await findBlockingAdjustment(pool as unknown as PoolClient, [
    business,
    invoice.id,
  ]);
  assert.equal(blocked.rowCount, 1);
  assert.equal(await invoiceStatus(invoice.id), "Funded");
  assert.equal((await intentRow(charge.id)).status, "refunded");
});

test("dispute reopened after resolution blocks routing again (D6)", async () => {
  useSandbox();
  const { invoice, charge } = await fundedCharge();
  const disputeRef = `fake_dispute_${charge.providerPaymentId}`;
  const quote = await createQuote(invoice.id);
  const deliverDispute = async (eventType: string) => {
    const result = await deliver({
      eventId: randomUUID(),
      providerPaymentId: charge.providerPaymentId,
      eventType,
    });
    assert.equal(result.body.data.outcome, "processed");
  };

  // Open → blocked.
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "disputed",
    disputes: [{ id: disputeRef, status: "open" }],
  });
  await deliverDispute("charge.dispute_opened");
  assert.equal(
    (
      await findBlockingAdjustment(pool as unknown as PoolClient, [
        business,
        invoice.id,
      ])
    ).rowCount,
    1,
  );

  // Resolved → this thread stops blocking.
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "paid",
    disputes: [{ id: disputeRef, status: "resolved" }],
  });
  await deliverDispute("charge.dispute_resolved");
  const cleared = await findBlockingAdjustment(pool as unknown as PoolClient, [
    business,
    invoice.id,
  ]);
  assert.equal(cleared.rowCount, 0);
  assert.equal((await intentRow(charge.id)).status, "paid");

  // Reopened → a FRESH open observation on the same thread must append and
  // block again; a stale "latest = resolved" read would wrongly allow the
  // route selection to proceed.
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "disputed",
    disputes: [{ id: disputeRef, status: "open" }],
  });
  await deliverDispute("charge.dispute_opened");
  const adjustments = await adjustmentRows(invoice.id);
  assert.equal(adjustments.length, 3);
  assert.equal(adjustments[2].status, "open");
  assert.equal(adjustments[2].provider_reference, disputeRef);
  await assert.rejects(
    request(`/${invoice.id}/transitions`, routingBody(quote.id)),
    fails("FUNDS_UNAVAILABLE"),
  );
  assert.equal(await invoiceStatus(invoice.id), "Funded");
  assert.equal((await intentRow(charge.id)).status, "disputed");
});

test("multiple disputes are independent; resolving one does not resolve another (D6)", async () => {
  useSandbox();
  const { invoice, charge } = await fundedCharge();
  const disputeA = `fake_dispute_a_${charge.providerPaymentId}`;
  const disputeB = `fake_dispute_b_${charge.providerPaymentId}`;
  const quote = await createQuote(invoice.id);

  // Two disputes open at once — each its own thread.
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "disputed",
    disputes: [
      { id: disputeA, status: "open" },
      { id: disputeB, status: "open" },
    ],
  });
  await deliver({
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.dispute_opened",
  });
  let adjustments = await adjustmentRows(invoice.id);
  assert.equal(adjustments.length, 2);
  assert.deepEqual(
    new Set(adjustments.map((row) => row.provider_reference)),
    new Set([disputeA, disputeB]),
  );
  assert.equal(
    (
      await findBlockingAdjustment(pool as unknown as PoolClient, [
        business,
        invoice.id,
      ])
    ).rowCount,
    1,
  );

  // Resolve dispute A only — dispute B must keep blocking.
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "disputed",
    disputes: [
      { id: disputeA, status: "resolved" },
      { id: disputeB, status: "open" },
    ],
  });
  await deliver({
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.dispute_resolved",
  });
  adjustments = await adjustmentRows(invoice.id);
  assert.equal(adjustments.length, 4);
  await assert.rejects(
    request(`/${invoice.id}/transitions`, routingBody(quote.id)),
    fails("FUNDS_UNAVAILABLE"),
  );
  assert.equal(await invoiceStatus(invoice.id), "Funded");

  // Resolve dispute B as well — now the guard is clear and routing proceeds.
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "paid",
    disputes: [
      { id: disputeA, status: "resolved" },
      { id: disputeB, status: "resolved" },
    ],
  });
  await deliver({
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.dispute_resolved",
  });
  const routed = (await request(
    `/${invoice.id}/transitions`,
    routingBody(quote.id),
  )) as Invoice;
  assert.equal(routed.status, "Routing");
});

test("duplicate delivery of a refund event creates no duplicate adjustment (D6)", async () => {
  useSandbox();
  const { invoice, charge } = await fundedCharge();
  const refundRef = `fake_refund_${charge.providerPaymentId}`;
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "refunded",
    refunds: [{ id: refundRef, amountMinor: "2500001", status: "completed" }],
  });
  const body: WebhookBody = {
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.refunded",
  };
  const first = await deliver(body);
  assert.equal(first.body.data.outcome, "processed");
  const replay = await deliver(body);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.data.outcome, "duplicate");
  const adjustments = await adjustmentRows(invoice.id);
  assert.equal(adjustments.length, 1);
  assert.equal(adjustments[0].provider_reference, refundRef);
});

test("refund observed before funding: NULL payment_id and a provider activity event (D6)", async () => {
  useSandbox();
  const invoice = await createPending();
  const charge = await createCharge(invoice.id);
  const refundRef = `fake_refund_${charge.providerPaymentId}`;
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "partially_refunded",
    refunds: [{ id: refundRef, amountMinor: "100", status: "completed" }],
  });
  const result = await deliver({
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.refunded",
  });
  assert.equal(result.body.data.outcome, "processed");

  // The lifecycle permits an adjustment before funding: there is no payment
  // row yet, so payment_id stays NULL while every other binding holds.
  const adjustments = await adjustmentRows(invoice.id);
  assert.equal(adjustments.length, 1);
  assert.equal(adjustments[0].payment_id, null);
  assert.equal(String(adjustments[0].amount_minor), "100");
  assert.equal(adjustments[0].provider_reference, refundRef);
  assert.equal(await invoiceStatus(invoice.id), "Pending payment");
  assert.equal((await intentRow(charge.id)).status, "partially_refunded");
  assert.equal((await paymentRows(invoice.id)).length, 0);

  // The transactional mirror event shows up in the business activity
  // history with the provider as actor and the unchanged invoice state.
  const mirror = (
    (await apiRequest("activity", "")) as Array<Record<string, any>>
  ).find(
    (row) => row.kind === "payment.refund" && row.invoice_id === invoice.id,
  );
  assert.ok(mirror, "refund activity event missing");
  assert.equal(mirror.actor_kind, "provider");
  assert.equal(mirror.actor_ref, "provider:fake");
  assert.equal(mirror.previous_state, "Pending payment");
  assert.equal(mirror.new_state, "Pending payment");
  assert.equal(mirror.correlation_id, adjustments[0].id);
});

test("adjustment composite foreign keys reject every cross-context reference", async () => {
  useSandbox();
  const invoice = await createPending();
  const charge = await createCharge(invoice.id);
  const foreignKey = (error: unknown) =>
    (error as { code?: string }).code === "23503";
  const adjustmentSql =
    "INSERT INTO payment_adjustments(id,business_id,invoice_id,intent_id,payment_id,provider,kind,status,amount_minor,provider_reference,provider_event_id) VALUES($1,$2,$3,$4,$5,'fake','refund','completed','100',$6,$7)";
  const intentSql =
    "INSERT INTO payment_intents(id,business_id,invoice_id,provider,provider_payment_id,external_reference,amount_minor,status,qr_payload) VALUES($1,$2,$3,$4,$5,$6,'2500001',$7,$8)";
  const sharedEvent = `evt-${randomUUID()}`;
  await fixtures(
    "INSERT INTO provider_webhook_events(provider,event_id,event_type,payload) VALUES('fake',$1,'charge.refunded',$2)",
    [sharedEvent, JSON.stringify({ eventId: sharedEvent })],
  );
  const ref = (tag: string) => `fake_refund_${tag}_${randomUUID()}`;
  const attempt = (
    intentId: unknown,
    paymentId: unknown,
    reference: string,
    eventId: string,
  ) =>
    fixtures(adjustmentSql, [
      randomUUID(),
      business,
      invoice.id,
      intentId,
      paymentId,
      reference,
      eventId,
    ]);

  // (1) Tenant A adjustment referencing Tenant B's payment intent.
  const other = randomUUID();
  await fixtures("INSERT INTO businesses(id,name) VALUES($1,$2)", [
    other,
    `FK tenant ${other}`,
  ]);
  const foreignInvoice = randomUUID();
  const foreignData = {
    id: foreignInvoice,
    reference: `FK-${foreignInvoice}`,
    status: "Draft",
    fundingMinor: "2500001",
    amount: 25000.01,
    supplier: "FK supplier",
    wallet: `0x${"c".repeat(40)}`,
    fundingCurrency: "BRL",
    settlementCurrency: "USDG",
    due: "2027-12-20",
    description: "FK fixture invoice",
  };
  await fixtures(
    "INSERT INTO invoices(id,business_id,reference,funding_minor,status,data) VALUES($1,$2,$3,'2500001','Draft',$4)",
    [foreignInvoice, other, foreignData.reference, JSON.stringify(foreignData)],
  );
  const foreignIntent = randomUUID();
  await fixtures(intentSql, [
    foreignIntent,
    other,
    foreignInvoice,
    "fake",
    `fake_${foreignIntent}`,
    `${other}:${foreignInvoice}`,
    "pending",
    "pix-fake://pay/fk-foreign",
  ]);
  await assert.rejects(
    attempt(foreignIntent, null, ref("tenant"), sharedEvent),
    foreignKey,
  );

  // (2) Invoice A adjustment referencing an intent for invoice B in the
  // same tenant.
  const sibling = randomUUID();
  const siblingData = {
    id: sibling,
    reference: `FK-${sibling}`,
    status: "Draft",
    fundingMinor: "2500001",
    amount: 25000.01,
    supplier: "FK sibling supplier",
    wallet: `0x${"d".repeat(40)}`,
    fundingCurrency: "BRL",
    settlementCurrency: "USDG",
    due: "2027-12-20",
    description: "FK sibling invoice",
  };
  await fixtures(
    "INSERT INTO invoices(id,business_id,reference,funding_minor,status,data) VALUES($1,$2,$3,'2500001','Draft',$4)",
    [sibling, business, siblingData.reference, JSON.stringify(siblingData)],
  );
  const siblingIntent = randomUUID();
  await fixtures(intentSql, [
    siblingIntent,
    business,
    sibling,
    "fake",
    `fake_${siblingIntent}`,
    `${business}:${sibling}`,
    "pending",
    "pix-fake://pay/fk-sibling",
  ]);
  await assert.rejects(
    attempt(siblingIntent, null, ref("invoice"), sharedEvent),
    foreignKey,
  );

  // (3) Adjustment referencing a payment that belongs to another invoice.
  const siblingPayment = randomUUID();
  await fixtures(
    "INSERT INTO payments(id,business_id,invoice_id,provider,provider_reference,funding_minor) VALUES($1,$2,$3,'simulation',$4,'2500001')",
    [siblingPayment, business, sibling, `SIM-${randomUUID()}`],
  );
  await assert.rejects(
    attempt(charge.id, siblingPayment, ref("payment"), sharedEvent),
    foreignKey,
  );

  // (4) Adjustment citing an inbox event that does not exist for its
  // provider (the event id is scoped per provider by the composite FK).
  await assert.rejects(
    attempt(charge.id, null, ref("missing-event"), `evt-${randomUUID()}`),
    foreignKey,
  );

  // (5) Provider A adjustment referencing a Provider B intent. The whitelist
  // only admits `fake`, so the foreign-provider intent exists only inside
  // this rolled-back transaction; the composite FK still refuses it.
  // DDL needs the table owner: ponte_migrator holds SET-enabled membership
  // in ponte_owner, so the elevation is transaction-scoped like fixtures'.
  const admin = adminPool();
  assert.ok(admin, "administrative identity required for DDL");
  const widenIntent = await admin.connect();
  try {
    // Same-connection identity verification before any DDL (the admin
    // identity is the explicit test-admin role, never the bootstrap one).
    const { adminUrl: widenAdminUrl } = testDatabaseIdentities();
    assert.ok(widenAdminUrl, "administrative identity required for DDL");
    await verifyDisposableBootstrapServer(
      widenAdminUrl,
      (sql) => widenIntent.query(sql),
      { expectedRole: TEST_ADMIN_ROLE },
    );
    await widenIntent.query("BEGIN");
    await widenIntent.query("SET LOCAL ROLE ponte_owner");
    await widenIntent.query(
      "ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_provider_check",
    );
    const otherProviderIntent = randomUUID();
    await widenIntent.query(intentSql, [
      otherProviderIntent,
      business,
      invoice.id,
      "other",
      `other_${otherProviderIntent}`,
      `${business}:${invoice.id}`,
      "expired",
      "pix-other://pay/fk",
    ]);
    await assert.rejects(
      widenIntent.query(adjustmentSql, [
        randomUUID(),
        business,
        invoice.id,
        otherProviderIntent,
        null,
        ref("provider"),
        sharedEvent,
      ]),
      foreignKey,
    );
  } finally {
    // Never leak an open transaction into the shared pool.
    await widenIntent.query("ROLLBACK").catch(() => undefined);
    widenIntent.release();
  }

  // (6) Adjustment citing a webhook event that belongs to ANOTHER provider's
  // inbox — same widened-CHECK, rolled-back technique as (5).
  const widenEvent = await admin.connect();
  try {
    const { adminUrl: widenAdminUrl } = testDatabaseIdentities();
    assert.ok(widenAdminUrl, "administrative identity required for DDL");
    await verifyDisposableBootstrapServer(
      widenAdminUrl,
      (sql) => widenEvent.query(sql),
      { expectedRole: TEST_ADMIN_ROLE },
    );
    await widenEvent.query("BEGIN");
    await widenEvent.query("SET LOCAL ROLE ponte_owner");
    await widenEvent.query(
      "ALTER TABLE provider_webhook_events DROP CONSTRAINT provider_webhook_events_provider_check",
    );
    const foreignProviderEvent = `evt-${randomUUID()}`;
    await widenEvent.query(
      "INSERT INTO provider_webhook_events(provider,event_id,event_type,payload) VALUES('other',$1,'charge.refunded',$2)",
      [foreignProviderEvent, JSON.stringify({ eventId: foreignProviderEvent })],
    );
    await assert.rejects(
      widenEvent.query(adjustmentSql, [
        randomUUID(),
        business,
        invoice.id,
        charge.id,
        null,
        ref("foreign-event"),
        foreignProviderEvent,
      ]),
      foreignKey,
    );
  } finally {
    await widenEvent.query("ROLLBACK").catch(() => undefined);
    widenEvent.release();
  }
});

test("an adjustment committed before route selection cannot be bypassed by concurrency (D6)", async () => {
  useSandbox();
  const { invoice, charge } = await fundedCharge();
  const quote = await createQuote(invoice.id);
  assertDisposableApplicationTarget(appUrl);
  const client = await pool.connect();
  try {
    // Verify the checked-out physical connection before starting its
    // transaction, then recheck that same client immediately before each
    // lock, mutation, and commit below.
    await verifyDisposableBootstrapServer(appUrl, (sql) => client.query(sql), {
      expectedRole: "ponte_app_login",
    });
    // Mirror the webhook's own pattern: take the invoice lock, append the
    // adjustment, and only then let route selection proceed.
    await client.query("BEGIN");
    await verifyDisposableBootstrapServer(appUrl, (sql) => client.query(sql), {
      expectedRole: "ponte_app_login",
    });
    await client.query(
      "SELECT id FROM invoices WHERE business_id=$1 AND id=$2 FOR UPDATE",
      [business, invoice.id],
    );
    // The inbox claim must exist first: adjustments cite a real event of the
    // same provider (composite FK), exactly as the webhook flow does.
    const concurrencyEvent = `evt-${randomUUID()}`;
    await verifyDisposableBootstrapServer(appUrl, (sql) => client.query(sql), {
      expectedRole: "ponte_app_login",
    });
    await client.query(
      "INSERT INTO provider_webhook_events(provider,event_id,event_type,payload) VALUES('fake',$1,'charge.refunded',$2)",
      [concurrencyEvent, JSON.stringify({ eventId: concurrencyEvent })],
    );
    await verifyDisposableBootstrapServer(appUrl, (sql) => client.query(sql), {
      expectedRole: "ponte_app_login",
    });
    await client.query(
      "INSERT INTO payment_adjustments(id,business_id,invoice_id,intent_id,payment_id,provider,kind,status,amount_minor,provider_reference,provider_event_id) VALUES($1,$2,$3,$4,NULL,'fake','refund','completed','500',$5,$6)",
      [
        randomUUID(),
        business,
        invoice.id,
        charge.id,
        `fake_refund_${charge.providerPaymentId}`,
        concurrencyEvent,
      ],
    );
    // Route selection contends for the same invoice lock while the
    // adjustment is uncommitted, then must observe it after the commit.
    const attempt = request(
      `/${invoice.id}/transitions`,
      routingBody(quote.id),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    await verifyDisposableBootstrapServer(appUrl, (sql) => client.query(sql), {
      expectedRole: "ponte_app_login",
    });
    await client.query("COMMIT");
    await assert.rejects(attempt, fails("FUNDS_UNAVAILABLE"));
  } finally {
    client.release();
  }
  assert.equal(await invoiceStatus(invoice.id), "Funded");
});

test("normal-sized signed webhook passes the bounded reader and is recorded", async () => {
  useSandbox();
  const invoice = await createPending();
  const charge = await createCharge(invoice.id);
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "paid",
    paidAt: new Date().toISOString(),
  });
  const body: WebhookBody = {
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.paid",
  };
  const result = await deliver(body);
  assert.equal(result.status, 200);
  assert.equal(result.body.data.outcome, "processed");
  const inbox = await inboxRow(body.eventId);
  assert.equal(inbox?.outcome, "processed");
  assert.equal(await invoiceStatus(invoice.id), "Funded");
});

test("oversized webhook bodies are cut off at 64 KiB — with and without Content-Length (413, zero writes)", async () => {
  useSandbox();

  // (a) Declared Content-Length over the cap: rejected before reading.
  const declaredId = randomUUID();
  const declaredText = JSON.stringify({
    eventId: declaredId,
    providerPaymentId: "fake_limit",
    eventType: "charge.paid",
    pad: "x".repeat(65536),
  });
  const declared = await webhookPOST(
    new Request("http://localhost/api/webhooks/pix/fake", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(declaredText)),
        "x-fake-signature": fakeWebhookSignature(declaredText, FAKE_SECRET),
      },
      body: declaredText,
    }),
    { params: Promise.resolve({ provider: "fake" }) },
  );
  assert.equal(declared.status, 413);
  assert.equal(
    ((await declared.json()) as any).error.code,
    "BODY_TOO_LARGE",
  );
  assert.equal(await inboxRow(declaredId), undefined);

  // (b) No Content-Length: the stream itself is enforced cumulatively — the
  // first chunk fits under the cap, the second crosses it and is cancelled.
  const streamedId = randomUUID();
  const streamedText = JSON.stringify({
    eventId: streamedId,
    providerPaymentId: "fake_limit",
    eventType: "charge.paid",
    pad: "y".repeat(65536),
  });
  const encoder = new TextEncoder();
  const cut = 40000;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(streamedText.slice(0, cut)));
      controller.enqueue(encoder.encode(streamedText.slice(cut)));
      controller.close();
    },
  });
  const streamed = await webhookPOST(
    new Request("http://localhost/api/webhooks/pix/fake", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-fake-signature": fakeWebhookSignature(streamedText, FAKE_SECRET),
      },
      body: stream as unknown as BodyInit,
      duplex: "half",
    } as unknown as RequestInit),
    { params: Promise.resolve({ provider: "fake" }) },
  );
  assert.equal(streamed.status, 413);
  assert.equal(
    ((await streamed.json()) as any).error.code,
    "BODY_TOO_LARGE",
  );
  assert.equal(await inboxRow(streamedId), undefined);
});

test("webhook mode gate fires before the body is read (409 on oversized body, zero writes)", async () => {
  useSandbox();
  process.env.PONTE_PAYMENTS_MODE = "off";
  try {
    const gatedId = randomUUID();
    const gatedText = JSON.stringify({
      eventId: gatedId,
      providerPaymentId: "fake_off",
      eventType: "charge.paid",
      pad: "x".repeat(65536),
    });
    // Oversized AND disabled: the gate's 409 must win over the body
    // limit's 413, proving the gate ran before the body was consumed.
    const response = await webhookPOST(
      new Request("http://localhost/api/webhooks/pix/fake", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(gatedText)),
        },
        body: gatedText,
      }),
      { params: Promise.resolve({ provider: "fake" }) },
    );
    assert.equal(response.status, 409);
    assert.equal(
      ((await response.json()) as any).error.code,
      "WEBHOOKS_DISABLED",
    );
    assert.equal(await inboxRow(gatedId), undefined);
  } finally {
    useSandbox();
  }
});

test("unknown provider status routes the intent to reconciliation (D5)", async () => {
  useSandbox();
  const invoice = await createPending();
  const charge = await createCharge(invoice.id);
  // The fake state machine only accepts known statuses; cast keeps the
  // deliberate unknown vocabulary out of the adapter's union.
  __testOnlySetFakeChargeState(charge.providerPaymentId, {
    status: "mystery_state",
  } as never);
  const body: WebhookBody = {
    eventId: randomUUID(),
    providerPaymentId: charge.providerPaymentId,
    eventType: "charge.paid",
  };
  const result = await deliver(body);
  assert.equal(result.status, 200);
  assert.equal(result.body.data.outcome, "reconciliation_required");
  assert.equal((await intentRow(charge.id)).status, "reconciliation_required");
  assert.equal((await inboxRow(body.eventId))?.outcome, "reconciliation_required");
  assert.equal(await invoiceStatus(invoice.id), "Pending payment");
  assert.equal((await paymentRows(invoice.id)).length, 0);
});

test("cross-tenant invoice access is refused", async () => {
  useSandbox();
  const other = randomUUID();
  await fixtures("INSERT INTO businesses(id,name) VALUES($1,$2)", [
    other,
    `Cross tenant ${other}`,
  ]);
  const foreign = randomUUID();
  const foreignReference = `XT-${foreign}`;
  // Full snapshot: the generated descriptive columns and the
  // invoice_snapshot_consistent CHECK both derive from `data`.
  const foreignData = {
    id: foreign,
    reference: foreignReference,
    status: "Pending payment",
    fundingMinor: "2500001",
    amount: 25000.01,
    supplier: "Cross-tenant supplier",
    wallet: `0x${"b".repeat(40)}`,
    fundingCurrency: "BRL",
    settlementCurrency: "USDG",
    due: "2027-12-20",
    description: "Cross-tenant fixture invoice",
  };
  await fixtures(
    "INSERT INTO invoices(id,business_id,reference,funding_minor,status,data) VALUES($1,$2,$3,'2500001','Pending payment',$4)",
    [foreign, other, foreignReference, JSON.stringify(foreignData)],
  );
  await assert.rejects(
    request(`/${foreign}/charges`, {}),
    fails("NOT_FOUND"),
  );
  await assert.rejects(
    request(`/${foreign}/transitions`, { status: "Funded" }),
    fails("NOT_FOUND"),
  );
  await assert.rejects(
    request(`/${foreign}/payments`, {}),
    fails("NOT_FOUND"),
  );
  const intents = await pool.query(
    "SELECT id FROM payment_intents WHERE business_id=$1",
    [other],
  );
  assert.equal(intents.rowCount, 0);
});

test("database constraints reject actor, provider, intent, and adjustment tampering", async () => {
  useSandbox();
  const invoice = await createPending();
  const charge = await createCharge(invoice.id);
  const constraint = (error: unknown) =>
    (error as { code?: string }).code === "23514";
  const unique = (error: unknown) =>
    (error as { code?: string }).code === "23505";

  // D3 actor combinations reach the CHECK (owner-elevated fixture write).
  await assert.rejects(
    fixtures(
      "INSERT INTO payment_events(id,business_id,invoice_id,actor_id,actor_kind,actor_ref,correlation_id,kind,data,previous_state,new_state) VALUES($1,$2,$3,$4,'provider',NULL,$5,'invoice.created',$6,'Pending payment','Pending payment')",
      [
        randomUUID(),
        business,
        invoice.id,
        devUser,
        randomUUID(),
        JSON.stringify({ status: "Pending payment" }),
      ],
    ),
    constraint,
  );
  await assert.rejects(
    fixtures(
      "INSERT INTO payment_events(id,business_id,invoice_id,actor_id,actor_kind,actor_ref,correlation_id,kind,data,previous_state,new_state) VALUES($1,$2,$3,NULL,'user',NULL,$4,'invoice.created',$5,'Pending payment','Pending payment')",
      [
        randomUUID(),
        business,
        invoice.id,
        randomUUID(),
        JSON.stringify({ status: "Pending payment" }),
      ],
    ),
    constraint,
  );

  // payments.provider whitelist.
  await assert.rejects(
    fixtures(
      "INSERT INTO payments(id,business_id,invoice_id,provider,provider_reference,funding_minor) VALUES($1,$2,$3,'evil',$4,'2500001')",
      [randomUUID(), business, invoice.id, `EVIL-${randomUUID()}`],
    ),
    constraint,
  );

  // One live intent per invoice (the charge above already holds the slot).
  await assert.rejects(
    fixtures(
      "INSERT INTO payment_intents(id,business_id,invoice_id,provider,provider_payment_id,external_reference,amount_minor,status,qr_payload) VALUES($1,$2,$3,'fake',$4,$5,'2500001','pending',$6)",
      [
        randomUUID(),
        business,
        invoice.id,
        `fake_${randomUUID()}`,
        `${business}:${invoice.id}`,
        "pix-fake://pay/duplicate",
      ],
    ),
    unique,
  );

  // Adjustment rows are append-only for every identity; the replay guard is
  // (provider, provider_reference, kind, provider_event_id) — one delivery
  // records an adjustment once, a different delivery observing the same
  // adjustment appends (successive refund growth, dispute reopening).
  const adjustmentId = randomUUID();
  const adjustmentRef = `fake_refund_${charge.id}`;
  const adjustmentEvent = `evt-${randomUUID()}`;
  // Adjustments must cite a real inbox event of the same provider.
  await fixtures(
    "INSERT INTO provider_webhook_events(provider,event_id,event_type,payload) VALUES('fake',$1,'charge.refunded',$2)",
    [adjustmentEvent, JSON.stringify({ eventId: adjustmentEvent })],
  );
  await fixtures(
    "INSERT INTO payment_adjustments(id,business_id,invoice_id,intent_id,payment_id,provider,kind,status,amount_minor,provider_reference,provider_event_id) VALUES($1,$2,$3,$4,NULL,'fake','refund','completed','500',$5,$6)",
    [
      adjustmentId,
      business,
      invoice.id,
      charge.id,
      adjustmentRef,
      adjustmentEvent,
    ],
  );
  await assert.rejects(
    fixtures(
      "INSERT INTO payment_adjustments(id,business_id,invoice_id,intent_id,payment_id,provider,kind,status,amount_minor,provider_reference,provider_event_id) VALUES($1,$2,$3,$4,NULL,'fake','refund','completed','500',$5,$6)",
      [
        randomUUID(),
        business,
        invoice.id,
        charge.id,
        adjustmentRef,
        adjustmentEvent,
      ],
    ),
    unique,
  );
  const secondObservationEvent = `evt-${randomUUID()}`;
  await fixtures(
    "INSERT INTO provider_webhook_events(provider,event_id,event_type,payload) VALUES('fake',$1,'charge.refunded',$2)",
    [secondObservationEvent, JSON.stringify({ eventId: secondObservationEvent })],
  );
  await fixtures(
    "INSERT INTO payment_adjustments(id,business_id,invoice_id,intent_id,payment_id,provider,kind,status,amount_minor,provider_reference,provider_event_id) VALUES($1,$2,$3,$4,NULL,'fake','refund','completed','750',$5,$6)",
    [
      randomUUID(),
      business,
      invoice.id,
      charge.id,
      adjustmentRef,
      secondObservationEvent,
    ],
  );
  await assert.rejects(
    fixtures("UPDATE payment_adjustments SET status='pending' WHERE id=$1", [
      adjustmentId,
    ]),
    /Events are append only/,
  );

  // Inbox payload is immutable; the maintenance columns stay updatable and
  // the application identity holds exactly that column-scoped UPDATE.
  const eventId = `evt-${randomUUID()}`;
  await fixtures(
    "INSERT INTO provider_webhook_events(provider,event_id,event_type,payload) VALUES('fake',$1,'charge.paid',$2)",
    [eventId, JSON.stringify({ eventId })],
  );
  await assert.rejects(
    fixtures(
      "UPDATE provider_webhook_events SET payload='{}'::jsonb WHERE provider='fake' AND event_id=$1",
      [eventId],
    ),
    /Webhook events are append only/,
  );
  // Migration 015: the normalized provider payment identity column is
  // immutable under the same trigger (admin path reaches the trigger; the
  // app identity is column-scoped and never names it).
  await assert.rejects(
    fixtures(
      "UPDATE provider_webhook_events SET provider_payment_id='tampered' WHERE provider='fake' AND event_id=$1",
      [eventId],
    ),
    /Webhook events are append only/,
  );
  const updated = await pool.query(
    "UPDATE provider_webhook_events SET processed_at=now(),outcome='processed' WHERE provider='fake' AND event_id=$1",
    [eventId],
  );
  assert.equal(updated.rowCount, 1);
  await assert.rejects(
    pool.query(
      "UPDATE provider_webhook_events SET payload='{}'::jsonb WHERE provider='fake' AND event_id=$1",
      [eventId],
    ),
    (error: unknown) => (error as { code?: string }).code === "42501",
  );
});


// ---------------------------------------------------------------------------
// Final tenant-isolation and provider-contract review (PR #51 review round).

/** Raw operator POST used by the body-bound tests (no JSON serialization). */
function apiRawPost(
  resource: string,
  path: string,
  body: BodyInit,
  headers: Record<string, string> = {},
) {
  return execute(
    new Request(`http://localhost/api/v1/${resource}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
        ...headers,
      },
      body,
      duplex: "half",
    } as RequestInit & { duplex?: string }),
    [resource, ...path.split("/").filter(Boolean)],
  );
}

/**
 * Review item 1 — operator recovery tenant isolation is a processing-
 * transaction invariant: no completed Phase C association fails closed
 * BEFORE any provider read; a wrong-tenant attempt changes nothing; the
 * LOCKED intent's business is re-checked inside the processing
 * transaction (rollback leaves the inbox deferred); the legitimate
 * business still recovers after Phase C completes.
 */
test("operator recovery enforces tenant isolation as a processing-transaction invariant (review §1)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const invoice = await createPending();
  const key = randomUUID();
  // Phase A runs, the provider call times out AFTER creating the charge:
  // the intent row survives as creation_unknown with NO persisted provider
  // payment association (Phase C never completed).
  __testOnlySetFakeCreateChargeFault("timeout_after_create");
  try {
    await assert.rejects(
      request(`/${invoice.id}/charges`, {}, key),
      fails("PROVIDER_UNAVAILABLE"),
    );
  } finally {
    __testOnlySetFakeCreateChargeFault("none");
  }
  const inFlight = await fixtures(
    "SELECT id,status FROM payment_intents WHERE invoice_id=$1",
    [invoice.id],
  );
  assert.equal(inFlight.rows[0].status, "creation_unknown");
  const intentId = inFlight.rows[0].id as string;
  const providerId = `fake_${intentId}`;
  assert.ok(__testOnlyGetFakeCharge(providerId), "provider kept the charge");

  // The event is delivered and deferred (no completed association yet).
  const eventId = randomUUID();
  const delivered = await deliver({
    eventId,
    providerPaymentId: providerId,
    eventType: "charge.paid",
  });
  assert.equal(delivered.status, 503);
  assert.equal(delivered.body.error.code, "WEBHOOK_DEFERRED");
  assert.equal((await inboxRow(eventId))?.outcome, "deferred");

  // (2) No completed Phase C association → recovery fails closed 404
  // BEFORE any provider read; the inbox stays deferred and nothing in the
  // payment tables changes.
  const observed: FakeCallKind[] = [];
  __testOnlySetFakeCallObserver((kind) => observed.push(kind));
  await assert.rejects(
    apiRequest(
      "payments",
      "/webhooks/deferred",
      { provider: "fake", eventId },
      randomUUID(),
      "POST",
    ),
    fails("NOT_FOUND"),
  );
  __testOnlySetFakeCallObserver(null);
  assert.equal(
    observed.filter((kind) => kind === "fetchCharge").length,
    0,
    "no provider read before the fail-closed 404",
  );
  assert.equal((await inboxRow(eventId))?.outcome, "deferred");
  assert.equal((await paymentRows(invoice.id)).length, 0);
  assert.equal(
    (await fixtures(
      "SELECT status FROM payment_intents WHERE id=$1",
      [intentId],
    )).rows[0].status,
    "creation_unknown",
  );

  // (3) Phase C completes BETWEEN the operator's initial lookup and any
  // later processing transaction: the retry adopts the charge and
  // persists the association.
  const completed = (await request(
    `/${invoice.id}/charges`,
    {},
    key,
  )) as ChargeResult;
  assert.equal(completed.providerPaymentId, providerId);

  // (1) An event belonging to another business's charge → 404 with ZERO
  // payment changes (advisory mismatch fails closed before any provider
  // read; the inbox outcome is untouched).
  const beforePayments = (await paymentRows(invoice.id)).length;
  await assert.rejects(
    __testOnlyExecute(
      new Request(
        `http://localhost/api/v1/payments/webhooks/deferred?bust=${randomUUID()}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "idempotency-key": randomUUID(),
          },
          body: JSON.stringify({ provider: "fake", eventId }),
        },
      ),
      ["payments", "webhooks", "deferred"],
      {
        authenticate: async () => ({
          business: randomUUID(),
          user: devUser,
          role: "operator" as const,
          authMode: "development" as const,
          isPublicDemo: false,
        }),
      },
    ),
    fails("NOT_FOUND"),
  );
  assert.equal((await inboxRow(eventId))?.outcome, "deferred");
  assert.equal((await paymentRows(invoice.id)).length, beforePayments);

  // (4) The tenant check is an invariant of the PROCESSING TRANSACTION:
  // calling the shared pipeline directly with a foreign expected business
  // re-claims the deferred row, locks the intent, detects the mismatch and
  // throws — the rollback restores the deferred inbox outcome.
  const stored = await pool.query<{
    payload: unknown;
    event_type: string;
    provider_payment_id: string;
  }>(
    "SELECT payload,event_type,provider_payment_id FROM provider_webhook_events WHERE provider='fake' AND event_id=$1",
    [eventId],
  );
  assert.equal(stored.rows[0].provider_payment_id, providerId);
  await assert.rejects(
    processVerifiedEvent(
      "fake",
      fakeAdapter,
      {
        eventId,
        providerPaymentId: providerId,
        eventType: stored.rows[0].event_type,
      },
      stored.rows[0].payload,
      { expectedBusinessId: randomUUID() },
    ),
    (error: unknown) =>
      error instanceof ApiError &&
      error.status === 404 &&
      error.code === "NOT_FOUND",
  );
  assert.equal(
    (await inboxRow(eventId))?.outcome,
    "deferred",
    "failed tenant check must roll the re-claim back",
  );
  assert.equal((await paymentRows(invoice.id)).length, beforePayments);
  assert.equal((await adjustmentRows(invoice.id)).length, 0);

  // (5) The legitimate business operator still recovers after Phase C.
  __testOnlySetFakeChargeState(providerId, {
    status: "paid",
    paidAt: new Date().toISOString(),
  });
  const recovered = (await apiRequest(
    "payments",
    "/webhooks/deferred",
    { provider: "fake", eventId },
    randomUUID(),
    "POST",
  )) as Record<string, any>;
  assert.equal(recovered.outcome, "processed");
  assert.equal((await inboxRow(eventId))?.outcome, "processed");
  assert.equal((await paymentRows(invoice.id)).length, 1);
  assert.equal(await invoiceStatus(invoice.id), "Funded");
});

/**
 * Review item 2 — the operator recovery body is bounded to 16 KiB while
 * STREAMING: the declared Content-Length is rejected up front, an
 * oversized body without any Content-Length is cancelled mid-stream, and
 * malformed JSON is a 400 — none of them reaching the provider or the
 * database.
 */
test("operator recovery body is streamed-bounded to 16 KiB with no provider or DB work on rejection (review §2)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  // A deferred event exists so inbox/payment state can be compared.
  const invoice = await createPending();
  const key = randomUUID();
  __testOnlySetFakeCreateChargeFault("timeout_after_create");
  try {
    await assert.rejects(
      request(`/${invoice.id}/charges`, {}, key),
      fails("PROVIDER_UNAVAILABLE"),
    );
  } finally {
    __testOnlySetFakeCreateChargeFault("none");
  }
  const inFlight = await fixtures(
    "SELECT id FROM payment_intents WHERE invoice_id=$1",
    [invoice.id],
  );
  const providerId = `fake_${inFlight.rows[0].id}`;
  const eventId = randomUUID();
  const delivered = await deliver({
    eventId,
    providerPaymentId: providerId,
    eventType: "charge.paid",
  });
  assert.equal(delivered.status, 503);
  assert.equal(delivered.body.error.code, "WEBHOOK_DEFERRED");

  const snapshot = async () => ({
    inbox: (await inboxRow(eventId))?.outcome,
    payments: (await paymentRows(invoice.id)).length,
    adjustments: (await adjustmentRows(invoice.id)).length,
    intents: (
      await fixtures(
        "SELECT count(*)::text AS count FROM payment_intents WHERE invoice_id=$1",
        [invoice.id],
      )
    ).rows[0].count,
    fetches: 0,
  });
  const before = await snapshot();
  const observed: FakeCallKind[] = [];
  __testOnlySetFakeCallObserver((kind) => observed.push(kind));
  const depths: number[] = [];
  try {
    // (a) Declared Content-Length over the cap → 413 before the stream is
    // even read.
    const declared = await apiRawPost(
      "payments",
      "/webhooks/deferred",
      "{}",
      { "content-length": String(16 * 1024 + 1) },
    ).catch((error: unknown) => error);
    assert.ok(declared instanceof ApiError && declared.code === "BODY_TOO_LARGE");

    // (b) Oversized body WITHOUT Content-Length (streaming) → the running
    // total trips the cap and the stream is cancelled immediately.
    const oversized = "x".repeat(16 * 1024 + 1);
    const streamed = await apiRawPost(
      "payments",
      "/webhooks/deferred",
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(oversized));
          controller.close();
        },
      }),
    ).catch((error: unknown) => error);
    assert.ok(streamed instanceof ApiError && streamed.code === "BODY_TOO_LARGE");

    // (c) Malformed JSON inside the cap → strict 400.
    const malformed = await apiRawPost(
      "payments",
      "/webhooks/deferred",
      '{"provider":',
    ).catch((error: unknown) => error);
    assert.ok(malformed instanceof ApiError && malformed.code === "INVALID_JSON");
  } finally {
    __testOnlySetFakeCallObserver(null);
    depths.push(openDbTransactionDepth());
  }

  // No provider fetch, no database mutation, no leaked transaction.
  assert.equal(
    observed.filter((kind) => kind === "fetchCharge").length,
    0,
    "rejected bodies must not reach the provider",
  );
  assert.deepEqual(depths, [0], "rejected bodies must not leave a transaction");
  const after = await snapshot();
  after.fetches = before.fetches;
  assert.deepEqual(after, before, "rejected bodies must not mutate anything");
  assert.equal((await inboxRow(eventId))?.outcome, "deferred");
});

/**
 * Review item 3 — the inbox persists the ADAPTER-NORMALIZED provider
 * payment identity: discovery and operator recovery read the stored
 * column (join and persisted identity), never raw-JSON top-level field
 * names; the raw payload stays immutable and replay-protected.
 */
test("webhook inbox persists adapter-normalized identity for discovery and recovery (review §3)", async () => {
  await clearRateLimitWindow();
  useSandbox();

  // (1) Standard flat payload: the normalized id lands in its own column.
  const standard = await fundedCharge();
  const stdEvent = randomUUID();
  const std = await deliver({
    eventId: stdEvent,
    providerPaymentId: standard.charge.providerPaymentId,
    eventType: "charge.paid",
  });
  assert.equal(std.body.data.outcome, "processed");
  const stdRow = await pool.query<{ provider_payment_id: string }>(
    "SELECT provider_payment_id FROM provider_webhook_events WHERE provider='fake' AND event_id=$1",
    [stdEvent],
  );
  assert.equal(
    stdRow.rows[0].provider_payment_id,
    standard.charge.providerPaymentId,
  );

  // (2) Nested raw payload with DIFFERENT field names: the adapter
  // normalizes it; the inbox stores the normalized identity; the raw
  // payload keeps no top-level identity fields at all.
  __testOnlySetFakeWebhookShape("nested");
  try {
    const invoice = await createPending();
    const key = randomUUID();
    __testOnlySetFakeCreateChargeFault("timeout_after_create");
    try {
      await assert.rejects(
        request(`/${invoice.id}/charges`, {}, key),
        fails("PROVIDER_UNAVAILABLE"),
      );
    } finally {
      __testOnlySetFakeCreateChargeFault("none");
    }
    const inFlight = await fixtures(
      "SELECT id FROM payment_intents WHERE invoice_id=$1",
      [invoice.id],
    );
    const providerId = `fake_${inFlight.rows[0].id}`;
    const eventId = randomUUID();
    const nestedRaw = JSON.stringify({
      data: { event: eventId, charge: providerId, kind: "charge.paid" },
    });
    const response = await webhookPOST(
      new Request("http://localhost/api/webhooks/pix/fake", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-fake-signature": fakeWebhookSignature(nestedRaw, FAKE_SECRET),
        },
        body: nestedRaw,
      }),
      { params: Promise.resolve({ provider: "fake" }) },
    );
    assert.equal(response.status, 503);
    assert.equal(
      ((await response.json()) as any).error.code,
      "WEBHOOK_DEFERRED",
      "no completed association → deferred",
    );
    const nestedRow = await pool.query<{
      provider_payment_id: string;
      payload: Record<string, any>;
    }>(
      "SELECT provider_payment_id,payload FROM provider_webhook_events WHERE provider='fake' AND event_id=$1",
      [eventId],
    );
    assert.equal(nestedRow.rows[0].provider_payment_id, providerId);
    assert.equal(
      nestedRow.rows[0].payload.eventId,
      undefined,
      "raw payload must not gain top-level identity fields",
    );
    assert.equal(nestedRow.rows[0].payload.data.charge, providerId);

    // (4) Before Phase C the association is missing → fail-closed 404
    // (a raw-top-level reparse would raise WebhookPayloadError instead).
    await assert.rejects(
      apiRequest(
        "payments",
        "/webhooks/deferred",
        { provider: "fake", eventId },
        randomUUID(),
        "POST",
      ),
      fails("NOT_FOUND"),
    );
    assert.equal((await inboxRow(eventId))?.outcome, "deferred");

    // Complete Phase C (association persisted), then discovery joins on
    // the STORED normalized column — the payload has no top-level
    // providerPaymentId to reparse.
    __testOnlySetFakeChargeState(providerId, {
      status: "paid",
      paidAt: new Date().toISOString(),
    });
    const completed = (await request(
      `/${invoice.id}/charges`,
      {},
      key,
    )) as ChargeResult;
    assert.equal(completed.providerPaymentId, providerId);
    const list = (await apiRequest(
      "payments",
      "/webhooks/deferred",
      undefined,
      randomUUID(),
      "GET",
    )) as Array<Record<string, any>>;
    const entry = list.find((row) => row.eventId === eventId);
    assert.ok(entry, "deferred event discoverable via stored identity");
    assert.equal(entry.providerPaymentId, providerId);

    // Recover through the persisted identity (no raw-JSON reparse).
    const recovered = (await apiRequest(
      "payments",
      "/webhooks/deferred",
      { provider: "fake", eventId },
      randomUUID(),
      "POST",
    )) as Record<string, any>;
    assert.equal(recovered.outcome, "processed");
    assert.equal((await inboxRow(eventId))?.outcome, "processed");
    assert.equal((await paymentRows(invoice.id)).length, 1);

    // Replay protection: re-sending the same nested raw body against the
    // terminal row stays a duplicate (claim cannot re-fire).
    const replay = await webhookPOST(
      new Request("http://localhost/api/webhooks/pix/fake", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-fake-signature": fakeWebhookSignature(nestedRaw, FAKE_SECRET),
        },
        body: nestedRaw,
      }),
      { params: Promise.resolve({ provider: "fake" }) },
    );
    assert.equal(
      ((await replay.json()) as any).data.outcome,
      "duplicate",
      "replay of the same normalized identity stays a duplicate",
    );
    assert.equal((await paymentRows(invoice.id)).length, 1);
  } finally {
    __testOnlySetFakeWebhookShape("top");
  }
});

/**
 * Review item 4 — authoritative provider payment identity correlation: a
 * charge is usable only when the adapter's re-read echoes the expected id
 * AND the locked intent's persisted id matches it. Mismatch fails closed
 * as reconciliation_required on BOTH the webhook path and Phase C
 * recovery — no funding, no adjustments, no duplicate payment.
 */
test("provider payment id mismatch fails closed on webhook and Phase C paths (review §4)", async () => {
  await clearRateLimitWindow();
  useSandbox();

  // (a) Webhook path: the adapter's re-read echoes a DIFFERENT provider
  // payment id than the one this event claims.
  const funded = await fundedCharge();
  const originalId = funded.charge.providerPaymentId;
  __testOnlySetFakeChargeState(originalId, {
    providerPaymentId: "fake_OTHER_IDENTITY",
  });
  let mismatch: { status: number; body: Record<string, any> };
  try {
    mismatch = await deliver({
      eventId: randomUUID(),
      providerPaymentId: originalId,
      eventType: "charge.paid",
    });
  } finally {
    __testOnlySetFakeChargeState(originalId, {
      providerPaymentId: originalId,
    });
  }
  assert.equal(mismatch.status, 200);
  assert.equal(mismatch.body.data.outcome, "reconciliation_required");
  // No second payment, no adjustment association, inbox terminal recon.
  assert.equal((await paymentRows(funded.invoice.id)).length, 1);
  assert.equal((await adjustmentRows(funded.invoice.id)).length, 0);
  const reconEvents = await pool.query(
    "SELECT outcome FROM provider_webhook_events WHERE provider='fake' AND event_id=$1",
    [mismatch.body.data.eventId],
  );
  assert.equal(reconEvents.rows[0].outcome, "reconciliation_required");

  // (b) Phase C path: a concurrent winner persists a DIFFERENT provider
  // payment id on the locked intent before completion — the authoritative
  // re-read can never satisfy both identities → reconciliation_required,
  // invoice stays Pending, nothing funded.
  const invoice = await createPending();
  const key = randomUUID();
  __testOnlySetFakeCreateChargeFault("timeout_after_create");
  try {
    await assert.rejects(
      request(`/${invoice.id}/charges`, {}, key),
      fails("PROVIDER_UNAVAILABLE"),
    );
  } finally {
    __testOnlySetFakeCreateChargeFault("none");
  }
  const inFlight = await fixtures(
    "SELECT id FROM payment_intents WHERE invoice_id=$1",
    [invoice.id],
  );
  const intentId = inFlight.rows[0].id as string;
  const providerId = `fake_${intentId}`;
  const winnerId = `fake_CONCURRENT_WINNER_${randomUUID()}`;
  assertDisposableTestAdminTarget(adminUrl);
  const admin = adminPool();
  assert.ok(admin, "administrative identity required for the race simulation");
  const retried = (await __testOnlyExecute(
    new Request(`http://localhost/api/v1/invoices/${invoice.id}/charges`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "idempotency-key": key,
      },
      body: "{}",
    }),
    ["invoices", invoice.id, "charges"],
    {
      chargeCreationTestHooks: {
        beforePhaseC: async () => {
          // Concurrent winner: another transaction persists a different
          // provider payment identity before our completion lands. The
          // administrative identity elevates to the table owner for the
          // duration of that transaction (same pattern as fixtures()).
          const winner = await admin.connect();
          try {
            await verifyDisposableBootstrapServer(
              adminUrl,
              (sql) => winner.query(sql),
              { expectedRole: TEST_ADMIN_ROLE },
            );
            await winner.query("BEGIN");
            await verifyDisposableBootstrapServer(
              adminUrl,
              (sql) => winner.query(sql),
              { expectedRole: TEST_ADMIN_ROLE },
            );
            await winner.query("SET LOCAL ROLE ponte_owner");
            await verifyDisposableBootstrapServer(
              adminUrl,
              (sql) => winner.query(sql),
              { expectedRole: "ponte_owner" },
            );
            const updated = await winner.query(
              "UPDATE payment_intents SET provider_payment_id=$2 WHERE id=$1",
              [intentId, winnerId],
            );
            assert.equal(updated.rowCount, 1);
            await verifyDisposableBootstrapServer(
              adminUrl,
              (sql) => winner.query(sql),
              { expectedRole: "ponte_owner" },
            );
            await winner.query("COMMIT");
            await verifyDisposableBootstrapServer(
              adminUrl,
              (sql) => winner.query(sql),
              { expectedRole: TEST_ADMIN_ROLE },
            );
          } catch (error) {
            await winner.query("ROLLBACK").catch(() => {});
            throw error;
          } finally {
            winner.release();
          }
        },
      },
    },
  )) as Record<string, any>;
  assert.equal(retried.status, "reconciliation_required");
  const intentAfter = await fixtures(
    "SELECT status,provider_payment_id FROM payment_intents WHERE id=$1",
    [intentId],
  );
  assert.equal(intentAfter.rows[0].status, "reconciliation_required");
  assert.equal(intentAfter.rows[0].provider_payment_id, winnerId);
  assert.equal(await invoiceStatus(invoice.id), "Pending payment");
  assert.equal((await paymentRows(invoice.id)).length, 0);
  assert.equal((await adjustmentRows(invoice.id)).length, 0);
  // The authoritative charge itself is untouched (nothing was funded).
  assert.equal(__testOnlyGetFakeCharge(providerId)?.status, "pending");
});

/**
 * Review item 5 — adjustment guard ordering uses the ACTUAL insert
 * instant: a transaction that started earlier but inserted later must be
 * ordered AFTER the later-started inserter (clock_timestamp default,
 * migration 016). Provider-issued observation timestamps remain a
 * documented provider-sandbox gate — this test only proves our own
 * observation ordering.
 */
test("adjustment guard order follows the actual insert instant, not transaction start (review §5)", async () => {
  await clearRateLimitWindow();
  useSandbox();
  const { invoice, charge } = await fundedCharge();
  const ref = `ord_ref_${randomUUID()}`;
  const earlyObs = `recovery:${charge.id}:early`;
  const lateObs = `recovery:${charge.id}:late`;

  assertDisposableApplicationTarget(appUrl);
  const first = await pool.connect();
  const second = await pool.connect();
  try {
    await verifyDisposableBootstrapServer(appUrl, (sql) => first.query(sql), {
      expectedRole: "ponte_app_login",
    });
    await verifyDisposableBootstrapServer(appUrl, (sql) => second.query(sql), {
      expectedRole: "ponte_app_login",
    });
    // Transaction FIRST starts, sleeps, then inserts SECOND — with a
    // now() (transaction-start) default its created_at would predate the
    // later-started inserter and invert guard order.
    await first.query("BEGIN");
    await new Promise((resolve) => setTimeout(resolve, 60));
    await second.query("BEGIN");
    await verifyDisposableBootstrapServer(appUrl, (sql) => second.query(sql), {
      expectedRole: "ponte_app_login",
    });
    await second.query(
      "INSERT INTO payment_adjustments(id,business_id,invoice_id,intent_id,payment_id,provider,kind,status,amount_minor,provider_reference,provider_event_id,provider_observation_id) VALUES($1,$2,$3,$4,NULL,'fake','refund','completed','10',$5,NULL,$6)",
      [randomUUID(), business, invoice.id, charge.id, ref, earlyObs],
    );
    await verifyDisposableBootstrapServer(appUrl, (sql) => second.query(sql), {
      expectedRole: "ponte_app_login",
    });
    await second.query("COMMIT");
    await verifyDisposableBootstrapServer(appUrl, (sql) => first.query(sql), {
      expectedRole: "ponte_app_login",
    });
    await first.query(
      "INSERT INTO payment_adjustments(id,business_id,invoice_id,intent_id,payment_id,provider,kind,status,amount_minor,provider_reference,provider_event_id,provider_observation_id) VALUES($1,$2,$3,$4,NULL,'fake','refund','completed','10',$5,NULL,$6)",
      [randomUUID(), business, invoice.id, charge.id, ref, lateObs],
    );
    await verifyDisposableBootstrapServer(appUrl, (sql) => first.query(sql), {
      expectedRole: "ponte_app_login",
    });
    await first.query("COMMIT");
  } finally {
    first.release();
    second.release();
  }

  const times = await pool.query<{
    provider_observation_id: string;
    created_at: Date;
  }>(
    "SELECT provider_observation_id,created_at FROM payment_adjustments WHERE business_id=$1 AND invoice_id=$2 AND provider_reference=$3",
    [business, invoice.id, ref],
  );
  assert.equal(times.rowCount, 2);
  const early = times.rows.find(
    (row) => row.provider_observation_id === earlyObs,
  )!;
  const late = times.rows.find(
    (row) => row.provider_observation_id === lateObs,
  )!;
  assert.ok(
    new Date(late.created_at).getTime() > new Date(early.created_at).getTime(),
    `later insert must carry the later created_at (early=${early.created_at}, late=${late.created_at})`,
  );

  // The exact guard order (DISTINCT ON … created_at DESC, id DESC) must
  // select the physically-later insert as the thread's latest observation.
  const latest = await pool.query<{ provider_observation_id: string }>(
    `SELECT DISTINCT ON (provider, provider_reference, kind) provider_observation_id
     FROM payment_adjustments
     WHERE business_id=$1 AND invoice_id=$2 AND provider_reference=$3
     ORDER BY provider, provider_reference, kind, created_at DESC, id DESC`,
    [business, invoice.id, ref],
  );
  assert.equal(latest.rows[0].provider_observation_id, lateObs);

  // The blocking-adjustment guard still sees the thread as blocking.
  const blocking = await findBlockingAdjustment(pool as unknown as PoolClient, [
    business,
    invoice.id,
  ]);
  assert.ok(blocking, "completed refund observation must block");
});


/**
 * Deferred-event identity consistency (final review): the deferred
 * re-claim requires the FULL normalized identity to match — outcome
 * `deferred` AND persisted `event_type` AND persisted
 * `provider_payment_id`. A delivery that reuses an event id with a
 * different payment id (or event type) fails closed as a no-op: the
 * original row keeps its identity and stays deferred, nothing is
 * correlated, adjusted or funded, and the genuine same-identity retry
 * still processes exactly once after Phase C completes.
 */
test("deferred re-claim requires full normalized identity match (identity consistency review)", async () => {
  await clearRateLimitWindow();
  useSandbox();

  // ---- Payment A: Phase A ran, provider kept the charge, Phase C has
  // NOT completed → event X for A is deferred (no association yet). ----
  const invoiceA = await createPending();
  const keyA = randomUUID();
  __testOnlySetFakeCreateChargeFault("timeout_after_create");
  try {
    await assert.rejects(
      request(`/${invoiceA.id}/charges`, {}, keyA),
      fails("PROVIDER_UNAVAILABLE"),
    );
  } finally {
    __testOnlySetFakeCreateChargeFault("none");
  }
  const inFlightA = await fixtures(
    "SELECT id,status FROM payment_intents WHERE invoice_id=$1",
    [invoiceA.id],
  );
  assert.equal(inFlightA.rows[0].status, "creation_unknown");
  const intentA = inFlightA.rows[0].id as string;
  const providerA = `fake_${intentA}`;
  assert.ok(__testOnlyGetFakeCharge(providerA));

  const eventId = randomUUID();
  const first = await deliver({
    eventId,
    providerPaymentId: providerA,
    eventType: "charge.paid",
  });
  assert.equal(first.status, 503);
  assert.equal(first.body.error.code, "WEBHOOK_DEFERRED");

  const inboxRowFull = async () => {
    const result = await pool.query<{
      provider_payment_id: string;
      event_type: string;
      outcome: string | null;
      processed_at: Date | null;
      payload: Record<string, any>;
    }>(
      "SELECT provider_payment_id,event_type,outcome,processed_at,payload FROM provider_webhook_events WHERE provider='fake' AND event_id=$1",
      [eventId],
    );
    assert.equal(result.rowCount, 1, "exactly one inbox row for event X");
    return result.rows[0];
  };
  const original = await inboxRowFull();
  assert.equal(original.provider_payment_id, providerA);
  assert.equal(original.event_type, "charge.paid");
  assert.equal(original.outcome, "deferred");

  // ---- Payment B: a fully completed intent with a PAID charge — if the
  // conflicting delivery were wrongly re-claimed it would fund invoice B. ----
  const invoiceB = await createPending();
  const chargeB = await createCharge(invoiceB.id);
  __testOnlySetFakeChargeState(chargeB.providerPaymentId, {
    status: "paid",
    paidAt: new Date().toISOString(),
  });

  // ---- Same event id X, DIFFERENT payment id (separately signed body). ----
  const conflict = await deliver({
    eventId,
    providerPaymentId: chargeB.providerPaymentId,
    eventType: "charge.paid",
  });
  assert.equal(conflict.status, 200);
  assert.equal(
    conflict.body.data.outcome,
    "duplicate",
    "conflicting identity must be a no-op, never processed",
  );
  // Original row keeps payment A's identity and stays deferred.
  const afterConflict = await inboxRowFull();
  assert.equal(afterConflict.provider_payment_id, providerA);
  assert.equal(afterConflict.event_type, "charge.paid");
  assert.equal(afterConflict.outcome, "deferred");
  assert.equal(
    String(afterConflict.processed_at),
    String(original.processed_at),
    "conflicting delivery must not touch the maintenance columns",
  );
  assert.deepStrictEqual(
    afterConflict.payload,
    original.payload,
    "stored JSONB payload value must be preserved by the conflicting delivery",
  );
  // Neither payment was funded; nothing was adjusted.
  assert.equal((await paymentRows(invoiceA.id)).length, 0);
  assert.equal((await paymentRows(invoiceB.id)).length, 0);
  assert.equal(await invoiceStatus(invoiceB.id), "Pending payment");
  assert.equal((await adjustmentRows(invoiceA.id)).length, 0);
  assert.equal((await adjustmentRows(invoiceB.id)).length, 0);
  const intentAAfter = await fixtures(
    "SELECT status,provider_payment_id FROM payment_intents WHERE id=$1",
    [intentA],
  );
  assert.equal(intentAAfter.rows[0].status, "creation_unknown");
  assert.equal(intentAAfter.rows[0].provider_payment_id, null);
  const intentBAfter = await fixtures(
    "SELECT status,provider_payment_id FROM payment_intents WHERE invoice_id=$1",
    [invoiceB.id],
  );
  assert.equal(intentBAfter.rows[0].status, "pending");
  assert.equal(
    intentBAfter.rows[0].provider_payment_id,
    chargeB.providerPaymentId,
  );

  // ---- Same payment id A, DIFFERENT event type, while X is deferred:
  // must not re-claim the original event either. ----
  const typeConflict = await deliver({
    eventId,
    providerPaymentId: providerA,
    eventType: "charge.refunded",
  });
  assert.equal(typeConflict.status, 200);
  assert.equal(typeConflict.body.data.outcome, "duplicate");
  const afterTypeConflict = await inboxRowFull();
  assert.equal(afterTypeConflict.provider_payment_id, providerA);
  assert.equal(afterTypeConflict.event_type, "charge.paid");
  assert.equal(afterTypeConflict.outcome, "deferred");
  assert.equal(
    String(afterTypeConflict.processed_at),
    String(original.processed_at),
    "type-conflicting delivery must not touch the maintenance columns",
  );
  assert.deepStrictEqual(
    afterTypeConflict.payload,
    original.payload,
    "stored JSONB payload value must be preserved by the type-conflicting delivery",
  );
  assert.equal((await adjustmentRows(invoiceA.id)).length, 0);
  assert.equal((await paymentRows(invoiceA.id)).length, 0);

  // ---- Complete Phase C for A, then the GENUINE same-identity retry
  // processes and funds exactly once. ----
  __testOnlySetFakeChargeState(providerA, {
    status: "paid",
    paidAt: new Date().toISOString(),
  });
  const completedA = (await request(
    `/${invoiceA.id}/charges`,
    {},
    keyA,
  )) as ChargeResult;
  assert.equal(completedA.providerPaymentId, providerA);

  const genuine = await deliver({
    eventId,
    providerPaymentId: providerA,
    eventType: "charge.paid",
  });
  assert.equal(genuine.body.data.outcome, "processed");
  assert.equal((await inboxRowFull()).outcome, "processed");
  assert.equal(await invoiceStatus(invoiceA.id), "Funded");
  assert.equal((await paymentRows(invoiceA.id)).length, 1);

  // Exactly once: a further genuine redelivery is a no-op.
  const again = await deliver({
    eventId,
    providerPaymentId: providerA,
    eventType: "charge.paid",
  });
  assert.equal(again.body.data.outcome, "duplicate");
  assert.equal((await paymentRows(invoiceA.id)).length, 1);
  assert.equal(await invoiceStatus(invoiceA.id), "Funded");

  // Payment B was never funded by any of the conflicting deliveries.
  assert.equal((await paymentRows(invoiceB.id)).length, 0);
  assert.equal(await invoiceStatus(invoiceB.id), "Pending payment");
  assert.equal((await adjustmentRows(invoiceB.id)).length, 0);
});
