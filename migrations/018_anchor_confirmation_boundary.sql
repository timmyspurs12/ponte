-- Migration 018: Trusted confirmation persistence boundary (PR-C, Phase 2C.4).
--
-- Execution context (the runner performs this):
--   `SET LOCAL ROLE ponte_owner; BEGIN; <file>; COMMIT;` — `ponte_owner`
--   creates the function and holds every table this file grants on, so the
--   DDL and the column grants run as the owner. The ownership-transfer block
--   follows migration 017's exact choreography (itself migration 008's):
--   temporarily drop to the connecting administrator
--   (`SET LOCAL ROLE NONE`), hand the administrator a temporary CREATE on
--   the schema the function actually lives in (resolved from the catalogue,
--   because the migration test suite may place it in a scratch schema),
--   elevate back to `ponte_owner` for the transfer, then remove the
--   temporary CREATE. Phase 1 (database-provisioning.ts) has already created
--   `ponte_anchor_confirm` / `ponte_anchor_confirmer` and granted
--   `ponte_owner` membership in `ponte_anchor_confirm` WITH INHERIT FALSE,
--   SET TRUE — the ownership-transfer prerequisite, exactly as for
--   `ponte_anchor_transition` in migration 017 and `ponte_routing_lock` in
--   migration 008. **This migration therefore requires Phase 1 to have run
--   first** (the CI workflow and every provisioning suite do so).
--
-- What this migration adds (the Trusted Confirmation Persistence Boundary):
--
--  1. `ponte_anchor_confirm(...)` — the single SECURITY DEFINER confirmation
--     function, created here owned by `ponte_owner` and transferred to
--     `ponte_anchor_confirm` below. Its body:
--
--       * validates every parameter shape BEFORE any row is read — the
--         block number is an UNCONSTRAINED `numeric` (no `numeric(78,0)`,
--         which would round before validation can see the value) rejected
--         when NULL, NaN, +/-Infinity, negative, fractional, or above
--         2^256-1 (115792089237316195423570985008687907853269984665640564039457584007913129639935);
--         each bytea is NULL-checked before `octet_length` and must be
--         exactly 32/32/32/20 octets; `confirmed_at` must be non-NULL and
--         finite (never +/-infinity);
--       * locks the outbox row with `SELECT ... FOR UPDATE`, so concurrent
--         confirmations of the same row serialize (at most one can succeed);
--       * independently re-reads the persisted evidence row bound to the
--         outbox record and re-validates it — the binding must exist, the
--         chain must be exactly 421614, and the persisted public evidence id
--         must equal the supplied one;
--       * requires the persisted state to be exactly `submitted` and the
--         persisted transaction hash to equal the supplied hash;
--       * updates exactly one row (state + the four confirmation columns +
--         clearing failure metadata), relying on the migration-003/017
--         `enforce_evidence_outbox_transition` trigger to enforce the
--         submitted -> confirmed-only lifecycle and the artifact-column
--         rules. It NEVER writes evidence or artifact columns
--         (`transaction_hash`, `transaction_nonce`, `calldata_hash`,
--         `signed_transaction`) and NEVER bypasses `submitted -> confirmed`.
--
--     Every failure raises a FIXED message with SQLSTATE 22023; parameter
--     values are never echoed. The fixed `confirm_*` texts are the
--     classification vocabulary the confirmation store translates into typed
--     application failures.
--
--  2. The minimum column-level privileges for the function owner
--     (`ponte_anchor_confirm`), granted by `ponte_owner` before the
--     ownership transfer (migration 008 step 3 / migration 017 step 6
--     pattern):
--
--       * evidence_outbox: SELECT on exactly the four columns the body
--         reads (id, evidence_record_id, submission_state,
--         transaction_hash) and UPDATE on exactly the seven columns the
--         UPDATE writes (submission_state, confirmed_at,
--         confirmed_block_number, confirmed_block_hash, attestor_address,
--         last_failure_class, last_failure_at). NOT the four artifact
--         columns; NOT `updated_at` (the migration-002 `touch_updated_at`
--         trigger mutates it — column privileges are checked against the
--         statement's own target list, not trigger-mutated NEW rows).
--       * route_decision_evidence: SELECT on exactly the three columns the
--         body reads (id, public_evidence_id, chain_id). Never INSERT /
--         UPDATE (the deny triggers would refuse anyway).
--
--  3. The EXECUTE matrix — run AFTER the ownership transfer as
--     `ponte_anchor_confirm` itself (the new owner), so the materialized
--     function ACL contains only the owner's own entry and the confirmer's
--     grant: PUBLIC revoked, EXECUTE granted to exactly
--     `ponte_anchor_confirmer`. Doing this post-transfer is deliberate:
--     PostgreSQL materializes the default function ACL (owner EXECUTE +
--     PUBLIC EXECUTE) on the first REVOKE/GRANT, so a pre-transfer grant
--     would leave a stale `ponte_owner:EXECUTE` entry behind after the
--     owner changes. Phase 2 re-asserts this matrix as drift repair and
--     proves it from the catalogue.
--
--  4. Catalogue verification, failing closed on any deviation: wrong
--     owner, lost SECURITY DEFINER, a search_path that is not exactly the
--     approved pin, signature drift, a PUBLIC EXECUTE that reappeared, a
--     missing confirmer EXECUTE, a missing or mis-optioned transfer
--     membership, or any membership on the confirmer in either direction.
--
-- What this migration deliberately does NOT do:
--
--  * No change to migration 017, to `enforce_evidence_outbox_transition`,
--    or to any existing role's privileges (`ponte_app`, `ponte_app_login`,
--    `ponte_anchor_operator`, `ponte_anchor_transition` keep exactly what
--    they have).
--  * No confirmation credentials, no hosted provisioning, no worker: the
--    confirmer URL (`PONTE_ANCHOR_CONFIRMATION_DATABASE_URL`) belongs to a
--    future dedicated confirmation worker and is never read here.
--  * No cryptographic verification of block metadata — that stays with the
--    application-side trusted pipeline and the future worker; this file is
--    the database write boundary only.

-- ---------------------------------------------------------------------------
-- 1. The confirmation function. SECURITY DEFINER with a pinned search_path,
--    so every unqualified reference resolves through
--    `pg_catalog, public, pg_temp` and no search_path hijack can redirect
--    the body. Owned (after section 3) by `ponte_anchor_confirm`, the
--    hardened NOLOGIN role.
-- ---------------------------------------------------------------------------
CREATE FUNCTION ponte_anchor_confirm(
  p_outbox_id uuid,
  p_evidence_public_id bytea,
  p_transaction_hash bytea,
  p_confirmed_at timestamp with time zone,
  p_confirmed_block_number numeric,
  p_confirmed_block_hash bytea,
  p_attestor_address bytea
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_row record;
  v_evidence record;
  v_count integer;
BEGIN
  -- (1) Parameter shapes, validated before any row is touched. Fixed
  --     messages, fixed SQLSTATE, no parameter values in the text.
  IF p_outbox_id IS NULL THEN
    RAISE EXCEPTION 'confirm_outbox_id_required'
      USING ERRCODE = '22023';
  END IF;

  -- bytea: NULL rejected explicitly BEFORE octet_length (which would return
  -- NULL and silently fail the size comparison), then the exact size.
  IF p_evidence_public_id IS NULL THEN
    RAISE EXCEPTION 'confirm_evidence_public_id_invalid'
      USING ERRCODE = '22023';
  END IF;
  IF octet_length(p_evidence_public_id) <> 32 THEN
    RAISE EXCEPTION 'confirm_evidence_public_id_invalid'
      USING ERRCODE = '22023';
  END IF;

  IF p_transaction_hash IS NULL THEN
    RAISE EXCEPTION 'confirm_transaction_hash_invalid'
      USING ERRCODE = '22023';
  END IF;
  IF octet_length(p_transaction_hash) <> 32 THEN
    RAISE EXCEPTION 'confirm_transaction_hash_invalid'
      USING ERRCODE = '22023';
  END IF;

  IF p_confirmed_block_hash IS NULL THEN
    RAISE EXCEPTION 'confirm_block_hash_invalid'
      USING ERRCODE = '22023';
  END IF;
  IF octet_length(p_confirmed_block_hash) <> 32 THEN
    RAISE EXCEPTION 'confirm_block_hash_invalid'
      USING ERRCODE = '22023';
  END IF;

  IF p_attestor_address IS NULL THEN
    RAISE EXCEPTION 'confirm_attestor_address_invalid'
      USING ERRCODE = '22023';
  END IF;
  IF octet_length(p_attestor_address) <> 20 THEN
    RAISE EXCEPTION 'confirm_attestor_address_invalid'
      USING ERRCODE = '22023';
  END IF;

  -- Timestamp: non-NULL and finite. PostgreSQL's +/-infinity timestamptz
  -- values are valid values of the type but never valid confirmation
  -- metadata.
  IF p_confirmed_at IS NULL
     OR p_confirmed_at = 'infinity'::timestamptz
     OR p_confirmed_at = '-infinity'::timestamptz THEN
    RAISE EXCEPTION 'confirm_timestamp_invalid'
      USING ERRCODE = '22023';
  END IF;

  -- Block number: an UNCONSTRAINED numeric (deliberately not
  -- numeric(78,0), which rounds silently before any check below can see
  -- the value). Reject NULL, NaN, both infinities, negative values,
  -- fractional values, and anything above 2^256 - 1. The comparisons are
  -- safe for every numeric value: NaN equals NaN in numeric comparisons
  -- (and is caught by its own term), Infinity sorts above every finite
  -- value, and trunc() is exact for numeric.
  IF p_confirmed_block_number IS NULL
     OR p_confirmed_block_number = 'NaN'::numeric
     OR p_confirmed_block_number = 'Infinity'::numeric
     OR p_confirmed_block_number = '-Infinity'::numeric
     OR p_confirmed_block_number < 0
     OR p_confirmed_block_number <> trunc(p_confirmed_block_number)
     OR p_confirmed_block_number
        > 115792089237316195423570985008687907853269984665640564039457584007913129639935 THEN
    RAISE EXCEPTION 'confirm_block_number_invalid'
      USING ERRCODE = '22023';
  END IF;

  -- (2) Lock the outbox row. Concurrent confirmations of the same row
  --     serialize here: the second caller blocks until the first commits,
  --     then observes the confirmed state below and fails.
  SELECT o.id,
         o.evidence_record_id,
         o.submission_state,
         o.transaction_hash
    INTO v_row
    FROM evidence_outbox o
   WHERE o.id = p_outbox_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'confirm_outbox_not_found'
      USING ERRCODE = '22023';
  END IF;

  -- (3) Independently re-read the persisted evidence record bound to this
  --     outbox row and re-validate it: the binding must exist, the chain
  --     must be exactly Arbitrum Sepolia (421614), and the persisted public
  --     evidence id must equal the id supplied by the caller. Only the
  --     three granted columns are selected — a `SELECT *` would fail the
  --     column-level privilege check.
  SELECT e.id,
         e.public_evidence_id,
         e.chain_id
    INTO v_evidence
    FROM route_decision_evidence e
   WHERE e.id = v_row.evidence_record_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'confirm_evidence_binding_missing'
      USING ERRCODE = '22023';
  END IF;
  IF v_evidence.chain_id <> 421614 THEN
    RAISE EXCEPTION 'confirm_chain_mismatch'
      USING ERRCODE = '22023';
  END IF;
  IF v_evidence.public_evidence_id <> p_evidence_public_id THEN
    RAISE EXCEPTION 'confirm_evidence_public_id_mismatch'
      USING ERRCODE = '22023';
  END IF;

  -- (4) Lifecycle and transaction binding: exactly `submitted`, and the
  --     persisted transaction hash must equal the supplied hash. A repeated
  --     confirmation (state now `confirmed`) fails here, as does a proof
  --     for a different transaction.
  IF v_row.submission_state <> 'submitted' THEN
    RAISE EXCEPTION 'confirm_state_not_submitted'
      USING ERRCODE = '22023';
  END IF;
  IF v_row.transaction_hash IS NULL THEN
    RAISE EXCEPTION 'confirm_transaction_hash_missing'
      USING ERRCODE = '22023';
  END IF;
  IF v_row.transaction_hash <> p_transaction_hash THEN
    RAISE EXCEPTION 'confirm_transaction_hash_mismatch'
      USING ERRCODE = '22023';
  END IF;

  -- (5) The authoritative write. The WHERE restates state + transaction
  --     hash, so exactly one eligible row can match (the row lock already
  --     excludes concurrent writers; the guard also makes the intent
  --     explicit). Only state, the four confirmation columns and the
  --     failure metadata are written — never an evidence or artifact
  --     column. The migration-017 `enforce_evidence_outbox_transition`
  --     trigger fires on this UPDATE and enforces submitted -> confirmed
  --     plus the artifact-column rules; the body never writes artifacts,
  --     so the trigger's all-or-nothing rule sees an unchanged set.
  UPDATE evidence_outbox
     SET submission_state = 'confirmed',
         confirmed_at = p_confirmed_at,
         confirmed_block_number = p_confirmed_block_number,
         confirmed_block_hash = p_confirmed_block_hash,
         attestor_address = p_attestor_address,
         last_failure_class = NULL,
         last_failure_at = NULL
   WHERE id = p_outbox_id
     AND submission_state = 'submitted'
     AND transaction_hash = p_transaction_hash;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'confirm_not_applied'
      USING ERRCODE = '22023';
  END IF;
END
$function$;

-- ---------------------------------------------------------------------------
-- 2. Minimum column-level privileges for the function owner
--    (`ponte_anchor_confirm`), granted by `ponte_owner` before the
--    ownership transfer — the migration 008 step (3) / migration 017 step
--    (6) pattern. The SECURITY DEFINER body runs as the confirm role, so
--    every column it reads, locks, or writes must be granted here (Phase 2
--    verifies the exact matrix from the catalogue and fails closed on any
--    deviation). Exactly what the body touches:
--
--    * evidence_outbox: SELECT on the four columns read (including the
--      `FOR UPDATE` lock and the UPDATE's WHERE), UPDATE on the seven
--      columns written. No privilege on the four artifact columns
--      (transaction_nonce, calldata_hash, transaction_hash,
--      signed_transaction), none on updated_at (the migration-002 trigger
--      sets it), and no INSERT/DELETE/REFERENCES/TRIGGER privileges or
--      bulk table-wipe capability.
--    * route_decision_evidence: SELECT on the three columns read. Never
--      INSERT/UPDATE/DELETE.
-- ---------------------------------------------------------------------------
GRANT SELECT (id, evidence_record_id, submission_state, transaction_hash)
  ON evidence_outbox TO ponte_anchor_confirm;
GRANT UPDATE (
  submission_state, confirmed_at, confirmed_block_number,
  confirmed_block_hash, attestor_address, last_failure_class, last_failure_at
) ON evidence_outbox TO ponte_anchor_confirm;
GRANT SELECT (id, public_evidence_id, chain_id)
  ON route_decision_evidence TO ponte_anchor_confirm;

-- ---------------------------------------------------------------------------
-- 3. Ownership transfer: ponte_anchor_confirm(...) -> `ponte_anchor_confirm`,
--    mirroring migration 017's choreography exactly.
--
--    Phase 1 has granted `ponte_owner` membership in `ponte_anchor_confirm`
--    WITH INHERIT FALSE, SET TRUE (the migration 008 prerequisite), so the
--    `ALTER FUNCTION ... OWNER TO` below is permitted.
-- ---------------------------------------------------------------------------

-- (a) As the connecting administrator: temporary CREATE on the schema the
--     function actually lives in, resolved from the catalogue (the migration
--     test suite may place it in a scratch schema) — the exact migration
--     017 section 8 pattern, including the explicit CREATE WITH GRANT
--     OPTION preflight so a mis-identified administrator fails before any
--     ALTER.
SET LOCAL ROLE NONE;

DO $$
DECLARE
  v_schema text;
BEGIN
  SELECT n.nspname::text INTO v_schema
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE p.proname = 'ponte_anchor_confirm'
     AND n.nspname = current_schema();
  IF v_schema IS NULL THEN
    RAISE EXCEPTION 'ponte_anchor_confirm not found in current schema; cannot transfer ownership';
  END IF;
  IF NOT has_schema_privilege(current_user, v_schema, 'CREATE WITH GRANT OPTION') THEN
    RAISE EXCEPTION
      'function ownership transfer requires the connecting administrator to hold CREATE WITH GRANT OPTION on schema % (database owner); current_user (%) does not',
      v_schema, current_user;
  END IF;
  EXECUTE format('GRANT CREATE ON SCHEMA %I TO ponte_anchor_confirm', v_schema);
  -- Permanent USAGE for the confirm role on the schema the function and
  -- the lifecycle tables actually live in: section 4 runs as this role and
  -- resolves the function unqualified, which requires USAGE on every
  -- search_path schema (the migration test suite may use a scratch
  -- schema). The grant survives the (d) CREATE revocation below.
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO ponte_anchor_confirm', v_schema);
END $$;

-- (b) Permanent USAGE on `public` for the confirm role as well: the
--     function body's unqualified table references resolve through the
--     pinned search_path `pg_catalog, public, pg_temp`, and this grant
--     does not depend on the default PUBLIC USAGE (017 parity). On the
--     primary database this is the same schema as (a) resolved.
GRANT USAGE ON SCHEMA public TO ponte_anchor_confirm;

-- (c) As `ponte_owner`: transfer ownership of the function.
SET LOCAL ROLE ponte_owner;

ALTER FUNCTION ponte_anchor_confirm(uuid, bytea, bytea, timestamptz, numeric, bytea, bytea)
  OWNER TO ponte_anchor_confirm;

-- (d) As the connecting administrator again: remove the temporary CREATE
--     grant (017 section 8 pattern), targeting the schema resolved from the
--     catalogue.
SET LOCAL ROLE NONE;

DO $$
DECLARE
  v_schema text;
BEGIN
  SELECT n.nspname::text INTO v_schema
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE p.proname = 'ponte_anchor_confirm'
     AND n.nspname = current_schema();
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM ponte_anchor_confirm', v_schema);
END $$;

-- (e) Restore the runner's elevated identity for the remainder of the file
--     and for the migration-ledger write that follows.
SET LOCAL ROLE ponte_owner;

-- ---------------------------------------------------------------------------
-- 4. EXECUTE matrix, granted AFTER the transfer as `ponte_anchor_confirm`
--    itself (reachable because Phase 1 made `ponte_owner` a member WITH
--    SET TRUE). PUBLIC is revoked and EXECUTE is granted to exactly
--    `ponte_anchor_confirmer` — the single approved grantee. No
--    application, provider or operator role is granted anything; Phase 2
--    re-asserts this matrix as drift repair and verifies it from the
--    catalogue.
-- ---------------------------------------------------------------------------
SET LOCAL ROLE ponte_anchor_confirm;

REVOKE EXECUTE ON FUNCTION ponte_anchor_confirm(uuid, bytea, bytea, timestamptz, numeric, bytea, bytea)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ponte_anchor_confirm(uuid, bytea, bytea, timestamptz, numeric, bytea, bytea)
  TO ponte_anchor_confirmer;

-- The check itself needs no privilege beyond catalogue visibility; it runs
-- as the owner role and then hands the identity back.
DO $$
BEGIN
  IF has_function_privilege(
       'public',
       'ponte_anchor_confirm(uuid, bytea, bytea, timestamptz, numeric, bytea, bytea)',
       'EXECUTE'
     ) THEN
    RAISE EXCEPTION 'PUBLIC EXECUTE must be revoked on ponte_anchor_confirm(uuid, bytea, bytea, timestamptz, numeric, bytea, bytea)';
  END IF;
  IF NOT has_function_privilege(
       'ponte_anchor_confirmer',
       'ponte_anchor_confirm(uuid, bytea, bytea, timestamptz, numeric, bytea, bytea)',
       'EXECUTE'
     ) THEN
    RAISE EXCEPTION 'ponte_anchor_confirmer must hold EXECUTE on ponte_anchor_confirm(uuid, bytea, bytea, timestamptz, numeric, bytea, bytea)';
  END IF;
END $$;

SET LOCAL ROLE ponte_owner;

-- ---------------------------------------------------------------------------
-- 5. Catalogue verification, from `ponte_owner` after the transfer. Fail
--    closed on any deviation: wrong owner, lost SECURITY DEFINER, a
--    search_path that is not exactly the approved pin, signature drift, a
--    PUBLIC EXECUTE that reappeared, a missing confirmer EXECUTE, a
--    non-owner EXECUTE entry, a missing or mis-optioned transfer
--    membership, or any membership on the confirmer in either direction.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_owner text;
  v_definer boolean;
  v_config text[];
  v_args text;
  v_result text;
  v_unexpected int;
BEGIN
  SELECT p.proowner::regrole::text,
         p.prosecdef,
         p.proconfig,
         pg_get_function_identity_arguments(p.oid),
         pg_get_function_result(p.oid)
    INTO v_owner, v_definer, v_config, v_args, v_result
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = current_schema()
     AND p.proname = 'ponte_anchor_confirm'
   LIMIT 1;

  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'migration 018: ponte_anchor_confirm is missing from schema %', current_schema();
  END IF;
  IF v_owner <> 'ponte_anchor_confirm' THEN
    RAISE EXCEPTION 'migration 018: ponte_anchor_confirm was not transferred (owner=%)', v_owner;
  END IF;
  IF v_definer <> true THEN
    RAISE EXCEPTION 'migration 018: ponte_anchor_confirm must be SECURITY DEFINER';
  END IF;
  IF v_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp']::text[] THEN
    RAISE EXCEPTION 'migration 018: ponte_anchor_confirm must pin search_path exactly to pg_catalog, public, pg_temp (proconfig=%)',
      COALESCE(v_config::text, '<NULL>');
  END IF;
  IF v_args IS DISTINCT FROM
     'p_outbox_id uuid, p_evidence_public_id bytea, p_transaction_hash bytea, p_confirmed_at timestamp with time zone, p_confirmed_block_number numeric, p_confirmed_block_hash bytea, p_attestor_address bytea' THEN
    RAISE EXCEPTION 'migration 018: ponte_anchor_confirm has drifted identity arguments (%)', v_args;
  END IF;
  IF v_result <> 'void' THEN
    RAISE EXCEPTION 'migration 018: ponte_anchor_confirm must return void (result=%)', v_result;
  END IF;

  IF has_function_privilege(
       'public',
       'ponte_anchor_confirm(uuid, bytea, bytea, timestamptz, numeric, bytea, bytea)',
       'EXECUTE'
     ) THEN
    RAISE EXCEPTION 'migration 018: PUBLIC EXECUTE must stay revoked on ponte_anchor_confirm';
  END IF;
  IF NOT has_function_privilege(
       'ponte_anchor_confirmer',
       'ponte_anchor_confirm(uuid, bytea, bytea, timestamptz, numeric, bytea, bytea)',
       'EXECUTE'
     ) THEN
    RAISE EXCEPTION 'migration 018: ponte_anchor_confirmer must hold EXECUTE on ponte_anchor_confirm';
  END IF;
  -- The explicit function ACL, materialized by section 4, must contain no
  -- EXECUTE grantee other than the owner itself and the confirmer — a
  -- stale pre-transfer entry (e.g. `ponte_owner`) or any application /
  -- provider / operator grantee is drift and fails here.
  SELECT count(*)
    INTO v_unexpected
    FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(p.proacl) a
   WHERE p.oid = to_regprocedure(
           'ponte_anchor_confirm(uuid, bytea, bytea, timestamptz, numeric, bytea, bytea)')
     AND a.privilege_type = 'EXECUTE'
     AND a.grantee::regrole::text <> 'ponte_anchor_confirm'
     AND a.grantee::regrole::text <> 'ponte_anchor_confirmer';
  IF v_unexpected <> 0 THEN
    RAISE EXCEPTION 'migration 018: ponte_anchor_confirm has % unexpected EXECUTE ACL entr(y/ies)', v_unexpected;
  END IF;

  -- The transfer membership: exactly one capability-bearing row,
  -- `ponte_owner` in `ponte_anchor_confirm` with INHERIT FALSE, SET TRUE,
  -- ADMIN FALSE — every hop of the migration path must be SET-enabled, and
  -- the administrative relationship is limited to owner <-> function owner.
  -- Provisioner identities (the fixture administrators the provisioning
  -- suites run Phase 1 as) may additionally hold ADMIN OPTION-only rows —
  -- INHERIT FALSE, SET FALSE, ADMIN TRUE — which grant them no capability
  -- on the role itself, only the ability to manage grants. Any other row,
  -- and any extra INHERIT or SET option on the owner row, is rejected.
  SELECT count(*)
    INTO v_unexpected
    FROM pg_auth_members am
   WHERE am.roleid = 'ponte_anchor_confirm'::regrole
     AND NOT (
       (am.member = 'ponte_owner'::regrole
        AND am.inherit_option = false
        AND am.set_option = true
        AND am.admin_option = false)
       OR
       (am.inherit_option = false
        AND am.set_option = false
        AND am.admin_option = true)
     );
  IF v_unexpected <> 0 THEN
    RAISE EXCEPTION 'migration 018: ponte_anchor_confirm has % membership row(s) outside the owner transfer membership and provisioner ADMIN OPTION rows', v_unexpected;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_auth_members am
     WHERE am.roleid = 'ponte_anchor_confirm'::regrole
       AND am.member = 'ponte_owner'::regrole
       AND am.inherit_option = false
       AND am.set_option = true
       AND am.admin_option = false
  ) THEN
    RAISE EXCEPTION 'migration 018: ponte_owner must be a member of ponte_anchor_confirm with INHERIT FALSE, SET TRUE, ADMIN FALSE';
  END IF;

  -- Leaf property in both directions for the EXECUTE-only confirmer: no
  -- memberships held by it (it can never reach a privileged role via SET
  -- ROLE or inherit privileges from one), and no memberships granted to
  -- it beyond provisioner ADMIN OPTION-only rows (INHERIT FALSE, SET
  -- FALSE, ADMIN TRUE) — the fixture administrators the provisioning
  -- suites run Phase 1 as, which confer no capability on the role.
  IF EXISTS (
    SELECT 1 FROM pg_auth_members am
     WHERE am.member = 'ponte_anchor_confirmer'::regrole
        OR (am.roleid = 'ponte_anchor_confirmer'::regrole
            AND NOT (am.inherit_option = false
                     AND am.set_option = false
                     AND am.admin_option = true))
  ) THEN
    RAISE EXCEPTION 'migration 018: ponte_anchor_confirmer must be a leaf role with no memberships in either direction (provisioner ADMIN OPTION rows excepted)';
  END IF;
END $$;
