import "server-only";
import { randomUUID } from "node:crypto";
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

interface WebhookWorkArgs {
  provider: string;
  eventId: string;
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

  const identity = {
    eventId: event.eventId,
    providerPaymentId: event.providerPaymentId,
  };

  // Phase 1 (§5.9): the authoritative re-read runs BEFORE any transaction
  // opens, so no row lock or inbox claim is ever held across a provider
  // call. Outage → clean 503 with zero writes; an unknown charge is
  // recorded as reconciliation in the tiny claim transaction below.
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
    // 3. Durable replay guard, claimed inside this transaction.
    const claimed = await repository.insertWebhookEvent(db, [
      provider,
      event.eventId,
      event.eventType,
      JSON.stringify(payload),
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
    if (!intentRows.rowCount) {
      // The charge exists (phase 1 fetched it) but Phase C has not
      // persisted provider_payment_id yet — TEMPORARILY uncorrelatable.
      // Record `deferred`: the same event id may re-claim this row once
      // recovery completes the intent; terminal outcomes never do.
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
    if (!chargeMatchesIntent(intent, charge)) {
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

    // 7. D6 adjustment sync BEFORE classification so the routing guard sees
    //    refund/dispute facts no matter how the status classifies.
    const sync = await syncAdjustments(db, {
      provider,
      eventId: event.eventId,
      intent,
      charge,
    });
    if (sync === "reconciliation_required") {
      await repository.markWebhookProcessed(db, [
        provider,
        event.eventId,
        "reconciliation_required",
      ]);
      return { outcome: "reconciliation_required", ...identity };
    }

    // 8. Classification switch — state driven ONLY by the re-read (D5/D6).
    const outcome = await classifyAndApply(db, {
      provider,
      providerPaymentId: event.providerPaymentId,
      intent,
      charge,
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
  args: Pick<WebhookWorkArgs, "provider" | "eventId" | "intent" | "charge">,
): Promise<void | "reconciliation_required"> {
  const { provider, eventId, intent, charge } = args;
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
      eventId,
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
          providerEventId: eventId,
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
    "business_id" | "invoice_id" | "external_reference" | "amount_minor"
  >,
  charge: AuthoritativeCharge,
): boolean {
  const expectedReference = `${intent.business_id}:${intent.invoice_id}`;
  return (
    charge.amountMinor === String(intent.amount_minor) &&
    charge.currency === "BRL" &&
    charge.externalReference === intent.external_reference &&
    intent.external_reference === expectedReference
  );
}

export async function classifyAndApply(
  db: PoolClient,
  args: Omit<WebhookWorkArgs, "eventId">,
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
  args: Omit<WebhookWorkArgs, "eventId"> & { invoice: Invoice },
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
