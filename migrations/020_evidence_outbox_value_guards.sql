-- =============================================================================
-- Migration 020: finite-domain value guards for `evidence_outbox`
-- (PR-E1.1 / audit-input hardening follow-up).
--
-- Scope is data-domain closure only. This migration adds three independently
-- named, validated CHECK constraints that exclude the values the PR-E1 digest
-- intentionally rejects (numeric NaN, infinite timestamps) from ordinary
-- writes. It activates no worker, changes no confirmation workflow, touches no
-- RPC, blockchain, wallet, signing or broadcasting surface, rewrites no
-- historical row, and expands no privilege.
--
-- Why before-019 remediation matters (see spec §4): migration 019's capture
-- trigger computes digests for both the old and new row images, so a legacy
-- row carrying NaN or an infinite timestamp cannot be corrected through the
-- ordinary audited mutation path once capture is live. The existing-data
-- preflight below therefore re-runs inside this migration and fails closed
-- with a distinct affected-row total, per-field invalid-value counts, and
-- affected ids — it never modifies data. Remediation of any such row belongs
-- to an authorized, separately reviewed data-correction procedure performed
-- before migration 019 is deployed to the target (spec §4.3).
--
-- Execution context: the migration runner runs every migration under
-- `SET LOCAL ROLE ponte_owner` (owner of `evidence_outbox` since
-- migration 003), in one transaction per batch; a RAISE here aborts the
-- batch and records nothing in `schema_migrations`.
--
-- Verification: the final catalogue block asserts that all three named
-- constraints exist on `evidence_outbox`, are CHECK constraints, are
-- `convalidated = true`, and that each catalogue definition equals the
-- intended predicate exactly — checked BEFORE any behavioural probe runs,
-- so an unexpected catalogue expression (e.g. a tautology such as `… OR
-- true` that merely contains the expected fragments) is rejected without
-- ever being executed. Only the verified expected predicate is then
-- evaluated against non-finite and finite/NULL probe rows and must reject
-- exactly the former and accept the latter. The block also asserts that
-- the pre-existing non-negative `confirmed_block_number` constraint
-- remains in place and that the preflight recheck still finds no
-- non-finite legacy row.
-- =============================================================================


-- -----------------------------------------------------------------------------
-- 1. Fail-closed existing-data preflight (read-only; runs before any DDL so an
--    unresolved legacy row produces actionable diagnostics rather than a bare
--    constraint violation, and so nothing is added on such a target).
--
--    The reported total counts DISTINCT affected rows (one row invalid in
--    several guard columns counts once); the parenthesised counts are
--    per-field invalid-value occurrences and may therefore sum to more than
--    the total.
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  v_nan       bigint := 0;
  v_conf      bigint := 0;
  v_fail      bigint := 0;
  v_total     bigint := 0;
  v_ids       text;
BEGIN
  SELECT count(*) INTO v_nan
    FROM evidence_outbox
   WHERE confirmed_block_number = 'NaN'::numeric;

  SELECT count(*) INTO v_conf
    FROM evidence_outbox
   WHERE confirmed_at IS NOT NULL AND NOT isfinite(confirmed_at);

  SELECT count(*) INTO v_fail
    FROM evidence_outbox
   WHERE last_failure_at IS NOT NULL AND NOT isfinite(last_failure_at);

  -- Distinct affected rows: a row with more than one invalid guard value is
  -- counted once here while each category above counts its own field.
  SELECT count(*) INTO v_total
    FROM evidence_outbox
   WHERE confirmed_block_number = 'NaN'::numeric
      OR (confirmed_at IS NOT NULL AND NOT isfinite(confirmed_at))
      OR (last_failure_at IS NOT NULL AND NOT isfinite(last_failure_at));

  IF v_total > 0 THEN
    SELECT string_agg(id::text, ', ' ORDER BY id) INTO v_ids
      FROM evidence_outbox
     WHERE confirmed_block_number = 'NaN'::numeric
        OR (confirmed_at IS NOT NULL AND NOT isfinite(confirmed_at))
        OR (last_failure_at IS NOT NULL AND NOT isfinite(last_failure_at));
    RAISE EXCEPTION
      'value-guard preflight: % distinct unresolved non-finite legacy row(s) on evidence_outbox (invalid field values: confirmed_block_number NaN=%, confirmed_at non-finite=%, last_failure_at non-finite=%); affected evidence_outbox.id values: %',
      v_total, v_nan, v_conf, v_fail, COALESCE(v_ids, '<none>');
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 2. The three independently named finite-domain CHECK constraints.
--
--    Each invariant stays separately diagnosable: the existing non-negative
--    CHECK on confirmed_block_number (migration 003) remains untouched and
--    independent of the new NaN exclusion. PostgreSQL orders NaN equal to
--    itself and greater than every non-NaN value, which is why the existing
--    `>= 0` predicate does not exclude it and this constraint must.
-- -----------------------------------------------------------------------------
ALTER TABLE evidence_outbox
  ADD CONSTRAINT evidence_outbox_confirmed_block_number_not_nan_check
  CHECK (confirmed_block_number IS NULL
         OR confirmed_block_number <> 'NaN'::numeric);

ALTER TABLE evidence_outbox
  ADD CONSTRAINT evidence_outbox_confirmed_at_finite_check
  CHECK (confirmed_at IS NULL OR isfinite(confirmed_at));

ALTER TABLE evidence_outbox
  ADD CONSTRAINT evidence_outbox_last_failure_at_finite_check
  CHECK (last_failure_at IS NULL OR isfinite(last_failure_at));

-- verification-begin
-- -----------------------------------------------------------------------------
-- 3. In-migration catalogue verification — fails closed on any drift between
--    this file and the live catalogue (missing, unvalidated, re-pointed,
--    tautological or otherwise altered constraint), plus a final preflight
--    recheck.
--
--    Each constraint is verified in four steps, in this order:
--      a. exactly one constraint with that name on evidence_outbox;
--      b. convalidated = true;
--      c. EXACT predicate equality FIRST — the complete catalogue
--         definition must equal the intended definition byte for byte.
--         This runs before any behavioural probe so an unexpected
--         catalogue expression is never executed: a tautology such as
--         `(...expected fragments...) OR true`, a re-pointed predicate or
--         any other drift fails here without being evaluated;
--      d. BEHAVIOURAL predicate verification — only the now-verified
--         expected predicate is executed against a non-finite probe row
--         (must be rejected), a finite probe row (must be accepted) and an
--         all-NULL probe row (must be accepted), confirming the stored
--         predicate actually enforces the restriction.
--
--    Ordering is a regression-tested invariant: definition before probe.
--
--    The block is delimited by the `verification-begin`/`verification-end`
--    markers below so the value-guard test suite can execute this exact
--    verification against deliberately tampered catalogues.
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  v_count     integer;
  v_validated boolean;
  v_def       text;
  v_bad       bigint;
  v_probe     boolean;
  v_reason    text;
BEGIN
  -- Final preflight recheck: no non-finite legacy row may remain (a clean
  -- preflight plus ADD CONSTRAINT above guarantees this; re-assert it so the
  -- verified end state is explicit).
  SELECT count(*) INTO v_bad
    FROM evidence_outbox
   WHERE confirmed_block_number = 'NaN'::numeric
      OR (confirmed_at IS NOT NULL AND NOT isfinite(confirmed_at))
      OR (last_failure_at IS NOT NULL AND NOT isfinite(last_failure_at));
  IF v_bad <> 0 THEN
    RAISE EXCEPTION
      'value-guard verification: preflight recheck still finds % non-finite legacy row(s)',
      v_bad;
  END IF;

  -- ------------------------------------------------------------------
  -- evidence_outbox_confirmed_block_number_not_nan_check
  -- ------------------------------------------------------------------
  SELECT count(*), bool_and(c.convalidated), min(pg_get_constraintdef(c.oid))
    INTO v_count, v_validated, v_def
    FROM pg_constraint c
   WHERE c.conrelid = 'evidence_outbox'::regclass
     AND c.contype = 'c'
     AND c.conname = 'evidence_outbox_confirmed_block_number_not_nan_check';
  IF v_count <> 1 THEN
    RAISE EXCEPTION
      'value-guard verification: evidence_outbox_confirmed_block_number_not_nan_check missing (found %)',
      v_count;
  END IF;
  IF NOT v_validated THEN
    RAISE EXCEPTION
      'value-guard verification: evidence_outbox_confirmed_block_number_not_nan_check is not validated';
  END IF;
  IF v_def <> 'CHECK (((confirmed_block_number IS NULL) OR (confirmed_block_number <> ''NaN''::numeric)))' THEN
    RAISE EXCEPTION
      'value-guard verification: evidence_outbox_confirmed_block_number_not_nan_check has an unexpected definition: %',
      v_def;
  END IF;
  v_reason := NULL;
  BEGIN
    EXECUTE format(
      'SELECT (%s) FROM (SELECT ''NaN''::numeric AS confirmed_block_number, ''infinity''::timestamptz AS confirmed_at, ''-infinity''::timestamptz AS last_failure_at) AS vg_probe',
      regexp_replace(v_def, '^CHECK\s+', '')) INTO v_probe;
    IF v_probe IS DISTINCT FROM false THEN
      v_reason := 'accepts a non-finite probe value — the predicate does not enforce the NaN restriction';
    END IF;
    EXECUTE format(
      'SELECT (%s) FROM (SELECT 42::numeric AS confirmed_block_number, ''2026-01-01T00:00:00Z''::timestamptz AS confirmed_at, ''2026-01-01T00:00:00Z''::timestamptz AS last_failure_at) AS vg_probe',
      regexp_replace(v_def, '^CHECK\s+', '')) INTO v_probe;
    IF v_probe IS DISTINCT FROM true THEN
      v_reason := 'rejects a finite probe value — the predicate over-restricts valid rows';
    END IF;
    EXECUTE format(
      'SELECT (%s) FROM (SELECT NULL::numeric AS confirmed_block_number, NULL::timestamptz AS confirmed_at, NULL::timestamptz AS last_failure_at) AS vg_probe',
      regexp_replace(v_def, '^CHECK\s+', '')) INTO v_probe;
    IF v_probe IS DISTINCT FROM true THEN
      v_reason := 'rejects an all-NULL probe row — the predicate over-restricts NULL rows';
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION
      'value-guard verification: evidence_outbox_confirmed_block_number_not_nan_check predicate could not be evaluated against the probe row: %',
      SQLERRM;
  END;
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION
      'value-guard verification: evidence_outbox_confirmed_block_number_not_nan_check % (definition: %)',
      v_reason, v_def;
  END IF;

  -- ------------------------------------------------------------------
  -- evidence_outbox_confirmed_at_finite_check
  -- ------------------------------------------------------------------
  SELECT count(*), bool_and(c.convalidated), min(pg_get_constraintdef(c.oid))
    INTO v_count, v_validated, v_def
    FROM pg_constraint c
   WHERE c.conrelid = 'evidence_outbox'::regclass
     AND c.contype = 'c'
     AND c.conname = 'evidence_outbox_confirmed_at_finite_check';
  IF v_count <> 1 THEN
    RAISE EXCEPTION
      'value-guard verification: evidence_outbox_confirmed_at_finite_check missing (found %)',
      v_count;
  END IF;
  IF NOT v_validated THEN
    RAISE EXCEPTION
      'value-guard verification: evidence_outbox_confirmed_at_finite_check is not validated';
  END IF;
  IF v_def <> 'CHECK (((confirmed_at IS NULL) OR isfinite(confirmed_at)))' THEN
    RAISE EXCEPTION
      'value-guard verification: evidence_outbox_confirmed_at_finite_check has an unexpected definition: %',
      v_def;
  END IF;
  v_reason := NULL;
  BEGIN
    EXECUTE format(
      'SELECT (%s) FROM (SELECT ''NaN''::numeric AS confirmed_block_number, ''infinity''::timestamptz AS confirmed_at, ''-infinity''::timestamptz AS last_failure_at) AS vg_probe',
      regexp_replace(v_def, '^CHECK\s+', '')) INTO v_probe;
    IF v_probe IS DISTINCT FROM false THEN
      v_reason := 'accepts a non-finite probe value — the predicate does not enforce the finite-timestamp restriction';
    END IF;
    EXECUTE format(
      'SELECT (%s) FROM (SELECT 42::numeric AS confirmed_block_number, ''2026-01-01T00:00:00Z''::timestamptz AS confirmed_at, ''2026-01-01T00:00:00Z''::timestamptz AS last_failure_at) AS vg_probe',
      regexp_replace(v_def, '^CHECK\s+', '')) INTO v_probe;
    IF v_probe IS DISTINCT FROM true THEN
      v_reason := 'rejects a finite probe value — the predicate over-restricts valid rows';
    END IF;
    EXECUTE format(
      'SELECT (%s) FROM (SELECT NULL::numeric AS confirmed_block_number, NULL::timestamptz AS confirmed_at, NULL::timestamptz AS last_failure_at) AS vg_probe',
      regexp_replace(v_def, '^CHECK\s+', '')) INTO v_probe;
    IF v_probe IS DISTINCT FROM true THEN
      v_reason := 'rejects an all-NULL probe row — the predicate over-restricts NULL rows';
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION
      'value-guard verification: evidence_outbox_confirmed_at_finite_check predicate could not be evaluated against the probe row: %',
      SQLERRM;
  END;
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION
      'value-guard verification: evidence_outbox_confirmed_at_finite_check % (definition: %)',
      v_reason, v_def;
  END IF;

  -- ------------------------------------------------------------------
  -- evidence_outbox_last_failure_at_finite_check
  -- ------------------------------------------------------------------
  SELECT count(*), bool_and(c.convalidated), min(pg_get_constraintdef(c.oid))
    INTO v_count, v_validated, v_def
    FROM pg_constraint c
   WHERE c.conrelid = 'evidence_outbox'::regclass
     AND c.contype = 'c'
     AND c.conname = 'evidence_outbox_last_failure_at_finite_check';
  IF v_count <> 1 THEN
    RAISE EXCEPTION
      'value-guard verification: evidence_outbox_last_failure_at_finite_check missing (found %)',
      v_count;
  END IF;
  IF NOT v_validated THEN
    RAISE EXCEPTION
      'value-guard verification: evidence_outbox_last_failure_at_finite_check is not validated';
  END IF;
  IF v_def <> 'CHECK (((last_failure_at IS NULL) OR isfinite(last_failure_at)))' THEN
    RAISE EXCEPTION
      'value-guard verification: evidence_outbox_last_failure_at_finite_check has an unexpected definition: %',
      v_def;
  END IF;
  v_reason := NULL;
  BEGIN
    EXECUTE format(
      'SELECT (%s) FROM (SELECT ''NaN''::numeric AS confirmed_block_number, ''infinity''::timestamptz AS confirmed_at, ''-infinity''::timestamptz AS last_failure_at) AS vg_probe',
      regexp_replace(v_def, '^CHECK\s+', '')) INTO v_probe;
    IF v_probe IS DISTINCT FROM false THEN
      v_reason := 'accepts a non-finite probe value — the predicate does not enforce the finite-timestamp restriction';
    END IF;
    EXECUTE format(
      'SELECT (%s) FROM (SELECT 42::numeric AS confirmed_block_number, ''2026-01-01T00:00:00Z''::timestamptz AS confirmed_at, ''2026-01-01T00:00:00Z''::timestamptz AS last_failure_at) AS vg_probe',
      regexp_replace(v_def, '^CHECK\s+', '')) INTO v_probe;
    IF v_probe IS DISTINCT FROM true THEN
      v_reason := 'rejects a finite probe value — the predicate over-restricts valid rows';
    END IF;
    EXECUTE format(
      'SELECT (%s) FROM (SELECT NULL::numeric AS confirmed_block_number, NULL::timestamptz AS confirmed_at, NULL::timestamptz AS last_failure_at) AS vg_probe',
      regexp_replace(v_def, '^CHECK\s+', '')) INTO v_probe;
    IF v_probe IS DISTINCT FROM true THEN
      v_reason := 'rejects an all-NULL probe row — the predicate over-restricts NULL rows';
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION
      'value-guard verification: evidence_outbox_last_failure_at_finite_check predicate could not be evaluated against the probe row: %',
      SQLERRM;
  END;
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION
      'value-guard verification: evidence_outbox_last_failure_at_finite_check % (definition: %)',
      v_reason, v_def;
  END IF;

  -- Migration 003's non-negative constraint must remain in place and
  -- independent of the new NaN exclusion above.
  SELECT count(*) INTO v_count
    FROM pg_constraint c
   WHERE c.conrelid = 'evidence_outbox'::regclass
     AND c.contype = 'c'
     AND c.conname = 'evidence_outbox_confirmed_block_number_check';
  IF v_count <> 1 THEN
    RAISE EXCEPTION
      'value-guard verification: the pre-existing non-negative confirmed_block_number constraint is missing (found %)',
      v_count;
  END IF;
END $$;
-- verification-end
