-- Migration 017: Anchor submission, reconciliation and artifact clearance.
--
-- Execution context (the runner performs this):
--   `SET LOCAL ROLE ponte_owner; BEGIN; <file>; COMMIT;` — `ponte_owner` owns
--   every table this file touches, so all DDL, table grants and trigger
--   creation run as the owner. The ownership-transfer block at the end
--   follows migration 008's exact choreography: temporarily drop to the
--   connecting administrator (`SET LOCAL ROLE NONE`), hand the administrator
--   a temporary CREATE on `public` so it can preflight the `ALTER FUNCTION`
--   statements (which must never fail halfway with `42501`), elevate back to
--   `ponte_owner` for the transfers themselves, then remove the temporary
--   CREATE. Phase 1 (database-provisioning.ts) has already created
--   `ponte_anchor_operator` / `ponte_anchor_transition` and granted
--   `ponte_owner` membership in `ponte_anchor_transition` WITH INHERIT FALSE,
--   SET TRUE — the transfer prerequisite, exactly as for
--   `ponte_routing_lock` in migration 008.
--
-- What this migration adds (the Anchor Submission Lifecycle, PR-A):
--
--  1. `evidence_outbox.signed_transaction BYTEA` — the locally signed but
--     not yet broadcast transaction payload. The 10..4096 octet CHECK makes
--     a NULL-signed or malformed artifact set structurally visible.
--
--  2. `anchor_artifact_clearance` — the permanent, append-only audit of
--     one-time approvals to destructively clear the four artifact columns of
--     a reverted / inconsistent anchor transaction. An approval row is
--     created, the artifacts are cleared, and the approval is consumed — all
--     inside one transaction (`ponte_clear_anchor_artifacts`). Consumed rows
--     are never deleted (no DELETE is granted to any runtime role), a
--     partial unique index guarantees at most ONE unconsumed approval per
--     (outbox_id, artifact_fingerprint), and a BEFORE UPDATE trigger makes
--     consumption irreversible: NULL -> timestamp exactly once, never back,
--     never moved, with every other column immutable.
--
--  3. `ponte_anchor_artifact_fingerprint(...)` — the canonical SHA-256
--     fingerprint over the domain tag + length-prefixed OLD artifact values
--     bound to the evidence identity. It is an INVOKER (non-definer)
--     function: an invoker-mode trigger cannot usefully call a definer
--     function owned by the trigger's own owner, so the fingerprint helper
--     is a plain immutable function with PUBLIC EXECUTE revoked, callable
--     by `ponte_owner` and `ponte_anchor_transition` (the two identities
--     that evaluate approvals: manual owner clearance and the operator
--     transition functions).
--
--  4. `enforce_evidence_outbox_transition()` — an invoker-mode BEFORE
--     UPDATE trigger (003 house style, owner-owned) that rejects every
--     state/artifact transition outside the Anchor Submission Lifecycle:
--     `confirmed` is unreachable except `submitted → confirmed` (the
--     trusted confirmation path); destructive artifact clearing and reopen
--     require exactly one unconsumed approval whose fingerprint matches the
--     exact OLD row being cleared.
--
--  5. Seven SECURITY DEFINER operator functions, all owned (after transfer)
--     by `ponte_anchor_transition`:
--       ponte_claim_anchor_attempt        — budgeted claim for signing/retry
--       ponte_record_anchor_signed        — atomic four-column persistence
--       ponte_mark_anchor_submitted       — complete-artifacts submission
--       ponte_record_anchor_failure       — attempt-time failure recording
--       ponte_claim_anchor_reconcile      — budgeted submitted-row claim
--       ponte_record_anchor_reconcile_result — reconcile decision write
--       ponte_clear_anchor_artifacts      — owner-only destructive clear
--     `confirmed` is never written by any of them; the only v1 write of
--     `confirmed` is the existing trusted confirmation path.
--
-- Everything here is non-destructive: additive column, additive table,
-- additive functions. No row is deleted; no existing column is rewritten.
--
-- Migration 017 is applied only by the real runner (it carries SET ROLE
-- choreography like migrations 008/009), by the fresh-schema child runner in
-- scripts/test-migrations.ts, and by the dedicated provisioning suites.

-- ---------------------------------------------------------------------------
-- 1. The signed transaction payload.
-- ---------------------------------------------------------------------------
ALTER TABLE evidence_outbox
  ADD COLUMN signed_transaction BYTEA;

ALTER TABLE evidence_outbox
  ADD CONSTRAINT evidence_outbox_signed_transaction_format
  CHECK (
    signed_transaction IS NULL
    OR octet_length(signed_transaction) BETWEEN 10 AND 4096
  );

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'evidence_outbox'::regclass
       AND conname = 'evidence_outbox_signed_transaction_format'
  ) THEN
    RAISE EXCEPTION 'evidence_outbox_signed_transaction_format constraint missing';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. The artifact-clearance approval table.
-- ---------------------------------------------------------------------------
CREATE TABLE anchor_artifact_clearance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outbox_id uuid NOT NULL REFERENCES evidence_outbox(id),
  evidence_public_id bytea NOT NULL CHECK (octet_length(evidence_public_id) = 32),
  chain_id numeric(20, 0) NOT NULL CHECK (chain_id > 0),
  registry_address bytea NOT NULL CHECK (octet_length(registry_address) = 20),
  transaction_hash bytea CHECK (
    transaction_hash IS NULL OR octet_length(transaction_hash) = 32
  ),
  artifact_fingerprint bytea NOT NULL CHECK (
    octet_length(artifact_fingerprint) = 32
  ),
  artifact_path text NOT NULL
    CHECK (artifact_path LIKE 'docs/demo/verification/revert-%.json'),
  git_commit_sha text NOT NULL CHECK (git_commit_sha ~ '^[0-9a-f]{40}$'),
  git_blob_sha text NOT NULL CHECK (git_blob_sha ~ '^[0-9a-f]{40,64}$'),
  git_remote_ref text NOT NULL CHECK (length(btrim(git_remote_ref)) > 0),
  remote_verified_at timestamptz NOT NULL
    CHECK (remote_verified_at <= now()),
  clearance_note text NOT NULL CHECK (length(btrim(clearance_note)) > 0),
  approved_by text NOT NULL CHECK (length(btrim(approved_by)) > 0),
  approved_at timestamptz NOT NULL DEFAULT now()
    CHECK (approved_at <= now()),
  consumed_at timestamptz CHECK (
    consumed_at IS NULL OR consumed_at >= approved_at
  )
);

-- Exactly one unconsumed approval per (outbox, fingerprint): a second
-- concurrent clearance attempt fails with 23505 instead of creating two
-- competing approvals. The WHERE clause keeps consumed history exempt
-- (consumed approvals are permanent audit rows, many per outbox over time).
CREATE UNIQUE INDEX anchor_artifact_clearance_one_pending
  ON anchor_artifact_clearance (outbox_id, artifact_fingerprint)
  WHERE consumed_at IS NULL;

-- Historical lookup: every approval ever granted for an outbox, newest first.
CREATE INDEX anchor_artifact_clearance_history
  ON anchor_artifact_clearance (outbox_id, approved_at DESC);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
     WHERE schemaname = current_schema()
       AND tablename = 'anchor_artifact_clearance'
       AND indexname = 'anchor_artifact_clearance_one_pending'
  ) THEN
    RAISE EXCEPTION 'anchor_artifact_clearance_one_pending index missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
     WHERE schemaname = current_schema()
       AND tablename = 'anchor_artifact_clearance'
       AND indexname = 'anchor_artifact_clearance_history'
  ) THEN
    RAISE EXCEPTION 'anchor_artifact_clearance_history index missing';
  END IF;
END $$;

-- Irreversible consumption: a BEFORE UPDATE guard (003 house style,
-- invoker-mode, owner-owned) replacing the tautological
-- `anchor_artifact_clearance_consumed_once` CHECK (it read `consumed_at IS
-- NULL OR consumed_at IS NOT NULL` — always true, enforcing nothing). This
-- trigger is the database-level invariant:
--   * approval identity and audit metadata are immutable (every column
--     except consumed_at must be IS NOT DISTINCT FROM unchanged),
--   * consumption is one-way: NULL may become a timestamp exactly once; a
--     consumed timestamp can never return to NULL or move to another value.
-- INSERT is untouched: approvals are born unconsumed (`consumed_at` NULL),
-- exactly as `ponte_clear_anchor_artifacts` writes them before its consume
-- UPDATE in the same transaction. Both refusals raise 23514 — the SQLSTATE
-- the constraint it replaces would have produced.
CREATE FUNCTION enforce_anchor_artifact_clearance_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.outbox_id IS DISTINCT FROM OLD.outbox_id
     OR NEW.evidence_public_id IS DISTINCT FROM OLD.evidence_public_id
     OR NEW.chain_id IS DISTINCT FROM OLD.chain_id
     OR NEW.registry_address IS DISTINCT FROM OLD.registry_address
     OR NEW.transaction_hash IS DISTINCT FROM OLD.transaction_hash
     OR NEW.artifact_fingerprint IS DISTINCT FROM OLD.artifact_fingerprint
     OR NEW.artifact_path IS DISTINCT FROM OLD.artifact_path
     OR NEW.git_commit_sha IS DISTINCT FROM OLD.git_commit_sha
     OR NEW.git_blob_sha IS DISTINCT FROM OLD.git_blob_sha
     OR NEW.git_remote_ref IS DISTINCT FROM OLD.git_remote_ref
     OR NEW.remote_verified_at IS DISTINCT FROM OLD.remote_verified_at
     OR NEW.clearance_note IS DISTINCT FROM OLD.clearance_note
     OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
     OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
  THEN
    RAISE EXCEPTION 'clearance_approval_immutable'
      USING ERRCODE = '23514';
  END IF;
  IF OLD.consumed_at IS NOT NULL
     AND NEW.consumed_at IS DISTINCT FROM OLD.consumed_at THEN
    RAISE EXCEPTION 'clearance_consumption_irreversible'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER enforce_anchor_artifact_clearance_immutable
  BEFORE UPDATE ON anchor_artifact_clearance
  FOR EACH ROW
  EXECUTE FUNCTION enforce_anchor_artifact_clearance_immutable();

-- Owner-owned invoker trigger: PUBLIC never receives EXECUTE (Phase 2
-- re-asserts this through TRIGGER_FUNCTIONS).
REVOKE EXECUTE ON FUNCTION enforce_anchor_artifact_clearance_immutable() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 3. The canonical artifact fingerprint (INVOKER, immutable).
--
--    Encoding, exactly as specified for the approval design:
--      sha256(
--        utf8('PONTE_ANCHOR_ARTIFACT_CLEARANCE_V1')
--        || u32be(16) || uuid_send(outbox_id)
--        || u32be(32) || evidence_public_id
--        || u32be(Lc)  || utf8(chain_id::text)          -- NULL => Lc = 0
--        || u32be(20)  || registry_address
--        || u32be(Ln)  || utf8(transaction_nonce::text) -- NULL => Ln = 0
--        || u32be(Lh)  || calldata_hash                 -- NULL => Lh = 0
--        || u32be(Lt)  || transaction_hash              -- NULL => Lt = 0
--        || u32be(Ls)  || signed_transaction             -- NULL => Ls = 0
--      )
--    with u32be(n) = 4-byte big-endian length prefix and utf8() meaning
--    convert_to(text, 'UTF8'). NULL fields contribute a zero length and no
--    bytes — a zero-length field is NOT the same encoding as a 4-byte zero.
--    `numeric::text` is canonical for a scale-0 numeric (421614), so the
--    chain binding is stable. `uuid_send` emits the RFC 4122 byte order,
--    which equals the canonical 16-byte hex layout of the uuid text form —
--    the TypeScript mirror (Buffer.from(uuid, 'hex')) therefore matches.
-- ---------------------------------------------------------------------------
CREATE FUNCTION ponte_anchor_artifact_fingerprint(
  p_outbox_id uuid,
  p_evidence_public_id bytea,
  p_chain_id numeric,
  p_registry_address bytea,
  p_transaction_nonce text,
  p_calldata_hash bytea,
  p_transaction_hash bytea,
  p_signed_transaction bytea
) RETURNS bytea
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_nonce_length int := CASE WHEN p_transaction_nonce IS NULL THEN 0
                             ELSE octet_length(convert_to(p_transaction_nonce, 'UTF8')) END;
  v_chain_length int := CASE WHEN p_chain_id IS NULL THEN 0
                             ELSE octet_length(convert_to(p_chain_id::text, 'UTF8')) END;
  v_calldata_length int := COALESCE(octet_length(p_calldata_hash), 0);
  v_tx_length int := COALESCE(octet_length(p_transaction_hash), 0);
  v_signed_length int := COALESCE(octet_length(p_signed_transaction), 0);
BEGIN
  RETURN sha256(
    convert_to('PONTE_ANCHOR_ARTIFACT_CLEARANCE_V1', 'UTF8')
    || decode(lpad(to_hex(16), 8, '0'), 'hex') || uuid_send(p_outbox_id)
    || decode(lpad(to_hex(32), 8, '0'), 'hex') || p_evidence_public_id
    || decode(lpad(to_hex(v_chain_length), 8, '0'), 'hex')
    || CASE WHEN p_chain_id IS NULL THEN '\x'::bytea
            ELSE convert_to(p_chain_id::text, 'UTF8') END
    || decode(lpad(to_hex(20), 8, '0'), 'hex') || p_registry_address
    || decode(lpad(to_hex(v_nonce_length), 8, '0'), 'hex')
    || CASE WHEN p_transaction_nonce IS NULL THEN '\x'::bytea
            ELSE convert_to(p_transaction_nonce, 'UTF8') END
    || decode(lpad(to_hex(v_calldata_length), 8, '0'), 'hex')
    || COALESCE(p_calldata_hash, '\x'::bytea)
    || decode(lpad(to_hex(v_tx_length), 8, '0'), 'hex')
    || COALESCE(p_transaction_hash, '\x'::bytea)
    || decode(lpad(to_hex(v_signed_length), 8, '0'), 'hex')
    || COALESCE(p_signed_transaction, '\x'::bytea)
  );
END $$;

-- The fingerprint is computed from the trigger body (invoker mode) and from
-- the SECURITY DEFINER clearance/claim functions. PUBLIC must not reach it.
REVOKE EXECUTE ON FUNCTION ponte_anchor_artifact_fingerprint(
  uuid, bytea, numeric, bytea, text, bytea, bytea, bytea
) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 4. The outbox transition trigger (invoker, owner-owned, 003 house style).
-- ---------------------------------------------------------------------------
CREATE FUNCTION enforce_evidence_outbox_transition()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_partial boolean;
  v_count int;
  v_approvals int;
  v_fingerprint bytea;
  v_state text;
  v_reopening boolean := false;
  v_evidence record;
BEGIN
  -- The submission state machine.
  --   * Every transition to `confirmed` except `submitted → confirmed` is
  --     refused: v1 app/operator paths cannot reach `confirmed` at all.
  --   * The only writes of `confirmed` are `submitted → confirmed` (the
  --     trusted confirmation path) and reopen's return leg.
  IF NEW.submission_state <> OLD.submission_state THEN
    IF NEW.submission_state = 'confirmed' AND OLD.submission_state <> 'submitted' THEN
      RAISE EXCEPTION 'confirmed_state_reachable_only_from_submitted'
        USING ERRCODE = '23514';
    END IF;
    IF NOT (
      (OLD.submission_state = 'pending'
        AND NEW.submission_state IN ('retryable', 'submitted', 'failed',
                                     'reconciliation_required'))
      OR (OLD.submission_state = 'retryable'
        AND NEW.submission_state IN ('pending', 'submitted', 'failed',
                                     'reconciliation_required'))
      OR (OLD.submission_state = 'failed'
        AND NEW.submission_state IN ('pending', 'reconciliation_required'))
      OR (OLD.submission_state = 'reconciliation_required'
        AND NEW.submission_state IN ('pending', 'failed'))
      OR (OLD.submission_state = 'submitted'
        AND NEW.submission_state IN ('retryable', 'failed', 'confirmed',
                                     'reconciliation_required'))
      OR OLD.submission_state = NEW.submission_state
    ) THEN
      RAISE EXCEPTION 'evidence_outbox_state_transition_forbidden: % -> %',
        OLD.submission_state, NEW.submission_state
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- Reopen: failed|reconciliation_required -> pending clears all four
  -- artifact columns, resets attempt_count to zero and clears submitted_at
  -- in the same UPDATE — a fresh lifecycle with no stale submission window.
  IF OLD.submission_state IN ('failed', 'reconciliation_required')
     AND NEW.submission_state = 'pending' THEN
    v_reopening := true;
    IF NOT (
      NEW.transaction_nonce IS NULL
      AND NEW.calldata_hash IS NULL
      AND NEW.transaction_hash IS NULL
      AND NEW.signed_transaction IS NULL
      AND NEW.attempt_count = 0
      AND NEW.submitted_at IS NULL
    ) THEN
      RAISE EXCEPTION 'reopen_requires_cleared_artifacts_and_zero_attempts'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- Partial means "not all NULL and not all present" across the four
  -- artifact columns; every such shape is refused outright.
  v_partial := NOT (
    (NEW.transaction_nonce IS NULL
     AND NEW.calldata_hash IS NULL
     AND NEW.transaction_hash IS NULL
     AND NEW.signed_transaction IS NULL)
    OR
    (NEW.transaction_nonce IS NOT NULL
     AND NEW.calldata_hash IS NOT NULL
     AND NEW.transaction_hash IS NOT NULL
     AND NEW.signed_transaction IS NOT NULL)
  );

  -- Artifact transitions: a partial NEW shape is refused whenever an
  -- artifact column is being written. Shape-preserving updates (state,
  -- lease and schedule only) stay legal so an already-partial row can be
  -- reaped to reconciliation_required instead of deadlocking in place.
  IF v_partial
     AND (NEW.transaction_nonce, NEW.calldata_hash,
          NEW.transaction_hash, NEW.signed_transaction)
         IS DISTINCT FROM
         (OLD.transaction_nonce, OLD.calldata_hash,
          OLD.transaction_hash, OLD.signed_transaction) THEN
    RAISE EXCEPTION 'anchor_artifacts_must_be_all_or_nothing'
      USING ERRCODE = '23514';
  END IF;

  IF v_reopening THEN
    -- Reopen is its own rule: all-NULL + attempt_count = 0, already checked.
    RETURN NEW;
  END IF;

  -- Forward: all-NULL -> all-present requires attempt_count = 0.
  IF (OLD.transaction_nonce IS NULL
      AND OLD.calldata_hash IS NULL
      AND OLD.transaction_hash IS NULL
      AND OLD.signed_transaction IS NULL)
     AND (NEW.transaction_nonce IS NOT NULL
          AND NEW.calldata_hash IS NOT NULL
          AND NEW.transaction_hash IS NOT NULL
          AND NEW.signed_transaction IS NOT NULL) THEN
    IF NEW.attempt_count <> 0 THEN
      RAISE EXCEPTION 'artifact_persistence_requires_attempt_count_zero'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- Destructive: all-present -> all-NULL requires exactly one unconsumed
  -- approval whose fingerprint matches the EXACT OLD row (immutable
  -- evidence identity joined). NULL -> NULL is a no-op and passes.
  IF (OLD.transaction_nonce IS NOT NULL
      OR OLD.calldata_hash IS NOT NULL
      OR OLD.transaction_hash IS NOT NULL
      OR OLD.signed_transaction IS NOT NULL)
     AND (NEW.transaction_nonce IS NULL
          AND NEW.calldata_hash IS NULL
          AND NEW.transaction_hash IS NULL
          AND NEW.signed_transaction IS NULL) THEN
    v_state := OLD.submission_state;
    IF v_state NOT IN ('failed', 'reconciliation_required') THEN
      RAISE EXCEPTION 'artifact_clearance_requires_failed_or_reconciliation_state'
        USING ERRCODE = '23514';
    END IF;

    -- Binding: the approval must name the exact OLD artifact values bound to
    -- this outbox's immutable evidence identity (chain, registry, public id).
    SELECT * INTO v_evidence
      FROM route_decision_evidence
     WHERE id = OLD.evidence_record_id
       AND chain_id = 421614;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'artifact_clearance_evidence_binding_missing'
        USING ERRCODE = '23514';
    END IF;

    v_fingerprint := ponte_anchor_artifact_fingerprint(
      OLD.id,
      v_evidence.public_evidence_id,
      v_evidence.chain_id,
      v_evidence.registry_address,
      OLD.transaction_nonce::text,
      OLD.calldata_hash,
      OLD.transaction_hash,
      OLD.signed_transaction
    );

    -- Only the six SELECT-granted columns are read: outbox_id binds the
    -- approval to this row and the fingerprint already covers the evidence
    -- identity, chain and registry bytes, so an equal digest over the exact
    -- OLD row is the binding the lifecycle approved.
    SELECT count(*) INTO v_approvals
      FROM anchor_artifact_clearance cac
     WHERE cac.outbox_id = OLD.id
       AND cac.consumed_at IS NULL
       AND cac.artifact_fingerprint = v_fingerprint
       AND cac.transaction_hash IS NOT DISTINCT FROM OLD.transaction_hash;

    IF v_approvals = 0 THEN
      RAISE EXCEPTION 'artifact_clearance_approval_required'
        USING ERRCODE = '23514';
    END IF;
    IF v_approvals > 1 THEN
      RAISE EXCEPTION 'artifact_clearance_approval_ambiguous'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- All other artifact shapes (present -> present with a change, NULL ->
  -- NULL, complete -> complete) are outside the lifecycle's allowed
  -- writes. A present -> present change would silently replace a recorded
  -- artifact; refuse it rather than audit it.
  IF (OLD.transaction_nonce, OLD.calldata_hash, OLD.transaction_hash,
      OLD.signed_transaction)
     IS DISTINCT FROM
     (NEW.transaction_nonce, NEW.calldata_hash, NEW.transaction_hash,
      NEW.signed_transaction) THEN
    RAISE EXCEPTION 'anchor_artifact_rewrite_forbidden'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER enforce_evidence_outbox_transition
  BEFORE UPDATE ON evidence_outbox
  FOR EACH ROW
  EXECUTE FUNCTION enforce_evidence_outbox_transition();

-- The trigger function is owner-owned and invoker-mode; its EXECUTE surface
-- must not reach PUBLIC (Phase 2 re-asserts this too).
REVOKE EXECUTE ON FUNCTION enforce_evidence_outbox_transition() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 5. The operator transition functions (SECURITY DEFINER, search_path pinned).
--
--    All seven are created as `ponte_owner` (the migration identity) and
--    transferred to `ponte_anchor_transition` at the end of this file, exactly
--    like migration 008's lock functions. PUBLIC EXECUTE is revoked on every
--    one immediately, before any other statement can reach them.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- 5.1 ponte_claim_anchor_attempt — budgeted claim for a signing attempt.
-- ---------------------------------------------------------------------------
-- Timing semantics (approved): `pending` rows claim immediately regardless
-- of `next_attempt_at`; `retryable` rows claim only once due. There is no
-- force parameter and therefore no way around the due-time restriction.
--
-- Artifact classification (approved): before any budget or due-time logic
-- the artifact set is classified three ways — all NULL (fresh path), all
-- four present (complete-artifact recovery path), or any partial set,
-- which is reaped to reconciliation_required/artifact_missing whether the
-- row is pending or retryable, with no lease and no attempt increment.
CREATE FUNCTION ponte_claim_anchor_attempt(
  p_outbox_id uuid,
  p_evidence_public_id bytea,
  p_claimed_by text
) RETURNS TABLE (
  submission_state text,
  attempt_count int,
  lease_token uuid,
  lease_owner text,
  lease_expires_at timestamptz,
  transaction_nonce numeric,
  calldata_hash bytea,
  transaction_hash bytea,
  signed_transaction bytea
)
SECURITY DEFINER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_row record;
  v_evidence record;
  v_any_present boolean;
  v_all_present boolean;
  v_next timestamptz;
BEGIN
  SELECT * INTO v_evidence
    FROM route_decision_evidence
   WHERE id = (
     SELECT evidence_record_id FROM evidence_outbox WHERE id = p_outbox_id
   )
     AND public_evidence_id = p_evidence_public_id
     AND chain_id = 421614;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'anchor_attempt_evidence_binding_invalid'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_row
    FROM evidence_outbox
   WHERE id = p_outbox_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'anchor_attempt_outbox_not_found'
      USING ERRCODE = '22023';
  END IF;
  IF v_row.evidence_record_id <> v_evidence.id THEN
    RAISE EXCEPTION 'anchor_attempt_evidence_binding_invalid'
      USING ERRCODE = '22023';
  END IF;
  IF v_row.submission_state NOT IN ('pending', 'retryable') THEN
    RAISE EXCEPTION 'anchor_attempt_invalid_state %', v_row.submission_state
      USING ERRCODE = '22023';
  END IF;
  IF v_row.lease_token IS NOT NULL AND v_row.lease_expires_at > now() THEN
    RAISE EXCEPTION 'lease_active'
      USING ERRCODE = '55006';
  END IF;
  -- A row that has entered the submitted lifecycle (submitted_at set) is
  -- owned by the reconcile path until an approval-cleared reopen resets it.
  IF v_row.submitted_at IS NOT NULL THEN
    RAISE EXCEPTION 'anchor_attempt_requires_unsubmitted_lifecycle'
      USING ERRCODE = '22023';
  END IF;

  -- Three-way artifact classification, applied BEFORE the recovery budget
  -- and the due gate: all four present (complete), all four NULL (fresh),
  -- or any incomplete/partial set (potentially broadcast, never
  -- re-signable).
  v_all_present := (
    v_row.transaction_nonce IS NOT NULL
    AND v_row.calldata_hash IS NOT NULL
    AND v_row.transaction_hash IS NOT NULL
    AND v_row.signed_transaction IS NOT NULL
  );
  v_any_present := (
    v_row.transaction_nonce IS NOT NULL
    OR v_row.calldata_hash IS NOT NULL
    OR v_row.transaction_hash IS NOT NULL
    OR v_row.signed_transaction IS NOT NULL
  );
  v_next := v_row.next_attempt_at;

  -- Partial artifact set: reap immediately, whether the row is pending or
  -- retryable, BEFORE the fresh/recovery budgets and the due gate. The reap
  -- is the outcome: it must PERSIST, and a RAISE would roll the write back,
  -- so the function returns the reaped row instead of raising. Callers treat
  -- any non-retryable submission_state as the refusal (no lease is granted
  -- and the attempt budget is not spent by a reaped row).
  IF v_any_present AND NOT v_all_present THEN
    UPDATE evidence_outbox
       SET submission_state = 'reconciliation_required',
           last_failure_class = 'artifact_missing',
           last_failure_at = now(),
           next_attempt_at = now(),
           lease_token = NULL,
           lease_owner = NULL,
           lease_acquired_at = NULL,
           lease_expires_at = NULL
     WHERE id = p_outbox_id
    RETURNING * INTO v_row;
    RETURN QUERY SELECT
      v_row.submission_state,
      v_row.attempt_count,
      v_row.lease_token,
      v_row.lease_owner,
      v_row.lease_expires_at,
      v_row.transaction_nonce,
      v_row.calldata_hash,
      v_row.transaction_hash,
      v_row.signed_transaction;
    RETURN;
  END IF;

  IF v_all_present THEN
    -- Recovery budget (attempts after complete artifacts exist):
    -- exhausted -> terminal.
    IF v_row.attempt_count >= 15 THEN
      UPDATE evidence_outbox
         SET submission_state = 'reconciliation_required',
             last_failure_class = 'recovery_exhausted',
             last_failure_at = now(),
             next_attempt_at = now(),
             lease_token = NULL,
             lease_owner = NULL,
             lease_acquired_at = NULL,
             lease_expires_at = NULL
       WHERE id = p_outbox_id
      RETURNING * INTO v_row;
      RETURN QUERY SELECT
        v_row.submission_state,
        v_row.attempt_count,
        v_row.lease_token,
        v_row.lease_owner,
        v_row.lease_expires_at,
        v_row.transaction_nonce,
        v_row.calldata_hash,
        v_row.transaction_hash,
        v_row.signed_transaction;
      RETURN;
    END IF;
    -- A recovery claim (complete artifacts) with next_attempt_at set and
    -- not yet due fails; there is no force bypass.
    IF v_next IS NOT NULL AND v_next > now() THEN
      RAISE EXCEPTION 'not_due'
        USING ERRCODE = '55000';
    END IF;
  ELSE
    -- Fresh budget (all artifact fields NULL): exhausted retryable rows
    -- reaped to failed BEFORE the due gate, so a not-due row whose budget
    -- is gone still reaps.
    IF v_row.submission_state = 'retryable' AND v_row.attempt_count >= 5 THEN
      -- Reap BEFORE the due gate, persisting (see the partial reap):
      -- the returned row carries submission_state = 'failed' and no lease.
      UPDATE evidence_outbox
         SET submission_state = 'failed',
             last_failure_class = 'max_fresh_attempts',
             last_failure_at = now(),
             next_attempt_at = now(),
             lease_token = NULL,
             lease_owner = NULL,
             lease_acquired_at = NULL,
             lease_expires_at = NULL
       WHERE id = p_outbox_id
      RETURNING * INTO v_row;
      RETURN QUERY SELECT
        v_row.submission_state,
        v_row.attempt_count,
        v_row.lease_token,
        v_row.lease_owner,
        v_row.lease_expires_at,
        v_row.transaction_nonce,
        v_row.calldata_hash,
        v_row.transaction_hash,
        v_row.signed_transaction;
      RETURN;
    END IF;
    -- Due gate: `pending` claims immediately (a fresh lifecycle has nothing
    -- to wait for), `retryable` claims only when due. No parameter can
    -- bypass this restriction.
    IF v_row.submission_state = 'retryable'
       AND v_next IS NOT NULL
       AND v_next > now() THEN
      RAISE EXCEPTION 'not_due'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  UPDATE evidence_outbox
     SET submission_state = 'retryable',
         attempt_count = v_row.attempt_count + 1,
         lease_token = gen_random_uuid(),
         lease_owner = p_claimed_by,
         lease_acquired_at = now(),
         lease_expires_at = now() + interval '5 minutes',
         next_attempt_at = now(),
         updated_at = now()
   WHERE id = p_outbox_id
  RETURNING * INTO v_row;

  RETURN QUERY SELECT
    v_row.submission_state,
    v_row.attempt_count,
    v_row.lease_token,
    v_row.lease_owner,
    v_row.lease_expires_at,
    v_row.transaction_nonce,
    v_row.calldata_hash,
    v_row.transaction_hash,
    v_row.signed_transaction;
END $$;

-- ---------------------------------------------------------------------------
-- 5.2 ponte_record_anchor_signed — atomic four-artifact persistence.
-- ---------------------------------------------------------------------------
CREATE FUNCTION ponte_record_anchor_signed(
  p_outbox_id uuid,
  p_evidence_public_id bytea,
  p_lease_token uuid,
  p_claimed_by text,
  p_transaction_nonce numeric,
  p_calldata_hash bytea,
  p_transaction_hash bytea,
  p_signed_transaction bytea
) RETURNS void
SECURITY DEFINER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_row record;
  v_evidence record;
BEGIN
  IF p_transaction_nonce IS NULL
     OR p_calldata_hash IS NULL
     OR p_transaction_hash IS NULL
     OR p_signed_transaction IS NULL THEN
    RAISE EXCEPTION 'anchor_signed_requires_four_artifacts'
      USING ERRCODE = '22023';
  END IF;
  IF octet_length(p_calldata_hash) <> 32
     OR octet_length(p_transaction_hash) <> 32
     OR octet_length(p_signed_transaction) NOT BETWEEN 10 AND 4096 THEN
    RAISE EXCEPTION 'anchor_signed_artifact_format_invalid'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_evidence
    FROM route_decision_evidence
   WHERE public_evidence_id = p_evidence_public_id
     AND chain_id = 421614
     AND id = (SELECT evidence_record_id FROM evidence_outbox
                WHERE id = p_outbox_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'anchor_signed_evidence_binding_invalid'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_row
    FROM evidence_outbox
   WHERE id = p_outbox_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'anchor_signed_outbox_not_found'
      USING ERRCODE = '22023';
  END IF;
  IF v_row.submission_state <> 'retryable'
     OR v_row.lease_token IS DISTINCT FROM p_lease_token
     OR v_row.lease_owner IS DISTINCT FROM p_claimed_by
     OR v_row.lease_expires_at IS NULL
     OR v_row.lease_expires_at <= now() THEN
    RAISE EXCEPTION 'anchor_signed_lease_invalid'
      USING ERRCODE = '55000';
  END IF;
  IF v_row.transaction_nonce IS NOT NULL
     OR v_row.calldata_hash IS NOT NULL
     OR v_row.transaction_hash IS NOT NULL
     OR v_row.signed_transaction IS NOT NULL THEN
    RAISE EXCEPTION 'anchor_signed_artifacts_already_present'
      USING ERRCODE = '22023';
  END IF;

  -- All four artifacts persist atomically; attempt_count resets in the same
  -- statement so a crash between persistence and reset is impossible. The
  -- transition trigger independently requires all-NULL -> all-present with
  -- attempt_count = 0.
  UPDATE evidence_outbox
     SET transaction_nonce = p_transaction_nonce,
         calldata_hash = p_calldata_hash,
         transaction_hash = p_transaction_hash,
         signed_transaction = p_signed_transaction,
         attempt_count = 0,
         lease_token = NULL,
         lease_owner = NULL,
         lease_acquired_at = NULL,
         lease_expires_at = NULL,
         next_attempt_at = now(),
         last_failure_class = NULL,
         last_failure_at = NULL,
         updated_at = now()
   WHERE id = p_outbox_id;
END $$;

-- ---------------------------------------------------------------------------
-- 5.3 ponte_mark_anchor_submitted — complete-artifacts submission.
-- ---------------------------------------------------------------------------
CREATE FUNCTION ponte_mark_anchor_submitted(
  p_outbox_id uuid,
  p_evidence_public_id bytea,
  p_lease_token uuid,
  p_claimed_by text,
  p_transaction_hash bytea,
  p_commitment_hash bytea
) RETURNS void
SECURITY DEFINER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_row record;
  v_evidence record;
  v_effective bytea;
BEGIN
  SELECT * INTO v_evidence
    FROM route_decision_evidence
   WHERE public_evidence_id = p_evidence_public_id
     AND chain_id = 421614
     AND id = (SELECT evidence_record_id FROM evidence_outbox
                WHERE id = p_outbox_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'anchor_submitted_evidence_binding_invalid'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_row
    FROM evidence_outbox
   WHERE id = p_outbox_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'anchor_submitted_outbox_not_found'
      USING ERRCODE = '22023';
  END IF;
  IF v_row.submission_state <> 'retryable'
     OR v_row.lease_token IS DISTINCT FROM p_lease_token
     OR v_row.lease_owner IS DISTINCT FROM p_claimed_by
     OR v_row.lease_expires_at IS NULL
     OR v_row.lease_expires_at <= now() THEN
    RAISE EXCEPTION 'anchor_submitted_lease_invalid'
      USING ERRCODE = '55000';
  END IF;
  IF v_row.transaction_nonce IS NULL
     OR v_row.calldata_hash IS NULL
     OR v_row.transaction_hash IS NULL
     OR v_row.signed_transaction IS NULL THEN
    RAISE EXCEPTION 'anchor_submitted_requires_complete_artifacts'
      USING ERRCODE = '22023';
  END IF;
  IF p_transaction_hash IS DISTINCT FROM v_row.transaction_hash THEN
    RAISE EXCEPTION 'anchor_submitted_transaction_hash_mismatch'
      USING ERRCODE = '22023';
  END IF;

  -- The observed hash must equal the commitment the operator checked. With
  -- no explicit commitment the stored transaction hash is the commitment.
  v_effective := CASE
    WHEN p_commitment_hash IS NULL THEN v_row.transaction_hash
    ELSE p_commitment_hash
  END;
  IF v_effective IS DISTINCT FROM v_row.transaction_hash THEN
    RAISE EXCEPTION 'anchor_submitted_commitment_hash_mismatch'
      USING ERRCODE = '22023';
  END IF;

  -- The only submission path: complete artifacts, verified commitment,
  -- matching transaction hash. `confirmed` is never written here.
  UPDATE evidence_outbox
     SET submission_state = 'submitted',
         submitted_at = now(),
         lease_token = NULL,
         lease_owner = NULL,
         lease_acquired_at = NULL,
         lease_expires_at = NULL,
         next_attempt_at = now(),
         last_failure_class = NULL,
         last_failure_at = NULL,
         updated_at = now()
   WHERE id = p_outbox_id;
END $$;

-- ---------------------------------------------------------------------------
-- 5.4 ponte_record_anchor_failure — attempt-time failure recording.
-- ---------------------------------------------------------------------------
CREATE FUNCTION ponte_record_anchor_failure(
  p_outbox_id uuid,
  p_evidence_public_id bytea,
  p_lease_token uuid,
  p_claimed_by text,
  p_class text,
  p_note text,
  p_next_state text,
  p_next_attempt_at timestamptz
) RETURNS void
SECURITY DEFINER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_row record;
  v_evidence record;
  v_has_artifacts boolean;
  v_partial boolean;
  v_lease_held boolean;
  v_released boolean := false;
BEGIN
  IF p_class IS NULL OR length(btrim(p_class)) = 0 THEN
    RAISE EXCEPTION 'anchor_failure_class_required'
      USING ERRCODE = '22023';
  END IF;
  IF p_next_state NOT IN ('retryable', 'failed', 'reconciliation_required') THEN
    RAISE EXCEPTION 'anchor_failure_next_state_invalid %', p_next_state
      USING ERRCODE = '22023';
  END IF;
  IF p_next_attempt_at IS NULL OR p_next_attempt_at > now() + interval '1 hour' THEN
    RAISE EXCEPTION 'anchor_failure_next_attempt_invalid'
      USING ERRCODE = '22023';
  END IF;
  IF p_next_state <> 'retryable' AND p_next_attempt_at > now() THEN
    RAISE EXCEPTION 'anchor_failure_terminal_next_must_be_due'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_evidence
    FROM route_decision_evidence
   WHERE public_evidence_id = p_evidence_public_id
     AND chain_id = 421614
     AND id = (SELECT evidence_record_id FROM evidence_outbox
                WHERE id = p_outbox_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'anchor_failure_evidence_binding_invalid'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_row
    FROM evidence_outbox
   WHERE id = p_outbox_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'anchor_failure_outbox_not_found'
      USING ERRCODE = '22023';
  END IF;
  -- submitted / confirmed rows are never written by this function.
  IF v_row.submission_state NOT IN ('pending', 'retryable') THEN
    RAISE EXCEPTION 'anchor_failure_invalid_state %', v_row.submission_state
      USING ERRCODE = '22023';
  END IF;

  -- Lease: a matching unexpired lease is released by this write; a
  -- non-matching lease is only acceptable when expired (or absent), so a
  -- held lease of another claimant cannot be overwritten.
  v_lease_held := (
    v_row.lease_token IS NOT NULL
    AND v_row.lease_expires_at IS NOT NULL
    AND v_row.lease_expires_at > now()
  );
  IF v_lease_held THEN
    IF p_lease_token IS DISTINCT FROM v_row.lease_token
       OR p_claimed_by IS DISTINCT FROM v_row.lease_owner THEN
      RAISE EXCEPTION 'lease_held_by_other'
        USING ERRCODE = '55000';
    END IF;
    v_released := true;
  END IF;

  v_has_artifacts := (
    v_row.transaction_nonce IS NOT NULL
    OR v_row.calldata_hash IS NOT NULL
    OR v_row.transaction_hash IS NOT NULL
    OR v_row.signed_transaction IS NOT NULL
  );
  v_partial := NOT (
    (v_row.transaction_nonce IS NULL
     AND v_row.calldata_hash IS NULL
     AND v_row.transaction_hash IS NULL
     AND v_row.signed_transaction IS NULL)
    OR
    (v_row.transaction_nonce IS NOT NULL
     AND v_row.calldata_hash IS NOT NULL
     AND v_row.transaction_hash IS NOT NULL
     AND v_row.signed_transaction IS NOT NULL)
  );

  -- Artifact-dependent classification.
  IF v_partial THEN
    IF p_class <> 'artifact_missing' THEN
      RAISE EXCEPTION 'partial_artifacts_require_artifact_missing'
        USING ERRCODE = '22023';
    END IF;
  ELSIF NOT v_has_artifacts THEN
    IF p_next_state = 'retryable' AND v_row.attempt_count >= 5 THEN
      RAISE EXCEPTION 'anchor_failure_fresh_budget_exhausted'
        USING ERRCODE = '55000';
    END IF;
  ELSE
    -- Complete artifacts. `receipt_reverted` is reconcile-only: only
    -- ponte_record_anchor_reconcile_result writes it, and only with
    -- p_finality_standard = 'finalized' — attempt-time failures cannot
    -- prove finality. A complete-artifact row is never failed by an
    -- attempt-time write at all: terminal failure with retained artifacts
    -- is the finalized receipt_reverted reconcile result.
    IF p_class = 'receipt_reverted' THEN
      RAISE EXCEPTION 'receipt_reverted_is_reconcile_only'
        USING ERRCODE = '22023';
    END IF;
    IF p_next_state = 'failed' THEN
      RAISE EXCEPTION 'attempt_failure_cannot_fail_complete_artifacts'
        USING ERRCODE = '22023';
    END IF;
    IF p_next_state = 'retryable' AND v_row.attempt_count >= 15 THEN
      RAISE EXCEPTION 'anchor_failure_recovery_budget_exhausted'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  UPDATE evidence_outbox
     SET submission_state = p_next_state,
         last_failure_class = p_class,
         last_failure_at = now(),
         next_attempt_at = p_next_attempt_at,
         lease_token = CASE WHEN v_released THEN NULL ELSE lease_token END,
         lease_owner = CASE WHEN v_released THEN NULL ELSE lease_owner END,
         lease_acquired_at = CASE WHEN v_released THEN NULL ELSE lease_acquired_at END,
         lease_expires_at = CASE WHEN v_released THEN NULL ELSE lease_expires_at END,
         updated_at = now()
   WHERE id = p_outbox_id;
END $$;

-- ---------------------------------------------------------------------------
-- 5.5 ponte_claim_anchor_reconcile — budgeted claim on a submitted row.
-- ---------------------------------------------------------------------------
CREATE FUNCTION ponte_claim_anchor_reconcile(
  p_outbox_id uuid,
  p_evidence_public_id bytea,
  p_claimed_by text,
  p_force boolean
) RETURNS TABLE (
  submission_state text,
  attempt_count int,
  lease_token uuid,
  lease_owner text,
  lease_expires_at timestamptz,
  transaction_hash bytea,
  artifact_status text
)
SECURITY DEFINER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_row record;
  v_evidence record;
  v_any_present boolean;
  v_all_present boolean;
  v_partial boolean;
  v_status text;
  v_next timestamptz;
BEGIN
  -- Force is an explicit choice: NULL is rejected outright so that an
  -- ordinary claim is always the FALSE branch (due enforced), never an
  -- accidental NULL-as-unforced comparison.
  IF p_force IS NULL THEN
    RAISE EXCEPTION 'anchor_reconcile_force_requires_explicit_boolean'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_evidence
    FROM route_decision_evidence
   WHERE id = (
     SELECT evidence_record_id FROM evidence_outbox WHERE id = p_outbox_id
   )
     AND public_evidence_id = p_evidence_public_id
     AND chain_id = 421614;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'anchor_reconcile_evidence_binding_invalid'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_row
    FROM evidence_outbox
   WHERE id = p_outbox_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'anchor_reconcile_outbox_not_found'
      USING ERRCODE = '22023';
  END IF;
  IF v_row.submission_state <> 'submitted' THEN
    RAISE EXCEPTION 'anchor_reconcile_requires_submitted'
      USING ERRCODE = '22023';
  END IF;
  IF v_row.lease_token IS NOT NULL AND v_row.lease_expires_at > now() THEN
    RAISE EXCEPTION 'lease_active'
      USING ERRCODE = '55000';
  END IF;

  -- Artifact classification AFTER the submitted-state and active-lease
  -- validation, BEFORE the recovery budget: all four present (complete),
  -- all four NULL, or any partial set.
  v_all_present := (
    v_row.transaction_nonce IS NOT NULL
    AND v_row.calldata_hash IS NOT NULL
    AND v_row.transaction_hash IS NOT NULL
    AND v_row.signed_transaction IS NOT NULL
  );
  v_any_present := (
    v_row.transaction_nonce IS NOT NULL
    OR v_row.calldata_hash IS NOT NULL
    OR v_row.transaction_hash IS NOT NULL
    OR v_row.signed_transaction IS NOT NULL
  );
  v_partial := v_any_present AND NOT v_all_present;

  -- Artifact-integrity reaping BEFORE the recovery budget and the due
  -- gate: an all-NULL set or any partial set is reaped immediately, at ANY
  -- attempt count (a partial row at attempt 15 is artifact_missing, never
  -- recovery_exhausted), with no lease and no attempt increment. Reaps
  -- persist and RETURN their reaped row (a RAISE would roll the write
  -- back); callers treat any non-submitted submission_state as the
  -- refusal. Force never bypasses this classification.
  IF NOT v_any_present OR v_partial THEN
    UPDATE evidence_outbox
       SET submission_state = 'reconciliation_required',
           last_failure_class = 'artifact_missing',
           last_failure_at = now(),
           next_attempt_at = now(),
           lease_token = NULL,
           lease_owner = NULL,
           lease_acquired_at = NULL,
           lease_expires_at = NULL
     WHERE id = p_outbox_id
    RETURNING * INTO v_row;
    RETURN QUERY SELECT
      v_row.submission_state,
      v_row.attempt_count,
      v_row.lease_token,
      v_row.lease_owner,
      v_row.lease_expires_at,
      v_row.transaction_hash,
      (CASE WHEN v_partial THEN 'partial' ELSE 'missing' END)::text;
    RETURN;
  END IF;

  -- Only a complete artifact set reaches the recovery-15 budget.
  -- Recovery reaping BEFORE the due gate: exhausted -> terminal.
  IF v_row.attempt_count >= 15 THEN
    UPDATE evidence_outbox
       SET submission_state = 'reconciliation_required',
           last_failure_class = 'recovery_exhausted',
           last_failure_at = now(),
           next_attempt_at = now(),
           lease_token = NULL,
           lease_owner = NULL,
           lease_acquired_at = NULL,
           lease_expires_at = NULL
     WHERE id = p_outbox_id
    RETURNING * INTO v_row;
    RETURN QUERY SELECT
      v_row.submission_state,
      v_row.attempt_count,
      v_row.lease_token,
      v_row.lease_owner,
      v_row.lease_expires_at,
      v_row.transaction_hash,
      'complete'::text;
    RETURN;
  END IF;

  v_next := v_row.next_attempt_at;
  -- FALSE enforces the due predicate; TRUE bypasses ONLY the due
  -- predicate — state eligibility, the lease check, the artifact-integrity
  -- reaps and the recovery-budget reap above all run regardless of force.
  IF p_force IS FALSE AND v_next IS NOT NULL AND v_next > now() THEN
    RAISE EXCEPTION 'not_due'
      USING ERRCODE = '55000';
  END IF;

  -- Partial rows were reaped above; only a complete set reaches the claim.
  v_status := 'complete';

  UPDATE evidence_outbox
     SET submission_state = 'retryable',
         attempt_count = v_row.attempt_count + 1,
         lease_token = gen_random_uuid(),
         lease_owner = p_claimed_by,
         lease_acquired_at = now(),
         lease_expires_at = now() + interval '5 minutes',
         next_attempt_at = now(),
         updated_at = now()
   WHERE id = p_outbox_id
  RETURNING * INTO v_row;

  RETURN QUERY SELECT
    v_row.submission_state,
    v_row.attempt_count,
    v_row.lease_token,
    v_row.lease_owner,
    v_row.lease_expires_at,
    v_row.transaction_hash,
    v_status::text;
END $$;

-- ---------------------------------------------------------------------------
-- 5.6 ponte_record_anchor_reconcile_result — the reconcile decision write.
-- ---------------------------------------------------------------------------
CREATE FUNCTION ponte_record_anchor_reconcile_result(
  p_outbox_id uuid,
  p_evidence_public_id bytea,
  p_result text,
  p_finality_standard text,
  p_observed_hash bytea,
  p_failure_class text,
  p_failure_note text,
  p_lease_token uuid,
  p_claimed_by text
) RETURNS void
SECURITY DEFINER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_row record;
  v_evidence record;
  v_observed_match boolean;
  v_count int;
BEGIN
  IF p_observed_hash IS NOT NULL AND octet_length(p_observed_hash) <> 32 THEN
    RAISE EXCEPTION 'anchor_reconcile_observed_hash_format_invalid'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_evidence
    FROM route_decision_evidence
   WHERE public_evidence_id = p_evidence_public_id
     AND chain_id = 421614
     AND id = (SELECT evidence_record_id FROM evidence_outbox
                WHERE id = p_outbox_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'anchor_reconcile_evidence_binding_invalid'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_row
    FROM evidence_outbox
   WHERE id = p_outbox_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'anchor_reconcile_outbox_not_found'
      USING ERRCODE = '22023';
  END IF;
  -- The result lands on a submitted lifecycle row: either the row is still
  -- `submitted` (no active reconcile claim), or it is `retryable` under a
  -- matching reconcile claim from ponte_claim_anchor_reconcile.
  IF v_row.submission_state = 'retryable' THEN
    IF v_row.lease_token IS NULL
       OR v_row.lease_token IS DISTINCT FROM p_lease_token
       OR v_row.lease_owner IS DISTINCT FROM p_claimed_by THEN
      RAISE EXCEPTION 'anchor_reconcile_requires_reconcile_claim'
        USING ERRCODE = '55000';
    END IF;
  ELSIF v_row.submission_state <> 'submitted' THEN
    RAISE EXCEPTION 'anchor_reconcile_invalid_state %', v_row.submission_state
      USING ERRCODE = '22023';
  END IF;
  -- Lease discipline: a foreign unexpired lease blocks the result entirely;
  -- a matching lease (expired or not) is released by this write.
  IF v_row.lease_token IS NOT NULL
     AND v_row.lease_expires_at > now()
     AND (p_lease_token IS DISTINCT FROM v_row.lease_token
          OR p_claimed_by IS DISTINCT FROM v_row.lease_owner) THEN
    RAISE EXCEPTION 'lease_held_by_other'
      USING ERRCODE = '55000';
  END IF;

  v_observed_match := (
    p_observed_hash IS NOT NULL
    AND v_row.transaction_hash IS NOT NULL
    AND p_observed_hash = v_row.transaction_hash
  );
  v_count := v_row.attempt_count;

  IF p_result = 'keep_submitted' THEN
    IF p_failure_class IS NOT NULL
       OR (p_failure_note IS NOT NULL AND length(btrim(p_failure_note)) > 0) THEN
      RAISE EXCEPTION 'keep_submitted_rejects_failure_fields'
        USING ERRCODE = '22023';
    END IF;
    IF p_finality_standard IS NULL
       OR p_finality_standard NOT IN ('safe', 'finalized') THEN
      RAISE EXCEPTION 'keep_submitted_requires_finality_standard'
        USING ERRCODE = '22023';
    END IF;
    IF NOT v_observed_match THEN
      RAISE EXCEPTION 'anchor_reconcile_observed_hash_mismatch'
        USING ERRCODE = '22023';
    END IF;
    IF v_row.submitted_at IS NULL
       OR v_row.submitted_at < now() - interval '7 days' THEN
      RAISE EXCEPTION 'anchor_reconcile_observation_window_expired'
        USING ERRCODE = '22023';
    END IF;
    -- Verified observation: reset the budget, return to the submitted
    -- lifecycle and schedule a later recheck.
    UPDATE evidence_outbox
       SET submission_state = 'submitted',
           attempt_count = 0,
           next_attempt_at = now() + interval '24 hours',
           last_failure_class = NULL,
           last_failure_at = NULL,
           lease_token = NULL,
           lease_owner = NULL,
           lease_acquired_at = NULL,
           lease_expires_at = NULL,
           updated_at = now()
     WHERE id = p_outbox_id;
    RETURN;
  END IF;

  IF p_result IN ('tx_pending', 'awaiting_finality', 'reverted_awaiting') THEN
    IF NOT v_observed_match THEN
      RAISE EXCEPTION 'anchor_reconcile_observed_hash_mismatch'
        USING ERRCODE = '22023';
    END IF;
    IF v_row.submitted_at IS NULL
       OR v_row.submitted_at < now() - interval '1 hour' THEN
      RAISE EXCEPTION 'anchor_reconcile_observation_window_expired'
        USING ERRCODE = '22023';
    END IF;
    IF v_count >= 15 THEN
      RAISE EXCEPTION 'anchor_reconcile_recovery_budget_exhausted'
        USING ERRCODE = '55000';
    END IF;
    UPDATE evidence_outbox
       SET submission_state = 'submitted',
           next_attempt_at = now() + interval '1 hour',
           last_failure_class = NULL,
           last_failure_at = NULL,
           lease_token = NULL,
           lease_owner = NULL,
           lease_acquired_at = NULL,
           lease_expires_at = NULL,
           updated_at = now()
     WHERE id = p_outbox_id;
    RETURN;
  END IF;

  IF p_result = 'defer_retry' THEN
    -- No chain observation at all: the observed hash, when supplied, must
    -- still match; when absent there is nothing to compare.
    IF p_observed_hash IS NOT NULL AND NOT v_observed_match THEN
      RAISE EXCEPTION 'anchor_reconcile_observed_hash_mismatch'
        USING ERRCODE = '22023';
    END IF;
    IF p_failure_class IS NULL
       OR p_failure_class NOT IN ('rpc_unavailable', 'rpc_timeout',
                                  'rpc_response_unusable') THEN
      RAISE EXCEPTION 'anchor_reconcile_invalid_failure_class %', p_failure_class
        USING ERRCODE = '22023';
    END IF;
    IF p_failure_note IS NULL OR length(btrim(p_failure_note)) < 32 THEN
      RAISE EXCEPTION 'anchor_reconcile_failure_note_required'
        USING ERRCODE = '22023';
    END IF;
    IF v_row.submitted_at IS NULL
       OR v_row.submitted_at < now() - interval '1 hour' THEN
      RAISE EXCEPTION 'anchor_reconcile_observation_window_expired'
        USING ERRCODE = '22023';
    END IF;
    IF v_count >= 15 THEN
      RAISE EXCEPTION 'anchor_reconcile_recovery_budget_exhausted'
        USING ERRCODE = '55000';
    END IF;
    UPDATE evidence_outbox
       SET submission_state = 'submitted',
           next_attempt_at = now() + interval '1 hour',
           last_failure_class = p_failure_class,
           last_failure_at = now(),
           lease_token = NULL,
           lease_owner = NULL,
           lease_acquired_at = NULL,
           lease_expires_at = NULL,
           updated_at = now()
     WHERE id = p_outbox_id;
    RETURN;
  END IF;

  IF p_result = 'failed' THEN
    IF p_finality_standard IS DISTINCT FROM 'finalized' THEN
      RAISE EXCEPTION 'failed_requires_finalized_finality'
        USING ERRCODE = '22023';
    END IF;
    IF NOT v_observed_match THEN
      RAISE EXCEPTION 'anchor_reconcile_observed_hash_mismatch'
        USING ERRCODE = '22023';
    END IF;
    IF v_row.submitted_at IS NULL
       OR v_row.submitted_at < now() - interval '7 days' THEN
      RAISE EXCEPTION 'anchor_reconcile_observation_window_expired'
        USING ERRCODE = '22023';
    END IF;
    IF v_row.transaction_nonce IS NULL
       OR v_row.calldata_hash IS NULL
       OR v_row.transaction_hash IS NULL
       OR v_row.signed_transaction IS NULL THEN
      RAISE EXCEPTION 'anchor_reconcile_failed_retains_complete_artifacts'
        USING ERRCODE = '22023';
    END IF;
    IF p_failure_class IS NULL OR p_failure_class <> 'receipt_reverted' THEN
      RAISE EXCEPTION 'anchor_reconcile_failed_requires_receipt_reverted'
        USING ERRCODE = '22023';
    END IF;
    IF p_failure_note IS NULL OR length(btrim(p_failure_note)) < 32 THEN
      RAISE EXCEPTION 'anchor_reconcile_failure_note_required'
        USING ERRCODE = '22023';
    END IF;
    -- Destructive clearing is NOT performed here: the artifacts are
    -- retained; only after a separate one-time approval (clearance) may
    -- they be set to NULL.
    UPDATE evidence_outbox
       SET submission_state = 'failed',
           last_failure_class = 'receipt_reverted',
           last_failure_at = now(),
           next_attempt_at = now(),
           lease_token = NULL,
           lease_owner = NULL,
           lease_acquired_at = NULL,
           lease_expires_at = NULL,
           updated_at = now()
     WHERE id = p_outbox_id;
    RETURN;
  END IF;

  IF p_result = 'reconciliation_required' THEN
    IF p_failure_class IS NULL
       OR p_failure_class NOT IN ('foreign_anchor_tx', 'nonce_consumed_foreign',
                                  'event_field_mismatch', 'head_conflict',
                                  'signed_tx_validation_failed',
                                  'artifact_missing', 'canonicality_conflict',
                                  'recovery_exhausted') THEN
      RAISE EXCEPTION 'anchor_reconcile_invalid_failure_class %', p_failure_class
        USING ERRCODE = '22023';
    END IF;
    IF p_failure_class = 'artifact_missing'
       AND NOT (v_row.transaction_nonce IS NULL
                AND v_row.calldata_hash IS NULL
                AND v_row.transaction_hash IS NULL
                AND v_row.signed_transaction IS NULL) THEN
      RAISE EXCEPTION 'anchor_reconcile_artifact_shape_invalid'
        USING ERRCODE = '22023';
    END IF;
    IF p_failure_class = 'head_conflict' THEN
      IF NOT (v_row.transaction_nonce IS NOT NULL
              AND v_row.calldata_hash IS NOT NULL
              AND v_row.transaction_hash IS NOT NULL
              AND v_row.signed_transaction IS NOT NULL) THEN
        RAISE EXCEPTION 'anchor_reconcile_artifact_shape_invalid'
          USING ERRCODE = '22023';
      END IF;
      IF NOT v_observed_match THEN
        RAISE EXCEPTION 'anchor_reconcile_observed_hash_mismatch'
          USING ERRCODE = '22023';
      END IF;
    END IF;
    IF p_failure_note IS NULL OR length(btrim(p_failure_note)) < 32 THEN
      RAISE EXCEPTION 'anchor_reconcile_failure_note_required'
        USING ERRCODE = '22023';
    END IF;
    UPDATE evidence_outbox
       SET submission_state = 'reconciliation_required',
           last_failure_class = p_failure_class,
           last_failure_at = now(),
           next_attempt_at = now(),
           lease_token = NULL,
           lease_owner = NULL,
           lease_acquired_at = NULL,
           lease_expires_at = NULL,
           updated_at = now()
     WHERE id = p_outbox_id;
    RETURN;
  END IF;

  RAISE EXCEPTION 'anchor_reconcile_invalid_result %', p_result
    USING ERRCODE = '22023';
END $$;

-- ---------------------------------------------------------------------------
-- 5.7 ponte_clear_anchor_artifacts — the ONLY destructive EXECUTE grantee
--      path (owner-triggered approval + clear + consume, one transaction).
-- ---------------------------------------------------------------------------
CREATE FUNCTION ponte_clear_anchor_artifacts(
  p_outbox_id uuid,
  p_evidence_public_id bytea,
  p_transaction_hash bytea,
  p_registry_address bytea,
  p_artifact_path text,
  p_git_commit_sha text,
  p_git_blob_sha text,
  p_git_remote_ref text,
  p_remote_verified_at timestamptz,
  p_clearance_note text
) RETURNS void
SECURITY DEFINER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_row record;
  v_evidence record;
  v_fingerprint bytea;
  v_consumed int;
  v_note text := COALESCE(btrim(p_clearance_note), '');
BEGIN
  -- Remote-push evidence gates: the caller must already have pushed the
  -- artifact commit and verified the remote ref. This function validates the
  -- metadata it is given; it does not (and cannot) inspect the Git remote —
  -- the owner-side CLI (PR-B) is responsible for performing that check.
  IF p_artifact_path IS NULL
     OR p_artifact_path NOT LIKE 'docs/demo/verification/revert-%.json' THEN
    RAISE EXCEPTION 'clearance_artifact_path_invalid'
      USING ERRCODE = '22023';
  END IF;
  IF p_git_commit_sha IS NULL OR p_git_commit_sha !~ '^[0-9a-f]{40}$' THEN
    RAISE EXCEPTION 'clearance_git_commit_sha_invalid'
      USING ERRCODE = '22023';
  END IF;
  IF p_git_blob_sha IS NULL OR p_git_blob_sha !~ '^[0-9a-f]{40,64}$' THEN
    RAISE EXCEPTION 'clearance_git_blob_sha_invalid'
      USING ERRCODE = '22023';
  END IF;
  IF p_git_remote_ref IS NULL OR length(btrim(p_git_remote_ref)) = 0 THEN
    RAISE EXCEPTION 'clearance_git_remote_ref_required'
      USING ERRCODE = '22023';
  END IF;
  IF p_remote_verified_at IS NULL
     OR p_remote_verified_at > now()
     OR p_remote_verified_at < now() - interval '24 hours' THEN
    RAISE EXCEPTION 'clearance_remote_verification_missing_or_stale'
      USING ERRCODE = '22023';
  END IF;
  IF length(v_note) = 0 THEN
    RAISE EXCEPTION 'clearance_note_required'
      USING ERRCODE = '22023';
  END IF;
  IF p_registry_address IS NULL OR octet_length(p_registry_address) <> 20 THEN
    RAISE EXCEPTION 'clearance_registry_address_invalid'
      USING ERRCODE = '22023';
  END IF;
  IF p_transaction_hash IS NOT NULL AND octet_length(p_transaction_hash) <> 32 THEN
    RAISE EXCEPTION 'clearance_transaction_hash_invalid'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_evidence
    FROM route_decision_evidence
   WHERE public_evidence_id = p_evidence_public_id
     AND chain_id = 421614
     AND id = (SELECT evidence_record_id FROM evidence_outbox
                WHERE id = p_outbox_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'clearance_evidence_binding_invalid'
      USING ERRCODE = '22023';
  END IF;
  IF v_evidence.registry_address IS DISTINCT FROM p_registry_address THEN
    RAISE EXCEPTION 'clearance_registry_binding_mismatch'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_row
    FROM evidence_outbox
   WHERE id = p_outbox_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'clearance_outbox_not_found'
      USING ERRCODE = '22023';
  END IF;
  IF v_row.submission_state NOT IN ('failed', 'reconciliation_required') THEN
    RAISE EXCEPTION 'clearance_requires_failed_or_reconciliation_state'
      USING ERRCODE = '22023';
  END IF;
  IF NOT (
    v_row.transaction_nonce IS NOT NULL
    OR v_row.calldata_hash IS NOT NULL
    OR v_row.transaction_hash IS NOT NULL
    OR v_row.signed_transaction IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'clearance_requires_present_artifacts'
      USING ERRCODE = '22023';
  END IF;
  -- The approval binds the exact OLD transaction hash; artifacts are present
  -- (checked above), so a present set always includes transaction_hash and
  -- the parameter must be the non-NULL stored value.
  IF p_transaction_hash IS NULL
     OR p_transaction_hash IS DISTINCT FROM v_row.transaction_hash THEN
    RAISE EXCEPTION 'clearance_transaction_hash_mismatch'
      USING ERRCODE = '22023';
  END IF;

  v_fingerprint := ponte_anchor_artifact_fingerprint(
    v_row.id,
    v_evidence.public_evidence_id,
    v_evidence.chain_id,
    v_evidence.registry_address,
    v_row.transaction_nonce::text,
    v_row.calldata_hash,
    v_row.transaction_hash,
    v_row.signed_transaction
  );

  -- 1. Create the approval. A duplicate unconsumed approval for the same
  --    fingerprint fails on the partial unique index (23505) — fail closed,
  --    never ON CONFLICT DO NOTHING.
  -- consumed_at stays at its NULL default: the approved INSERT grant is
  -- exactly the fourteen columns written here.
  INSERT INTO anchor_artifact_clearance (
    outbox_id, evidence_public_id, chain_id, registry_address,
    transaction_hash, artifact_fingerprint, artifact_path, git_commit_sha,
    git_blob_sha, git_remote_ref, remote_verified_at, clearance_note,
    approved_by, approved_at
  ) VALUES (
    v_row.id, v_evidence.public_evidence_id, v_evidence.chain_id,
    v_evidence.registry_address, v_row.transaction_hash, v_fingerprint,
    p_artifact_path, p_git_commit_sha, p_git_blob_sha, p_git_remote_ref,
    p_remote_verified_at, v_note, session_user, now()
  );

  -- 2. Clear the four artifacts (the transition trigger re-verifies the
  --    fingerprint against this row's OLD values).
  UPDATE evidence_outbox
     SET transaction_nonce = NULL,
         calldata_hash = NULL,
         transaction_hash = NULL,
         signed_transaction = NULL,
         updated_at = now()
   WHERE id = p_outbox_id;

  -- 3. Consume the approval. Exactly one row must match; anything else is
  --    an integrity failure and rolls the whole transaction back.
  UPDATE anchor_artifact_clearance
     SET consumed_at = now()
   WHERE outbox_id = v_row.id
     AND artifact_fingerprint = v_fingerprint
     AND consumed_at IS NULL;
  GET DIAGNOSTICS v_consumed = ROW_COUNT;
  IF v_consumed <> 1 THEN
    RAISE EXCEPTION 'clearance_consumption_failed'
      USING ERRCODE = '22023';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 6. Minimum column-level privileges for the function owner
--    (`ponte_anchor_transition`), granted by `ponte_owner` before the
--    ownership transfer — the migration 008 step (3) pattern. The SECURITY
--    DEFINER bodies run as the transition role, so every column they read,
--    lock, or write must be granted here (Phase 2 re-asserts the same
--    matrix as drift repair):
--
--    * evidence_outbox: table-level SELECT (the claim functions use
--      `SELECT ... FOR UPDATE` and `RETURNING *`) plus UPDATE on exactly the
--      fifteen lifecycle columns the functions write — never on
--      `confirmed_at` / `confirmed_block_*` / `attestor_address` (the
--      trusted confirmation path's columns) or any other column.
--    * route_decision_evidence: table-level SELECT for the binding joins;
--      never INSERT/UPDATE (the deny triggers would refuse anyway).
--    * anchor_artifact_clearance: the approved six-column SELECT,
--      fourteen-column INSERT and `consumed_at`-only UPDATE.
-- ---------------------------------------------------------------------------
GRANT SELECT ON evidence_outbox TO ponte_anchor_transition;
GRANT UPDATE (
  submission_state, attempt_count, next_attempt_at,
  lease_token, lease_owner, lease_acquired_at, lease_expires_at,
  transaction_nonce, calldata_hash, transaction_hash, signed_transaction,
  submitted_at, last_failure_class, last_failure_at, updated_at
) ON evidence_outbox TO ponte_anchor_transition;
GRANT SELECT ON route_decision_evidence TO ponte_anchor_transition;
GRANT SELECT (id, outbox_id, artifact_fingerprint, transaction_hash,
              approved_at, consumed_at)
  ON anchor_artifact_clearance TO ponte_anchor_transition;
GRANT INSERT (outbox_id, evidence_public_id, chain_id, registry_address,
              transaction_hash, artifact_fingerprint, artifact_path,
              git_commit_sha, git_blob_sha, git_remote_ref,
              remote_verified_at, clearance_note, approved_by, approved_at)
  ON anchor_artifact_clearance TO ponte_anchor_transition;
GRANT UPDATE (consumed_at) ON anchor_artifact_clearance
  TO ponte_anchor_transition;

-- ---------------------------------------------------------------------------
-- 7. PUBLIC EXECUTE is revoked on every function in this file (the seven
--    definer functions above plus the fingerprint helper). Ownership and the
--    operator/owner EXECUTE matrix are completed by Phase 2 of
--    database-provisioning.ts after this migration commits.
-- ---------------------------------------------------------------------------
REVOKE EXECUTE ON FUNCTION ponte_claim_anchor_attempt(uuid, bytea, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION ponte_record_anchor_signed(uuid, bytea, uuid, text, numeric, bytea, bytea, bytea) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION ponte_mark_anchor_submitted(uuid, bytea, uuid, text, bytea, bytea) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION ponte_record_anchor_failure(uuid, bytea, uuid, text, text, text, text, timestamptz) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION ponte_claim_anchor_reconcile(uuid, bytea, text, boolean) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION ponte_record_anchor_reconcile_result(uuid, bytea, text, text, bytea, text, text, uuid, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION ponte_clear_anchor_artifacts(uuid, bytea, bytea, bytea, text, text, text, text, timestamptz, text) FROM PUBLIC;

DO $$
DECLARE
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'ponte_anchor_artifact_fingerprint(uuid, bytea, numeric, bytea, text, bytea, bytea, bytea)',
    'enforce_evidence_outbox_transition()',
    'enforce_anchor_artifact_clearance_immutable()',
    'ponte_claim_anchor_attempt(uuid, bytea, text)',
    'ponte_record_anchor_signed(uuid, bytea, uuid, text, numeric, bytea, bytea, bytea)',
    'ponte_mark_anchor_submitted(uuid, bytea, uuid, text, bytea, bytea)',
    'ponte_record_anchor_failure(uuid, bytea, uuid, text, text, text, text, timestamptz)',
    'ponte_claim_anchor_reconcile(uuid, bytea, text, boolean)',
    'ponte_record_anchor_reconcile_result(uuid, bytea, text, text, bytea, text, text, uuid, text)',
    'ponte_clear_anchor_artifacts(uuid, bytea, bytea, bytea, text, text, text, text, timestamptz, text)'
  ] LOOP
    IF has_function_privilege(
         'public',
         quote_ident(current_schema()) || '.' || fn,
         'EXECUTE'
       ) THEN
      RAISE EXCEPTION 'PUBLIC EXECUTE must be revoked on %', fn;
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 8. Ownership transfer: eight functions (seven SECURITY DEFINER + the
--    invoker fingerprint helper) -> ponte_anchor_transition, mirroring
--    migration 008's choreography exactly. The trigger functions
--    `enforce_evidence_outbox_transition()` and
--    `enforce_anchor_artifact_clearance_immutable()` deliberately STAY
--    owned by `ponte_owner` (003 house style: invoker-mode, owner-owned
--    triggers).
-- ---------------------------------------------------------------------------

-- Phase 1 has granted `ponte_owner` membership in `ponte_anchor_transition`
-- WITH INHERIT FALSE, SET TRUE (the migration 008 prerequisite), so the
-- `ALTER FUNCTION ... OWNER TO` below is permitted.

-- (a) As the connecting administrator: temporary CREATE on the schema the
--     functions actually live in, resolved from the catalogue (the migration
--     test suite may place them in a scratch schema) — the exact migration
--     008 step (4a) pattern, including the explicit CREATE WITH GRANT OPTION
--     preflight so a mis-identified administrator fails before any ALTER.
SET LOCAL ROLE NONE;

DO $$
DECLARE
  v_schema text;
BEGIN
  SELECT n.nspname::text INTO v_schema
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE p.proname = 'ponte_anchor_artifact_fingerprint'
     AND n.nspname = current_schema();
  IF v_schema IS NULL THEN
    RAISE EXCEPTION 'ponte_anchor_artifact_fingerprint not found in current schema; cannot transfer ownership';
  END IF;
  IF NOT has_schema_privilege(current_user, v_schema, 'CREATE WITH GRANT OPTION') THEN
    RAISE EXCEPTION
      'function ownership transfer requires the connecting administrator to hold CREATE WITH GRANT OPTION on schema % (database owner); current_user (%) does not',
      v_schema, current_user;
  END IF;
  EXECUTE format('GRANT CREATE ON SCHEMA %I TO ponte_anchor_transition', v_schema);
END $$;

-- (4b) Permanent USAGE on `public` for the transition role: the function
--      bodies' references resolve through the pinned search_path, and this
--      grant does not depend on the default PUBLIC USAGE (008 parity).
GRANT USAGE ON SCHEMA public TO ponte_anchor_transition;

-- (b) As `ponte_owner`: transfer ownership of the eight functions.
SET LOCAL ROLE ponte_owner;

DO $$
BEGIN
  ALTER FUNCTION ponte_anchor_artifact_fingerprint(uuid, bytea, numeric, bytea, text, bytea, bytea, bytea)
    OWNER TO ponte_anchor_transition;
  ALTER FUNCTION ponte_claim_anchor_attempt(uuid, bytea, text)
    OWNER TO ponte_anchor_transition;
  ALTER FUNCTION ponte_record_anchor_signed(uuid, bytea, uuid, text, numeric, bytea, bytea, bytea)
    OWNER TO ponte_anchor_transition;
  ALTER FUNCTION ponte_mark_anchor_submitted(uuid, bytea, uuid, text, bytea, bytea)
    OWNER TO ponte_anchor_transition;
  ALTER FUNCTION ponte_record_anchor_failure(uuid, bytea, uuid, text, text, text, text, timestamptz)
    OWNER TO ponte_anchor_transition;
  ALTER FUNCTION ponte_claim_anchor_reconcile(uuid, bytea, text, boolean)
    OWNER TO ponte_anchor_transition;
  ALTER FUNCTION ponte_record_anchor_reconcile_result(uuid, bytea, text, text, bytea, text, text, uuid, text)
    OWNER TO ponte_anchor_transition;
  ALTER FUNCTION ponte_clear_anchor_artifacts(uuid, bytea, bytea, bytea, text, text, text, text, timestamptz, text)
    OWNER TO ponte_anchor_transition;
END $$;

-- (c) As the connecting administrator again: remove the temporary CREATE
--     grant (008 step 4d), targeting the schema resolved from the catalogue.
SET LOCAL ROLE NONE;

DO $$
DECLARE
  v_schema text;
BEGIN
  SELECT n.nspname::text INTO v_schema
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE p.proname = 'ponte_anchor_artifact_fingerprint'
     AND n.nspname = current_schema();
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM ponte_anchor_transition', v_schema);
END $$;

-- (d) Restore the runner's elevated identity for the remainder of the file
--     and for the migration-ledger write that follows (008 step 4e).
SET LOCAL ROLE ponte_owner;

DO $$
DECLARE
  fn text;
  v_owner text;
  v_definer boolean;
  v_config text[];
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'ponte_anchor_artifact_fingerprint',
    'ponte_claim_anchor_attempt',
    'ponte_record_anchor_signed',
    'ponte_mark_anchor_submitted',
    'ponte_record_anchor_failure',
    'ponte_claim_anchor_reconcile',
    'ponte_record_anchor_reconcile_result',
    'ponte_clear_anchor_artifacts'
  ] LOOP
    -- Each function name is unique in `public` (no overloads), so the name
    -- alone identifies the row; the exact identity arguments are asserted
    -- by database-provisioning.ts's Phase 2 verify step and by the
    -- provisioning test suite.
    SELECT p.proowner::regrole::text, p.prosecdef, p.proconfig
      INTO v_owner, v_definer, v_config
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = current_schema()
       AND p.proname = fn
     LIMIT 1;
    IF v_owner IS NULL OR v_owner <> 'ponte_anchor_transition' THEN
      RAISE EXCEPTION 'migration 017: % was not transferred (owner=%)',
        fn, COALESCE(v_owner, 'missing');
    END IF;
    IF fn <> 'ponte_anchor_artifact_fingerprint' AND v_definer <> true THEN
      RAISE EXCEPTION 'migration 017: % must be SECURITY DEFINER', fn;
    END IF;
    IF v_config IS NULL
       OR NOT ('search_path=pg_catalog, public, pg_temp' = ANY(v_config)) THEN
      RAISE EXCEPTION 'migration 017: % must pin search_path', fn;
    END IF;
  END LOOP;

  -- Both trigger functions stay owner-owned, invoker-mode, pinned to
  -- exactly the approved search_path, and unreachable from PUBLIC —
  -- verified from the catalogue here, alongside the eight-function
  -- transfer check above.
  FOREACH fn IN ARRAY ARRAY[
    'enforce_evidence_outbox_transition',
    'enforce_anchor_artifact_clearance_immutable'
  ] LOOP
    SELECT p.proowner::regrole::text, p.prosecdef, p.proconfig
      INTO v_owner, v_definer, v_config
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = current_schema()
       AND p.proname = fn
     LIMIT 1;
    IF v_owner IS NULL OR v_owner <> 'ponte_owner' THEN
      RAISE EXCEPTION 'migration 017: trigger function % must stay owned by ponte_owner (owner=%)',
        fn, COALESCE(v_owner, 'missing');
    END IF;
    IF v_definer THEN
      RAISE EXCEPTION 'migration 017: trigger function % must be invoker mode', fn;
    END IF;
    IF v_config IS NULL
       OR v_config <> ARRAY['search_path=pg_catalog, public, pg_temp']::text[] THEN
      RAISE EXCEPTION 'migration 017: trigger function % must pin exactly the approved search_path (proconfig=%)',
        fn, COALESCE(v_config::text, 'NULL');
    END IF;
    IF has_function_privilege('public',
         quote_ident(current_schema()) || '.' || fn || '()', 'EXECUTE') THEN
      RAISE EXCEPTION 'migration 017: PUBLIC EXECUTE must be revoked on %', fn;
    END IF;
  END LOOP;
END $$;
