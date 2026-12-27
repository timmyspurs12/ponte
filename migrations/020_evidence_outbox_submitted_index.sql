-- P5: support the bounded submitted-outbox enumeration query.
--
-- The query is:
--   SELECT id FROM evidence_outbox
--    WHERE submission_state = 'submitted'
--    ORDER BY id ASC
--    LIMIT $1
--
-- The existing evidence_outbox_ready index leads with scheduling timestamps
-- and cannot supply this primary-key ordering. This small partial index stores
-- only currently submitted IDs, provides the requested order, and is covering
-- for the ID-only projection. Rows enter/leave the index as the lifecycle
-- state changes into/out of submitted.

CREATE INDEX evidence_outbox_submitted_id_idx
  ON evidence_outbox (id)
  WHERE submission_state = 'submitted';

-- Fail the migration if the index was created with any shape other than the
-- exact partial, non-unique, single-key B-tree required by the enumeration
-- query. This is a catalogue assertion, not merely a name-exists check.
DO $$
DECLARE
  v_table oid;
  v_id_attnum smallint;
  v_index oid;
  v_owner oid;
BEGIN
  v_table := to_regclass('public.evidence_outbox');
  v_index := to_regclass('public.evidence_outbox_submitted_id_idx');

  IF v_table IS NULL OR v_index IS NULL THEN
    RAISE EXCEPTION 'P5 submitted-outbox index or source table is missing';
  END IF;

  SELECT attnum
    INTO v_id_attnum
    FROM pg_attribute
   WHERE attrelid = v_table
     AND attname = 'id'
     AND NOT attisdropped;

  SELECT c.relowner
    INTO v_owner
    FROM pg_class c
   WHERE c.oid = v_table;

  IF v_id_attnum IS NULL OR NOT EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class idx ON idx.oid = i.indexrelid
      JOIN pg_am am ON am.oid = idx.relam
     WHERE i.indexrelid = v_index
       AND i.indrelid = v_table
       AND i.indisvalid
       AND i.indisready
       AND i.indislive
       AND NOT i.indisunique
       AND i.indnkeyatts = 1
       AND i.indnatts = 1
       AND i.indkey[0] = v_id_attnum
       AND i.indexprs IS NULL
       AND pg_get_expr(i.indpred, i.indrelid) =
           '(submission_state = ''submitted''::text)'
       AND am.amname = 'btree'
       AND idx.relowner = v_owner
  ) THEN
    RAISE EXCEPTION 'P5 submitted-outbox index does not match the required partial B-tree definition';
  END IF;
END $$;

COMMENT ON INDEX evidence_outbox_submitted_id_idx IS
  'P5: ordered, bounded ID-only enumeration of evidence_outbox rows in submitted state';
