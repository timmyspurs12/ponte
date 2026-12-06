import "server-only";
import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { Invoice } from "../../lib/models";
import * as repository from "../repository";
import { transaction } from "../repository";
import { ApiError } from "../errors";
import { paymentsMode } from "./mode";
import {
  ChargeNotFoundError,
  ProviderConfigError,
  WebhookPayloadError,
  isRegisteredAdapter,
  resolvePixAdapter,
  type AuthoritativeCharge,
  type PixProviderAdapter,
} from "./provider";

/**
 * Verified provider webhook processing (D5/D6,
 * docs/PHASE3A_PIX_PROVIDER_READINESS.md §5.3 + §5.9 two-phase design).
 *
 * Phase 1 — before any transaction opens:
 * 1. gates (mode → registry → configuration → signature → payload parse);
 * 2. `fetchCharge` — the ONLY source of money facts (D5), run OUTSIDE every
 *    transaction and row lock. Outage → clean 503 with ZERO writes (nothing
 *    to roll back; the provider redelivers). Unknown charge → recorded as
 *    reconciliation in a tiny follow-up transaction.
 *
 * Phase 2 — one short transaction:
 * 3. inbox claim `ON CONFLICT DO NOTHING` (replay guard, rolled back with a
 *    failed attempt so the provider's retry stays possible);
 * 4. intent lock (serialises concurrent deliveries for one charge);
 * 5. correlation: amount string-equality, BRL, external reference — a
 *    mismatch flags intent + inbox and changes no invoice/payment state;
 * 6. event-type gate: unknown types are recorded and ignored;
 * 7. D6 adjustment sync (refund/dispute facts, invoice locked only when a
 *    write is needed — serialises with the routing guard read);
 * 8. classification switch: state comes only from the re-read; the single
 *    invoice-Funded write lives here and only on `paid` + fundable +
 *    fundsAvailable; conflicting or uncertain observations become
 *    `reconciliation_required`, never a silent wrong write;
 * 9. inbox outcome recorded, commit, 200.
 */
export type WebhookOutcome =
  | "duplicate"
  | "processed"
  | "ignored"
  | "reconciliation_required"
  /** Temporarily uncorrelatable — re-claimable by the same event id (012). */
  | "deferred";

export interface WebhookResult {
  outcome: WebhookOutcome;
  eventId: string;
  providerPaymentId: string;
}

/** `SELECT *` shape of one locked payment_intents row. */
export interface PaymentIntentRow {
  id: string;
  business_id: string;
  invoice_id: string;
  provider: string;
  /** Nullable column; the webhook lock path only ever returns a claimed row. */
  provider_payment_id: string | null;
  external_reference: string;
  /** bigint → string through node-pg. */
  amount_minor: string;
  status: string;
  provider_status: string | null;
  paid_at: Date | string | null;
}

const TERMINAL = new Set(["expired", "failed", "cancelled"]);
const MONEY = new Set(["refunded", "partially_refunded", "disputed"]);

/**
 * Where an authoritative adjustment observation came from. Exactly one
 * source: a genuine webhook event id (inbox FK) or a deterministic recovery
 * observation id (migration 013) — never a fabricated event id.
 */
export type AdjustmentObservation =
  | { source: "webhook_event"; eventId: string }
  | { source: "intent_recovery"; observationId: string };

/**
 * Deterministic identity for a charge-recovery observation: the same intent
 * observing the same refund/dispute state always maps to the same id (the
 * adjustment insert is idempotent per observation), while any changed state
 * (a refund grew, a dispute resolved) hashes differently and appends a new
 * row — thread history is preserved, never rewritten.
 */
export function recoveryObservationId(
  intentId: string,
  charge: Pick<AuthoritativeCharge, "refunds" | "disputes">,
): string {
  const facts = [
    ...charge.refunds.map(
      (refund) => `refund:${refund.id}:${refund.status}:${refund.amountMinor}`,
    ),
    ...charge.disputes.map(
      (dispute) => `dispute:${dispute.id}:${dispute.status}`,
    ),
  ]
    .sort()
    .join("|");
  const hash = createHash("sha256")
    .update(`${intentId}|${facts}`)
    .digest("hex")
    .slice(0, 32);
  return `recovery:${intentId}:${hash}`;
}

interface WebhookWorkArgs {
  provider: string;
  observation: AdjustmentObservation;
  providerPaymentId: string;
  intent: PaymentIntentRow;
  charge: AuthoritativeCharge;
}

/**
 * Fail-closed gate chain (mode → registry → configuration → webhook
 * capability), runnable BEFORE the request body is read so a disabled or
 * misconfigured deployment never consumes unauthenticated bytes.
 * `processProviderWebhook` repeats it as defence in depth.
 * Returns the resolved adapter with its verifier attached.
 */
export function preauthorizeWebhook(provider: string): {
  adapter: PixProviderAdapter;
  verify: NonNullable<PixProviderAdapter["verifyWebhook"]>;
} {
  if (paymentsMode() !== "sandbox")
    throw new ApiError(409, "WEBHOOKS_DISABLED");
  if (!isRegisteredAdapter(provider)) throw new ApiError(404, "NOT_FOUND");
  const adapter = resolvePixAdapter(); // ProviderConfigError → 503
  if (adapter.id !== provider) throw new ProviderConfigError();
  const verify = adapter.verifyWebhook;
  if (!verify) throw new ApiError(404, "NOT_FOUND");
  return { adapter, verify };
}

export async function processProviderWebhook(
  provider: string,
  rawBody: Uint8Array,
  headers: Headers,
): Promise<WebhookResult> {
  // Fail-closed gate order; nothing before verification writes anything.
  const { adapter, verify } = preauthorizeWebhook(provider);
  const event = verify.call(adapter, rawBody, headers); // 401 / 400
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(rawBody).toString("utf8"));
  } catch {
    throw new WebhookPayloadError();
  }
  return processVerifiedEvent(provider, adapter, event, payload);
}

/**
 * Operator-controlled recovery of ONE `deferred` inbox row (D8: an
 * authenticated operator acts; there is no background scheduler). The row's
 * payload was signature-verified on first receipt and is append-only, so
 * the persisted event identity is reused verbatim; the authoritative charge
 * is re-fetched OUTSIDE every transaction, and the normal claim → lock →
 * correlate → adjust → classify pipeline runs unchanged — including the
 * atomic deferred re-claim, so a concurrent provider redelivery of the
 * same event id can never process or fund it twice.
 *
 * `expectedBusinessId` scopes the operator to their own tenant: an event
 * whose charge already belongs to another business's intent is invisible
 * (404). Terminal outcomes (`processed`, `ignored`,
 * `reconciliation_required`) are never reprocessed (409).
 */
export async function recoverDeferredWebhook(
  provider: string,
  eventId: string,
  expectedBusinessId: string,
): Promise<WebhookResult> {
  const { adapter } = preauthorizeWebhook(provider);
  const rows = await transaction((db) =>
    repository.findWebhookEvent(db, [provider, eventId]),
  );
  const row = rows.rows[0] as
    | {
        event_id: string;
        event_type: string;
        provider_payment_id: string | null;
        payload: unknown;
        outcome: string | null;
      }
    | undefined;
  if (!row) throw new ApiError(404, "NOT_FOUND");
  if (row.outcome !== "deferred") throw new ApiError(409, "EVENT_NOT_DEFERRED");
  // Identity comes from the PERSISTED normalized columns the adapter
  // produced at first receipt (migration 015) — never from re-parsing raw
  // payload JSON with provider-specific field names. The raw payload is
  // carried through unchanged as the verified immutable body.
  if (!row.provider_payment_id) throw new ApiError(404, "NOT_FOUND");
  const payload =
    typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload;
  // Fail-closed tenant scoping BEFORE any provider read: if the event's
  // charge has no completed intent association yet (Phase C has not run),
  // or that association belongs to another business, this operator may not
  // recover it — no fetch, no processing, inbox untouched.
  const intentRows = await transaction((db) =>
    repository.findPaymentIntentByProviderPayment(db, [
      provider,
      row.provider_payment_id as string,
    ]),
  );
  if (!intentRows.rowCount) throw new ApiError(404, "NOT_FOUND");
  if (
    (intentRows.rows[0] as { business_id: string }).business_id !==
    expectedBusinessId
  )
    throw new ApiError(404, "NOT_FOUND");
  return processVerifiedEvent(
    provider,
    adapter,
    {
      eventId: row.event_id,
      providerPaymentId: row.provider_payment_id,
      eventType: row.event_type,
    },
    payload,
    { expectedBusinessId },
  );
}

/**
 * Shared pipeline for a verified event identity (fresh delivery or operator
 * recovery of the persisted deferred payload).
 *
 * Phase 1 (§5.9): the authoritative re-read runs BEFORE any transaction
 * opens, so no row lock or inbox claim is ever held across a provider
 * call. Outage → clean 503 with zero writes; an unknown charge is
 * recorded as reconciliation in the tiny claim transaction below.
 */
export async function processVerifiedEvent(
  provider: string,
  adapter: PixProviderAdapter,
  event: { eventId: string; providerPaymentId: string; eventType: string },
  payload: unknown,
  options?: {
    /**
     * Operator recovery only: the tenant this recovery is authorised for.
     * When set, the LOCKED intent inside the processing transaction must
     * belong to this business — the check is an invariant of the
     * transaction (throwing rolls the deferred re-claim back, leaving the
     * inbox outcome untouched), not an advisory pre-check. The public
     * provider webhook path passes no tenant context and is unchanged.
     */
    expectedBusinessId?: string;
  },
): Promise<WebhookResult> {
  const identity = {
    eventId: event.eventId,
    providerPaymentId: event.providerPaymentId,
  };

  let charge: AuthoritativeCharge;
  try {
    charge = await adapter.fetchCharge(event.providerPaymentId);
  } catch (error) {
    if (!(error instanceof ChargeNotFoundError)) throw error;
    return transaction(async (db) => {
      const claimed = await repository.insertWebhookEvent(db, [
        provider,
        event.eventId,
        event.eventType,
        JSON.stringify(payload),
        event.providerPaymentId,
      ]);
      if (!claimed.rowCount) return { outcome: "duplicate", ...identity };
      await repository.markWebhookProcessed(db, [
        provider,
        event.eventId,
        "reconciliation_required",
      ]);
      return { outcome: "reconciliation_required", ...identity };
    });
  }

  // Phase 2: one short transaction — claim → lock → correlate → apply.
  return transaction(async (db) => {
    // 3. Durable replay guard, claimed inside this transaction. For a
    //    deferred row this is the ATOMIC re-claim (012): exactly one of a
    //    concurrent provider redelivery / operator recovery wins — and
    //    only when the incoming NORMALIZED identity (event_type +
    //    provider_payment_id) matches the persisted one. A conflicting
    //    delivery (same event id, different payment or event type) gets
    //    rowCount 0 → `duplicate` no-op here, before lock/correlation/
    //    adjustment/funding, leaving the original deferred row intact.
    const claimed = await repository.insertWebhookEvent(db, [
      provider,
      event.eventId,
      event.eventType,
      JSON.stringify(payload),
      event.providerPaymentId,
    ]);
    if (!claimed.rowCount) return { outcome: "duplicate", ...identity };

    // (facts were fetched in phase 1; at most one fetch old — drift
    //    between fetch and commit is bounded by the intent lock below and
    //    surfaces as reconciliation, never as a silent wrong write.

    // 4. Lock the intent; serialises same-charge deliveries.
    const intentRows = await repository.lockPaymentIntent(db, [
      provider,
      event.providerPaymentId,
    ]);
    // Operator recovery invariant: the LOCKED intent must belong to the
    // caller's business BEFORE correlation, adjustment insertion or
    // funding. Throwing rolls back this transaction — including the
    // deferred re-claim above — so a missing or mismatched association
    // never changes the webhook inbox outcome.
    if (
      options?.expectedBusinessId !== undefined &&
      (!intentRows.rowCount ||
        (intentRows.rows[0] as PaymentIntentRow).business_id !==
          options.expectedBusinessId)
    )
      throw new ApiError(404, "NOT_FOUND");
    if (!intentRows.rowCount) {
      // The charge exists (phase 1 fetched it) but Phase C has not
      // persisted provider_payment_id yet — TEMPORARILY uncorrelatable.
      // Record `deferred`: the same event id may re-claim this row once
      // recovery completes the intent; terminal outcomes never do. The
      // ROUTE answers such a claim with a retryable 503 (never a 200), so
      // a real provider keeps redelivering; operators recover it through
      // the authenticated D8 endpoint when the provider does not.
      await repository.markWebhookProcessed(db, [
        provider,
        event.eventId,
        "deferred",
      ]);
      return { outcome: "deferred", ...identity };
    }
    const intent = intentRows.rows[0] as PaymentIntentRow;

    // 5. Correlation (D5): the re-read must agree with our own intent row —
    //    amount, currency, and the external reference minted at creation.
    //    Mismatch → intent + inbox reconciliation, no invoice/payment write.
    if (!chargeMatchesIntent(intent, charge, event.providerPaymentId)) {
      await repository.updatePaymentIntentStatus(db, [
        intent.id,
        "reconciliation_required",
        charge.providerStatus,
        intent.paid_at,
      ]);
      await repository.markWebhookProcessed(db, [
        provider,
        event.eventId,
        "reconciliation_required",
      ]);
      return { outcome: "reconciliation_required", ...identity };
    }

    // 6. Event-type gate AFTER correlation: unknown types are recorded and
    //    ignored — never 500, never a retry storm, never a state change.
    const knownTypes = adapter.knownWebhookEventTypes;
    if (knownTypes && !knownTypes.includes(event.eventType)) {
      await repository.markWebhookProcessed(db, [
        provider,
        event.eventId,
        "ignored",
      ]);
      return { outcome: "ignored", ...identity };
    }

    // 7+8. D6 adjustment sync BEFORE classification (D5/D6) — the one
    //    authoritative-observation pipeline, shared with charge recovery.
    const outcome = await applyAuthoritativeObservation(db, {
      provider,
      providerPaymentId: event.providerPaymentId,
      intent,
      charge,
      observation: { source: "webhook_event", eventId: event.eventId },
    });

    // 9. Record the outcome on the claim, then commit (§5.3 steps 8–9).
    await repository.markWebhookProcessed(db, [
      provider,
      event.eventId,
      outcome,
    ]);
    return { outcome, ...identity };
  });
}

/**
 * Apply one authoritative charge observation: D6 adjustment synchronisation
 * FIRST (refund/dispute rows + provider-attributed mirrors under the
 * invoice lock), then the classification/funding switch. Charge recovery
 * and webhook processing both go through this function, so no path can
 * fund without first persisting the adjustment ledger the D6 routing
 * guard reads.
 */
export async function applyAuthoritativeObservation(
  db: PoolClient,
  args: WebhookWorkArgs,
): Promise<"processed" | "reconciliation_required"> {
  const sync = await syncAdjustments(db, args);
  if (sync === "reconciliation_required") return "reconciliation_required";
  return classifyAndApply(db, {
    provider: args.provider,
    providerPaymentId: args.providerPaymentId,
    intent: args.intent,
    charge: args.charge,
  });
}

/**
 * Write refund/dispute adjustment rows from authoritative facts (D6). One
 * row per provider-side adjustment identity per observing event: refund and
 * dispute objects each carry their OWN provider reference, so successive
 * observations (a refund growing, a dispute reopened) append instead of
 * colliding, and multiple disputes on one payment stay independent threads.
 * The invoice row is locked FOR UPDATE before any write, so the routing
 * guard (which reads under the same lock) serialises correctly.
 *
 * Audit: the adjustment ledger + webhook inbox are the authoritative
 * records; each row actually inserted is additionally mirrored into
 * `payment_events` with a provider actor (D3) in the SAME transaction, so
 * the business activity history shows refunds/disputes (previous/new state
 * are the unchanged invoice state — adjustments never move invoices).
 * Returns `reconciliation_required` only for the defensive missing-invoice
 * case; inserts are idempotent per (provider, reference, kind, event), and
 * the mirror event follows the row only on a real insert.
 */
async function syncAdjustments(
  db: PoolClient,
  args: Pick<WebhookWorkArgs, "provider" | "observation" | "intent" | "charge">,
): Promise<void | "reconciliation_required"> {
  const { provider, observation, intent, charge } = args;
  const providerEventId =
    observation.source === "webhook_event" ? observation.eventId : null;
  const providerObservationId =
    observation.source === "intent_recovery" ? observation.observationId : null;
  if (!charge.refunds.length && !charge.disputes.length) return;
  const invoiceRows = await repository.findInvoice(
    db,
    intent.business_id,
    intent.invoice_id,
    true,
  );
  if (!invoiceRows.rowCount) return "reconciliation_required";
  const invoice = invoiceRows.rows[0].data as Invoice;
  const paymentRows = await repository.findPaymentIdForInvoice(db, [
    intent.business_id,
    intent.invoice_id,
  ]);
  const paymentId = paymentRows.rows[0]?.id ?? null;
  const record = async (
    kind: "refund" | "dispute",
    status: string,
    amountMinor: string,
    reference: string,
  ) => {
    const adjustmentId = randomUUID();
    const inserted = await repository.insertPaymentAdjustment(db, [
      adjustmentId,
      intent.business_id,
      intent.invoice_id,
      intent.id,
      paymentId,
      provider,
      kind,
      status,
      amountMinor,
      reference,
      providerEventId,
      providerObservationId,
    ]);
    if (!inserted.rowCount) return; // replayed observation: row + event both once
    // Provider-attributed activity mirror (D3): actor is the provider, the
    // correlation is the adjustment row, and the invoice state is unchanged.
    await repository.appendEvent(
      db,
      [
        randomUUID(),
        intent.business_id,
        intent.invoice_id,
        null,
        adjustmentId,
        `payment.${kind}`,
        JSON.stringify({
          status: invoice.status,
          provider,
          providerReference: reference,
          adjustmentStatus: status,
          amountMinor,
          ...(providerEventId !== null
            ? { providerEventId }
            : { providerObservationId }),
        }),
        invoice.status,
        invoice.status,
      ],
      { kind: "provider", ref: `provider:${provider}` },
    );
  };
  for (const refund of charge.refunds)
    await record(
      "refund",
      refund.status,
      refund.amountMinor,
      refund.id,
    );
  for (const dispute of charge.disputes)
    await record("dispute", dispute.status, String(intent.amount_minor), dispute.id);
}

/**
 * Apply the classification switch. Forward-only intent transitions, invoice
 * untouched outside the single funding write, and reconciliation whenever
 * facts contradict local state. `reconciliation_required` is sticky: once an
 * intent carries it, only an operator (D8) clears it — automation records
 * outcomes and changes nothing.
 */
/**
 * Correlation predicate (D5): an authoritative charge observation may only
 * drive local state when it agrees with our own intent row — amount string
 * equality, BRL, and the external reference minted at creation (which must
 * itself be the tenant-scoped `<business>:<invoice>` form). Shared by the
 * webhook path and by Phase C recovery of an authoritative re-read, so both
 * apply the identical fail-closed check.
 */
export function chargeMatchesIntent(
  intent: Pick<
    PaymentIntentRow,
    | "business_id"
    | "invoice_id"
    | "external_reference"
    | "amount_minor"
    | "provider_payment_id"
  >,
  charge: AuthoritativeCharge,
  expectedProviderPaymentId: string,
): boolean {
  const expectedReference = `${intent.business_id}:${intent.invoice_id}`;
  return (
    // Provider payment identity first (D5): the authoritative re-read must
    // echo the id we asked for AND the locked intent's persisted id must
    // be that same id — an adapter returning a different charge identity
    // can never drive correlation, adjustments or funding.
    charge.providerPaymentId === expectedProviderPaymentId &&
    intent.provider_payment_id === expectedProviderPaymentId &&
    charge.amountMinor === String(intent.amount_minor) &&
    charge.currency === "BRL" &&
    charge.externalReference === intent.external_reference &&
    intent.external_reference === expectedReference
  );
}

export async function classifyAndApply(
  db: PoolClient,
  args: Omit<WebhookWorkArgs, "observation">,
): Promise<"processed" | "reconciliation_required"> {
  const { provider, providerPaymentId, intent, charge } = args;
  const cls = charge.classification;

  if (intent.status === "reconciliation_required")
    return "reconciliation_required";

  if (
    cls.normalized === "paid" &&
    cls.fundable &&
    cls.fundsAvailable &&
    !cls.moneyMovementRisk
  ) {
    // Idempotent: an already-paid intent never funds twice.
    if (intent.status === "paid") return "processed";
    // D4: a terminal intent never funds, even if the provider now says paid.
    if (TERMINAL.has(intent.status)) return "reconciliation_required";
    const invoiceRows = await repository.findInvoice(
      db,
      intent.business_id,
      intent.invoice_id,
      true,
    );
    if (!invoiceRows.rowCount) return "reconciliation_required";
    const invoice = invoiceRows.rows[0].data as Invoice;
    if (invoice.status === "Pending payment") {
      const blocking = await repository.findBlockingAdjustment(db, [
        intent.business_id,
        intent.invoice_id,
      ]);
      // Charge says paid but an adjustment says money is back or disputed —
      // contradictory facts: reconcile, do not fund.
      if (blocking.rowCount) return "reconciliation_required";
      return fundInvoice(db, { provider, providerPaymentId, intent, charge, invoice });
    }
    if (invoice.status === "Draft" || invoice.status === "Failed")
      return "reconciliation_required";
    // Funded / Routing / Settlement: recovery from a money state (a resolved
    // dispute returns the charge to paid) — update the intent only; the
    // payment row and invoice state are never written a second time.
    if (MONEY.has(intent.status)) {
      await repository.updatePaymentIntentStatus(db, [
        intent.id,
        "paid",
        charge.providerStatus,
        charge.paidAt ?? new Date().toISOString(),
      ]);
      return "processed";
    }
    // Invoice past funding while the intent never reached paid: a double
    // money situation (e.g. simulation funding alongside a live charge).
    return "reconciliation_required";
  }

  if (cls.normalized === "paid") {
    // Paid but not (yet) fundable — e.g. an adapter's two-step vocabulary.
    // Record nothing and wait for the funds-available event (D5).
    return "processed";
  }

  if (cls.normalized === "funds_pending") {
    // D5: early confirmation is recorded on the intent only; never fund.
    if (intent.status === "pending")
      await repository.updatePaymentIntentStatus(db, [
        intent.id,
        "funds_pending",
        charge.providerStatus,
        null,
      ]);
    return "processed";
  }

  if (MONEY.has(cls.normalized)) {
    // D6: adjustments were already synced; record the money state on the
    // intent and never touch invoice state. The invoice lock is taken first
    // so the routing guard (which reads adjustment + intent state under the
    // same lock) can never select a route concurrently with this write.
    if (intent.status === cls.normalized) return "processed";
    if (TERMINAL.has(intent.status)) return "reconciliation_required";
    const invoiceRows = await repository.findInvoice(
      db,
      intent.business_id,
      intent.invoice_id,
      true,
    );
    if (!invoiceRows.rowCount) return "reconciliation_required";
    await repository.updatePaymentIntentStatus(db, [
      intent.id,
      cls.normalized,
      charge.providerStatus,
      intent.paid_at,
    ]);
    return "processed";
  }

  if (TERMINAL.has(cls.normalized)) {
    // D4: the intent dies; the invoice stays untouched, so a replacement
    // charge remains possible (the live index excludes terminal intents).
    if (intent.status === cls.normalized) return "processed";
    if (intent.status === "pending" || intent.status === "funds_pending") {
      await repository.updatePaymentIntentStatus(db, [
        intent.id,
        cls.normalized,
        charge.providerStatus,
        null,
      ]);
      return "processed";
    }
    // A paid or money-state intent contradicting a terminal re-read needs an
    // operator: the money may have moved on an intent we already closed.
    return "reconciliation_required";
  }

  if (cls.normalized === "unknown") {
    await repository.updatePaymentIntentStatus(db, [
      intent.id,
      "reconciliation_required",
      charge.providerStatus,
      intent.paid_at,
    ]);
    return "reconciliation_required";
  }

  // "pending": the charge is still open — nothing to do.
  return "processed";
}

/**
 * The single write that sets `invoices.status='Funded'` for a provider-backed
 * invoice (§5.5). Caller holds the invoice FOR UPDATE lock and has already
 * verified status, guard, and correlation.
 */
async function fundInvoice(
  db: PoolClient,
  args: Omit<WebhookWorkArgs, "observation"> & { invoice: Invoice },
): Promise<"processed"> {
  const { provider, providerPaymentId, intent, charge, invoice } = args;
  const paymentId = randomUUID();
  const receivedAt = charge.paidAt ?? new Date().toISOString();
  await repository.insertProviderPayment(db, [
    paymentId,
    intent.business_id,
    intent.invoice_id,
    provider,
    providerPaymentId,
    String(intent.amount_minor),
    receivedAt,
  ]);
  invoice.payment = {
    invoiceId: intent.invoice_id,
    currency: "BRL",
    amount: invoice.amount,
    simulated: false,
    provider,
    receivedAt,
  };
  invoice.status = "Funded";
  await repository.saveInvoiceState(db, [
    intent.business_id,
    intent.invoice_id,
    "Funded",
    JSON.stringify(invoice),
  ]);
  // Provider-originated funding event (D3): actor_kind='provider', actor_id
  // NULL, ref names the provider — never a fake human row.
  await repository.appendEvent(
    db,
    [
      randomUUID(),
      intent.business_id,
      intent.invoice_id,
      null,
      paymentId,
      "invoice.Funded",
      JSON.stringify({
        status: "Funded",
        fundingMinor: invoice.fundingMinor,
        provider,
        providerPaymentId,
        simulated: false,
      }),
      "Pending payment",
      "Funded",
    ],
    { kind: "provider", ref: `provider:${provider}` },
  );
  await repository.updatePaymentIntentStatus(db, [
    intent.id,
    "paid",
    charge.providerStatus,
    receivedAt,
  ]);
  return "processed";
}
