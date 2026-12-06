-- Phase 3A.2 review correction: persist the INTENDED provider expiry at the
-- actual Phase A insertion instant.
--
-- `payment_intents.created_at` is `DEFAULT now()` — the transaction-START
-- timestamp. Phase A takes locks before inserting, so `created_at + 30 min`
-- can understate the intended expiry by the length of any delay between
-- transaction start and INSERT. The general-purpose `created_at` keeps its
-- semantics; a dedicated column records the value every provider retry must
-- reuse byte-for-byte:
--
--   planned_expires_at = clock_timestamp() + interval '30 minutes'
--
-- evaluated by the INSERT itself (actual insertion time, not tx start).
-- Existing rows are backfilled with the historical `created_at + 30 min`
-- formula (identical to the previous behaviour for those rows). The column
-- is deliberately NOT app-updatable: it is written once by the INSERT and
-- never named by any application UPDATE.

ALTER TABLE payment_intents
  ADD COLUMN planned_expires_at timestamptz;

UPDATE payment_intents
SET planned_expires_at = created_at + interval '30 minutes'
WHERE planned_expires_at IS NULL;
