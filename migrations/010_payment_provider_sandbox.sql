-- Phase 3A.1: provider-neutral Pix payment-intent persistence, webhook inbox,
-- refund/dispute adjustments, and audit attribution for non-human actors.
--
-- Design constraints honoured here (docs/PHASE3A_PIX_PROVIDER_READINESS.md,
-- Revision 2, decisions D3/D6/D10):
--   * Provider-neutral tables; provider whitelists grow only by reviewed
--     migration. Only the deterministic `fake` test adapter exists in 3A.1.
--   * Refunds/disputes are recorded SEPARATELY from invoice and payment
--     history: `payments` rows stay immutable Confirmed records and
--     `invoices.status` is never reversed by this migration's consumers.
--   * `payment_events` gains an actor model so webhook/system events never
--     require a fake human user (P2/D3).
--   * Forward-only: no table removal, no bulk deletion, no row rewrites of
--     existing audit data. Existing payment_events rows default to
--     actor_kind='user' and keep their NOT NULL actor_id (the column only
--     becomes nullable).

-- ---------------------------------------------------------------------------
-- 1) Widen payments.provider for provider-backed funding rows.
--    payments.status deliberately stays CHECK (='Confirmed'): refund/dispute
--    state lives in payment_adjustments (P3), so payments rows remain the
--    immutable original funding record (no UPDATE grant exists anyway).
--    The composite key exists so payment_adjustments can bind a payment to
--    its EXACT tenant and invoice (FK target; invoice_id is already unique,
--    so no duplicate row can satisfy this constraint).
-- ---------------------------------------------------------------------------
ALTER TABLE payments DROP CONSTRAINT payments_provider_check;
ALTER TABLE payments ADD CONSTRAINT payments_provider_check
  CHECK (provider IN ('simulation', 'fake'));
ALTER TABLE payments
  ADD CONSTRAINT payments_tenant_invoice_key UNIQUE (business_id, invoice_id, id);

-- ---------------------------------------------------------------------------
-- 2) Audit actor model (D3/P2).
--    user    -> actor_id references users, actor_ref IS NULL
--    system  -> actor_id IS NULL, actor_ref like 'system:...'
--    provider-> actor_id IS NULL, actor_ref like 'provider:...'
--    The append-only trigger on payment_events is untouched: adding columns
--    and constraints is DDL and fires no row trigger; no backfill UPDATE is
--    needed because the DEFAULT fills new columns without a rewrite.
-- ---------------------------------------------------------------------------
ALTER TABLE payment_events
  ADD COLUMN actor_kind text NOT NULL DEFAULT 'user',
  ADD COLUMN actor_ref text;
ALTER TABLE payment_events ALTER COLUMN actor_id DROP NOT NULL;
ALTER TABLE payment_events
  ADD CONSTRAINT event_actor_kind_valid
    CHECK (actor_kind IN ('user', 'system', 'provider'));
ALTER TABLE payment_events
  ADD CONSTRAINT event_actor_combination_valid CHECK (
    (actor_kind = 'user'
      AND actor_id IS NOT NULL AND actor_ref IS NULL)
    OR (actor_kind = 'system'
      AND actor_id IS NULL
      AND actor_ref IS NOT NULL AND actor_ref LIKE 'system:%')
    OR (actor_kind = 'provider'
      AND actor_id IS NULL
      AND actor_ref IS NOT NULL AND actor_ref LIKE 'provider:%')
  );

-- ---------------------------------------------------------------------------
-- 3) payment_intents: the provider-neutral charge lifecycle (D10).
--    `provider` is whitelisted to the adapters that exist in this migration;
--    a future reviewed migration widens the list when an adapter lands.
--    The partial unique index enforces at most one LIVE intent per invoice
--    while allowing a replacement intent after an expired/failed one (D4).
-- ---------------------------------------------------------------------------
CREATE TABLE payment_intents (
  id uuid PRIMARY KEY,
  business_id uuid NOT NULL REFERENCES businesses,
  invoice_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('fake')),
  provider_payment_id text NOT NULL,
  external_reference text NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  funding_currency text NOT NULL DEFAULT 'BRL' CHECK (funding_currency = 'BRL'),
  status text NOT NULL CHECK (status IN (
    'pending', 'funds_pending', 'paid', 'expired', 'failed', 'cancelled',
    'refunded', 'partially_refunded', 'disputed', 'reconciliation_required'
  )),
  provider_status text,
  qr_payload text NOT NULL,
  provider_expires_at timestamptz,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_payment_id),
  -- FK target for payment_adjustments: binds provider AND tenant AND invoice
  -- AND intent identity in one key, so an adjustment can never reference an
  -- intent that belongs to another provider, business or invoice.
  UNIQUE (provider, business_id, invoice_id, id),
  FOREIGN KEY (business_id, invoice_id) REFERENCES invoices(business_id, id)
);
CREATE UNIQUE INDEX payment_intent_live
  ON payment_intents (business_id, invoice_id)
  WHERE status IN ('pending', 'funds_pending', 'paid');
CREATE INDEX payment_intent_invoice
  ON payment_intents (business_id, invoice_id, created_at DESC);
CREATE TRIGGER payment_intents_updated BEFORE UPDATE ON payment_intents
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- ---------------------------------------------------------------------------
-- 4) provider_webhook_events: durable replay-protection inbox (D10).
--    PRIMARY KEY (provider, event_id) is the replay guard: the handler
--    inserts with ON CONFLICT DO NOTHING inside the same transaction as its
--    processing, so a duplicate delivery is a no-op and a failed processing
--    attempt rolls the claim back and stays retryable.
--    payload is immutable to the application identity: the privilege matrix
--    grants UPDATE only on (processed_at, outcome).
-- ---------------------------------------------------------------------------
CREATE TABLE provider_webhook_events (
  provider text NOT NULL CHECK (provider IN ('fake')),
  event_id text NOT NULL,
  event_type text,
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  outcome text CHECK (outcome IS NULL OR outcome IN (
    'processed', 'ignored', 'reconciliation_required'
  )),
  PRIMARY KEY (provider, event_id)
);
-- Inbox immutability: the payload/event identity columns can never change,
-- while `processed_at`/`outcome` remain updatable maintenance columns (the
-- application holds column-scoped UPDATE on exactly those two). This mirrors
-- the `payment_events` append-only pattern without blocking step 8 of the
-- webhook flow (docs/PHASE3A_PIX_PROVIDER_READINESS.md §5.3).
CREATE FUNCTION deny_webhook_payload_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE'
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.event_id IS DISTINCT FROM OLD.event_id
     OR NEW.event_type IS DISTINCT FROM OLD.event_type
     OR NEW.payload IS DISTINCT FROM OLD.payload
     OR NEW.received_at IS DISTINCT FROM OLD.received_at THEN
    RAISE EXCEPTION 'Webhook events are append only';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER immutable_webhook_events BEFORE UPDATE OR DELETE
  ON provider_webhook_events FOR EACH ROW
  EXECUTE FUNCTION deny_webhook_payload_mutation();

-- ---------------------------------------------------------------------------
-- 5) payment_adjustments: refund/dispute facts, separate from invoice state
--    (D6/P3). Append-only: every observed state of an adjustment is its own
--    immutable row. The adjustment ledger plus the provider_webhook_events
--    inbox are the AUTHORITATIVE refund/dispute records; the webhook handler
--    additionally mirrors each inserted row into `payment_events` with a
--    provider actor so the business activity history shows the change.
--    `provider_reference` is the adjustment's OWN provider identity (refund
--    id / dispute id) — never the payment reference — so multiple disputes
--    against one payment are independent threads and successive refund
--    observations do not collide.
--    UNIQUE (provider, provider_reference, kind, provider_event_id) is the
--    replay guard at adjustment granularity: one delivery records each
--    adjustment observation at most once (belt-and-braces behind the inbox's
--    (provider, event_id) claim), while successive observations from
--    DIFFERENT events — a refund growing, a dispute reopened — each persist
--    as their own append-only row. The status CHECK pairs kind with the
--    statuses that kind can legally hold.
--    The routing guard reads the LATEST row per (provider, provider_reference,
--    kind) thread: a completed or pending refund, or an open dispute, blocks
--    routing; a resolved dispute stops blocking its own thread only; a
--    money-state or reconciliation intent blocks regardless of rows.
--    Tenant integrity: three composite FKs bind every reference to its exact
--    context — the intent to (provider, business, invoice), the payment to
--    (business, invoice), and the observing event to (provider, event id).
--    A NULL payment_id is legal (an adjustment can be observed before the
--    invoice funds); MATCH SIMPLE then skips the payment binding while the
--    intent/invoice/event bindings still apply.
-- ---------------------------------------------------------------------------
CREATE TABLE payment_adjustments (
  id uuid PRIMARY KEY,
  business_id uuid NOT NULL REFERENCES businesses,
  invoice_id uuid NOT NULL,
  intent_id uuid NOT NULL,
  payment_id uuid,
  provider text NOT NULL CHECK (provider IN ('fake')),
  kind text NOT NULL CHECK (kind IN ('refund', 'dispute')),
  status text NOT NULL CHECK (
    (kind = 'refund' AND status IN ('pending', 'completed', 'failed'))
    OR (kind = 'dispute' AND status IN ('open', 'resolved'))
  ),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  provider_reference text NOT NULL,
  provider_event_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT adjustment_invoice_fkey
    FOREIGN KEY (business_id, invoice_id) REFERENCES invoices(business_id, id),
  CONSTRAINT adjustment_intent_fkey
    FOREIGN KEY (provider, business_id, invoice_id, intent_id)
    REFERENCES payment_intents (provider, business_id, invoice_id, id),
  CONSTRAINT adjustment_payment_fkey
    FOREIGN KEY (business_id, invoice_id, payment_id)
    REFERENCES payments (business_id, invoice_id, id),
  CONSTRAINT adjustment_webhook_event_fkey
    FOREIGN KEY (provider, provider_event_id)
    REFERENCES provider_webhook_events (provider, event_id),
  UNIQUE (provider, provider_reference, kind, provider_event_id)
);
CREATE INDEX adjustment_invoice
  ON payment_adjustments (business_id, invoice_id, created_at DESC);
CREATE TRIGGER immutable_adjustments BEFORE UPDATE OR DELETE
  ON payment_adjustments FOR EACH ROW
  EXECUTE FUNCTION deny_event_mutation();
