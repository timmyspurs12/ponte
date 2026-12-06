-- Phase 3A.2 final review: adjustment observation ordering uses the
-- ACTUAL insert instant, not the transaction-start timestamp.
--
-- `findBlockingAdjustment()` selects the latest observation per adjustment
-- thread with `ORDER BY created_at DESC, id DESC`. The column defaulted to
-- `now()` — the transaction-START time — so a transaction that started
-- earlier but inserted later could be ordered BEFORE a transaction that
-- started later and inserted first: processing order and guard order could
-- disagree under concurrency.
--
-- `clock_timestamp()` returns the real clock at each call, so the default
-- now reflects the instant the row is actually inserted — the ordering the
-- guard means to express (latest observed state). This is OUR observation
-- instant; it is deliberately NOT a provider-issued timestamp. Provider
-- adapters do not yet expose provider-side observation timestamps or
-- monotonic versions (AuthoritativeRefund/AuthoritativeDispute carry none),
-- so provider-ordered observations remain a MANDATORY provider-sandbox /
-- production-readiness gate documented in the readiness assessment — this
-- migration only removes the transaction-start skew for rows we insert.
--
-- Forward-only: one column DEFAULT change; existing rows keep their
-- historical values.

ALTER TABLE payment_adjustments
  ALTER COLUMN created_at SET DEFAULT clock_timestamp();
