-- Phase 3A.2 review correction: an explicit, auditable OBSERVATION identity
-- for payment_adjustments that is NOT a webhook delivery.
--
-- The webhook path observes refund/dispute facts from a genuine inbox event
-- and records it in `provider_event_id` (FK → provider_webhook_events).
-- Charge recovery in `createChargeIntent` observes the SAME authoritative
-- facts through `findChargeByIdempotencyKey` — there is no genuine webhook
-- event for that read, and fabricating an event id would violate the
-- composite FK and lie about provenance. Such observations now carry
-- `provider_observation_id` instead: a deterministic identity of the form
-- `recovery:<intent-id>:<state-hash>` — same intent + same observed state
-- always maps to the same identity (replay protection), any changed state
-- appends a new observation (thread history preserved).
--
-- Exactly one of the two identities is set (CHECK), the webhook-event FK is
-- unchanged, and the replay uniqueness becomes
-- UNIQUE NULLS NOT DISTINCT (provider, provider_reference, kind,
-- provider_event_id, provider_observation_id) — for event-sourced rows this
-- is EXACTLY the previous unique key (observation is always NULL), and for
-- recovery-sourced rows it gives the same at-most-once guarantee per
-- observation identity. Forward-only: no row is rewritten (existing rows
-- keep provider_event_id and gain observation NULL, satisfying the CHECK).

ALTER TABLE payment_adjustments
  ALTER COLUMN provider_event_id DROP NOT NULL;

ALTER TABLE payment_adjustments
  ADD COLUMN provider_observation_id text;

ALTER TABLE payment_adjustments
  ADD CONSTRAINT payment_adjustments_observation_source_check CHECK (
    (provider_event_id IS NOT NULL AND provider_observation_id IS NULL)
    OR (provider_event_id IS NULL AND provider_observation_id IS NOT NULL)
  );

ALTER TABLE payment_adjustments
  DROP CONSTRAINT payment_adjustments_provider_provider_reference_kind_provid_key;

ALTER TABLE payment_adjustments
  ADD CONSTRAINT payment_adjustments_observation_unique
  UNIQUE NULLS NOT DISTINCT (
    provider, provider_reference, kind, provider_event_id, provider_observation_id
  );
