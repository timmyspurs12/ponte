-- =============================================================================
-- Migration 019: database-enforced audit trail for `evidence_outbox` mutations
-- (PR-E1, Mechanism 2).
--
-- Scope is capture only. This migration records every committed row mutation of
-- `evidence_outbox` in a new `evidence_outbox_audit` table. It activates no
-- confirmation worker, changes no trusted Registry configuration, and touches no
-- RPC, blockchain, wallet, signing or broadcasting surface.
--
-- Auditing begins at migration 019. Rows mutated before this migration are NOT
-- reconstructed: no fabricated audit history exists or is attempted.
--
-- Architecture (approved design, D1/D2/D3/D4/D5 of the PR-E1 review):
--
--   * Owner: `ponte_owner` (Option B). The migration runner executes every
--     migration under `SET LOCAL ROLE ponte_owner`, so the table, functions and
--     trigger are created and owned by `ponte_owner`, and the grants below run
--     with the owner's grant authority.
--   * SECURITY INVOKER capture trigger: `audit_outbox_row()` runs as the
--     mutating session identity, so `session_user`/`current_user` provenance is
--     genuine (see docs/PRD_TRUSTED_CONFIRMATION_ARCHITECTURE.md §6.3).
--   * Depth-plus-identity guard: `enforce_evidence_outbox_audit_insert()` is a
--     SECURITY INVOKER BEFORE INSERT row trigger on the audit table itself. It
--     requires `pg_trigger_depth() >= 2` (the statement must originate from
--     inside the capture trigger, never from a direct session) and
--     `current_user` in the four approved writer identities
--     (`ponte_app_login`, `ponte_anchor_transition`, `ponte_anchor_confirm`,
--     `ponte_owner`). Measured (D3): a depth-only guard is bypassed by a
--     forged trigger at the same depth; the combined guard blocks untrusted
--     identities at any depth.
--   * No protection claim is made against `ponte_owner` or a database
--     superuser: both can drop or disable the trigger, or write the audit
--     table directly through other means. Permission-denied statements are not
--     claimed as row-trigger-captured. The writer-with-CREATE and
--     trusted-owner residuals remain documented, characterized tests only.
--   * Digest: `ponte_evidence_outbox_digest(jsonb)` implements
--     `PONTE_EVIDENCE_OUTBOX_AUDIT_V1` entirely inside PostgreSQL using the
--     built-in `sha256(bytea)` — the trigger has no Node.js dependency. The
--     TypeScript oracle in tests-backend/helpers/audit-digest.ts is an
--     independent test-only cross-check.
--
-- Privileges: exact, column-scoped INSERT on the audit table to the four
-- approved writer identities only (the application login is a legitimate
-- writer holding the audit INSERT grant so sealing can be captured);
-- EXECUTE on the digest helper to the writers (via `ponte_app` for the
-- application session, plus the two anchor roles; `ponte_owner` owns it);
-- PUBLIC holds nothing. Every runtime role gains no CREATE, TEMP or additional
-- SET ROLE capability from this migration.
-- =============================================================================

-- -----------------------------------------------------------------------------
--1. The audit table.
--
-- No foreign key to `evidence_outbox` on purpose: an FK would either block
-- legitimate outbox DELETE/TRUNCATE once audit rows exist (RESTRICT) or destroy
-- audit history with the row (CASCADE). The audit is an append-only log;
-- `evidence_id` references the audited row without referential coupling, and
-- fixture resets empty both tables together (see FIXTURE_TABLES ordering:
-- `route_decision_evidence` before `evidence_outbox` before
-- `evidence_outbox_audit`).
-- -----------------------------------------------------------------------------
CREATE TABLE evidence_outbox_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  evidence_id uuid NOT NULL,
  -- The mutating operation, as reported by TG_OP.
  operation text NOT NULL,
  -- Genuine provenance: session_user = login identity, current_user = the
  -- (possibly SET ROLE) identity the mutation ran under. Never quoted column
  -- names `session_user`/`current_user` (reserved).
  session_user_name text NOT NULL,
  current_user_name text NOT NULL,
  -- pg_trigger_depth() at capture time (>=1; the guard requires the audit-row
  -- write itself to happen at depth >= 2).
  trigger_depth integer NOT NULL,
  -- Full row images as jsonb (NULL where the row side does not exist).
  before_state jsonb,
  after_state jsonb,
  -- PONTE_EVIDENCE_OUTBOX_AUDIT_V1 digests of the corresponding states.
  -- NULL exactly when the matching state is NULL; otherwise exactly 32 bytes.
  before_digest bytea,
  after_digest bytea,
  captured_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Shape: INSERT has no before side, DELETE has no after side, UPDATE has
  -- both. Digest presence mirrors state presence exactly.
  CONSTRAINT evidence_outbox_audit_operation_check
    CHECK (operation IN ('INSERT', 'UPDATE', 'DELETE')),
  CONSTRAINT evidence_outbox_audit_shape_check
    CHECK (
      (operation = 'INSERT'
        AND before_state IS NULL AND before_digest IS NULL
        AND after_state IS NOT NULL AND after_digest IS NOT NULL)
      OR (operation = 'UPDATE'
        AND before_state IS NOT NULL AND before_digest IS NOT NULL
        AND after_state IS NOT NULL AND after_digest IS NOT NULL)
      OR (operation = 'DELETE'
        AND before_state IS NOT NULL AND before_digest IS NOT NULL
        AND after_state IS NULL AND after_digest IS NULL)
    ),
  CONSTRAINT evidence_outbox_audit_digest_check
    CHECK (
      (before_digest IS NULL OR octet_length(before_digest) = 32)
      AND (after_digest IS NULL OR octet_length(after_digest) = 32)
    )
);

CREATE INDEX evidence_outbox_audit_evidence_id_idx
  ON evidence_outbox_audit (evidence_id);

-- -----------------------------------------------------------------------------
--2. The PONTE_EVIDENCE_OUTBOX_AUDIT_V1 digest helper.
--
-- Canonical domain: eight protected fields of the `evidence_outbox` row, in
-- this exact order:
--   1. submission_state        text
--   2. transaction_hash        bytea
--   3. confirmed_at            timestamptz
--   4. confirmed_block_number  numeric
--   5. confirmed_block_hash    bytea
--   6. attestor_address        bytea
--   7. last_failure_class      text
--   8. last_failure_at         timestamptz
--
-- Framing per field: 0x00 for JSON null/missing, otherwise
-- 0x01 || u32be(byte_length) || body. Bodies: utf8 text for text fields,
-- raw bytes for bytea fields (the state carries PostgreSQL bytea output,
-- i.e. a `\x`-prefixed hex string, which is decoded here), int64be
-- microseconds since 1970-01-01T00:00:00Z for timestamptz (parsed from the
-- ISO-8601 string including its UTC offset, preserving the exact fractional
-- microseconds — never through a lossy intermediate), and minimal canonical
-- ASCII decimal for numeric (no exponent, trailing fractional zeros stripped,
-- negative zero normalized to 0). Frame = domain || field frames;
-- digest = sha256(frame) via the built-in sha256(bytea).
--
-- IMMUTABLE, SECURITY INVOKER, pinned search_path. The body references only
-- pg_catalog routines plus this schema's own unqualified name resolution at
-- call time (public in production, like migration 017's fingerprint helper).
-- -----------------------------------------------------------------------------
CREATE FUNCTION ponte_evidence_outbox_digest(p_state jsonb)
RETURNS bytea
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_frame bytea := convert_to('PONTE_EVIDENCE_OUTBOX_AUDIT_V1', 'UTF8');
  v_field text;
  v_value jsonb;
  v_type text;
  v_text text;
  v_bytes bytea;
  v_hex text;
  v_num numeric;
  v_wall text;
  v_rest text;
  v_off_text text;
  v_off numeric;
  v_sign numeric;
  v_hours numeric;
  v_minutes numeric;
  v_frac text;
  v_frac_us bigint;
  v_epoch numeric;
  v_epoch_us bigint;
BEGIN
  IF p_state IS NULL OR jsonb_typeof(p_state) <> 'object' THEN
    RAISE EXCEPTION
      'ponte_evidence_outbox_digest requires a JSON object state, got %',
      COALESCE(jsonb_typeof(p_state), 'NULL')
      USING ERRCODE = '22023';
  END IF;

  FOREACH v_field IN ARRAY ARRAY[
    'submission_state', 'transaction_hash', 'confirmed_at',
    'confirmed_block_number', 'confirmed_block_hash', 'attestor_address',
    'last_failure_class', 'last_failure_at'
  ] LOOP
    v_value := p_state -> v_field;
    IF v_value IS NULL OR jsonb_typeof(v_value) = 'null' THEN
      v_frame := v_frame || '\x00'::bytea;
      CONTINUE;
    END IF;
    v_type := jsonb_typeof(v_value);

    IF v_field IN ('submission_state', 'last_failure_class') THEN
      -- Text: utf8 body. NULL vs empty string are distinct (0x00 vs
      -- 0x01||u32be(0)).
      IF v_type <> 'string' THEN
        RAISE EXCEPTION
          'field % must be a string or null, got %', v_field, v_type
          USING ERRCODE = '22023';
      END IF;
      v_text := v_value #>> '{}';
      v_bytes := convert_to(v_text, 'UTF8');
      v_frame := v_frame || '\x01'::bytea
        || decode(lpad(to_hex(length(v_bytes)), 8, '0'), 'hex') || v_bytes;

    ELSIF v_field IN ('transaction_hash', 'confirmed_block_hash',
                      'attestor_address') THEN
      -- Bytea: the jsonb state carries PostgreSQL bytea output (hex form with
      -- a `\x` prefix). Decode to raw bytes; malformed hex fails closed.
      IF v_type <> 'string' THEN
        RAISE EXCEPTION
          'field % must be a bytea hex string or null, got %', v_field, v_type
          USING ERRCODE = '22023';
      END IF;
      v_text := v_value #>> '{}';
      IF left(v_text, 2) <> '\x' THEN
        RAISE EXCEPTION
          'field % must use PostgreSQL hex bytea text form (\x...), got %',
          v_field, v_text
          USING ERRCODE = '22023';
      END IF;
      v_hex := substr(v_text, 3);
      IF v_hex = '' THEN
        v_bytes := '\x'::bytea;
      ELSIF length(v_hex) % 2 = 0 AND v_hex ~ '^[0-9a-fA-F]+$' THEN
        v_bytes := decode(v_hex, 'hex');
      ELSE
        RAISE EXCEPTION 'field % has malformed bytea hex: %', v_field, v_text
          USING ERRCODE = '22023';
      END IF;
      v_frame := v_frame || '\x01'::bytea
        || decode(lpad(to_hex(length(v_bytes)), 8, '0'), 'hex') || v_bytes;

    ELSIF v_field IN ('confirmed_at', 'last_failure_at') THEN
      -- Timestamptz: ISO-8601 string with UTC offset -> exact microseconds
      -- since the epoch as int64be. The wall time, offset and fraction are
      -- parsed textually so six-digit precision survives; no floating point
      -- and no intermediate Date-like rounding.
      IF v_type <> 'string' THEN
        RAISE EXCEPTION
          'field % must be a timestamp string or null, got %', v_field, v_type
          USING ERRCODE = '22023';
      END IF;
      v_text := v_value #>> '{}';
      IF v_text IS NULL OR v_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' THEN
        RAISE EXCEPTION 'field % has invalid timestamp: %', v_field, v_text
          USING ERRCODE = '22023';
      END IF;
      IF v_text ~ '[Zz]$' THEN
        v_off := 0;
        v_wall := substr(v_text, 1, length(v_text) - 1);
      ELSE
        v_off_text := substring(v_text from '([+-][0-9]{2}:[0-9]{2})$');
        IF v_off_text IS NULL THEN
          v_off_text := substring(v_text from '([+-][0-9]{2})$');
          IF v_off_text IS NULL THEN
            RAISE EXCEPTION 'field % timestamp lacks a UTC offset: %',
              v_field, v_text
              USING ERRCODE = '22023';
          END IF;
          -- Strip the wall clock BEFORE extending the suffix: the bare +HH
          -- match is three characters, so stripping after appending ':00'
          -- would cut three digits off the wall time.
          v_wall := substr(v_text, 1, length(v_text) - length(v_off_text));
          v_off_text := v_off_text || ':00';
        ELSE
          v_wall := substr(v_text, 1, length(v_text) - length(v_off_text));
        END IF;
        v_sign := CASE WHEN left(v_off_text, 1) = '-' THEN -1 ELSE 1 END;
        v_hours := substr(v_off_text, 2, 2)::numeric;
        v_minutes := substr(v_off_text, 5, 2)::numeric;
        -- Offset range validation, matching the TypeScript oracle: hours
        --0-23, minutes0-59 (`+24:00`, `+01:60`, `+99:99` are rejected).
        IF v_hours > 23 OR v_minutes > 59 THEN
          RAISE EXCEPTION 'field % timestamp offset out of range: %',
            v_field, v_off_text
            USING ERRCODE = '22023';
        END IF;
        v_off := v_sign * (v_hours * 3600 + v_minutes * 60);
      END IF;
      IF v_wall !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}' THEN
        RAISE EXCEPTION 'field % has invalid wall-clock timestamp: %',
          v_field, v_text
          USING ERRCODE = '22023';
      END IF;
      v_rest := substr(v_wall, 20);
      IF v_rest = '' THEN
        v_frac := '';
      ELSIF v_rest ~ '^\.[0-9]+$' THEN
        v_frac := substr(v_rest, 2);
      ELSE
        RAISE EXCEPTION 'field % has invalid timestamp fraction: %',
          v_field, v_rest
          USING ERRCODE = '22023';
      END IF;
      IF length(v_frac) > 6 THEN
        RAISE EXCEPTION
          'field % timestamp precision below one microsecond is not supported: %',
          v_field, v_text
          USING ERRCODE = '22023';
      END IF;
      -- Fraction is left-aligned in the second: .123 =123000us.
      v_frac_us := CASE WHEN v_frac = '' THEN 0
                        ELSE rpad(v_frac, 6, '0')::bigint END;
      v_epoch := extract(epoch from
        (substr(v_wall, 1, 10) || ' ' || substr(v_wall, 12, 8))::timestamp
      )::numeric;
      v_epoch_us := round((v_epoch - v_off) * 1000000)::bigint + v_frac_us;
      v_frame := v_frame || '\x01'::bytea
        || decode(lpad(to_hex(8), 8, '0'), 'hex')
        || decode(lpad(to_hex(v_epoch_us), 16, '0'), 'hex');

    ELSIF v_field = 'confirmed_block_number' THEN
      -- Numeric: minimal canonical ASCII decimal. jsonb numbers are exact
      -- numeric literals; scale is stripped, -0 normalized, exponent form
      -- rejected (PostgreSQL numeric text never emits one — fail closed if it
      -- somehow does).
      IF v_type <> 'number' THEN
        RAISE EXCEPTION
          'field % must be a number or null, got %', v_field, v_type
          USING ERRCODE = '22023';
      END IF;
      v_num := v_value::numeric;
      IF v_num = 0 THEN
        v_num := 0::numeric;
      END IF;
      v_text := v_num::text;
      IF position('.' in v_text) > 0 THEN
        v_text := rtrim(rtrim(v_text, '0'), '.');
      END IF;
      IF v_text = '' OR position('e' in lower(v_text)) > 0 THEN
        RAISE EXCEPTION 'field % is not in canonical numeric form: %',
          v_field, v_text
          USING ERRCODE = '22023';
      END IF;
      v_bytes := convert_to(v_text, 'UTF8');
      v_frame := v_frame || '\x01'::bytea
        || decode(lpad(to_hex(length(v_bytes)), 8, '0'), 'hex') || v_bytes;

    ELSE
      RAISE EXCEPTION 'unhandled digest field %', v_field
        USING ERRCODE = '22023';
    END IF;
  END LOOP;

  RETURN sha256(v_frame);
END
$function$;

-- The digest helper is called from the invoker-mode capture trigger, so the
-- mutating writer identity needs EXECUTE; PUBLIC must never reach it.
REVOKE EXECUTE ON FUNCTION ponte_evidence_outbox_digest(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ponte_evidence_outbox_digest(jsonb)
  TO ponte_app, ponte_anchor_transition, ponte_anchor_confirm;

-- -----------------------------------------------------------------------------
--3. The capture trigger (SECURITY INVOKER, owner-owned, AFTER row trigger).
--
-- Fires for every INSERT/UPDATE/DELETE on `evidence_outbox`, in the mutating
-- transaction: a rolled-back mutation rolls the audit row back with it, so
-- only committed transitions are recorded. The identity whitelist here is
-- defense in depth — the authoritative depth-plus-identity gate lives on the
-- audit table's own BEFORE INSERT trigger (section4).
-- -----------------------------------------------------------------------------
CREATE FUNCTION audit_outbox_row()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
SET DateStyle = 'ISO, MDY'
SET TimeZone = 'UTC'
SET bytea_output = 'hex'
AS $function$
DECLARE
  v_op text;
  v_before jsonb;
  v_after jsonb;
  v_before_digest bytea;
  v_after_digest bytea;
BEGIN
  IF current_user NOT IN (
    'ponte_app_login', 'ponte_anchor_transition',
    'ponte_anchor_confirm', 'ponte_owner'
  ) THEN
    RAISE EXCEPTION
      'evidence_outbox mutation outside the approved audit writer identities (session_user=%, current_user=%)',
      session_user, current_user
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    v_op := 'INSERT';
    v_before := NULL;
    v_after := to_jsonb(NEW);
  ELSIF TG_OP = 'UPDATE' THEN
    v_op := 'UPDATE';
    v_before := to_jsonb(OLD);
    v_after := to_jsonb(NEW);
  ELSIF TG_OP = 'DELETE' THEN
    v_op := 'DELETE';
    v_before := to_jsonb(OLD);
    v_after := NULL;
  ELSE
    RAISE EXCEPTION 'unsupported TG_OP % for evidence_outbox audit capture',
      TG_OP;
  END IF;

  v_before_digest := CASE WHEN v_before IS NULL THEN NULL
                          ELSE ponte_evidence_outbox_digest(v_before) END;
  v_after_digest := CASE WHEN v_after IS NULL THEN NULL
                         ELSE ponte_evidence_outbox_digest(v_after) END;

  INSERT INTO evidence_outbox_audit (
    evidence_id, operation, session_user_name, current_user_name,
    trigger_depth, before_state, after_state, before_digest, after_digest
  ) VALUES (
    CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END,
    v_op,
    session_user::text,
    current_user::text,
    pg_trigger_depth(),
    v_before,
    v_after,
    v_before_digest,
    v_after_digest
  );

  RETURN COALESCE(NEW, OLD);
END
$function$;

CREATE TRIGGER audit_outbox_row
  AFTER INSERT OR UPDATE OR DELETE ON evidence_outbox
  FOR EACH ROW
  EXECUTE FUNCTION audit_outbox_row();

REVOKE EXECUTE ON FUNCTION audit_outbox_row() FROM PUBLIC;

-- -----------------------------------------------------------------------------
--4. The depth-plus-identity guard on the audit table itself.
--
-- Measured design (D3): a depth-only guard is bypassed by an alternative
-- trigger that writes the audit table at the same depth as the capture path;
-- an identity-only guard is bypassed by a direct statement. The combined
-- guard requires BOTH:
--   * pg_trigger_depth() >= 2 — the INSERT must originate from inside a row
--     trigger (the capture trigger), so direct session INSERTs (depth 1) are
--     denied for EVERY identity, including the writers; and
--   * current_user in the four approved writers — an alternative trigger
--     installed by an untrusted identity is denied even at depth >= 2.
-- The writers still hold the column-scoped INSERT grant (the capture trigger
-- needs it under the invoking identity); the guard is what keeps that grant
-- from being usable as a direct-write surface. Residuals that remain
-- documented, not protected against: a writer with CREATE could install its
-- own trigger path, and `ponte_owner`/superuser can alter any of this.
-- -----------------------------------------------------------------------------
CREATE FUNCTION enforce_evidence_outbox_audit_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
  IF pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION
      'direct INSERT into evidence_outbox_audit is forbidden; audit rows are written only by the capture trigger (session_user=%, current_user=%)',
      session_user, current_user
      USING ERRCODE = '42501';
  END IF;
  IF current_user NOT IN (
    'ponte_app_login', 'ponte_anchor_transition',
    'ponte_anchor_confirm', 'ponte_owner'
  ) THEN
    RAISE EXCEPTION
      'evidence_outbox_audit INSERT by identity outside the approved writer whitelist (session_user=%, current_user=%)',
      session_user, current_user
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$function$;

CREATE TRIGGER enforce_evidence_outbox_audit_insert
  BEFORE INSERT ON evidence_outbox_audit
  FOR EACH ROW
  EXECUTE FUNCTION enforce_evidence_outbox_audit_insert();

REVOKE EXECUTE ON FUNCTION enforce_evidence_outbox_audit_insert() FROM PUBLIC;

-- -----------------------------------------------------------------------------
--5. Exact, column-scoped INSERT grants to the four approved writer identities.
--
-- The application side is granted directly to `ponte_app_login` (not the
-- `ponte_app` group): the guard whitelist names the login identity, and the
-- login is a legitimate writer that holds the audit INSERT grant for sealing.
-- No table-level privilege, no SELECT/UPDATE/DELETE, no PUBLIC grant, and no
-- runtime role gains CREATE, TEMP or additional SET ROLE capability.
-- -----------------------------------------------------------------------------
REVOKE ALL ON TABLE evidence_outbox_audit FROM PUBLIC;

-- Nine columns only: the capture trigger supplies them explicitly and lets
-- `captured_at` take its DEFAULT clock_timestamp(), which needs no column
-- privilege (privileges apply only to columns named in the INSERT list).
GRANT INSERT (
  evidence_id, operation, session_user_name, current_user_name,
  trigger_depth, before_state, after_state, before_digest, after_digest
) ON evidence_outbox_audit
  TO ponte_app_login, ponte_anchor_transition, ponte_anchor_confirm,
     ponte_owner;

-- -----------------------------------------------------------------------------
--6. In-migration catalogue verification — fails closed on any drift between
-- the objects, privileges and guard just created and the approved design.
-- Schema-agnostic (search_path-resolved names) so the fresh-schema migration
-- child in scripts/test-migrations.ts exercises the same checks.
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  v_relid oid;
  v_owner text;
  v_count integer;
  v_grantees text;
  v_grantable boolean;
  v_config text[];
  v_role text;
  v_one text;
  v_col text[];
  v_src text;
  v_tgtype integer;
  v_enabled text;
  v_actual text;
  v_expected text;
  v_foid oid;
BEGIN
  v_relid := to_regclass('evidence_outbox_audit');
  IF v_relid IS NULL THEN
    RAISE EXCEPTION 'audit verification: evidence_outbox_audit is missing';
  END IF;

  -- Table ownership.
  SELECT c.relowner::regrole::text INTO v_owner
    FROM pg_class c WHERE c.oid = v_relid;
  IF v_owner <> 'ponte_owner' THEN
    RAISE EXCEPTION
      'audit verification: evidence_outbox_audit must be owned by ponte_owner (got %)',
      v_owner;
  END IF;

  -- No table-level privilege for anyone: the surface is column-scoped only.
  FOREACH v_role IN ARRAY ARRAY[
    'ponte_app', 'ponte_app_login', 'ponte_anchor_transition',
    'ponte_anchor_confirm', 'ponte_anchor_operator', 'ponte_rewrap_operator',
    'ponte_anchor_confirmer', 'ponte_migrator', 'ponte_routing_lock',
    'ponte_dek_rewrap'
  ] LOOP
    IF has_table_privilege(v_role, v_relid, 'SELECT')
       OR has_table_privilege(v_role, v_relid, 'INSERT')
       OR has_table_privilege(v_role, v_relid, 'UPDATE')
       OR has_table_privilege(v_role, v_relid, 'DELETE')
       OR has_table_privilege(v_role, v_relid, 'TRUNCATE')
       OR has_table_privilege(v_role, v_relid, 'REFERENCES') THEN
      RAISE EXCEPTION
        'audit verification: % holds a table-level privilege on evidence_outbox_audit',
        v_role;
    END IF;
  END LOOP;

  -- Exact column-scoped INSERT for the three runtime writers: the nine
  -- approved columns, each WITHOUT the grant option, and nothing else — the
  -- COMPLETE column ACL entry set per writer (including
  -- aclexplode().is_grantable) must equal the approved set (presence-only
  -- checks would allow extras or a leaked grant option).
  v_col := ARRAY[
    'evidence_id', 'operation', 'session_user_name', 'current_user_name',
    'trigger_depth', 'before_state', 'after_state', 'before_digest',
    'after_digest'
  ];
  SELECT string_agg(u.col || ':INSERT:false', ',' ORDER BY u.col)
    INTO v_expected
    FROM unnest(v_col) AS u(col);
  FOREACH v_role IN ARRAY ARRAY[
    'ponte_app_login', 'ponte_anchor_transition',
    'ponte_anchor_confirm'
  ] LOOP
    SELECT string_agg(att.attname || ':' || acl.privilege_type || ':'
                             || acl.is_grantable::text,
                      ',' ORDER BY att.attname, acl.privilege_type,
                                   acl.is_grantable)
      INTO v_actual
      FROM pg_attribute att
      JOIN pg_class c ON c.oid = att.attrelid,
      LATERAL aclexplode(att.attacl) acl
     WHERE c.oid = v_relid
       AND acl.grantee = to_regrole(v_role);
    IF v_actual IS DISTINCT FROM v_expected THEN
      RAISE EXCEPTION
        'audit verification: % column ACL set must be exactly the approved non-grantable INSERT set (got %, want %)',
        v_role, COALESCE(v_actual, '<none>'), v_expected;
    END IF;
  END LOOP;
  -- ponte_owner is handled separately: the trusted table owner's EXPLICIT
  -- column grants must be exactly the nine approved INSERT entries, but its
  -- inherent ownership capabilities are not ordinary runtime grants, so
  -- grantability is deliberately not asserted for the owner here.
  SELECT string_agg(u.col || ':INSERT', ',' ORDER BY u.col)
    INTO v_expected
    FROM unnest(v_col) AS u(col);
  SELECT string_agg(att.attname || ':' || acl.privilege_type,
                    ',' ORDER BY att.attname, acl.privilege_type)
    INTO v_actual
    FROM pg_attribute att
    JOIN pg_class c ON c.oid = att.attrelid,
    LATERAL aclexplode(att.attacl) acl
   WHERE c.oid = v_relid
     AND acl.grantee = to_regrole('ponte_owner');
  IF v_actual IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION
      'audit verification: ponte_owner explicit column ACL set must be exactly the approved INSERT set (got %, want %)',
      COALESCE(v_actual, '<none>'), v_expected;
  END IF;
  -- The three column-grant writers must hold nothing beyond INSERT.
  -- (`ponte_owner` is excluded: it owns the table and inherently holds every
  -- privilege on it — an explicit self-grant does not narrow ownership.)
  FOREACH v_role IN ARRAY ARRAY[
    'ponte_app_login', 'ponte_anchor_transition', 'ponte_anchor_confirm'
  ] LOOP
    FOREACH v_one IN ARRAY v_col LOOP
      IF has_column_privilege(v_role::name, v_relid, v_one, 'SELECT')
         OR has_column_privilege(v_role::name, v_relid, v_one, 'UPDATE')
         OR has_column_privilege(v_role::name, v_relid, v_one, 'REFERENCES') THEN
        RAISE EXCEPTION
          'audit verification: % must hold INSERT only on the audit table (column %)',
          v_role, v_one;
      END IF;
    END LOOP;
  END LOOP;

  -- Untrusted identities hold ZERO column ACL entries across the complete
  -- inventory of actual user columns (not just the nine approved writer
  -- columns): a privilege on id or captured_at must be rejected too.
  FOREACH v_role IN ARRAY ARRAY[
    'ponte_app', 'ponte_anchor_operator', 'ponte_rewrap_operator',
    'ponte_anchor_confirmer', 'ponte_migrator', 'ponte_routing_lock',
    'ponte_dek_rewrap'
  ] LOOP
    SELECT count(*) INTO v_count
      FROM pg_attribute att
      JOIN pg_class c ON c.oid = att.attrelid
     CROSS JOIN LATERAL aclexplode(att.attacl) acl
     WHERE c.oid = v_relid
       AND att.attnum > 0
       AND NOT att.attisdropped
       AND acl.grantee = to_regrole(v_role);
    IF v_count <> 0 THEN
      RAISE EXCEPTION
        'audit verification: untrusted identity % holds % column ACL entries on evidence_outbox_audit (want0)',
        v_role, v_count;
    END IF;
  END LOOP;

  -- The complete set of column-ACL grantees on the audit table is exactly
  -- the four approved writer identities — no unexpected role (managed or
  -- otherwise) may hold any column privilege.
  SELECT string_agg(g, ',' ORDER BY g) INTO v_actual
    FROM (
      SELECT DISTINCT CASE WHEN acl.grantee =0 THEN '<PUBLIC>'
                           ELSE acl.grantee::regrole::text END AS g
        FROM pg_attribute att
        JOIN pg_class c ON c.oid = att.attrelid
       CROSS JOIN LATERAL aclexplode(att.attacl) acl
       WHERE c.oid = v_relid
    ) s;
  IF v_actual IS DISTINCT FROM
     'ponte_anchor_confirm,ponte_anchor_transition,ponte_app_login,ponte_owner' THEN
    RAISE EXCEPTION
      'audit verification: audit column ACL grantees must be exactly the four approved writers (got %)',
      COALESCE(v_actual, '<none>');
  END IF;

  -- No PUBLIC column ACL entry anywhere on the table.
  SELECT count(*) INTO v_count
    FROM pg_attribute att
    JOIN pg_class c ON c.oid = att.attrelid,
    LATERAL aclexplode(att.attacl) acl
   WHERE c.oid = v_relid AND acl.grantee = 0;
  IF v_count <> 0 THEN
    RAISE EXCEPTION
      'audit verification: PUBLIC holds % column privilege entries on the audit table',
      v_count;
  END IF;

  -- CHECK constraints present.
  SELECT count(*) INTO v_count
    FROM pg_constraint
   WHERE conrelid = v_relid
     AND contype = 'c'
     AND conname IN (
       'evidence_outbox_audit_operation_check',
       'evidence_outbox_audit_shape_check',
       'evidence_outbox_audit_digest_check'
     );
  IF v_count <> 3 THEN
    RAISE EXCEPTION
      'audit verification: expected3 CHECK constraints, found %', v_count;
  END IF;

  -- Capture trigger present, enabled in the ordinary 'O' state (not merely
  -- "not D": 'R' would fire only in replica mode), AFTER+ROW+INSERT/UPDATE/
  -- DELETE, and referencing exactly the capture function (tgfoid identity —
  -- name/event matching alone would accept a re-pointed trigger).
  SELECT t.tgtype, t.tgenabled::text, t.tgfoid
    INTO v_tgtype, v_enabled, v_foid
    FROM pg_trigger t
   WHERE t.tgrelid = 'evidence_outbox'::regclass
     AND t.tgname = 'audit_outbox_row'
     AND NOT t.tgisinternal;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'audit verification: audit_outbox_row trigger missing';
  END IF;
  -- tgtype bits (measured on the live server): 0x01 ROW, 0x02 BEFORE,
  -- 0x04 INSERT, 0x08 DELETE, 0x10 UPDATE. AFTER carries no bit — it is the
  -- absence of BEFORE — so ROW|AFTER|INSERT|UPDATE|DELETE = 1+4+8+16 = 29
  -- (a BEFORE variant would be 31, BEFORE INSERT row is 7).
  IF v_tgtype <> 29 THEN
    RAISE EXCEPTION
      'audit verification: audit_outbox_row has unexpected tgtype % (want29)',
      v_tgtype;
  END IF;
  IF v_enabled <> 'O' THEN
    RAISE EXCEPTION
      'audit verification: audit_outbox_row tgenabled is % (want O)',
      v_enabled;
  END IF;
  IF v_foid IS DISTINCT FROM to_regprocedure('audit_outbox_row()') THEN
    SELECT p.oid::regprocedure::text INTO v_src
      FROM pg_proc p WHERE p.oid = v_foid;
    RAISE EXCEPTION
      'audit verification: audit_outbox_row trigger references % (want audit_outbox_row())',
      COALESCE(v_src, '<unresolvable function oid>');
  END IF;

  -- Guard trigger present, enabled in the ordinary 'O' state,
  -- BEFORE+ROW+INSERT (tgtype =1+2+4 =7), and referencing exactly the
  -- guard function (tgfoid identity).
  SELECT t.tgtype, t.tgenabled::text, t.tgfoid
    INTO v_tgtype, v_enabled, v_foid
    FROM pg_trigger t
   WHERE t.tgrelid = v_relid
     AND t.tgname = 'enforce_evidence_outbox_audit_insert'
     AND NOT t.tgisinternal;
  IF NOT FOUND THEN
    RAISE EXCEPTION
      'audit verification: enforce_evidence_outbox_audit_insert trigger missing';
  END IF;
  IF v_tgtype <> 7 THEN
    RAISE EXCEPTION
      'audit verification: guard trigger has unexpected tgtype % (want7)',
      v_tgtype;
  END IF;
  IF v_enabled <> 'O' THEN
    RAISE EXCEPTION
      'audit verification: enforce_evidence_outbox_audit_insert tgenabled is % (want O)',
      v_enabled;
  END IF;
  IF v_foid IS DISTINCT FROM
     to_regprocedure('enforce_evidence_outbox_audit_insert()') THEN
    SELECT p.oid::regprocedure::text INTO v_src
      FROM pg_proc p WHERE p.oid = v_foid;
    RAISE EXCEPTION
      'audit verification: enforce_evidence_outbox_audit_insert trigger references % (want enforce_evidence_outbox_audit_insert())',
      COALESCE(v_src, '<unresolvable function oid>');
  END IF;

  -- Function ownership, invoker mode, pinned search_path, volatility.
  IF to_regprocedure('ponte_evidence_outbox_digest(jsonb)') IS NULL
     OR to_regprocedure('audit_outbox_row()') IS NULL
     OR to_regprocedure('enforce_evidence_outbox_audit_insert()') IS NULL THEN
    RAISE EXCEPTION 'audit verification: one or more audit functions are missing';
  END IF;

  FOR v_role, v_config, v_grantable IN
    SELECT p.proowner::regrole::text, p.proconfig, p.prosecdef
      FROM pg_proc p
     WHERE p.oid IN (
       to_regprocedure('ponte_evidence_outbox_digest(jsonb)'),
       to_regprocedure('audit_outbox_row()'),
       to_regprocedure('enforce_evidence_outbox_audit_insert()')
     )
  LOOP
    IF v_role <> 'ponte_owner' THEN
      RAISE EXCEPTION
        'audit verification: audit function must be owned by ponte_owner (got %)',
        v_role;
    END IF;
    IF v_grantable THEN
      RAISE EXCEPTION 'audit verification: audit function must be INVOKER mode';
    END IF;
  END LOOP;
  -- The capture function additionally pins DateStyle, TimeZone and
  -- bytea_output so `to_jsonb(NEW)` serialization is independent of the
  -- caller's session GUCs (bytea must be `\\x` hex; timestamps ISO/UTC).
  SELECT p.proconfig INTO v_config
    FROM pg_proc p
   WHERE p.oid = to_regprocedure('audit_outbox_row()');
  IF v_config IS DISTINCT FROM ARRAY[
    'search_path=pg_catalog, public, pg_temp',
    'DateStyle=ISO, MDY',
    'TimeZone=UTC',
    'bytea_output=hex'
  ]::text[] THEN
    RAISE EXCEPTION
      'audit verification: capture function proconfig drift: %',
      v_config;
  END IF;
  FOR v_role, v_config IN
    SELECT p.proowner::regrole::text, p.proconfig
      FROM pg_proc p
     WHERE p.oid IN (
       to_regprocedure('ponte_evidence_outbox_digest(jsonb)'),
       to_regprocedure('enforce_evidence_outbox_audit_insert()')
     )
  LOOP
    IF v_config IS DISTINCT FROM
       ARRAY['search_path=pg_catalog, public, pg_temp']::text[] THEN
      RAISE EXCEPTION
        'audit verification: audit function has unexpected search_path config: %',
        v_config;
    END IF;
  END LOOP;

  -- Volatility: digest IMMUTABLE, trigger functions VOLATILE.
  IF (SELECT provolatile FROM pg_proc
       WHERE oid = to_regprocedure('ponte_evidence_outbox_digest(jsonb)')) <> 'i' THEN
    RAISE EXCEPTION 'audit verification: digest function must be IMMUTABLE';
  END IF;
  IF (SELECT provolatile FROM pg_proc
       WHERE oid = to_regprocedure('audit_outbox_row()')) <> 'v'
     OR (SELECT provolatile FROM pg_proc
       WHERE oid = to_regprocedure('enforce_evidence_outbox_audit_insert()')) <> 'v' THEN
    RAISE EXCEPTION 'audit verification: trigger functions must be VOLATILE';
  END IF;

  -- Guard source really carries the depth and identity checks.
  SELECT pg_get_functiondef(oid) INTO v_src
    FROM pg_proc WHERE oid = to_regprocedure('enforce_evidence_outbox_audit_insert()');
  IF v_src NOT LIKE '%pg_trigger_depth()%'
     OR v_src NOT LIKE '%ponte_app_login%'
     OR v_src NOT LIKE '%ponte_owner%' THEN
    RAISE EXCEPTION
      'audit verification: guard function source lost the depth+identity checks';
  END IF;

  -- Digest EXECUTE ACL exactly: owner (implicit), app group, transition,
  -- confirm; no PUBLIC, no grant option, no other grantee.
  SELECT count(*),
         string_agg(a.grantee::regrole::text, ',' ORDER BY a.grantee::regrole::text),
         bool_or(a.is_grantable)
    INTO v_count, v_grantees, v_grantable
    FROM pg_proc p,
         LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
   WHERE p.oid = to_regprocedure('ponte_evidence_outbox_digest(jsonb)');
  IF v_count <> 4
     OR v_grantees IS DISTINCT FROM
        'ponte_anchor_confirm,ponte_anchor_transition,ponte_app,ponte_owner'
     OR v_grantable THEN
    RAISE EXCEPTION
      'audit verification: digest EXECUTE ACL must be exactly owner+app+transition+confirm (count=%, grantees=%, grantable=%)',
      v_count, v_grantees, v_grantable;
  END IF;

  -- Trigger functions: PUBLIC revoked; only the owner holds EXECUTE.
  FOR v_count, v_grantees, v_grantable IN
    SELECT count(*),
           string_agg(a.grantee::regrole::text, ',' ORDER BY a.grantee::regrole::text),
           bool_or(a.is_grantable)
      FROM pg_proc p,
           LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
     WHERE p.oid IN (
       to_regprocedure('audit_outbox_row()'),
       to_regprocedure('enforce_evidence_outbox_audit_insert()')
     )
     GROUP BY p.oid
  LOOP
    IF v_count <> 1 OR v_grantees <> 'ponte_owner' OR v_grantable THEN
      RAISE EXCEPTION
        'audit verification: trigger function ACL must be owner-only (count=%, grantees=%, grantable=%)',
        v_count, v_grantees, v_grantable;
    END IF;
  END LOOP;
END $$;
