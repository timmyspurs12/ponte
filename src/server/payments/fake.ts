import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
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
    // Deterministic identity: the service generates the payment-intent UUID
    // before calling the adapter, so the provider id is a pure function of it.
    const providerPaymentId = `fake_${input.intentId}`;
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
    return {
      providerPaymentId,
      qrPayload: `pix-fake://pay/${providerPaymentId}?amount=${input.amountMinor}&ref=${encodeURIComponent(input.externalReference)}`,
      qrImageBase64: "",
      providerExpiresAt: input.expiresAt,
    };
  },

  async fetchCharge(providerPaymentId: string): Promise<AuthoritativeCharge> {
    if (providerDown) throw new ProviderUnavailableError();
    const charge = readCharge(providerPaymentId);
    // Summaries are derived from the ledgers so the two can never disagree.
    const refundedMinor = charge.refunds
      .reduce((sum, refund) => sum + BigInt(refund.amountMinor), 0n)
      .toString();
    return {
      providerStatus: charge.status,
      classification: classify(charge.status),
      amountMinor: charge.amountMinor,
      currency: "BRL",
      externalReference: charge.externalReference,
      paidAt: charge.paidAt,
      refundedMinor,
      disputed: charge.disputes.some((dispute) => dispute.status === "open"),
      refunds: charge.refunds.map((refund) => ({ ...refund })),
      disputes: charge.disputes.map((dispute) => ({ ...dispute })),
    };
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
    const body = parsed as Record<string, unknown>;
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

/** Test-only: drop all charge state. */
export function __testOnlyResetFakeProvider(): void {
  charges.clear();
  providerDown = false;
}

/** Test-only: read-only view of one charge (assertions). */
export function __testOnlyGetFakeCharge(
  providerPaymentId: string,
): Readonly<FakeChargeState> | undefined {
  return charges.get(providerPaymentId);
}

export type { NormalizedStatus };
