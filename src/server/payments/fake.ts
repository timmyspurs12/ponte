import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { assertOutsideDbTransaction } from "../tx-boundary";
import type {
  AuthoritativeCharge,
  CreateChargeInput,
  CreateChargeResult,
  MoneyMinor,
  NormalizedStatus,
  PixProviderAdapter,
  StatusClassification,
  VerifiedWebhookEvent,
} from "./provider";
import {
  ChargeNotFoundError,
  ProviderRejectedError,
  ProviderUnavailableError,
  WebhookAuthError,
  WebhookPayloadError,
} from "./provider";

/**
 * Deterministic local fake Pix provider (Phase 3A.1).
 *
 * Zero network: every method is a pure function of this module's in-memory
 * state, which the contract tests drive through the test hooks below. The
 * state lives in one process — charge creation and webhook processing happen
 * against the same server process in every supported environment (dev server,
 * `next start`, backend tests).
 *
 * Signature scheme (mirrors the Mercado Pago manifest pattern):
 *   `x-fake-signature: t=<unix-seconds>,v1=<hex hmac-sha256("${t}.${body}")>`
 * verified against `PONTE_FAKE_WEBHOOK_SECRET` (≥ 32 chars) inside a ±300 s
 * window with a constant-time compare.
 *
 * Raw status vocabulary → `NormalizedStatus` mapping:
 *   pending → pending            confirmed_no_funds → funds_pending (D5)
 *   paid → paid (fundable)       expired/failed/cancelled → terminal
 *   refunded → refunded          partially_refunded → partially_refunded
 *   disputed → disputed          anything else → unknown (never fundable)
 */

export type FakeChargeStatus =
  | "pending"
  | "confirmed_no_funds"
  | "paid"
  | "expired"
  | "failed"
  | "cancelled"
  | "refunded"
  | "partially_refunded"
  | "disputed";

/** One refund in the fake provider's ledger; `id` is the adjustment identity. */
interface FakeRefund {
  id: string;
  amountMinor: MoneyMinor;
  status: "pending" | "completed" | "failed";
}

/** One dispute in the fake provider's ledger; `id` is the adjustment identity. */
interface FakeDispute {
  id: string;
  status: "open" | "resolved";
}

interface FakeChargeState {
  providerPaymentId: string;
  amountMinor: MoneyMinor;
  externalReference: string;
  status: FakeChargeStatus;
  paidAt: string | null;
  /**
   * Refund/dispute ledgers are the single source of truth (D6): the
   * charge-level `refundedMinor`/`disputed` summaries are derived from them
   * on every re-read, so a test can never observe inconsistent facts.
   */
  refunds: FakeRefund[];
  disputes: FakeDispute[];
  expiresAt: string;
}

const charges = new Map<string, FakeChargeState>();
/** Test hook: next `fetchCharge` throws ProviderUnavailableError. */
let providerDown = false;

/**
 * Deterministic `createCharge` fault injection (Phase 3A.2 §5.9 tests):
 *   - `none`                   — normal creation.
 *   - `timeout_before_create`  — ambiguous timeout BEFORE the provider kept
 *                                anything: throws, no charge exists.
 *   - `timeout_after_create`   — lost response AFTER the provider kept the
 *                                charge: charge exists, the caller never sees
 *                                the result (uncertain, provider HAS it).
 *   - `rejected`               — definite refusal: throws, no charge, the
 *                                outcome is KNOWN (intent → failed).
 * The mode applies to every `createCharge` until cleared; reads
 * (`fetchCharge` / `findChargeByIdempotencyKey`) are unaffected so recovery
 * can consult a provider that answered ambiguously.
 */
export type FakeCreateChargeFault =
  | "none"
  | "timeout_before_create"
  | "timeout_after_create"
  | "rejected";
let createChargeFault: FakeCreateChargeFault = "none";

/** External-call entry points the boundary audit observes. */
export type FakeCallKind =
  | "createCharge"
  | "fetchCharge"
  | "findChargeByIdempotencyKey";
/**
 * Test hook: invoked at every external-call entry (right after the
 * transaction-boundary assert) so a test can record the transaction depth
 * of each call's async scope — the §5.9 audit evidence.
 */
let callObserver: ((kind: FakeCallKind) => void) | null = null;
/**
 * Every `createCharge` attempt's INPUT, per intent idempotency key, in call
 * order (recorded before fault injection so rejected attempts appear too).
 * Test hook evidence: retries of one logical charge must send IDENTICAL
 * creation parameters (same expiresAt derived from the durable intent
 * creation timestamp — review correction, stable provider requests).
 */
const createChargeInputs = new Map<string, CreateChargeInput[]>();

const CLASSIFICATIONS: Record<string, StatusClassification> = {
  pending: {
    normalized: "pending",
    fundable: false,
    fundsAvailable: false,
    moneyMovementRisk: false,
  },
  confirmed_no_funds: {
    normalized: "funds_pending",
    fundable: false,
    fundsAvailable: false,
    moneyMovementRisk: false,
  },
  paid: {
    normalized: "paid",
    fundable: true,
    fundsAvailable: true,
    moneyMovementRisk: false,
  },
  expired: {
    normalized: "expired",
    fundable: false,
    fundsAvailable: false,
    moneyMovementRisk: false,
  },
  failed: {
    normalized: "failed",
    fundable: false,
    fundsAvailable: false,
    moneyMovementRisk: false,
  },
  cancelled: {
    normalized: "cancelled",
    fundable: false,
    fundsAvailable: false,
    moneyMovementRisk: false,
  },
  refunded: {
    normalized: "refunded",
    fundable: false,
    fundsAvailable: false,
    moneyMovementRisk: true,
  },
  partially_refunded: {
    normalized: "partially_refunded",
    fundable: false,
    fundsAvailable: false,
    moneyMovementRisk: true,
  },
  disputed: {
    normalized: "disputed",
    fundable: false,
    fundsAvailable: false,
    moneyMovementRisk: true,
  },
};

const UNKNOWN: StatusClassification = {
  normalized: "unknown",
  fundable: false,
  fundsAvailable: false,
  moneyMovementRisk: false,
};

function classify(providerStatus: string): StatusClassification {
  return CLASSIFICATIONS[providerStatus] ?? UNKNOWN;
}

function readCharge(providerPaymentId: string): FakeChargeState {
  const charge = charges.get(providerPaymentId);
  if (!charge) throw new ChargeNotFoundError();
  return charge;
}

/** The provider payment id the fake derives from OUR idempotency key. */
function fakeProviderPaymentId(intentId: string): string {
  return `fake_${intentId}`;
}

/** The deterministic payment payload for one fake charge. */
function fakeQrPayload(state: FakeChargeState): string {
  return `pix-fake://pay/${state.providerPaymentId}?amount=${state.amountMinor}&ref=${encodeURIComponent(state.externalReference)}`;
}

/** Authoritative projection shared by every re-read entry point (D5). */
function toAuthoritativeCharge(state: FakeChargeState): AuthoritativeCharge {
  const refundedMinor = state.refunds
    .reduce((sum, refund) => sum + BigInt(refund.amountMinor), 0n)
    .toString();
  return {
    providerPaymentId: state.providerPaymentId,
    providerStatus: state.status,
    classification: classify(state.status),
    amountMinor: state.amountMinor,
    currency: "BRL",
    externalReference: state.externalReference,
    paidAt: state.paidAt,
    refundedMinor,
    disputed: state.disputes.some((dispute) => dispute.status === "open"),
    refunds: state.refunds.map((refund) => ({ ...refund })),
    disputes: state.disputes.map((dispute) => ({ ...dispute })),
    qrPayload: fakeQrPayload(state),
    providerExpiresAt: state.expiresAt,
  };
}

/**
 * Event types the fake provider emits. Anything else is recorded and ignored
 * (never 500, never a retry storm). `ping` is a connectivity check with no
 * state meaning.
 */
export const FAKE_WEBHOOK_EVENT_TYPES = [
  "charge.confirmed",
  "charge.paid",
  "charge.expired",
  "charge.failed",
  "charge.refunded",
  "charge.dispute_opened",
  "charge.dispute_resolved",
  "ping",
] as const;

export const fakeAdapter: PixProviderAdapter = {
  id: "fake",

  async createCharge(input: CreateChargeInput): Promise<CreateChargeResult> {
    // §5.9: no external call may run inside a database transaction.
    assertOutsideDbTransaction("fake.createCharge");
    callObserver?.("createCharge");
    const recorded = createChargeInputs.get(input.intentId) ?? [];
    recorded.push({ ...input });
    createChargeInputs.set(input.intentId, recorded);
    if (createChargeFault === "timeout_before_create")
      throw new ProviderUnavailableError();
    if (createChargeFault === "rejected") throw new ProviderRejectedError();
    // Deterministic identity + provider-side idempotency: the service
    // generates the payment-intent UUID before calling the adapter, so the
    // provider id is a pure function of it and a retry of the same logical
    // charge (same intentId) returns the SAME charge — existing state
    // (refunds, status) is never reset by a duplicate create.
    const providerPaymentId = fakeProviderPaymentId(input.intentId);
    if (!charges.has(providerPaymentId)) {
      const state: FakeChargeState = {
        providerPaymentId,
        amountMinor: input.amountMinor,
        externalReference: input.externalReference,
        status: "pending",
        paidAt: null,
        refunds: [],
        disputes: [],
        expiresAt: input.expiresAt,
      };
      charges.set(providerPaymentId, state);
    }
    if (createChargeFault === "timeout_after_create")
      throw new ProviderUnavailableError();
    const state = readCharge(providerPaymentId);
    return {
      providerPaymentId,
      qrPayload: fakeQrPayload(state),
      qrImageBase64: "",
      providerExpiresAt: state.expiresAt,
    };
  },

  async findChargeByIdempotencyKey(
    intentId: string,
  ): Promise<AuthoritativeCharge> {
    // §5.9 reconciliation read: outside every transaction, like createCharge.
    assertOutsideDbTransaction("fake.findChargeByIdempotencyKey");
    callObserver?.("findChargeByIdempotencyKey");
    if (providerDown) throw new ProviderUnavailableError();
    return toAuthoritativeCharge(readCharge(fakeProviderPaymentId(intentId)));
  },

  async fetchCharge(providerPaymentId: string): Promise<AuthoritativeCharge> {
    // §5.9: the authoritative webhook re-fetch runs BEFORE any transaction.
    assertOutsideDbTransaction("fake.fetchCharge");
    callObserver?.("fetchCharge");
    if (providerDown) throw new ProviderUnavailableError();
    return toAuthoritativeCharge(readCharge(providerPaymentId));
  },

  verifyWebhook(rawBody: Uint8Array, headers: Headers): VerifiedWebhookEvent {
    const secret = process.env.PONTE_FAKE_WEBHOOK_SECRET;
    if (!secret || secret.length < 32) throw new WebhookAuthError();
    const header = headers.get("x-fake-signature");
    if (!header) throw new WebhookAuthError();
    const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header);
    if (!match) throw new WebhookAuthError();
    const [, t, v1] = match;
    const age = Math.abs(Math.floor(Date.now() / 1000) - Number(t));
    if (age > 300) throw new WebhookAuthError();
    const expected = createHmac("sha256", secret)
      .update(`${t}.${Buffer.from(rawBody).toString("utf8")}`)
      .digest();
    const provided = Buffer.from(v1, "hex");
    if (
      expected.length !== provided.length ||
      !timingSafeEqual(expected, provided)
    )
      throw new WebhookAuthError();
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(rawBody).toString("utf8"));
    } catch {
      throw new WebhookPayloadError();
    }
    // A correctly signed body must still be a JSON object at the root:
    // `null`, arrays and other primitives cannot carry the required
    // identity fields (property access on `null` would throw a TypeError
    // that surfaces as 500 INTERNAL_ERROR instead of the contract's 400).
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new WebhookPayloadError();
    const raw = parsed as Record<string, unknown>;
    // The adapter NORMALIZES whatever raw shape the provider sends; the
    // caller only ever sees {eventId, providerPaymentId, eventType}.
    const body =
      webhookShape === "top"
        ? raw
        : (() => {
            const data = raw.data as Record<string, unknown> | undefined;
            if (!data) throw new WebhookPayloadError();
            return {
              eventId: data.event,
              providerPaymentId: data.charge,
              eventType: data.kind,
            };
          })();
    if (
      typeof body.eventId !== "string" ||
      body.eventId.length < 1 ||
      body.eventId.length > 256 ||
      typeof body.providerPaymentId !== "string" ||
      body.providerPaymentId.length < 1 ||
      body.providerPaymentId.length > 256 ||
      typeof body.eventType !== "string" ||
      body.eventType.length < 1 ||
      body.eventType.length > 128
    )
      throw new WebhookPayloadError();
    return {
      eventId: body.eventId,
      providerPaymentId: body.providerPaymentId,
      eventType: body.eventType,
      receivedAt: new Date().toISOString(),
    };
  },

  classifyStatus(providerStatus: string): StatusClassification {
    return classify(providerStatus);
  },

  knownWebhookEventTypes: FAKE_WEBHOOK_EVENT_TYPES,
};

/** Build a valid `x-fake-signature` header for a raw body (test helper). */
export function fakeWebhookSignature(
  body: Uint8Array | string,
  secret: string,
  at = Math.floor(Date.now() / 1000),
): string {
  const text =
    typeof body === "string" ? body : Buffer.from(body).toString("utf8");
  const v1 = createHmac("sha256", secret).update(`${at}.${text}`).digest("hex");
  return `t=${at},v1=${v1}`;
}

/** Test-only: drive the fake provider's charge state. */
export function __testOnlySetFakeChargeState(
  providerPaymentId: string,
  patch: Partial<FakeChargeState>,
): void {
  const charge = charges.get(providerPaymentId);
  if (!charge) throw new Error(`unknown fake charge ${providerPaymentId}`);
  Object.assign(charge, patch);
}

/** Test-only: make the next `fetchCharge` calls fail as an outage. */
export function __testOnlySetFakeProviderDown(down: boolean): void {
  providerDown = down;
}

/** Test-only: set the deterministic `createCharge` fault mode. */
export function __testOnlySetFakeCreateChargeFault(
  fault: FakeCreateChargeFault,
): void {
  createChargeFault = fault;
}

/**
 * Test-only raw webhook JSON shape. "top" (default) is the flat
 * `{eventId, providerPaymentId, eventType}` shape. "nested" delivers the
 * SAME identity under different field names inside `data` — proving the
 * inbox persists the ADAPTER-NORMALIZED identity and that discovery /
 * operator recovery never re-parse raw payload JSON with provider-specific
 * top-level field names.
 */
let webhookShape: "top" | "nested" = "top";
export function __testOnlySetFakeWebhookShape(shape: "top" | "nested"): void {
  webhookShape = shape;
}

/** Test-only: observe every external-call entry (transaction-depth audit). */
export function __testOnlySetFakeCallObserver(
  observer: ((kind: FakeCallKind) => void) | null,
): void {
  callObserver = observer;
}

/** Test-only: drop all charge state. */
export function __testOnlyResetFakeProvider(): void {
  charges.clear();
  providerDown = false;
  createChargeFault = "none";
  callObserver = null;
  createChargeInputs.clear();
  webhookShape = "top";
}

/** Test-only: every createCharge attempt for one intent idempotency key. */
export function __testOnlyGetFakeCreateChargeInputs(
  intentId: string,
): ReadonlyArray<CreateChargeInput> {
  return createChargeInputs.get(intentId) ?? [];
}

/** Test-only: read-only view of one charge (assertions). */
export function __testOnlyGetFakeCharge(
  providerPaymentId: string,
): Readonly<FakeChargeState> | undefined {
  return charges.get(providerPaymentId);
}

export type { NormalizedStatus };
