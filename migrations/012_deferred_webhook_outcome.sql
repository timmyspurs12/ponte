-- Phase 3A.2 review correction: a durable RECOVERABLE webhook state.
--
-- A delivery that verifies and fetches fine but cannot yet correlate to a
-- payment intent (Phase C has not persisted provider_payment_id — the
-- intent-first window of §5.9) is recorded as 'deferred', not as a permanent
-- reconciliation. 'deferred' rows are re-claimable: the provider's genuine
-- retry with the SAME event id may reprocess the delivery once the intent
-- completes, while `processed`, `ignored` and `reconciliation_required`
-- rows stay terminal no-ops (replay protection unchanged, integrity
-- conflicts — amount/reference mismatches — remain fail-closed).
--
-- Forward-only: this only WIDENS the outcome vocabulary. No row is
-- rewritten; existing rows keep their outcomes.

ALTER TABLE provider_webhook_events
  DROP CONSTRAINT provider_webhook_events_outcome_check;
ALTER TABLE provider_webhook_events
  ADD CONSTRAINT provider_webhook_events_outcome_check CHECK (
    outcome IS NULL
    OR outcome IN (
      'processed', 'ignored', 'reconciliation_required', 'deferred'
    )
  );
