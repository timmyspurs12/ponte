import "server-only";
import { fakeAdapter } from "./fake";

/**
 * Provider-neutral Pix adapter boundary (D1/D10,
 * docs/PHASE3A_PIX_PROVIDER_READINESS.md §5.1).
 *
 * This module is the only place that knows provider URLs, credential headers
 * and status vocabularies. Provider selection is unresolved (D1), so the seam
 * ships with exactly one adapter — the deterministic `fake` local test
 * provider — and no production adapter exists in Phase 3A.1.
 *
 * Contract invariants every adapter must uphold:
 *
 * 1. `fetchCharge` is the authoritative re-read. A webhook body only says
 *    *which* charge changed; money facts (amount, currency, external
 *    reference, availability) always come from `fetchCharge` (D5).
 * 2. `classifyStatus` maps the raw provider vocabulary INTO `NormalizedStatus`
 *    and never out. Unknown raw statuses classify as `unknown` — never fundable.
 * 3. Only `paid` + `fundsAvailable` is fundable. `funds_pending` (early
 *    confirmation) must never fund.
 * 4. `moneyMovementRisk` marks refund/dispute/funds-no-longer-available states
 *    that block routing (D6). The refund/dispute FACTS themselves come from
 *    `charge.refunds` / `charge.disputes` — one entry per provider-side
 *    adjustment identity — never from the summary flags.
 * 5. `verifyWebhook` verifies authenticity against the RAW body bytes and
 *    throws without writing anything on failure.
 * 6. Provider base URLs are compile-time constants per environment; no
 *    outbound URL ever derives from payload data (SSRF guard).
 * 7. Credentials are server-only environment variables, fail closed when
 *    missing in sandbox mode, never `NEXT_PUBLIC_*`, never logged.
 * 8. (Phase 3A.2) Every method that performs an external call asserts
 *    `assertOutsideDbTransaction` on entry: no adapter call may run inside a
 *    database transaction (readiness §5.9). `createCharge` MUST be
 *    idempotent per `intentId` (our intent UUID is the provider-side
 *    idempotency key), and `findChargeByIdempotencyKey` MUST answer "not
 *    found" with `ChargeNotFoundError` so recovery can reconcile an
 *    uncertain creation before any retry.
 */

/** All amounts are integer BRL minor units (centavos), matching funding_minor. */
export type MoneyMinor = string;

/** Normalized lifecycle states. Provider vocabularies map INTO this, never out. */
export type NormalizedStatus =
  | "pending" // charge open, awaiting payer
  | "funds_pending" // payer paid, funds not yet irrevocably available
  | "paid" // D5: final state, funds available — the ONLY fundable state
  | "expired"
  | "failed"
  | "cancelled"
  | "refunded" // D6: full money-back
  | "partially_refunded"
  | "disputed" // D6: MED/chargeback-type hold
  | "unknown"; // never fundable; routes to reconciliation_required

export interface StatusClassification {
  normalized: NormalizedStatus;
  /** True only for `paid`. */
  fundable: boolean;
  /** D5 — distinguishes e.g. Asaas CONFIRMED vs RECEIVED. */
  fundsAvailable: boolean;
  /** Refund/partial/disputed/funds-not-available → blocks routing (D6). */
  moneyMovementRisk: boolean;
}

/**
 * One refund observed on a provider charge. Each refund carries its OWN
 * provider identity: adjustment rows are keyed by `id`, never by the payment
 * reference, so successive refund observations (a refund growing from a
 * partial amount to a cumulative total) each persist as their own row.
 */
export interface AuthoritativeRefund {
  /** Provider-side refund id — the adjustment's own reference (D6). */
  id: string;
  amountMinor: MoneyMinor;
  status: "pending" | "completed" | "failed";
}

/**
 * One dispute/chargeback observed on a provider charge. A payment can carry
 * several disputes at once; each dispute id is an independent thread, so
 * resolving one never resolves another and a reopened dispute is a fresh
 * `open` observation on the same thread.
 */
export interface AuthoritativeDispute {
  /** Provider-side dispute id — the adjustment's own reference (D6). */
  id: string;
  status: "open" | "resolved";
}

/** Authoritative re-read of one provider charge. */
export interface AuthoritativeCharge {
  /** The provider's identity for this charge (echoed by every re-read). */
  providerPaymentId: string;
  /** Raw provider vocabulary, for audit. */
  providerStatus: string;
  classification: StatusClassification;
  amountMinor: MoneyMinor;
  currency: "BRL";
  externalReference: string;
  paidAt: string | null;
  /**
   * Cumulative refunded total — an operator-facing summary only. Refund
   * adjustment rows are written from `refunds`, never from this field.
   */
  refundedMinor: MoneyMinor;
  /** True while any dispute is open — a summary; rows come from `disputes`. */
  disputed: boolean;
  /** Individual refund observations (D6); the source of truth for rows. */
  refunds: readonly AuthoritativeRefund[];
  /** Individual dispute observations (D6); the source of truth for rows. */
  disputes: readonly AuthoritativeDispute[];
  /**
   * Payment payload for rendering the charge, re-readable from the provider.
   * Phase C persists it (and `providerExpiresAt`) from this structure — also
   * when recovery completes an intent whose Phase C originally failed, so a
   * lost local write never loses the provider-side charge. Null only when
   * the provider genuinely returns no payload on re-read.
   */
  qrPayload: string | null;
  /** Provider-side expiry, re-readable alongside the payload. */
  providerExpiresAt: string | null;
}

/** A webhook payload after signature verification (never trusted for money facts). */
export interface VerifiedWebhookEvent {
  eventId: string;
  providerPaymentId: string;
  eventType: string;
  receivedAt: string;
}

export interface CreateChargeInput {
  /**
   * Our payment-intent UUID — the provider-side IDEMPOTENCY key (§5.9).
   * Every retry of the same logical charge passes the same value; the
   * adapter must return the same charge rather than create a second one.
   */
  intentId: string;
  businessId: string;
  invoiceId: string;
  /** Must equal invoices.funding_minor. */
  amountMinor: MoneyMinor;
  /** `"<businessId>:<invoiceId>"`. */
  externalReference: string;
  /** Our expiry, clamped to provider limits. */
  expiresAt: string;
}

export interface CreateChargeResult {
  providerPaymentId: string;
  qrPayload: string;
  qrImageBase64: string;
  providerExpiresAt: string | null;
}

export interface PixProviderAdapter {
  /** Adapter id; grows only by reviewed change. */
  readonly id: "fake" | "asaas" | "woovi" | "mercadopago";

  createCharge(input: CreateChargeInput): Promise<CreateChargeResult>;

  /**
   * Reconcile an uncertain creation by OUR idempotency key (§5.9 phase B):
   * after a timeout or lost response, recovery consults this before any
   * further `createCharge`. Throws `ChargeNotFoundError` when the provider
   * has no charge for the key (the caller may then safely re-issue
   * `createCharge` with the SAME key) and `ProviderUnavailableError` when
   * the provider cannot answer (the uncertain state is kept, retryable).
   */
  findChargeByIdempotencyKey(intentId: string): Promise<AuthoritativeCharge>;

  /** Authoritative re-read. NEVER trust a webhook body for money facts (D5). */
  fetchCharge(providerPaymentId: string): Promise<AuthoritativeCharge>;

  /**
   * Verify webhook authenticity against RAW body bytes and headers.
   * Throws without writing anything on failure → 401, zero writes.
   * A provider with no webhook product simply omits this method;
   * confirmation then flows through polling/reconciliation (D8).
   */
  verifyWebhook?(rawBody: Uint8Array, headers: Headers): VerifiedWebhookEvent;

  /** Map raw status → classification. Unit-tested per provider; unknown → "unknown". */
  classifyStatus(providerStatus: string): StatusClassification;

  /**
   * Event types this adapter emits. The webhook handler records a delivery of
   * any other type and ignores it (outcome `ignored`, zero state change) —
   * never a 500, never a retry storm. An adapter that omits this list is
   * processed for every verified type; state still comes only from
   * `fetchCharge` (D5).
   */
  knownWebhookEventTypes?: readonly string[];
}

/** Missing/invalid provider configuration — fail closed as 503. */
export class ProviderConfigError extends Error {
  constructor() {
    super("PROVIDER_NOT_CONFIGURED");
  }
}

/** Signature/verification failure — 401 with zero writes. */
export class WebhookAuthError extends Error {
  constructor() {
    super("WEBHOOK_SIGNATURE_INVALID");
  }
}

/** Malformed (but authenticated) webhook payload — 400 with zero writes. */
export class WebhookPayloadError extends Error {
  constructor() {
    super("INVALID_WEBHOOK_EVENT");
  }
}

/** The provider did not answer an authoritative re-read — 503, retryable. */
export class ProviderUnavailableError extends Error {
  constructor() {
    super("PROVIDER_UNAVAILABLE");
  }
}

/** The provider does not know the charge — reconciliation, not an outage. */
export class ChargeNotFoundError extends Error {
  constructor() {
    super("CHARGE_NOT_FOUND");
  }
}

/**
 * The provider definitively refused creation (validation-style failure) —
 * the outcome is KNOWN, so the intent goes terminal (`failed`) and a retry
 * needs a new idempotency key. Distinct from an ambiguous timeout, which
 * persists `creation_unknown` instead.
 */
export class ProviderRejectedError extends Error {
  constructor() {
    super("PROVIDER_REJECTED");
  }
}

/**
 * Resolve the configured provider adapter, fail closed.
 *
 * `PONTE_PIX_PROVIDER` must name a registered adapter and that adapter's own
 * configuration must be complete (the fake adapter additionally requires
 * `PONTE_FAKE_WEBHOOK_SECRET` of at least 32 characters). Anything missing or
 * invalid raises {@link ProviderConfigError} → 503 `PROVIDER_NOT_CONFIGURED`.
 *
 * The `fake` adapter is refused outright when `NODE_ENV === "production"`:
 * production deployment of sandbox mode is a separate approval gate (§8).
 */
export function resolvePixAdapter(): PixProviderAdapter {
  const id = process.env.PONTE_PIX_PROVIDER;
  if (!id) throw new ProviderConfigError();
  if (id === "fake") {
    if (process.env.NODE_ENV === "production") throw new ProviderConfigError();
    const secret = process.env.PONTE_FAKE_WEBHOOK_SECRET;
    if (!secret || secret.length < 32) throw new ProviderConfigError();
    return fakeAdapter;
  }
  // No production adapter exists in Phase 3A.1 (D1): anything else is an
  // unknown provider configuration and fails closed.
  throw new ProviderConfigError();
}

/** Registry lookup used by the webhook route for the URL segment. */
export function isRegisteredAdapter(id: string): id is PixProviderAdapter["id"] {
  return id === "fake" || id === "asaas" || id === "woovi" || id === "mercadopago";
}
