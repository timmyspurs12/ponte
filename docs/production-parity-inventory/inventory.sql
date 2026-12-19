-- =============================================================================
-- PONTE production-parity inventory — pre-merge database inspection for PR #61
-- (head dd6ac7eef56be7d5cdff93a74e753f0c231d0de2, migration 019 +
-- database-provisioning Phase 2 `audit-objects:verify` /
-- `verify:anchor-confirmation-acl-and-roles` assumptions).
--
-- WHAT THIS IS
--   A single read-only report: one row per check (check_id, category, status,
--   blocking, expected, actual, detail) plus a final SUMMARY row. Every
--   expectation below is derived from repository sources — migrations/
--   019_evidence_outbox_audit.sql, src/server/database-provisioning.ts,
--   tests-backend/evidence-outbox-audit-privileges.test.ts, the CI workflow —
--   and was validated against a fully provisioned development database. See
--   RUNBOOK.md for the per-check documentation (expected value, query,
--   mismatch meaning, blocking classification).
--
-- READ-ONLY GUARANTEE
--   The script is one transaction: BEGIN, SET TRANSACTION READ ONLY, SET LOCAL
--   statement_timeout/lock_timeout/search_path, one SELECT report, COMMIT.
--   It contains no DML, no DDL, no GRANT/REVOKE, no DO block, no CALL, no
--   COPY, and never reads rolpassword or any credential material. It prints
--   no connection strings and no secrets — only catalogue facts (role names,
--   privilege sets, trigger metadata, GUC values).
--
-- HOW TO RUN (see RUNBOOK.md for the full procedure)
--   Provide the connection URL through an environment variable from your own
--   secret store; never write it into this file, the runbook, or a shell
--   history. Any existing login that can read the catalogue works — a
--   superuser is NOT required.
--
--   THE STAGE IS EXPLICIT AND NEVER INFERRED. Select exactly one stage
--   before running, by setting the custom GUC `ponte.inventory_stage` to
--   'pre'     (target has migrations 001-018 applied, NOT 019) or
--   'post'    (target has migration 019 applied, NOT 020) or
--   'guarded' (target has migrations 001-020 applied) or
--   'current' (target has migrations 001-021 applied):
--     PGOPTIONS="-c ponte.inventory_stage=post" \
--       psql "$PONTE_INVENTORY_DATABASE_URL" -X \
--       -f docs/production-parity-inventory/inventory.sql
--   or interactively:  SET ponte.inventory_stage='post'; \i inventory.sql
--   If the GUC is unset the run aborts with
--     ERROR: unrecognized configuration parameter "ponte.inventory_stage"
--   If it holds any other value the run aborts with an error naming the
--   allowed values. LEDGER-01 then reports the selected stage together with
--   the applied migration ledger as read from schema_migrations; LEDGER-02
--   makes the ledger authoritative (the exact expected sequence for the
--   stage — missing ledger, missing rows, gaps, duplicates and
--   unexpected/later entries all BLOCK); MIG-01 and MIG-02 block whenever
--   the ledger disagrees with the selected stage.
--
--   Stage semantics: before migration 019 the audit objects that 019 creates
--   (audit table, sequence, digest/capture/guard functions, the two audit
--   triggers, their CHECKs and grants) report N/A and never block; every
--   prerequisite that exists before 019 (roles, memberships, schema/database
--   ACLs, the outbox and its triggers/grants, the 017/003 trigger functions)
--   stays strictly checked in both stages. After migration 019 every audit
--   check is strict and blocking. The three migration-020 value-guard checks
--   (VAL-01..03) report N/A in both pre and post — the guarded migration is
--   absent from those profiles by definition — and become strict and blocking
--   in the guarded and current stages.
--
-- AUTOMATED VALIDATION
--   tests-backend/production-parity-inventory.test.ts validates this file's
--   read-only structure and executes it against the provisioned test
--   database, asserting the exact check inventory and zero blocking
--   mismatches.
-- =============================================================================

BEGIN;
SET TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '5s';
-- Same pin pattern the audited functions use: resolves the unqualified
-- object names below against `public` (the repository's PONTE_SCHEMA) while
-- keeping pg_catalog first.
SET LOCAL search_path = pg_catalog, public, pg_temp;

WITH checks AS (
  -- ---------------------------------------------------------------- ledger
  -- LEDGER-01 also validates the stage selection: an invalid value raises
  -- here (the cast embeds the instruction in the error message), an unset
  -- value already failed in current_setting itself. The stage is reported,
  -- never derived from the ledger — MIG-01/MIG-02 enforce agreement.
  SELECT 0 AS seq, 'LEDGER-01' AS check_id, 'ledger' AS category, 'INFO' AS status,
         '-' AS blocking,
         'informational: the explicitly selected stage plus the applied migration ledger read from schema_migrations (the stage is never inferred from the ledger)' AS expected,
         CASE WHEN current_setting('ponte.inventory_stage') NOT IN ('pre', 'post', 'guarded', 'current')
              THEN ((current_setting('ponte.inventory_stage')
                     || ': ponte.inventory_stage must be ''pre'', ''post'', ''guarded'' or ''current''')::int)::text
              WHEN to_regclass('schema_migrations') IS NULL
              THEN 'stage=' || current_setting('ponte.inventory_stage')
                   || ', applied=<ledger missing>, latest=<ledger missing>,019=<ledger missing>,020=<ledger missing>'
              ELSE 'stage=' || current_setting('ponte.inventory_stage') || ', '
                   || COALESCE((xpath('/table/row/facts/text()',
                        query_to_xml('SELECT ''applied='' || count(*)::text || '', latest='' || COALESCE((SELECT name FROM schema_migrations ORDER BY applied_at DESC, name DESC LIMIT 1), ''<none>'') || '',019='' || CASE WHEN EXISTS (SELECT 1 FROM schema_migrations WHERE name = ''019_evidence_outbox_audit'') THEN ''applied'' ELSE ''absent'' END || '',020='' || CASE WHEN EXISTS (SELECT 1 FROM schema_migrations WHERE name = ''020_evidence_outbox_value_guards'') THEN ''applied'' ELSE ''absent'' END AS facts FROM schema_migrations',
                                     true, false, '')))[1]::text,
                      'applied=<ledger missing>, latest=<ledger missing>,019=<ledger missing>,020=<ledger missing>')
         END AS actual,
         'An unset stage aborts the run; an invalid stage aborts with the allowed values in the error; MIG-01/MIG-02 block on any stage/ledger disagreement' AS detail
    FROM (SELECT 1) skip

  UNION ALL
  -- LEDGER-02 makes the ledger authoritative: the applied set must equal the
  -- repository's expected migration sequence for the selected stage (pre =
  -- 001-018, post = 001-019, guarded = 001-020, current = 001-021). Expected list mirrors
  -- migrations/*.sql sorted
  -- by filename (scripts/migrate.ts applies them in that order and records
  -- name = filename minus .sql; name is PRIMARY KEY, so duplicates are a
  -- defence-in-depth condition). An unfamiliar later migration is
  -- 'unexpected' here and BLOCKS until this list is updated alongside the
  -- new migration file.
  SELECT 0 AS seq, 'LEDGER-02' AS check_id, 'ledger' AS category,
         CASE WHEN t.actual LIKE 'complete%' THEN 'OK' ELSE 'MISMATCH' END AS status,
         'BLOCKS' AS blocking,
         'schema_migrations contains exactly the expected migration sequence for the selected stage: pre = 001_foundation … 018_anchor_confirmation_boundary (019/020 absent), post = 001_foundation … 019_evidence_outbox_audit (020 absent), guarded = 001_foundation … 020_evidence_outbox_value_guards, current = 001_foundation … 021_idempotency_actor_ownership — no missing, duplicate, unexpected or later entries' AS expected,
         t.actual,
         'The ledger cannot establish the selected stage (missing ledger, missing row, sequence gap, duplicate, unknown or later migration) — such a ledger BLOCKS: resolve it, or update this script''s expected list when the repository itself gains a migration, before trusting any other row' AS detail
    FROM (SELECT CASE WHEN to_regclass('schema_migrations') IS NULL THEN '<ledger missing>'
                      ELSE (SELECT CASE WHEN missing = '' AND unexpected = '' AND duplicates = ''
                                         THEN 'complete: ' || total || ' entries, stage=' || current_setting('ponte.inventory_stage')
                                         ELSE concat_ws('; ',
                                                CASE WHEN missing <> '' THEN 'missing: ' || missing END,
                                                CASE WHEN unexpected <> '' THEN 'unexpected: ' || unexpected END,
                                                CASE WHEN duplicates <> '' THEN 'duplicate: ' || duplicates END)
                                    END
                               FROM (SELECT COALESCE((SELECT string_agg(e, ', ' ORDER BY e)
                                                        FROM unnest(expected_arr) e
                                                       WHERE e <> ALL(actual_names)), '') AS missing,
                                            COALESCE((SELECT string_agg(n, ', ' ORDER BY n)
                                                        FROM unnest(actual_names) n
                                                       WHERE n <> ALL(expected_arr)), '') AS unexpected,
                                            COALESCE((xpath('/table/row/dups/text()', doc))[1]::text, '') AS duplicates,
                                            cardinality(actual_names)::text AS total
                                       FROM (SELECT expected_arr,
                                                    string_to_array(COALESCE((xpath('/table/row/names/text()', doc))[1]::text, ''), ',') AS actual_names,
                                                    doc
                                               FROM (SELECT CASE current_setting('ponte.inventory_stage')
                                                         WHEN 'pre' THEN string_to_array('001_foundation,002_audit_metadata,003_route_decision_evidence,004_kms_envelope_metadata,005_local_test_provider_provenance,006_github_external_identities,007_evidence_outbox_pending_default,008_routing_lock_functions,009_dek_wrapping_revisions,010_payment_provider_sandbox,011_intent_creation_lifecycle,012_deferred_webhook_outcome,013_adjustment_observation_identity,014_planned_intent_expiry,015_webhook_provider_payment_id,016_adjustment_observation_ordering,017_anchor_submission_recovery,018_anchor_confirmation_boundary', ',')
                                                         WHEN 'post' THEN string_to_array('001_foundation,002_audit_metadata,003_route_decision_evidence,004_kms_envelope_metadata,005_local_test_provider_provenance,006_github_external_identities,007_evidence_outbox_pending_default,008_routing_lock_functions,009_dek_wrapping_revisions,010_payment_provider_sandbox,011_intent_creation_lifecycle,012_deferred_webhook_outcome,013_adjustment_observation_identity,014_planned_intent_expiry,015_webhook_provider_payment_id,016_adjustment_observation_ordering,017_anchor_submission_recovery,018_anchor_confirmation_boundary,019_evidence_outbox_audit', ',')
                                                         WHEN 'guarded' THEN string_to_array('001_foundation,002_audit_metadata,003_route_decision_evidence,004_kms_envelope_metadata,005_local_test_provider_provenance,006_github_external_identities,007_evidence_outbox_pending_default,008_routing_lock_functions,009_dek_wrapping_revisions,010_payment_provider_sandbox,011_intent_creation_lifecycle,012_deferred_webhook_outcome,013_adjustment_observation_identity,014_planned_intent_expiry,015_webhook_provider_payment_id,016_adjustment_observation_ordering,017_anchor_submission_recovery,018_anchor_confirmation_boundary,019_evidence_outbox_audit,020_evidence_outbox_value_guards', ',')
                                                         ELSE string_to_array('001_foundation,002_audit_metadata,003_route_decision_evidence,004_kms_envelope_metadata,005_local_test_provider_provenance,006_github_external_identities,007_evidence_outbox_pending_default,008_routing_lock_functions,009_dek_wrapping_revisions,010_payment_provider_sandbox,011_intent_creation_lifecycle,012_deferred_webhook_outcome,013_adjustment_observation_identity,014_planned_intent_expiry,015_webhook_provider_payment_id,016_adjustment_observation_ordering,017_anchor_submission_recovery,018_anchor_confirmation_boundary,019_evidence_outbox_audit,020_evidence_outbox_value_guards,021_idempotency_actor_ownership', ',') END AS expected_arr,
                                                            query_to_xml('SELECT COALESCE(string_agg(name, '','' ORDER BY name), '''') AS names, COALESCE((SELECT string_agg(name || '' (x'' || c || '')'', '', '') FROM (SELECT name, count(*) AS c FROM schema_migrations GROUP BY name HAVING count(*) > 1) d), '''') AS dups FROM schema_migrations', true, false, '') AS doc) base) p)) END AS actual) t

  UNION ALL
  -- ---------------------------------------------------------------- version
  SELECT 1 AS seq, 'PG-01' AS check_id, 'version' AS category,
         CASE WHEN t.actual >= 160000 THEN 'OK' ELSE 'MISMATCH' END AS status,
         'BLOCKS' AS blocking,
         'server_version_num >= 160000 (PostgreSQL 16+ required)' AS expected,
         t.actual::text AS actual,
         'Phase 1 provisioning refuses PostgreSQL below 16 (CI guards15 and tests16/18)' AS detail
    FROM (SELECT current_setting('server_version_num')::int AS actual) t

  UNION ALL
  -- -------------------------------------------------------------- migration
  SELECT 2, 'MIG-01', 'migration',
         CASE WHEN t.actual = CASE WHEN t.stage = 'pre' THEN 'absent' ELSE 'present' END
              THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'stage=pre: schema_migrations must NOT contain 019_evidence_outbox_audit; stage=post, guarded or current: exactly one such row (the stage is explicit — the ledger must agree with it, never the other way round)',
         t.actual,
         'A stage/ledger disagreement means the stage was selected wrong or 019 was applied partially — resolve it before trusting any other row of this report'
    FROM (SELECT CASE WHEN to_regclass('schema_migrations') IS NULL THEN '<missing>'
                      WHEN (xpath('/table/row/r/text()',
                             query_to_xml('SELECT CASE WHEN EXISTS (SELECT 1 FROM schema_migrations WHERE name = ''019_evidence_outbox_audit'') THEN ''present'' ELSE ''absent'' END AS r',
                                          true, false, '')))[1]::text = 'present'
                       THEN 'present'
                      ELSE 'absent' END AS actual,
                 current_setting('ponte.inventory_stage') AS stage) t

  UNION ALL
  SELECT 3, 'MIG-02', 'migration',
         CASE WHEN t.stage = 'pre'
              THEN CASE WHEN t.actual IS NULL THEN 'OK' ELSE 'MISMATCH' END
              ELSE CASE WHEN t.actual IS NULL THEN 'MISMATCH' ELSE 'OK' END END,
         'BLOCKS',
         'stage=pre: evidence_outbox_audit must NOT exist (migration 019 not applied); stage=post, guarded or current: exists (owner shown)',
         COALESCE(t.actual, '<absent>'),
         'The audit table is created by migration 019 — its presence must match the selected stage; post-stage every audit check below presupposes it'
    FROM (SELECT (SELECT c.relname || ' (owner ' || c.relowner::regrole::text || ')'
                    FROM pg_class c
                   WHERE c.oid = to_regclass('evidence_outbox_audit')) AS actual,
                 current_setting('ponte.inventory_stage') AS stage) t

  UNION ALL
  -- --------------------------------------------------- 019-object absence
  -- ABS-01..03 cover every object category migration 019 creates, so an
  -- orphaned 019 object in the pre stage blocks even where MIG-02 (table)
  -- and TRG-05 (trigger anti-join) do not reach: the identity sequence,
  -- the three functions, and both triggers by name on any public table.
  -- The table itself is MIG-02; its indexes and CHECK constraints cannot
  -- exist without it; grants live on these objects and die with them.
  SELECT 4 AS seq, 'ABS-01', 'migration',
         CASE WHEN t.stage = 'pre'
              THEN CASE WHEN t.present THEN 'MISMATCH' ELSE 'OK' END
              ELSE CASE WHEN t.present THEN 'OK' ELSE 'MISMATCH' END END,
         'BLOCKS',
         'stage=pre: identity sequence evidence_outbox_audit_id_seq must NOT exist; stage=post, guarded or current: must exist (created with the audit table by migration 019)',
         CASE WHEN t.present THEN 'present' ELSE 'absent' END,
         'In the pre stage any object created by migration 019 is orphaned residue of a partial/aborted 019 run or a manual leftover; in the post/guarded/current stage a missing sequence breaks every audit INSERT identity'
    FROM (SELECT current_setting('ponte.inventory_stage') AS stage,
                 EXISTS (SELECT 1 FROM pg_class c
                          JOIN pg_namespace n ON n.oid = c.relnamespace
                          WHERE n.nspname = 'public'
                            AND c.relname = 'evidence_outbox_audit_id_seq'
                            AND c.relkind = 'S') AS present) t

  UNION ALL
  SELECT 4 AS seq, 'ABS-02', 'migration',
         CASE WHEN t.stage = 'pre'
              THEN CASE WHEN t.any_present THEN 'MISMATCH' ELSE 'OK' END
              ELSE CASE WHEN t.exact_cnt = 3 THEN 'OK' ELSE 'MISMATCH' END END,
         'BLOCKS',
         'stage=pre: none of the three functions 019 creates (ponte_evidence_outbox_digest(jsonb), audit_outbox_row(), enforce_evidence_outbox_audit_insert()) may exist in schema public (any signature); stage=post, guarded or current: all three exact signatures exist',
         t.list,
         'In the pre stage an019 function without its migration is orphaned residue — functions outlive a dropped audit table; in the post/guarded/current stage a missing function breaks capture, digesting or the insert guard (FN-01/FN-05/FN-06 assess correctness, this check assesses presence)'
    FROM (SELECT current_setting('ponte.inventory_stage') AS stage,
                 EXISTS (SELECT 1 FROM pg_proc p
                          JOIN pg_namespace n ON n.oid = p.pronamespace
                          WHERE n.nspname = 'public'
                            AND p.proname IN ('ponte_evidence_outbox_digest',
                                              'audit_outbox_row',
                                              'enforce_evidence_outbox_audit_insert')) AS any_present,
                 (CASE WHEN to_regprocedure('ponte_evidence_outbox_digest(jsonb)') IS NOT NULL THEN 1 ELSE 0 END
                + CASE WHEN to_regprocedure('audit_outbox_row()') IS NOT NULL THEN 1 ELSE 0 END
                + CASE WHEN to_regprocedure('enforce_evidence_outbox_audit_insert()') IS NOT NULL THEN 1 ELSE 0 END) AS exact_cnt,
                 COALESCE((SELECT string_agg(p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
                                             ', ' ORDER BY p.proname || pg_get_function_identity_arguments(p.oid))
                             FROM pg_proc p
                             JOIN pg_namespace n ON n.oid = p.pronamespace
                            WHERE n.nspname = 'public'
                              AND p.proname IN ('ponte_evidence_outbox_digest',
                                                'audit_outbox_row',
                                                'enforce_evidence_outbox_audit_insert')), '<none>') AS list) t

  UNION ALL
  SELECT 4 AS seq, 'ABS-03', 'migration',
         CASE WHEN t.stage = 'pre'
              THEN CASE WHEN t.cnt = 0 THEN 'OK' ELSE 'MISMATCH' END
              ELSE CASE WHEN t.cnt = 2 THEN 'OK' ELSE 'MISMATCH' END END,
         'BLOCKS',
         'stage=pre: neither trigger 019 creates (audit_outbox_row, enforce_evidence_outbox_audit_insert) may exist on any table in schema public; stage=post, guarded or current: both exist',
         t.list,
         'audit_outbox_row hangs on the pre-existing outbox, so it can outlive any partial 019 state — in the pre stage it is orphaned residue (TRG-05 also flags it); in the post/guarded/current stage a missing trigger stops capture or the insert guard'
    FROM (SELECT current_setting('ponte.inventory_stage') AS stage,
                 (SELECT count(*)
                    FROM pg_trigger t
                    JOIN pg_class c ON c.oid = t.tgrelid
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                   WHERE n.nspname = 'public'
                     AND t.tgname IN ('audit_outbox_row',
                                      'enforce_evidence_outbox_audit_insert')) AS cnt,
                 COALESCE((SELECT string_agg(c.relname || '.' || t.tgname,
                                             ', ' ORDER BY c.relname || '.' || t.tgname)
                             FROM pg_trigger t
                             JOIN pg_class c ON c.oid = t.tgrelid
                             JOIN pg_namespace n ON n.oid = c.relnamespace
                            WHERE n.nspname = 'public'
                              AND t.tgname IN ('audit_outbox_row',
                                               'enforce_evidence_outbox_audit_insert')), '<none>') AS list) t

  UNION ALL
  -- ----------------------------------------------------------------- roles
  SELECT 4, 'ROLE-01', 'roles',
         CASE WHEN t.actual = 'all11 present' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'all 11 managed roles exist: ponte_anchor_confirm,ponte_anchor_confirmer,ponte_anchor_operator,ponte_anchor_transition,ponte_app,ponte_app_login,ponte_dek_rewrap,ponte_migrator,ponte_owner,ponte_rewrap_operator,ponte_routing_lock',
         t.actual,
         'A missing role breaks Phase 1 fail-closed verification and every privilege check that names it'
    FROM (SELECT COALESCE(
            (SELECT string_agg(x, ',' ORDER BY x)
               FROM unnest(ARRAY[
                 'ponte_anchor_confirm','ponte_anchor_confirmer',
                 'ponte_anchor_operator','ponte_anchor_transition',
                 'ponte_app','ponte_app_login','ponte_dek_rewrap',
                 'ponte_migrator','ponte_owner','ponte_rewrap_operator',
                 'ponte_routing_lock'
               ]) AS x
              WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = x)),
            'all11 present') AS actual) t

  UNION ALL
  SELECT 5, 'ROLE-02', 'roles',
         CASE WHEN t.actual = '<none>' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'zero managed roles hold rolsuper/rolcreatedb/rolcreaterole/rolreplication/rolbypassrls',
         t.actual,
         'Any hardened attribute on a managed role widens the blast radius beyond the approved model'
    FROM (SELECT COALESCE(
            (SELECT string_agg(rolname, ',' ORDER BY rolname)
               FROM pg_roles
              WHERE rolname = ANY(ARRAY[
                'ponte_anchor_confirm','ponte_anchor_confirmer',
                'ponte_anchor_operator','ponte_anchor_transition',
                'ponte_app','ponte_app_login','ponte_dek_rewrap',
                'ponte_migrator','ponte_owner','ponte_rewrap_operator',
                'ponte_routing_lock'
              ])
                AND (rolsuper OR rolcreatedb OR rolcreaterole
                     OR rolreplication OR rolbypassrls)),
            '<none>') AS actual) t

  UNION ALL
  SELECT 6, 'ROLE-03', 'roles',
         CASE WHEN t.actual = 'ponte_anchor_confirmer,ponte_anchor_operator,ponte_app_login,ponte_migrator,ponte_rewrap_operator'
              THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'LOGIN set exactly ponte_anchor_confirmer,ponte_anchor_operator,ponte_app_login,ponte_migrator,ponte_rewrap_operator (remaining six NOLOGIN)',
         t.actual,
         'A NOLOGIN owner becoming a login (or vice versa) breaks the identity boundary the audit guards assume'
    FROM (SELECT COALESCE(
            (SELECT string_agg(rolname, ',' ORDER BY rolname)
               FROM pg_roles
              WHERE rolname = ANY(ARRAY[
                'ponte_anchor_confirm','ponte_anchor_confirmer',
                'ponte_anchor_operator','ponte_anchor_transition',
                'ponte_app','ponte_app_login','ponte_dek_rewrap',
                'ponte_migrator','ponte_owner','ponte_rewrap_operator',
                'ponte_routing_lock'
              ])
                AND rolcanlogin),
            '<none>') AS actual) t

  UNION ALL
  SELECT 7, 'ROLE-04', 'roles',
         CASE WHEN t.actual = 'ponte_anchor_confirm,ponte_anchor_confirmer,ponte_anchor_operator,ponte_anchor_transition,ponte_app,ponte_owner,ponte_rewrap_operator'
              THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'NOINHERIT set exactly ponte_anchor_confirm,ponte_anchor_confirmer,ponte_anchor_operator,ponte_anchor_transition,ponte_app,ponte_owner,ponte_rewrap_operator (the remaining four INHERIT: ponte_app_login,ponte_migrator,ponte_routing_lock,ponte_dek_rewrap)',
         t.actual,
         'NOINHERIT is load-bearing on these seven (Phase 1 alter-role steps): an inherited privilege would cross a SET ROLE wall the tests pin'
    FROM (SELECT COALESCE(
            (SELECT string_agg(rolname, ',' ORDER BY rolname)
               FROM pg_roles
              WHERE rolname = ANY(ARRAY[
                'ponte_anchor_confirm','ponte_anchor_confirmer',
                'ponte_anchor_operator','ponte_anchor_transition',
                'ponte_app','ponte_app_login','ponte_dek_rewrap',
                'ponte_migrator','ponte_owner','ponte_rewrap_operator',
                'ponte_routing_lock'
              ])
                AND NOT rolinherit),
            '<none>') AS actual) t

  UNION ALL
  SELECT 8, 'ROLE-05', 'roles', 'INFO', '-',
         'informational only',
         COALESCE((SELECT string_agg(rolname, ',' ORDER BY rolname)
                     FROM pg_roles WHERE rolsuper), '<none>'),
         'Superusers bypass every check in this inventory — review who appears here before signing off'
    FROM (SELECT 1) skip

  UNION ALL
  -- ------------------------------------------------------------- memberships
  SELECT 9, 'MEM-01', 'memberships',
         CASE WHEN t.actual = '<all six present>' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'six rows: ponte_app_login->ponte_app(i=t,s=f); ponte_migrator->ponte_owner(i=f,s=t); ponte_owner->ponte_anchor_confirm(i=f,s=t); ponte_owner->ponte_anchor_operator(i=f,s=t); ponte_owner->ponte_anchor_transition(i=f,s=t); ponte_owner->ponte_routing_lock(i=f,s=t); all admin=f',
         t.actual,
         'These are the ONLY permanent memberships in the identity graph; a missing or wrong-options row breaks SET ROLE reachability or creates a privilege path'
    FROM (SELECT COALESCE(
            (SELECT string_agg(p.member || '->' || p.granted, ',' ORDER BY p.member || '->' || p.granted)
               FROM (VALUES
                 ('ponte_app_login','ponte_app',true,false),
                 ('ponte_migrator','ponte_owner',false,true),
                 ('ponte_owner','ponte_anchor_confirm',false,true),
                 ('ponte_owner','ponte_anchor_operator',false,true),
                 ('ponte_owner','ponte_anchor_transition',false,true),
                 ('ponte_owner','ponte_routing_lock',false,true)
               ) AS p(member, granted, inh, seto)
              WHERE NOT EXISTS (
                SELECT 1 FROM pg_auth_members am
                  JOIN pg_roles m ON m.oid = am.member
                  JOIN pg_roles g ON g.oid = am.roleid
                 WHERE m.rolname = p.member AND g.rolname = p.granted
                   AND am.inherit_option = p.inh AND am.set_option = p.seto
                   AND NOT am.admin_option)),
            '<all six present>') AS actual) t

  UNION ALL
  SELECT 10, 'MEM-02', 'memberships',
         CASE WHEN t.actual = '<none>' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'no membership rows involving managed roles beyond the six approved; tolerated besides the six: the creating administrator automatic ADMIN OPTION rows (admin=t,inherit=f,set=f with a non-managed member), the Aiven control-plane rows (member avnadmin, admin=t,inherit=t,set=t, on the five provider-managed logins), and the Aiven bootstrap-superuser row on ponte_rewrap_operator',
         t.actual,
         'An unexpected row is a new privilege path or an option drift the membership walls no longer describe'
    FROM (SELECT COALESCE(
            (SELECT string_agg(
                      m.rolname || '->' || g.rolname
                      || '[a=' || am.admin_option::text
                      || ',i=' || am.inherit_option::text
                      || ',s=' || am.set_option::text || ']',
                      ',' ORDER BY m.rolname || '->' || g.rolname)
               FROM pg_auth_members am
                 JOIN pg_roles m ON m.oid = am.member
                 JOIN pg_roles g ON g.oid = am.roleid
              WHERE (m.rolname = ANY(ARRAY[
                       'ponte_anchor_confirm','ponte_anchor_confirmer',
                       'ponte_anchor_operator','ponte_anchor_transition',
                       'ponte_app','ponte_app_login','ponte_dek_rewrap',
                       'ponte_migrator','ponte_owner','ponte_rewrap_operator',
                       'ponte_routing_lock'])
                     OR g.rolname = ANY(ARRAY[
                       'ponte_anchor_confirm','ponte_anchor_confirmer',
                       'ponte_anchor_operator','ponte_anchor_transition',
                       'ponte_app','ponte_app_login','ponte_dek_rewrap',
                       'ponte_migrator','ponte_owner','ponte_rewrap_operator',
                       'ponte_routing_lock']))
                AND (m.rolname || '->' || g.rolname
                     || ':' || am.inherit_option::text
                     || ':' || am.set_option::text) NOT IN (
                       'ponte_app_login->ponte_app:true:false',
                       'ponte_migrator->ponte_owner:false:true',
                       'ponte_owner->ponte_anchor_confirm:false:true',
                       'ponte_owner->ponte_anchor_operator:false:true',
                       'ponte_owner->ponte_anchor_transition:false:true',
                       'ponte_owner->ponte_routing_lock:false:true')
                AND NOT (am.admin_option AND NOT am.inherit_option
                         AND NOT am.set_option
                         AND NOT (m.rolname = ANY(ARRAY[
                               'ponte_anchor_confirm','ponte_anchor_confirmer',
                               'ponte_anchor_operator','ponte_anchor_transition',
                               'ponte_app','ponte_app_login','ponte_dek_rewrap',
                               'ponte_migrator','ponte_owner','ponte_rewrap_operator',
                               'ponte_routing_lock'])))
                AND NOT (m.rolname = 'avnadmin'
                         AND am.admin_option AND am.inherit_option
                         AND am.set_option
                         AND g.rolname = ANY(ARRAY[
                               'ponte_app_login','ponte_migrator',
                               'ponte_rewrap_operator','ponte_anchor_operator',
                               'ponte_anchor_confirmer']))
                AND NOT (m.rolname = 'postgres'
                         AND am.admin_option
                         AND g.rolname = 'ponte_rewrap_operator'
                         AND (SELECT rolsuper FROM pg_roles
                               WHERE rolname = 'postgres'))),
            '<none>') AS actual) t

  UNION ALL
  SELECT 11, 'MEM-03', 'memberships',
         CASE WHEN t.actual = '<none reachable>' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'all 14 wall pairs unreachable in both SET and USAGE modes',
         t.actual,
         'A reachable wall pair means an application or untrusted identity can assume a privileged role — privilege widening'
    FROM (SELECT COALESCE(
            (SELECT string_agg(
                      w.frm || '->' || w.tgt || '/' || m.mode
                      || CASE WHEN to_regrole(w.frm) IS NULL
                                   OR to_regrole(w.tgt) IS NULL
                              THEN ' (participant missing)' ELSE '' END,
                      ',' ORDER BY w.frm || '->' || w.tgt || '/' || m.mode)
               FROM (VALUES
                 ('ponte_app','ponte_owner'),
                 ('ponte_app','ponte_anchor_transition'),
                 ('ponte_app','ponte_anchor_confirm'),
                 ('ponte_app','ponte_anchor_operator'),
                 ('ponte_app_login','ponte_owner'),
                 ('ponte_app_login','ponte_anchor_transition'),
                 ('ponte_app_login','ponte_anchor_confirm'),
                 ('ponte_app_login','ponte_anchor_operator'),
                 ('ponte_anchor_confirmer','ponte_owner'),
                 ('ponte_anchor_confirmer','ponte_anchor_transition'),
                 ('ponte_anchor_confirmer','ponte_anchor_confirm'),
                 ('ponte_anchor_operator','ponte_anchor_confirm'),
                 ('ponte_anchor_operator','ponte_owner'),
                 ('ponte_anchor_transition','ponte_anchor_confirm')
               ) AS w(frm, tgt)
                 CROSS JOIN unnest(ARRAY['SET','USAGE']) AS m(mode)
              WHERE pg_has_role(to_regrole(w.frm), to_regrole(w.tgt), m.mode) IS TRUE
                 OR to_regrole(w.frm) IS NULL
                 OR to_regrole(w.tgt) IS NULL),
            '<none reachable>') AS actual) t

  UNION ALL
  SELECT 12, 'MEM-04', 'memberships',
         CASE WHEN t.actual = '<all reachable>' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'SET-role paths reachable: ponte_migrator->ponte_owner; ponte_owner->ponte_anchor_transition; ponte_owner->ponte_anchor_operator; ponte_owner->ponte_anchor_confirm; ponte_owner->ponte_routing_lock; ponte_migrator->ponte_anchor_confirm (transitive)',
         t.actual,
         'The administrative path (migrator -> owner -> anchors) is how migrations and provisioning elevate; a broken hop fails every administrative run'
    FROM (SELECT COALESCE(
            (SELECT string_agg(
                      p.frm || '->' || p.tgt
                      || CASE WHEN to_regrole(p.frm) IS NULL
                                   OR to_regrole(p.tgt) IS NULL
                              THEN ' (participant missing)' ELSE '' END,
                      ',' ORDER BY p.frm || '->' || p.tgt)
               FROM (VALUES
                 ('ponte_migrator','ponte_owner'),
                 ('ponte_owner','ponte_anchor_transition'),
                 ('ponte_owner','ponte_anchor_operator'),
                 ('ponte_owner','ponte_anchor_confirm'),
                 ('ponte_owner','ponte_routing_lock'),
                 ('ponte_migrator','ponte_anchor_confirm')
               ) AS p(frm, tgt)
              WHERE pg_has_role(to_regrole(p.frm), to_regrole(p.tgt), 'SET') IS NOT TRUE
                 OR to_regrole(p.frm) IS NULL
                 OR to_regrole(p.tgt) IS NULL),
            '<all reachable>') AS actual) t

  UNION ALL
  SELECT 13, 'MEM-05', 'memberships',
         CASE WHEN t.n = 0 THEN 'OK'
              WHEN t.bad = 0 THEN 'INFO'
              ELSE 'MISMATCH' END,
         CASE WHEN t.bad > 0 THEN 'BLOCKS' ELSE '-' END,
         'ponte_rewrap_operator is a leaf (zero rows); tolerated provider rows: avnadmin->ponte_rewrap_operator with admin=t,inherit=t,set=t granted by the postgres superuser, the creating administrator automatic ADMIN OPTION (admin=t,inherit=f,set=f, non-managed member), or a postgres-superuser admin row; any other row blocks',
         t.actual,
         'Phase 1 fail-closed: the rewrap operator must be a leaf with only the documented provider memberships; an unexpected row (including a parent membership or a wrong-option avnadmin row) is an unapproved privilege path'
    FROM (SELECT count(*) AS n,
                 count(*) FILTER (
                   WHERE m.rolname = 'ponte_rewrap_operator'
                      OR NOT (
                           -- observed Aiven control-plane row, exact options and grantor
                           (am.admin_option AND am.inherit_option AND am.set_option
                            AND m.rolname = 'avnadmin'
                            AND EXISTS (SELECT 1 FROM pg_roles gr
                                         WHERE gr.rolname = 'postgres'
                                           AND gr.rolsuper AND gr.oid = am.grantor))
                           -- creating administrator's automatic ADMIN OPTION (never on
                           -- rewrap itself when the member is avnadmin: that row must
                           -- match the exact control-plane shape above)
                           OR (am.admin_option AND NOT am.inherit_option
                               AND NOT am.set_option
                               AND NOT (m.rolname = ANY(ARRAY[
                                     'ponte_anchor_confirm','ponte_anchor_confirmer',
                                     'ponte_anchor_operator','ponte_anchor_transition',
                                     'ponte_app','ponte_app_login','ponte_dek_rewrap',
                                     'ponte_migrator','ponte_owner','ponte_rewrap_operator',
                                     'ponte_routing_lock']))
                               AND NOT (m.rolname = 'avnadmin'
                                       AND g.rolname = 'ponte_rewrap_operator'))
                           -- Aiven bootstrap superuser membership (options unpinned,
                           -- mirroring the provisioning allowance)
                           OR (m.rolname = 'postgres' AND am.admin_option
                               AND EXISTS (SELECT 1 FROM pg_roles gr
                                            WHERE gr.rolname = 'postgres'
                                              AND gr.rolsuper))
                         )
                 ) AS bad,
                 COALESCE(string_agg(
                           m.rolname || '->' || g.rolname
                           || '[a=' || am.admin_option::text
                           || ',i=' || am.inherit_option::text
                           || ',s=' || am.set_option::text || ']',
                           ',' ORDER BY m.rolname || '->' || g.rolname),
                          '<leaf: no memberships>') AS actual
            FROM pg_auth_members am
              JOIN pg_roles m ON m.oid = am.member
              JOIN pg_roles g ON g.oid = am.roleid
           WHERE m.rolname = 'ponte_rewrap_operator'
              OR g.rolname = 'ponte_rewrap_operator') t

  UNION ALL
  -- ---------------------------------------------------------- schema access
  SELECT 14, 'SCH-01', 'schema',
         CASE WHEN t.actual = '<all eight conform>' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'for the eight runtime identities (ponte_app,ponte_app_login,ponte_migrator,ponte_rewrap_operator,ponte_anchor_transition,ponte_anchor_operator,ponte_anchor_confirm,ponte_anchor_confirmer): schema public USAGE=true and CREATE=false',
         t.actual,
         'Lost USAGE breaks every session; held CREATE lets a runtime identity create objects and escalate the writer-with-CREATE residual'
    FROM (SELECT CASE WHEN to_regnamespace('public') IS NULL
                       THEN '<public schema missing>'
                      ELSE COALESCE(
            (SELECT string_agg(r.rol || ':USAGE=' || COALESCE(q.u::text, '<role missing>')
                               || ',CREATE=' || COALESCE(q.c::text, '<role missing>'),
                              ',' ORDER BY r.rol)
               FROM (VALUES
                 ('ponte_app'),('ponte_app_login'),('ponte_migrator'),
                 ('ponte_rewrap_operator'),('ponte_anchor_transition'),
                 ('ponte_anchor_operator'),('ponte_anchor_confirm'),
                 ('ponte_anchor_confirmer')
               ) AS r(rol)
                 CROSS JOIN LATERAL (
                   SELECT has_schema_privilege(to_regrole(r.rol), to_regnamespace('public'), 'USAGE') AS u,
                          has_schema_privilege(to_regrole(r.rol), to_regnamespace('public'), 'CREATE') AS c
                 ) q
              WHERE NOT (q.u IS TRUE AND q.c IS NOT TRUE)),
            '<all eight conform>') END AS actual) t

  UNION ALL
  SELECT 15, 'SCH-02', 'schema',
         CASE WHEN t.actual = 'USAGE=true,CREATE=true' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'ponte_owner effectively holds USAGE and CREATE on schema public',
         t.actual,
         'The migration runner elevates to ponte_owner; without schema CREATE every migration fails (Phase 1 verify-role:schema-owner-effective)'
    FROM (SELECT COALESCE(
                  'USAGE=' || has_schema_privilege(to_regrole('ponte_owner'), to_regnamespace('public'), 'USAGE')
                  || ',CREATE=' || has_schema_privilege(to_regrole('ponte_owner'), to_regnamespace('public'), 'CREATE'),
                  '<ponte_owner role or public schema missing>') AS actual) t

  UNION ALL
  SELECT 16, 'SCH-03', 'schema',
         CASE WHEN t.actual = '<only ponte_owner>' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'among the 11 managed roles only ponte_owner holds effective CREATE on schema public',
         t.actual,
         'A second CREATE holder is an unapproved object-creation surface (derived: only the owner grant step exists)'
    FROM (SELECT CASE WHEN to_regnamespace('public') IS NULL
                       THEN '<public schema missing>'
                      ELSE COALESCE(
            (SELECT string_agg(r.rolname, ',' ORDER BY r.rolname)
               FROM pg_roles r
              WHERE r.rolname = ANY(ARRAY[
                'ponte_anchor_confirm','ponte_anchor_confirmer',
                'ponte_anchor_operator','ponte_anchor_transition',
                'ponte_app','ponte_app_login','ponte_dek_rewrap',
                'ponte_migrator','ponte_owner','ponte_rewrap_operator',
                'ponte_routing_lock'])
                AND r.rolname <> 'ponte_owner'
                AND has_schema_privilege(r.oid, to_regnamespace('public'), 'CREATE') IS TRUE),
            '<only ponte_owner>') END AS actual) t

  UNION ALL
  -- -------------------------------------------------------- database access
  SELECT 17, 'DB-01', 'database',
         CASE WHEN t.actual = '0' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'the database ACL is explicitly set with zero PUBLIC (grantee=0) entries — a NULL datacl means the defaults still grant PUBLIC CONNECT+TEMP',
         t.actual,
         'Phase 1 revokes ALL database privileges from PUBLIC; a NULL datacl (defaults intact) or a PUBLIC entry reopens CONNECT/CREATE/TEMP to anonymous roles'
    FROM (SELECT CASE
                   WHEN (SELECT datacl IS NULL FROM pg_database
                          WHERE datname = current_database())
                     THEN '<acl not set: PUBLIC holds default CONNECT+TEMP>'
                   ELSE (SELECT count(*)::text
                           FROM pg_database d
                           CROSS JOIN LATERAL aclexplode(d.datacl) a
                          WHERE d.datname = current_database()
                            AND a.grantee = 0)
                 END AS actual) t

  UNION ALL
  SELECT 18, 'DB-02', 'database',
         CASE WHEN t.actual = '<all five CONNECT>' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'effective CONNECT for the five provider logins: ponte_app_login,ponte_migrator,ponte_rewrap_operator,ponte_anchor_operator,ponte_anchor_confirmer',
         t.actual,
         'A login without CONNECT cannot reach the database at all (Phase 1 database:grant-* steps)'
    FROM (SELECT COALESCE(
            (SELECT string_agg(r.rol, ',' ORDER BY r.rol)
               FROM (VALUES
                 ('ponte_app_login'),('ponte_migrator'),
                 ('ponte_rewrap_operator'),('ponte_anchor_operator'),
                 ('ponte_anchor_confirmer')
               ) AS r(rol)
              WHERE has_database_privilege(to_regrole(r.rol), current_database(), 'CONNECT') IS NOT TRUE),
            '<all five CONNECT>') AS actual) t

  UNION ALL
  SELECT 19, 'DB-03', 'database',
         CASE WHEN t.actual = '<conform>' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'database TEMP=false for all 11 managed roles; database CREATE=false for the 10 managed roles other than ponte_owner',
         t.actual,
         'TEMP/CREATE on the database are the temp-object and scratch-schema surfaces; only the bootstrap superuser may hold them (privileges test pins TEMP for all11)'
    FROM (SELECT COALESCE(
            (SELECT string_agg(v, ',' ORDER BY v)
               FROM (
                 SELECT r.rolname || ':TEMP' AS v
                   FROM pg_roles r
                  WHERE r.rolname = ANY(ARRAY[
                    'ponte_anchor_confirm','ponte_anchor_confirmer',
                    'ponte_anchor_operator','ponte_anchor_transition',
                    'ponte_app','ponte_app_login','ponte_dek_rewrap',
                    'ponte_migrator','ponte_owner','ponte_rewrap_operator',
                    'ponte_routing_lock'])
                    AND has_database_privilege(r.oid, current_database(), 'TEMP') IS TRUE
                 UNION ALL
                 SELECT r.rolname || ':CREATE'
                   FROM pg_roles r
                  WHERE r.rolname = ANY(ARRAY[
                    'ponte_anchor_confirm','ponte_anchor_confirmer',
                    'ponte_anchor_operator','ponte_anchor_transition',
                    'ponte_app','ponte_app_login','ponte_dek_rewrap',
                    'ponte_migrator','ponte_rewrap_operator',
                    'ponte_routing_lock'])
                    AND has_database_privilege(r.oid, current_database(), 'CREATE') IS TRUE
               ) s),
            '<conform>') AS actual) t

  UNION ALL
  SELECT 20, 'DB-04', 'database', 'INFO', '-',
         'informational: false in production (Phase 1 database:owner-create-absent); true only on scratch test databases provisioned with allowScratchSchemaCreates',
         CASE WHEN to_regrole('ponte_owner') IS NULL THEN '<ponte_owner role missing>'
              WHEN has_database_privilege(to_regrole('ponte_owner'), current_database(), 'CREATE')
               THEN 'true — NOT production-parity: expected false on the production target (Phase 1 database:owner-create-absent); true only on scratch test databases'
              ELSE 'false (production-parity)' END,
         'A reviewer reading true against the production target must treat it as leaked scratch-schema CREATE, not as an accepted state'
    FROM (SELECT 1) skip

  UNION ALL
  -- ------------------------------------------------- audit table ACL surface
  SELECT 21, 'AUD-01', 'audit-acl',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = 'ponte_owner' THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'evidence_outbox_audit owned by ponte_owner',
         COALESCE(t.actual, '<missing>'),
         'The migration runner creates the table as ponte_owner; a foreign owner breaks owner-elevated verification and grants'
    FROM (SELECT (SELECT c.relowner::regrole::text FROM pg_class c
                   WHERE c.oid = to_regclass('evidence_outbox_audit')) AS actual) t

  UNION ALL
  SELECT 22, 'AUD-02', 'audit-acl',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = '<none>' THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'zero table-level privileges (SELECT/INSERT/UPDATE/DELETE/TRUNCATE) on evidence_outbox_audit for the 10 non-owner managed identities, and no table-level relacl entry for any grantee other than ponte_owner',
         t.actual,
         'The approved surface is column-scoped only; a table-level grant or relacl row bypasses the column ACL and the depth guard'
    FROM (SELECT CASE WHEN to_regclass('evidence_outbox_audit') IS NULL
                       THEN '<audit table missing>'
                      ELSE COALESCE(
            (SELECT string_agg(v, ',' ORDER BY v)
               FROM (
                 SELECT r.rol AS v
                   FROM (VALUES
                     ('ponte_app'),('ponte_app_login'),('ponte_anchor_transition'),
                     ('ponte_anchor_confirm'),('ponte_anchor_operator'),
                     ('ponte_rewrap_operator'),('ponte_anchor_confirmer'),
                     ('ponte_migrator'),('ponte_routing_lock'),('ponte_dek_rewrap')
                   ) AS r(rol)
                  WHERE has_table_privilege(to_regrole(r.rol), to_regclass('evidence_outbox_audit'), 'SELECT') IS TRUE
                     OR has_table_privilege(to_regrole(r.rol), to_regclass('evidence_outbox_audit'), 'INSERT') IS TRUE
                     OR has_table_privilege(to_regrole(r.rol), to_regclass('evidence_outbox_audit'), 'UPDATE') IS TRUE
                     OR has_table_privilege(to_regrole(r.rol), to_regclass('evidence_outbox_audit'), 'DELETE') IS TRUE
                     OR has_table_privilege(to_regrole(r.rol), to_regclass('evidence_outbox_audit'), 'TRUNCATE') IS TRUE
                 UNION ALL
                 SELECT 'rel:' || CASE WHEN a.grantee = 0 THEN '<PUBLIC>'
                                       ELSE a.grantee::regrole::text END
                        || ':' || a.privilege_type
                   FROM pg_class c
                     CROSS JOIN LATERAL aclexplode(c.relacl) a
                  WHERE c.oid = to_regclass('evidence_outbox_audit')
                    AND a.grantee <> c.relowner
               ) s),
            '<none>') END AS actual) t

  UNION ALL
  SELECT 23, 'AUD-03', 'audit-acl',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = '<all match>' THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'each runtime writer (ponte_app_login,ponte_anchor_transition,ponte_anchor_confirm) holds exactly the nine approved INSERT entries, is_grantable=false: after_digest,after_state,before_digest,before_state,current_user_name,evidence_id,operation,session_user_name,trigger_depth',
         t.actual,
         'Exact-set equality: a missing writer grant stops audit capture; an extra column, privilege or grant option widens the writer surface'
    FROM (SELECT COALESCE(
            (SELECT string_agg(r.rol || '=' || COALESCE(q.s, '<none>'), ',' ORDER BY r.rol)
               FROM (VALUES ('ponte_app_login'),('ponte_anchor_transition'),('ponte_anchor_confirm')) AS r(rol)
               CROSS JOIN LATERAL (
                 SELECT string_agg(att.attname || ':' || a.privilege_type || ':' || a.is_grantable,
                                   ',' ORDER BY att.attname, a.privilege_type, a.is_grantable) AS s
                   FROM pg_attribute att
                   JOIN pg_class c ON c.oid = att.attrelid
                   CROSS JOIN LATERAL aclexplode(att.attacl) a
                  WHERE c.oid = to_regclass('evidence_outbox_audit')
                    AND a.grantee = to_regrole(r.rol)
               ) q
              WHERE q.s IS DISTINCT FROM
                'after_digest:INSERT:false,after_state:INSERT:false,before_digest:INSERT:false,before_state:INSERT:false,current_user_name:INSERT:false,evidence_id:INSERT:false,operation:INSERT:false,session_user_name:INSERT:false,trigger_depth:INSERT:false'),
            '<all match>') AS actual) t

  UNION ALL
  SELECT 24, 'AUD-04', 'audit-acl',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = '<match>' THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'ponte_owner explicit column ACL equals exactly the nine approved INSERT entries (grantability not asserted for the owner, per migration 019)',
         t.actual,
         'An owner set that drifts means an owner-side grant/revoke touched the audit surface outside the approved design'
    FROM (SELECT COALESCE(
            (SELECT string_agg(att.attname || ':' || a.privilege_type,
                              ',' ORDER BY att.attname, a.privilege_type)
               FROM pg_attribute att
               JOIN pg_class c ON c.oid = att.attrelid
               CROSS JOIN LATERAL aclexplode(att.attacl) a
              WHERE c.oid = to_regclass('evidence_outbox_audit')
                AND a.grantee = to_regrole('ponte_owner')),
            '<none>') AS raw
            , CASE
                WHEN COALESCE(
                       (SELECT string_agg(att.attname || ':' || a.privilege_type,
                                         ',' ORDER BY att.attname, a.privilege_type)
                          FROM pg_attribute att
                          JOIN pg_class c ON c.oid = att.attrelid
                          CROSS JOIN LATERAL aclexplode(att.attacl) a
                         WHERE c.oid = to_regclass('evidence_outbox_audit')
                           AND a.grantee = to_regrole('ponte_owner')),
                       '<none>') =
                     'after_digest:INSERT,after_state:INSERT,before_digest:INSERT,before_state:INSERT,current_user_name:INSERT,evidence_id:INSERT,operation:INSERT,session_user_name:INSERT,trigger_depth:INSERT'
                THEN '<match>' ELSE 'drift: ' || COALESCE(
                       (SELECT string_agg(att.attname || ':' || a.privilege_type,
                                         ',' ORDER BY att.attname, a.privilege_type)
                          FROM pg_attribute att
                          JOIN pg_class c ON c.oid = att.attrelid
                          CROSS JOIN LATERAL aclexplode(att.attacl) a
                         WHERE c.oid = to_regclass('evidence_outbox_audit')
                           AND a.grantee = to_regrole('ponte_owner')),
                       '<none>') END AS actual) t

  UNION ALL
  SELECT 25, 'AUD-05', 'audit-acl',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = '<all zero>' THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'zero column ACL entries on evidence_outbox_audit (every actual user column, every privilege type) for the seven untrusted identities: ponte_app,ponte_anchor_operator,ponte_rewrap_operator,ponte_anchor_confirmer,ponte_migrator,ponte_routing_lock,ponte_dek_rewrap',
         t.actual,
         'Any entry — including one on id or captured_at — is an unapproved write/read surface on the audit log (the PR #61 complete-inventory correction)'
    FROM (SELECT CASE WHEN to_regclass('evidence_outbox_audit') IS NULL
                       THEN '<audit table missing>'
                      ELSE COALESCE(
            (SELECT string_agg(r.rol || '=' || q.n::text, ',' ORDER BY r.rol)
               FROM (VALUES
                 ('ponte_app'),('ponte_anchor_operator'),('ponte_rewrap_operator'),
                 ('ponte_anchor_confirmer'),('ponte_migrator'),
                 ('ponte_routing_lock'),('ponte_dek_rewrap')
               ) AS r(rol)
                 CROSS JOIN LATERAL (
                   SELECT count(*) AS n
                     FROM pg_attribute att
                     JOIN pg_class c ON c.oid = att.attrelid
                     CROSS JOIN LATERAL aclexplode(att.attacl) a
                    WHERE c.oid = to_regclass('evidence_outbox_audit')
                      AND att.attnum > 0 AND NOT att.attisdropped
                      AND a.grantee = to_regrole(r.rol)
                 ) q
              WHERE q.n <> 0),
            '<all zero>') END AS actual) t

  UNION ALL
  SELECT 26, 'AUD-06', 'audit-acl',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = 'ponte_anchor_confirm,ponte_anchor_transition,ponte_app_login,ponte_owner'
              THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'the complete set of column-ACL grantees on evidence_outbox_audit is exactly ponte_anchor_confirm,ponte_anchor_transition,ponte_app_login,ponte_owner',
         t.actual,
         'A fifth grantee (any role, or PUBLIC) means an unexpected identity holds column privileges on the audit log'
    FROM (SELECT COALESCE(
            (SELECT string_agg(g, ',' ORDER BY g)
               FROM (SELECT DISTINCT CASE WHEN a.grantee = 0 THEN '<PUBLIC>'
                                          ELSE a.grantee::regrole::text END AS g
                       FROM pg_attribute att
                       JOIN pg_class c ON c.oid = att.attrelid
                       CROSS JOIN LATERAL aclexplode(att.attacl) a
                      WHERE c.oid = to_regclass('evidence_outbox_audit')) s),
            '<none>') AS actual) t

  UNION ALL
  SELECT 27, 'AUD-07', 'audit-acl',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = '0' THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'zero PUBLIC (grantee=0) column ACL entries on evidence_outbox_audit',
         t.actual,
         'PUBLIC holding any audit column privilege exposes the log to every role in the database'
    FROM (SELECT CASE WHEN to_regclass('evidence_outbox_audit') IS NULL
                       THEN '<audit table missing>'
                      ELSE (SELECT count(*)::text
                              FROM pg_attribute att
                              JOIN pg_class c ON c.oid = att.attrelid
                              CROSS JOIN LATERAL aclexplode(att.attacl) a
                             WHERE c.oid = to_regclass('evidence_outbox_audit')
                               AND a.grantee = 0)
                 END AS actual) t

  UNION ALL
  SELECT 28, 'AUD-08', 'audit-acl',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = '0 entries' THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'columns id and captured_at hold zero explicit ACL entries for any grantee',
         t.actual,
         'These two columns are outside the nine approved writer columns; any entry on them is exactly the PR #61 gap this inventory was expanded to catch'
    FROM (SELECT CASE
                   WHEN to_regclass('evidence_outbox_audit') IS NULL
                     THEN '<audit table missing>'
                   WHEN (SELECT count(*) FROM pg_attribute
                          WHERE attrelid = to_regclass('evidence_outbox_audit')
                            AND attname IN ('id', 'captured_at')
                            AND attnum > 0 AND NOT attisdropped) < 2
                     THEN '<column missing: '
                       || (SELECT string_agg(x, ',' ORDER BY x)
                             FROM unnest(ARRAY['id','captured_at']) AS x
                            WHERE NOT EXISTS (
                              SELECT 1 FROM pg_attribute pa
                               WHERE pa.attrelid = to_regclass('evidence_outbox_audit')
                                 AND pa.attname = x
                                 AND pa.attnum > 0 AND NOT pa.attisdropped))
                       || '>'
                   ELSE COALESCE(
            (SELECT string_agg(att.attname || '->'
                               || CASE WHEN a.grantee = 0 THEN '<PUBLIC>'
                                       ELSE a.grantee::regrole::text END
                               || ':' || a.privilege_type, ',')
               FROM pg_attribute att
               JOIN pg_class c ON c.oid = att.attrelid
               CROSS JOIN LATERAL aclexplode(att.attacl) a
              WHERE c.oid = to_regclass('evidence_outbox_audit')
                AND att.attname IN ('id', 'captured_at')),
            '0 entries') END AS actual) t

  UNION ALL
  SELECT 29, 'AUD-09', 'audit-acl',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual LIKE '%evidence_outbox_audit_digest_check%'
                   AND t.actual LIKE '%evidence_outbox_audit_operation_check%'
                   AND t.actual LIKE '%evidence_outbox_audit_shape_check%'
              THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'the three named CHECK constraints exist: evidence_outbox_audit_operation_check,evidence_outbox_audit_shape_check,evidence_outbox_audit_digest_check',
         COALESCE(t.actual, '<none>'),
         'The CHECKs encode the operation/shape/digest invariants of the audit row (migration 019 requires all three present)'
    FROM (SELECT (SELECT string_agg(conname, ',' ORDER BY conname)
                    FROM pg_constraint
                   WHERE conrelid = to_regclass('evidence_outbox_audit')
                     AND contype = 'c') AS actual) t

  UNION ALL
  SELECT 30, 'AUD-10', 'audit-acl',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              ELSE 'INFO' END,
         '-',
         'informational: complete column ACL inventory of evidence_outbox_audit (column->grantee:privilege:grantable@grantor)',
         COALESCE(
           (SELECT string_agg(
                      att.attname || '->'
                      || CASE WHEN a.grantee = 0 THEN '<PUBLIC>'
                              ELSE a.grantee::regrole::text END
                      || ':' || a.privilege_type || ':' || a.is_grantable
                      || '@' || a.grantor::regrole::text,
                      ',' ORDER BY att.attname,
                           CASE WHEN a.grantee = 0 THEN '<PUBLIC>'
                                ELSE a.grantee::regrole::text END,
                           a.privilege_type)
              FROM pg_attribute att
              JOIN pg_class c ON c.oid = att.attrelid
              CROSS JOIN LATERAL aclexplode(att.attacl) a
             WHERE c.oid = to_regclass('evidence_outbox_audit')),
           '<no column ACL entries>'),
         'Raw evidence for sign-off; AUD-03..AUD-08 already assert the approved shape'
    FROM (SELECT 1) skip

  UNION ALL
  -- ------------------------------------------------ outbox table ACL surface
  SELECT 31, 'OUT-01', 'outbox-acl',
         CASE WHEN t.actual = 'ponte_owner' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'evidence_outbox owned by ponte_owner',
         COALESCE(t.actual, '<missing>'),
         'Migration 003 creates the table under the migration identity (ponte_owner); a foreign owner breaks the owner-context grant matrix'
    FROM (SELECT (SELECT c.relowner::regrole::text FROM pg_class c
                   WHERE c.oid = to_regclass('evidence_outbox')) AS actual) t

  UNION ALL
  SELECT 32, 'OUT-02', 'outbox-acl',
         CASE WHEN t.actual = 'evidence_record_id:INSERT:false,evidence_record_id:SELECT:false,id:INSERT:false,id:SELECT:false,submission_state:SELECT:false'
              THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'ponte_app column ACL on evidence_outbox is exactly: evidence_record_id:INSERT, evidence_record_id:SELECT, id:INSERT, id:SELECT, submission_state:SELECT (all non-grantable, nothing else)',
         t.actual,
         'The application write projection is id+evidence_record_id only and the read projection three columns; anything else lets the app forge or observe more of the outbox'
    FROM (SELECT COALESCE(
            (SELECT string_agg(att.attname || ':' || a.privilege_type || ':' || a.is_grantable,
                              ',' ORDER BY att.attname, a.privilege_type, a.is_grantable)
               FROM pg_attribute att
               JOIN pg_class c ON c.oid = att.attrelid
               CROSS JOIN LATERAL aclexplode(att.attacl) a
              WHERE c.oid = to_regclass('evidence_outbox')
                AND a.grantee = to_regrole('ponte_app')),
            '<none>') AS actual) t

  UNION ALL
  SELECT 33, 'OUT-03', 'outbox-acl',
         CASE WHEN t.actual = '<conform>' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'ponte_app_login effective outbox surface: no table-level SELECT/INSERT/UPDATE/DELETE/TRUNCATE; column INSERT on id and evidence_record_id yes; column INSERT/UPDATE on submission_state no (it inherits the ponte_app column grants and holds no direct ACL row — see DIR-01)',
         t.actual,
         'The login is a legitimate writer only through the group inheritance; direct table rights or a submission_state write would bypass the pending-default design'
    FROM (SELECT CASE
                   WHEN to_regclass('evidence_outbox') IS NOT NULL
                    AND (SELECT count(*) FROM pg_attribute
                          WHERE attrelid = to_regclass('evidence_outbox')
                            AND attname IN ('id','evidence_record_id','submission_state')
                            AND attnum > 0 AND NOT attisdropped) < 3
                     THEN '<outbox column missing>'
                   ELSE COALESCE(
            (SELECT string_agg(v.label, ', ' ORDER BY v.label)
               FROM (VALUES
                 ('table SELECT', has_table_privilege(to_regrole('ponte_app_login'), to_regclass('evidence_outbox'), 'SELECT')),
                 ('table INSERT', has_table_privilege(to_regrole('ponte_app_login'), to_regclass('evidence_outbox'), 'INSERT')),
                 ('table UPDATE', has_table_privilege(to_regrole('ponte_app_login'), to_regclass('evidence_outbox'), 'UPDATE')),
                 ('table DELETE', has_table_privilege(to_regrole('ponte_app_login'), to_regclass('evidence_outbox'), 'DELETE')),
                 ('table TRUNCATE', has_table_privilege(to_regrole('ponte_app_login'), to_regclass('evidence_outbox'), 'TRUNCATE')),
                 ('col INSERT id', has_column_privilege(to_regrole('ponte_app_login'), to_regclass('evidence_outbox'), 'id', 'INSERT')),
                 ('col INSERT evidence_record_id', has_column_privilege(to_regrole('ponte_app_login'), to_regclass('evidence_outbox'), 'evidence_record_id', 'INSERT')),
                 ('col INSERT submission_state', has_column_privilege(to_regrole('ponte_app_login'), to_regclass('evidence_outbox'), 'submission_state', 'INSERT')),
                 ('col UPDATE submission_state', has_column_privilege(to_regrole('ponte_app_login'), to_regclass('evidence_outbox'), 'submission_state', 'UPDATE'))
               ) AS v(label, ok)
              WHERE CASE
                      WHEN v.label IN ('col INSERT id', 'col INSERT evidence_record_id')
                        THEN v.ok IS NOT TRUE
                      ELSE v.ok IS TRUE
                    END),
            '<conform>') END AS actual) t

  UNION ALL
  SELECT 34, 'OUT-04', 'outbox-acl',
         CASE WHEN t.actual = '<conform>' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'ponte_anchor_transition: table-level SELECT=true, INSERT/DELETE/TRUNCATE=false; column UPDATE set exactly the 15 approved columns (attempt_count,calldata_hash,last_failure_at,last_failure_class,lease_acquired_at,lease_expires_at,lease_owner,lease_token,next_attempt_at,signed_transaction,submission_state,submitted_at,transaction_hash,transaction_nonce,updated_at) all non-grantable',
         t.actual,
         'The transition identity is the only lifecycle writer; a missing UPDATE stops state progression, an extra privilege widens the forge surface'
    FROM (SELECT COALESCE(
            (SELECT string_agg(v, '; ' ORDER BY v)
               FROM (
                 SELECT 'table SELECT must be true' AS v
                  WHERE has_table_privilege(to_regrole('ponte_anchor_transition'), to_regclass('evidence_outbox'), 'SELECT') IS NOT TRUE
                 UNION ALL
                 SELECT 'table INSERT must be false'
                  WHERE has_table_privilege(to_regrole('ponte_anchor_transition'), to_regclass('evidence_outbox'), 'INSERT') IS TRUE
                 UNION ALL
                 SELECT 'table DELETE must be false'
                  WHERE has_table_privilege(to_regrole('ponte_anchor_transition'), to_regclass('evidence_outbox'), 'DELETE') IS TRUE
                 UNION ALL
                 SELECT 'table TRUNCATE must be false'
                  WHERE has_table_privilege(to_regrole('ponte_anchor_transition'), to_regclass('evidence_outbox'), 'TRUNCATE') IS TRUE
                 UNION ALL
                 SELECT 'table UPDATE must be false'
                  WHERE has_table_privilege(to_regrole('ponte_anchor_transition'), to_regclass('evidence_outbox'), 'UPDATE') IS TRUE
                 UNION ALL
                 SELECT 'column UPDATE set mismatch: ' || COALESCE(q.s, '<none>')
                  FROM (SELECT (
                          SELECT string_agg(att.attname || ':' || a.privilege_type || ':' || a.is_grantable,
                                            ',' ORDER BY att.attname, a.privilege_type, a.is_grantable)
                            FROM pg_attribute att
                            JOIN pg_class c ON c.oid = att.attrelid
                            CROSS JOIN LATERAL aclexplode(att.attacl) a
                           WHERE c.oid = to_regclass('evidence_outbox')
                             AND a.grantee = to_regrole('ponte_anchor_transition')
                        ) AS s) q
                 WHERE q.s IS DISTINCT FROM
                   'attempt_count:UPDATE:false,calldata_hash:UPDATE:false,last_failure_at:UPDATE:false,last_failure_class:UPDATE:false,lease_acquired_at:UPDATE:false,lease_expires_at:UPDATE:false,lease_owner:UPDATE:false,lease_token:UPDATE:false,next_attempt_at:UPDATE:false,signed_transaction:UPDATE:false,submission_state:UPDATE:false,submitted_at:UPDATE:false,transaction_hash:UPDATE:false,transaction_nonce:UPDATE:false,updated_at:UPDATE:false'
               ) s),
            '<conform>') AS actual) t

  UNION ALL
  SELECT 35, 'OUT-05', 'outbox-acl',
         CASE WHEN t.actual = '<conform>' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'ponte_anchor_operator: column SELECT set exactly the 16 approved columns (attempt_count,calldata_hash,evidence_record_id,id,last_failure_at,last_failure_class,lease_acquired_at,lease_expires_at,lease_owner,lease_token,next_attempt_at,signed_transaction,submission_state,submitted_at,transaction_hash,transaction_nonce) all non-grantable; no table-level SELECT/INSERT/UPDATE/DELETE/TRUNCATE',
         t.actual,
         'The operator is a least-privilege read-only identity; any extra column or table privilege exceeds the approved projection'
    FROM (SELECT COALESCE(
            (SELECT string_agg(v, '; ' ORDER BY v)
               FROM (
                 SELECT 'table SELECT must be false' AS v
                  WHERE has_table_privilege(to_regrole('ponte_anchor_operator'), to_regclass('evidence_outbox'), 'SELECT') IS TRUE
                 UNION ALL
                 SELECT 'table INSERT must be false'
                  WHERE has_table_privilege(to_regrole('ponte_anchor_operator'), to_regclass('evidence_outbox'), 'INSERT') IS TRUE
                 UNION ALL
                 SELECT 'table UPDATE must be false'
                  WHERE has_table_privilege(to_regrole('ponte_anchor_operator'), to_regclass('evidence_outbox'), 'UPDATE') IS TRUE
                 UNION ALL
                 SELECT 'table DELETE must be false'
                  WHERE has_table_privilege(to_regrole('ponte_anchor_operator'), to_regclass('evidence_outbox'), 'DELETE') IS TRUE
                 UNION ALL
                 SELECT 'table TRUNCATE must be false'
                  WHERE has_table_privilege(to_regrole('ponte_anchor_operator'), to_regclass('evidence_outbox'), 'TRUNCATE') IS TRUE
                 UNION ALL
                 SELECT 'column SELECT set mismatch: ' || COALESCE(q.s, '<none>')
                  FROM (SELECT (
                          SELECT string_agg(att.attname || ':' || a.privilege_type || ':' || a.is_grantable,
                                            ',' ORDER BY att.attname, a.privilege_type, a.is_grantable)
                            FROM pg_attribute att
                            JOIN pg_class c ON c.oid = att.attrelid
                            CROSS JOIN LATERAL aclexplode(att.attacl) a
                           WHERE c.oid = to_regclass('evidence_outbox')
                             AND a.grantee = to_regrole('ponte_anchor_operator')
                        ) AS s) q
                 WHERE q.s IS DISTINCT FROM
                   'attempt_count:SELECT:false,calldata_hash:SELECT:false,evidence_record_id:SELECT:false,id:SELECT:false,last_failure_at:SELECT:false,last_failure_class:SELECT:false,lease_acquired_at:SELECT:false,lease_expires_at:SELECT:false,lease_owner:SELECT:false,lease_token:SELECT:false,next_attempt_at:SELECT:false,signed_transaction:SELECT:false,submission_state:SELECT:false,submitted_at:SELECT:false,transaction_hash:SELECT:false,transaction_nonce:SELECT:false'
               ) s),
            '<conform>') AS actual) t

  UNION ALL
  SELECT 36, 'OUT-06', 'outbox-acl',
         CASE WHEN t.actual = '<conform>' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'ponte_anchor_confirm column ACL on evidence_outbox exactly: 4 SELECT (evidence_record_id,id,submission_state,transaction_hash) + 7 UPDATE (attestor_address,confirmed_at,confirmed_block_hash,confirmed_block_number,last_failure_at,last_failure_class,submission_state), all non-grantable, nothing else',
         t.actual,
         'The confirmation boundary pins this exact matrix (Phase 2 verify:anchor-confirmation-acl-and-roles); drift means the confirmation role can read or write outside its contract'
    FROM (SELECT COALESCE(
            (SELECT string_agg(att.attname || ':' || a.privilege_type || ':' || a.is_grantable,
                              ',' ORDER BY att.attname, a.privilege_type, a.is_grantable)
               FROM pg_attribute att
               JOIN pg_class c ON c.oid = att.attrelid
               CROSS JOIN LATERAL aclexplode(att.attacl) a
              WHERE c.oid = to_regclass('evidence_outbox')
                AND a.grantee = to_regrole('ponte_anchor_confirm')),
            '<none>') AS raw
            , CASE
                WHEN COALESCE(
                       (SELECT string_agg(att.attname || ':' || a.privilege_type || ':' || a.is_grantable,
                                         ',' ORDER BY att.attname, a.privilege_type, a.is_grantable)
                          FROM pg_attribute att
                          JOIN pg_class c ON c.oid = att.attrelid
                          CROSS JOIN LATERAL aclexplode(att.attacl) a
                         WHERE c.oid = to_regclass('evidence_outbox')
                           AND a.grantee = to_regrole('ponte_anchor_confirm')),
                       '<none>') =
                     'attestor_address:UPDATE:false,confirmed_at:UPDATE:false,confirmed_block_hash:UPDATE:false,confirmed_block_number:UPDATE:false,evidence_record_id:SELECT:false,id:SELECT:false,last_failure_at:UPDATE:false,last_failure_class:UPDATE:false,submission_state:SELECT:false,submission_state:UPDATE:false,transaction_hash:SELECT:false'
                THEN '<conform>' ELSE 'mismatch: ' || COALESCE(
                       (SELECT string_agg(att.attname || ':' || a.privilege_type || ':' || a.is_grantable,
                                         ',' ORDER BY att.attname, a.privilege_type, a.is_grantable)
                          FROM pg_attribute att
                          JOIN pg_class c ON c.oid = att.attrelid
                          CROSS JOIN LATERAL aclexplode(att.attacl) a
                         WHERE c.oid = to_regclass('evidence_outbox')
                           AND a.grantee = to_regrole('ponte_anchor_confirm')),
                       '<none>') END AS actual) t

  UNION ALL
  SELECT 37, 'OUT-07', 'outbox-acl',
         CASE WHEN t.actual = '<conform>' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'TRUNCATE denied on evidence_outbox for the ten non-owner identities; table-level relacl on evidence_outbox holds no grantee other than ponte_owner (inherent-equivalent) and ponte_anchor_transition, and the transition entry is exactly SELECT non-grantable',
         t.actual,
         'The row-level capture trigger does not fire for TRUNCATE — a granted TRUNCATE destroys outbox rows without an audit record; any other table-level relacl row is an unapproved blanket projection outside the column-scoped matrix (the sole table-level grant in the implementation is transition SELECT)'
    FROM (SELECT CASE WHEN to_regclass('evidence_outbox') IS NULL
                       THEN '<outbox table missing>'
                      ELSE COALESCE(
            (SELECT string_agg(v, '; ' ORDER BY v)
               FROM (
                 SELECT r.rol || ':TRUNCATE' AS v
                   FROM (VALUES
                     ('ponte_app_login'),('ponte_anchor_transition'),('ponte_anchor_confirm'),
                     ('ponte_app'),('ponte_anchor_operator'),('ponte_rewrap_operator'),
                     ('ponte_anchor_confirmer'),('ponte_migrator'),
                     ('ponte_routing_lock'),('ponte_dek_rewrap')
                   ) AS r(rol)
                  WHERE has_table_privilege(to_regrole(r.rol), to_regclass('evidence_outbox'), 'TRUNCATE') IS TRUE
                 UNION ALL
                 SELECT 'rel:' || CASE WHEN a.grantee = 0 THEN '<PUBLIC>'
                                       ELSE a.grantee::regrole::text END
                        || ':' || a.privilege_type || ':' || a.is_grantable
                   FROM pg_class c
                     CROSS JOIN LATERAL aclexplode(c.relacl) a
                  WHERE c.oid = to_regclass('evidence_outbox')
                    AND a.grantee <> c.relowner
                    AND a.grantee <> to_regrole('ponte_anchor_transition')
                 UNION ALL
                 SELECT 'transition relacl shape: ' || q.s
                   FROM (SELECT string_agg(a.privilege_type || ':' || a.is_grantable,
                                           ',' ORDER BY a.privilege_type) AS s
                           FROM pg_class c
                             CROSS JOIN LATERAL aclexplode(c.relacl) a
                          WHERE c.oid = to_regclass('evidence_outbox')
                            AND a.grantee = to_regrole('ponte_anchor_transition')) q
                  WHERE q.s IS NOT NULL AND q.s <> 'SELECT:false'
               ) s),
            '<conform>') END AS actual) t

  UNION ALL
  SELECT 38, 'OUT-08', 'outbox-acl',
         CASE WHEN t.actual = '0' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'zero PUBLIC (grantee=0) table-level or column-level entries on evidence_outbox, and the complete column-ACL grantee set limited to ponte_app, ponte_anchor_transition, ponte_anchor_operator, ponte_anchor_confirm (plus ponte_owner, inherent)',
         t.actual,
         'PUBLIC holding any outbox privilege exposes submission state to every role; a fifth column grantee is an unapproved write/read surface outside the grant matrix'
    FROM (SELECT CASE WHEN to_regclass('evidence_outbox') IS NULL
                       THEN '<outbox table missing>'
                      ELSE (
            SELECT ((SELECT count(*) FROM pg_class c
                      CROSS JOIN LATERAL aclexplode(c.relacl) a
                     WHERE c.oid = to_regclass('evidence_outbox') AND a.grantee = 0)
                  + (SELECT count(*) FROM pg_attribute att
                      JOIN pg_class c ON c.oid = att.attrelid
                      CROSS JOIN LATERAL aclexplode(att.attacl) a
                     WHERE c.oid = to_regclass('evidence_outbox') AND a.grantee = 0))::text
                   || CASE WHEN EXISTS (
                        SELECT 1 FROM pg_attribute att
                          JOIN pg_class c ON c.oid = att.attrelid
                          CROSS JOIN LATERAL aclexplode(att.attacl) a
                         WHERE c.oid = to_regclass('evidence_outbox')
                           AND a.grantee IS DISTINCT FROM to_regrole('ponte_app')
                           AND a.grantee IS DISTINCT FROM to_regrole('ponte_anchor_transition')
                           AND a.grantee IS DISTINCT FROM to_regrole('ponte_anchor_operator')
                           AND a.grantee IS DISTINCT FROM to_regrole('ponte_anchor_confirm')
                           AND a.grantee IS DISTINCT FROM to_regrole('ponte_owner'))
                      THEN ' + unexpected column grantee'
                      ELSE '' END
          ) END AS actual) t

  UNION ALL
  SELECT 39, 'OUT-09', 'outbox-acl', 'INFO', '-',
         'informational: raw table ACL and full column ACL inventory of evidence_outbox',
         (SELECT COALESCE(
                   (SELECT 'relacl=' || COALESCE(c.relacl::text, '<null>') FROM pg_class c
                     WHERE c.oid = to_regclass('evidence_outbox')), '<missing>')
                  || ' | colacl=' || COALESCE(
                   (SELECT string_agg(
                              att.attname || '->'
                              || CASE WHEN a.grantee = 0 THEN '<PUBLIC>'
                                      ELSE a.grantee::regrole::text END
                              || ':' || a.privilege_type || ':' || a.is_grantable,
                              ',' ORDER BY att.attname,
                                   CASE WHEN a.grantee = 0 THEN '<PUBLIC>'
                                        ELSE a.grantee::regrole::text END,
                                   a.privilege_type)
                      FROM pg_attribute att
                      JOIN pg_class c ON c.oid = att.attrelid
                      CROSS JOIN LATERAL aclexplode(att.attacl) a
                     WHERE c.oid = to_regclass('evidence_outbox')),
                   '<none>')) AS actual,
         'Raw evidence for sign-off; owner table rights live in the owner inherent entry (version-dependent encoding, never asserted literally)'
    FROM (SELECT 1) skip

  UNION ALL
  -- ---------------------------------------------------- sequence & surfaces
  SELECT 40, 'SEQ-01', 'sequence',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = 'exists; owner=ponte_owner; non-owner entries=0'
              THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'evidence_outbox_audit_id_seq exists, owned by ponte_owner, and holds no ACL entry for any grantee other than ponte_owner',
         t.actual,
         'No identity needs sequence privileges (the identity default runs under the table INSERT); an entry is an unapproved grant'
    FROM (SELECT CASE
                   WHEN to_regclass('evidence_outbox_audit_id_seq') IS NULL
                     THEN '<sequence missing>'
                   WHEN (SELECT relowner::regrole::text FROM pg_class
                          WHERE oid = to_regclass('evidence_outbox_audit_id_seq')) <> 'ponte_owner'
                     THEN 'wrong owner: ' || (SELECT relowner::regrole::text FROM pg_class
                                               WHERE oid = to_regclass('evidence_outbox_audit_id_seq'))
                   ELSE 'exists; owner=ponte_owner; non-owner entries='
                     || (SELECT count(*) FROM pg_class c
                          CROSS JOIN LATERAL aclexplode(c.relacl) a
                         WHERE c.oid = to_regclass('evidence_outbox_audit_id_seq')
                           AND a.grantee <> c.relowner)
                 END AS actual) t

  UNION ALL
  -- SEQ-02/SEQ-03 and PK-01/IDX-01 pin the *shape* migration 019 gives the
  -- audit table: the id column's identity attribute, the catalogue link that
  -- makes evidence_outbox_audit_id_seq its identity sequence, the primary
  -- key over id, and the evidence_id index. Names and owners alone prove
  -- nothing — pg_attribute and pg_depend carry the relationships.
  SELECT 40, 'SEQ-02', 'sequence',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = 'attidentity=a' THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'pg_attribute.attidentity of evidence_outbox_audit.id is ''a'' (GENERATED ALWAYS AS IDENTITY, as migration 019 declares)',
         t.actual,
         'Without the identity attribute the column is an ordinary bigint with no sequence default: inserts could supply id by hand and audit rows would stop drawing from evidence_outbox_audit_id_seq'
    FROM (SELECT CASE WHEN to_regclass('evidence_outbox_audit') IS NULL
                        THEN '<table missing>'
                      WHEN (SELECT attnum FROM pg_attribute
                             WHERE attrelid = to_regclass('evidence_outbox_audit')
                               AND attname = 'id' AND NOT attisdropped) IS NULL
                        THEN '<id column missing>'
                      ELSE 'attidentity=' || COALESCE(
                             NULLIF((SELECT attidentity::text FROM pg_attribute
                                      WHERE attrelid = to_regclass('evidence_outbox_audit')
                                        AND attname = 'id'), ''),
                             '<empty>')
                 END AS actual) t

  UNION ALL
  SELECT 40, 'SEQ-03', 'sequence',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = 'identity sequence owned by evidence_outbox_audit.id'
                THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'a pg_depend row links evidence_outbox_audit_id_seq to evidence_outbox_audit.id (classid and refclassid pg_class, refobjsubid = the id column''s attnum, deptype = ''i'' internal) — the identity relationship itself, not the name and not a looser dependency type',
         t.actual,
         'Sequence name and owner alone are insufficient: a detached sequence keeping both, or a dependency downgraded to another deptype, would pass those while PostgreSQL no longer treats the sequence as this column''s identity sequence'
    FROM (SELECT CASE WHEN to_regclass('evidence_outbox_audit') IS NULL
                        THEN '<table missing>'
                      WHEN to_regclass('evidence_outbox_audit_id_seq') IS NULL
                        THEN '<sequence missing>'
                      WHEN (SELECT attnum FROM pg_attribute
                             WHERE attrelid = to_regclass('evidence_outbox_audit')
                               AND attname = 'id' AND NOT attisdropped) IS NULL
                        THEN '<id column missing>'
                      WHEN link_i
                        THEN 'identity sequence owned by evidence_outbox_audit.id'
                      WHEN NOT link_any
                        THEN 'no pg_depend link from evidence_outbox_audit_id_seq to evidence_outbox_audit.id'
                      ELSE 'identity dependency deptype=' || link_deptype || ' (want i)'
                 END AS actual
            FROM (SELECT EXISTS (SELECT 1 FROM pg_depend d
                                  WHERE d.classid = 'pg_class'::regclass
                                    AND d.objid = to_regclass('evidence_outbox_audit_id_seq')
                                    AND d.refclassid = 'pg_class'::regclass
                                    AND d.refobjid = to_regclass('evidence_outbox_audit')
                                    AND d.refobjsubid = (SELECT attnum FROM pg_attribute
                                                          WHERE attrelid = to_regclass('evidence_outbox_audit')
                                                            AND attname = 'id')
                                    AND d.deptype = 'i') AS link_i,
                         EXISTS (SELECT 1 FROM pg_depend d
                                  WHERE d.classid = 'pg_class'::regclass
                                    AND d.objid = to_regclass('evidence_outbox_audit_id_seq')
                                    AND d.refclassid = 'pg_class'::regclass
                                    AND d.refobjid = to_regclass('evidence_outbox_audit')
                                    AND d.refobjsubid = (SELECT attnum FROM pg_attribute
                                                          WHERE attrelid = to_regclass('evidence_outbox_audit')
                                                            AND attname = 'id')) AS link_any,
                         (SELECT COALESCE(string_agg(DISTINCT d.deptype::text, ','), '<none>')
                            FROM pg_depend d
                           WHERE d.classid = 'pg_class'::regclass
                             AND d.objid = to_regclass('evidence_outbox_audit_id_seq')
                             AND d.refclassid = 'pg_class'::regclass
                             AND d.refobjid = to_regclass('evidence_outbox_audit')
                             AND d.refobjsubid = (SELECT attnum FROM pg_attribute
                                                   WHERE attrelid = to_regclass('evidence_outbox_audit')
                                                     AND attname = 'id')) AS link_deptype
                  ) k
          ) t

  UNION ALL
  SELECT 40, 'PK-01', 'migration',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = 'evidence_outbox_audit_pkey on id (valid)' THEN 'OK'
              ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'primary-key constraint evidence_outbox_audit_pkey on evidence_outbox_audit(id): the constraint exists, its backing index exists, is valid, and its key is exactly the id column',
         t.actual,
         'The primary key is what makes audit id unique and addressable; a missing constraint or an invalid or misaligned backing index silently drops that guarantee while every other row still reports OK'
    FROM (SELECT CASE WHEN to_regclass('evidence_outbox_audit') IS NULL
                        THEN '<table missing>'
                      WHEN id_attnum IS NULL THEN '<id column missing>'
                      WHEN conname IS NULL THEN '<primary key missing>'
                      WHEN conkey IS DISTINCT FROM ARRAY[id_attnum]
                        THEN 'primary key applies to attnums ' || conkey::text || ': ' || conname
                      WHEN index_valid IS DISTINCT FROM TRUE
                        THEN 'invalid backing index: ' || conname
                      WHEN indnkeyatts IS DISTINCT FROM 1
                        THEN 'backing index has ' || indnkeyatts::text || ' key columns: ' || conname
                      WHEN indkey0 IS DISTINCT FROM id_attnum
                        THEN 'backing index key attnum ' || COALESCE(indkey0::text, '<none>')
                             || ' != id (' || id_attnum::text || '): ' || conname
                      ELSE conname || ' on id (valid)'
                 END AS actual
            FROM (SELECT (SELECT attnum FROM pg_attribute
                           WHERE attrelid = to_regclass('evidence_outbox_audit')
                             AND attname = 'id' AND NOT attisdropped) AS id_attnum,
                         (SELECT c.conname FROM pg_constraint c
                           WHERE c.conrelid = to_regclass('evidence_outbox_audit')
                             AND c.contype = 'p') AS conname,
                         (SELECT c.conkey FROM pg_constraint c
                           WHERE c.conrelid = to_regclass('evidence_outbox_audit')
                             AND c.contype = 'p') AS conkey,
                         (SELECT i.indisvalid FROM pg_constraint c
                           JOIN pg_index i ON i.indexrelid = c.conindid
                          WHERE c.conrelid = to_regclass('evidence_outbox_audit')
                            AND c.contype = 'p') AS index_valid,
                         (SELECT i.indnkeyatts FROM pg_constraint c
                           JOIN pg_index i ON i.indexrelid = c.conindid
                          WHERE c.conrelid = to_regclass('evidence_outbox_audit')
                            AND c.contype = 'p') AS indnkeyatts,
                         (SELECT i.indkey[0] FROM pg_constraint c
                           JOIN pg_index i ON i.indexrelid = c.conindid
                          WHERE c.conrelid = to_regclass('evidence_outbox_audit')
                            AND c.contype = 'p') AS indkey0
                  ) k
          ) t

  UNION ALL
  SELECT 40, 'IDX-01', 'migration',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = 'evidence_outbox_audit_evidence_id_idx on evidence_id (btree, valid)'
                THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'index evidence_outbox_audit_evidence_id_idx on evidence_outbox_audit(evidence_id): exists, valid, key exactly the evidence_id column, exactly one column total (no INCLUDE), not partial, not expression-based, method btree (as migration 019 creates it)',
         t.actual,
         'The evidence_id index carries every lookup by audited row; a missing, invalid, misaligned, INCLUDE-carrying, partial, expression-based or non-btree index is not the plain B-tree index migration 019 declares and breaks or degrades that access path while the rest of the report stays clean'
    FROM (SELECT CASE WHEN to_regclass('evidence_outbox_audit') IS NULL
                        THEN '<table missing>'
                      WHEN idx_valid IS NULL THEN '<index missing>'
                      WHEN ev_attnum IS NULL THEN '<evidence_id column missing>'
                      WHEN idx_valid IS DISTINCT FROM TRUE
                        THEN 'evidence_outbox_audit_evidence_id_idx (invalid)'
                      WHEN idx_nkeys IS DISTINCT FROM 1
                        THEN 'evidence_outbox_audit_evidence_id_idx has '
                             || idx_nkeys::text || ' key columns'
                      WHEN idx_key0 IS DISTINCT FROM ev_attnum
                        THEN 'evidence_outbox_audit_evidence_id_idx keys attnum '
                             || COALESCE(idx_key0::text, '<none>')
                             || ' != evidence_id (' || ev_attnum::text || ')'
                      WHEN idx_natts IS DISTINCT FROM 1
                        THEN 'evidence_outbox_audit_evidence_id_idx has '
                             || idx_natts::text || ' columns (want 1: no INCLUDE)'
                      WHEN idx_pred IS NOT NULL
                        THEN 'evidence_outbox_audit_evidence_id_idx is partial (indpred present)'
                      WHEN idx_exprs IS NOT NULL
                        THEN 'evidence_outbox_audit_evidence_id_idx is expression-based (indexprs present)'
                      WHEN idx_method IS DISTINCT FROM 'btree'
                        THEN 'evidence_outbox_audit_evidence_id_idx on evidence_id ('
                             || COALESCE(idx_method, '<unknown>') || ', valid)'
                      ELSE 'evidence_outbox_audit_evidence_id_idx on evidence_id (btree, valid)'
                 END AS actual
            FROM (SELECT (SELECT attnum FROM pg_attribute
                           WHERE attrelid = to_regclass('evidence_outbox_audit')
                             AND attname = 'evidence_id' AND NOT attisdropped) AS ev_attnum,
                         (SELECT i.indisvalid FROM pg_class c
                           JOIN pg_index i ON i.indexrelid = c.oid
                          WHERE c.oid = to_regclass('evidence_outbox_audit_evidence_id_idx')
                            AND i.indrelid = to_regclass('evidence_outbox_audit')) AS idx_valid,
                         (SELECT i.indnkeyatts FROM pg_class c
                           JOIN pg_index i ON i.indexrelid = c.oid
                          WHERE c.oid = to_regclass('evidence_outbox_audit_evidence_id_idx')
                            AND i.indrelid = to_regclass('evidence_outbox_audit')) AS idx_nkeys,
                         (SELECT i.indkey[0] FROM pg_class c
                           JOIN pg_index i ON i.indexrelid = c.oid
                          WHERE c.oid = to_regclass('evidence_outbox_audit_evidence_id_idx')
                            AND i.indrelid = to_regclass('evidence_outbox_audit')) AS idx_key0,
                         (SELECT i.indnatts FROM pg_class c
                           JOIN pg_index i ON i.indexrelid = c.oid
                          WHERE c.oid = to_regclass('evidence_outbox_audit_evidence_id_idx')
                            AND i.indrelid = to_regclass('evidence_outbox_audit')) AS idx_natts,
                         (SELECT i.indpred FROM pg_class c
                           JOIN pg_index i ON i.indexrelid = c.oid
                          WHERE c.oid = to_regclass('evidence_outbox_audit_evidence_id_idx')
                            AND i.indrelid = to_regclass('evidence_outbox_audit')) AS idx_pred,
                         (SELECT i.indexprs FROM pg_class c
                           JOIN pg_index i ON i.indexrelid = c.oid
                          WHERE c.oid = to_regclass('evidence_outbox_audit_evidence_id_idx')
                            AND i.indrelid = to_regclass('evidence_outbox_audit')) AS idx_exprs,
                         (SELECT am.amname FROM pg_class c
                           JOIN pg_am am ON am.oid = c.relam
                          WHERE c.oid = to_regclass('evidence_outbox_audit_evidence_id_idx')) AS idx_method
                  ) k
          ) t

  UNION ALL
  SELECT 41, 'DIR-01', 'direct-surface',
         CASE WHEN t.actual = '0' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'ponte_app_login holds zero table/sequence-level ACL rows on any relation in schema public (its access is column-inherited through ponte_app)',
         t.actual,
         'A direct relacl row on the login means a grant bypassed the group projection and the drift revokes'
    FROM (SELECT count(*)::text AS actual
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            CROSS JOIN LATERAL aclexplode(c.relacl) a
           WHERE n.nspname = 'public'
             AND c.relkind IN ('r','v','p','m','f','S')
             AND a.grantee = to_regrole('ponte_app_login')) t

  UNION ALL
  SELECT 42, 'DIR-02', 'direct-surface',
         CASE WHEN t.actual = '0' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'ponte_app_login holds zero direct function ACL rows in schema public (the digest EXECUTE reaches it only by inheriting ponte_app)',
         t.actual,
         'A direct function grant on the login is reported drift — the approved digest grant goes to the group'
    FROM (SELECT count(*)::text AS actual
            FROM pg_proc p
            JOIN pg_namespace n ON n.oid = p.pronamespace
            CROSS JOIN LATERAL aclexplode(p.proacl) a
           WHERE n.nspname = 'public'
             AND a.grantee = to_regrole('ponte_app_login')) t

  UNION ALL
  -- ------------------------------------------------------ confirmation surface
  SELECT 43, 'CONF-01', 'confirm-acl',
         CASE WHEN t.actual = '<conform>' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'ponte_anchor_confirm: zero table-level ACL rows anywhere in schema public, and zero column ACL rows outside evidence_outbox / route_decision_evidence / evidence_outbox_audit',
         t.actual,
         'The confirmation function owner is column-scoped by construction; any entry outside the three approved tables (or any table-level row) breaks the boundary Phase 2 verifies'
    FROM (SELECT COALESCE(
            (SELECT string_agg(v, '; ' ORDER BY v)
               FROM (
                 SELECT 'table-level entries: ' || count(*)::text AS v
                   FROM pg_class c
                   JOIN pg_namespace ns ON ns.oid = c.relnamespace
                   CROSS JOIN LATERAL aclexplode(c.relacl) a
                  WHERE ns.nspname = 'public'
                    AND a.grantee = to_regrole('ponte_anchor_confirm')
                  HAVING count(*) > 0
                 UNION ALL
                 SELECT 'column entries outside approved tables: ' || count(*)::text
                   FROM pg_attribute att
                   JOIN pg_class c ON c.oid = att.attrelid
                   JOIN pg_namespace ns ON ns.oid = c.relnamespace
                   CROSS JOIN LATERAL aclexplode(att.attacl) a
                  WHERE ns.nspname = 'public'
                    AND c.relname NOT IN ('evidence_outbox', 'route_decision_evidence', 'evidence_outbox_audit')
                    AND a.grantee = to_regrole('ponte_anchor_confirm')
                  HAVING count(*) > 0
               ) s),
            '<conform>') AS actual) t

  UNION ALL
  SELECT 44, 'CONF-02', 'confirm-acl',
         CASE WHEN t.actual = '<conform>' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'ponte_anchor_confirmer holds zero table-level and zero column ACL rows on any relation in schema public (its only surface is one function EXECUTE)',
         t.actual,
         'The confirmer is the EXECUTE-only identity; any relation privilege widens it beyond the approved boundary'
    FROM (SELECT CASE
                   WHEN (SELECT count(*) FROM pg_class c
                          JOIN pg_namespace ns ON ns.oid = c.relnamespace
                          CROSS JOIN LATERAL aclexplode(c.relacl) a
                         WHERE ns.nspname = 'public'
                           AND a.grantee = to_regrole('ponte_anchor_confirmer')) = 0
                     AND (SELECT count(*) FROM pg_attribute att
                           JOIN pg_class c ON c.oid = att.attrelid
                           JOIN pg_namespace ns ON ns.oid = c.relnamespace
                           CROSS JOIN LATERAL aclexplode(att.attacl) a
                          WHERE ns.nspname = 'public'
                            AND a.grantee = to_regrole('ponte_anchor_confirmer')) = 0
                   THEN '<conform>'
                   ELSE 'table=' || (SELECT count(*) FROM pg_class c
                                       JOIN pg_namespace ns ON ns.oid = c.relnamespace
                                       CROSS JOIN LATERAL aclexplode(c.relacl) a
                                      WHERE ns.nspname = 'public'
                                        AND a.grantee = to_regrole('ponte_anchor_confirmer'))::text
                        || ', column=' || (SELECT count(*) FROM pg_attribute att
                                            JOIN pg_class c ON c.oid = att.attrelid
                                            JOIN pg_namespace ns ON ns.oid = c.relnamespace
                                            CROSS JOIN LATERAL aclexplode(att.attacl) a
                                           WHERE ns.nspname = 'public'
                                             AND a.grantee = to_regrole('ponte_anchor_confirmer'))::text
                 END AS actual) t

  UNION ALL
  -- --------------------------------------------------------------- triggers
  SELECT 45, 'TRG-01', 'triggers',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = 'tgtype=29,enabled=O,linked=audit_outbox_row()' THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'evidence_outbox audit_outbox_row: exists once (non-internal), tgtype=29 (AFTER ROW INSERT/UPDATE/DELETE), tgenabled=O, tgfoid = audit_outbox_row()',
         t.actual,
         'This is the capture path: wrong type loses events, disabled state silently stops auditing, a re-pointed function breaks the exact linkage migration 019 verifies'
    FROM (SELECT COALESCE(
            (SELECT 'tgtype=' || t.tgtype::text || ',enabled=' || t.tgenabled::text
                    || ',linked=' || CASE WHEN t.tgfoid = to_regprocedure('audit_outbox_row()')
                                          THEN 'audit_outbox_row()' ELSE t.tgfoid::regprocedure::text END
               FROM pg_trigger t
              WHERE t.tgrelid = to_regclass('evidence_outbox')
                AND t.tgname = 'audit_outbox_row' AND NOT t.tgisinternal),
            '<missing>') AS actual) t

  UNION ALL
  SELECT 46, 'TRG-02', 'triggers',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = 'tgtype=7,enabled=O,linked=enforce_evidence_outbox_audit_insert()'
              THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'evidence_outbox_audit enforce_evidence_outbox_audit_insert: exists once (non-internal), tgtype=7 (BEFORE ROW INSERT), tgenabled=O, tgfoid = enforce_evidence_outbox_audit_insert()',
         t.actual,
         'This is the D3 depth-plus-identity guard; losing or re-pointing it removes the only barrier between the column INSERT grant and direct audit writes'
    FROM (SELECT COALESCE(
            (SELECT 'tgtype=' || t.tgtype::text || ',enabled=' || t.tgenabled::text
                    || ',linked=' || CASE WHEN t.tgfoid = to_regprocedure('enforce_evidence_outbox_audit_insert()')
                                          THEN 'enforce_evidence_outbox_audit_insert()'
                                          ELSE t.tgfoid::regprocedure::text END
               FROM pg_trigger t
              WHERE t.tgrelid = to_regclass('evidence_outbox_audit')
                AND t.tgname = 'enforce_evidence_outbox_audit_insert' AND NOT t.tgisinternal),
            '<missing>') AS actual) t

  UNION ALL
  SELECT 47, 'TRG-03', 'triggers',
         CASE WHEN t.actual = 'tgtype=19,enabled=O,linked=touch_updated_at()' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'evidence_outbox evidence_outbox_updated: exists once (non-internal), tgtype=19 (BEFORE ROW UPDATE), tgenabled=O, tgfoid = touch_updated_at()',
         t.actual,
         'Migration 003 created this trigger; disabled or re-pointed means updated_at stops tracking (audit rows would record stale states)'
    FROM (SELECT COALESCE(
            (SELECT 'tgtype=' || t.tgtype::text || ',enabled=' || t.tgenabled::text
                    || ',linked=' || CASE WHEN t.tgfoid = to_regprocedure('touch_updated_at()')
                                          THEN 'touch_updated_at()' ELSE t.tgfoid::regprocedure::text END
               FROM pg_trigger t
              WHERE t.tgrelid = to_regclass('evidence_outbox')
                AND t.tgname = 'evidence_outbox_updated' AND NOT t.tgisinternal),
            '<missing>') AS actual) t

  UNION ALL
  SELECT 48, 'TRG-04', 'triggers',
         CASE WHEN t.actual = 'tgtype=19,enabled=O,linked=enforce_evidence_outbox_transition()'
              THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'evidence_outbox enforce_evidence_outbox_transition: exists once (non-internal), tgtype=19 (BEFORE ROW UPDATE), tgenabled=O, tgfoid = enforce_evidence_outbox_transition()',
         t.actual,
         'Migration 017 lifecycle guard; disabled or re-pointed lets forbidden artifact/state transitions through (the audit would capture them, but the boundary itself is gone)'
    FROM (SELECT COALESCE(
            (SELECT 'tgtype=' || t.tgtype::text || ',enabled=' || t.tgenabled::text
                    || ',linked=' || CASE WHEN t.tgfoid = to_regprocedure('enforce_evidence_outbox_transition()')
                                          THEN 'enforce_evidence_outbox_transition()'
                                          ELSE t.tgfoid::regprocedure::text END
               FROM pg_trigger t
              WHERE t.tgrelid = to_regclass('evidence_outbox')
                AND t.tgname = 'enforce_evidence_outbox_transition' AND NOT t.tgisinternal),
            '<missing>') AS actual) t

  UNION ALL
  SELECT 49, 'TRG-05', 'triggers',
         CASE WHEN t.actual = '<none>' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'no non-internal triggers on evidence_outbox or evidence_outbox_audit beyond the stage-approved set: pre = evidence_outbox_updated + enforce_evidence_outbox_transition (003/017); post additionally = audit_outbox_row + enforce_evidence_outbox_audit_insert (019)',
         t.actual,
         'An unexpected trigger is an unreviewed code path that can rewrite or bypass audit behaviour (internal RI triggers are excluded); a019 trigger present in the pre stage is itself a stage conflict'
    FROM (SELECT COALESCE(
            (SELECT string_agg(tgname, ',' ORDER BY tgname)
               FROM pg_trigger t
              WHERE t.tgrelid IN (to_regclass('evidence_outbox'), to_regclass('evidence_outbox_audit'))
                AND NOT t.tgisinternal
                AND t.tgname <> ALL(
                      CASE WHEN current_setting('ponte.inventory_stage') = 'pre'
                           THEN ARRAY['evidence_outbox_updated',
                                      'enforce_evidence_outbox_transition']
                           ELSE ARRAY['audit_outbox_row',
                                      'enforce_evidence_outbox_transition',
                                      'evidence_outbox_updated',
                                      'enforce_evidence_outbox_audit_insert'] end)),
            '<none>') AS actual) t

  UNION ALL
  -- -------------------------------------------------------------- functions
  SELECT 50, 'FN-01', 'functions',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = '<conform>' THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'the audit trio exists and each is owned by ponte_owner and SECURITY INVOKER (prosecdef=false): ponte_evidence_outbox_digest(jsonb), audit_outbox_row(), enforce_evidence_outbox_audit_insert()',
         t.actual,
         'Owner or mode drift breaks the provenance model (invoker-mode capture) and the owner-elevated verification'
    FROM (SELECT CASE
                   WHEN (SELECT count(*) FROM pg_proc
                          WHERE oid IN (to_regprocedure('ponte_evidence_outbox_digest(jsonb)'),
                                       to_regprocedure('audit_outbox_row()'),
                                       to_regprocedure('enforce_evidence_outbox_audit_insert()'))
                            AND proowner = to_regrole('ponte_owner')
                            AND NOT prosecdef) = 3
                   THEN '<conform>'
                   ELSE COALESCE((SELECT string_agg(p.proname
                                     || '(owner=' || p.proowner::regrole::text
                                     || ',secdef=' || p.prosecdef::text || ')', ',')
                                    FROM pg_proc p
                                   WHERE p.proname IN ('ponte_evidence_outbox_digest',
                                                       'audit_outbox_row',
                                                       'enforce_evidence_outbox_audit_insert')),
                                 '<missing>')
                 END AS actual) t

  UNION ALL
  SELECT 51, 'FN-02', 'functions',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = '<conform>' THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'pinned GUC configuration: audit_outbox_row() = search_path=pg_catalog, public, pg_temp + DateStyle=ISO, MDY + TimeZone=UTC + bytea_output=hex (exact order); ponte_evidence_outbox_digest, enforce_evidence_outbox_audit_insert, enforce_evidence_outbox_transition = search_path=pg_catalog, public, pg_temp only',
         t.actual,
         'These pins make capture serialization GUC-independent (bytea hex / ISO / UTC are load-bearing for the D4 digest); drift changes audit bytes or opens a search_path hijack'
    FROM (SELECT CASE
                   WHEN (SELECT proconfig FROM pg_proc WHERE oid = to_regprocedure('audit_outbox_row()'))
                        = ARRAY['search_path=pg_catalog, public, pg_temp','DateStyle=ISO, MDY','TimeZone=UTC','bytea_output=hex']::text[]
                     AND (SELECT proconfig FROM pg_proc WHERE oid = to_regprocedure('ponte_evidence_outbox_digest(jsonb)'))
                        = ARRAY['search_path=pg_catalog, public, pg_temp']::text[]
                     AND (SELECT proconfig FROM pg_proc WHERE oid = to_regprocedure('enforce_evidence_outbox_audit_insert()'))
                        = ARRAY['search_path=pg_catalog, public, pg_temp']::text[]
                     AND (SELECT proconfig FROM pg_proc WHERE oid = to_regprocedure('enforce_evidence_outbox_transition()'))
                        = ARRAY['search_path=pg_catalog, public, pg_temp']::text[]
                   THEN '<conform>'
                   ELSE 'capture=' || COALESCE((SELECT array_to_string(proconfig, ' | ') FROM pg_proc
                                                  WHERE oid = to_regprocedure('audit_outbox_row()')), '<missing>')
                        || ' digest=' || COALESCE((SELECT array_to_string(proconfig, ' | ') FROM pg_proc
                                                     WHERE oid = to_regprocedure('ponte_evidence_outbox_digest(jsonb)')), '<missing>')
                        || ' guard=' || COALESCE((SELECT array_to_string(proconfig, ' | ') FROM pg_proc
                                                    WHERE oid = to_regprocedure('enforce_evidence_outbox_audit_insert()')), '<missing>')
                        || ' transition=' || COALESCE((SELECT array_to_string(proconfig, ' | ') FROM pg_proc
                                                         WHERE oid = to_regprocedure('enforce_evidence_outbox_transition()')), '<missing>')
                 END AS actual) t

  UNION ALL
  SELECT 52, 'FN-03', 'functions',
         CASE WHEN t.actual = '<conform>' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'volatility: pre-stage — touch_updated_at and enforce_evidence_outbox_transition VOLATILE (the019 trio is N/A before019); post-stage — ponte_evidence_outbox_digest IMMUTABLE (i) and audit_outbox_row, enforce_evidence_outbox_audit_insert, touch_updated_at, enforce_evidence_outbox_transition VOLATILE (v)',
         t.actual,
         'The digest must be IMMUTABLE (it is digest-tested as such); trigger functions must be VOLATILE to see row images — the pre stage asserts this only for the two functions that exist before019'
    FROM (SELECT CASE
                   WHEN current_setting('ponte.inventory_stage') = 'pre' THEN
                        CASE WHEN (SELECT count(*) FROM pg_proc
                                    WHERE oid IN (to_regprocedure('touch_updated_at()'),
                                                  to_regprocedure('enforce_evidence_outbox_transition()'))
                                      AND provolatile = 'v') = 2
                             THEN '<conform>'
                             ELSE 'pre-stage touch+transition volatile='
                                  || (SELECT count(*) FROM pg_proc
                                       WHERE oid IN (to_regprocedure('touch_updated_at()'),
                                                     to_regprocedure('enforce_evidence_outbox_transition()'))
                                         AND provolatile = 'v')::text
                                  || '/2 (the019 trio is N/A in the pre stage)'
                        END
                   WHEN (SELECT provolatile FROM pg_proc WHERE oid = to_regprocedure('ponte_evidence_outbox_digest(jsonb)')) = 'i'
                     AND (SELECT count(*) FROM pg_proc
                           WHERE oid IN (to_regprocedure('audit_outbox_row()'),
                                        to_regprocedure('enforce_evidence_outbox_audit_insert()'),
                                        to_regprocedure('touch_updated_at()'),
                                        to_regprocedure('enforce_evidence_outbox_transition()'))
                             AND provolatile = 'v') = 4
                   THEN '<conform>'
                   ELSE 'digest=' || COALESCE((SELECT provolatile::text FROM pg_proc
                                                 WHERE oid = to_regprocedure('ponte_evidence_outbox_digest(jsonb)')), '<missing>')
                        || ' triggerfns_v=' || (SELECT count(*) FROM pg_proc
                                                  WHERE oid IN (to_regprocedure('audit_outbox_row()'),
                                                                to_regprocedure('enforce_evidence_outbox_audit_insert()'),
                                                                to_regprocedure('touch_updated_at()'),
                                                                to_regprocedure('enforce_evidence_outbox_transition()'))
                                                    AND provolatile = 'v')::text || '/4'
                 END AS actual) t

  UNION ALL
  SELECT 53, 'FN-04', 'functions',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = '<conform>' THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'enforce_evidence_outbox_audit_insert() source still contains pg_trigger_depth(), ponte_app_login and ponte_owner (both halves of the D3 guard)',
         t.actual,
         'A rewritten body silently removes the depth check or the writer whitelist while the trigger still fires'
    FROM (SELECT CASE
                   WHEN (SELECT pg_get_functiondef(oid) FROM pg_proc
                          WHERE oid = to_regprocedure('enforce_evidence_outbox_audit_insert()')) LIKE '%pg_trigger_depth()%'
                     AND (SELECT pg_get_functiondef(oid) FROM pg_proc
                          WHERE oid = to_regprocedure('enforce_evidence_outbox_audit_insert()')) LIKE '%ponte_app_login%'
                     AND (SELECT pg_get_functiondef(oid) FROM pg_proc
                          WHERE oid = to_regprocedure('enforce_evidence_outbox_audit_insert()')) LIKE '%ponte_owner%'
                   THEN '<conform>'
                   ELSE COALESCE((SELECT 'source markers present: depth='
 || (pg_get_functiondef(oid) LIKE '%pg_trigger_depth()')::text
                                          || ',app_login=' || (pg_get_functiondef(oid) LIKE '%ponte_app_login%')::text
                                          || ',owner=' || (pg_get_functiondef(oid) LIKE '%ponte_owner%')::text
                                     FROM pg_proc
                                    WHERE oid = to_regprocedure('enforce_evidence_outbox_audit_insert()')),
                                 '<missing>')
                 END AS actual) t

  UNION ALL
  SELECT 54, 'FN-05', 'functions',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = '4 entries, grantees ponte_anchor_confirm,ponte_anchor_transition,ponte_app,ponte_owner, no grant option, no PUBLIC'
              THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'ponte_evidence_outbox_digest(jsonb) EXECUTE ACL exactly four entries: ponte_anchor_confirm,ponte_anchor_transition,ponte_app,ponte_owner; is_grantable=false for all; no PUBLIC entry',
         t.actual,
         'The capture trigger calls the digest under the mutating identity — a lost grant breaks capture, an extra grantee or grant option widens it'
    FROM (SELECT CASE
                   WHEN (SELECT count(*) FROM pg_proc p
                          CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                         WHERE p.oid = to_regprocedure('ponte_evidence_outbox_digest(jsonb)')) = 4
                     AND (SELECT string_agg(
                                   CASE WHEN a.grantee = 0 THEN '<PUBLIC>'
                                        ELSE a.grantee::regrole::text END,
                                   ',' ORDER BY CASE WHEN a.grantee = 0 THEN '<PUBLIC>'
                                                     ELSE a.grantee::regrole::text END)
                            FROM pg_proc p
                            CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                           WHERE p.oid = to_regprocedure('ponte_evidence_outbox_digest(jsonb)'))
                        = 'ponte_anchor_confirm,ponte_anchor_transition,ponte_app,ponte_owner'
                     AND NOT (SELECT bool_or(a.is_grantable)
                               FROM pg_proc p
                               CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                              WHERE p.oid = to_regprocedure('ponte_evidence_outbox_digest(jsonb)'))
                   THEN '4 entries, grantees ponte_anchor_confirm,ponte_anchor_transition,ponte_app,ponte_owner, no grant option, no PUBLIC'
                   ELSE COALESCE(
                           (SELECT (SELECT count(*) FROM pg_proc p0
                                     CROSS JOIN LATERAL aclexplode(COALESCE(p0.proacl, acldefault('f', p0.proowner))) a0
                                    WHERE p0.oid = to_regprocedure('ponte_evidence_outbox_digest(jsonb)'))::text
                                   || ' entries, grantees '
                                   || COALESCE((SELECT string_agg(
                                                     CASE WHEN a.grantee = 0 THEN '<PUBLIC>'
                                                          ELSE a.grantee::regrole::text END,
                                                     ',' ORDER BY CASE WHEN a.grantee = 0 THEN '<PUBLIC>'
                                                                       ELSE a.grantee::regrole::text END)
                                                  FROM pg_proc p2
                                                  CROSS JOIN LATERAL aclexplode(COALESCE(p2.proacl, acldefault('f', p2.proowner))) a
                                                 WHERE p2.oid = to_regprocedure('ponte_evidence_outbox_digest(jsonb)')), '<none>')
                                   || ', grantable=' || COALESCE((SELECT bool_or(a.is_grantable)::text
                                                                    FROM pg_proc p3
                                                                    CROSS JOIN LATERAL aclexplode(COALESCE(p3.proacl, acldefault('f', p3.proowner))) a
                                                                   WHERE p3.oid = to_regprocedure('ponte_evidence_outbox_digest(jsonb)')), '<missing>')),
                           '<missing>')
                 END AS actual) t

  UNION ALL
  SELECT 55, 'FN-06', 'functions',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = '<conform>' THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'effective digest EXECUTE: true for ponte_app,ponte_app_login,ponte_anchor_confirm,ponte_anchor_transition,ponte_owner; false for ponte_anchor_confirmer,ponte_anchor_operator,ponte_dek_rewrap,ponte_migrator,ponte_rewrap_operator,ponte_routing_lock',
         t.actual,
         'A missing true breaks capture for that writer; a present false-identity means an unapproved caller can compute audit digests (or worse, an inherited path opened)'
    FROM (SELECT COALESCE(
            (SELECT string_agg(v, ', ' ORDER BY v)
               FROM (
                 SELECT 'missing for ' || r.rol AS v
                   FROM (VALUES
                     ('ponte_app'),('ponte_app_login'),('ponte_anchor_confirm'),
                     ('ponte_anchor_transition'),('ponte_owner')
                   ) AS r(rol)
                  WHERE has_function_privilege(to_regrole(r.rol),
                                               to_regprocedure('ponte_evidence_outbox_digest(jsonb)'),
                                               'EXECUTE') IS NOT TRUE
                 UNION ALL
                 SELECT 'unexpected for ' || r.rol
                   FROM (VALUES
                     ('ponte_anchor_confirmer'),('ponte_anchor_operator'),
                     ('ponte_dek_rewrap'),('ponte_migrator'),
                     ('ponte_rewrap_operator'),('ponte_routing_lock')
                   ) AS r(rol)
                  WHERE has_function_privilege(to_regrole(r.rol),
                                               to_regprocedure('ponte_evidence_outbox_digest(jsonb)'),
                                               'EXECUTE') IS TRUE
               ) s),
            '<conform>') AS actual) t

  UNION ALL
  SELECT 56, 'FN-07', 'functions',
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN 'N/A'
              WHEN t.actual = '<conform>' THEN 'OK' ELSE 'MISMATCH' END,
         CASE WHEN current_setting('ponte.inventory_stage') = 'pre' THEN '-'
              ELSE 'BLOCKS' END,
         'audit_outbox_row() and enforce_evidence_outbox_audit_insert() EXECUTE ACLs are owner-only: exactly one entry each, grantee ponte_owner, no grant option',
         t.actual,
         'PUBLIC or application EXECUTE on a trigger function reopens a direct invocation surface; migration 019 requires owner-only'
    FROM (SELECT CASE
                   WHEN (SELECT count(*) FROM pg_proc p
                          CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                         WHERE p.oid IN (to_regprocedure('audit_outbox_row()'),
                                         to_regprocedure('enforce_evidence_outbox_audit_insert()'))
                           AND a.grantee = to_regrole('ponte_owner')
                           AND NOT a.is_grantable) = 2
                     AND (SELECT count(*) FROM pg_proc p
                           CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                          WHERE p.oid IN (to_regprocedure('audit_outbox_row()'),
                                         to_regprocedure('enforce_evidence_outbox_audit_insert()'))) = 2
                   THEN '<conform>'
                   ELSE COALESCE((SELECT string_agg(g.sub, '; ' ORDER BY g.sub)
                                     FROM (SELECT p.proname || '=' || count(*)::text || ' entries' AS sub
                                             FROM pg_proc p
                                             CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                                            WHERE p.oid IN (to_regprocedure('audit_outbox_row()'),
                                                            to_regprocedure('enforce_evidence_outbox_audit_insert()'))
                                            GROUP BY p.proname) g),
                                 '<missing>')
                 END AS actual) t

  UNION ALL
  SELECT 57, 'FN-08', 'functions',
         CASE WHEN t.actual = '<conform>' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'touch_updated_at() and enforce_evidence_outbox_transition(): owned by ponte_owner, SECURITY INVOKER, PUBLIC EXECUTE revoked, and ponte_app / ponte_app_login / ponte_rewrap_operator denied EXECUTE',
         t.actual,
         'These are the two pre-existing outbox trigger functions Phase 2 drift-revokes; a PUBLIC or application EXECUTE reopens them'
    FROM (SELECT CASE
                   WHEN (SELECT count(*) FROM pg_proc p
                          WHERE p.oid IN (to_regprocedure('touch_updated_at()'),
                                         to_regprocedure('enforce_evidence_outbox_transition()'))
                            AND p.proowner = to_regrole('ponte_owner')
                            AND NOT p.prosecdef
                            AND NOT EXISTS (SELECT 1 FROM pg_proc p2
                                             CROSS JOIN LATERAL aclexplode(COALESCE(p2.proacl, acldefault('f', p2.proowner))) a
                                            WHERE p2.oid = p.oid AND a.grantee = 0)) = 2
                     AND (SELECT count(*) FROM pg_proc p
                           CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                          WHERE p.oid IN (to_regprocedure('touch_updated_at()'),
                                         to_regprocedure('enforce_evidence_outbox_transition()'))
                            AND a.grantee IN (to_regrole('ponte_app'),
                                              to_regrole('ponte_app_login'),
                                              to_regrole('ponte_rewrap_operator'))) = 0
                   THEN '<conform>'
                   ELSE COALESCE((SELECT string_agg(
                              p.proname
                              || '(owner=' || p.proowner::regrole::text
                              || ',secdef=' || p.prosecdef::text
                              || ',publicExec=' || EXISTS(
                                    SELECT 1 FROM pg_proc p2
                                      CROSS JOIN LATERAL aclexplode(COALESCE(p2.proacl, acldefault('f', p2.proowner))) a
                                     WHERE p2.oid = p.oid AND a.grantee = 0)::text
                              || ',appTrioExec=' || EXISTS(
                                    SELECT 1 FROM pg_proc p2
                                      CROSS JOIN LATERAL aclexplode(COALESCE(p2.proacl, acldefault('f', p2.proowner))) a
                                     WHERE p2.oid = p.oid
                                       AND a.grantee = ANY(ARRAY[
                                             to_regrole('ponte_app'),
                                             to_regrole('ponte_app_login'),
                                             to_regrole('ponte_rewrap_operator')]))::text
                              || ')', ', ')
                         FROM pg_proc p
                        WHERE p.oid IN (to_regprocedure('touch_updated_at()'),
                                        to_regprocedure('enforce_evidence_outbox_transition()'))),
                        '<missing functions>')
                 END AS actual) t

  UNION ALL
  -- ----------------------------------------------------------- default ACLs
  SELECT 58, 'DEF-01', 'defaults',
         CASE WHEN t.actual = '0' THEN 'OK' ELSE 'MISMATCH' END,
         'BLOCKS',
         'zero pg_default_acl entries anywhere grant PUBLIC anything',
         t.actual,
         'A PUBLIC default grant would hand EXECUTE/INSERT/... to every new function or table automatically'
    FROM (SELECT count(*)::text AS actual
            FROM pg_default_acl d
            CROSS JOIN LATERAL aclexplode(d.defaclacl) a
           WHERE a.grantee = 0) t

  UNION ALL
  SELECT 59, 'DEF-02', 'defaults', 'INFO', '-',
         'informational: the Phase 1 row (ponte_owner, functions, owner-only ACL) may or may not exist — presence is environment-dependent and not pinned',
         COALESCE((SELECT string_agg(r.rolname || '/' || d.defaclobjtype::text || '/' || d.defaclacl::text, ', ')
                     FROM pg_default_acl d
                       LEFT JOIN pg_roles r ON r.oid = d.defaclrole),
                  '<no default ACL rows>'),
         'If any row here grants PUBLIC, DEF-01 already blocks; otherwise review for unexpected default-grant roles'
    FROM (SELECT 1) skip

  UNION ALL
  -- --------------------------------------------------------------- bootstrap
  SELECT 60, 'BOOT-01', 'bootstrap', 'INFO', '-',
         'informational: the repository sets no database/role GUC defaults; non-empty output is provider or operator configuration',
         COALESCE((SELECT string_agg(COALESCE(r.rolname, 'database-wide') || ': ' || array_to_string(s.setconfig, ', '), '; ')
                     FROM pg_db_role_setting s
                       LEFT JOIN pg_roles r ON r.oid = s.setrole
                    WHERE s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
                       OR s.setdatabase = 0),
                  '<none>'),
         'Review any listed setting against the approved configuration; none of them are set by provisioning'
    FROM (SELECT 1) skip

  UNION ALL
  SELECT 61, 'BOOT-02', 'bootstrap', 'INFO', '-',
         'informational: the identity running this inventory (catalogue reads need no superuser)',
         current_user || ' (superuser=' || current_setting('is_superuser') || ')',
         'Record who inspected the target; superusers bypass every BLOCKS check above'
    FROM (SELECT 1) skip

  UNION ALL
  SELECT 62, 'BOOT-03', 'bootstrap', 'INFO', '-',
         'informational: database owner (the identity that ran REVOKE/GRANT on the database)',
         (SELECT datdba::regrole::text FROM pg_database WHERE datname = current_database()),
         'Phase 1 database steps require the connecting administrator to be the database owner or superuser'
    FROM (SELECT 1) skip

  UNION ALL
  SELECT 63, 'BOOT-04', 'bootstrap', 'INFO', '-',
         'informational: database name (confirm you are pointed at the intended target)',
         current_database(),
         'The script deliberately prints no host or credential — verify the endpoint out of band'
    FROM (SELECT 1) skip

  UNION ALL
  SELECT 64, 'BOOT-05', 'bootstrap', 'INFO', '-',
         'informational: cluster session defaults for the capture-relevant GUCs (function-level pins in FN-02 are authoritative)',
         'bytea_output=' || current_setting('bytea_output')
           || ', DateStyle=' || current_setting('DateStyle')
           || ', TimeZone=' || current_setting('TimeZone'),
         'Context only: audit_outbox_row pins these three itself, so session values cannot alter captured bytes'
    FROM (SELECT 1) skip

  UNION ALL
  -- ------------------------------------------- outbox finite-domain guards
  -- VAL-01..03 (migration 020): the three finite-domain CHECKs on
  -- evidence_outbox. Explicit stage rule: N/A in pre and post (the guarded
  -- migration is absent from both profiles by definition), inspected in
  -- guarded — where each must exist on the right relation, carry a
  -- catalogue definition whose COMPLETE predicate equals the intended one
  -- exactly (whole-definition equality, never fragment containment: a
  -- tautology such as `… OR true` contains every expected fragment yet
  -- enforces nothing, and must mismatch), and be validated
  -- (convalidated = true).
  SELECT 65, 'VAL-01', 'value-guards',
         CASE WHEN t.stage IN ('pre', 'post') THEN 'N/A'
              WHEN t.ok THEN 'OK' ELSE 'MISMATCH' END AS status,
         CASE WHEN t.stage IN ('pre', 'post') THEN '-'
              WHEN t.ok THEN '-' ELSE 'BLOCKS' END AS blocking,
         'stage=guarded: CHECK evidence_outbox_confirmed_block_number_not_nan_check exists on public.evidence_outbox and its COMPLETE catalogue predicate equals exactly CHECK (((confirmed_block_number IS NULL) OR (confirmed_block_number <> ''NaN''::numeric))) — whole-definition equality, so a tautology containing the expected fragments does not satisfy it — and pg_constraint.convalidated = true (stage-exempt N/A in pre and post)' AS expected,
         COALESCE(t.def, '<missing>') AS actual,
         'Migration 020 closes the digest''s numeric input domain; in pre and post the value-guard migration is absent by definition, so this row is stage-exempt — never reported as satisfied or mismatched' AS detail
    FROM (SELECT current_setting('ponte.inventory_stage') AS stage,
                 pg_get_constraintdef(c.oid) AS def,
                 (c.convalidated
                   AND pg_get_constraintdef(c.oid) = 'CHECK (((confirmed_block_number IS NULL) OR (confirmed_block_number <> ''NaN''::numeric)))') AS ok
            FROM (SELECT 1) skip
            LEFT JOIN pg_constraint c
                   ON c.conrelid = to_regclass('public.evidence_outbox')
                  AND c.contype = 'c'
                  AND c.conname = 'evidence_outbox_confirmed_block_number_not_nan_check') t

  UNION ALL
  SELECT 65, 'VAL-02', 'value-guards',
         CASE WHEN t.stage IN ('pre', 'post') THEN 'N/A'
              WHEN t.ok THEN 'OK' ELSE 'MISMATCH' END AS status,
         CASE WHEN t.stage IN ('pre', 'post') THEN '-'
              WHEN t.ok THEN '-' ELSE 'BLOCKS' END AS blocking,
         'stage=guarded: CHECK evidence_outbox_confirmed_at_finite_check exists on public.evidence_outbox and its COMPLETE catalogue predicate equals exactly CHECK (((confirmed_at IS NULL) OR isfinite(confirmed_at))) — whole-definition equality, so a tautology containing the expected fragments does not satisfy it — and pg_constraint.convalidated = true (stage-exempt N/A in pre and post)' AS expected,
         COALESCE(t.def, '<missing>') AS actual,
         'Infinite timestamps fall outside the digest''s canonical input domain; N/A in pre/post marks the absent guarded migration, never a satisfied guard' AS detail
    FROM (SELECT current_setting('ponte.inventory_stage') AS stage,
                 pg_get_constraintdef(c.oid) AS def,
                 (c.convalidated
                   AND pg_get_constraintdef(c.oid) = 'CHECK (((confirmed_at IS NULL) OR isfinite(confirmed_at)))') AS ok
            FROM (SELECT 1) skip
            LEFT JOIN pg_constraint c
                   ON c.conrelid = to_regclass('public.evidence_outbox')
                  AND c.contype = 'c'
                  AND c.conname = 'evidence_outbox_confirmed_at_finite_check') t

  UNION ALL
  SELECT 65, 'VAL-03', 'value-guards',
         CASE WHEN t.stage IN ('pre', 'post') THEN 'N/A'
              WHEN t.ok THEN 'OK' ELSE 'MISMATCH' END AS status,
         CASE WHEN t.stage IN ('pre', 'post') THEN '-'
              WHEN t.ok THEN '-' ELSE 'BLOCKS' END AS blocking,
         'stage=guarded: CHECK evidence_outbox_last_failure_at_finite_check exists on public.evidence_outbox and its COMPLETE catalogue predicate equals exactly CHECK (((last_failure_at IS NULL) OR isfinite(last_failure_at))) — whole-definition equality, so a tautology containing the expected fragments does not satisfy it — and pg_constraint.convalidated = true (stage-exempt N/A in pre and post)' AS expected,
         COALESCE(t.def, '<missing>') AS actual,
         'Infinite failure timestamps fall outside the digest''s canonical input domain; N/A in pre/post marks the absent guarded migration, never a satisfied guard' AS detail
    FROM (SELECT current_setting('ponte.inventory_stage') AS stage,
                 pg_get_constraintdef(c.oid) AS def,
                 (c.convalidated
                   AND pg_get_constraintdef(c.oid) = 'CHECK (((last_failure_at IS NULL) OR isfinite(last_failure_at)))') AS ok
            FROM (SELECT 1) skip
            LEFT JOIN pg_constraint c
                   ON c.conrelid = to_regclass('public.evidence_outbox')
                  AND c.contype = 'c'
                  AND c.conname = 'evidence_outbox_last_failure_at_finite_check') t
),
summary AS (
  SELECT 999 AS seq, 'SUMMARY' AS check_id, 'summary' AS category,
         CASE WHEN count(*) FILTER (WHERE status = 'MISMATCH' AND blocking = 'BLOCKS') = 0
              THEN 'OK' ELSE 'MISMATCH' END AS status,
         '-' AS blocking,
         'zero blocking mismatches (N/A rows are stage-exempt: their objects are created by migrations 019/020 and do not exist before those stages)' AS expected,
         count(*) FILTER (WHERE status = 'MISMATCH' AND blocking = 'BLOCKS')::text
           || ' blocking / ' || count(*) FILTER (WHERE status = 'MISMATCH')::text
           || ' total mismatches of ' || count(*)::text || ' checks ('
           || count(*) FILTER (WHERE status = 'OK')::text || ' OK, '
           || count(*) FILTER (WHERE status = 'INFO')::text || ' INFO, '
           || count(*) FILTER (WHERE status = 'N/A')::text || ' N/A)' AS actual,
         'A non-zero blocking count must be resolved (or explicitly waived) before merging PR #61 — see RUNBOOK.md' AS detail
    FROM checks
)
SELECT seq, check_id, category, status, blocking, expected, actual, detail
  FROM checks
UNION ALL
SELECT seq, check_id, category, status, blocking, expected, actual, detail
  FROM summary
ORDER BY seq, check_id;

COMMIT;
