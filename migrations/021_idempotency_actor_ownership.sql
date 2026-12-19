-- Existing rows cannot be reliably attributed to a human from their response
-- or key. Leave them intact and ownerless; application replay fails closed.
ALTER TABLE idempotency ADD COLUMN actor_user_id uuid REFERENCES users(id);

-- Charge creation commits its intent before the provider call and before the
-- final idempotency row exists. Persist the authenticated owner and exact
-- request fingerprint atomically with that reservation. Historical intents
-- remain ownerless and require reconciliation instead of automatic recovery.
ALTER TABLE payment_intents ADD COLUMN creation_actor_user_id uuid REFERENCES users(id);
ALTER TABLE payment_intents ADD COLUMN creation_request_fingerprint text;

-- Existing rows remain untouched. PostgreSQL enforces NOT VALID checks on new
-- inserts and updates, so this append-only table cannot gain another ownerless
-- response while historical responses remain available for reconciliation.
ALTER TABLE idempotency ADD CONSTRAINT idempotency_actor_fingerprint_required
  CHECK (actor_user_id IS NOT NULL AND fingerprint ~ '^[0-9a-f]{64}$') NOT VALID;

-- A NOT VALID CHECK on payment_intents would also reject ordinary status
-- updates to historical ownerless rows, including verified webhook updates.
-- Instead enforce completeness at INSERT and freeze the identity columns on
-- UPDATE. NULL API key denotes a system-generated intent; it must not carry
-- a partial human ownership tuple. This is an invoker trigger with no SQL.
CREATE FUNCTION ponte_guard_intent_creation_ownership() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
       OR NEW.creation_actor_user_id IS DISTINCT FROM OLD.creation_actor_user_id
       OR NEW.creation_request_fingerprint IS DISTINCT FROM OLD.creation_request_fingerprint THEN
      RAISE EXCEPTION 'intent creation identity is immutable' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.idempotency_key IS NULL THEN
    IF NEW.creation_actor_user_id IS NOT NULL OR NEW.creation_request_fingerprint IS NOT NULL THEN
      RAISE EXCEPTION 'system intent cannot have partial API ownership' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.creation_actor_user_id IS NULL
     OR NEW.creation_request_fingerprint IS NULL
     OR NEW.creation_request_fingerprint !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'API intent requires creation ownership and fingerprint' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER payment_intent_creation_ownership_guard
  BEFORE INSERT OR UPDATE OF idempotency_key, creation_actor_user_id, creation_request_fingerprint
  ON payment_intents FOR EACH ROW EXECUTE FUNCTION ponte_guard_intent_creation_ownership();
