-- Phase 3A.2 final review: persist the ADAPTER-NORMALIZED provider payment
-- identity on the webhook inbox, independently of the raw payload shape.
--
-- `VerifiedWebhookEvent` carries the normalized `{eventId,
-- providerPaymentId, eventType}` the adapter extracted from whatever raw
-- provider JSON it understands. The inbox already persists `event_id` and
-- `event_type` as columns but left `providerPaymentId` buried inside
-- `payload` — forcing discovery and operator recovery to re-parse raw JSON
-- with the fake provider's top-level field names (an undocumented
-- provider-specific schema requirement a real adapter could not satisfy
-- for nested payloads).
--
-- Forward-only:
--   * new nullable column `provider_payment_id text`, written once at the
--     INSERT by the same statement that stores the verified raw payload;
--   * one backfill for pre-existing rows using the current fake-shaped
--     payload (local/CI rows only);
--   * the immutability trigger gains `provider_payment_id` alongside the
--     other identity columns (same function, CREATE OR REPLACE — the
--     trigger name and firing behaviour are unchanged);
--   * no grant changes: the application holds column-scoped UPDATE on
--     exactly (outcome, processed_at) and never names this column.

ALTER TABLE provider_webhook_events
  ADD COLUMN provider_payment_id text;

UPDATE provider_webhook_events
SET provider_payment_id = payload ->> 'providerPaymentId'
WHERE provider_payment_id IS NULL;

CREATE OR REPLACE FUNCTION deny_webhook_payload_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE'
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.event_id IS DISTINCT FROM OLD.event_id
     OR NEW.event_type IS DISTINCT FROM OLD.event_type
     OR NEW.provider_payment_id IS DISTINCT FROM OLD.provider_payment_id
     OR NEW.payload IS DISTINCT FROM OLD.payload
     OR NEW.received_at IS DISTINCT FROM OLD.received_at THEN
    RAISE EXCEPTION 'Webhook events are append only';
  END IF;
  RETURN NEW;
END $$;
