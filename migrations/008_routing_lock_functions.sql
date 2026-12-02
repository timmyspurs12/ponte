-- Phase 2C.3: SECURITY DEFINER row-lock functions for the Routing path.
--
-- Problem this migration solves (see docs/PHASE2C2B_R1_ROUTING_LIMITATION.md):
-- the final persistence transaction takes two row locks — the membership
-- reauthorization and the quote lock — and PostgreSQL requires UPDATE on a
-- table for *every* row-lock mode. Under the Phase 2C.2B privilege model the
-- application identity holds SELECT+INSERT only on `memberships` and `quotes`,
-- so both locks fail closed with 42501 and Routing persistence is dormant.
--
-- The deliberate fix is *not* to widen the application's UPDATE grants. Two
-- SECURITY DEFINER functions carry the locks instead, owned by a dedicated
-- NOLOGIN role (`ponte_routing_lock`) that holds exactly the minimum
-- column-level SELECT and UPDATE privileges the locks need. The application
-- calls the functions (EXECUTE, granted in Phase 2 provisioning); it never
-- touches the locked tables directly.
--
-- DDL names are intentionally unqualified (they resolve through the
-- session search_path, matching migrations 001-007); the function bodies
-- keep `public.`-qualified table refs so the security-definer execution is
-- pinned to the real tables regardless of the caller's search_path.
--
-- Execution context (load-bearing):
--
-- `applyMigrations()` runs this file inside one transaction with
-- `SET LOCAL ROLE ponte_owner`, so the statements that create the functions
-- and the migration-ledger INSERT that follows execute as `ponte_owner`.
-- The file DOES issue its own role switches for the ownership transfer: it
-- temporarily drops to the connecting administrator to grant the target the
-- CREATE needed for the transfer, returns to `ponte_owner` to run the
-- `ALTER FUNCTION ... OWNER TO` statements, then drops to the administrator
-- again to remove the temporary CREATE. All switches are transaction-scoped
-- (`SET LOCAL`), so the connection is never left elevated and the ledger
-- INSERT still runs as `ponte_owner`. This sequence is the tested
-- non-superuser ownership transfer; it works whether the connecting identity
-- is the bootstrap superuser or a non-superuser CREATEROLE administrator.
--
-- `ponte_owner` is a member of `ponte_routing_lock` WITH INHERIT FALSE,
-- SET TRUE (Phase 1 provisioning). This is an explicitly accepted role
-- relationship (the trusted-migrator decision), retained as part of the
-- approved provisioning contract. It IS what makes the ownership transfer
-- below possible as a non-superuser: the `SET TRUE` option lets `ponte_owner`
-- satisfy PostgreSQL's requirement that the transferring owner can `SET ROLE`
-- to the new owner. INHERIT FALSE keeps the owner's privileges from flowing
-- into the lock role and does not grant any object privilege.
--
-- No PERMANENT schema-level CREATE is granted to `ponte_routing_lock` here.
-- `ponte_owner` holds USAGE+CREATE on schema `public` (Phase 1) but WITHOUT
-- grant option — verified empirically: a `GRANT CREATE ON SCHEMA public`
-- issued by `ponte_owner` is a silent no-op (it neither errors nor changes
-- the schema ACL), so `ponte_owner` cannot grant the CREATE the transfer
-- requires. A TEMPORARY CREATE is granted by the connecting administrator
-- (the database owner, which on PostgreSQL 15+ holds `CREATE WITH GRANT
-- OPTION` on `public` via `pg_database_owner`) and revoked immediately after
-- the transfer. `ponte_routing_lock` therefore never retains CREATE on
-- `public`.
--
-- Schema reachability is granted EXPLICITLY, not relied upon from the
-- default PUBLIC USAGE on `public`: step 4 grants `USAGE ON SCHEMA public`
-- to `ponte_routing_lock` (by the administrator, alongside the ownership
-- transfer), so the function bodies' `public.` references resolve even on a
-- database where PUBLIC USAGE has been revoked. Only USAGE is granted
-- permanently — never CREATE.
--
-- Sequence (order is load-bearing):
--
--   1. Create both functions as `ponte_owner`. `ponte_owner` owns them,
--      which is what makes step 2 possible.
--   2. Revoke PUBLIC EXECUTE *while `ponte_owner` still owns the functions*.
--      ACL changes require object ownership; after the transfer in step 4
--      `ponte_owner` could no longer revoke (42501) without SET ROLE.
--   3. Grant the minimum column-level SELECT and UPDATE privileges to
--      `ponte_routing_lock`. SELECT covers the columns the functions read;
--      UPDATE on exactly one column per table is what satisfies
--      PostgreSQL's row-lock privilege check (FOR UPDATE requires UPDATE).
--      The functions never issue UPDATE; the grant exists only to make the
--      lock legal, and it is column-scoped so the write surface stays
--      minimal.
--   4. Grant `ponte_routing_lock` explicit `USAGE ON SCHEMA public` (permanent)
--      and a TEMPORARY `CREATE` on the function's actual schema, then transfer
--      ownership to it. The temporary CREATE is issued by the connecting
--      administrator (`SET LOCAL ROLE NONE`, the database owner, which holds
--      CREATE WITH GRANT OPTION on the schema via `pg_database_owner`); the
--      `ALTER FUNCTION ... OWNER TO` statements run as `ponte_owner`
--      (`SET LOCAL ROLE ponte_owner`), which owns the functions and holds the
--      SET-enabled membership in `ponte_routing_lock`. The schema targeted by
--      the CREATE grant is resolved from the catalogue (the schema the function
--      was created in), not hardcoded to `public`, so the transfer works whether
--      the functions live in `public` (production) or a scratch schema (the
--      migration test suite). Running the ALTER as the administrator instead
--      fails with 42501 `must be owner of function`. The USAGE grant on
--      `public` is permanent and direct — it does not depend on the default
--      PUBLIC USAGE; the CREATE grant is temporary and removed immediately after
--      the transfer. The administrator runs in the same transaction, so the
--      ledger INSERT after this file still executes as `ponte_owner` once the
--      role context is restored.
--
-- Atomicity: the runner applies this file inside its single migration
-- transaction; any failure rolls back the whole file, so a half-applied
-- migration can never be recorded. The `SET LOCAL` role changes in this
-- file are transaction-scoped and never leak past the transaction.

-- (1) The membership lock. Locks the active membership row for the business
-- and user, returning the role. NULL means no active membership; the caller
-- treats NULL and 'viewer' as denial.
CREATE FUNCTION ponte_lock_routing_membership(
    p_business_id uuid,
    p_user_id uuid
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  locked_role text;
BEGIN
  SELECT role INTO locked_role
    FROM public.memberships
   WHERE business_id = p_business_id
     AND user_id = p_user_id
     AND status = 'active'
  FOR UPDATE;
  RETURN locked_role;
END $fn$;

-- (1) The quote lock. Locks the exact quote row and returns its persisted
-- fields. The row is locked by identity FIRST, and the expiry predicate is
-- evaluated only AFTER the lock is acquired (a post-lock expiry check). This
-- ordering is load-bearing: a caller that begins waiting for the lock before
-- the quote expires must, on resumption, re-evaluate expiry against the
-- locked row and reject an expired quote — returning zero rows — rather than
-- returning the stale row it scanned before the wait. A missing quote also
-- returns zero rows. In every case the caller fails closed with
-- INVOICE_OR_QUOTE_UNAVAILABLE instead of locking or returning a stale row.
CREATE FUNCTION ponte_lock_routing_quote(
    p_business_id uuid,
    p_invoice_id uuid,
    p_quote_id uuid
) RETURNS TABLE (
    id uuid,
    business_id uuid,
    invoice_id uuid,
    source text,
    simulated boolean,
    data jsonb,
    expires_at timestamp with time zone
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  rec record;
BEGIN
  -- Lock the row by identity. The FOR UPDATE lock is acquired here, before
  -- any expiry check, so a concurrent caller blocks on this statement while
  -- the lock is held. A missing quote leaves `rec` all-NULL.
  SELECT q.id, q.business_id, q.invoice_id, q.source, q.simulated, q.data, q.expires_at
    INTO rec
    FROM public.quotes q
   WHERE q.business_id = p_business_id
     AND q.invoice_id = p_invoice_id
     AND q.id = p_quote_id
  FOR UPDATE;

  -- Post-lock expiry check: evaluated AFTER the row lock is acquired. A
  -- quote that expired while this caller waited for the lock is rejected
  -- here — the lock was taken, but no row is returned and the caller fails
  -- closed. `clock_timestamp()` is evaluated at this point, not at scan
  -- time, which is what makes the concurrent wait-then-expire case correct.
  IF rec.id IS NOT NULL AND rec.expires_at > clock_timestamp() THEN
    RETURN QUERY
      SELECT rec.id, rec.business_id, rec.invoice_id, rec.source, rec.simulated, rec.data, rec.expires_at;
  END IF;
END $fn$;

-- (2) Remove the default PUBLIC EXECUTE while `ponte_owner` still owns both
-- functions. Defence in depth: PUBLIC would otherwise hold EXECUTE on every
-- newly created function, and the SECURITY DEFINER surface must not be
-- callable by arbitrary roles.
REVOKE EXECUTE ON FUNCTION ponte_lock_routing_membership(uuid, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION ponte_lock_routing_quote(uuid, uuid, uuid) FROM PUBLIC;

-- (3) Minimum column-level privileges for the function owner.
--     `memberships`: read the columns the lock predicate and result need;
--     UPDATE (status) is the single column whose mutation would invalidate
--     the lock's meaning, and it is what satisfies the FOR UPDATE check.
--     `quotes`: read the persisted fields the lock returns; UPDATE
--     (expires_at) is the expiry column, same rationale.
GRANT SELECT (business_id, user_id, role, status) ON memberships TO ponte_routing_lock;
GRANT UPDATE (status) ON memberships TO ponte_routing_lock;
GRANT SELECT (id, business_id, invoice_id, source, simulated, data, expires_at) ON quotes TO ponte_routing_lock;
GRANT UPDATE (expires_at) ON quotes TO ponte_routing_lock;

-- (4) Ownership transfer and explicit schema USAGE — NON-SUPERUSER sequence.
--
-- `ALTER FUNCTION ... OWNER TO` is NOT inherently superuser-only. A
-- non-superuser function owner can transfer ownership when all three
-- PostgreSQL conditions hold: (a) it owns the function, (b) it can `SET ROLE`
-- to the new owner, and (c) the new owner holds `CREATE` on the function's
-- schema. This section satisfies all three without a superuser.
--
-- `ponte_owner` owns both functions (step 1) and holds a PERMANENT SET-enabled
-- membership in `ponte_routing_lock` (Phase 1 provisioning:
-- `GRANT ponte_routing_lock TO ponte_owner WITH INHERIT FALSE, SET TRUE`), so
-- condition (b) is already met. Condition (c) is met by a TEMPORARY `CREATE`
-- grant on the schema, issued by the authenticated administrator.
--
-- `ponte_owner` holds USAGE+CREATE on schema `public` (Phase 1) but WITHOUT
-- grant option, so it cannot grant CREATE to the target. The grant is therefore
-- issued by the connecting administrator, which must be the database owner (or
-- otherwise hold `CREATE WITH GRANT OPTION` on the schema). On PostgreSQL 15+
-- the `public` schema is owned by `pg_database_owner`, so the database owner
-- holds `CREATE WITH GRANT OPTION` and can issue this grant — this is the
-- Aiven avnadmin case. A preflight below fails explicitly if the connecting
-- identity lacks the authority.
--
-- The `ALTER FUNCTION ... OWNER TO` statements run as `ponte_owner` (step 4c),
-- NOT after a `SET LOCAL ROLE NONE`. Running them as the administrator — which
-- does not own the functions — fails with 42501 `must be owner of function`.
-- `aclnewowner()` rewrites every ACL entry so the grantor of each becomes
-- `ponte_routing_lock`. The explicit `GRANT USAGE ON SCHEMA public` gives the
-- lock owner a permanent, direct schema reachability that does not depend on
-- the default PUBLIC USAGE; CREATE is temporary and removed in step (4d), so
-- `ponte_routing_lock` never retains CREATE on the schema. All role switches
-- are transaction-scoped (`SET LOCAL`), so the connection is never left
-- elevated and the temporary CREATE grant never survives COMMIT.
SET LOCAL ROLE NONE;

-- (4a) Preflight and temporary CREATE on the function's ACTUAL schema, resolved
--      from the catalogue (where the function was created) rather than
--      hardcoded to `public`. The migration runner may place the functions in a
--      scratch schema (the migration test suite sets `search_path` to a
--      disposable schema), so the CREATE grant must target the schema the
--      function lives in — that is the schema PostgreSQL checks for the
--      `ALTER FUNCTION ... OWNER TO` privilege. `public` is still granted
--      USAGE below (the function bodies' `public.` references resolve there).
DO $$
DECLARE
  v_schema text;
BEGIN
  SELECT n.nspname::text INTO v_schema
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE p.proname = 'ponte_lock_routing_membership'
     AND n.nspname = current_schema();
  IF v_schema IS NULL THEN
    RAISE EXCEPTION 'ponte_lock_routing_membership not found in current schema; cannot transfer ownership';
  END IF;
  IF NOT has_schema_privilege(current_user, v_schema, 'CREATE WITH GRANT OPTION') THEN
    RAISE EXCEPTION
      'function ownership transfer requires the connecting administrator to hold CREATE WITH GRANT OPTION on schema % (database owner); current_user (%) does not',
      v_schema, current_user;
  END IF;
  EXECUTE format('GRANT CREATE ON SCHEMA %I TO ponte_routing_lock', v_schema);
END $$;

-- (4b) Permanent USAGE on `public` (the function bodies' `public.` references
--      resolve there). This grant is permanent and direct; it does not depend
--      on the default PUBLIC USAGE.
GRANT USAGE ON SCHEMA public TO ponte_routing_lock;

-- (4c) Transfer ownership as `ponte_owner` (the function owner). `ponte_owner`
--      owns both functions and holds the SET-enabled membership in
--      `ponte_routing_lock`, and the target now holds CREATE on the function's
--      schema (granted in 4a).
SET LOCAL ROLE ponte_owner;

ALTER FUNCTION ponte_lock_routing_membership(uuid, uuid) OWNER TO ponte_routing_lock;
ALTER FUNCTION ponte_lock_routing_quote(uuid, uuid, uuid) OWNER TO ponte_routing_lock;

-- (4d) Remove the temporary CREATE grant as the administrator, targeting the
--      same schema resolved in (4a).
SET LOCAL ROLE NONE;

DO $$
DECLARE
  v_schema text;
BEGIN
  SELECT n.nspname::text INTO v_schema
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE p.proname = 'ponte_lock_routing_membership'
     AND n.nspname = current_schema();
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM ponte_routing_lock', v_schema);
END $$;

-- (4e) Restore the runner's execution context so subsequent statements in this
--      transaction (the migration-ledger INSERT) run as `ponte_owner`.
SET LOCAL ROLE ponte_owner;
