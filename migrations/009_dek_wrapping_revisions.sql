-- Phase 2D.2.3: persisted DEK wrapping revisions.
--
-- Problem this migration solves: a DEK wrapped under an old KMS key version
-- must be rewrapped under the provider's current write version without ever
-- mutating the immutable `route_decision_evidence` row. The rewrap history is
-- therefore persisted in a separate append-only sidecar table, one row per
-- wrapping revision, chained by exact predecessors.
--
-- Revision model:
--
--   * Revision 1 is IMPLICIT. It is the wrapped DEK and KMS metadata already
--     persisted on the immutable evidence row. No sidecar row is created for
--     it, and no backfill row is ever inserted.
--   * Revision 2 is the first sidecar row. Its `previous_revision_id` is
--     NULL: its source is the evidence row itself.
--   * Revisions greater than 2 carry a non-NULL `previous_revision_id` that
--     must reference the exact predecessor row (revision N-1 of the SAME
--     evidence record). Gaps, forks and cross-evidence predecessors are
--     rejected by the chain validator and by the table constraints.
--
-- Every revision row records the operation key (32 random bytes, UNIQUE),
-- the source revision it supersedes, the SHA-256 digest of the source
-- wrapped DEK (computed and verified by the worker — SQL cannot hash), the
-- new wrapped DEK, the reviewed KMS metadata tuple, and the
-- `supersedes_kms_key_version` chain invariant.
--
-- DDL names are intentionally unqualified (they resolve through the session
-- search_path, matching migrations 001-008); the function bodies keep
-- `public.`-qualified table refs so the security-definer execution is pinned
-- to the real tables regardless of the caller's search_path.
--
-- Execution context (load-bearing):
--
-- `applyMigrations()` runs this file inside one transaction with
-- `SET LOCAL ROLE ponte_owner`, so the statements that create the table, the
-- functions and the trigger execute as `ponte_owner`. The file DOES issue its
-- own role switches for the ownership transfer: it temporarily drops to the
-- connecting administrator to grant the target the CREATE and the temporary
-- SET-enabled membership the transfer needs, returns to `ponte_owner` to run
-- the `ALTER FUNCTION ... OWNER TO` statements, then drops to the administrator
-- again to remove both temporary grants. All switches are transaction-scoped
-- (`SET LOCAL`), so the connection is never left elevated and the ledger
-- INSERT still runs as `ponte_owner`. This is the tested non-superuser
-- ownership transfer; it works whether the connecting identity is the bootstrap
-- superuser or a non-superuser CREATEROLE administrator.
--
-- The roles `ponte_dek_rewrap` (NOLOGIN function owner) and
-- `ponte_rewrap_operator` (LOGIN NOINHERIT worker identity) are created by
-- Phase 1 provisioning, which runs BEFORE migrations; this file references
-- them for grants and the ownership transfer.
--
-- Privilege boundary:
--
--   1. Create the table, the four functions and the trigger function as
--      `ponte_owner`. `ponte_owner` owns them, which is what makes steps 2
--      and 3 possible.
--   2. Revoke PUBLIC EXECUTE on all four functions *while `ponte_owner` still
--      owns them*. ACL changes require object ownership; after the transfer
--      `ponte_owner` could no longer revoke without SET ROLE.
--   3. Grant the minimum privileges the SECURITY DEFINER bodies need:
--      `ponte_dek_rewrap` receives column-scoped SELECT on the evidence
--      columns the functions read and table-level SELECT, INSERT on the
--      sidecar (it is the function owner and the only role that may read or
--      write wrapped DEK bytes); `ponte_rewrap_operator` receives EXECUTE on
--      exactly the three public worker functions (the active read, the
--      history read and the append). The internal validator receives NO
--      runtime grant: it is callable only by the owner (the append function).
--   4. Grant `ponte_dek_rewrap` explicit `USAGE ON SCHEMA public` (permanent),
--      a TEMPORARY `CREATE` on the functions' actual schema (resolved from the
--      catalogue, not hardcoded to `public`, so the transfer works whether the
--      functions live in `public` or a scratch schema), and a TEMPORARY
--      SET-enabled membership in `ponte_dek_rewrap` for `ponte_owner`, then
--      transfer ownership of the four functions to it. The temporary CREATE,
--      the USAGE grant and the temporary membership are issued by the
--      connecting administrator (`SET LOCAL ROLE NONE`, the database owner);
--      the `ALTER FUNCTION ... OWNER TO` statements run as `ponte_owner`
--      (`SET LOCAL ROLE ponte_owner`), which owns the functions and now holds
--      the SET-enabled membership in the target. After the transfer, the
--      temporary CREATE and the temporary membership are removed, and
--      PostgreSQL's `aclnewowner()` has rewritten every ACL entry so the
--      grantor of all seven entries is `ponte_dek_rewrap`, which is left a
--      leaf role with zero members in both directions.
--
-- Atomicity: the runner applies this file inside its single migration
-- transaction; any failure rolls back the whole file, so a half-applied
-- migration can never be recorded. The `SET LOCAL` role changes in this file
-- are transaction-scoped and never leak past the transaction.

-- (1) The append-only sidecar table.
CREATE TABLE dek_wrapping_revision (
  id uuid PRIMARY KEY,
  evidence_record_id uuid NOT NULL REFERENCES route_decision_evidence(id),
  revision smallint NOT NULL CHECK (revision >= 2),
  operation_key bytea NOT NULL UNIQUE
    CHECK (octet_length(operation_key) = 32),
  source_revision smallint NOT NULL CHECK (source_revision >= 1),
  source_wrapped_dek_digest bytea NOT NULL
    CHECK (octet_length(source_wrapped_dek_digest) = 32),
  wrapped_dek bytea NOT NULL CHECK (octet_length(wrapped_dek) > 0),
  kms_provider text NOT NULL CHECK (kms_provider <> ''),
  kms_key_reference text NOT NULL CHECK (kms_key_reference <> ''),
  kms_key_version text NOT NULL CHECK (kms_key_version <> ''),
  wrapped_dek_algorithm text NOT NULL CHECK (wrapped_dek_algorithm <> ''),
  wrapped_dek_format text NOT NULL CHECK (wrapped_dek_format <> ''),
  supersedes_kms_key_version text NOT NULL
    CHECK (supersedes_kms_key_version <> ''),
  previous_revision_id uuid REFERENCES dek_wrapping_revision(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (evidence_record_id, revision),
  CHECK (
    (revision = 2 AND previous_revision_id IS NULL)
    OR (revision > 2 AND previous_revision_id IS NOT NULL)
  )
);

CREATE INDEX dek_wrapping_revision_evidence_revision
  ON dek_wrapping_revision(evidence_record_id, revision);

-- (2) Append-only immutability. The sidecar is append-only: rows are never
--     updated or deleted. The trigger is owned by `ponte_owner` like every
--     other deny trigger; `ponte_dek_rewrap` never needs to mutate a row.
CREATE FUNCTION deny_dek_wrapping_revision_mutation() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'DEK wrapping revisions are immutable';
END $fn$;

CREATE TRIGGER immutable_dek_wrapping_revision
  BEFORE UPDATE OR DELETE ON dek_wrapping_revision
  FOR EACH ROW EXECUTE FUNCTION deny_dek_wrapping_revision_mutation();

-- (3) The shared revision row shape returned by the three read functions.
--     Revision 1 is synthesised from the immutable evidence row; revisions
--     2..N are sidecar rows. The identity columns are included so a worker
--     holding only the operator credential can reconstruct the canonical AAD
--     from the function output alone, without any direct table access.

-- (4) Internal chain validator. STABLE: it only reads the catalogue and the
--     sidecar; it never writes. Validates that the persisted revisions of one
--     evidence record form a contiguous linear chain rooted at revision 2:
--     revision 2 has a NULL predecessor, every revision N > 2 references the
--     exact row with revision N-1 of the SAME evidence record, and no gaps or
--     forks exist. Raises on any violation; the read functions and the append
--     function call it so an invalid history fails closed everywhere.
CREATE FUNCTION ponte_validate_dek_wrapping_chain(
    p_evidence_record_id uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
STABLE
AS $fn$
DECLARE
  v_row record;
  v_expected smallint;
  v_previous uuid;
BEGIN
  FOR v_row IN
    SELECT r.revision, r.previous_revision_id
      FROM public.dek_wrapping_revision r
     WHERE r.evidence_record_id = p_evidence_record_id
     ORDER BY r.revision
  LOOP
    -- The chain must start at revision 2 with a NULL predecessor.
    IF v_row.revision = 2 AND v_row.previous_revision_id IS NOT NULL THEN
      RAISE EXCEPTION
        'invalid DEK wrapping chain: revision 2 must have a NULL predecessor';
    END IF;
    -- Every revision above 2 must reference the exact predecessor.
    IF v_row.revision > 2 THEN
      SELECT r2.revision, r2.id
        INTO v_expected, v_previous
        FROM public.dek_wrapping_revision r2
       WHERE r2.id = v_row.previous_revision_id;
      IF v_previous IS NULL THEN
        RAISE EXCEPTION
          'invalid DEK wrapping chain: revision % references a missing predecessor',
          v_row.revision;
      END IF;
      IF v_expected <> v_row.revision - 1 THEN
        RAISE EXCEPTION
          'invalid DEK wrapping chain: revision % references revision %, expected %',
          v_row.revision, v_expected, v_row.revision - 1;
      END IF;
      -- The predecessor must belong to the SAME evidence record.
      IF EXISTS (
        SELECT 1 FROM public.dek_wrapping_revision r3
         WHERE r3.id = v_row.previous_revision_id
           AND r3.evidence_record_id <> p_evidence_record_id
      ) THEN
        RAISE EXCEPTION
          'invalid DEK wrapping chain: revision % references a predecessor of another evidence record',
          v_row.revision;
      END IF;
    END IF;
  END LOOP;
END $fn$;

-- (5) Active wrapping read. STABLE. Returns exactly one row: revision 1
--     synthesised from the immutable evidence row when no sidecar revision
--     exists, otherwise the highest sidecar revision. Zero rows when the
--     evidence record does not exist.
CREATE FUNCTION ponte_get_active_dek_wrapping(
    p_evidence_record_id uuid
) RETURNS TABLE (
    revision smallint,
    operation_key bytea,
    source_revision smallint,
    source_wrapped_dek_digest bytea,
    wrapped_dek bytea,
    kms_provider text,
    kms_key_reference text,
    kms_key_version text,
    wrapped_dek_algorithm text,
    wrapped_dek_format text,
    supersedes_kms_key_version text,
    previous_revision_id uuid,
    business_id uuid,
    invoice_id uuid,
    quote_id uuid,
    public_evidence_id bytea,
    evidence_schema_version smallint,
    chain_id numeric,
    registry_address bytea
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
STABLE
AS $fn$
DECLARE
  v_evidence record;
  v_active record;
BEGIN
  SELECT e.id, e.business_id, e.invoice_id, e.quote_id,
         e.public_evidence_id, e.evidence_schema_version,
         e.chain_id, e.registry_address,
         e.wrapped_dek, e.kms_provider, e.kms_key_reference,
         e.kms_key_version, e.wrapped_dek_algorithm, e.wrapped_dek_format
    INTO v_evidence
    FROM public.route_decision_evidence e
   WHERE e.id = p_evidence_record_id;
  IF v_evidence.id IS NULL THEN
    RETURN;
  END IF;

  SELECT r.revision, r.operation_key, r.source_revision,
         r.source_wrapped_dek_digest, r.wrapped_dek, r.kms_provider,
         r.kms_key_reference, r.kms_key_version, r.wrapped_dek_algorithm,
         r.wrapped_dek_format, r.supersedes_kms_key_version,
         r.previous_revision_id
    INTO v_active
    FROM public.dek_wrapping_revision r
   WHERE r.evidence_record_id = p_evidence_record_id
   ORDER BY r.revision DESC
   LIMIT 1;

  IF v_active.revision IS NULL THEN
    -- Revision 1: the implicit revision persisted on the evidence row.
    RETURN QUERY
      SELECT 1::smallint AS revision,
             NULL::bytea AS operation_key,
             NULL::smallint AS source_revision,
             NULL::bytea AS source_wrapped_dek_digest,
             v_evidence.wrapped_dek,
             v_evidence.kms_provider,
             v_evidence.kms_key_reference,
             v_evidence.kms_key_version,
             v_evidence.wrapped_dek_algorithm,
             v_evidence.wrapped_dek_format,
             NULL::text AS supersedes_kms_key_version,
             NULL::uuid AS previous_revision_id,
             v_evidence.business_id,
             v_evidence.invoice_id,
             v_evidence.quote_id,
             v_evidence.public_evidence_id,
             v_evidence.evidence_schema_version,
             v_evidence.chain_id,
             v_evidence.registry_address;
  ELSE
    -- Validate the full chain before exposing the active state: an invalid
    -- history fails closed here, never returning a partial view.
    PERFORM ponte_validate_dek_wrapping_chain(p_evidence_record_id);
    RETURN QUERY
      SELECT v_active.revision,
             v_active.operation_key,
             v_active.source_revision,
             v_active.source_wrapped_dek_digest,
             v_active.wrapped_dek,
             v_active.kms_provider,
             v_active.kms_key_reference,
             v_active.kms_key_version,
             v_active.wrapped_dek_algorithm,
             v_active.wrapped_dek_format,
             v_active.supersedes_kms_key_version,
             v_active.previous_revision_id,
             v_evidence.business_id,
             v_evidence.invoice_id,
             v_evidence.quote_id,
             v_evidence.public_evidence_id,
             v_evidence.evidence_schema_version,
             v_evidence.chain_id,
             v_evidence.registry_address;
  END IF;
END $fn$;

-- (6) Full history read. STABLE. Returns revision 1 (synthesised from the
--     evidence row) followed by every sidecar revision in ascending order,
--     so a worker can verify every persisted historical digest. Zero rows
--     when the evidence record does not exist. The full chain is validated
--     first: an invalid history fails closed instead of returning a partial
--     sequence.
CREATE FUNCTION ponte_get_dek_wrapping_history(
    p_evidence_record_id uuid
) RETURNS TABLE (
    revision smallint,
    operation_key bytea,
    source_revision smallint,
    source_wrapped_dek_digest bytea,
    wrapped_dek bytea,
    kms_provider text,
    kms_key_reference text,
    kms_key_version text,
    wrapped_dek_algorithm text,
    wrapped_dek_format text,
    supersedes_kms_key_version text,
    previous_revision_id uuid,
    business_id uuid,
    invoice_id uuid,
    quote_id uuid,
    public_evidence_id bytea,
    evidence_schema_version smallint,
    chain_id numeric,
    registry_address bytea
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
STABLE
AS $fn$
DECLARE
  v_evidence record;
BEGIN
  SELECT e.id, e.business_id, e.invoice_id, e.quote_id,
         e.public_evidence_id, e.evidence_schema_version,
         e.chain_id, e.registry_address,
         e.wrapped_dek, e.kms_provider, e.kms_key_reference,
         e.kms_key_version, e.wrapped_dek_algorithm, e.wrapped_dek_format
    INTO v_evidence
    FROM public.route_decision_evidence e
   WHERE e.id = p_evidence_record_id;
  IF v_evidence.id IS NULL THEN
    RETURN;
  END IF;

  PERFORM ponte_validate_dek_wrapping_chain(p_evidence_record_id);

  -- Revision 1: the implicit revision persisted on the evidence row.
  RETURN QUERY
    SELECT 1::smallint AS revision,
           NULL::bytea AS operation_key,
           NULL::smallint AS source_revision,
           NULL::bytea AS source_wrapped_dek_digest,
           v_evidence.wrapped_dek,
           v_evidence.kms_provider,
           v_evidence.kms_key_reference,
           v_evidence.kms_key_version,
           v_evidence.wrapped_dek_algorithm,
           v_evidence.wrapped_dek_format,
           NULL::text AS supersedes_kms_key_version,
           NULL::uuid AS previous_revision_id,
           v_evidence.business_id,
           v_evidence.invoice_id,
           v_evidence.quote_id,
           v_evidence.public_evidence_id,
           v_evidence.evidence_schema_version,
           v_evidence.chain_id,
           v_evidence.registry_address;

  -- Revisions 2..N in ascending order. Every expression is explicitly cast
  -- to the declared column type so the RETURN QUERY inferred types match.
  RETURN QUERY
    SELECT r.revision::smallint,
           r.operation_key,
           r.source_revision::smallint,
           r.source_wrapped_dek_digest,
           r.wrapped_dek,
           r.kms_provider,
           r.kms_key_reference,
           r.kms_key_version,
           r.wrapped_dek_algorithm,
           r.wrapped_dek_format,
           r.supersedes_kms_key_version,
           r.previous_revision_id,
           v_evidence.business_id,
           v_evidence.invoice_id,
           v_evidence.quote_id,
           v_evidence.public_evidence_id,
           v_evidence.evidence_schema_version,
           v_evidence.chain_id,
           v_evidence.registry_address
      FROM public.dek_wrapping_revision r
     WHERE r.evidence_record_id = p_evidence_record_id
     ORDER BY r.revision;
END $fn$;

-- (7) Append. VOLATILE: it writes. SECURITY DEFINER. Runs as
--     `ponte_dek_rewrap`, which holds the evidence column SELECT and the
--     sidecar SELECT, INSERT granted by this migration.
--
--     Contract (9 columns):
--       outcome                    'applied' | 'already_applied'
--       operation_revision        the revision this operation produced
--       operation_key             the 32-byte operation key
--       source_revision           the revision this operation supersedes
--       target_kms_key_reference  the new KMS key reference
--       target_kms_key_version    the new KMS key version
--       current_active_revision   the active revision AFTER this operation
--       current_active_wrapped_dek the active wrapped DEK AFTER this operation
--       current_active_kms_key_version the active KMS key version AFTER this
--                                  operation
--     Zero rows: the evidence record does not exist, or the supplied
--     business_id does not match the evidence row read under the advisory
--     lock.
--
--     Appends for one evidence record are serialised by a transaction-scoped
--     advisory lock in the dedicated namespace 5832042, keyed by
--     hashtext(p_evidence_record_id::text). No row-level `FOR UPDATE` is
--     used: it would require UPDATE on route_decision_evidence, which the
--     privilege boundary deliberately does not grant to ponte_dek_rewrap
--     (it holds only the reviewed evidence-column SELECT and the sidecar
--     SELECT/INSERT). The advisory lock needs no table privilege, is released
--     automatically at COMMIT/ROLLBACK, and hash collisions between distinct
--     evidence records only add serialisation — they cannot permit
--     concurrent appends for the same evidence record. Under that lock the
--     current active revision is read, the full chain is validated, the
--     operation key is resolved (an existing key with identical semantic
--     operation identity is an idempotent replay), and the source is
--     checked against the active state: a source revision behind the active
--     revision, source bytes that no longer match, or a supersedes-version
--     mismatch fails closed with an explicit exception. The new revision is
--     exactly active + 1 with the exact predecessor (NULL for revision 2),
--     inserted in a single statement.
CREATE FUNCTION ponte_append_dek_wrapping_revision(
    p_evidence_record_id uuid,
    p_business_id uuid,
    p_operation_key bytea,
    p_source_revision smallint,
    p_source_wrapped_dek_digest bytea,
    p_wrapped_dek bytea,
    p_kms_provider text,
    p_kms_key_reference text,
    p_kms_key_version text,
    p_wrapped_dek_algorithm text,
    p_wrapped_dek_format text,
    p_supersedes_kms_key_version text
) RETURNS TABLE (
    outcome text,
    operation_revision smallint,
    operation_key bytea,
    source_revision smallint,
    target_kms_key_reference text,
    target_kms_key_version text,
    current_active_revision smallint,
    current_active_wrapped_dek bytea,
    current_active_kms_key_version text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
VOLATILE
AS $fn$
DECLARE
  v_evidence record;
  v_existing record;
  v_active record;
  v_active_revision smallint;
  v_active_wrapped_dek bytea;
  v_active_kms_key_version text;
  v_source_wrapped_dek bytea;
  v_next smallint;
  v_previous_id uuid;
BEGIN
  -- Validate the operation-key inputs before any work.
  IF p_operation_key IS NULL OR octet_length(p_operation_key) <> 32 THEN
    RAISE EXCEPTION 'operation_key must be exactly 32 bytes';
  END IF;
  IF p_source_wrapped_dek_digest IS NULL
     OR octet_length(p_source_wrapped_dek_digest) <> 32 THEN
    RAISE EXCEPTION 'source_wrapped_dek_digest must be exactly 32 bytes';
  END IF;
  IF p_source_revision IS NULL OR p_source_revision < 1 THEN
    RAISE EXCEPTION 'source_revision must be at least 1';
  END IF;
  IF p_wrapped_dek IS NULL OR octet_length(p_wrapped_dek) = 0 THEN
    RAISE EXCEPTION 'wrapped_dek must be non-empty';
  END IF;
  IF p_kms_provider IS NULL OR p_kms_provider = ''
     OR p_kms_key_reference IS NULL OR p_kms_key_reference = ''
     OR p_kms_key_version IS NULL OR p_kms_key_version = ''
     OR p_wrapped_dek_algorithm IS NULL OR p_wrapped_dek_algorithm = ''
     OR p_wrapped_dek_format IS NULL OR p_wrapped_dek_format = ''
     OR p_supersedes_kms_key_version IS NULL
     OR p_supersedes_kms_key_version = '' THEN
    RAISE EXCEPTION 'KMS metadata arguments must be non-empty';
  END IF;

  -- Serialise appends for this evidence record with a transaction-scoped
  -- advisory lock. A row-level `FOR UPDATE` is NOT used: it would require
  -- UPDATE on route_decision_evidence, which the privilege boundary
  -- deliberately does not grant to ponte_dek_rewrap (it holds only the
  -- reviewed evidence-column SELECT and the sidecar SELECT/INSERT). The
  -- advisory lock provides the same per-record serialisation with no table
  -- privilege, and is released automatically at COMMIT/ROLLBACK.
  PERFORM pg_advisory_xact_lock(
    5832042, hashtext(p_evidence_record_id::text)
  );
  -- Read the evidence row by identity and verify the business binding. A
  -- missing record or a business_id mismatch yields zero rows.
  SELECT e.id, e.business_id, e.wrapped_dek, e.kms_key_version
    INTO v_evidence
    FROM public.route_decision_evidence e
   WHERE e.id = p_evidence_record_id;
  IF v_evidence.id IS NULL
     OR v_evidence.business_id IS DISTINCT FROM p_business_id THEN
    RETURN;
  END IF;

  -- Resolve the operation key FIRST: an existing key is an idempotent
  -- replay only when the complete semantic operation identity matches
  -- exactly. The identity comprises the evidence record, the source
  -- revision, the source wrapped-DEK digest, the target KMS key reference,
  -- the target current-write KMS key version, the superseded source KMS
  -- key version, the KMS provider, and the wrapped-DEK algorithm and
  -- format. The newly generated wrapped ciphertext is deliberately NOT
  -- compared: KMS encryption may be nondeterministic, so a retry of the
  -- same semantic operation can legitimately produce different ciphertext.
  -- The first successfully persisted ciphertext remains authoritative; a
  -- retry returns the existing result instead of treating the different
  -- ciphertext as a conflicting operation.
  SELECT r.evidence_record_id, r.revision, r.source_revision,
         r.source_wrapped_dek_digest, r.kms_provider,
         r.kms_key_reference, r.kms_key_version,
         r.wrapped_dek_algorithm, r.wrapped_dek_format,
         r.supersedes_kms_key_version
    INTO v_existing
    FROM public.dek_wrapping_revision r
   WHERE r.operation_key = p_operation_key;
  IF v_existing.revision IS NOT NULL THEN
    IF v_existing.evidence_record_id IS DISTINCT FROM p_evidence_record_id
       OR v_existing.source_revision IS DISTINCT FROM p_source_revision
       OR v_existing.source_wrapped_dek_digest
          IS DISTINCT FROM p_source_wrapped_dek_digest
       OR v_existing.kms_provider IS DISTINCT FROM p_kms_provider
       OR v_existing.kms_key_reference IS DISTINCT FROM p_kms_key_reference
       OR v_existing.kms_key_version IS DISTINCT FROM p_kms_key_version
       OR v_existing.wrapped_dek_algorithm IS DISTINCT FROM p_wrapped_dek_algorithm
       OR v_existing.wrapped_dek_format IS DISTINCT FROM p_wrapped_dek_format
       OR v_existing.supersedes_kms_key_version
          IS DISTINCT FROM p_supersedes_kms_key_version THEN
      RAISE EXCEPTION
        'operation_key conflicts with an existing DEK wrapping revision';
    END IF;
    -- Read the current active state for the result contract.
    SELECT r.revision, r.wrapped_dek, r.kms_key_version
      INTO v_active
      FROM public.dek_wrapping_revision r
     WHERE r.evidence_record_id = p_evidence_record_id
     ORDER BY r.revision DESC
     LIMIT 1;
    IF v_active.revision IS NULL THEN
      v_active_revision := 1;
      v_active_wrapped_dek := v_evidence.wrapped_dek;
      v_active_kms_key_version := v_evidence.kms_key_version;
    ELSE
      v_active_revision := v_active.revision;
      v_active_wrapped_dek := v_active.wrapped_dek;
      v_active_kms_key_version := v_active.kms_key_version;
    END IF;
    RETURN QUERY
      SELECT 'already_applied'::text AS outcome,
             v_existing.revision::smallint AS operation_revision,
             p_operation_key AS operation_key,
             v_existing.source_revision::smallint AS source_revision,
             v_existing.kms_key_reference AS target_kms_key_reference,
             v_existing.kms_key_version AS target_kms_key_version,
             v_active_revision::smallint AS current_active_revision,
             v_active_wrapped_dek AS current_active_wrapped_dek,
             v_active_kms_key_version AS current_active_kms_key_version;
    RETURN;
  END IF;

  -- Read the current active state under the per-record advisory lock and
  -- validate the full chain before appending.
  SELECT r.revision, r.wrapped_dek, r.kms_key_version
    INTO v_active
    FROM public.dek_wrapping_revision r
   WHERE r.evidence_record_id = p_evidence_record_id
   ORDER BY r.revision DESC
   LIMIT 1;
  IF v_active.revision IS NULL THEN
    v_active_revision := 1;
    v_active_wrapped_dek := v_evidence.wrapped_dek;
    v_active_kms_key_version := v_evidence.kms_key_version;
  ELSE
    PERFORM ponte_validate_dek_wrapping_chain(p_evidence_record_id);
    v_active_revision := v_active.revision;
    v_active_wrapped_dek := v_active.wrapped_dek;
    v_active_kms_key_version := v_active.kms_key_version;
  END IF;

  -- STALE_SOURCE: the source must be the exact current active revision, the
  -- source bytes must still match, and the supersedes version must equal the
  -- source's KMS key version.
  IF p_source_revision IS DISTINCT FROM v_active_revision THEN
    RAISE EXCEPTION
      'stale source: source_revision % does not match the active revision %',
      p_source_revision, v_active_revision;
  END IF;
  IF p_source_revision = 1 THEN
    v_source_wrapped_dek := v_evidence.wrapped_dek;
  ELSE
    SELECT r.wrapped_dek
      INTO v_source_wrapped_dek
      FROM public.dek_wrapping_revision r
     WHERE r.evidence_record_id = p_evidence_record_id
       AND r.revision = p_source_revision;
    IF v_source_wrapped_dek IS NULL THEN
      RAISE EXCEPTION
        'stale source: source revision % does not exist', p_source_revision;
    END IF;
  END IF;
  IF v_source_wrapped_dek IS DISTINCT FROM v_active_wrapped_dek THEN
    RAISE EXCEPTION 'stale source: source wrapped DEK bytes no longer match';
  END IF;
  IF p_supersedes_kms_key_version IS DISTINCT FROM v_active_kms_key_version THEN
    RAISE EXCEPTION
      'supersedes_kms_key_version % does not match the source KMS key version %',
      p_supersedes_kms_key_version, v_active_kms_key_version;
  END IF;

  -- The new revision is exactly active + 1. Revision 2 has a NULL
  -- predecessor; revisions above 2 reference the exact active row.
  v_next := v_active_revision + 1;
  IF v_next = 2 THEN
    v_previous_id := NULL;
  ELSE
    SELECT r.id
      INTO v_previous_id
      FROM public.dek_wrapping_revision r
     WHERE r.evidence_record_id = p_evidence_record_id
       AND r.revision = v_active_revision;
    IF v_previous_id IS NULL THEN
      RAISE EXCEPTION 'active revision row disappeared during append';
    END IF;
  END IF;

  INSERT INTO public.dek_wrapping_revision (
    id, evidence_record_id, revision, operation_key, source_revision,
    source_wrapped_dek_digest, wrapped_dek, kms_provider, kms_key_reference,
    kms_key_version, wrapped_dek_algorithm, wrapped_dek_format,
    supersedes_kms_key_version, previous_revision_id
  ) VALUES (
    gen_random_uuid(), p_evidence_record_id, v_next, p_operation_key,
    p_source_revision, p_source_wrapped_dek_digest, p_wrapped_dek,
    p_kms_provider, p_kms_key_reference, p_kms_key_version,
    p_wrapped_dek_algorithm, p_wrapped_dek_format,
    p_supersedes_kms_key_version, v_previous_id
  );

  RETURN QUERY
    SELECT 'applied'::text AS outcome,
           v_next::smallint AS operation_revision,
           p_operation_key AS operation_key,
           p_source_revision::smallint AS source_revision,
           p_kms_key_reference AS target_kms_key_reference,
           p_kms_key_version AS target_kms_key_version,
           v_next::smallint AS current_active_revision,
           p_wrapped_dek AS current_active_wrapped_dek,
           p_kms_key_version AS current_active_kms_key_version;
END $fn$;

-- (8) Remove the default PUBLIC EXECUTE while `ponte_owner` still owns all
--     four functions. Defence in depth: PUBLIC would otherwise hold EXECUTE
--     on every newly created function, and the SECURITY DEFINER surface must
--     not be callable by arbitrary roles.
REVOKE EXECUTE ON FUNCTION ponte_validate_dek_wrapping_chain(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION ponte_get_active_dek_wrapping(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION ponte_get_dek_wrapping_history(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION ponte_append_dek_wrapping_revision(
  uuid, uuid, bytea, smallint, bytea, bytea, text, text, text, text, text, text
) FROM PUBLIC;

-- (9) Minimum privileges for the function owner (`ponte_dek_rewrap`).
--     `route_decision_evidence`: read exactly the columns the function bodies
--     read (the identity columns for the AAD reconstruction and the wrapping
--     metadata columns). `dek_wrapping_revision`: the owner is the only role
--     permitted to read or write wrapped DEK bytes, so it receives table-level
--     SELECT and INSERT on the sidecar — never UPDATE or DELETE (the
--     immutability trigger makes those impossible anyway).
GRANT SELECT (
  id, business_id, invoice_id, quote_id, public_evidence_id,
  evidence_schema_version, chain_id, registry_address,
  wrapped_dek, kms_provider, kms_key_reference, kms_key_version,
  wrapped_dek_algorithm, wrapped_dek_format
) ON route_decision_evidence TO ponte_dek_rewrap;

GRANT SELECT, INSERT ON dek_wrapping_revision TO ponte_dek_rewrap;

-- (10) The worker identity receives EXECUTE on exactly the three public
--      worker functions: the active read, the history read and the append.
--      The internal validator receives NO runtime grant — it is callable
--      only by the owner (the append function body).
GRANT EXECUTE ON FUNCTION ponte_get_active_dek_wrapping(uuid)
  TO ponte_rewrap_operator;
GRANT EXECUTE ON FUNCTION ponte_get_dek_wrapping_history(uuid)
  TO ponte_rewrap_operator;
GRANT EXECUTE ON FUNCTION ponte_append_dek_wrapping_revision(
  uuid, uuid, bytea, smallint, bytea, bytea, text, text, text, text, text, text
) TO ponte_rewrap_operator;

-- (11) Ownership transfer and explicit schema USAGE — NON-SUPERUSER sequence.
--
-- `ALTER FUNCTION ... OWNER TO` is NOT inherently superuser-only. A
-- non-superuser function owner can transfer ownership when all three
-- PostgreSQL conditions hold: (a) it owns the function, (b) it can `SET ROLE`
-- to the new owner, and (c) the new owner holds `CREATE` on the function's
-- schema. This section satisfies all three without a superuser.
--
-- Unlike migration 008, `ponte_owner` does NOT hold a permanent SET-enabled
-- membership in `ponte_dek_rewrap`: that role is a leaf with zero members in
-- both directions, a load-bearing invariant. Condition (b) is therefore met by
-- a TEMPORARY SET-enabled membership (`GRANT ponte_dek_rewrap TO ponte_owner
-- WITH INHERIT FALSE, SET TRUE`), granted by the administrator (which holds
-- ADMIN OPTION on the role) and removed immediately after the transfer. The
-- final state preserves the leaf invariant — no permanent membership is
-- granted to `ponte_dek_rewrap` merely to make the migration work.
--
-- Condition (c) is met by a TEMPORARY `CREATE` grant on the schema, issued by
-- the connecting administrator (the database owner, which on PostgreSQL 15+
-- holds `CREATE WITH GRANT OPTION` on `public` via `pg_database_owner`);
-- `ponte_owner` itself holds CREATE on the schema without grant option and
-- cannot issue the grant. A preflight fails explicitly if the connecting
-- identity lacks the authority.
--
-- The `ALTER FUNCTION ... OWNER TO` statements run as `ponte_owner` (step
-- 11d), NOT after a `SET LOCAL ROLE NONE`. Running them as the administrator
-- — which does not own the functions — fails with 42501 `must be owner of
-- function`. After the transfer, `aclnewowner()` rewrites every ACL entry so
-- all seven entries carry grantor `ponte_dek_rewrap`. The explicit
-- `GRANT USAGE ON SCHEMA public` gives the function owner a permanent, direct
-- schema reachability that does not depend on the default PUBLIC USAGE;
-- CREATE is temporary and removed in step (11e). All role switches are
-- transaction-scoped (`SET LOCAL`), so the connection is never left elevated
-- and neither the temporary CREATE grant nor the temporary membership survives
-- COMMIT.
SET LOCAL ROLE NONE;

-- (11a) Preflight and temporary CREATE on the functions' ACTUAL schema,
--       resolved from the catalogue (where the functions were created) rather
--       than hardcoded to `public`. The migration runner may place the
--       functions in a scratch schema (the migration test suite sets
--       `search_path` to a disposable schema), so the CREATE grant must target
--       the schema the functions live in — that is the schema PostgreSQL checks
--       for the `ALTER FUNCTION ... OWNER TO` privilege. `public` is still
--       granted USAGE below (the function bodies' `public.` references
--       resolve there).
DO $$
DECLARE
  v_schema text;
BEGIN
  SELECT n.nspname::text INTO v_schema
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE p.proname = 'ponte_validate_dek_wrapping_chain'
     AND n.nspname = current_schema();
  IF v_schema IS NULL THEN
    RAISE EXCEPTION 'ponte_validate_dek_wrapping_chain not found in current schema; cannot transfer ownership';
  END IF;
  IF NOT has_schema_privilege(current_user, v_schema, 'CREATE WITH GRANT OPTION') THEN
    RAISE EXCEPTION
      'DEK function ownership transfer requires the connecting administrator to hold CREATE WITH GRANT OPTION on schema % (database owner); current_user (%) does not',
      v_schema, current_user;
  END IF;
  EXECUTE format('GRANT CREATE ON SCHEMA %I TO ponte_dek_rewrap', v_schema);
END $$;

-- (11b) Permanent USAGE on `public` (the function bodies' `public.`
--       references resolve there). This grant is permanent and direct; it does
--       not depend on the default PUBLIC USAGE.
GRANT USAGE ON SCHEMA public TO ponte_dek_rewrap;

-- (11c) Temporary SET-enabled membership so `ponte_owner` can satisfy
--       PostgreSQL's requirement that the transferring owner can `SET ROLE`
--       to the new owner. `ponte_dek_rewrap` is a leaf role with NO permanent
--       members, so this membership is temporary and removed in step (11f) —
--       it is NOT a permanent grant, and the final state leaves
--       `ponte_dek_rewrap` with zero members in both directions. It is
--       granted by the administrator, which holds ADMIN OPTION on the role
--       (Phase 1), and its grantor is `current_user`, so the grantor-specific
--       REVOKE below removes exactly this row.
GRANT ponte_dek_rewrap TO ponte_owner WITH INHERIT FALSE, SET TRUE;

-- (11d) Transfer ownership as `ponte_owner` (the function owner). `ponte_owner`
--       owns all four functions, now holds the temporary SET-enabled
--       membership in `ponte_dek_rewrap`, and the target holds CREATE on the
--       functions' schema (granted in 11a). `aclnewowner()` rewrites every ACL
--       entry so all seven entries carry grantor `ponte_dek_rewrap`.
SET LOCAL ROLE ponte_owner;

ALTER FUNCTION ponte_validate_dek_wrapping_chain(uuid)
  OWNER TO ponte_dek_rewrap;
ALTER FUNCTION ponte_get_active_dek_wrapping(uuid)
  OWNER TO ponte_dek_rewrap;
ALTER FUNCTION ponte_get_dek_wrapping_history(uuid)
  OWNER TO ponte_dek_rewrap;
ALTER FUNCTION ponte_append_dek_wrapping_revision(
  uuid, uuid, bytea, smallint, bytea, bytea, text, text, text, text, text, text
) OWNER TO ponte_dek_rewrap;

-- (11e) Remove the temporary CREATE grant as the administrator, targeting the
--       same schema resolved in (11a).
SET LOCAL ROLE NONE;

DO $$
DECLARE
  v_schema text;
BEGIN
  SELECT n.nspname::text INTO v_schema
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE p.proname = 'ponte_validate_dek_wrapping_chain'
     AND n.nspname = current_schema();
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM ponte_dek_rewrap', v_schema);
END $$;

-- (11f) Remove the temporary SET-enabled membership, restoring `ponte_dek_rewrap`
--       to a leaf role with zero members. `GRANTED BY current_user` targets
--       exactly the row created in step (11c) (grantor = administrator), so no
--       other membership is touched.
REVOKE ponte_dek_rewrap FROM ponte_owner GRANTED BY current_user;

-- Restore the runner's execution context so subsequent statements in this
-- transaction (the migration-ledger INSERT) run as `ponte_owner`.
SET LOCAL ROLE ponte_owner;
