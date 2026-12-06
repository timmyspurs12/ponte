-- Phase 3A.2: durable intent-first charge creation (docs/PHASE3A_PIX_
-- PROVIDER_READINESS.md §5.9). Forward-only and deliberately small: it only
-- relaxes insert-time NOT NULLs that assumed a provider round-trip had
-- already happened, adds the two creation lifecycle states, and persists the
-- API idempotency key. No tenant-integrity, audit or authorization
-- constraint is weakened; uniqueness only grows.
--
--   * Phase A of charge creation inserts the intent BEFORE any provider
--     call, so `provider_payment_id` and `qr_payload` must accept NULL until
--     Phase C writes the authoritative provider result. `external_reference`
--     stays NOT NULL: it is client-derived ("<business>:<invoice>").
--   * 'creating'          — durable marker: Phase A committed, the provider
--                           outcome is not yet persisted.
--   * 'creation_unknown'  — a Phase B attempt ended ambiguously (timeout,
--                           lost response). Never blind-retried: recovery
--                           consults the provider with the stable idempotency
--                           key before any further creation attempt.
--   * The live-intent unique index now covers both creation states, so a
--     concurrent duplicate request cannot open a second charge for one
--     invoice. D4 still holds: terminal states (expired/failed/cancelled)
--     drop out so a replacement intent remains possible.
--   * `idempotency_key` stores the API-level idempotency key of the request
--     that created the intent, so a duplicate request collapses onto the
--     SAME logical intent (recovery) instead of 409-ing or minting a second
--     charge. The provider-side idempotency key is `payment_intents.id`
--     itself (§5.9), which this migration does not touch.

-- 1) Provider-generated facts arrive only in Phase C.
ALTER TABLE payment_intents ALTER COLUMN provider_payment_id DROP NOT NULL;
ALTER TABLE payment_intents ALTER COLUMN qr_payload DROP NOT NULL;

-- 2) Creation lifecycle states on the existing status CHECK.
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_status_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_status_check
  CHECK (status IN (
    'creating', 'creation_unknown',
    'pending', 'funds_pending', 'paid', 'expired', 'failed', 'cancelled',
    'refunded', 'partially_refunded', 'disputed', 'reconciliation_required'
  ));

-- 3) In-flight creation blocks a replacement intent (index swap only —
--    no row is rewritten; the predicate strictly grows).
DROP INDEX payment_intent_live;
CREATE UNIQUE INDEX payment_intent_live
  ON payment_intents (business_id, invoice_id)
  WHERE status IN ('creating', 'creation_unknown', 'pending', 'funds_pending', 'paid');

-- 4) Persist the API idempotency key so duplicate requests (same key) find
--    their own intent for recovery, while a different key still hits the
--    LIVE_INTENT_EXISTS gate. NULLs are excluded so historical rows (and
--    any intent created outside this flow) are unaffected.
ALTER TABLE payment_intents ADD COLUMN idempotency_key text;
CREATE UNIQUE INDEX payment_intent_idempotency_key
  ON payment_intents (business_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
