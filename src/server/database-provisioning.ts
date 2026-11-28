/**
 * Phase 2C.2B database provisioning — explicit two-phase.
 *
 * Provisioning is split into two ordered phases so that role/bootstrap work can
 * run on a **fresh** database *before* migrations, and object-level privileges
 * run *after* migrations create the tables and trigger functions they target.
 *
 * - **Phase 1 — pre-migration bootstrap** (`provisioningPlanPhase1`): the version
 *   guard, role creation and attribute correction, explicit membership options,
 *   database ACL/CONNECT grants, owner schema privileges, the test-only database
 *   `CREATE`, and default-function hardening. None of these statements reference
 *   application tables or functions, so Phase 1 is valid on an empty database.
 *
 * - **Phase 2 — post-migration object privileges** (`provisioningPlanPhase2`):
 *   the application drift revocations, the exact approved privilege matrix, and
 *   the four trigger-function `EXECUTE` revocations. Phase 2 **verifies** that
 *   every expected table and trigger function exists first and **fails
 *   explicitly** if anything is missing — it never silently skips a missing
 *   object.
 *
 * Why two phases rather than one plan:
 *
 * - `db:migrate` elevates with `SET LOCAL ROLE ponte_owner`, which requires the
 *   roles Phase 1 creates. Phase 1 must run first.
 * - Phase 2's `GRANT`/`REVOKE` statements name specific tables and functions; on
 *   a database where migrations have not run they raise `42P01`. Phase 2 must
 *   run after `db:migrate`.
 *
 * Everything here is idempotent and destructive only to *privileges*, never to
 * rows. It is deliberately inert on import.
 */

import { Pool } from "pg";

/** Marks the provisioning contract; bump only alongside a design change. */
/**
 * Identifies the provisioning contract this code implements. Phase 2D.2.3
 * added the `ponte_dek_rewrap` / `ponte_rewrap_operator` roles, the
 * SECURITY DEFINER DEK-wrapping function grants/verification and the
 * exact seven-entry ACL comparison, so the marker is the Phase 2D.2.3
 * identifier — the Phase 2C.3 label it replaced described the earlier base
 * contract only and no longer describes the provisioned surface.
 */
export const PROVISIONING_VERSION = "phase2d23-dek-rewrapping";

/** The only schema this design touches. */
export const PONTE_SCHEMA = "public";

export const APP_ROLE = "ponte_app";
export const APP_LOGIN_ROLE = "ponte_app_login";
export const OWNER_ROLE = "ponte_owner";
export const MIGRATOR_ROLE = "ponte_migrator";

/**
 * The dedicated NOLOGIN owner of the Phase 2C.3 SECURITY DEFINER row-lock
 * functions (`ponte_lock_routing_membership`, `ponte_lock_routing_quote`).
 *
 * The functions run as this role, which holds exactly the minimum
 * column-level SELECT and UPDATE privileges the locks need (granted by
 * migration 008). `ponte_owner` is a member of it WITH INHERIT FALSE, SET
 * TRUE — an explicitly accepted role relationship under the trusted-migrator
 * decision. It is NOT required by migration 008's ownership transfer: that
 * transfer runs as the bootstrap superuser (`SET LOCAL ROLE NONE`), because
 * `ponte_owner` cannot perform the `ALTER FUNCTION ... OWNER TO` itself.
 * INHERIT FALSE keeps the owner's own privileges from flowing into the lock
 * role.
 */
export const ROUTING_LOCK_ROLE = "ponte_routing_lock";

/** The exact identity arguments of the membership lock function. */
export const ROUTING_LOCK_MEMBERSHIP_ARGS = "p_business_id uuid, p_user_id uuid";

/**
 * The two Phase 2D.2.3 rewrap roles.
 *
 * - `ponte_dek_rewrap` is the NOLOGIN owner of the four SECURITY DEFINER
 *   DEK-wrapping functions. It holds exactly the evidence column SELECT and
 *   the sidecar SELECT, INSERT granted by migration 009. Its `rolinherit`
 *   attribute is the PostgreSQL default (`true`): the role is NOLOGIN and a
 *   leaf with no memberships, so the attribute has no privilege-inheritance
 *   consequence. It is deliberately NOT set to NOINHERIT — the attribute is
 *   documented and read back as `true`.
 * - `ponte_rewrap_operator` is the LOGIN NOINHERIT identity of the separate
 *   rewrap worker. NOINHERIT controls the default inheritance setting for
 *   memberships in which the operator is the member; it does NOT override an
 *   explicit `WITH INHERIT TRUE`, and it is NOT what prevents other roles
 *   from inheriting the operator's EXECUTE grants — the option-independent
 *   zero-members check is. The operator holds EXECUTE on exactly the three
 *   public worker functions and no table privileges.
 */
export const DEK_REWRAP_ROLE = "ponte_dek_rewrap";
export const REWRAP_OPERATOR_ROLE = "ponte_rewrap_operator";

/** The exact identity arguments of the internal chain validator. */
export const DEK_WRAPPING_VALIDATOR_ARGS = "p_evidence_record_id uuid";
/** The exact identity arguments of the active wrapping read. */
export const DEK_WRAPPING_ACTIVE_ARGS = "p_evidence_record_id uuid";
/** The exact identity arguments of the history read. */
export const DEK_WRAPPING_HISTORY_ARGS = "p_evidence_record_id uuid";
/** The exact identity arguments of the append function. */
export const DEK_WRAPPING_APPEND_ARGS =
  "p_evidence_record_id uuid, p_business_id uuid, p_operation_key bytea,"
  + " p_source_revision smallint, p_source_wrapped_dek_digest bytea,"
  + " p_wrapped_dek bytea, p_kms_provider text, p_kms_key_reference text,"
  + " p_kms_key_version text, p_wrapped_dek_algorithm text,"
  + " p_wrapped_dek_format text, p_supersedes_kms_key_version text";
/** The shared `SET` configuration all four functions must carry. */
export const DEK_WRAPPING_SEARCH_PATH = "search_path=pg_catalog, public, pg_temp";

/**
 * The four Phase 2D.2.3 SECURITY DEFINER functions, with their exact
 * signatures and expected volatility. Phase 2 verifies every field of these
 * (existence, identity arguments, return type, owner, SECURITY DEFINER,
 * search_path, volatility, ACLs) and fails explicitly on any mismatch.
 */
export const DEK_WRAPPING_FUNCTIONS = [
  {
    name: "ponte_validate_dek_wrapping_chain",
    args: DEK_WRAPPING_VALIDATOR_ARGS,
    result: "void",
    volatile: "s",
  },
  {
    name: "ponte_get_active_dek_wrapping",
    args: DEK_WRAPPING_ACTIVE_ARGS,
    result:
      "TABLE(revision smallint, operation_key bytea, source_revision smallint,"
      + " source_wrapped_dek_digest bytea, wrapped_dek bytea, kms_provider text,"
      + " kms_key_reference text, kms_key_version text,"
      + " wrapped_dek_algorithm text, wrapped_dek_format text,"
      + " supersedes_kms_key_version text, previous_revision_id uuid,"
      + " business_id uuid, invoice_id uuid, quote_id uuid,"
      + " public_evidence_id bytea, evidence_schema_version smallint,"
      + " chain_id numeric, registry_address bytea)",
    volatile: "s",
  },
  {
    name: "ponte_get_dek_wrapping_history",
    args: DEK_WRAPPING_HISTORY_ARGS,
    result:
      "TABLE(revision smallint, operation_key bytea, source_revision smallint,"
      + " source_wrapped_dek_digest bytea, wrapped_dek bytea, kms_provider text,"
      + " kms_key_reference text, kms_key_version text,"
      + " wrapped_dek_algorithm text, wrapped_dek_format text,"
      + " supersedes_kms_key_version text, previous_revision_id uuid,"
      + " business_id uuid, invoice_id uuid, quote_id uuid,"
      + " public_evidence_id bytea, evidence_schema_version smallint,"
      + " chain_id numeric, registry_address bytea)",
    volatile: "s",
  },
  {
    name: "ponte_append_dek_wrapping_revision",
    args: DEK_WRAPPING_APPEND_ARGS,
    result:
      "TABLE(outcome text, operation_revision smallint, operation_key bytea,"
      + " source_revision smallint, target_kms_key_reference text,"
      + " target_kms_key_version text, current_active_revision smallint,"
      + " current_active_wrapped_dek bytea,"
      + " current_active_kms_key_version text)",
    volatile: "v",
  },
] as const;

/** The three public worker functions the operator may EXECUTE. */
export const REWRAP_OPERATOR_FUNCTIONS = [
  "ponte_get_active_dek_wrapping",
  "ponte_get_dek_wrapping_history",
  "ponte_append_dek_wrapping_revision",
] as const;

/** The exact expected seven-entry ACL matrix of the four functions. */
export const DEK_WRAPPING_ACL_OWNER = DEK_REWRAP_ROLE;
export const DEK_WRAPPING_ACL_OPERATOR = REWRAP_OPERATOR_ROLE;
/** The exact identity arguments of the quote lock function. */
export const ROUTING_LOCK_QUOTE_ARGS =
  "p_business_id uuid, p_invoice_id uuid, p_quote_id uuid";
/** The exact return type of the membership lock function. */
export const ROUTING_LOCK_MEMBERSHIP_RESULT = "text";
/** The exact return type of the quote lock function. */
export const ROUTING_LOCK_QUOTE_RESULT =
  "TABLE(id uuid, business_id uuid, invoice_id uuid, source text, simulated boolean, data jsonb, expires_at timestamp with time zone)";
/** The `SET` configuration both lock functions must carry. */
export const ROUTING_LOCK_SEARCH_PATH = "search_path=pg_catalog, public, pg_temp";

/**
 * The two Phase 2C.3 lock functions, with their exact signatures. Phase 2
 * verifies every field of these (existence, identity arguments, return type,
 * owner, SECURITY DEFINER, search_path, ACLs) and fails explicitly on any
 * mismatch — a name-only check would miss a wrong signature or a lost
 * SECURITY DEFINER attribute.
 */
export const ROUTING_LOCK_FUNCTIONS = [
  {
    name: "ponte_lock_routing_membership",
    args: ROUTING_LOCK_MEMBERSHIP_ARGS,
    result: ROUTING_LOCK_MEMBERSHIP_RESULT,
  },
  {
    name: "ponte_lock_routing_quote",
    args: ROUTING_LOCK_QUOTE_ARGS,
    result: ROUTING_LOCK_QUOTE_RESULT,
  },
] as const;

/**
 * Attribute hardening applied to every managed role on creation and on every
 * subsequent provisioning run. No managed role is a superuser, may create
 * databases, may create roles, may replicate, or may bypass row-level security.
 * The approved `LOGIN`/`NOLOGIN` and membership settings are preserved; these
 * attributes only strip privileges that no managed role should ever hold.
 */
export const ROLE_HARDENING_ATTRIBUTES =
  "NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS";

/**
 * Trigger functions whose default `PUBLIC EXECUTE` is revoked.
 *
 * `PUBLIC` holds `EXECUTE` on every new function, and a trigger function can
 * never be invoked directly (`0A000`), so the privilege is pure surface. It is
 * also not required for the trigger to fire: a trigger is invoked by the
 * system, and `EXECUTE` is checked when a routine is called *as a function*.
 *
 * The one case that does need `EXECUTE` is an ordinary function called from a
 * trigger body. None of these four calls anything, so revoking is safe today.
 * If one later grows a call to a helper, grant that helper to `ponte_app` —
 * never restore `PUBLIC`.
 */
export const TRIGGER_FUNCTIONS = [
  "touch_updated_at()",
  "deny_event_mutation()",
  "deny_route_decision_evidence_mutation()",
  "deny_external_identity_remap()",
  "deny_dek_wrapping_revision_mutation()",
] as const;

/**
 * Columns the application may UPDATE, per table.
 *
 * Every entry is derived from the SQL the application actually issues. Tables
 * absent from this map get no `UPDATE` at all — including `quotes` and
 * `memberships`, which the application only ever reads and inserts. Their two
 * row locks are carried by the SECURITY DEFINER functions
 * `ponte_lock_routing_membership` / `ponte_lock_routing_quote` (Phase 2C.3),
 * owned by `ponte_routing_lock`, so the application never needs UPDATE on
 * them; see `docs/PHASE2C3_ROUTING_LOCK_FUNCTIONS.md`.
 */
export const UPDATABLE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  invoices: ["status", "data", "reference", "funding_minor"],
  settlements: ["status", "actual_minor", "settled_at"],
  rate_limits: ["hits", "window_start"],
};

/**
 * Tables granted table-level `SELECT, INSERT` (and never `UPDATE`).
 *
 * Table-level `SELECT` is required, not a convenience: the application issues
 * `SELECT *` against `idempotency`, `quotes`, `payments`, `settlements` and
 * `payment_events`.
 */
export const APPEND_ONLY_TABLES = [
  "users",
  "memberships",
  "external_identities",
  "payments",
  "quotes",
  "payment_events",
  "idempotency",
] as const;

/** Tables granted `SELECT` only. */
export const READ_ONLY_TABLES = ["businesses"] as const;

/**
 * Every table the privilege matrix grants on. Phase 2 verifies each exists
 * before applying grants; a missing table is an explicit failure, never a skip.
 *
 * This is the union of the read-only list, the append-only list, the
 * updatable-column tables, and the specially-projected tables
 * (`invoices`, `rate_limits`, `route_decision_evidence`, `evidence_outbox`).
 */
export const EXPECTED_TABLES = [
  ...READ_ONLY_TABLES,
  ...APPEND_ONLY_TABLES,
  "invoices",
  "settlements",
  "rate_limits",
  "route_decision_evidence",
  "evidence_outbox",
  "dek_wrapping_revision",
] as const;

/**
 * The public-commitment projection of `route_decision_evidence`.
 *
 * Sensitive envelope and KMS columns are deliberately absent: the application
 * writes those on INSERT and must never read them back. `wrapped_dek` and the
 * KMS reference columns are only ever read by the private metadata query, which
 * runs on the administrative connection.
 */
export const EVIDENCE_READ_COLUMNS = [
  "id",
  "business_id",
  "invoice_id",
  "public_evidence_id",
  "evidence_schema_version",
  "chain_id",
  "registry_address",
  "sequence",
  "evidence_kind",
  "previous_payload_hash",
  "payload_hash",
  "kms_provider",
  "created_at",
] as const;

/**
 * Every column the application writes when inserting an evidence record.
 *
 * This list is the full envelope. `INSERT` on a sensitive column conveys no
 * read ability, so granting these does not widen the read projection above.
 */
export const EVIDENCE_INSERT_COLUMNS = [
  "id",
  "business_id",
  "invoice_id",
  "quote_id",
  "created_by_user_id",
  "routing_correlation_id",
  "public_evidence_id",
  "evidence_schema_version",
  "quote_schema_version",
  "chain_id",
  "registry_address",
  "sequence",
  "evidence_kind",
  "selected_route_code",
  "quote_snapshot_hash",
  "previous_payload_hash",
  "payload_hash",
  "envelope_version",
  "content_algorithm",
  "ciphertext",
  "nonce",
  "authentication_tag",
  "wrapped_dek",
  "kms_provider",
  "wrapped_dek_algorithm",
  "wrapped_dek_format",
  "kms_key_reference",
  "kms_key_version",
  "aad_version",
] as const;

/**
 * The outbox read projection: three columns.
 *
 * The eight confirmation columns (`transaction_hash`, `confirmed_at`,
 * `confirmed_block_number`, `confirmed_block_hash`, `attestor_address`,
 * `last_failure_class`, `last_failure_at`) and `attempt_count` are absent, so
 * the application cannot observe or forge confirmation state.
 */
export const OUTBOX_READ_COLUMNS = [
  "id",
  "evidence_record_id",
  "submission_state",
] as const;

/**
 * The outbox write projection: two columns.
 *
 * `submission_state` is omitted on purpose. Migration 007 supplies the
 * `'pending'` default, so the application never names the column and its
 * column-level `INSERT` grant makes `'submitted'` / `'confirmed'` unreachable.
 */
export const OUTBOX_INSERT_COLUMNS = ["id", "evidence_record_id"] as const;

/** `rate_limits` is small enough that every column is app-owned and app-read. */
export const RATE_LIMIT_COLUMNS = [
  "identity",
  "window_start",
  "hits",
] as const;

export type ProvisioningStep = {
  /** Stable identifier, safe to print in a CI log. */
  id: string;
  /** Statement text. Never contains a credential. */
  sql: string;
};

/** The two ordered provisioning phases. */
export type ProvisioningPhase = "phase1" | "phase2" | "all";

/**
 * Structural outcome of a provisioning run, used by tests and operators.
 *
 * Every field is read back from the catalogue after the run, so a caller never
 * has to trust that a statement had the effect it claimed. The `phase` field
 * records which phase produced the report.
 */
export type ProvisioningReport = {
  phase: ProvisioningPhase;
  serverVersionNum: number;
  roles: Record<
    string,
    {
      exists: boolean;
      canLogin: boolean;
      superuser: boolean;
      createdb: boolean;
      createrole: boolean;
      replication: boolean;
      bypassrls: boolean;
    }
  >;
  memberships: Record<string, { inheritOption: boolean; setOption: boolean; adminOption: boolean }>;
  /**
   * Phase 2C.3: the dedicated lock-owner role, read back from the catalogue.
   * Same shape as a single `roles` entry; `exists` is false only on a
   * database where Phase 1 has not run.
   */
  routingLock: {
    exists: boolean;
    canLogin: boolean;
    superuser: boolean;
    createdb: boolean;
    createrole: boolean;
    replication: boolean;
    bypassrls: boolean;
  };
  /**
   * Phase 2C.3: the lock owner's EFFECTIVE schema privileges on the app
   * schema, read with `has_schema_privilege` (direct or inherited). USAGE must
   * be true — the function bodies' `public.` references must resolve — and
   * CREATE must be false — the lock role must never create objects. Phase 2
   * verification fails on either deviation; the report re-reads it so a CI
   * gate can assert the approved state without trusting the step's exit
   * status alone.
   */
  routingLockSchema: {
    usage: boolean;
    create: boolean;
  };
  /**
   * Phase 2C.3: the two directions of the `ponte_routing_lock` membership
   * graph, read from `pg_auth_members`.
   *
   * - `membersOfRoutingLock`: roles that ARE members of `ponte_routing_lock`.
   *   Expected to be exactly `ponte_owner` with INHERIT FALSE, SET TRUE.
   * - `routingLockParents`: roles that `ponte_routing_lock` IS itself a
   *   member of. Expected to be empty — the lock role is a leaf and must not
   *   inherit anything.
   *
   * Any other entry is drift that Phase 1 must have failed on explicitly;
   * the report surfaces it so a CI gate can assert the exact expected set.
   */
  routingLockMemberships: {
    membersOfRoutingLock: {
      member: string;
      inheritOption: boolean;
      setOption: boolean;
      adminOption: boolean;
    }[];
    routingLockParents: string[];
  };
  /**
   * Phase 2C.3: the exact signature and security properties of the two lock
   * functions, read back from the catalogue. Every field is checked by the
   * Phase 2 verification step; the report re-reads it so a CI gate can assert
   * the approved state without trusting the step's exit status alone.
   */
  lockFunctions: {
    name: string;
    args: string;
    result: string;
    owner: string;
    securityDefiner: boolean;
    searchPath: string | null;
    /** True when PUBLIC still holds EXECUTE — must always be false. */
    publicExecute: boolean;
    /** True when `ponte_app` holds EXECUTE — must always be true. */
    appExecute: boolean;
  }[];
  /**
   * Phase 2D.2.3: the two rewrap roles, read back from `pg_roles`. The
   * `inherit` field records the exact `rolinherit` attribute: `ponte_dek_rewrap`
   * is expected to be `true` (the PostgreSQL default — its creation statement
   * adds no NOINHERIT option); `ponte_rewrap_operator` is expected to be
   * `false` (LOGIN NOINHERIT).
   */
  rewrapRoles: Record<
    string,
    {
      exists: boolean;
      canLogin: boolean;
      inherit: boolean;
      superuser: boolean;
      createdb: boolean;
      createrole: boolean;
      replication: boolean;
      bypassrls: boolean;
    }
  >;
  /**
   * Phase 2D.2.3: the two directions of the rewrap membership graph, read
   * from `pg_auth_members` for both privileged roles. Every list is expected
   * to be empty — both roles are leaves with no members and no parent
   * memberships, and the check is option-independent.
   */
  rewrapMemberships: {
    membersOfDekRewrap: string[];
    dekRewrapParents: string[];
    membersOfRewrapOperator: string[];
    rewrapOperatorParents: string[];
  };
  /**
   * Phase 2D.2.3: the exact signature and security properties of the four
   * DEK-wrapping functions, read back from the catalogue, including
   * volatility and the operator EXECUTE surface.
   */
  rewrapFunctions: {
    name: string;
    args: string;
    result: string;
    owner: string;
    securityDefiner: boolean;
    searchPath: string | null;
    volatile: string;
    /** True when PUBLIC still holds EXECUTE — must always be false. */
    publicExecute: boolean;
    /** True when `ponte_rewrap_operator` holds EXECUTE. */
    operatorExecute: boolean;
    /** True when `ponte_app` holds EXECUTE — must always be false. */
    appExecute: boolean;
  }[];
  databaseAcl: string | null;
  appUpdateColumns: Record<string, string[]>;
  appReadOnlyTables: string[];
  /** Columns the application may INSERT on `evidence_outbox` (exactly two). */
  appInsertDeniedColumns: string[];
  /**
   * Direct object privileges held by `ponte_app_login` in the application
   * schema — tables, sequences and functions, read from the catalogue ACLs.
   *
   * This must always be empty. `ponte_app_login` inherits every privilege it
   * needs from the `ponte_app` group (`INHERIT TRUE`); it holds no independent
   * object grants. A non-empty list is drift that Phase 2 failed to repair, or
   * a grant made directly to the login role, and the provisioning gate must
   * treat it as a failure rather than pass silently. Inherited privileges are
   * not stored in the object ACLs, so they never appear here.
   */
  appLoginDirectPrivileges: {
    objectType: string;
    objectName: string;
    privilegeType: string;
  }[];
  triggerFunctionPublicExecute: Record<string, boolean>;
  stepsApplied: string[];
};

/**
 * Raised when Phase 2 runs against a database where expected objects are
 * missing. The message lists every missing table and function so the operator
 * knows exactly what is absent; Phase 2 never silently skips a missing object.
 */
export class ProvisioningObjectsMissingError extends Error {
  constructor(
    readonly missingTables: string[],
    readonly missingFunctions: string[],
  ) {
    const parts: string[] = [];
    if (missingTables.length)
      parts.push(`tables: ${missingTables.join(", ")}`);
    if (missingFunctions.length)
      parts.push(`functions: ${missingFunctions.join(", ")}`);
    super(
      `Phase 2 object-privilege provisioning refused: expected objects are missing (${parts.join(
        "; ",
      )}). Run db:migrate before Phase 2.`,
    );
    this.name = "ProvisioningObjectsMissingError";
  }
}

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** `DO` block that creates the role only when it is absent. */
export function createRoleStatement(
  role: string,
  attributes: string,
): ProvisioningStep {
  return {
    id: `create-role:${role}`,
    sql: `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
    CREATE ROLE ${role} ${attributes};
  END IF;
END $$;`,
  };
}

export type ProvisioningOptions = {
  /** Grants `CREATE ON DATABASE`, needed only by the scratch-schema suite. */
  allowScratchSchemaCreates: boolean;
  database: string;
};

/**
 * Phase 1 plan — the pre-migration bootstrap.
 *
 * Ordering is load-bearing: the version guard runs first (the membership
 * `GRANT ... WITH INHERIT/SET` is PostgreSQL 16+ syntax and must not be parsed
 * on an older server). None of these statements reference application tables
 * or functions, so Phase 1 is valid on a fresh, empty database.
 */
export function provisioningPlanPhase1(
  options: ProvisioningOptions,
): ProvisioningStep[] {
  const { allowScratchSchemaCreates, database } = options;

  const steps: ProvisioningStep[] = [];

  // (1) Version guard. `GRANT ... WITH INHERIT/SET` needs PostgreSQL 16+.
  steps.push({
    id: "guard:server-version",
    sql: `
DO $$ BEGIN
  IF current_setting('server_version_num')::int < 160000 THEN
    RAISE EXCEPTION
      'PostgreSQL 16+ required: GRANT ... WITH INHERIT/SET (found %)',
      current_setting('server_version');
  END IF;
END $$;`,
  });

  // (2) Roles. `CREATE ROLE` is not idempotent, so each is guarded. Every
  //     role is created with the hardening attributes so a fresh role is
  //     never a superuser or otherwise privileged.
  steps.push(createRoleStatement(OWNER_ROLE, `NOLOGIN ${ROLE_HARDENING_ATTRIBUTES}`));
  steps.push(createRoleStatement(APP_ROLE, `NOLOGIN ${ROLE_HARDENING_ATTRIBUTES}`));
  steps.push(
    createRoleStatement(
      MIGRATOR_ROLE,
      `LOGIN NOINHERIT ${ROLE_HARDENING_ATTRIBUTES}`,
    ),
  );
  steps.push(
    createRoleStatement(APP_LOGIN_ROLE, `LOGIN ${ROLE_HARDENING_ATTRIBUTES}`),
  );

  // (3) Correct existing role attributes. A guarded `CREATE ROLE` never
  //     repairs a role created by an earlier run with different attributes,
  //     so every run re-asserts both the LOGIN setting and the hardening
  //     attributes to repair drift.
  steps.push({
    id: "alter-role:owner",
    sql: `ALTER ROLE ${OWNER_ROLE} NOLOGIN ${ROLE_HARDENING_ATTRIBUTES};`,
  });
  steps.push({
    id: "alter-role:app",
    sql: `ALTER ROLE ${APP_ROLE} NOLOGIN ${ROLE_HARDENING_ATTRIBUTES};`,
  });
  steps.push({
    id: "alter-role:migrator",
    sql: `ALTER ROLE ${MIGRATOR_ROLE} LOGIN NOINHERIT ${ROLE_HARDENING_ATTRIBUTES};`,
  });
  steps.push({
    id: "alter-role:app-login",
    sql: `ALTER ROLE ${APP_LOGIN_ROLE} LOGIN ${ROLE_HARDENING_ATTRIBUTES};`,
  });
  // Defence in depth: an earlier design attached a session-level default
  // elevation to the migrator. Elevation must be transaction-local only.
  steps.push({
    id: "alter-role:migrator-reset-role",
    sql: `ALTER ROLE ${MIGRATOR_ROLE} RESET ROLE;`,
  });

  // (3b) Phase 2C.3: the dedicated lock-owner role. Created NOLOGIN and
  //      hardened like every other managed role.
  steps.push(
    createRoleStatement(
      ROUTING_LOCK_ROLE,
      `NOLOGIN ${ROLE_HARDENING_ATTRIBUTES}`,
    ),
  );

  // (3c) Phase 2C.3: existing-role reconciliation. Unlike the other managed
  //      roles — whose attribute drift is repaired in place — an existing
  //      `ponte_routing_lock` is never silently altered, dropped, or
  //      recreated. A role with LOGIN or any superuser-class attribute, an
  //      unexpected member, or a parent membership is a security-relevant
  //      drift that must fail explicitly so an operator reconciles it by
  //      hand. The expected `ponte_owner` membership is not checked here:
  //      its options are re-stated by the grant below, which corrects drift
  //      without failing.
  steps.push({
    id: "reconcile-role:routing-lock",
    sql: `
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROUTING_LOCK_ROLE}') THEN
    IF EXISTS (
      SELECT 1 FROM pg_roles r
      WHERE r.rolname = '${ROUTING_LOCK_ROLE}'
        AND (r.rolcanlogin OR r.rolsuper OR r.rolcreatedb
             OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
    ) THEN
      RAISE EXCEPTION
        'ponte_routing_lock exists with dangerous attributes (LOGIN/superuser/CREATEDB/CREATEROLE/REPLICATION/BYPASSRLS); reconcile the role manually';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_auth_members am
      WHERE am.roleid = '${ROUTING_LOCK_ROLE}'::regrole
        AND am.member <> '${OWNER_ROLE}'::regrole
    ) THEN
      RAISE EXCEPTION
        'ponte_routing_lock has unexpected members; reconcile the role manually';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_auth_members am
      WHERE am.member = '${ROUTING_LOCK_ROLE}'::regrole
    ) THEN
      RAISE EXCEPTION
        'ponte_routing_lock must be a leaf role with no parent memberships; reconcile the role manually';
    END IF;
  END IF;
END $$;`,
  });

  // (3d) Defence in depth: never leave a session-level role on the lock
  //      owner either.
  steps.push({
    id: "alter-role:routing-lock-reset-role",
    sql: `ALTER ROLE ${ROUTING_LOCK_ROLE} RESET ROLE;`,
  });

  // (3e) Phase 2D.2.3: the two rewrap roles. `ponte_dek_rewrap` is created
  //      NOLOGIN with the hardening attributes; its `rolinherit` attribute
  //      is the PostgreSQL default (`true`) and is deliberately NOT set to
  //      NOINHERIT — the role is NOLOGIN and a leaf, so the attribute has no
  //      privilege-inheritance consequence. `ponte_rewrap_operator` is
  //      created LOGIN NOINHERIT: NOINHERIT is the intended default
  //      inheritance setting for memberships in which the operator is the
  //      member (defence in depth against a future parent membership).
  steps.push(
    createRoleStatement(
      DEK_REWRAP_ROLE,
      `NOLOGIN ${ROLE_HARDENING_ATTRIBUTES}`,
    ),
  );
  steps.push(
    createRoleStatement(
      REWRAP_OPERATOR_ROLE,
      `LOGIN NOINHERIT ${ROLE_HARDENING_ATTRIBUTES}`,
    ),
  );

  // (3f) Phase 2D.2.3: existing-role reconciliation for both rewrap roles,
  //      on the same fail-explicit pattern as `ponte_routing_lock`: an
  //      existing role is never silently altered, dropped, or recreated.
  //      Dangerous attributes, an unexpected member, or a parent membership
  //      are security-relevant drift that must fail explicitly. The operator
  //      additionally fails when `rolinherit` is enabled: NOINHERIT is a
  //      load-bearing attribute for a LOGIN identity. The `ponte_dek_rewrap`
  //      INHERIT attribute is NOT checked here: `true` (the PostgreSQL
  //      default) is the approved value and is read back by the Phase 2
  //      verification step. Neither role receives any membership.
  steps.push({
    id: "reconcile-role:dek-rewrap",
    sql: `
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${DEK_REWRAP_ROLE}') THEN
    IF EXISTS (
      SELECT 1 FROM pg_roles r
      WHERE r.rolname = '${DEK_REWRAP_ROLE}'
        AND (r.rolcanlogin OR r.rolsuper OR r.rolcreatedb
             OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
    ) THEN
      RAISE EXCEPTION
        'ponte_dek_rewrap exists with dangerous attributes (LOGIN/superuser/CREATEDB/CREATEROLE/REPLICATION/BYPASSRLS); reconcile the role manually';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_auth_members am
      WHERE am.roleid = '${DEK_REWRAP_ROLE}'::regrole
    ) THEN
      RAISE EXCEPTION
        'ponte_dek_rewrap has unexpected members; reconcile the role manually';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_auth_members am
      WHERE am.member = '${DEK_REWRAP_ROLE}'::regrole
    ) THEN
      RAISE EXCEPTION
        'ponte_dek_rewrap must be a leaf role with no parent memberships; reconcile the role manually';
    END IF;
  END IF;
END $$;`,
  });

  steps.push({
    id: "reconcile-role:rewrap-operator",
    sql: `
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${REWRAP_OPERATOR_ROLE}') THEN
    -- NOINHERIT is load-bearing for a LOGIN identity: without it the
    -- operator would inherit the privileges of any parent role it is
    -- (incorrectly) granted membership in.
    IF EXISTS (
      SELECT 1 FROM pg_roles r
      WHERE r.rolname = '${REWRAP_OPERATOR_ROLE}'
        AND r.rolinherit
    ) THEN
      RAISE EXCEPTION
        'ponte_rewrap_operator exists with INHERIT enabled; reconcile the role manually';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_roles r
      WHERE r.rolname = '${REWRAP_OPERATOR_ROLE}'
        AND (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole
             OR r.rolreplication OR r.rolbypassrls)
    ) THEN
      RAISE EXCEPTION
        'ponte_rewrap_operator exists with dangerous attributes (superuser/CREATEDB/CREATEROLE/REPLICATION/BYPASSRLS); reconcile the role manually';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_roles r
      WHERE r.rolname = '${REWRAP_OPERATOR_ROLE}'
        AND r.rolcanlogin
    ) THEN
      RAISE EXCEPTION
        'ponte_rewrap_operator must be a LOGIN role; reconcile the role manually';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_auth_members am
      WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole
    ) THEN
      RAISE EXCEPTION
        'ponte_rewrap_operator has unexpected members; reconcile the role manually';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_auth_members am
      WHERE am.member = '${REWRAP_OPERATOR_ROLE}'::regrole
    ) THEN
      RAISE EXCEPTION
        'ponte_rewrap_operator must be a leaf role with no parent memberships; reconcile the role manually';
    END IF;
  END IF;
END $$;`,
  });

  // (3g) Defence in depth: never leave a session-level role on either
  //      rewrap role.
  steps.push({
    id: "alter-role:dek-rewrap-reset-role",
    sql: `ALTER ROLE ${DEK_REWRAP_ROLE} RESET ROLE;`,
  });
  steps.push({
    id: "alter-role:rewrap-operator-reset-role",
    sql: `ALTER ROLE ${REWRAP_OPERATOR_ROLE} RESET ROLE;`,
  });

  // (4) Membership options, stated on every run. A bare `GRANT` leaves stored
  //     options untouched, and an explicit `GRANT` *corrects* drifted ones.
  steps.push({
    id: "membership:app-login",
    sql: `GRANT ${APP_ROLE} TO ${APP_LOGIN_ROLE} WITH INHERIT TRUE, SET FALSE;`,
  });
  steps.push({
    id: "membership:migrator",
    sql: `GRANT ${OWNER_ROLE} TO ${MIGRATOR_ROLE} WITH INHERIT FALSE, SET TRUE;`,
  });
  // Phase 2C.3: `ponte_owner` is a member of the lock-owner role. This is an
  // explicitly accepted role relationship under the trusted-migrator
  // decision, retained as part of the approved provisioning contract. It is
  // not required by migration 008's ownership transfer — that transfer runs
  // as the bootstrap superuser. INHERIT FALSE keeps the owner's privileges
  // out of the lock role; SET TRUE is part of the approved membership
  // options and is asserted exactly by the Phase 2 verification step.
  steps.push({
    id: "membership:routing-lock",
    sql: `GRANT ${ROUTING_LOCK_ROLE} TO ${OWNER_ROLE} WITH INHERIT FALSE, SET TRUE;`,
  });

  // (5) Database ACL. `REVOKE ALL` first so that a database which still grants
  //     PUBLIC is closed, then grant CONNECT explicitly.
  steps.push({
    id: "database:revoke-public",
    sql: `REVOKE ALL ON DATABASE ${quoteIdent(database)} FROM PUBLIC;`,
  });
  steps.push({
    id: "database:grant-app-login",
    sql: `GRANT CONNECT ON DATABASE ${quoteIdent(database)} TO ${APP_LOGIN_ROLE};`,
  });
  steps.push({
    id: "database:grant-migrator",
    sql: `GRANT CONNECT ON DATABASE ${quoteIdent(database)} TO ${MIGRATOR_ROLE};`,
  });
  // The rewrap operator is the separate worker's LOGIN database identity. It
  // needs database CONNECT to establish its own connection; it holds no
  // table-level privileges (the SECURITY DEFINER functions are its entire
  // table-access surface).
  steps.push({
    id: "database:grant-rewrap-operator",
    sql: `GRANT CONNECT ON DATABASE ${quoteIdent(database)} TO ${REWRAP_OPERATOR_ROLE};`,
  });

  // (6) Owner schema privileges. `ponte_owner` owns the objects; it is NOLOGIN
  //     and reaches the database only through `ponte_migrator`.
  steps.push({
    id: "schema:owner",
    sql: `GRANT USAGE, CREATE ON SCHEMA ${PONTE_SCHEMA} TO ${OWNER_ROLE};`,
  });

  // (7) Scratch-schema capability. `scripts/test-migrations.ts` creates four
  //     temporary schemas, which needs `CREATE` on the *database*. Production
  //     omits this: no migration creates a schema.
  if (allowScratchSchemaCreates) {
    steps.push({
      id: "database:owner-create",
      sql: `GRANT CREATE ON DATABASE ${quoteIdent(database)} TO ${OWNER_ROLE};`,
    });
  } else {
    steps.push({
      id: "database:owner-create-absent",
      sql: `REVOKE CREATE ON DATABASE ${quoteIdent(database)} FROM ${OWNER_ROLE};`,
    });
  }

  // (8) Default-function hardening. This is a *default-privileges* setting: it
  //     stops the *next* function created by `ponte_owner` from regaining
  //     PUBLIC EXECUTE. It names no existing function, so it is valid before
  //     migrations create any. `FOR ROLE` names the target explicitly rather
  //     than relying on which role happens to be current.
  steps.push({
    id: "default-privileges:revoke-public-execute",
    sql: `ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER_ROLE}
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;`,
  });

  return steps;
}

/**
 * Phase 2 plan — the post-migration object privileges.
 *
 * Ordering is load-bearing: the drift `REVOKE`s run before the grants.
 * `GRANT` is additive; without the revokes a database provisioned by an earlier,
 * broader design keeps every extra privilege. The trigger-function revokes run
 * after the drift revokes, and target `PUBLIC` rather than `ponte_app`.
 * Revoking `ALL` from the owner would remove the owner's own `EXECUTE` and
 * break trigger firing.
 *
 * The caller must run `verifyExpectedObjects` before applying this plan; the
 * plan itself assumes the objects exist.
 */
export function provisioningPlanPhase2(
  options: ProvisioningOptions,
): ProvisioningStep[] {
  const { database } = options;
  const app = APP_ROLE;

  const steps: ProvisioningStep[] = [];

  // (1) Drift repair. `GRANT` is additive, so an earlier design's table-level
  //     `UPDATE` would survive every grant below. Revoke everything from the
  //     application first, then re-apply exactly the approved matrix.
  //     `ponte_owner` is never touched: it owns these objects and must keep its
  //     own privileges, or its `BEFORE UPDATE` triggers stop firing.
  //
  //     Both application identities are revoked, but for different reasons.
  //     `ponte_app` is the group that holds every approved object grant, so its
  //     drift must be cleared before re-applying the matrix. `ponte_app_login`
  //     holds no object grants of its own: it inherits all of them from
  //     `ponte_app` via `INHERIT TRUE`. Any privilege stored directly on
  //     `ponte_app_login` is therefore drift — a grant that bypasses the group
  //     and the approved matrix — and must be removed too. `REVOKE` only
  //     removes privileges stored directly on the named role; it does not
  //     touch privileges inherited through role membership, so the login role's
  //     inherited access from `ponte_app` is unaffected.
  steps.push({
    id: "drift:tables",
    sql: `REVOKE ALL ON ALL TABLES IN SCHEMA ${PONTE_SCHEMA} FROM ${app};`,
  });
  steps.push({
    id: "drift:sequences",
    sql: `REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${PONTE_SCHEMA} FROM ${app};`,
  });
  steps.push({
    id: "drift:functions",
    sql: `REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${PONTE_SCHEMA} FROM ${app};`,
  });
  steps.push({
    id: "drift:app-login:tables",
    sql: `REVOKE ALL ON ALL TABLES IN SCHEMA ${PONTE_SCHEMA} FROM ${APP_LOGIN_ROLE};`,
  });
  steps.push({
    id: "drift:app-login:sequences",
    sql: `REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${PONTE_SCHEMA} FROM ${APP_LOGIN_ROLE};`,
  });
  steps.push({
    id: "drift:app-login:functions",
    sql: `REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${PONTE_SCHEMA} FROM ${APP_LOGIN_ROLE};`,
  });

  // (2) Application schema reachability.
  steps.push({
    id: "schema:app",
    sql: `GRANT USAGE ON SCHEMA ${PONTE_SCHEMA} TO ${app};`,
  });

  // (3) Read-only table.
  for (const table of READ_ONLY_TABLES) {
    steps.push({
      id: `read-only:${table}`,
      sql: `GRANT SELECT ON ${PONTE_SCHEMA}.${table} TO ${app};`,
    });
  }

  // (4) Append-only tables: SELECT + INSERT, never UPDATE.
  for (const table of APPEND_ONLY_TABLES) {
    steps.push({
      id: `append-only:${table}`,
      sql: `GRANT SELECT, INSERT ON ${PONTE_SCHEMA}.${table} TO ${app};`,
    });
  }

  // (5) invoices: append plus four mutable columns. `INSERT` is granted at
  //     table level; only `UPDATE` is column-scoped. Splitting `INSERT` into
  //     its six written columns would also break `RETURNING`, which needs
  //     `SELECT` on the returned columns (already held) and would make the
  //     grant brittle as the writer evolves.
  steps.push({
    id: "invoices:select-insert",
    sql: `GRANT SELECT, INSERT ON ${PONTE_SCHEMA}.invoices TO ${app};`,
  });

  // (6) Column-scoped UPDATE for every table that has one.
  for (const [table, columns] of Object.entries(UPDATABLE_COLUMNS)) {
    // `invoices` already received SELECT+INSERT above.
    if (table !== "invoices") {
      steps.push({
        id: `${table}:select-insert`,
        sql: `GRANT SELECT, INSERT ON ${PONTE_SCHEMA}.${table} TO ${app};`,
      });
    }
    steps.push({
      id: `${table}:update-columns`,
      sql: `GRANT UPDATE (${columns.join(", ")}) ON ${PONTE_SCHEMA}.${table} TO ${app};`,
    });
  }

  // `invoices` needs its UPDATE separately because it is not in the loop's
  // "select-insert only" branch above.
  steps.push({
    id: "invoices:update-columns",
    sql: `GRANT UPDATE (${UPDATABLE_COLUMNS.invoices.join(", ")}) ON ${PONTE_SCHEMA}.invoices TO ${app};`,
  });

  // (7) rate_limits: column-scoped SELECT and INSERT as well. All three
  //     columns are app-owned, so this is narrow by construction rather than
  //     by omission.
  steps.push({
    id: "rate_limits:select-columns",
    sql: `GRANT SELECT (${RATE_LIMIT_COLUMNS.join(", ")}) ON ${PONTE_SCHEMA}.rate_limits TO ${app};`,
  });
  steps.push({
    id: "rate_limits:insert-columns",
    sql: `GRANT INSERT (${RATE_LIMIT_COLUMNS.join(", ")}) ON ${PONTE_SCHEMA}.rate_limits TO ${app};`,
  });

  // (8) route_decision_evidence: narrow read projection, full write envelope.
  steps.push({
    id: "route_decision_evidence:select-columns",
    sql: `GRANT SELECT (${EVIDENCE_READ_COLUMNS.join(", ")})
  ON ${PONTE_SCHEMA}.route_decision_evidence TO ${app};`,
  });
  steps.push({
    id: "route_decision_evidence:insert-columns",
    sql: `GRANT INSERT (${EVIDENCE_INSERT_COLUMNS.join(", ")})
  ON ${PONTE_SCHEMA}.route_decision_evidence TO ${app};`,
  });

  // (9) evidence_outbox: three read, two write, never update.
  steps.push({
    id: "evidence_outbox:select-columns",
    sql: `GRANT SELECT (${OUTBOX_READ_COLUMNS.join(", ")})
  ON ${PONTE_SCHEMA}.evidence_outbox TO ${app};`,
  });
  steps.push({
    id: "evidence_outbox:insert-columns",
    sql: `GRANT INSERT (${OUTBOX_INSERT_COLUMNS.join(", ")})
  ON ${PONTE_SCHEMA}.evidence_outbox TO ${app};`,
  });

  // (10) Existing trigger functions: remove the unused PUBLIC surface.
  for (const fn of TRIGGER_FUNCTIONS) {
    steps.push({
      id: `trigger-function:${fn}`,
      sql: `REVOKE EXECUTE ON FUNCTION ${PONTE_SCHEMA}.${fn} FROM PUBLIC;`,
    });
  }

  // (11) Phase 2C.3: restore the allowlisted EXECUTE on the two SECURITY
  //     DEFINER lock functions. The drift revocations above removed every
  //     function privilege from the application, including any grant on the
  //     lock functions, so the approved call surface is re-applied here —
  //     exactly these two functions, to the `ponte_app` group only.
  for (const fn of ROUTING_LOCK_FUNCTIONS) {
    steps.push({
      id: `lock-function:${fn.name}`,
      sql: `GRANT EXECUTE ON FUNCTION ${PONTE_SCHEMA}.${fn.name}(${fn.args}) TO ${app};`,
    });
  }

  // (11b) Phase 2D.2.3: re-assert the rewrap grant surface on every run.
  //      Migration 009 grants these once; re-applying them here is the same
  //      drift-repair discipline as the lock-function grants above: the
  //      approved call surface is exactly the operator's EXECUTE on the three
  //      public worker functions and the owner's sidecar/evidence-column
  //      privileges. The internal validator receives no runtime grant, and
  //      neither application identity receives any EXECUTE on these
  //      functions.
  for (const name of REWRAP_OPERATOR_FUNCTIONS) {
    const fn = DEK_WRAPPING_FUNCTIONS.find((f) => f.name === name)!;
    steps.push({
      id: `rewrap-function:${name}`,
      sql: `GRANT EXECUTE ON FUNCTION ${PONTE_SCHEMA}.${fn.name}(${fn.args}) TO ${REWRAP_OPERATOR_ROLE};`,
    });
  }
  steps.push({
    id: "dek_wrapping_revision:rewrap-owner",
    sql: `GRANT SELECT, INSERT ON ${PONTE_SCHEMA}.dek_wrapping_revision TO ${DEK_REWRAP_ROLE};`,
  });
  steps.push({
    id: "route_decision_evidence:rewrap-owner-columns",
    sql: `GRANT SELECT (
      id, business_id, invoice_id, quote_id, public_evidence_id,
      evidence_schema_version, chain_id, registry_address,
      wrapped_dek, kms_provider, kms_key_reference, kms_key_version,
      wrapped_dek_algorithm, wrapped_dek_format
    ) ON ${PONTE_SCHEMA}.route_decision_evidence TO ${DEK_REWRAP_ROLE};`,
  });

  // (12) Phase 2C.3: exact-signature and security-property verification.
  //     The grants above assume the migration created the functions with the
  //     approved shape; this step proves it from the catalogue and fails
  //     explicitly on any deviation — a name-only check would miss a wrong
  //     signature, a lost SECURITY DEFINER, a wrong owner, or a drifted
  //     search_path. The `proconfig` must equal the approved security
  //     configuration exactly (not merely contain the search_path entry),
  //     and the membership is checked in both directions with its options
  //     asserted exactly (INHERIT FALSE, SET TRUE, ADMIN FALSE).
  const lockVerification = ROUTING_LOCK_FUNCTIONS.map(
    (fn) => `
      SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args,
             pg_get_function_result(p.oid) AS result,
             p.proowner::regrole::text AS owner, p.prosecdef, p.proconfig,
             has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
             has_function_privilege('${APP_ROLE}', p.oid, 'EXECUTE') AS app_exec
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = '${PONTE_SCHEMA}' AND p.proname = '${fn.name}'`,
  ).join("\n    UNION ALL\n");
  steps.push({
    id: "verify:routing-lock-functions",
    sql: `
DO $$
DECLARE
  rec record;
  expected_owner text := '${ROUTING_LOCK_ROLE}';
  expected_path text := '${ROUTING_LOCK_SEARCH_PATH}';
  found int := 0;
BEGIN
  FOR rec IN
    ${lockVerification}
  LOOP
    found := found + 1;
    IF rec.args <> '${ROUTING_LOCK_MEMBERSHIP_ARGS}' AND
       rec.args <> '${ROUTING_LOCK_QUOTE_ARGS}' THEN
      RAISE EXCEPTION 'lock function % has unexpected identity arguments: %',
        rec.proname, rec.args;
    END IF;
    IF rec.result <> '${ROUTING_LOCK_MEMBERSHIP_RESULT}' AND
       rec.result <> '${ROUTING_LOCK_QUOTE_RESULT}' THEN
      RAISE EXCEPTION 'lock function % has unexpected return type: %',
        rec.proname, rec.result;
    END IF;
    IF rec.owner <> expected_owner THEN
      RAISE EXCEPTION 'lock function % is owned by %, expected %',
        rec.proname, rec.owner, expected_owner;
    END IF;
    IF NOT rec.prosecdef THEN
      RAISE EXCEPTION 'lock function % is not SECURITY DEFINER', rec.proname;
    END IF;
    -- The approved security configuration is EXACTLY the pinned search_path
    -- entry — not merely containing it. Any extra or missing SET entry is a
    -- drift that must fail explicitly.
    IF NOT (rec.proconfig IS NOT NULL AND rec.proconfig = ARRAY[expected_path]::text[]) THEN
      RAISE EXCEPTION 'lock function % has an unexpected security configuration: %, expected exactly [%]',
        rec.proname, rec.proconfig, ARRAY[expected_path];
    END IF;
    IF rec.public_exec THEN
      RAISE EXCEPTION 'lock function % still grants PUBLIC EXECUTE', rec.proname;
    END IF;
    IF NOT rec.app_exec THEN
      RAISE EXCEPTION 'lock function % does not grant EXECUTE to ${APP_ROLE}', rec.proname;
    END IF;
  END LOOP;
  IF found <> 2 THEN
    RAISE EXCEPTION 'expected 2 routing lock functions, found %', found;
  END IF;

  -- Membership, both directions, with the member options asserted EXACTLY:
  -- ponte_owner in ponte_routing_lock must be INHERIT FALSE, SET TRUE,
  -- ADMIN FALSE.
  IF EXISTS (
    SELECT 1 FROM pg_auth_members am
    WHERE am.roleid = '${ROUTING_LOCK_ROLE}'::regrole
      AND am.member <> '${OWNER_ROLE}'::regrole
  ) THEN
    RAISE EXCEPTION 'ponte_routing_lock has unexpected members';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_auth_members am
    WHERE am.roleid = '${ROUTING_LOCK_ROLE}'::regrole
      AND am.member = '${OWNER_ROLE}'::regrole
      AND am.inherit_option = FALSE
      AND am.set_option = TRUE
      AND am.admin_option = FALSE
  ) THEN
    RAISE EXCEPTION 'ponte_owner membership of ponte_routing_lock must be exactly INHERIT FALSE, SET TRUE, ADMIN FALSE';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members am
    WHERE am.member = '${ROUTING_LOCK_ROLE}'::regrole
  ) THEN
    RAISE EXCEPTION 'ponte_routing_lock must be a leaf role with no parent memberships';
  END IF;

  -- The lock owner's effective schema privileges: USAGE on the schema is
  -- required (the function bodies' public. references must resolve), CREATE
  -- is forbidden (the lock role must never be able to create objects).
  IF NOT has_schema_privilege('${ROUTING_LOCK_ROLE}', '${PONTE_SCHEMA}', 'USAGE') THEN
    RAISE EXCEPTION 'ponte_routing_lock must have USAGE on schema ${PONTE_SCHEMA}';
  END IF;
  IF has_schema_privilege('${ROUTING_LOCK_ROLE}', '${PONTE_SCHEMA}', 'CREATE') THEN
    RAISE EXCEPTION 'ponte_routing_lock must not have CREATE on schema ${PONTE_SCHEMA}';
  END IF;
END $$;`,
  });

  // (12b) Phase 2D.2.3: exact ACL, role-attribute, membership and reachability
  //      verification for the four DEK-wrapping functions and the two rewrap
  //      roles. The ACL check is a bidirectional `EXCEPT ALL` multiset
  //      comparison against the exact seven expected tuples (owner EXECUTE on
  //      all four; operator EXECUTE on the three public worker functions),
  //      with every `aclexplode` expression explicitly aliased so an
  //      unexpected tuple reaches the intended RAISE. The grantor of every
  //      entry is `ponte_dek_rewrap` after the migration's ownership
  //      transfer (`aclnewowner()` rewrites it on every entry). The role
  //      checks verify the exact attributes, the exact direct memberships,
  //      and the separate inherited-privilege and SET ROLE reachability
  //      closures from `ponte_app_login` and `ponte_app`.
  steps.push({
    id: "verify:dek-wrapping-acl-and-roles",
    sql: `
DO $$
DECLARE
  v_v_fn oid;
  v_r_fn oid;
  v_h_fn oid;
  v_a_fn oid;
  rec record;
BEGIN
  -- (A) Resolve the four exact signatures and the two roles.
  --     to_regprocedure (not to_regproc) resolves a signature-qualified
  --     name; to_regproc takes a bare function name and returns NULL when the
  --     argument list is included.
  SELECT to_regprocedure('${PONTE_SCHEMA}.ponte_validate_dek_wrapping_chain(uuid)')::oid INTO v_v_fn;
  SELECT to_regprocedure('${PONTE_SCHEMA}.ponte_get_active_dek_wrapping(uuid)')::oid INTO v_r_fn;
  SELECT to_regprocedure('${PONTE_SCHEMA}.ponte_get_dek_wrapping_history(uuid)')::oid INTO v_h_fn;
  SELECT to_regprocedure('${PONTE_SCHEMA}.ponte_append_dek_wrapping_revision(
    uuid, uuid, bytea, smallint, bytea, bytea, text, text, text, text, text, text)')::oid INTO v_a_fn;
  IF v_v_fn IS NULL OR v_r_fn IS NULL OR v_h_fn IS NULL OR v_a_fn IS NULL THEN
    RAISE EXCEPTION 'one or more DEK wrapping functions are missing or have the wrong signature';
  END IF;
  IF to_regrole('${DEK_REWRAP_ROLE}') IS NULL
     OR to_regrole('${REWRAP_OPERATOR_ROLE}') IS NULL THEN
    RAISE EXCEPTION 'one or both rewrap roles are missing';
  END IF;

  -- (B) Exact signature and overload uniqueness.
  IF (SELECT COUNT(*) FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = '${PONTE_SCHEMA}'
         AND p.proname = 'ponte_validate_dek_wrapping_chain') <> 1 THEN
    RAISE EXCEPTION 'ponte_validate_dek_wrapping_chain has an unexpected number of overloads';
  END IF;
  IF (SELECT COUNT(*) FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = '${PONTE_SCHEMA}'
         AND p.proname = 'ponte_get_active_dek_wrapping') <> 1 THEN
    RAISE EXCEPTION 'ponte_get_active_dek_wrapping has an unexpected number of overloads';
  END IF;
  IF (SELECT COUNT(*) FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = '${PONTE_SCHEMA}'
         AND p.proname = 'ponte_get_dek_wrapping_history') <> 1 THEN
    RAISE EXCEPTION 'ponte_get_dek_wrapping_history has an unexpected number of overloads';
  END IF;
  IF (SELECT COUNT(*) FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = '${PONTE_SCHEMA}'
         AND p.proname = 'ponte_append_dek_wrapping_revision') <> 1 THEN
    RAISE EXCEPTION 'ponte_append_dek_wrapping_revision has an unexpected number of overloads';
  END IF;

  -- (C) Per-row ACL checks on the expanded ACL of each function.
  FOR rec IN
    SELECT p.proname AS fn,
           acl.grantor,
           acl.grantee,
           acl.privilege_type,
           acl.is_grantable
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace,
      LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
     WHERE n.nspname = '${PONTE_SCHEMA}'
       AND p.oid = ANY(ARRAY[v_v_fn, v_r_fn, v_h_fn, v_a_fn])
  LOOP
    IF rec.privilege_type <> 'EXECUTE' THEN
      RAISE EXCEPTION 'unexpected privilege % on DEK wrapping function %',
        rec.privilege_type, rec.fn;
    END IF;
    IF rec.is_grantable THEN
      RAISE EXCEPTION 'unexpected grant option on DEK wrapping function %', rec.fn;
    END IF;
    IF rec.grantee = 0 THEN
      RAISE EXCEPTION 'PUBLIC still holds EXECUTE on DEK wrapping function %', rec.fn;
    END IF;
    IF rec.grantee IN (to_regrole('${APP_ROLE}'), to_regrole('${APP_LOGIN_ROLE}')) THEN
      RAISE EXCEPTION 'application role holds EXECUTE on DEK wrapping function %', rec.fn;
    END IF;
    IF rec.grantor <> to_regrole('${DEK_REWRAP_ROLE}') THEN
      RAISE EXCEPTION 'unexpected grantor % on DEK wrapping function %',
        rec.grantor, rec.fn;
    END IF;
    IF rec.fn = 'ponte_validate_dek_wrapping_chain'
       AND rec.grantee <> to_regrole('${DEK_REWRAP_ROLE}') THEN
      RAISE EXCEPTION 'the internal validator has an unexpected grantee';
    END IF;
    IF rec.fn <> 'ponte_validate_dek_wrapping_chain'
       AND rec.grantee NOT IN (to_regrole('${DEK_REWRAP_ROLE}'),
                               to_regrole('${REWRAP_OPERATOR_ROLE}')) THEN
      RAISE EXCEPTION 'unexpected grantee on DEK wrapping function %', rec.fn;
    END IF;
  END LOOP;

  -- (D) The three per-function operator-grant checks: the operator holds
  --     EXECUTE on exactly the three public worker functions, and the
  --     internal validator has NO operator grant.
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace,
     LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
    WHERE n.nspname = '${PONTE_SCHEMA}'
      AND p.proname = 'ponte_get_active_dek_wrapping'
      AND acl.grantee = to_regrole('${REWRAP_OPERATOR_ROLE}')
      AND acl.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'ponte_rewrap_operator lacks EXECUTE on ponte_get_active_dek_wrapping';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace,
     LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
    WHERE n.nspname = '${PONTE_SCHEMA}'
      AND p.proname = 'ponte_get_dek_wrapping_history'
      AND acl.grantee = to_regrole('${REWRAP_OPERATOR_ROLE}')
      AND acl.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'ponte_rewrap_operator lacks EXECUTE on ponte_get_dek_wrapping_history';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace,
     LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
    WHERE n.nspname = '${PONTE_SCHEMA}'
      AND p.proname = 'ponte_append_dek_wrapping_revision'
      AND acl.grantee = to_regrole('${REWRAP_OPERATOR_ROLE}')
      AND acl.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'ponte_rewrap_operator lacks EXECUTE on ponte_append_dek_wrapping_revision';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace,
     LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
    WHERE n.nspname = '${PONTE_SCHEMA}'
      AND p.proname = 'ponte_validate_dek_wrapping_chain'
      AND acl.grantee = to_regrole('${REWRAP_OPERATOR_ROLE}')
  ) THEN
    RAISE EXCEPTION 'the internal validator must not grant the operator';
  END IF;

  -- (E) Exact seven-row ACL multiset comparison, bidirectional EXCEPT ALL.
  --     Direction 1: expected EXCEPT ALL actual -> missing rows.
  FOR rec IN
    SELECT * FROM (VALUES
      ('ponte_validate_dek_wrapping_chain'::text,
       '${DEK_REWRAP_ROLE}'::text, '${DEK_REWRAP_ROLE}'::text,
       'EXECUTE'::text, false::boolean),
      ('ponte_get_active_dek_wrapping'::text,
       '${DEK_REWRAP_ROLE}'::text, '${DEK_REWRAP_ROLE}'::text,
       'EXECUTE'::text, false::boolean),
      ('ponte_get_active_dek_wrapping'::text,
       '${DEK_REWRAP_ROLE}'::text, '${REWRAP_OPERATOR_ROLE}'::text,
       'EXECUTE'::text, false::boolean),
      ('ponte_get_dek_wrapping_history'::text,
       '${DEK_REWRAP_ROLE}'::text, '${DEK_REWRAP_ROLE}'::text,
       'EXECUTE'::text, false::boolean),
      ('ponte_get_dek_wrapping_history'::text,
       '${DEK_REWRAP_ROLE}'::text, '${REWRAP_OPERATOR_ROLE}'::text,
       'EXECUTE'::text, false::boolean),
      ('ponte_append_dek_wrapping_revision'::text,
       '${DEK_REWRAP_ROLE}'::text, '${DEK_REWRAP_ROLE}'::text,
       'EXECUTE'::text, false::boolean),
      ('ponte_append_dek_wrapping_revision'::text,
       '${DEK_REWRAP_ROLE}'::text, '${REWRAP_OPERATOR_ROLE}'::text,
       'EXECUTE'::text, false::boolean)
    ) AS expected(fn, grantor, grantee, priv, grantable)
    EXCEPT ALL
    SELECT p.proname,
           COALESCE(acl.grantor::regrole::text, 'oid:' || acl.grantor::text),
           CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                ELSE COALESCE(acl.grantee::regrole::text,
                              'oid:' || acl.grantee::text)
           END,
           acl.privilege_type,
           acl.is_grantable
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace,
      LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
     WHERE n.nspname = '${PONTE_SCHEMA}'
       AND p.oid = ANY(ARRAY[v_v_fn, v_r_fn, v_h_fn, v_a_fn])
  LOOP
    RAISE EXCEPTION
      'missing ACL row: function=% grantor=% grantee=% privilege=% grantable=%',
      rec.fn, rec.grantor, rec.grantee, rec.priv, rec.grantable;
  END LOOP;

  -- Direction 2: actual EXCEPT ALL expected -> unexpected rows. Every
  -- expression is explicitly aliased to the handler's field names.
  FOR rec IN
    SELECT p.proname AS fn,
           COALESCE(acl.grantor::regrole::text,
                    'oid:' || acl.grantor::text) AS grantor,
           CASE WHEN acl.grantee = 0 THEN 'PUBLIC'
                ELSE COALESCE(acl.grantee::regrole::text,
                              'oid:' || acl.grantee::text)
           END AS grantee,
           acl.privilege_type AS priv,
           acl.is_grantable AS grantable
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace,
      LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
     WHERE n.nspname = '${PONTE_SCHEMA}'
       AND p.oid = ANY(ARRAY[v_v_fn, v_r_fn, v_h_fn, v_a_fn])
    EXCEPT ALL
    SELECT *
      FROM (VALUES
        ('ponte_validate_dek_wrapping_chain'::text,
         '${DEK_REWRAP_ROLE}'::text, '${DEK_REWRAP_ROLE}'::text,
         'EXECUTE'::text, false::boolean),
        ('ponte_get_active_dek_wrapping'::text,
         '${DEK_REWRAP_ROLE}'::text, '${DEK_REWRAP_ROLE}'::text,
         'EXECUTE'::text, false::boolean),
        ('ponte_get_active_dek_wrapping'::text,
         '${DEK_REWRAP_ROLE}'::text, '${REWRAP_OPERATOR_ROLE}'::text,
         'EXECUTE'::text, false::boolean),
        ('ponte_get_dek_wrapping_history'::text,
         '${DEK_REWRAP_ROLE}'::text, '${DEK_REWRAP_ROLE}'::text,
         'EXECUTE'::text, false::boolean),
        ('ponte_get_dek_wrapping_history'::text,
         '${DEK_REWRAP_ROLE}'::text, '${REWRAP_OPERATOR_ROLE}'::text,
         'EXECUTE'::text, false::boolean),
        ('ponte_append_dek_wrapping_revision'::text,
         '${DEK_REWRAP_ROLE}'::text, '${DEK_REWRAP_ROLE}'::text,
         'EXECUTE'::text, false::boolean),
        ('ponte_append_dek_wrapping_revision'::text,
         '${DEK_REWRAP_ROLE}'::text, '${REWRAP_OPERATOR_ROLE}'::text,
         'EXECUTE'::text, false::boolean)
      ) AS expected(fn, grantor, grantee, priv, grantable)
  LOOP
    RAISE EXCEPTION
      'unexpected ACL row: function=% grantor=% grantee=% privilege=% grantable=%',
      rec.fn, rec.grantor, rec.grantee, rec.priv, rec.grantable;
  END LOOP;

  -- (F) Function catalogue properties: owner, SECURITY DEFINER, exact
  --     search_path and volatility.
  FOR rec IN
    SELECT p.proname AS fn,
           p.proowner::regrole::text AS owner,
           p.prosecdef,
           p.proconfig,
           p.provolatile
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = '${PONTE_SCHEMA}'
       AND p.oid = ANY(ARRAY[v_v_fn, v_r_fn, v_h_fn, v_a_fn])
  LOOP
    IF rec.owner <> '${DEK_REWRAP_ROLE}' THEN
      RAISE EXCEPTION 'DEK wrapping function % is owned by %, expected ${DEK_REWRAP_ROLE}',
        rec.fn, rec.owner;
    END IF;
    IF NOT rec.prosecdef THEN
      RAISE EXCEPTION 'DEK wrapping function % is not SECURITY DEFINER', rec.fn;
    END IF;
    IF NOT (rec.proconfig IS NOT NULL
            AND rec.proconfig = ARRAY['${DEK_WRAPPING_SEARCH_PATH}']::text[]) THEN
      RAISE EXCEPTION
        'DEK wrapping function % has an unexpected security configuration: %, expected exactly [%]',
        rec.fn, rec.proconfig, ARRAY['${DEK_WRAPPING_SEARCH_PATH}'];
    END IF;
    IF rec.fn = 'ponte_validate_dek_wrapping_chain' AND rec.provolatile <> 's' THEN
      RAISE EXCEPTION 'ponte_validate_dek_wrapping_chain must be STABLE';
    END IF;
    IF rec.fn = 'ponte_get_active_dek_wrapping' AND rec.provolatile <> 's' THEN
      RAISE EXCEPTION 'ponte_get_active_dek_wrapping must be STABLE';
    END IF;
    IF rec.fn = 'ponte_get_dek_wrapping_history' AND rec.provolatile <> 's' THEN
      RAISE EXCEPTION 'ponte_get_dek_wrapping_history must be STABLE';
    END IF;
    IF rec.fn = 'ponte_append_dek_wrapping_revision' AND rec.provolatile <> 'v' THEN
      RAISE EXCEPTION 'ponte_append_dek_wrapping_revision must be VOLATILE';
    END IF;
  END LOOP;

  -- (G) Role attributes, read back exactly.
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles r
    WHERE r.rolname = '${DEK_REWRAP_ROLE}'
      AND NOT r.rolcanlogin
      AND r.rolinherit
      AND NOT r.rolsuper AND NOT r.rolcreatedb
      AND NOT r.rolcreaterole AND NOT r.rolreplication AND NOT r.rolbypassrls) THEN
    RAISE EXCEPTION 'ponte_dek_rewrap has drifted role attributes';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles r
    WHERE r.rolname = '${REWRAP_OPERATOR_ROLE}'
      AND r.rolcanlogin
      AND NOT r.rolinherit
      AND NOT r.rolsuper AND NOT r.rolcreatedb
      AND NOT r.rolcreaterole AND NOT r.rolreplication AND NOT r.rolbypassrls) THEN
    RAISE EXCEPTION 'ponte_rewrap_operator has drifted role attributes';
  END IF;

  -- (H) Exact direct memberships. The two privileged roles are leaves in
  --     both directions, option-independent. ponte_app_login has exactly
  --     one membership (ponte_app) with INHERIT TRUE, SET FALSE, ADMIN
  --     FALSE; ponte_app has no parent memberships.
  IF EXISTS (
    SELECT 1 FROM pg_auth_members am
    WHERE am.roleid = '${DEK_REWRAP_ROLE}'::regrole) THEN
    RAISE EXCEPTION 'ponte_dek_rewrap has unexpected members';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members am
    WHERE am.member = '${DEK_REWRAP_ROLE}'::regrole) THEN
    RAISE EXCEPTION 'ponte_dek_rewrap must be a leaf role with no parent memberships';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members am
    WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole) THEN
    RAISE EXCEPTION 'ponte_rewrap_operator has unexpected members';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members am
    WHERE am.member = '${REWRAP_OPERATOR_ROLE}'::regrole) THEN
    RAISE EXCEPTION 'ponte_rewrap_operator must be a leaf role with no parent memberships';
  END IF;
  IF (SELECT COUNT(*) FROM pg_auth_members am
       WHERE am.member = '${APP_LOGIN_ROLE}'::regrole) <> 1 THEN
    RAISE EXCEPTION 'ponte_app_login must have exactly one membership';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_auth_members am
    WHERE am.member = '${APP_LOGIN_ROLE}'::regrole
      AND am.roleid = '${APP_ROLE}'::regrole
      AND am.inherit_option = TRUE
      AND am.set_option = FALSE
      AND am.admin_option = FALSE) THEN
    RAISE EXCEPTION
      'ponte_app_login membership of ponte_app must be exactly INHERIT TRUE, SET FALSE, ADMIN FALSE';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members am
    WHERE am.member = '${APP_ROLE}'::regrole) THEN
    RAISE EXCEPTION 'ponte_app must be a leaf role with no parent memberships';
  END IF;

  -- (I) Separate recursive reachability closures. Inherited privileges use
  --     inherit_option = true on the initial and every recursive edge; SET
  --     ROLE reachability uses set_option = true on every edge. Neither
  --     privileged role may be reachable from the application identities
  --     through either closure.
  IF EXISTS (
    WITH RECURSIVE inh(roleid) AS (
      SELECT am.roleid FROM pg_auth_members am
       WHERE am.member = '${APP_LOGIN_ROLE}'::regrole AND am.inherit_option
      UNION
      SELECT am.roleid FROM pg_auth_members am
        JOIN inh i ON am.member = i.roleid
       WHERE am.inherit_option
    )
    SELECT 1 FROM inh
     WHERE roleid IN ('${DEK_REWRAP_ROLE}'::regrole,
                      '${REWRAP_OPERATOR_ROLE}'::regrole)
  ) THEN
    RAISE EXCEPTION 'a privileged rewrap role is reachable through the application inheritance graph';
  END IF;
  IF EXISTS (
    WITH RECURSIVE inh(roleid) AS (
      SELECT am.roleid FROM pg_auth_members am
       WHERE am.member = '${APP_ROLE}'::regrole AND am.inherit_option
      UNION
      SELECT am.roleid FROM pg_auth_members am
        JOIN inh i ON am.member = i.roleid
       WHERE am.inherit_option
    )
    SELECT 1 FROM inh
     WHERE roleid IN ('${DEK_REWRAP_ROLE}'::regrole,
                      '${REWRAP_OPERATOR_ROLE}'::regrole)
  ) THEN
    RAISE EXCEPTION 'a privileged rewrap role is reachable through the ponte_app inheritance graph';
  END IF;
  IF EXISTS (
    WITH RECURSIVE setr(roleid) AS (
      SELECT am.roleid FROM pg_auth_members am
       WHERE am.member = '${APP_LOGIN_ROLE}'::regrole AND am.set_option
      UNION
      SELECT am.roleid FROM pg_auth_members am
        JOIN setr i ON am.member = i.roleid
       WHERE am.set_option
    )
    SELECT 1 FROM setr
     WHERE roleid IN ('${DEK_REWRAP_ROLE}'::regrole,
                      '${REWRAP_OPERATOR_ROLE}'::regrole)
  ) THEN
    RAISE EXCEPTION 'a privileged rewrap role is SET ROLE reachable from ponte_app_login';
  END IF;
  IF EXISTS (
    WITH RECURSIVE setr(roleid) AS (
      SELECT am.roleid FROM pg_auth_members am
       WHERE am.member = '${APP_ROLE}'::regrole AND am.set_option
      UNION
      SELECT am.roleid FROM pg_auth_members am
        JOIN setr i ON am.member = i.roleid
       WHERE am.set_option
    )
    SELECT 1 FROM setr
     WHERE roleid IN ('${DEK_REWRAP_ROLE}'::regrole,
                      '${REWRAP_OPERATOR_ROLE}'::regrole)
  ) THEN
    RAISE EXCEPTION 'a privileged rewrap role is SET ROLE reachable from ponte_app';
  END IF;
END $$;`,
  });

  // `database` is unused in Phase 2 but kept in the signature so both phases
  // share one options type.
  void database;

  return steps;
}

/**
 * Verifies that every expected table and trigger function exists.
 *
 * Returns the lists of missing objects. Phase 2 applies this **before** its
 * grant plan and throws `ProvisioningObjectsMissingError` if either list is
 * non-empty — a missing object is an explicit failure, never a silent skip.
 *
 * Runs as the bootstrap superuser (no `SET ROLE`): `to_regclass` /
 * `to_regproc` are catalogue lookups that do not depend on the caller's
 * privileges on the objects themselves.
 */
export async function verifyExpectedObjects(
  client: { query: (sql: string) => Promise<{ rows: unknown[] }> },
): Promise<{ missingTables: string[]; missingFunctions: string[] }> {
  const missingTables: string[] = [];
  const missingFunctions: string[] = [];

  for (const table of EXPECTED_TABLES) {
    const result = (await client.query(
      `SELECT to_regclass('${PONTE_SCHEMA}.${table}') AS rel`,
    )) as { rows: { rel: string | null }[] };
    if (!result.rows[0]?.rel) missingTables.push(table);
  }

  // Trigger functions are matched by name via `pg_proc`, not `to_regproc`:
  // `to_regproc('public.fn()')` is signature-strict and returns null even for
  // an existing no-argument trigger function, which would falsely report a
  // present function as missing. The `proname || '()'` comparison is the same
  // one `readProvisioningReport` uses, so existence is checked consistently.
  const present = new Set(
    ((
      await client.query(
        `SELECT p.proname
           FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = '${PONTE_SCHEMA}'
            AND (p.proname || '()') = ANY(${arrayLiteral([...TRIGGER_FUNCTIONS])})`,
      )
    ) as { rows: { proname: string }[] }).rows.map((row) => row.proname),
  );
  for (const fn of TRIGGER_FUNCTIONS) {
    if (!present.has(fn.replace("()", ""))) missingFunctions.push(fn);
  }

  // Phase 2C.3: the two SECURITY DEFINER lock functions are matched by exact
  // signature (identity arguments and return type), not by name. A function
  // with the right name but the wrong signature would pass a name-only check
  // and then fail the call site; reporting it as missing here is the
  // explicit, early failure the two-phase design promises.
  const lockFunctions = ((
    await client.query(
      `SELECT p.proname,
              pg_get_function_identity_arguments(p.oid) AS args,
              pg_get_function_result(p.oid) AS result
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = '${PONTE_SCHEMA}'
          AND p.proname = ANY(${arrayLiteral([
            ...ROUTING_LOCK_FUNCTIONS.map((fn) => fn.name),
          ])})`,
    )
  ) as { rows: { proname: string; args: string; result: string }[] }).rows;
  for (const expected of ROUTING_LOCK_FUNCTIONS) {
    const found = lockFunctions.find((row) => row.proname === expected.name);
    if (
      !found ||
      found.args !== expected.args ||
      found.result !== expected.result
    ) {
      missingFunctions.push(
        `${expected.name}(${expected.args}) returns ${expected.result}`,
      );
    }
  }

  // Phase 2D.2.3: the four SECURITY DEFINER DEK-wrapping functions are matched
  // by exact signature (identity arguments and return type), not by name, on
  // the same principle as the lock functions above.
  const dekWrappingFunctions = ((
    await client.query(
      `SELECT p.proname,
              pg_get_function_identity_arguments(p.oid) AS args,
              pg_get_function_result(p.oid) AS result
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = '${PONTE_SCHEMA}'
          AND p.proname = ANY(${arrayLiteral([
            ...DEK_WRAPPING_FUNCTIONS.map((fn) => fn.name),
          ])})`,
    )
  ) as { rows: { proname: string; args: string; result: string }[] }).rows;
  for (const expected of DEK_WRAPPING_FUNCTIONS) {
    const found = dekWrappingFunctions.find(
      (row) => row.proname === expected.name,
    );
    if (
      !found ||
      found.args !== expected.args ||
      found.result !== expected.result
    ) {
      missingFunctions.push(
        `${expected.name}(${expected.args}) returns ${expected.result}`,
      );
    }
  }

  return { missingTables, missingFunctions };
}

type Queryable = { query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }> };

/**
 * Applies the Phase 1 plan on an already-connected client.
 *
 * Runs as the bootstrap superuser. There is deliberately no `SET ROLE` here:
 * `ALTER DEFAULT PRIVILEGES FOR ROLE ponte_owner` names its target, and the
 * role/ACL statements must run as the superuser.
 *
 * Every statement is applied in its own implicit transaction. Provisioning is
 * a catalogue-only operation, so partial application is recoverable by simply
 * running it again — which is the property that makes idempotency worth
 * having.
 */
export async function applyProvisioningPhase1(
  client: Queryable,
  options: ProvisioningOptions,
): Promise<ProvisioningReport> {
  const steps = provisioningPlanPhase1(options);
  const stepsApplied: string[] = [];
  for (const step of steps) {
    await client.query(step.sql);
    stepsApplied.push(step.id);
  }
  return readProvisioningReport(client, { stepsApplied, phase: "phase1" });
}

/**
 * Applies the Phase 2 plan on an already-connected client.
 *
 * First verifies every expected table and trigger function exists, failing
 * explicitly (`ProvisioningObjectsMissingError`) if any are absent. Then
 * applies the drift revocations and the approved privilege matrix. Runs as the
 * bootstrap superuser; the drift revokes must *not* execute as the object
 * owner.
 */
export async function applyProvisioningPhase2(
  client: Queryable,
  options: ProvisioningOptions,
): Promise<ProvisioningReport> {
  const { missingTables, missingFunctions } = await verifyExpectedObjects(
    client,
  );
  if (missingTables.length || missingFunctions.length) {
    throw new ProvisioningObjectsMissingError(
      missingTables,
      missingFunctions,
    );
  }

  const steps = provisioningPlanPhase2(options);
  const stepsApplied: string[] = [];
  for (const step of steps) {
    await client.query(step.sql);
    stepsApplied.push(step.id);
  }
  return readProvisioningReport(client, { stepsApplied, phase: "phase2" });
}

/**
 * Reads the resulting state back from the catalogue.
 *
 * Nothing here trusts that a statement had its intended effect: each field is
 * an independent query, which is what makes the report useful as a CI gate.
 */
export async function readProvisioningReport(
  client: Queryable,
  options: { stepsApplied: string[]; phase: ProvisioningPhase },
): Promise<ProvisioningReport> {
  const version = (await client.query(
    "SELECT current_setting('server_version_num')::int AS n",
  )) as { rows: { n: number }[] };

  const roles = (await client.query(
    `SELECT rolname, rolcanlogin, rolinherit, rolsuper, rolcreatedb,
            rolcreaterole, rolreplication, rolbypassrls
       FROM pg_roles
      WHERE rolname = ANY(${arrayLiteral([
        OWNER_ROLE,
        APP_ROLE,
        MIGRATOR_ROLE,
        APP_LOGIN_ROLE,
        ROUTING_LOCK_ROLE,
        DEK_REWRAP_ROLE,
        REWRAP_OPERATOR_ROLE,
      ])})`,
  )) as {
    rows: {
      rolname: string;
      rolcanlogin: boolean;
      rolinherit: boolean;
      rolsuper: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      rolreplication: boolean;
      rolbypassrls: boolean;
    }[];
  };

  const memberships = (await client.query(
    `SELECT m.rolname AS member, g.rolname AS granted,
            am.inherit_option, am.set_option, am.admin_option
       FROM pg_auth_members am
       JOIN pg_roles m ON m.oid = am.member
       JOIN pg_roles g ON g.oid = am.roleid
      WHERE (m.rolname = '${APP_LOGIN_ROLE}' AND g.rolname = '${APP_ROLE}')
         OR (m.rolname = '${MIGRATOR_ROLE}' AND g.rolname = '${OWNER_ROLE}')
         OR (m.rolname = '${OWNER_ROLE}' AND g.rolname = '${ROUTING_LOCK_ROLE}')
      ORDER BY member, granted`,
  )) as {
    rows: {
      member: string;
      granted: string;
      inherit_option: boolean;
      set_option: boolean;
      admin_option: boolean;
    }[];
  };

  const acl = (await client.query(
    `SELECT datacl::text AS datacl FROM pg_database WHERE datname = current_database()`,
  )) as { rows: { datacl: string | null }[] };

  /**
   * Phase 2C.3: the two directions of the `ponte_routing_lock` membership
   * graph, read from `pg_auth_members` directly.
   *
   * - members of the lock role (expected: exactly `ponte_owner`, INHERIT
   *   FALSE, SET TRUE)
   * - roles the lock role is itself a member of (expected: none — it is a
   *   leaf and inherits nothing)
   */
  const routingLockMembers = (await client.query(
    `SELECT m.rolname AS member, am.inherit_option, am.set_option, am.admin_option
       FROM pg_auth_members am
       JOIN pg_roles m ON m.oid = am.member
       JOIN pg_roles g ON g.oid = am.roleid
      WHERE g.rolname = '${ROUTING_LOCK_ROLE}'
      ORDER BY m.rolname`,
  )) as {
    rows: {
      member: string;
      inherit_option: boolean;
      set_option: boolean;
      admin_option: boolean;
    }[];
  };
  const routingLockParents = (await client.query(
    `SELECT r.rolname AS parent
       FROM pg_auth_members am
       JOIN pg_roles r ON r.oid = am.roleid
      WHERE am.member = '${ROUTING_LOCK_ROLE}'::regrole
      ORDER BY r.rolname`,
  )) as { rows: { parent: string }[] };

  /**
   * Phase 2C.3: the lock owner's effective schema privileges (direct or
   * inherited) on the app schema.
   */
  const routingLockSchema = (await client.query(
    `SELECT has_schema_privilege('${ROUTING_LOCK_ROLE}', '${PONTE_SCHEMA}', 'USAGE') AS usage,
            has_schema_privilege('${ROUTING_LOCK_ROLE}', '${PONTE_SCHEMA}', 'CREATE') AS create`,
  )) as { rows: { usage: boolean; create: boolean }[] };

  /**
   * Phase 2C.3: the exact signature and security properties of the two lock
   * functions, read back from the catalogue. `proconfig` is the function's
   * `SET` list; `pg_get_function_identity_arguments` / `pg_get_function_result`
   * give the canonical signature text the verification step compares against.
   */
  const lockFunctions = (await client.query(
    `SELECT p.proname,
            pg_get_function_identity_arguments(p.oid) AS args,
            pg_get_function_result(p.oid) AS result,
            p.proowner::regrole::text AS owner,
            p.prosecdef,
            p.proconfig,
            has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
            has_function_privilege('${APP_ROLE}', p.oid, 'EXECUTE') AS app_exec
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = '${PONTE_SCHEMA}'
        AND p.proname = ANY(${arrayLiteral([
          ...ROUTING_LOCK_FUNCTIONS.map((fn) => fn.name),
        ])})
      ORDER BY p.proname`,
  )) as {
    rows: {
      proname: string;
      args: string;
      result: string;
      owner: string;
      prosecdef: boolean;
      proconfig: string[] | null;
      public_exec: boolean;
      app_exec: boolean;
    }[];
  };

  /**
   * Phase 2D.2.3: the two directions of the rewrap membership graph, read
   * from `pg_auth_members` for both privileged roles. Both directions of
   * both roles are expected to be empty.
   */
  const rewrapMembersOfDekRewrap = (await client.query(
    `SELECT m.rolname AS member
       FROM pg_auth_members am
       JOIN pg_roles m ON m.oid = am.member
      WHERE am.roleid = '${DEK_REWRAP_ROLE}'::regrole
      ORDER BY m.rolname`,
  )) as { rows: { member: string }[] };
  const rewrapDekRewrapParents = (await client.query(
    `SELECT r.rolname AS parent
       FROM pg_auth_members am
       JOIN pg_roles r ON r.oid = am.roleid
      WHERE am.member = '${DEK_REWRAP_ROLE}'::regrole
      ORDER BY r.rolname`,
  )) as { rows: { parent: string }[] };
  const rewrapMembersOfOperator = (await client.query(
    `SELECT m.rolname AS member
       FROM pg_auth_members am
       JOIN pg_roles m ON m.oid = am.member
      WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole
      ORDER BY m.rolname`,
  )) as { rows: { member: string }[] };
  const rewrapOperatorParents = (await client.query(
    `SELECT r.rolname AS parent
       FROM pg_auth_members am
       JOIN pg_roles r ON r.oid = am.roleid
      WHERE am.member = '${REWRAP_OPERATOR_ROLE}'::regrole
      ORDER BY r.rolname`,
  )) as { rows: { parent: string }[] };

  /**
   * Phase 2D.2.3: the exact signature and security properties of the four
   * DEK-wrapping functions, read back from the catalogue, including
   * volatility and the operator/app EXECUTE surface.
   */
  const rewrapFunctions = (await client.query(
    `SELECT p.proname,
            pg_get_function_identity_arguments(p.oid) AS args,
            pg_get_function_result(p.oid) AS result,
            p.proowner::regrole::text AS owner,
            p.prosecdef,
            p.proconfig,
            p.provolatile,
            has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
            has_function_privilege('${REWRAP_OPERATOR_ROLE}', p.oid, 'EXECUTE') AS operator_exec,
            has_function_privilege('${APP_ROLE}', p.oid, 'EXECUTE') AS app_exec
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = '${PONTE_SCHEMA}'
        AND p.proname = ANY(${arrayLiteral([
          ...DEK_WRAPPING_FUNCTIONS.map((fn) => fn.name),
        ])})
      ORDER BY p.proname`,
  )) as {
    rows: {
      proname: string;
      args: string;
      result: string;
      owner: string;
      prosecdef: boolean;
      proconfig: string[] | null;
      provolatile: string;
      public_exec: boolean;
      operator_exec: boolean;
      app_exec: boolean;
    }[];
  };

  const appUpdate = (await client.query(
    `SELECT table_name, column_name
       FROM information_schema.column_privileges
      WHERE grantee = '${APP_ROLE}'
        AND privilege_type = 'UPDATE'
        AND table_schema = '${PONTE_SCHEMA}'
      ORDER BY table_name, column_name`,
  )) as { rows: { table_name: string; column_name: string }[] };

  const insertDenied = (await client.query(
    `SELECT table_name, column_name
       FROM information_schema.column_privileges
      WHERE grantee = '${APP_ROLE}'
        AND privilege_type = 'INSERT'
        AND table_schema = '${PONTE_SCHEMA}'
        AND table_name = 'evidence_outbox'
      ORDER BY column_name`,
  )) as { rows: { table_name: string; column_name: string }[] };

  const publicExecute = (await client.query(
    `SELECT p.proname, has_function_privilege('public', p.oid, 'EXECUTE') AS can
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = '${PONTE_SCHEMA}'
        AND (p.proname || '()') = ANY(${arrayLiteral([...TRIGGER_FUNCTIONS])})`,
  )) as { rows: { proname: string; can: boolean }[] };

  /**
   * Direct object privileges held by `ponte_app_login`, read from the
   * catalogue ACLs via `aclexplode`.
   *
   * `aclexplode` returns only privileges stored directly on the object's ACL.
   * Inherited privileges (resolved through role membership at check time) are
   * not stored there, so they never appear — which is exactly the property
   * needed: the login role's inherited access from `ponte_app` is invisible,
   * and only an independent direct grant is reported as drift. `information_schema`
   * would work for tables and sequences, but it has no function-privilege view,
   * and `has_function_privilege` would falsely report inherited EXECUTE, so the
   * ACL is read directly for all three object types. `aclexplode(NULL)` yields a
   * single all-NULL row, filtered out by `grantee IS NOT NULL`.
   */
  const appLoginDirect = (await client.query(
    `SELECT object_type, object_name, privilege_type
       FROM (
             SELECT 'table' AS object_type, c.relname AS object_name, a.privilege_type
               FROM pg_class c
               JOIN pg_namespace n ON n.oid = c.relnamespace
               JOIN aclexplode(c.relacl) a ON a.grantee IS NOT NULL
               JOIN pg_roles r ON r.oid = a.grantee
              WHERE n.nspname = '${PONTE_SCHEMA}'
                AND r.rolname = '${APP_LOGIN_ROLE}'
                AND c.relkind IN ('r','v','p','m','f')
             UNION ALL
             SELECT 'sequence', c.relname, a.privilege_type
               FROM pg_class c
               JOIN pg_namespace n ON n.oid = c.relnamespace
               JOIN aclexplode(c.relacl) a ON a.grantee IS NOT NULL
               JOIN pg_roles r ON r.oid = a.grantee
              WHERE n.nspname = '${PONTE_SCHEMA}'
                AND r.rolname = '${APP_LOGIN_ROLE}'
                AND c.relkind = 'S'
             UNION ALL
             SELECT 'function', p.proname || '()', a.privilege_type
               FROM pg_proc p
               JOIN pg_namespace n ON n.oid = p.pronamespace
               JOIN aclexplode(p.proacl) a ON a.grantee IS NOT NULL
               JOIN pg_roles r ON r.oid = a.grantee
              WHERE n.nspname = '${PONTE_SCHEMA}'
                AND r.rolname = '${APP_LOGIN_ROLE}'
          ) sub
       ORDER BY object_type, object_name, privilege_type`,
  )) as {
    rows: { object_type: string; object_name: string; privilege_type: string }[];
  };

  const appUpdateColumns: Record<string, string[]> = {};
  for (const row of appUpdate.rows) {
    (appUpdateColumns[row.table_name] ??= []).push(row.column_name);
  }

  return {
    phase: options.phase,
    serverVersionNum: version.rows[0].n,
    roles: Object.fromEntries(
      [OWNER_ROLE, APP_ROLE, MIGRATOR_ROLE, APP_LOGIN_ROLE].map((name) => {
        const found = roles.rows.find((row) => row.rolname === name);
        return [
          name,
          {
            exists: Boolean(found),
            canLogin: found?.rolcanlogin ?? false,
            superuser: found?.rolsuper ?? false,
            createdb: found?.rolcreatedb ?? false,
            createrole: found?.rolcreaterole ?? false,
            replication: found?.rolreplication ?? false,
            bypassrls: found?.rolbypassrls ?? false,
          },
        ];
      }),
    ),
    memberships: Object.fromEntries(
      memberships.rows.map((row) => [
        `${row.member}<-${row.granted}`,
        {
          inheritOption: row.inherit_option,
          setOption: row.set_option,
          adminOption: row.admin_option,
        },
      ]),
    ),
    routingLock: (() => {
      const found = roles.rows.find((row) => row.rolname === ROUTING_LOCK_ROLE);
      return {
        exists: Boolean(found),
        canLogin: found?.rolcanlogin ?? false,
        superuser: found?.rolsuper ?? false,
        createdb: found?.rolcreatedb ?? false,
        createrole: found?.rolcreaterole ?? false,
        replication: found?.rolreplication ?? false,
        bypassrls: found?.rolbypassrls ?? false,
      };
    })(),
    routingLockSchema: {
      usage: routingLockSchema.rows[0]?.usage ?? false,
      create: routingLockSchema.rows[0]?.create ?? false,
    },
    routingLockMemberships: {
      membersOfRoutingLock: routingLockMembers.rows.map((row) => ({
        member: row.member,
        inheritOption: row.inherit_option,
        setOption: row.set_option,
        adminOption: row.admin_option,
      })),
      routingLockParents: routingLockParents.rows.map((row) => row.parent),
    },
    lockFunctions: lockFunctions.rows.map((row) => ({
      name: row.proname,
      args: row.args,
      result: row.result,
      owner: row.owner,
      securityDefiner: row.prosecdef,
      searchPath:
        row.proconfig?.find((entry) => entry.startsWith("search_path=")) ??
        null,
      publicExecute: row.public_exec,
      appExecute: row.app_exec,
    })),
    rewrapRoles: Object.fromEntries(
      [DEK_REWRAP_ROLE, REWRAP_OPERATOR_ROLE].map((name) => {
        const found = roles.rows.find((row) => row.rolname === name);
        return [
          name,
          {
            exists: Boolean(found),
            canLogin: found?.rolcanlogin ?? false,
            inherit: found?.rolinherit ?? false,
            superuser: found?.rolsuper ?? false,
            createdb: found?.rolcreatedb ?? false,
            createrole: found?.rolcreaterole ?? false,
            replication: found?.rolreplication ?? false,
            bypassrls: found?.rolbypassrls ?? false,
          },
        ];
      }),
    ),
    rewrapMemberships: {
      membersOfDekRewrap: rewrapMembersOfDekRewrap.rows.map(
        (row) => row.member,
      ),
      dekRewrapParents: rewrapDekRewrapParents.rows.map((row) => row.parent),
      membersOfRewrapOperator: rewrapMembersOfOperator.rows.map(
        (row) => row.member,
      ),
      rewrapOperatorParents: rewrapOperatorParents.rows.map(
        (row) => row.parent,
      ),
    },
    rewrapFunctions: rewrapFunctions.rows.map((row) => ({
      name: row.proname,
      args: row.args,
      result: row.result,
      owner: row.owner,
      securityDefiner: row.prosecdef,
      searchPath:
        row.proconfig?.find((entry) => entry.startsWith("search_path=")) ??
        null,
      volatile: row.provolatile,
      publicExecute: row.public_exec,
      operatorExecute: row.operator_exec,
      appExecute: row.app_exec,
    })),
    databaseAcl: acl.rows[0]?.datacl ?? null,
    appUpdateColumns,
    appReadOnlyTables: [...READ_ONLY_TABLES],
    appInsertDeniedColumns: insertDenied.rows.map((row) => row.column_name),
    appLoginDirectPrivileges: appLoginDirect.rows.map((row) => ({
      objectType: row.object_type,
      objectName: row.object_name,
      privilegeType: row.privilege_type,
    })),
    triggerFunctionPublicExecute: Object.fromEntries(
      publicExecute.rows.map((row) => [row.proname, row.can]),
    ),
    stepsApplied: options.stepsApplied,
  };
}

/** Render a JS string array as a PostgreSQL array literal. */
function arrayLiteral(values: readonly string[]): string {
  return `ARRAY[${values.map((v) => `'${v.replaceAll("'", "''")}'`).join(", ")}]::text[]`;
}

/**
 * Convenience wrapper used by the CLI.
 *
 * `phase` selects the phase to run:
 * - `"phase1"` — pre-migration bootstrap only.
 * - `"phase2"` — post-migration object privileges only (verifies objects first).
 * - `"all"` — Phase 1 then Phase 2, in order. Valid only when the objects
 *   already exist (i.e. after `db:migrate`); Phase 2 will fail explicitly on a
 *   database where they do not.
 */
export async function provisionDatabasePhase1(
  pool: Pool,
  options: { allowScratchSchemaCreates: boolean; database?: string },
): Promise<ProvisioningReport> {
  const db = await pool.connect();
  try {
    const database = await resolveDatabase(db, options.database);
    return await applyProvisioningPhase1(db, {
      allowScratchSchemaCreates: options.allowScratchSchemaCreates,
      database,
    });
  } finally {
    db.release();
  }
}

export async function provisionDatabasePhase2(
  pool: Pool,
  options: { allowScratchSchemaCreates: boolean; database?: string },
): Promise<ProvisioningReport> {
  const db = await pool.connect();
  try {
    const database = await resolveDatabase(db, options.database);
    return await applyProvisioningPhase2(db, {
      allowScratchSchemaCreates: options.allowScratchSchemaCreates,
      database,
    });
  } finally {
    db.release();
  }
}

async function resolveDatabase(
  db: { query: (sql: string) => Promise<{ rows: { name: string }[] }> },
  database?: string,
): Promise<string> {
  if (database) return database;
  const result = await db.query("SELECT current_database() AS name");
  return result.rows[0].name;
}

/** Convenience wrapper: runs Phase 1 then Phase 2, in order. */
export async function provisionDatabase(
  pool: Pool,
  options: {
    allowScratchSchemaCreates: boolean;
    database?: string;
    phase?: ProvisioningPhase;
  },
): Promise<ProvisioningReport> {
  const phase = options.phase ?? "all";
  if (phase === "phase1") return provisionDatabasePhase1(pool, options);
  if (phase === "phase2") return provisionDatabasePhase2(pool, options);

  const phase1 = await provisionDatabasePhase1(pool, options);
  const phase2 = await provisionDatabasePhase2(pool, options);
  // The combined report reflects the final (Phase 2) object state, while the
  // applied-step lists from both phases are preserved for the log.
  return { ...phase2, stepsApplied: [...phase1.stepsApplied, ...phase2.stepsApplied] };
}
