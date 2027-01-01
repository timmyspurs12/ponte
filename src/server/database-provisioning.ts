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
import {
  PROVISIONING_PREFLIGHT_STAGE,
  PROVISIONING_REPORT_STAGE,
  ProvisioningFailureError,
} from "./provisioning-failure";

/** Marks the provisioning contract; bump only alongside a design change. */
/**
 * Identifies the provisioning contract this code implements. Phase 2C.4
 * (PR-C) added the trusted confirmation persistence boundary: the
 * `ponte_anchor_confirm` / `ponte_anchor_confirmer` roles, their exact
 * membership and attribute contract, the column-level confirmation
 * privileges, and the EXECUTE matrix on `ponte_anchor_confirm(...)`, so the
 * marker is the Phase 2C.4 identifier — the Phase 2D.2.3 label it replaced
 * described the surface before the confirmation boundary existed and no
 * longer describes the provisioned state.
 */
export const PROVISIONING_VERSION = "phase2c4-aiven-compatible-phase1";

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
export const ROUTING_LOCK_MEMBERSHIP_ARGS =
  "p_business_id uuid, p_user_id uuid";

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
 *   membership check is. The operator holds EXECUTE on exactly the three
 *   public worker functions and no table privileges.
 *
 *   Membership policy: `ponte_rewrap_operator` may have exactly one member —
 *   the Aiven service administrator (`avnadmin`, observed Aiven membership
 *   pattern: grantor=`postgres`, ADMIN=true, INHERIT=true, SET=true). Every
 *   other member is rejected. The operator must have NO parent memberships
 *   (no `am.member = ponte_rewrap_operator`). Application identities cannot
 *   reach the operator's privileges through inheritance or SET ROLE — the
 *   reachability closure checks enforce this independently of the `avnadmin`
 *   membership.
 */
export const DEK_REWRAP_ROLE = "ponte_dek_rewrap";
export const REWRAP_OPERATOR_ROLE = "ponte_rewrap_operator";

/**
 * The two PR-A anchor-submission roles (migration 017).
 *
 * - `ponte_anchor_transition` is the NOLOGIN, restricted function-owner role
 *   that owns the eight migration-017 functions (the seven SECURITY DEFINER
 *   operator functions plus the invoker-mode fingerprint helper). It holds
 *   exactly the approval-table column privileges the definer functions need
 *   (six-column SELECT, fourteen-column INSERT, `consumed_at`-only UPDATE),
 *   granted by Phase 2. `ponte_owner` is a member WITH INHERIT FALSE, SET
 *   TRUE — the migration-008 pattern — so the ownership transfer in
 *   migration 017 can run as `ponte_owner`, and so tests may assume the
 *   role. It is a leaf with no parent memberships.
 *
 * - `ponte_anchor_operator` is the LOGIN NOINHERIT least-privilege operator
 *   identity for the future PR-B CLI. It holds EXECUTE on exactly the six
 *   operator transition functions, SELECT on the approved evidence/outbox
 *   column projections, and NOTHING on `anchor_artifact_clearance` — no
 *   approval-table privileges at all, and no destructive-EXECUTE on
 *   `ponte_clear_anchor_artifacts`. It is a leaf with no parent
 *   memberships; its members are `ponte_owner` (SET-only, for test
 *   assumption) and the creating administrator's automatic ADMIN OPTION.
 */
export const ANCHOR_TRANSITION_ROLE = "ponte_anchor_transition";
export const ANCHOR_OPERATOR_ROLE = "ponte_anchor_operator";

/**
 * The two PR-C trusted-confirmation roles (migration 018, Phase 2C.4).
 *
 * - `ponte_anchor_confirm` is the NOLOGIN, NOINHERIT, hardened SECURITY
 *   DEFINER function-owner role. It owns exactly one function,
 *   `ponte_anchor_confirm(...)`, and holds exactly the column-level
 *   privileges that function's body reads and writes: four-column SELECT
 *   plus seven-column UPDATE on `evidence_outbox`, three-column SELECT on
 *   `route_decision_evidence`. Nothing else — no INSERT/DELETE on any
 *   table, no privilege on the four artifact columns, no EXECUTE on any
 *   other function. `ponte_owner` is a member WITH INHERIT FALSE, SET
 *   TRUE — the migration-008/017 ownership-transfer prerequisite — so the
 *   administrative relationship is limited to owner <-> function owner.
 *   It is a leaf with no parent memberships.
 *
 * - `ponte_anchor_confirmer` is the LOGIN, NOINHERIT, hardened execution
 *   identity for the future dedicated confirmation worker. Its ENTIRE
 *   privilege surface is EXECUTE on `ponte_anchor_confirm(...)` — no table
 *   SELECT/INSERT/UPDATE/DELETE, no direct privilege on any confirmation
 *   column, no membership in any role (so no SET ROLE reachability to a
 *   privileged identity in either direction). The confirmer URL
 *   (`PONTE_ANCHOR_CONFIRMATION_DATABASE_URL`) belongs exclusively to that
 *   worker: never the web application, Render, or the operator CLI.
 *
 * Neither role is part of `SQL_MANAGED_GROUP_ROLES` (which is the
 * four-role test-harness fixture list), and neither is granted to the
 * application identities.
 */
export const ANCHOR_CONFIRM_ROLE = "ponte_anchor_confirm";
export const ANCHOR_CONFIRMER_ROLE = "ponte_anchor_confirmer";

/**
 * The single SECURITY DEFINER confirmation function (migration 018), with
 * its exact identity arguments. The block number is an UNCONSTRAINED
 * `numeric` on purpose: `numeric(78,0)` would round a fractional or
 * out-of-range value before the body's validation could reject it.
 * Phase 2 matches it by exact signature, grants EXECUTE to exactly
 * `ponte_anchor_confirmer`, and verifies owner / SECURITY DEFINER /
 * pinned search_path from the catalogue.
 */
export const ANCHOR_CONFIRM_FUNCTION = {
  name: "ponte_anchor_confirm",
  args: "p_outbox_id uuid, p_evidence_public_id bytea, p_transaction_hash bytea, p_confirmed_at timestamp with time zone, p_confirmed_block_number numeric, p_confirmed_block_hash bytea, p_attestor_address bytea",
  result: "void",
} as const;

/** The pinned search_path every migration-017 function carries. */
export const ANCHOR_SEARCH_PATH = "search_path=pg_catalog, public, pg_temp";

/** The artifact-clearance approval table (migration 017). */
export const ANCHOR_CLEARANCE_TABLE = "anchor_artifact_clearance";

/**
 * The six SECURITY DEFINER operator functions with their exact identity
 * arguments. Phase 2 grants EXECUTE on exactly these six to
 * `ponte_anchor_operator` — the seventh function
 * (`ponte_clear_anchor_artifacts`) is owner-only by design and is NOT in
 * this list. Return types are `void` except the two claim functions, whose
 * `TABLE(...)` results are asserted separately (the identity arguments are
 * the load-bearing signature check here).
 */
export const ANCHOR_OPERATOR_FUNCTIONS = [
  {
    name: "ponte_claim_anchor_attempt",
    // No force parameter: pending rows claim immediately, retryable rows
    // claim only when due — the due-time restriction has no bypass.
    args: "p_outbox_id uuid, p_evidence_public_id bytea, p_claimed_by text",
    result:
      "TABLE(submission_state text, attempt_count integer, lease_token uuid, lease_owner text, lease_expires_at timestamp with time zone, transaction_nonce numeric, calldata_hash bytea, transaction_hash bytea, signed_transaction bytea)",
  },
  {
    name: "ponte_record_anchor_signed",
    args: "p_outbox_id uuid, p_evidence_public_id bytea, p_lease_token uuid, p_claimed_by text, p_transaction_nonce numeric, p_calldata_hash bytea, p_transaction_hash bytea, p_signed_transaction bytea",
    result: "void",
  },
  {
    name: "ponte_mark_anchor_submitted",
    args: "p_outbox_id uuid, p_evidence_public_id bytea, p_lease_token uuid, p_claimed_by text, p_transaction_hash bytea, p_commitment_hash bytea",
    result: "void",
  },
  {
    name: "ponte_record_anchor_failure",
    args: "p_outbox_id uuid, p_evidence_public_id bytea, p_lease_token uuid, p_claimed_by text, p_class text, p_note text, p_next_state text, p_next_attempt_at timestamp with time zone",
    result: "void",
  },
  {
    name: "ponte_claim_anchor_reconcile",
    args: "p_outbox_id uuid, p_evidence_public_id bytea, p_claimed_by text, p_force boolean",
    result:
      "TABLE(submission_state text, attempt_count integer, lease_token uuid, lease_owner text, lease_expires_at timestamp with time zone, transaction_hash bytea, artifact_status text)",
  },
  {
    name: "ponte_record_anchor_reconcile_result",
    args: "p_outbox_id uuid, p_evidence_public_id bytea, p_result text, p_finality_standard text, p_observed_hash bytea, p_failure_class text, p_failure_note text, p_lease_token uuid, p_claimed_by text",
    result: "void",
  },
] as const;

/** The owner-only destructive function; EXECUTE granted to `ponte_owner` only. */
export const ANCHOR_CLEAR_FUNCTION = {
  name: "ponte_clear_anchor_artifacts",
  args: "p_outbox_id uuid, p_evidence_public_id bytea, p_transaction_hash bytea, p_registry_address bytea, p_artifact_path text, p_git_commit_sha text, p_git_blob_sha text, p_git_remote_ref text, p_remote_verified_at timestamp with time zone, p_clearance_note text",
  result: "void",
} as const;

/** The invoker-mode SHA-256 fingerprint helper (not SECURITY DEFINER). */
export const ANCHOR_FINGERPRINT_FUNCTION = {
  name: "ponte_anchor_artifact_fingerprint",
  args: "p_outbox_id uuid, p_evidence_public_id bytea, p_chain_id numeric, p_registry_address bytea, p_transaction_nonce text, p_calldata_hash bytea, p_transaction_hash bytea, p_signed_transaction bytea",
  result: "bytea",
} as const;

/**
 * Strips parameter names from an identity-argument list.
 *
 * `GRANT` / `ALTER FUNCTION` accept named parameters, but `to_regprocedure`
 * and the text form of `has_function_privilege` parse a bare type list —
 * `f(p_outbox_id uuid)` raises 42601. Every catalogue probe of an anchor
 * function signature goes through this helper.
 */
export function identityTypesOnly(args: string): string {
  return args
    .split(",")
    .map((part) => part.trim().replace(/^\w+\s+/, ""))
    .join(", ");
}

/** Every function migration 017 transfers to `ponte_anchor_transition`. */
export const ANCHOR_FUNCTIONS: readonly {
  name: string;
  args: string;
  result: string;
}[] = [
  ...ANCHOR_OPERATOR_FUNCTIONS,
  ANCHOR_CLEAR_FUNCTION,
  ANCHOR_FINGERPRINT_FUNCTION,
];

/** The six columns the transition role may SELECT from the approval table. */
export const ANCHOR_CLEARANCE_SELECT_COLUMNS = [
  "id",
  "outbox_id",
  "artifact_fingerprint",
  "transaction_hash",
  "approved_at",
  "consumed_at",
] as const;

/** The fourteen columns the transition role may INSERT on the approval table. */
export const ANCHOR_CLEARANCE_INSERT_COLUMNS = [
  "outbox_id",
  "evidence_public_id",
  "chain_id",
  "registry_address",
  "transaction_hash",
  "artifact_fingerprint",
  "artifact_path",
  "git_commit_sha",
  "git_blob_sha",
  "git_remote_ref",
  "remote_verified_at",
  "clearance_note",
  "approved_by",
  "approved_at",
] as const;

/** The eight evidence columns the operator may SELECT. */
export const ANCHOR_OPERATOR_EVIDENCE_COLUMNS = [
  "id",
  "public_evidence_id",
  "chain_id",
  "registry_address",
  "sequence",
  "evidence_kind",
  "previous_payload_hash",
  "payload_hash",
] as const;

/** The sixteen outbox columns the operator may SELECT. */
export const ANCHOR_OPERATOR_OUTBOX_COLUMNS = [
  "id",
  "evidence_record_id",
  "submission_state",
  "attempt_count",
  "next_attempt_at",
  "lease_token",
  "lease_owner",
  "lease_acquired_at",
  "lease_expires_at",
  "transaction_nonce",
  "calldata_hash",
  "transaction_hash",
  "signed_transaction",
  "submitted_at",
  "last_failure_class",
  "last_failure_at",
] as const;

/**
 * The trusted Aiven service-administrator role that the Aiven provider
 * control plane grants an ADMIN OPTION membership on every service user it
 * creates. This is an **observed Aiven membership pattern**, confirmed on
 * the actual `ponte-aiven-test` service: `avnadmin` is a member of
 * `ponte_app_login` with `grantor=postgres`, `admin_option=true`,
 * `inherit_option=true`, `set_option=true`.
 *
 * PONTE identifies the expected member **explicitly** as `avnadmin`. An
 * arbitrary `current_user` is NOT treated as interchangeable with
 * `avnadmin`. The membership exception is applied only when the
 * `avnadmin` identity exists as a member of a provider-managed login
 * with the exact expected options and grantor. On Neon (or any provider
 * where `avnadmin` does not exist), the exception is absent and the
 * provider-managed login has zero admin members — the Neon path works
 * without requiring an Aiven administrator membership.
 *
 * PONTE allows this single, explicitly identified membership on each
 * provider-managed login — including `ponte_rewrap_operator` — while
 * rejecting every other member. The membership does not widen application
 * privilege isolation: the reachability closure checks start from the
 * application identities (`ponte_app_login`, `ponte_app`), not from
 * `avnadmin`, and `avnadmin` is not an application identity.
 */
export const AIVEN_ADMIN_ROLE = "avnadmin";

/**
 * The expected grantor identity for the Aiven administrator membership.
 * The observed Aiven membership has `grantor=postgres`, the Aiven
 * provider's internal bootstrap superuser. PONTE requires BOTH the
 * expected grantor identity (`postgres`) AND `rolsuper=true` on the
 * grantor. This prevents accepting an arbitrary superuser grantor that
 * does not match the Aiven control-plane pattern.
 *
 * **Provider portability note:** This check is Aiven-specific. On Neon,
 * the `avnadmin` membership does not exist, so the grantor check never
 * fires. If a different provider creates an equivalent administrator
 * membership with a different grantor identity, the grantor constant
 * must be updated for that provider. The check is deliberately strict —
 * it does not silently accept any superuser grantor.
 */
export const AIVEN_GRANTOR_ROLE = "postgres";

/**
 * The three identities created and managed by the Aiven provider control
 * plane. PONTE must NEVER create these roles through SQL — they are supplied
 * by the provider with authentication credentials. Phase 1 verifies their
 * existence and attributes read-only before any mutation, and fails closed
 * if any is missing or has unsafe attributes.
 */
export const PROVIDER_MANAGED_LOGIN_ROLES = [
  APP_LOGIN_ROLE,
  MIGRATOR_ROLE,
  REWRAP_OPERATOR_ROLE,
] as const;

/**
 * The four SQL-managed PONTE group roles. These are created by the
 * non-superuser CREATEROLE administrator and are the only roles Phase 1
 * creates through SQL.
 */
export const SQL_MANAGED_GROUP_ROLES = [
  OWNER_ROLE,
  APP_ROLE,
  ROUTING_LOCK_ROLE,
  DEK_REWRAP_ROLE,
] as const;

/** The exact identity arguments of the internal chain validator. */
export const DEK_WRAPPING_VALIDATOR_ARGS = "p_evidence_record_id uuid";
/** The exact identity arguments of the active wrapping read. */
export const DEK_WRAPPING_ACTIVE_ARGS = "p_evidence_record_id uuid";
/** The exact identity arguments of the history read. */
export const DEK_WRAPPING_HISTORY_ARGS = "p_evidence_record_id uuid";
/** The exact identity arguments of the append function. */
export const DEK_WRAPPING_APPEND_ARGS =
  "p_evidence_record_id uuid, p_business_id uuid, p_operation_key bytea," +
  " p_source_revision smallint, p_source_wrapped_dek_digest bytea," +
  " p_wrapped_dek bytea, p_kms_provider text, p_kms_key_reference text," +
  " p_kms_key_version text, p_wrapped_dek_algorithm text," +
  " p_wrapped_dek_format text, p_supersedes_kms_key_version text";
/** The shared `SET` configuration all four functions must carry. */
export const DEK_WRAPPING_SEARCH_PATH =
  "search_path=pg_catalog, public, pg_temp";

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
      "TABLE(revision smallint, operation_key bytea, source_revision smallint," +
      " source_wrapped_dek_digest bytea, wrapped_dek bytea, kms_provider text," +
      " kms_key_reference text, kms_key_version text," +
      " wrapped_dek_algorithm text, wrapped_dek_format text," +
      " supersedes_kms_key_version text, previous_revision_id uuid," +
      " business_id uuid, invoice_id uuid, quote_id uuid," +
      " public_evidence_id bytea, evidence_schema_version smallint," +
      " chain_id numeric, registry_address bytea)",
    volatile: "s",
  },
  {
    name: "ponte_get_dek_wrapping_history",
    args: DEK_WRAPPING_HISTORY_ARGS,
    result:
      "TABLE(revision smallint, operation_key bytea, source_revision smallint," +
      " source_wrapped_dek_digest bytea, wrapped_dek bytea, kms_provider text," +
      " kms_key_reference text, kms_key_version text," +
      " wrapped_dek_algorithm text, wrapped_dek_format text," +
      " supersedes_kms_key_version text, previous_revision_id uuid," +
      " business_id uuid, invoice_id uuid, quote_id uuid," +
      " public_evidence_id bytea, evidence_schema_version smallint," +
      " chain_id numeric, registry_address bytea)",
    volatile: "s",
  },
  {
    name: "ponte_append_dek_wrapping_revision",
    args: DEK_WRAPPING_APPEND_ARGS,
    result:
      "TABLE(outcome text, operation_revision smallint, operation_key bytea," +
      " source_revision smallint, target_kms_key_reference text," +
      " target_kms_key_version text, current_active_revision smallint," +
      " current_active_wrapped_dek bytea," +
      " current_active_kms_key_version text)",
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
export const ROUTING_LOCK_SEARCH_PATH =
  "search_path=pg_catalog, public, pg_temp";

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
 * trigger body. None of these calls anything, so revoking is safe today.
 * If one later grows a call to a helper, grant that helper to `ponte_app` —
 * never restore `PUBLIC`.
 */
export const TRIGGER_FUNCTIONS = [
  "touch_updated_at()",
  "deny_event_mutation()",
  "deny_route_decision_evidence_mutation()",
  "deny_external_identity_remap()",
  "deny_dek_wrapping_revision_mutation()",
  "deny_webhook_payload_mutation()",
  // Migration 017: invoker-mode, owner-owned transition trigger. Unlike the
  // other entries its body CALLS `ponte_anchor_artifact_fingerprint`, so that
  // helper keeps EXECUTE for `ponte_owner` and `ponte_anchor_transition`
  // (granted by Phase 2) — PUBLIC still never receives it.
  "enforce_evidence_outbox_transition()",
  // Migration 017: the irreversible-consumption guard on the approval table —
  // also invoker-mode and owner-owned; its body only compares NEW/OLD.
  "enforce_anchor_artifact_clearance_immutable()",
  // PR-E1 (migration 019): SECURITY INVOKER capture trigger on
  // evidence_outbox. Its body CALLS `ponte_evidence_outbox_digest`, so that
  // helper keeps EXECUTE for the writer identities (granted by Phase 2) —
  // PUBLIC still never receives it.
  "audit_outbox_row()",
  // PR-E1 (migration 019): the depth-plus-identity guard on the audit table —
  // invoker-mode, owner-owned; its body only checks pg_trigger_depth() and
  // current_user.
  "enforce_evidence_outbox_audit_insert()",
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
  // Phase 3A.1: the payment-intent lifecycle columns the webhook/charge
  // handlers advance, and the inbox maintenance columns. Payload, identity and
  // timestamps are deliberately absent — the inbox payload is immutable
  // (deny_webhook_payload_mutation). Phase 3A.2 adds the provider-generated
  // facts: migration 011 makes them nullable at insert time (intent-first
  // creation) and Phase C UPDATEs them from the authoritative provider
  // result — still never id, business_id, invoice_id, amount or the
  // idempotency key.
  payment_intents: [
    "status",
    "provider_status",
    "paid_at",
    "provider_payment_id",
    "qr_payload",
    "provider_expires_at",
  ],
  provider_webhook_events: ["processed_at", "outcome"],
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
  // Phase 3A.1: refund/dispute adjustments are append-only history (P3/D6).
  "payment_adjustments",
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
  // Phase 3A.1: updatable-column tables are not auto-included above.
  "payment_intents",
  "provider_webhook_events",
  // PR-A (migration 017): the artifact-clearance approval table. It lives in
  // APPEND_ONLY-like territory — no runtime role ever receives DELETE — but it
  // is not in APPEND_ONLY_TABLES because the transition role's grants are
  // column-specific (six SELECT / fourteen INSERT / consumed_at UPDATE), not
  // the blanket append-only projection.
  "anchor_artifact_clearance",
  // PR-E1 (migration 019): the audit trail for evidence_outbox mutations.
  // Not in APPEND_ONLY_TABLES: its only grants are the column-scoped INSERT
  // writer surface (AUDIT_INSERT_COLUMNS / AUDIT_WRITER_ROLES), never a
  // blanket table-level projection.
  "evidence_outbox_audit",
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
export const RATE_LIMIT_COLUMNS = ["identity", "window_start", "hits"] as const;

/**
 * PR-E1 (migration 019): the evidence-outbox audit table and its approved
 * surface.
 *
 * The audit table is owned by `ponte_owner`. Its only privileges are
 * column-scoped `INSERT` grants to the four approved writer identities
 * (`AUDIT_WRITER_ROLES`): the capture trigger runs SECURITY INVOKER, so the
 * mutating identity must hold the grant, while the depth-plus-identity guard
 * on the table keeps that grant from being a direct-write surface. `ponte_app`
 * receives no privilege on the table; the application login is the legitimate
 * direct writer. The digest helper is EXECUTE-granted to the application
 * *group* (so `ponte_app_login` inherits it without a direct function ACL —
 * direct function grants on the login are reported as drift) plus the two
 * anchor roles; `ponte_owner` owns it.
 */
export const AUDIT_TABLE = "evidence_outbox_audit";
/** Every column of the audit table; the INSERT grant covers exactly these. */
export const AUDIT_INSERT_COLUMNS = [
  "evidence_id",
  "operation",
  "session_user_name",
  "current_user_name",
  "trigger_depth",
  "before_state",
  "after_state",
  "before_digest",
  "after_digest",
] as const;
/** The DB-side PONTE_EVIDENCE_OUTBOX_AUDIT_V1 digest helper. */
export const AUDIT_DIGEST_FUNCTION = {
  name: "ponte_evidence_outbox_digest",
  args: "p_state jsonb",
} as const;
/** The four identities allowed to mutate `evidence_outbox` (guard whitelist). */
export const AUDIT_WRITER_ROLES = [
  APP_LOGIN_ROLE,
  ANCHOR_TRANSITION_ROLE,
  ANCHOR_CONFIRM_ROLE,
  OWNER_ROLE,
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
  memberships: Record<
    string,
    { inheritOption: boolean; setOption: boolean; adminOption: boolean }
  >;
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
   * from `pg_auth_members` for both privileged roles. `ponte_dek_rewrap` is
   * a leaf in both directions (its only member may be the non-superuser
   * administrator's automatic ADMIN OPTION row). `ponte_rewrap_operator`
   * may have exactly one member — the Aiven service administrator
   * (`avnadmin`, observed Aiven membership pattern: grantor=`postgres`,
   * ADMIN=true, INHERIT=true, SET=true) — and no parent memberships. Every
   * other entry is drift that the verification steps reject.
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
  /**
   * Phase 1 Aiven-compatible: read-only verification of provider-managed login
   * attributes. Each entry records whether the provider login exists and its
   * catalogue attribute values. All three must have LOGIN=true and
   * SUPERUSER/CREATEDB/CREATEROLE/REPLICATION/BYPASSRLS all false.
   */
  providerLoginAttributes: Record<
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
  /**
   * Phase 1 Aiven-compatible: read-only `pg_db_role_setting` inspection for
   * each provider-managed login. `hasUnsafeRoleSetting` is true when a
   * role-specific default `role=` setting exists. This replaces the
   * unexecutable `ALTER ROLE ... RESET ROLE` operations.
   */
  providerLoginDbRoleSetting: Record<string, { hasUnsafeRoleSetting: boolean }>;
  /**
   * Phase 1 Aiven-compatible: all `pg_auth_members` rows for the
   * authenticated administrator's memberships in each SQL-managed group
   * role. Preserves every row (including duplicate role/member pairs with
   * different grantors), the grantor, and all three option flags. The
   * complete expected membership graph is compared during reconciliation.
   */
  adminMemberships: {
    roleid: string;
    grantor: string;
    member: string;
    adminOption: boolean;
    inheritOption: boolean;
    setOption: boolean;
  }[];
  /**
   * Phase 1 Aiven-compatible: effective schema privilege verification for
   * `ponte_owner` on the app schema. `usage` and `create` are read via
   * `has_schema_privilege` — a successful SQL response alone is not sufficient
   * evidence that the GRANT was effective.
   */
  schemaOwnerEffective: { usage: boolean; create: boolean };
  stepsApplied: string[];
};

/**
 * Raised when Phase 2 runs against a database where expected objects are
 * missing. The message lists every missing table and function so the operator
 * knows exactly what is absent; Phase 2 never silently skips a missing object.
 *
 * The verdict keeps its own class — `instanceof
 * ProvisioningObjectsMissingError` is part of the public provisioning
 * contract — while also being a `ProvisioningFailureError`, so the runner
 * can attribute it to the `verifyExpectedObjects` stage with a bounded
 * message instead of swallowing it. The message text is unchanged and never
 * includes SQL statements or driver detail.
 */
export class ProvisioningObjectsMissingError extends ProvisioningFailureError {
  constructor(
    readonly missingTables: string[],
    readonly missingFunctions: string[],
  ) {
    const parts: string[] = [];
    if (missingTables.length) parts.push(`tables: ${missingTables.join(", ")}`);
    if (missingFunctions.length)
      parts.push(`functions: ${missingFunctions.join(", ")}`);
    super("phase2", PROVISIONING_PREFLIGHT_STAGE, {
      safeMessage: `Phase 2 object-privilege provisioning refused: expected objects are missing (${parts.join(
        "; ",
      )}). Run db:migrate before Phase 2.`,
    });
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
    -- Aiven may enable an additional INHERIT/SET self-grant. Disable it
    -- only for the current transaction; PostgreSQL's automatic ADMIN-only
    -- membership is preserved.
    PERFORM set_config('createrole_self_grant', '', true);
    CREATE ROLE ${role} ${attributes};
  END IF;
END $$;`,
  };
}

export type ProvisioningOptions = {
  /** Grants `CREATE ON DATABASE`, needed only by the scratch-schema suite. */
  allowScratchSchemaCreates: boolean;
  database: string;
  /**
   * When true, the provisioner enforces the Aiven production identity:
   * the non-superuser administrator performing the NOINHERIT reconciliation
   * must be the Aiven service administrator (`avnadmin`). No arbitrary
   * CREATEROLE administrator satisfies the Aiven-specific identity
   * condition. When false (Neon superuser path), no identity check is
   * applied.
   */
  aivenDirect?: boolean;
};

/**
 * The complete set of permanent memberships in the PONTE identity graph, each
 * with ADMIN FALSE. Every other membership row touching a role in
 * `MEMBERSHIP_GUARDED_ROLES` must match one of the narrow administrative
 * shapes documented on `managedRoleMembershipGuard`.
 */
export const PERMANENT_MEMBERSHIPS = [
  { member: APP_LOGIN_ROLE, role: APP_ROLE, inherit: true, set: false },
  { member: MIGRATOR_ROLE, role: OWNER_ROLE, inherit: false, set: true },
  { member: OWNER_ROLE, role: ROUTING_LOCK_ROLE, inherit: false, set: true },
  { member: OWNER_ROLE, role: ANCHOR_TRANSITION_ROLE, inherit: false, set: true },
  { member: OWNER_ROLE, role: ANCHOR_OPERATOR_ROLE, inherit: false, set: true },
  { member: OWNER_ROLE, role: ANCHOR_CONFIRM_ROLE, inherit: false, set: true },
] as const;

/** Roles whose memberships are verified exactly, in both directions. */
export const MEMBERSHIP_GUARDED_ROLES = [
  OWNER_ROLE,
  APP_ROLE,
  MIGRATOR_ROLE,
  APP_LOGIN_ROLE,
  REWRAP_OPERATOR_ROLE,
] as const;

/** Step ids of the membership guard: first and last thing each phase checks. */
export const MEMBERSHIP_PREFLIGHT_STEP = "preflight:managed-role-memberships";
export const MEMBERSHIP_VERIFY_STEP = "verify:managed-role-memberships";

/**
 * OID of PostgreSQL's bootstrap superuser (`BOOTSTRAP_SUPERUSERID`). It is
 * fixed by the server, whatever the role is called: `postgres` on Aiven,
 * `ponte` in CI. PostgreSQL records it as the grantor of every membership
 * granted by a superuser and of the automatic ADMIN OPTION row a CREATEROLE
 * administrator receives on each role it creates.
 */
const BOOTSTRAP_SUPERUSER_OID = 10;

/**
 * SQL predicate over `pg_auth_members am`: the ADMIN-only row PostgreSQL
 * itself gives a CREATEROLE administrator on a role it created. It conveys
 * neither inheritance nor SET ROLE.
 */
const AUTOMATIC_ADMIN_ROW = `am.admin_option AND NOT am.inherit_option
        AND NOT am.set_option AND am.grantor = ${BOOTSTRAP_SUPERUSER_OID}`;

/**
 * Builds the read-only, fail-closed membership guard.
 *
 * Reads every `pg_auth_members` row in which a guarded role is the granted
 * role OR the member, and raises on the first row (deterministic order) that
 * is not exactly one of:
 *
 *   1. a `PERMANENT_MEMBERSHIPS` edge with its exact options, granted by the
 *      bootstrap superuser or the connected provisioner;
 *   2. the Aiven control-plane row: `avnadmin` in a provider-managed login,
 *      ADMIN/INHERIT/SET all true, granted by the `postgres` superuser;
 *   3. the `postgres` superuser holding ADMIN OPTION on a provider-managed
 *      login, granted by the bootstrap superuser (it needs the row to be the
 *      grantor of (2) when it is not itself the bootstrap superuser);
 *   4. the connected provisioner's automatic ADMIN-only row — except
 *      `avnadmin` on a provider-managed login, which must match (2);
 *   5. preflight only: residue of the provisioner's own temporary elevation
 *      on `ponte_owner`, which the owner-context steps already clean up. It
 *      must be exactly the row those steps create: INHERIT FALSE, SET TRUE,
 *      ADMIN FALSE, granted by the provisioner itself, or by the bootstrap
 *      superuser when the provisioner is a superuser (PostgreSQL records
 *      every superuser grant that way).
 *
 * (4) and (5) never apply when the connected provisioner is itself a guarded
 * role: such a role has only its permanent edges, so an exception there could
 * only mask a wrong one.
 *
 * Because all five allowances name the grantor, a second row for an approved
 * pair issued by anyone else is also rejected. The guard never grants or
 * revokes. Messages carry only role names and options, and a role name that
 * is not a plain identifier is replaced by a placeholder.
 *
 * `requirePermanent` additionally fails when an approved edge is absent.
 * It is off only for the Phase 1 preflight, which runs before they exist.
 */
function managedRoleMembershipGuard(
  id: string,
  options: { requirePermanent: boolean; allowOwnElevation: boolean },
): ProvisioningStep {
  const guarded = arrayLiteral(MEMBERSHIP_GUARDED_ROLES);
  const providerLogins = arrayLiteral(PROVIDER_MANAGED_LOGIN_ROLES);
  const permanent = PERMANENT_MEMBERSHIPS.map(
    (edge) =>
      `('${edge.member}', '${edge.role}', ${edge.inherit}, ${edge.set})`,
  ).join(",\n      ");
  const safeName = (expression: string) =>
    `CASE WHEN ${expression} ~ '^[A-Za-z_][A-Za-z0-9_-]*$' THEN ${expression} ELSE '<non-standard role name>' END`;

  return {
    id,
    sql: `
DO $$
DECLARE
  v_superuser boolean;
  v_bad record;
  v_problem text;
BEGIN
  SELECT rolsuper INTO v_superuser FROM pg_roles WHERE rolname = current_user;

  WITH permanent(member_name, role_name, inherit_option, set_option) AS (
    VALUES
      ${permanent}
  )
  SELECT r.rolname::text AS role_name,
         m.rolname::text AS member_name,
         COALESCE(g.rolname::text, 'unknown') AS grantor_name,
         am.admin_option, am.inherit_option, am.set_option,
         r.rolname = ANY(${guarded}) AS role_is_guarded,
         m.rolname = '${AIVEN_ADMIN_ROLE}' AND r.rolname = ANY(${providerLogins}) AS is_aiven,
         EXISTS (SELECT 1 FROM permanent p
                  WHERE p.member_name = m.rolname AND p.role_name = r.rolname) AS is_permanent,
         count(*) OVER () AS total
    INTO v_bad
    FROM pg_auth_members am
    JOIN pg_roles r ON r.oid = am.roleid
    JOIN pg_roles m ON m.oid = am.member
    LEFT JOIN pg_roles g ON g.oid = am.grantor
   WHERE (r.rolname = ANY(${guarded}) OR m.rolname = ANY(${guarded}))
     -- (1) Permanent PONTE edge.
     AND NOT (
       EXISTS (SELECT 1 FROM permanent p
                WHERE p.member_name = m.rolname AND p.role_name = r.rolname
                  AND p.inherit_option = am.inherit_option
                  AND p.set_option = am.set_option)
       AND NOT am.admin_option
       AND (am.grantor = ${BOOTSTRAP_SUPERUSER_OID} OR g.rolname IS NOT DISTINCT FROM current_user))
     -- (2) Aiven control-plane administrator row.
     AND NOT (
       m.rolname = '${AIVEN_ADMIN_ROLE}' AND r.rolname = ANY(${providerLogins})
       AND am.admin_option AND am.inherit_option AND am.set_option
       AND g.rolname IS NOT DISTINCT FROM '${AIVEN_GRANTOR_ROLE}' AND COALESCE(g.rolsuper, false))
     -- (3) The Aiven grantor superuser's own ADMIN OPTION row.
     AND NOT (
       m.rolname = '${AIVEN_GRANTOR_ROLE}' AND m.rolsuper AND r.rolname = ANY(${providerLogins})
       AND am.admin_option AND am.grantor = ${BOOTSTRAP_SUPERUSER_OID})
     -- (4) The provisioner's automatic ADMIN-only row.
     AND NOT (
       m.rolname = current_user AND m.rolname <> ALL(${guarded})
       AND ${AUTOMATIC_ADMIN_ROW}
       AND NOT (m.rolname = '${AIVEN_ADMIN_ROLE}' AND r.rolname = ANY(${providerLogins})))${
         options.allowOwnElevation
           ? `
     -- (5) Residue of the provisioner's own temporary owner elevation.
     AND NOT (
       r.rolname = '${OWNER_ROLE}'
       AND m.rolname = current_user AND m.rolname <> ALL(${guarded})
       AND NOT am.inherit_option AND am.set_option AND NOT am.admin_option
       AND am.grantor = CASE WHEN v_superuser THEN ${BOOTSTRAP_SUPERUSER_OID} ELSE am.member END)`
           : ""
       }
   -- Unknown identities first, then approved pairs with a wrong shape.
   ORDER BY is_aiven, is_permanent, r.rolname, m.rolname, g.rolname
   LIMIT 1;

  IF FOUND THEN
    v_problem := CASE
      WHEN v_bad.is_aiven THEN
        v_bad.role_name || ' has an Aiven administrator membership with unexpected options or an unexpected grantor'
      WHEN v_bad.is_permanent THEN
        v_bad.member_name || ' membership of ' || v_bad.role_name || ' has unexpected options or an unexpected grantor'
      WHEN v_bad.role_is_guarded THEN
        v_bad.role_name || ' has unexpected members'
      ELSE
        v_bad.member_name || ' has an unexpected parent membership'
    END;
    RAISE EXCEPTION
      '%: member %, role %, grantor %, ADMIN=%, INHERIT=%, SET=%; % unexpected row(s); nothing was revoked. Review pg_auth_members and reconcile manually',
      v_problem,
      ${safeName("v_bad.member_name")},
      ${safeName("v_bad.role_name")},
      ${safeName("v_bad.grantor_name")},
      v_bad.admin_option::text, v_bad.inherit_option::text,
      v_bad.set_option::text
        || CASE WHEN v_bad.admin_option AND NOT v_bad.inherit_option AND NOT v_bad.set_option
                THEN ' (ADMIN-only membership)' ELSE '' END,
      v_bad.total;
  END IF;${
    options.requirePermanent
      ? `

  SELECT p.member_name, p.role_name INTO v_bad
    FROM (VALUES
      ${permanent}
    ) AS p(member_name, role_name, inherit_option, set_option)
   WHERE NOT EXISTS (
     SELECT 1 FROM pg_auth_members am
       JOIN pg_roles r ON r.oid = am.roleid
       JOIN pg_roles m ON m.oid = am.member
      WHERE m.rolname = p.member_name AND r.rolname = p.role_name)
   ORDER BY p.role_name, p.member_name
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION
      'approved membership of % in % is missing; run Phase 1 provisioning',
      v_bad.member_name, v_bad.role_name;
  END IF;`
      : ""
  }
END $$;`,
  };
}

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
  const { allowScratchSchemaCreates, database, aivenDirect } = options;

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

  // (2) Preflight: provider-managed logins must exist. These three identities
  //     (`ponte_app_login`, `ponte_migrator`, `ponte_rewrap_operator`) are
  //     created and managed by the Aiven provider control plane, which supplies
  //     their authentication credentials. PONTE must NEVER create them through
  //     SQL. This read-only check runs before any mutation; if any identity is
  //     missing, provisioning stops with a clear error and does not create a
  //     passwordless SQL fallback.
  steps.push({
    id: "preflight:provider-logins-exist",
    sql: `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_LOGIN_ROLE}') THEN
    RAISE EXCEPTION
      'Provider-managed identity % does not exist; create it through the provider control plane before provisioning',
      '${APP_LOGIN_ROLE}';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${MIGRATOR_ROLE}') THEN
    RAISE EXCEPTION
      'Provider-managed identity % does not exist; create it through the provider control plane before provisioning',
      '${MIGRATOR_ROLE}';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${REWRAP_OPERATOR_ROLE}') THEN
    RAISE EXCEPTION
      'Provider-managed identity % does not exist; create it through the provider control plane before provisioning',
      '${REWRAP_OPERATOR_ROLE}';
  END IF;
END $$;`,
  });

  // (2b) Read-only verification of provider-login attributes. Provider-managed
  //      logins (ponte_app_login, ponte_migrator, ponte_rewrap_operator) are
  //      created by the provider and PONTE does not alter their login-related
  //      attributes (LOGIN, SUPERUSER, CREATEDB, CREATEROLE, REPLICATION,
  //      BYPASSRLS) — they cannot be altered by a non-superuser CREATEROLE
  //      administrator (no ADMIN OPTION on those roles from the provisioner).
  //      Instead, verify the catalogue state read-only and fail closed on any
  //      unsafe attribute. All three must satisfy:
  //      LOGIN=true, SUPERUSER=false, CREATEDB=false, CREATEROLE=false,
  //      REPLICATION=false, BYPASSRLS=false.
  //
  //      Narrow exception: `ponte_rewrap_operator` NOINHERIT is established
  //      by the provisioner (step 2d below) after validating the required
  //      authority (CREATEROLE + ADMIN OPTION, or superuser, or avnadmin
  //      identity in aiven-direct mode). NOINHERIT is the ONLY attribute
  //      PONTE alters on any provider-managed login; no other provider-managed
  //      login attribute is changed.
  steps.push({
    id: "verify-role:provider-login-attributes",
    sql: `
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_LOGIN_ROLE}'
             AND (NOT rolcanlogin OR rolsuper OR rolcreatedb
                  OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION
      'ponte_app_login has unsafe attributes (LOGIN/superuser/CREATEDB/CREATEROLE/REPLICATION/BYPASSRLS); reconcile via the provider control plane';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${MIGRATOR_ROLE}'
             AND (NOT rolcanlogin OR rolsuper OR rolcreatedb
                  OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION
      'ponte_migrator has unsafe attributes (LOGIN/superuser/CREATEDB/CREATEROLE/REPLICATION/BYPASSRLS); reconcile via the provider control plane';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${REWRAP_OPERATOR_ROLE}'
             AND (NOT rolcanlogin OR rolsuper OR rolcreatedb
                  OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION
      'ponte_rewrap_operator has unsafe attributes (LOGIN/superuser/CREATEDB/CREATEROLE/REPLICATION/BYPASSRLS); reconcile via the provider control plane';
  END IF;
END $$;`,
  });

  // (2c) Read-only verification of `pg_db_role_setting` for each provider
  //      login. PONTE does not alter provider-managed login attributes
  //      (LOGIN, SUPERUSER, CREATEDB, CREATEROLE, REPLICATION, BYPASSRLS) —
  //      the only exception is the narrow NOINHERIT reconciliation for
  //      `ponte_rewrap_operator` (step 2d), which is established after
  //      validating the required authority. Even though the Aiven service
  //      administrator holds ADMIN OPTION on provider logins (observed
  //      membership: grantor=postgres, ADMIN=true, INHERIT=true, SET=true),
  //      provider-managed identities must be reconciled through the provider
  //      control plane, not by SQL. Instead, inspect the catalogue for
  //      role-specific default `role=` settings. An unsafe default role
  //      setting fails closed; an unrelated safe setting (e.g. `search_path`)
  //      does not.
  steps.push({
    id: "verify-role:provider-login-db-role-setting",
    sql: `
DO $$ DECLARE
  unsafe boolean;
BEGIN
  SELECT INTO unsafe EXISTS (
    SELECT 1 FROM pg_db_role_setting s
    JOIN pg_roles ro ON ro.oid = s.setrole
    WHERE ro.rolname = ANY(ARRAY[
      '${APP_LOGIN_ROLE}',
      '${MIGRATOR_ROLE}',
      '${REWRAP_OPERATOR_ROLE}'
    ])
      AND s.setconfig IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM unnest(s.setconfig) AS entry
        WHERE entry LIKE 'role=%'
      )
  );
  IF unsafe THEN
    RAISE EXCEPTION
      'Provider-managed login has an unsafe role-specific default role setting in pg_db_role_setting; reconcile via the provider control plane';
  END IF;
END $$;`,
  });

  // (2c2) Exact, bidirectional membership preflight. Read-only, and before
  //       the first mutation of the phase.
  steps.push(
    managedRoleMembershipGuard(MEMBERSHIP_PREFLIGHT_STEP, {
      requirePermanent: false,
      allowOwnElevation: true,
    }),
  );

  // (2d) NOINHERIT establishment for `ponte_rewrap_operator`. The live
  //      Aiven creation process has not been shown to create the rewrap
  //      login with NOINHERIT — the observed `ponte_app_login` has
  //      INHERIT=true, and the provider may create `ponte_rewrap_operator`
  //      with the PostgreSQL default (INHERIT=true) as well. This step
  //      establishes NOINHERIT through the non-superuser administrator's
  //      actual CREATEROLE + ADMIN OPTION authority, per PostgreSQL 18
  //      role-alteration permissions: a CREATEROLE user can alter most
  //      properties of non-superuser, non-replication roles on which it
  //      holds ADMIN OPTION, and INHERIT/NOINHERIT is an ALTER ROLE
  //      attribute.
  //
  //      When `aivenDirect` is true, the non-superuser provisioner must
  //      be the Aiven service administrator (`avnadmin`) — no arbitrary
  //      CREATEROLE administrator satisfies the Aiven-specific identity
  //      condition. The Neon superuser provisioning path (aivenDirect
  //      false/absent) bypasses the identity check entirely.
  //
  //      The step: (1) confirms `ponte_rewrap_operator` exists, (2) confirms
  //      it is not SUPERUSER or REPLICATION, (3) confirms the connected
  //      administrator has CREATEROLE (or is a superuser), (4) confirms the
  //      administrator has ADMIN OPTION on `ponte_rewrap_operator` (or is
  //      a superuser), (5) when `aivenDirect`, confirms the non-superuser
  //      provisioner is `avnadmin`, (6) executes `ALTER ROLE
  //      ponte_rewrap_operator NOINHERIT`, and (7) reads the catalog back
  //      to verify `rolinherit=false`. It fails closed if any check fails
  //      or the ALTER does not take effect. Only NOINHERIT is altered —
  //      never LOGIN, SUPERUSER, CREATEDB, CREATEROLE, REPLICATION, or
  //      BYPASSRLS.
  steps.push({
    id: "establish-role:rewrap-operator-noinherit",
    sql: `
DO $$\nDECLARE\n  is_superuser boolean;\nBEGIN\n  -- (1) Confirm ponte_rewrap_operator exists.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${REWRAP_OPERATOR_ROLE}') THEN
    RAISE EXCEPTION
      'ponte_rewrap_operator does not exist; create it through the provider control plane before provisioning';
  END IF;

  -- (2) Confirm it is not SUPERUSER or REPLICATION. ALTER ROLE NOINHERIT
  --     is permitted on non-superuser, non-replication roles.
  IF EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = '${REWRAP_OPERATOR_ROLE}'
      AND (rolsuper OR rolreplication)
  ) THEN
    RAISE EXCEPTION
      'ponte_rewrap_operator must not be SUPERUSER or REPLICATION before NOINHERIT reconciliation';
  END IF;

  -- Determine whether the provisioner is a superuser.
  SELECT INTO is_superuser rolsuper
    FROM pg_roles WHERE rolname = current_user;

  -- (3+4) For non-superuser provisioners, verify CREATEROLE and ADMIN
  --      OPTION on ponte_rewrap_operator. A superuser bypasses both
  --      checks (superusers can alter any role without ADMIN OPTION).
  IF NOT is_superuser THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_roles WHERE rolname = current_user AND rolcreaterole
    ) THEN
      RAISE EXCEPTION
        'connected administrator does not have CREATEROLE; cannot establish NOINHERIT on ponte_rewrap_operator';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members am
      WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole
        AND am.member = current_user::regrole
        AND am.admin_option = true
    ) THEN
      RAISE EXCEPTION
        'connected administrator has no ADMIN OPTION on ponte_rewrap_operator; cannot establish NOINHERIT';
    END IF;
    ${
      aivenDirect
        ? `-- (5) Aiven-direct mode: the non-superuser provisioner must be
    --      the Aiven service administrator (avnadmin). No other CREATEROLE
    --      administrator satisfies the Aiven-specific identity condition.
    IF current_user <> '${AIVEN_ADMIN_ROLE}' THEN
      RAISE EXCEPTION
        'Aiven-direct NOINHERIT reconciliation requires the avnadmin provisioning identity; connected as %', current_user;
    END IF;`
        : `-- (5) Neon superuser path: no Aiven identity check required.`
    }
  END IF;

  -- (6) Establish NOINHERIT. Only NOINHERIT is set — no other attribute.
  ALTER ROLE ${REWRAP_OPERATOR_ROLE} NOINHERIT;

  -- (7) Read the catalog back and verify rolinherit=false.
  IF EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = '${REWRAP_OPERATOR_ROLE}' AND rolinherit
  ) THEN
    RAISE EXCEPTION
      'ponte_rewrap_operator NOINHERIT reconciliation failed: rolinherit is still true after ALTER ROLE';
  END IF;
END $$;`,
  });

  // (3) SQL-managed group roles. `CREATE ROLE` is not idempotent, so each is
  //     guarded. These four roles are created by the non-superuser CREATEROLE
  //     administrator and are the ONLY roles Phase 1 creates through SQL.
  //     Provider-managed logins are never created here.
  steps.push(
    createRoleStatement(OWNER_ROLE, `NOLOGIN ${ROLE_HARDENING_ATTRIBUTES}`),
  );
  steps.push(
    createRoleStatement(APP_ROLE, `NOLOGIN ${ROLE_HARDENING_ATTRIBUTES}`),
  );
  steps.push(
    createRoleStatement(
      ROUTING_LOCK_ROLE,
      `NOLOGIN ${ROLE_HARDENING_ATTRIBUTES}`,
    ),
  );
  steps.push(
    createRoleStatement(
      DEK_REWRAP_ROLE,
      `NOLOGIN ${ROLE_HARDENING_ATTRIBUTES}`,
    ),
  );
  // PR-A: the two anchor-submission roles. The transition role mirrors the
  // routing-lock NOLOGIN owner template; the operator is the first
  // SQL-created LOGIN identity and carries NOINHERIT at creation so no
  // membership it later acquires can flow privileges into it by inheritance.
  steps.push(
    createRoleStatement(
      ANCHOR_TRANSITION_ROLE,
      `NOLOGIN ${ROLE_HARDENING_ATTRIBUTES}`,
    ),
  );
  steps.push(
    createRoleStatement(
      ANCHOR_OPERATOR_ROLE,
      `LOGIN NOINHERIT ${ROLE_HARDENING_ATTRIBUTES}`,
    ),
  );
  // PR-C: the two trusted-confirmation roles (Phase 2C.4, migration 018).
  // The function owner mirrors the transition NOLOGIN template but carries
  // NOINHERIT at creation as well — it must never inherit privileges from
  // any membership, present or future. The confirmer is the second
  // SQL-created LOGIN identity and, like the operator, carries NOINHERIT
  // at creation for the same load-bearing reason: without it the
  // EXECUTE-only identity would inherit the privileges of any parent role
  // it was (incorrectly) granted membership in.
  steps.push(
    createRoleStatement(
      ANCHOR_CONFIRM_ROLE,
      `NOLOGIN NOINHERIT ${ROLE_HARDENING_ATTRIBUTES}`,
    ),
  );
  steps.push(
    createRoleStatement(
      ANCHOR_CONFIRMER_ROLE,
      `LOGIN NOINHERIT ${ROLE_HARDENING_ATTRIBUTES}`,
    ),
  );

  // (3b) Correct existing SQL-managed group-role attributes. The ALTER ROLE
  //      includes the attributes the Aiven-like CREATEROLE+CREATEDB+REPLICATION
  //      administrator can actually change (it has automatic ADMIN OPTION on
  //      roles it created): NOLOGIN, NOINHERIT, NOCREATEDB, NOCREATEROLE,
  //      NOREPLICATION. NOSUPERUSER and NOBYPASSRLS are NOT in the ALTER —
  //      a non-superuser admin cannot change SUPERUSER (42501: "Only roles
  //      with the SUPERUSER attribute may change the SUPERUSER attribute")
  //      and cannot change BYPASSRLS when it does not possess BYPASSRLS
  //      (42501: "Only roles with the BYPASSRLS attribute may change the
  //      BYPASSRLS attribute"). These two are verified read-only below.
  steps.push({
    id: "alter-role:owner",
    sql: `ALTER ROLE ${OWNER_ROLE} NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION;`,
  });
  steps.push({
    id: "alter-role:app",
    sql: `ALTER ROLE ${APP_ROLE} NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION;`,
  });
  // PR-A: the anchor-submission roles get the same attribute correction.
  // `LOGIN` on the operator is part of the approved identity (it is the
  // PR-B CLI login), so it is restated here rather than stripped.
  steps.push({
    id: "alter-role:anchor-transition",
    sql: `ALTER ROLE ${ANCHOR_TRANSITION_ROLE} NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION;`,
  });
  steps.push({
    id: "alter-role:anchor-operator",
    sql: `ALTER ROLE ${ANCHOR_OPERATOR_ROLE} LOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION;`,
  });
  // PR-C: the confirmation boundary roles get the same attribute
  // correction. `LOGIN` on the confirmer is part of the approved identity
  // (it is the future confirmation worker's login), so it is restated here
  // rather than stripped; `NOLOGIN` on the function owner is restated for
  // the same reason the owner/app rows are.
  steps.push({
    id: "alter-role:anchor-confirm",
    sql: `ALTER ROLE ${ANCHOR_CONFIRM_ROLE} NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION;`,
  });
  steps.push({
    id: "alter-role:anchor-confirmer",
    sql: `ALTER ROLE ${ANCHOR_CONFIRMER_ROLE} LOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION;`,
  });

  // (3c) Read-only verification of NOSUPERUSER and NOBYPASSRLS for the two
  //      SQL-managed group roles that receive ALTER ROLE above. These two
  //      attributes cannot be changed by a non-superuser CREATEROLE
  //      administrator, so they are verified through the catalogue and fail
  //      closed if incorrect.
  steps.push({
    id: "verify-role:group-role-nosuperuser-nobypassrls",
    sql: `
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${OWNER_ROLE}'
             AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION
      'ponte_owner has SUPERUSER or BYPASSRLS enabled; reconcile the role manually';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}'
             AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION
      'ponte_app has SUPERUSER or BYPASSRLS enabled; reconcile the role manually';
  END IF;
END $$;`,
  });

  // (3d) Phase 2C.3: existing-role reconciliation for `ponte_routing_lock`.
  //      An existing role is never silently altered, dropped, or recreated.
  //      Dangerous attributes, an unexpected member, or a parent membership
  //      fail explicitly. The expected members are `ponte_owner` (permanent,
  //      INHERIT FALSE SET TRUE) and `current_user` (the CREATEROLE
  //      administrator's automatic ADMIN OPTION membership). The
  //      `ponte_owner` membership options are re-stated by the grant below.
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
        AND am.member <> current_user::regrole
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

  // (3e) Phase 2D.2.3: existing-role reconciliation for `ponte_dek_rewrap`.
  //      Same fail-explicit pattern. The `rolinherit` attribute is the
  //      PostgreSQL default (`true`) and is deliberately NOT checked: the
  //      role is NOLOGIN and a leaf.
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
        AND am.member <> current_user::regrole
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

  // (3e2) PR-A: existing-role reconciliation for `ponte_anchor_transition`.
  //       Same fail-explicit pattern as `ponte_routing_lock`: dangerous
  //       attributes, unexpected members (only `ponte_owner` and the
  //       creating administrator's automatic ADMIN OPTION), and no parent
  //       memberships.
  steps.push({
    id: "reconcile-role:anchor-transition",
    sql: `
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ANCHOR_TRANSITION_ROLE}') THEN
    IF EXISTS (
      SELECT 1 FROM pg_roles r
      WHERE r.rolname = '${ANCHOR_TRANSITION_ROLE}'
        AND (r.rolcanlogin OR r.rolsuper OR r.rolcreatedb
             OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
    ) THEN
      RAISE EXCEPTION
        'ponte_anchor_transition exists with dangerous attributes (LOGIN/superuser/CREATEDB/CREATEROLE/REPLICATION/BYPASSRLS); reconcile the role manually';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_auth_members am
      WHERE am.roleid = '${ANCHOR_TRANSITION_ROLE}'::regrole
        AND am.member <> '${OWNER_ROLE}'::regrole
        AND am.member <> current_user::regrole
    ) THEN
      RAISE EXCEPTION
        'ponte_anchor_transition has unexpected members; reconcile the role manually';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_auth_members am
      WHERE am.member = '${ANCHOR_TRANSITION_ROLE}'::regrole
    ) THEN
      RAISE EXCEPTION
        'ponte_anchor_transition must be a leaf role with no parent memberships; reconcile the role manually';
    END IF;
  END IF;
END $$;`,
  });

  // (3e3) PR-A: existing-role reconciliation for `ponte_anchor_operator`.
  //       NOINHERIT and LOGIN are load-bearing for a LOGIN operator: without
  //       NOINHERIT the operator would inherit the privileges of any parent
  //       role it is (incorrectly) granted membership in. Membership policy:
  //       only `ponte_owner` (permanent, SET-only) and the creating
  //       administrator's automatic ADMIN OPTION; leaf in both directions.
  steps.push({
    id: "reconcile-role:anchor-operator",
    sql: `
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ANCHOR_OPERATOR_ROLE}') THEN
    IF EXISTS (
      SELECT 1 FROM pg_roles r
      WHERE r.rolname = '${ANCHOR_OPERATOR_ROLE}'
        AND (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole
             OR r.rolreplication OR r.rolbypassrls)
    ) THEN
      RAISE EXCEPTION
        'ponte_anchor_operator exists with dangerous attributes (superuser/CREATEDB/CREATEROLE/REPLICATION/BYPASSRLS); reconcile the role manually';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_roles r
      WHERE r.rolname = '${ANCHOR_OPERATOR_ROLE}'
        AND r.rolcanlogin
    ) THEN
      RAISE EXCEPTION
        'ponte_anchor_operator must be a LOGIN role; reconcile the role manually';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_roles r
      WHERE r.rolname = '${ANCHOR_OPERATOR_ROLE}'
        AND r.rolinherit
    ) THEN
      RAISE EXCEPTION
        'ponte_anchor_operator exists with INHERIT enabled; reconcile the role manually';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_auth_members am
      WHERE am.roleid = '${ANCHOR_OPERATOR_ROLE}'::regrole
        AND am.member <> '${OWNER_ROLE}'::regrole
        AND am.member <> current_user::regrole
    ) THEN
      RAISE EXCEPTION
        'ponte_anchor_operator has unexpected members; reconcile the role manually';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_auth_members am
      WHERE am.member = '${ANCHOR_OPERATOR_ROLE}'::regrole
    ) THEN
      RAISE EXCEPTION
        'ponte_anchor_operator must be a leaf role with no parent memberships; reconcile the role manually';
    END IF;
  END IF;
END $$;`,
  });

  // (3e4) PR-C: existing-role reconciliation for `ponte_anchor_confirm`
  //       (the migration-018 SECURITY DEFINER function owner). An existing
  //       role is never silently altered, dropped, or recreated. Dangerous
  //       attributes, LOGIN (the owner must stay NOLOGIN), INHERIT
  //       enabled, an unexpected member, or a parent membership fail
  //       explicitly. The expected members are `ponte_owner` (permanent,
  //       INHERIT FALSE SET TRUE — the transfer membership) and
  //       `current_user` (the CREATEROLE administrator's automatic ADMIN
  //       OPTION membership); the `ponte_owner` membership options are
  //       re-stated by the membership step below.
  steps.push({
    id: "reconcile-role:anchor-confirm",
    sql: `
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ANCHOR_CONFIRM_ROLE}') THEN
    IF EXISTS (
      SELECT 1 FROM pg_roles r
      WHERE r.rolname = '${ANCHOR_CONFIRM_ROLE}'
        AND (r.rolcanlogin OR r.rolsuper OR r.rolcreatedb
             OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
    ) THEN
      RAISE EXCEPTION
        'ponte_anchor_confirm exists with dangerous attributes (LOGIN/superuser/CREATEDB/CREATEROLE/REPLICATION/BYPASSRLS); reconcile the role manually';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_roles r
      WHERE r.rolname = '${ANCHOR_CONFIRM_ROLE}'
        AND r.rolinherit
    ) THEN
      RAISE EXCEPTION
        'ponte_anchor_confirm exists with INHERIT enabled; reconcile the role manually';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_auth_members am
      WHERE am.roleid = '${ANCHOR_CONFIRM_ROLE}'::regrole
        AND am.member <> '${OWNER_ROLE}'::regrole
        AND am.member <> current_user::regrole
    ) THEN
      RAISE EXCEPTION
        'ponte_anchor_confirm has unexpected members; reconcile the role manually';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_auth_members am
      WHERE am.member = '${ANCHOR_CONFIRM_ROLE}'::regrole
    ) THEN
      RAISE EXCEPTION
        'ponte_anchor_confirm must be a leaf role with no parent memberships; reconcile the role manually';
    END IF;
  END IF;
END $$;`,
  });

  // (3e5) PR-C: existing-role reconciliation for `ponte_anchor_confirmer`,
  //       the EXECUTE-only LOGIN identity. NOINHERIT and LOGIN are
  //       load-bearing: without NOINHERIT the confirmer would inherit the
  //       privileges of any parent role it is (incorrectly) granted
  //       membership in, which would break the EXECUTE-only boundary.
  //       Membership policy: only `ponte_owner` (permanent, SET-only) and
  //       the creating administrator's automatic ADMIN OPTION; leaf in both
  //       directions — the confirmer must never hold or receive any other
  //       membership, so it can never SET ROLE to a privileged identity.
  steps.push({
    id: "reconcile-role:anchor-confirmer",
    sql: `
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ANCHOR_CONFIRMER_ROLE}') THEN
    IF EXISTS (
      SELECT 1 FROM pg_roles r
      WHERE r.rolname = '${ANCHOR_CONFIRMER_ROLE}'
        AND (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole
             OR r.rolreplication OR r.rolbypassrls)
    ) THEN
      RAISE EXCEPTION
        'ponte_anchor_confirmer exists with dangerous attributes (superuser/CREATEDB/CREATEROLE/REPLICATION/BYPASSRLS); reconcile the role manually';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_roles r
      WHERE r.rolname = '${ANCHOR_CONFIRMER_ROLE}'
        AND r.rolcanlogin
    ) THEN
      RAISE EXCEPTION
        'ponte_anchor_confirmer must be a LOGIN role; reconcile the role manually';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_roles r
      WHERE r.rolname = '${ANCHOR_CONFIRMER_ROLE}'
        AND r.rolinherit
    ) THEN
      RAISE EXCEPTION
        'ponte_anchor_confirmer exists with INHERIT enabled; reconcile the role manually';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_auth_members am
      WHERE am.roleid = '${ANCHOR_CONFIRMER_ROLE}'::regrole
        AND am.member <> '${OWNER_ROLE}'::regrole
        AND am.member <> current_user::regrole
    ) THEN
      RAISE EXCEPTION
        'ponte_anchor_confirmer has unexpected members; reconcile the role manually';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_auth_members am
      WHERE am.member = '${ANCHOR_CONFIRMER_ROLE}'::regrole
    ) THEN
      RAISE EXCEPTION
        'ponte_anchor_confirmer must be a leaf role with no parent memberships; reconcile the role manually';
    END IF;
  END IF;
END $$;`,
  });

  // (3f) Phase 2D.2.3: existing-role reconciliation for `ponte_rewrap_operator`.
  //      This is a PROVIDER-MANAGED login — it is NOT created by SQL. The
  //      reconciliation verifies NOINHERIT (load-bearing), dangerous
  //      attributes, LOGIN, and the membership policy: exactly one member —
  //      the Aiven service administrator (`avnadmin`, observed Aiven
  //      membership pattern) — with no parent memberships. The strict
  //      NOINHERIT requirement is preserved; it is NOT replaced by a
  //      zero-membership compensation design.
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
    -- Membership policy: allow exactly one member — the Aiven service
    -- administrator (explicitly identified as avnadmin, not an arbitrary
    -- current_user) — with the observed Aiven ADMIN OPTION membership
    -- (ADMIN=true, INHERIT=true, SET=true, grantor=postgres superuser).
    -- Reject every other member, EXCEPT the current provisioner's own
    -- automatic ADMIN OPTION (PostgreSQL auto-grants ADMIN OPTION to a
    -- CREATEROLE user on every role it creates). That exemption is limited
    -- to the exact automatic row: ADMIN only, no INHERIT, no SET, granted
    -- by the bootstrap superuser.
    -- The Aiven bootstrap superuser (postgres) is also permitted as a
    -- member ONLY when it is a superuser: it holds ADMIN OPTION on each
    -- provider login as the prerequisite for the GRANTED BY grantor
    -- identity, and in production it is the current_user (bootstrap
    -- superuser) that the check above already allows. A non-superuser
    -- postgres membership is anomalous and must be rejected.
    IF EXISTS (
      SELECT 1 FROM pg_auth_members am
      JOIN pg_roles m ON m.oid = am.member
      WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole
        AND m.rolname <> '${AIVEN_ADMIN_ROLE}'
        AND NOT (m.rolname = current_user AND ${AUTOMATIC_ADMIN_ROW})
        AND NOT (m.rolname = '${AIVEN_GRANTOR_ROLE}' AND m.rolsuper)
    ) THEN
      RAISE EXCEPTION
        'ponte_rewrap_operator has unexpected members; reconcile the role manually';
    END IF;
    -- If the Aiven administrator membership exists, verify its exact options,
    -- the expected grantor identity (postgres), AND that the grantor is a
    -- superuser. Every row for the permitted administrator must match —
    -- multiple conflicting rows fail closed.
    IF EXISTS (
      SELECT 1 FROM pg_auth_members am
      JOIN pg_roles g ON g.oid = am.grantor
      WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole
        AND am.member = (SELECT oid FROM pg_roles WHERE rolname = '${AIVEN_ADMIN_ROLE}')
        AND NOT (am.admin_option = true
                 AND am.inherit_option = true
                 AND am.set_option = true
                 AND g.rolname = '${AIVEN_GRANTOR_ROLE}'
                 AND g.rolsuper)
    ) THEN
      RAISE EXCEPTION
        'ponte_rewrap_operator has an Aiven administrator membership with unexpected options or an unexpected grantor; reconcile via the provider control plane';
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

  // (4) Automatic ADMIN OPTION membership reconciliation for SQL-managed
  //     group roles. PostgreSQL automatically grants ADMIN OPTION to a
  //     non-superuser CREATEROLE administrator on every role it creates.
  //     The expected row is: grantor = session_user (current_user), the
  //     specific group role, ADMIN=true, INHERIT=false, SET=false. An empty
  //     `createrole_self_grant` setting does NOT eliminate this automatic
  //     ADMIN OPTION.
  //
  //     When the provisioner IS a superuser, no ADMIN OPTION row is created
  //     (superusers bypass all privilege checks), so the check is skipped
  //     for superusers. For non-superuser provisioners, the ADMIN OPTION
  //     row must exist with the exact expected options.
  steps.push({
    id: "verify-role:admin-membership",
    sql: `
DO $$
DECLARE
  is_superuser boolean;
BEGIN
  SELECT INTO is_superuser rolsuper
    FROM pg_roles WHERE rolname = current_user;

  IF NOT is_superuser THEN
    -- Non-superuser CREATEROLE admin: verify ADMIN OPTION on each
    -- SQL-managed group role.
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members
      WHERE roleid = '${OWNER_ROLE}'::regrole
        AND member = current_user::regrole
        AND admin_option = true
        AND inherit_option = false
        AND set_option = false
    ) THEN
      RAISE EXCEPTION
        'Missing automatic ADMIN OPTION: current_user (%) has no ADMIN=true, INHERIT=false, SET=false membership on %',
        current_user, '${OWNER_ROLE}';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members
      WHERE roleid = '${APP_ROLE}'::regrole
        AND member = current_user::regrole
        AND admin_option = true
        AND inherit_option = false
        AND set_option = false
    ) THEN
      RAISE EXCEPTION
        'Missing automatic ADMIN OPTION: current_user (%) has no ADMIN=true, INHERIT=false, SET=false membership on %',
        current_user, '${APP_ROLE}';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members
      WHERE roleid = '${ROUTING_LOCK_ROLE}'::regrole
        AND member = current_user::regrole
        AND admin_option = true
        AND inherit_option = false
        AND set_option = false
    ) THEN
      RAISE EXCEPTION
        'Missing automatic ADMIN OPTION: current_user (%) has no ADMIN=true, INHERIT=false, SET=false membership on %',
        current_user, '${ROUTING_LOCK_ROLE}';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_auth_members
      WHERE roleid = '${DEK_REWRAP_ROLE}'::regrole
        AND member = current_user::regrole
        AND admin_option = true
        AND inherit_option = false
        AND set_option = false
    ) THEN
      RAISE EXCEPTION
        'Missing automatic ADMIN OPTION: current_user (%) has no ADMIN=true, INHERIT=false, SET=false membership on %',
        current_user, '${DEK_REWRAP_ROLE}';
    END IF;
  END IF; -- IF NOT is_superuser

  -- Fail closed on unexpected ADMIN-only memberships from other identities.
  -- The permanent non-ADMIN memberships (app_login→app, migrator→owner,
  -- owner→routing_lock) are not ADMIN OPTION, so they are not flagged here.
  -- This check runs regardless of whether the provisioner is a superuser.
  IF EXISTS (
    SELECT 1 FROM pg_auth_members am
    JOIN pg_roles m ON m.oid = am.member
    WHERE am.roleid = ANY(ARRAY[
      '${OWNER_ROLE}'::regrole,
      '${APP_ROLE}'::regrole,
      '${ROUTING_LOCK_ROLE}'::regrole,
      '${DEK_REWRAP_ROLE}'::regrole
    ])
      AND am.admin_option = true
      AND m.rolname <> current_user
  ) THEN
    RAISE EXCEPTION
      'Unexpected ADMIN-only membership on a SQL-managed group role from a non-administrator identity; reconcile manually';
  END IF;
END $$;`,
  });

  // (5) Membership options, stated on every run. A bare `GRANT` leaves stored
  //     options untouched, so they are explicit here. Drifted options do not
  //     reach this point: the membership preflight has already rejected them.
  //     These are the ONLY permanent memberships in the PONTE identity graph.
  steps.push({
    id: "membership:app-login",
    sql: `GRANT ${APP_ROLE} TO ${APP_LOGIN_ROLE} WITH INHERIT TRUE, SET FALSE;`,
  });
  steps.push({
    id: "membership:migrator",
    sql: `GRANT ${OWNER_ROLE} TO ${MIGRATOR_ROLE} WITH INHERIT FALSE, SET TRUE;`,
  });
  steps.push({
    id: "membership:routing-lock",
    sql: `GRANT ${ROUTING_LOCK_ROLE} TO ${OWNER_ROLE} WITH INHERIT FALSE, SET TRUE;`,
  });
  // PR-A: the migration-008-style memberships. `ponte_owner` must be a
  // member of `ponte_anchor_transition` (SET-only) BEFORE migration 017 runs
  // — the `ALTER FUNCTION ... OWNER TO ponte_anchor_transition` transfer
  // requires it. The operator membership is the same SET-only shape so the
  // owner identity (and the test suite, via `ponte_migrator` → `ponte_owner`)
  // may assume the operator without any privilege flowing the other way:
  // INHERIT FALSE keeps the operator's EXECUTE grants out of `ponte_owner`,
  // and the operator remains a leaf with no parent memberships.
  steps.push({
    id: "membership:anchor-transition",
    sql: `GRANT ${ANCHOR_TRANSITION_ROLE} TO ${OWNER_ROLE} WITH INHERIT FALSE, SET TRUE;`,
  });
  steps.push({
    id: "membership:anchor-operator",
    sql: `GRANT ${ANCHOR_OPERATOR_ROLE} TO ${OWNER_ROLE} WITH INHERIT FALSE, SET TRUE;`,
  });
  // PR-C: the migration-018 ownership-transfer membership — `ponte_owner`
  // in `ponte_anchor_confirm` WITH INHERIT FALSE, SET TRUE, exactly the
  // migration-008/017 prerequisite, and the ONLY administrative
  // relationship the confirmation boundary adds. `SET TRUE` on every hop is
  // what makes the transfer (and a future re-transfer) reachable as
  // `ponte_owner`. The confirmer deliberately gets NO membership here: its
  // contract is a leaf with zero memberships in either direction.
  steps.push({
    id: "membership:anchor-confirm",
    sql: `GRANT ${ANCHOR_CONFIRM_ROLE} TO ${OWNER_ROLE} WITH INHERIT FALSE, SET TRUE;`,
  });

  // (5b) Read-only verification of provider-login membership relationships.
  //      After the grants above, verify the exact membership options for each
  //      provider login. Fail closed on any deviation or unexpected member.
  steps.push({
    id: "verify-role:provider-login-memberships",
    sql: `
DO $$ BEGIN
  -- ponte_app_login: membership in ponte_app, INHERIT=true, SET=false
  IF NOT EXISTS (
    SELECT 1 FROM pg_auth_members
    WHERE roleid = '${APP_ROLE}'::regrole
      AND member = '${APP_LOGIN_ROLE}'::regrole
      AND inherit_option = true
      AND set_option = false
  ) THEN
    RAISE EXCEPTION
      'ponte_app_login membership in ponte_app must have INHERIT=true, SET=false; reconcile manually';
  END IF;
  -- ponte_migrator: membership in ponte_owner, INHERIT=false, SET=true
  IF NOT EXISTS (
    SELECT 1 FROM pg_auth_members
    WHERE roleid = '${OWNER_ROLE}'::regrole
      AND member = '${MIGRATOR_ROLE}'::regrole
      AND inherit_option = false
      AND set_option = true
  ) THEN
    RAISE EXCEPTION
      'ponte_migrator membership in ponte_owner must have INHERIT=false, SET=true; reconcile manually';
  END IF;
  -- ponte_rewrap_operator: allow exactly one member — the Aiven service
  -- administrator (explicitly identified as avnadmin, not an arbitrary
  -- current_user) with the observed Aiven ADMIN OPTION membership.
  -- Reject every other member, EXCEPT the current provisioner's own
  -- automatic ADMIN OPTION (PostgreSQL auto-grants ADMIN OPTION to a
  -- CREATEROLE user on every role it creates). No parent memberships
  -- allowed.
  IF EXISTS (
    SELECT 1 FROM pg_auth_members am
    JOIN pg_roles m ON m.oid = am.member
    WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole
      AND m.rolname <> '${AIVEN_ADMIN_ROLE}'
      AND NOT (m.rolname = current_user AND ${AUTOMATIC_ADMIN_ROW})
      AND NOT (m.rolname = '${AIVEN_GRANTOR_ROLE}' AND m.rolsuper)
  ) THEN
    RAISE EXCEPTION
      'ponte_rewrap_operator has unexpected members; reconcile the role manually';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members am
    JOIN pg_roles g ON g.oid = am.grantor
    WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole
      AND am.member = (SELECT oid FROM pg_roles WHERE rolname = '${AIVEN_ADMIN_ROLE}')
      AND NOT (am.admin_option = true
               AND am.inherit_option = true
               AND am.set_option = true
               AND g.rolname = '${AIVEN_GRANTOR_ROLE}'
               AND g.rolsuper)
  ) THEN
    RAISE EXCEPTION
      'ponte_rewrap_operator has an Aiven administrator membership with unexpected options or an unexpected grantor; reconcile via the provider control plane';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members
    WHERE member = '${REWRAP_OPERATOR_ROLE}'::regrole
  ) THEN
    RAISE EXCEPTION
      'ponte_rewrap_operator must be a leaf role with no parent memberships; reconcile the role manually';
  END IF;
END $$;`,
  });

  // (6) Database ACL. `REVOKE ALL` first so that a database which still grants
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
  steps.push({
    id: "database:grant-rewrap-operator",
    sql: `GRANT CONNECT ON DATABASE ${quoteIdent(database)} TO ${REWRAP_OPERATOR_ROLE};`,
  });
  steps.push({
    id: "database:grant-anchor-operator",
    sql: `GRANT CONNECT ON DATABASE ${quoteIdent(database)} TO ${ANCHOR_OPERATOR_ROLE};`,
  });
  // PR-C: the confirmation worker's login needs CONNECT to reach the
  // database at all (Phase 1 revoked PUBLIC's CONNECT above), exactly like
  // the operator login. This is a transport-level grant only — the
  // confirmer's entire object-privilege surface remains EXECUTE on
  // `ponte_anchor_confirm(...)` (migration 018 + Phase 2).
  steps.push({
    id: "database:grant-anchor-confirmer",
    sql: `GRANT CONNECT ON DATABASE ${quoteIdent(database)} TO ${ANCHOR_CONFIRMER_ROLE};`,
  });

  // (7) Owner schema privileges. `ponte_owner` owns the objects; it is NOLOGIN
  //     and reaches the database only through `ponte_migrator`.
  steps.push({
    id: "schema:owner",
    sql: `GRANT USAGE, CREATE ON SCHEMA ${PONTE_SCHEMA} TO ${OWNER_ROLE};`,
  });
  // (7c) PR-A: the anchor operator's schema reachability. USAGE only — CREATE
  //      is never granted to the operator. Runs as the connecting
  //      administrator (the database owner), the same context as
  //      `schema:owner` above.
  steps.push({
    id: "schema:anchor-operator",
    sql: `GRANT USAGE ON SCHEMA ${PONTE_SCHEMA} TO ${ANCHOR_OPERATOR_ROLE};`,
  });
  // (7d) PR-C: the confirmer's schema reachability — USAGE only, never
  //      CREATE, so referencing `public.ponte_anchor_confirm(...)` does not
  //      depend on the default PUBLIC USAGE surviving a future hardening
  //      of the schema (the operator precedent). The function-owner role
  //      receives its own USAGE grant in migration 018.
  steps.push({
    id: "schema:anchor-confirmer",
    sql: `GRANT USAGE ON SCHEMA ${PONTE_SCHEMA} TO ${ANCHOR_CONFIRMER_ROLE};`,
  });

  // (7b) Verify the schema grant is effective. A successful SQL response alone
  //      is not sufficient evidence — verify `ponte_owner` effectively holds
  //      USAGE and CREATE on the schema via `has_schema_privilege`. Fail
  //      closed if the grant was ineffective.
  steps.push({
    id: "verify-role:schema-owner-effective",
    sql: `
DO $$ BEGIN
  IF NOT has_schema_privilege('${OWNER_ROLE}', '${PONTE_SCHEMA}', 'USAGE')
     OR NOT has_schema_privilege('${OWNER_ROLE}', '${PONTE_SCHEMA}', 'CREATE') THEN
    RAISE EXCEPTION
      'ponte_owner does not effectively hold USAGE, CREATE on schema %; the schema grant was ineffective',
      '${PONTE_SCHEMA}';
  END IF;
END $$;`,
  });

  // (8) Scratch-schema capability. `scripts/test-migrations.ts` creates four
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

  // (9) Default-function hardening. `ALTER DEFAULT PRIVILEGES` must run under
  //     the `ponte_owner` context. Snapshot any pre-existing ADMIN-OPTION-only
  //     membership before the temporary self-grant: on a superuser connection
  //     PostgreSQL can record the new grant under the same grantor and update
  //     that existing row instead of creating a second one. Cleanup removes
  //     every SET-enabled row for this member/role, across all grantors, and
  //     restores a snapshotted ADMIN-OPTION-only row if the GRANT changed it.
  //     The temporary table is transaction-local (ON COMMIT DROP), so a
  //     failure rolls back both the grant and the snapshot.
  steps.push({
    id: "default-privileges:revoke-public-execute",
    sql: `
CREATE TEMP TABLE ponte_membership_snapshot ON COMMIT DROP AS
SELECT am.grantor, am.admin_option, am.inherit_option, am.set_option
  FROM pg_auth_members am
 WHERE am.roleid = '${OWNER_ROLE}'::regrole
   AND am.member = current_user::regrole
   AND am.admin_option = true
   AND am.set_option = false;
GRANT ${OWNER_ROLE} TO current_user WITH INHERIT FALSE, SET TRUE;
SET LOCAL ROLE ${OWNER_ROLE};
ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER_ROLE}
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
RESET ROLE;
DO $$
DECLARE
  membership record;
  member_name text := current_user;
BEGIN
  -- A grant can be recorded against current_user, a provider grantor, or
  -- the bootstrap superuser. Remove every newly SET-enabled row, using its
  -- recorded grantor explicitly. Leave each pre-existing ADMIN-OPTION-only
  -- row alone; the exception is a superuser's grant which changed that same
  -- grantor row, handled by restoring its snapshotted options below.
  FOR membership IN
    SELECT am.grantor, pg_get_userbyid(am.grantor) AS grantor_name
      FROM pg_auth_members am
     WHERE am.roleid = '${OWNER_ROLE}'::regrole
       AND am.member = current_user::regrole
       AND am.set_option = true
     ORDER BY am.grantor
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_temp.ponte_membership_snapshot s
       WHERE s.grantor = membership.grantor
    ) THEN
      EXECUTE format('REVOKE %I FROM %I GRANTED BY %I',
                     '${OWNER_ROLE}', member_name, membership.grantor_name);
    END IF;
  END LOOP;

  -- A superuser grant may have updated the pre-existing ADMIN row because
  -- PostgreSQL records both grants under the bootstrap superuser. Restore
  -- only rows whose options actually changed; ordinary Aiven execution does
  -- not need to impersonate the provider's grantor.
  FOR membership IN
    SELECT s.*
      FROM pg_temp.ponte_membership_snapshot s
      JOIN pg_auth_members am
        ON am.roleid = '${OWNER_ROLE}'::regrole
       AND am.member = current_user::regrole
       AND am.grantor = s.grantor
     WHERE am.admin_option IS DISTINCT FROM s.admin_option
        OR am.inherit_option IS DISTINCT FROM s.inherit_option
        OR am.set_option IS DISTINCT FROM s.set_option
     ORDER BY s.grantor
  LOOP
    EXECUTE format(
      'GRANT %I TO %I WITH INHERIT %s, SET %s, ADMIN %s GRANTED BY %I',
      '${OWNER_ROLE}', member_name, membership.inherit_option::text,
      membership.set_option::text, membership.admin_option::text,
      pg_get_userbyid(membership.grantor)
    );
  END LOOP;
END $$;`,
  });

  // (10) Final membership verification. Strict: every approved edge exists
  //      and no temporary elevation row survived the phase.
  steps.push(
    managedRoleMembershipGuard(MEMBERSHIP_VERIFY_STEP, {
      requirePermanent: true,
      allowOwnElevation: false,
    }),
  );

  return steps;
}

/**
 * Phase 2 plan — the post-migration object privileges.
 *
 * Ordering is load-bearing: within each owner-context block the drift
 * `REVOKE`s run before the grants. `GRANT` is additive; without the revokes a
 * database provisioned by an earlier, broader design keeps every extra
 * privilege. The trigger-function revokes run after the drift revokes, and
 * target `PUBLIC` rather than `ponte_app`. Revoking `ALL` from the owner would
 * remove the owner's own `EXECUTE` and break trigger firing.
 *
 * Every drift revocation and grant runs in the context of the role that OWNS
 * the object (see `ownerBlock` below): `ponte_owner` owns the tables,
 * sequences and trigger functions; `ponte_routing_lock` owns the two lock
 * functions; `ponte_dek_rewrap` owns the four DEK functions. Splitting by
 * owner is mandatory, not stylistic: a single blanket `REVOKE ALL ON ALL
 * TABLES IN SCHEMA` executed by a non-owner fails on every table owned by
 * another role (42501), and a blanket function revoke silently skips functions
 * owned by other roles, leaving drift unrepaired. The only schema-level grant
 * (`USAGE` to `ponte_app`) runs as the connecting administrator, the database
 * owner, because `ponte_owner` holds USAGE without grant option.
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

  /**
   * Wraps a set of statements in a temporary, owner-specific role context.
   *
   * Phase 2 must run each privilege operation as the role that OWNS the
   * object: a role can only revoke or grant on objects it owns (or holds
   * grant option on). Running a blanket `REVOKE ALL ON ALL TABLES IN SCHEMA`
   * as the connecting administrator fails on every table owned by
   * `ponte_owner` (including `schema_migrations`) with 42501, because the
   * administrator owns none of them. The same silent-skip applies to
   * functions owned by a different role.
   *
   * Each block therefore:
   *   1. snapshots pre-existing ADMIN-OPTION-only memberships for the
   *      connecting identity, then creates its temporary SET-enabled grant;
   *   2. `SET LOCAL ROLE <role>` so the inner statements run as the owner;
   *   3. runs the inner statements;
   *   4. `RESET ROLE` back to the connecting identity;
   *   5. removes every SET-enabled membership for that identity/role, using
   *      each row's recorded grantor. If a superuser grant updated a valid
   *      ADMIN-OPTION-only row in place (same grantor), cleanup restores its
   *      original options instead of dropping it.
   *
   * The whole block is a single multi-statement query, i.e. one implicit
   * transaction. A failure rolls back the temporary grant and snapshot with
   * the inner statements; a success removes temporary rows before COMMIT. No
   * temporary membership survives a completed or failed Phase 2 run.
   */
  const ownerBlock = (
    role: string,
    id: string,
    inner: string,
  ): ProvisioningStep => ({
    id,
    sql: `CREATE TEMP TABLE ponte_membership_snapshot ON COMMIT DROP AS
SELECT am.grantor, am.admin_option, am.inherit_option, am.set_option
  FROM pg_auth_members am
 WHERE am.roleid = '${role}'::regrole
   AND am.member = current_user::regrole
   AND am.admin_option = true
   AND am.set_option = false;
GRANT ${role} TO current_user WITH INHERIT FALSE, SET TRUE;
SET LOCAL ROLE ${role};
${inner}
RESET ROLE;
DO $$
DECLARE
  membership record;
  member_name text := current_user;
BEGIN
  -- Remove every SET-enabled row for this member and target role. The
  -- recorded grantor can differ across rows, so iterate deterministically;
  -- ADMIN-OPTION-only rows from the snapshot are intentionally retained.
  FOR membership IN
    SELECT am.grantor, pg_get_userbyid(am.grantor) AS grantor_name
      FROM pg_auth_members am
     WHERE am.roleid = '${role}'::regrole
       AND am.member = current_user::regrole
       AND am.set_option = true
     ORDER BY am.grantor
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_temp.ponte_membership_snapshot s
       WHERE s.grantor = membership.grantor
    ) THEN
      EXECUTE format('REVOKE %I FROM %I GRANTED BY %I',
                     '${role}', member_name, membership.grantor_name);
    END IF;
  END LOOP;

  -- A superuser's temporary grant may update an existing membership row
  -- under the same grantor. Restore that row's exact prior options rather
  -- than revoking the legitimate ADMIN OPTION membership.
  FOR membership IN
    SELECT s.*
      FROM pg_temp.ponte_membership_snapshot s
      JOIN pg_auth_members am
        ON am.roleid = '${role}'::regrole
       AND am.member = current_user::regrole
       AND am.grantor = s.grantor
     WHERE am.admin_option IS DISTINCT FROM s.admin_option
        OR am.inherit_option IS DISTINCT FROM s.inherit_option
        OR am.set_option IS DISTINCT FROM s.set_option
     ORDER BY s.grantor
  LOOP
    EXECUTE format(
      'GRANT %I TO %I WITH INHERIT %s, SET %s, ADMIN %s GRANTED BY %I',
      '${role}', member_name, membership.inherit_option::text,
      membership.set_option::text, membership.admin_option::text,
      pg_get_userbyid(membership.grantor)
    );
  END LOOP;
END $$;`,
  });

  // (0) Exact, bidirectional membership preflight, before any mutation.
  steps.push(
    managedRoleMembershipGuard(MEMBERSHIP_PREFLIGHT_STEP, {
      requirePermanent: true,
      allowOwnElevation: true,
    }),
  );

  // (1) Application schema reachability. This is the ONLY schema-level grant
  //     in Phase 2 and it runs as the connecting administrator (the database
  //     owner), not as `ponte_owner`: `ponte_owner` holds USAGE on the schema
  //     without grant option and cannot grant it. On PostgreSQL 15+ the
  //     `public` schema is owned by `pg_database_owner`, so the database owner
  //     holds USAGE WITH GRANT OPTION and can issue this grant.
  steps.push({
    id: "schema:app",
    sql: `GRANT USAGE ON SCHEMA ${PONTE_SCHEMA} TO ${app};`,
  });

  // (2) Drift repair + approved grants, split by object owner.
  //
  //     `GRANT` is additive, so an earlier design's table-level `UPDATE`
  //     would survive every grant below. Revoke everything from the
  //     application first, then re-apply exactly the approved matrix.
  //     `ponte_owner` is never revoked from: it owns these objects and must
  //     keep its own privileges, or its `BEFORE UPDATE` triggers stop firing.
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
  //
  //     `ponte_rewrap_operator` is also revoked from every object here: it
  //     holds no table, sequence or trigger-function privileges by design, so
  //     any direct grant is drift. (Its approved EXECUTE on the three DEK
  //     worker functions is re-applied in the `ponte_dek_rewrap` block below,
  //     and drift on the lock functions is cleared in the `ponte_routing_lock`
  //     block.)

  // (2a) `ponte_owner` block: tables, sequences, trigger functions, the
  //      application table/column grant matrix, the trigger-function PUBLIC
  //      revokes, and the evidence-column + sidecar grants to
  //      `ponte_dek_rewrap`. `ponte_owner` owns every table, sequence and
  //      trigger function, so all of these run here.
  const ownerInner: string[] = [
    // Drift revokes (tables / sequences / functions owned by ponte_owner).
    `REVOKE ALL ON ALL TABLES IN SCHEMA ${PONTE_SCHEMA} FROM ${app};`,
    `REVOKE ALL ON ALL TABLES IN SCHEMA ${PONTE_SCHEMA} FROM ${APP_LOGIN_ROLE};`,
    `REVOKE ALL ON ALL TABLES IN SCHEMA ${PONTE_SCHEMA} FROM ${REWRAP_OPERATOR_ROLE};`,
    `REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${PONTE_SCHEMA} FROM ${app};`,
    `REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${PONTE_SCHEMA} FROM ${APP_LOGIN_ROLE};`,
    `REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${PONTE_SCHEMA} FROM ${REWRAP_OPERATOR_ROLE};`,
  ];

  // Function drift on ponte_owner-owned functions (the trigger functions).
  // Revoked PER-FUNCTION, not with a blanket `REVOKE ALL ON ALL FUNCTIONS
  // IN SCHEMA`: the blanket form raises 42501 `permission denied for
  // function` on every function owned by a different role, so it cannot be
  // run by a non-owner. Each trigger function is owned by `ponte_owner`, so
  // the explicit per-function revoke is both legal and complete. The
  // lock/DEK functions are owned by other roles and are handled in their own
  // blocks below.
  for (const fn of TRIGGER_FUNCTIONS) {
    for (const role of [app, APP_LOGIN_ROLE, REWRAP_OPERATOR_ROLE]) {
      ownerInner.push(
        `REVOKE ALL ON FUNCTION ${PONTE_SCHEMA}.${fn} FROM ${role};`,
      );
    }
  }

  // (3) Read-only table.
  for (const table of READ_ONLY_TABLES) {
    ownerInner.push(`GRANT SELECT ON ${PONTE_SCHEMA}.${table} TO ${app};`);
  }
  // (4) Append-only tables: SELECT + INSERT, never UPDATE.
  for (const table of APPEND_ONLY_TABLES) {
    ownerInner.push(
      `GRANT SELECT, INSERT ON ${PONTE_SCHEMA}.${table} TO ${app};`,
    );
  }
  // (5) invoices: append plus mutable columns. `INSERT` is granted at table
  //     level; only `UPDATE` is column-scoped.
  ownerInner.push(
    `GRANT SELECT, INSERT ON ${PONTE_SCHEMA}.invoices TO ${app};`,
  );
  // (6) Column-scoped UPDATE for every table that has one.
  for (const [table, columns] of Object.entries(UPDATABLE_COLUMNS)) {
    if (table !== "invoices") {
      ownerInner.push(
        `GRANT SELECT, INSERT ON ${PONTE_SCHEMA}.${table} TO ${app};`,
      );
    }
    ownerInner.push(
      `GRANT UPDATE (${columns.join(", ")}) ON ${PONTE_SCHEMA}.${table} TO ${app};`,
    );
  }
  ownerInner.push(
    `GRANT UPDATE (${UPDATABLE_COLUMNS.invoices.join(", ")}) ON ${PONTE_SCHEMA}.invoices TO ${app};`,
  );
  // (7) rate_limits: column-scoped SELECT and INSERT.
  ownerInner.push(
    `GRANT SELECT (${RATE_LIMIT_COLUMNS.join(", ")}) ON ${PONTE_SCHEMA}.rate_limits TO ${app};`,
  );
  ownerInner.push(
    `GRANT INSERT (${RATE_LIMIT_COLUMNS.join(", ")}) ON ${PONTE_SCHEMA}.rate_limits TO ${app};`,
  );
  // (8) route_decision_evidence: narrow read projection, full write envelope.
  ownerInner.push(
    `GRANT SELECT (${EVIDENCE_READ_COLUMNS.join(", ")}) ON ${PONTE_SCHEMA}.route_decision_evidence TO ${app};`,
  );
  ownerInner.push(
    `GRANT INSERT (${EVIDENCE_INSERT_COLUMNS.join(", ")}) ON ${PONTE_SCHEMA}.route_decision_evidence TO ${app};`,
  );
  // (9) evidence_outbox: three read, two write, never update.
  ownerInner.push(
    `GRANT SELECT (${OUTBOX_READ_COLUMNS.join(", ")}) ON ${PONTE_SCHEMA}.evidence_outbox TO ${app};`,
  );
  ownerInner.push(
    `GRANT INSERT (${OUTBOX_INSERT_COLUMNS.join(", ")}) ON ${PONTE_SCHEMA}.evidence_outbox TO ${app};`,
  );
  // (10) Existing trigger functions: remove the unused PUBLIC surface.
  for (const fn of TRIGGER_FUNCTIONS) {
    ownerInner.push(
      `REVOKE EXECUTE ON FUNCTION ${PONTE_SCHEMA}.${fn} FROM PUBLIC;`,
    );
  }
  // (10b) PR-E1 (migration 019): the evidence-outbox audit surface. The
  // blanket table/sequence revokes at the top of this block cleared the
  // application's direct audit INSERT grant (and any drift on it), so the
  // approved writer grants are re-applied here, after the revokes. The digest
  // helper drift-revokes run per-function (owner-owned): PUBLIC and every
  // non-writer managed role first, then exactly the approved EXECUTE grantees.
  // `ponte_owner` is never revoked from — it owns the helper and must keep
  // its implicit EXECUTE.
  ownerInner.push(
    `REVOKE ALL ON FUNCTION ${PONTE_SCHEMA}.${AUDIT_DIGEST_FUNCTION.name}(${AUDIT_DIGEST_FUNCTION.args}) FROM PUBLIC;`,
  );
  for (const role of [
    APP_ROLE,
    APP_LOGIN_ROLE,
    REWRAP_OPERATOR_ROLE,
    ANCHOR_OPERATOR_ROLE,
    ANCHOR_TRANSITION_ROLE,
    ANCHOR_CONFIRM_ROLE,
    ANCHOR_CONFIRMER_ROLE,
    MIGRATOR_ROLE,
    ROUTING_LOCK_ROLE,
    DEK_REWRAP_ROLE,
  ]) {
    ownerInner.push(
      `REVOKE ALL ON FUNCTION ${PONTE_SCHEMA}.${AUDIT_DIGEST_FUNCTION.name}(${AUDIT_DIGEST_FUNCTION.args}) FROM ${role};`,
    );
  }
  ownerInner.push(
    `GRANT EXECUTE ON FUNCTION ${PONTE_SCHEMA}.${AUDIT_DIGEST_FUNCTION.name}(${AUDIT_DIGEST_FUNCTION.args}) TO ${app}, ${ANCHOR_TRANSITION_ROLE}, ${ANCHOR_CONFIRM_ROLE};`,
  );
  for (const role of AUDIT_WRITER_ROLES) {
    // Clear any retired column grant (the former `captured_at` INSERT from
    // an earlier revision) before applying the approved nine-column set.
    // This is deliberately a COLUMN-scoped revoke: a table-level
    // `REVOKE ALL ... FROM ponte_owner` would record an explicit empty ACL
    // (relacl = '{}') and strip the owner's implicit table rights, which
    // live only while relacl IS NULL — breaking every owner-elevated read.
    ownerInner.push(
      `REVOKE INSERT (captured_at) ON TABLE ${PONTE_SCHEMA}.${AUDIT_TABLE} FROM ${role};`,
      `GRANT INSERT (${AUDIT_INSERT_COLUMNS.join(", ")}) ON ${PONTE_SCHEMA}.${AUDIT_TABLE} TO ${role};`,
    );
  }
  // (11) Evidence-column and sidecar privileges for the DEK function owner.
  //      `ponte_owner` owns `route_decision_evidence` and
  //      `dek_wrapping_revision`, so these grants run in the `ponte_owner`
  //      block. The DEK function EXECUTE grants (owned by `ponte_dek_rewrap`)
  //      run in the `ponte_dek_rewrap` block below.
  ownerInner.push(
    `GRANT SELECT (
      id, business_id, invoice_id, quote_id, public_evidence_id,
      evidence_schema_version, chain_id, registry_address,
      wrapped_dek, kms_provider, kms_key_reference, kms_key_version,
      wrapped_dek_algorithm, wrapped_dek_format
    ) ON ${PONTE_SCHEMA}.route_decision_evidence TO ${DEK_REWRAP_ROLE};`,
  );
  ownerInner.push(
    `GRANT SELECT, INSERT ON ${PONTE_SCHEMA}.dek_wrapping_revision TO ${DEK_REWRAP_ROLE};`,
  );
  // (12) PR-A: the anchor-artifact-clearance matrix and the operator's read
  //      projections, all as the table owner. Drift is cleared first: no
  //      application identity, operator, or provider-managed login ever holds
  //      a privilege on the approval table, and the anchor operator's table
  //      surface is SELECT-only on the two lifecycle tables (never INSERT,
  //      UPDATE or DELETE, and nothing at all on the approval table).
  //      `ponte_anchor_transition`'s approval-table grants (six SELECT /
  //      fourteen INSERT / consumed_at UPDATE) and its evidence/outbox
  //      lifecycle grants are re-asserted here as drift repair — the same
  //      matrix migration 017 grants initially.
  ownerInner.push(
    `REVOKE ALL ON ${PONTE_SCHEMA}.${ANCHOR_CLEARANCE_TABLE} FROM ${app}, ${APP_LOGIN_ROLE}, ${ANCHOR_OPERATOR_ROLE}, ${REWRAP_OPERATOR_ROLE};`,
  );
  ownerInner.push(
    `GRANT SELECT (${ANCHOR_CLEARANCE_SELECT_COLUMNS.join(", ")}) ON ${PONTE_SCHEMA}.${ANCHOR_CLEARANCE_TABLE} TO ${ANCHOR_TRANSITION_ROLE};`,
  );
  ownerInner.push(
    `GRANT INSERT (${ANCHOR_CLEARANCE_INSERT_COLUMNS.join(", ")}) ON ${PONTE_SCHEMA}.${ANCHOR_CLEARANCE_TABLE} TO ${ANCHOR_TRANSITION_ROLE};`,
  );
  ownerInner.push(
    `GRANT UPDATE (consumed_at) ON ${PONTE_SCHEMA}.${ANCHOR_CLEARANCE_TABLE} TO ${ANCHOR_TRANSITION_ROLE};`,
  );
  ownerInner.push(
    `GRANT SELECT ON ${PONTE_SCHEMA}.evidence_outbox TO ${ANCHOR_TRANSITION_ROLE};`,
  );
  ownerInner.push(
    `GRANT UPDATE (${[
      "submission_state",
      "attempt_count",
      "next_attempt_at",
      "lease_token",
      "lease_owner",
      "lease_acquired_at",
      "lease_expires_at",
      "transaction_nonce",
      "calldata_hash",
      "transaction_hash",
      "signed_transaction",
      "submitted_at",
      "last_failure_class",
      "last_failure_at",
      "updated_at",
    ].join(", ")}) ON ${PONTE_SCHEMA}.evidence_outbox TO ${ANCHOR_TRANSITION_ROLE};`,
  );
  ownerInner.push(
    `GRANT SELECT ON ${PONTE_SCHEMA}.route_decision_evidence TO ${ANCHOR_TRANSITION_ROLE};`,
  );
  ownerInner.push(
    `REVOKE ALL ON ${PONTE_SCHEMA}.route_decision_evidence FROM ${ANCHOR_OPERATOR_ROLE};`,
  );
  ownerInner.push(
    `REVOKE ALL ON ${PONTE_SCHEMA}.evidence_outbox FROM ${ANCHOR_OPERATOR_ROLE};`,
  );
  ownerInner.push(
    `GRANT SELECT (${ANCHOR_OPERATOR_EVIDENCE_COLUMNS.join(", ")}) ON ${PONTE_SCHEMA}.route_decision_evidence TO ${ANCHOR_OPERATOR_ROLE};`,
  );
  ownerInner.push(
    `GRANT SELECT (${ANCHOR_OPERATOR_OUTBOX_COLUMNS.join(", ")}) ON ${PONTE_SCHEMA}.evidence_outbox TO ${ANCHOR_OPERATOR_ROLE};`,
  );

  steps.push(
    ownerBlock(
      OWNER_ROLE,
      "owner-context:tables-sequences-trigger-grants",
      ownerInner.join("\n"),
    ),
  );

  // (2b) `ponte_routing_lock` block: drift repair and the approved EXECUTE
  //      grants on the two SECURITY DEFINER lock functions. `ponte_routing_lock`
  //      owns these functions, so both the drift revoke and the grant run here.
  //      The drift revokes remove every function privilege from the application
  //      (and the operator) on the lock functions; the grants re-apply exactly
  //      the approved `ponte_app` EXECUTE.
  // Drift revokes PER-FUNCTION on the two lock functions (owned by
  // `ponte_routing_lock`). A blanket `REVOKE ALL ON ALL FUNCTIONS IN SCHEMA`
  // would raise 42501 on the ponte_owner-owned trigger functions and the
  // ponte_dek_rewrap-owned DEK functions, so each function is revoked
  // explicitly.
  const routingInner: string[] = [];
  for (const fn of ROUTING_LOCK_FUNCTIONS) {
    for (const role of [app, APP_LOGIN_ROLE, REWRAP_OPERATOR_ROLE]) {
      routingInner.push(
        `REVOKE ALL ON FUNCTION ${PONTE_SCHEMA}.${fn.name}(${fn.args}) FROM ${role};`,
      );
    }
    routingInner.push(
      `GRANT EXECUTE ON FUNCTION ${PONTE_SCHEMA}.${fn.name}(${fn.args}) TO ${app};`,
    );
  }
  steps.push(
    ownerBlock(
      ROUTING_LOCK_ROLE,
      "routing-lock-context:function-grants",
      routingInner.join("\n"),
    ),
  );

  // (2c) `ponte_dek_rewrap` block: drift repair and the approved EXECUTE
  //      grants on the four DEK functions. `ponte_dek_rewrap` owns these
  //      functions, so both the drift revoke and the operator grant run here.
  //      The drift revokes clear every function privilege from the application
  //      and the operator on the DEK functions (including any drift grant on
  //      the internal validator); the grants re-apply exactly the operator's
  //      EXECUTE on the three public worker functions. The internal validator
  //      receives NO runtime grant.
  // Drift revokes PER-FUNCTION on all four DEK functions (owned by
  // `ponte_dek_rewrap`), including the internal validator — any operator
  // drift on the validator is cleared here and NOT re-granted. A blanket
  // `REVOKE ALL ON ALL FUNCTIONS IN SCHEMA` would raise 42501 on the
  // ponte_owner-owned trigger functions and the ponte_routing_lock-owned
  // lock functions, so each function is revoked explicitly.
  const dekInner: string[] = [];
  for (const fn of DEK_WRAPPING_FUNCTIONS) {
    for (const role of [app, APP_LOGIN_ROLE, REWRAP_OPERATOR_ROLE]) {
      dekInner.push(
        `REVOKE ALL ON FUNCTION ${PONTE_SCHEMA}.${fn.name}(${fn.args}) FROM ${role};`,
      );
    }
  }
  for (const name of REWRAP_OPERATOR_FUNCTIONS) {
    const fn = DEK_WRAPPING_FUNCTIONS.find((f) => f.name === name)!;
    dekInner.push(
      `GRANT EXECUTE ON FUNCTION ${PONTE_SCHEMA}.${fn.name}(${fn.args}) TO ${REWRAP_OPERATOR_ROLE};`,
    );
  }
  steps.push(
    ownerBlock(
      DEK_REWRAP_ROLE,
      "dek-rewrap-context:function-grants",
      dekInner.join("\n"),
    ),
  );

  // (2d) PR-A `ponte_anchor_transition` block: drift repair and the approved
  //      EXECUTE matrix on the eight migration-017 functions. The transition
  //      role owns all eight (migration 017's transfer), so both the drift
  //      revokes and the grants run here:
  //        * every application / provider / operator identity is revoked from
  //          all eight first (drift clear — including any wrong grant of the
  //          destructive function to the anchor operator),
  //        * the six operator functions are granted to `ponte_anchor_operator`
  //          — exactly six signatures, never the seventh,
  //        * `ponte_clear_anchor_artifacts` is granted to `ponte_owner` ONLY
  //          (the single destructive-EXECUTE grantee),
  //        * the fingerprint helper is granted to `ponte_owner` (the
  //          owner-owned trigger body calls it under the owner identity).
  //      The transition role itself needs no grant: it owns all eight.
  const anchorInner: string[] = [];
  const anchorAllFunctions = [
    ...ANCHOR_OPERATOR_FUNCTIONS,
    ANCHOR_CLEAR_FUNCTION,
    ANCHOR_FINGERPRINT_FUNCTION,
  ];
  for (const fn of anchorAllFunctions) {
    anchorInner.push(
      `REVOKE ALL ON FUNCTION ${PONTE_SCHEMA}.${fn.name}(${fn.args}) FROM PUBLIC;`,
    );
    for (const role of [app, APP_LOGIN_ROLE, REWRAP_OPERATOR_ROLE, ANCHOR_OPERATOR_ROLE]) {
      anchorInner.push(
        `REVOKE ALL ON FUNCTION ${PONTE_SCHEMA}.${fn.name}(${fn.args}) FROM ${role};`,
      );
    }
  }
  for (const fn of ANCHOR_OPERATOR_FUNCTIONS) {
    anchorInner.push(
      `GRANT EXECUTE ON FUNCTION ${PONTE_SCHEMA}.${fn.name}(${fn.args}) TO ${ANCHOR_OPERATOR_ROLE};`,
    );
  }
  anchorInner.push(
    `GRANT EXECUTE ON FUNCTION ${PONTE_SCHEMA}.${ANCHOR_CLEAR_FUNCTION.name}(${ANCHOR_CLEAR_FUNCTION.args}) TO ${OWNER_ROLE};`,
  );
  anchorInner.push(
    `GRANT EXECUTE ON FUNCTION ${PONTE_SCHEMA}.${ANCHOR_FINGERPRINT_FUNCTION.name}(${ANCHOR_FINGERPRINT_FUNCTION.args}) TO ${OWNER_ROLE};`,
  );
  steps.push(
    ownerBlock(
      ANCHOR_TRANSITION_ROLE,
      "anchor-transition-context:function-grants",
      anchorInner.join("\n"),
    ),
  );

  // (2e) PR-C `ponte_anchor_confirm` block: drift repair and the approved
  //      EXECUTE matrix on the migration-018 confirmation function. The
  //      confirm role owns the function (migration 018's transfer), so both
  //      the drift revokes and the grant run here:
  //        * PUBLIC is revoked first (drift clear — a restored PUBLIC
  //          EXECUTE would open the confirmation write to every identity),
  //        * every application / provider / operator / transition / owner
  //          identity is revoked (drift clear — none of them may invoke
  //          the confirmation write; the owner's revoke also clears any
  //          stale pre-transfer ACL entry PostgreSQL materialized before
  //          the ownership change),
  //        * EXECUTE is granted to exactly `ponte_anchor_confirmer` — the
  //          single approved grantee besides the owner itself, and the
  //          only role with any privilege on the function.
  const confirmInner: string[] = [];
  const confirmFn = `${PONTE_SCHEMA}.${ANCHOR_CONFIRM_FUNCTION.name}(${ANCHOR_CONFIRM_FUNCTION.args})`;
  confirmInner.push(`REVOKE ALL ON FUNCTION ${confirmFn} FROM PUBLIC;`);
  for (const role of [
    app,
    APP_LOGIN_ROLE,
    MIGRATOR_ROLE,
    OWNER_ROLE,
    ROUTING_LOCK_ROLE,
    DEK_REWRAP_ROLE,
    REWRAP_OPERATOR_ROLE,
    ANCHOR_OPERATOR_ROLE,
    ANCHOR_TRANSITION_ROLE,
  ]) {
    confirmInner.push(`REVOKE ALL ON FUNCTION ${confirmFn} FROM ${role};`);
  }
  confirmInner.push(
    `GRANT EXECUTE ON FUNCTION ${confirmFn} TO ${ANCHOR_CONFIRMER_ROLE};`,
  );
  steps.push(
    ownerBlock(
      ANCHOR_CONFIRM_ROLE,
      "anchor-confirm-context:function-grants",
      confirmInner.join("\n"),
    ),
  );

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

  -- Membership, both directions, with the member options asserted EXACTLY.
  -- ponte_routing_lock may have exactly two kinds of members:
  --   * ponte_owner: the permanent trusted-migrator membership, INHERIT FALSE,
  --     SET TRUE, ADMIN FALSE.
  --   * current_user: the CREATEROLE administrator's automatic ADMIN OPTION
  --     membership (grantor = bootstrap superuser), INHERIT FALSE, SET FALSE,
  --     ADMIN TRUE. This is the expected non-superuser state; a superuser
  --     provisioner has no such row.
  -- Any other member is a failure. A current_user membership that is NOT the
  -- plain ADMIN OPTION row (e.g. a leftover temporary SET TRUE elevation
  -- membership that was not cleaned up) is also a failure.
  IF EXISTS (
    SELECT 1 FROM pg_auth_members am
    WHERE am.roleid = '${ROUTING_LOCK_ROLE}'::regrole
      AND am.member <> '${OWNER_ROLE}'::regrole
      AND am.member <> current_user::regrole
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
    WHERE am.roleid = '${ROUTING_LOCK_ROLE}'::regrole
      AND am.member = current_user::regrole
      AND NOT (am.admin_option = TRUE AND am.inherit_option = FALSE AND am.set_option = FALSE)
  ) THEN
    RAISE EXCEPTION 'ponte_routing_lock has a non-ADMIN-OPTION membership for current_user; a temporary elevation membership survived Phase 2';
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

  -- (H) Exact direct memberships. ponte_dek_rewrap is a leaf in BOTH
  --     directions: it is a member of nothing and, apart from the
  --     non-superuser administrator's automatic ADMIN OPTION row (grantor =
  --     the bootstrap superuser, INHERIT FALSE, SET FALSE, ADMIN TRUE — the
  --     same expected state Phase 1 reconciles), nothing is a member of it.
  --     ponte_rewrap_operator may have exactly one member — the Aiven
  --     service administrator (explicitly identified as avnadmin, not an
  --     arbitrary current_user) with the observed Aiven ADMIN OPTION
  --     membership (grantor=postgres superuser, ADMIN=true, INHERIT=true,
  --     SET=true). Every other member is rejected (including the
  --     provisioner, unless its row is exactly the automatic ADMIN-only
  --     one), and every row for the
  --     permitted administrator must match the expected options and
  --     grantor. ponte_app_login has exactly one membership (ponte_app)
  --     with INHERIT TRUE, SET FALSE, ADMIN FALSE; ponte_app has no
  --     parent memberships.
  IF EXISTS (
    SELECT 1 FROM pg_auth_members am
    WHERE am.roleid = '${DEK_REWRAP_ROLE}'::regrole
      AND am.member <> current_user::regrole) THEN
    RAISE EXCEPTION 'ponte_dek_rewrap has unexpected members';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members am
    WHERE am.roleid = '${DEK_REWRAP_ROLE}'::regrole
      AND am.member = current_user::regrole
      AND NOT (am.admin_option = TRUE AND am.inherit_option = FALSE AND am.set_option = FALSE)) THEN
    RAISE EXCEPTION 'ponte_dek_rewrap has a non-ADMIN-OPTION membership for current_user; a temporary elevation membership survived Phase 2';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members am
    WHERE am.member = '${DEK_REWRAP_ROLE}'::regrole) THEN
    RAISE EXCEPTION 'ponte_dek_rewrap must be a leaf role with no parent memberships';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members am
    JOIN pg_roles m ON m.oid = am.member
    WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole
      AND m.rolname <> '${AIVEN_ADMIN_ROLE}'
      AND NOT (m.rolname = current_user AND ${AUTOMATIC_ADMIN_ROW})
      AND NOT (m.rolname = '${AIVEN_GRANTOR_ROLE}' AND m.rolsuper)) THEN
    RAISE EXCEPTION 'ponte_rewrap_operator has unexpected members';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members am
    JOIN pg_roles g ON g.oid = am.grantor
    WHERE am.roleid = '${REWRAP_OPERATOR_ROLE}'::regrole
      AND am.member = (SELECT oid FROM pg_roles WHERE rolname = '${AIVEN_ADMIN_ROLE}')
      AND NOT (am.admin_option = TRUE AND am.inherit_option = TRUE AND am.set_option = TRUE
               AND g.rolname = '${AIVEN_GRANTOR_ROLE}' AND g.rolsuper)) THEN
    RAISE EXCEPTION 'ponte_rewrap_operator has an Aiven administrator membership with unexpected options or an unexpected grantor';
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

  // Remove stale administrator self-memberships on both PR-A anchor roles
  // before their exact catalogue verification. Aiven can retain distinct
  // pg_auth_members rows per grantor; remove every SET-enabled row for the
  // connecting identity with its recorded grantor. The legitimate
  // ADMIN-OPTION-only rows (SET=false) and permanent ponte_owner memberships
  // are outside this predicate and remain intact. This is intentionally
  // scoped to these two roles and never uses CASCADE.
  steps.push({
    id: "membership:cleanup-anchor-self-set-memberships",
    sql: `
DO $$
DECLARE
  membership record;
  member_name text := current_user;
BEGIN
  FOR membership IN
    SELECT am.roleid::regrole::text AS role_name,
           pg_get_userbyid(am.grantor) AS grantor_name
      FROM pg_auth_members am
     WHERE am.roleid IN ('${ANCHOR_TRANSITION_ROLE}'::regrole,
                         '${ANCHOR_OPERATOR_ROLE}'::regrole)
       AND am.member = current_user::regrole
       AND am.set_option = true
     ORDER BY am.roleid, am.grantor
  LOOP
    EXECUTE format('REVOKE %I FROM %I GRANTED BY %I',
                   membership.role_name, member_name, membership.grantor_name);
  END LOOP;
END $$;`,
  });

  // (13) PR-A: exact-signature, ownership, SECURITY DEFINER, ACL-matrix,
  //      approval-grant, role-attribute, membership and reachability
  //      verification for the migration-017 surface. Every grant above
  //      assumes migration 017 created the objects with the approved shape;
  //      this step proves it from the catalogue and fails explicitly on any
  //      deviation — including a destructive EXECUTE granted to anyone other
  //      than `ponte_owner`, an operator EXECUTE on the seventh function, an
  //      approval-table privilege for a runtime identity, or a missing
  //      reachability wall between the application and the anchor roles.
  steps.push({
    id: "verify:anchor-submission-acl-and-roles",
    sql: `
DO $$
DECLARE
  v_fingerprint oid;
  v_trigger oid;
  v_clear oid;
  v_six oid[];
  v_all oid[];
  v_rec record;
  v_col text;
  v_role text;
  v_priv text;
  v_count int;
  v_grantee text;
  v_grantable boolean;
  v_towner text;
  v_tdef boolean;
  v_tconfig text[];
  v_expected_path text := '${ANCHOR_SEARCH_PATH}';
  v_six_names text[] := ${arrayLiteral(ANCHOR_OPERATOR_FUNCTIONS.map((fn) => fn.name))};
  v_six_types text[] := ${arrayLiteral(
    ANCHOR_OPERATOR_FUNCTIONS.map((fn) => identityTypesOnly(fn.args)),
  )};
  v_clear_select text[] := ${arrayLiteral([...ANCHOR_CLEARANCE_SELECT_COLUMNS])};
  v_clear_insert text[] := ${arrayLiteral([...ANCHOR_CLEARANCE_INSERT_COLUMNS])};
  v_op_evidence text[] := ${arrayLiteral([...ANCHOR_OPERATOR_EVIDENCE_COLUMNS])};
  v_op_outbox text[] := ${arrayLiteral([...ANCHOR_OPERATOR_OUTBOX_COLUMNS])};
BEGIN
  -- (A) Resolve every function by its EXACT signature.
  SELECT to_regprocedure('${PONTE_SCHEMA}.${ANCHOR_FINGERPRINT_FUNCTION.name}(${identityTypesOnly(ANCHOR_FINGERPRINT_FUNCTION.args)})')::oid
    INTO v_fingerprint;
  SELECT to_regprocedure('${PONTE_SCHEMA}.enforce_evidence_outbox_transition()')::oid
    INTO v_trigger;
  SELECT to_regprocedure('${PONTE_SCHEMA}.${ANCHOR_CLEAR_FUNCTION.name}(${identityTypesOnly(ANCHOR_CLEAR_FUNCTION.args)})')::oid
    INTO v_clear;
  SELECT array_agg(to_regprocedure(
           format('%I.%I(%s)', '${PONTE_SCHEMA}', fn.name, fn.types)
         )::oid ORDER BY fn.name)
    INTO v_six
    FROM unnest(v_six_names::text[], v_six_types::text[])
    AS fn(name, types);
  IF v_fingerprint IS NULL OR v_trigger IS NULL OR v_clear IS NULL
     OR v_six IS NULL OR array_position(v_six, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'one or more migration 017 functions are missing or have the wrong signature';
  END IF;
  IF to_regrole('${ANCHOR_TRANSITION_ROLE}') IS NULL
     OR to_regrole('${ANCHOR_OPERATOR_ROLE}') IS NULL THEN
    RAISE EXCEPTION 'one or both anchor-submission roles are missing';
  END IF;
  v_all := v_six || ARRAY[v_fingerprint, v_clear, v_trigger];

  -- (B) Ownership, SECURITY DEFINER mode and EXACT search_path pin on the
  --      eight transferred functions.
  FOR v_rec IN
    SELECT p.oid, p.proname, p.proowner::regrole::text AS owner,
           p.prosecdef, p.proconfig
      FROM pg_proc p
     WHERE p.oid = ANY(v_six || ARRAY[v_fingerprint, v_clear])
  LOOP
    IF v_rec.owner <> '${ANCHOR_TRANSITION_ROLE}' THEN
      RAISE EXCEPTION 'migration 017 function % is owned by %, expected %',
        v_rec.proname, v_rec.owner, '${ANCHOR_TRANSITION_ROLE}';
    END IF;
    IF v_rec.oid <> v_fingerprint AND NOT v_rec.prosecdef THEN
      RAISE EXCEPTION 'migration 017 function % must be SECURITY DEFINER', v_rec.proname;
    END IF;
    IF v_rec.proconfig IS NULL
       OR NOT (v_rec.proconfig = ARRAY[v_expected_path]::text[]) THEN
      RAISE EXCEPTION 'migration 017 function % has an unexpected security configuration: %, expected exactly [%]',
        v_rec.proname, v_rec.proconfig, v_expected_path;
    END IF;
  END LOOP;
  IF (SELECT prosecdef FROM pg_proc WHERE oid = v_fingerprint) THEN
    RAISE EXCEPTION 'the fingerprint helper must be invoker mode, not SECURITY DEFINER';
  END IF;

  -- The trigger function stays owned by ponte_owner, invoker-mode, pinned.
  SELECT p.proowner::regrole::text, p.prosecdef, p.proconfig
    INTO v_towner, v_tdef, v_tconfig
    FROM pg_proc p WHERE p.oid = v_trigger;
  IF v_towner <> '${OWNER_ROLE}' THEN
    RAISE EXCEPTION 'enforce_evidence_outbox_transition must stay owned by ${OWNER_ROLE} (owner=%)', v_towner;
  END IF;
  IF v_tdef THEN
    RAISE EXCEPTION 'enforce_evidence_outbox_transition must be invoker mode';
  END IF;
  IF v_tconfig IS NULL OR NOT (v_tconfig = ARRAY[v_expected_path]::text[]) THEN
    RAISE EXCEPTION 'enforce_evidence_outbox_transition has an unexpected security configuration: %',
      v_tconfig;
  END IF;

  -- (C) PUBLIC EXECUTE is off on all nine functions.
  FOR v_rec IN SELECT oid, proname FROM pg_proc WHERE oid = ANY(v_all) LOOP
    IF has_function_privilege('public', v_rec.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'PUBLIC EXECUTE must be revoked on %', v_rec.proname;
    END IF;
  END LOOP;

  -- (D) The EXECUTE matrix: operator on exactly the six; owner on the
  --      destructive function and the fingerprint helper; nobody else.
  FOR i IN 1..6 LOOP
    IF NOT has_function_privilege('${ANCHOR_OPERATOR_ROLE}', v_six[i], 'EXECUTE') THEN
      RAISE EXCEPTION 'ponte_anchor_operator must hold EXECUTE on operator function %', i;
    END IF;
  END LOOP;
  IF has_function_privilege('${ANCHOR_OPERATOR_ROLE}', v_clear, 'EXECUTE')
     OR has_function_privilege('${ANCHOR_OPERATOR_ROLE}', v_fingerprint, 'EXECUTE')
     OR has_function_privilege('${ANCHOR_OPERATOR_ROLE}', v_trigger, 'EXECUTE') THEN
    RAISE EXCEPTION 'ponte_anchor_operator must not hold EXECUTE on the destructive, fingerprint, or trigger function';
  END IF;
  IF NOT has_function_privilege('${OWNER_ROLE}', v_clear, 'EXECUTE')
     OR NOT has_function_privilege('${OWNER_ROLE}', v_fingerprint, 'EXECUTE') THEN
    RAISE EXCEPTION 'ponte_owner must hold EXECUTE on the destructive and fingerprint functions';
  END IF;
  FOR i IN 1..6 LOOP
    IF has_function_privilege('${OWNER_ROLE}', v_six[i], 'EXECUTE') THEN
      RAISE EXCEPTION 'ponte_owner must not hold direct EXECUTE on operator function % (assume the transition role instead)', i;
    END IF;
  END LOOP;
  FOREACH v_role IN ARRAY ARRAY['${APP_ROLE}', '${APP_LOGIN_ROLE}', '${REWRAP_OPERATOR_ROLE}'] LOOP
    FOR i IN 1..array_length(v_all, 1) LOOP
      IF has_function_privilege(v_role, v_all[i], 'EXECUTE') THEN
        RAISE EXCEPTION '% must not hold EXECUTE on any migration 017 function', v_role;
      END IF;
    END LOOP;
  END LOOP;

  -- (E) Exact ACL grantee sets (aclexplode, multiset-exact). After the
  --      ownership transfer the catalogue carries a materialised owner entry
  --      for ponte_anchor_transition (grantor = itself) plus exactly one
  --      granted entry — ponte_owner for the destructive function and the
  --      fingerprint helper, ponte_anchor_operator for each of the six.
  --      Ownership itself is implicit in proowner; the ACL rows are the
  --      explicit surface, and every one of them must be non-grantable.
  SELECT count(*),
         string_agg(a.grantee::regrole::text, ',' ORDER BY a.grantee::regrole::text),
         bool_or(a.is_grantable)
    INTO v_count, v_grantee, v_grantable
    FROM pg_proc p,
         LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
   WHERE p.oid = v_clear AND a.privilege_type = 'EXECUTE';
  IF v_count <> 2
     OR v_grantee <> '${ANCHOR_TRANSITION_ROLE},${OWNER_ROLE}'
     OR v_grantable THEN
    RAISE EXCEPTION 'ponte_clear_anchor_artifacts EXECUTE ACL must be exactly the transition owner entry plus one non-grantable ${OWNER_ROLE} grant (count=%, grantees=%, any_grantable=%)',
      v_count, v_grantee, v_grantable;
  END IF;
  FOR i IN 1..6 LOOP
    SELECT count(*),
           string_agg(a.grantee::regrole::text, ',' ORDER BY a.grantee::regrole::text),
           bool_or(a.is_grantable)
      INTO v_count, v_grantee, v_grantable
      FROM pg_proc p,
           LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
     WHERE p.oid = v_six[i] AND a.privilege_type = 'EXECUTE';
    IF v_count <> 2
       OR v_grantee <> '${ANCHOR_OPERATOR_ROLE},${ANCHOR_TRANSITION_ROLE}'
       OR v_grantable THEN
      RAISE EXCEPTION 'operator function % EXECUTE ACL must be exactly the transition owner entry plus one non-grantable ${ANCHOR_OPERATOR_ROLE} grant (count=%, grantees=%, any_grantable=%)',
        i, v_count, v_grantee, v_grantable;
    END IF;
  END LOOP;
  SELECT count(*),
         string_agg(a.grantee::regrole::text, ',' ORDER BY a.grantee::regrole::text),
         bool_or(a.is_grantable)
    INTO v_count, v_grantee, v_grantable
    FROM pg_proc p,
         LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
   WHERE p.oid = v_fingerprint AND a.privilege_type = 'EXECUTE';
  IF v_count <> 2
     OR v_grantee <> '${ANCHOR_TRANSITION_ROLE},${OWNER_ROLE}'
     OR v_grantable THEN
    RAISE EXCEPTION 'fingerprint helper EXECUTE ACL must be exactly the transition owner entry plus one non-grantable ${OWNER_ROLE} grant (count=%, grantees=%, any_grantable=%)',
      v_count, v_grantee, v_grantable;
  END IF;

  -- (F) The approval-table matrix: transition six SELECT / fourteen INSERT /
  --      consumed_at-only UPDATE, no DELETE; zero privileges for every
  --      runtime identity (app, app-login, both operators).
  FOREACH v_col IN ARRAY v_clear_select LOOP
    IF NOT has_column_privilege('${ANCHOR_TRANSITION_ROLE}', '${ANCHOR_CLEARANCE_TABLE}', v_col, 'SELECT') THEN
      RAISE EXCEPTION 'ponte_anchor_transition must hold SELECT on %.%', '${ANCHOR_CLEARANCE_TABLE}', v_col;
    END IF;
  END LOOP;
  FOREACH v_col IN ARRAY v_clear_insert LOOP
    IF NOT has_column_privilege('${ANCHOR_TRANSITION_ROLE}', '${ANCHOR_CLEARANCE_TABLE}', v_col, 'INSERT') THEN
      RAISE EXCEPTION 'ponte_anchor_transition must hold INSERT on %.%', '${ANCHOR_CLEARANCE_TABLE}', v_col;
    END IF;
  END LOOP;
  IF NOT has_column_privilege('${ANCHOR_TRANSITION_ROLE}', '${ANCHOR_CLEARANCE_TABLE}', 'consumed_at', 'UPDATE') THEN
    RAISE EXCEPTION 'ponte_anchor_transition must hold UPDATE (consumed_at) on the approval table';
  END IF;
  IF has_column_privilege('${ANCHOR_TRANSITION_ROLE}', '${ANCHOR_CLEARANCE_TABLE}', 'clearance_note', 'UPDATE')
     OR has_column_privilege('${ANCHOR_TRANSITION_ROLE}', '${ANCHOR_CLEARANCE_TABLE}', 'approved_by', 'UPDATE') THEN
    RAISE EXCEPTION 'ponte_anchor_transition must hold UPDATE on consumed_at ONLY';
  END IF;
  IF has_table_privilege('${ANCHOR_TRANSITION_ROLE}', '${ANCHOR_CLEARANCE_TABLE}', 'DELETE') THEN
    RAISE EXCEPTION 'ponte_anchor_transition must not hold DELETE on the approval table';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['${APP_ROLE}', '${APP_LOGIN_ROLE}', '${ANCHOR_OPERATOR_ROLE}', '${REWRAP_OPERATOR_ROLE}'] LOOP
    FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
      IF has_table_privilege(v_role, '${ANCHOR_CLEARANCE_TABLE}', v_priv) THEN
        RAISE EXCEPTION '% must not hold % on the approval table', v_role, v_priv;
      END IF;
    END LOOP;
  END LOOP;

  -- (G) The operator's lifecycle-table surface: SELECT-only projections on
  --      evidence and outbox; never INSERT/UPDATE/DELETE on either.
  FOREACH v_col IN ARRAY v_op_evidence LOOP
    IF NOT has_column_privilege('${ANCHOR_OPERATOR_ROLE}', 'route_decision_evidence', v_col, 'SELECT') THEN
      RAISE EXCEPTION 'ponte_anchor_operator must hold SELECT on route_decision_evidence.%', v_col;
    END IF;
  END LOOP;
  FOREACH v_col IN ARRAY v_op_outbox LOOP
    IF NOT has_column_privilege('${ANCHOR_OPERATOR_ROLE}', 'evidence_outbox', v_col, 'SELECT') THEN
      RAISE EXCEPTION 'ponte_anchor_operator must hold SELECT on evidence_outbox.%', v_col;
    END IF;
  END LOOP;
  FOREACH v_priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE'] LOOP
    IF has_table_privilege('${ANCHOR_OPERATOR_ROLE}', 'route_decision_evidence', v_priv)
       OR has_table_privilege('${ANCHOR_OPERATOR_ROLE}', 'evidence_outbox', v_priv) THEN
      RAISE EXCEPTION 'ponte_anchor_operator must not hold % on the lifecycle tables', v_priv;
    END IF;
  END LOOP;

  -- (H) The transition role's lifecycle surface: full-row read + the
  --      lifecycle UPDATE columns; never the trusted-confirmation columns,
  --      never DELETE, never writes on the evidence table.
  IF NOT has_table_privilege('${ANCHOR_TRANSITION_ROLE}', 'evidence_outbox', 'SELECT')
     OR NOT has_table_privilege('${ANCHOR_TRANSITION_ROLE}', 'route_decision_evidence', 'SELECT') THEN
    RAISE EXCEPTION 'ponte_anchor_transition must hold SELECT on both lifecycle tables';
  END IF;
  IF NOT has_column_privilege('${ANCHOR_TRANSITION_ROLE}', 'evidence_outbox', 'submission_state', 'UPDATE')
     OR NOT has_column_privilege('${ANCHOR_TRANSITION_ROLE}', 'evidence_outbox', 'signed_transaction', 'UPDATE')
     OR NOT has_column_privilege('${ANCHOR_TRANSITION_ROLE}', 'evidence_outbox', 'updated_at', 'UPDATE') THEN
    RAISE EXCEPTION 'ponte_anchor_transition must hold the lifecycle UPDATE columns on evidence_outbox';
  END IF;
  IF has_column_privilege('${ANCHOR_TRANSITION_ROLE}', 'evidence_outbox', 'confirmed_at', 'UPDATE')
     OR has_column_privilege('${ANCHOR_TRANSITION_ROLE}', 'evidence_outbox', 'confirmed_block_number', 'UPDATE')
     OR has_column_privilege('${ANCHOR_TRANSITION_ROLE}', 'evidence_outbox', 'attestor_address', 'UPDATE') THEN
    RAISE EXCEPTION 'ponte_anchor_transition must not hold UPDATE on the trusted-confirmation columns';
  END IF;
  IF has_table_privilege('${ANCHOR_TRANSITION_ROLE}', 'evidence_outbox', 'DELETE')
     OR has_table_privilege('${ANCHOR_TRANSITION_ROLE}', 'route_decision_evidence', 'UPDATE')
     OR has_table_privilege('${ANCHOR_TRANSITION_ROLE}', 'route_decision_evidence', 'INSERT')
     OR has_table_privilege('${ANCHOR_TRANSITION_ROLE}', 'route_decision_evidence', 'DELETE') THEN
    RAISE EXCEPTION 'ponte_anchor_transition holds a forbidden privilege on the lifecycle tables';
  END IF;

  -- (I) Role attributes, read back from the catalogue.
  IF EXISTS (
    SELECT 1 FROM pg_roles
     WHERE rolname = '${ANCHOR_OPERATOR_ROLE}'
       AND (rolinherit OR NOT rolcanlogin OR rolsuper OR rolcreatedb
            OR rolcreaterole OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'ponte_anchor_operator must be LOGIN NOINHERIT with no dangerous attributes';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles
     WHERE rolname = '${ANCHOR_TRANSITION_ROLE}'
       AND (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb
            OR rolcreaterole OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'ponte_anchor_transition must be NOLOGIN NOINHERIT with no dangerous attributes';
  END IF;

  -- (J) Memberships, both directions, options asserted EXACTLY — the
  --      migration-008 routing-lock pattern: ponte_owner is the only
  --      permanent member (INHERIT FALSE, SET TRUE, ADMIN FALSE); the
  --      creating administrator's automatic ADMIN OPTION row is allowed in
  --      the same shape the routing-lock verify accepts; both roles are
  --      leaves.
  IF NOT EXISTS (
    SELECT 1 FROM pg_auth_members
     WHERE roleid = '${ANCHOR_TRANSITION_ROLE}'::regrole
       AND member = '${OWNER_ROLE}'::regrole
       AND inherit_option = FALSE
       AND set_option = TRUE
       AND admin_option = FALSE
  ) THEN
    RAISE EXCEPTION 'ponte_owner membership of ponte_anchor_transition must be exactly INHERIT FALSE, SET TRUE, ADMIN FALSE';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_auth_members
     WHERE roleid = '${ANCHOR_OPERATOR_ROLE}'::regrole
       AND member = '${OWNER_ROLE}'::regrole
       AND inherit_option = FALSE
       AND set_option = TRUE
       AND admin_option = FALSE
  ) THEN
    RAISE EXCEPTION 'ponte_owner membership of ponte_anchor_operator must be exactly INHERIT FALSE, SET TRUE, ADMIN FALSE';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members
     WHERE roleid = '${ANCHOR_TRANSITION_ROLE}'::regrole
       AND member <> '${OWNER_ROLE}'::regrole
       AND member <> current_user::regrole
  ) THEN
    RAISE EXCEPTION 'ponte_anchor_transition has unexpected members';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members
     WHERE roleid = '${ANCHOR_OPERATOR_ROLE}'::regrole
       AND member <> '${OWNER_ROLE}'::regrole
       AND member <> current_user::regrole
  ) THEN
    RAISE EXCEPTION 'ponte_anchor_operator has unexpected members';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members
     WHERE roleid IN ('${ANCHOR_TRANSITION_ROLE}'::regrole, '${ANCHOR_OPERATOR_ROLE}'::regrole)
       AND member = current_user::regrole
       AND NOT (admin_option = TRUE AND inherit_option = FALSE AND set_option = FALSE)
  ) THEN
    RAISE EXCEPTION 'a non-ADMIN-OPTION membership for current_user survived Phase 2 on an anchor role';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members
     WHERE member IN ('${ANCHOR_TRANSITION_ROLE}'::regrole, '${ANCHOR_OPERATOR_ROLE}'::regrole)
  ) THEN
    RAISE EXCEPTION 'the anchor-submission roles must be leaf roles with no parent memberships';
  END IF;

  -- (K) Reachability: neither application identity may inherit from or
  --      SET ROLE into either anchor role.
  -- pg_has_role modes are USAGE / SET / MEMBER: USAGE covers privilege
  -- reachability (inherit or set), SET covers assume-the-role reachability.
  IF pg_has_role('${APP_ROLE}', '${ANCHOR_OPERATOR_ROLE}', 'SET')
     OR pg_has_role('${APP_ROLE}', '${ANCHOR_TRANSITION_ROLE}', 'SET')
     OR pg_has_role('${APP_ROLE}', '${ANCHOR_OPERATOR_ROLE}', 'USAGE')
     OR pg_has_role('${APP_ROLE}', '${ANCHOR_TRANSITION_ROLE}', 'USAGE')
     OR pg_has_role('${APP_LOGIN_ROLE}', '${ANCHOR_OPERATOR_ROLE}', 'SET')
     OR pg_has_role('${APP_LOGIN_ROLE}', '${ANCHOR_TRANSITION_ROLE}', 'SET')
     OR pg_has_role('${APP_LOGIN_ROLE}', '${ANCHOR_OPERATOR_ROLE}', 'USAGE')
     OR pg_has_role('${APP_LOGIN_ROLE}', '${ANCHOR_TRANSITION_ROLE}', 'USAGE') THEN
    RAISE EXCEPTION 'an anchor-submission role is reachable from the application identities';
  END IF;

  -- (L) The operator's schema reachability: USAGE only, never CREATE.
  IF NOT has_schema_privilege('${ANCHOR_OPERATOR_ROLE}', '${PONTE_SCHEMA}', 'USAGE') THEN
    RAISE EXCEPTION 'ponte_anchor_operator must have USAGE on schema ${PONTE_SCHEMA}';
  END IF;
  IF has_schema_privilege('${ANCHOR_OPERATOR_ROLE}', '${PONTE_SCHEMA}', 'CREATE') THEN
    RAISE EXCEPTION 'ponte_anchor_operator must not have CREATE on schema ${PONTE_SCHEMA}';
  END IF;
END $$;`,
  });

  // (14) PR-C Phase 2C.4: exact-signature, ownership, SECURITY DEFINER,
  //      EXECUTE-matrix, role-attribute, membership and reachability
  //      verification for the trusted confirmation persistence boundary
  //      (migration 018). Every grant above assumes migration 018 created
  //      the surface with the approved shape; this step proves it from the
  //      catalogue and fails explicitly on any deviation — including a
  //      PUBLIC or application EXECUTE on `ponte_anchor_confirm(...)`, a
  //      non-owner ACL entry, a column grant outside the exact
  //      confirmation matrix and the PR-E1 audit INSERT surface, any table
  //      privilege for the confirmer, a
  //      membership on the confirmer in either direction, a missing
  //      SET-enabled transfer hop, or a reachable path from either
  //      application identity to a confirmation role.
  const confirmDenyRoles = [
    APP_ROLE,
    APP_LOGIN_ROLE,
    MIGRATOR_ROLE,
    OWNER_ROLE,
    ROUTING_LOCK_ROLE,
    DEK_REWRAP_ROLE,
    REWRAP_OPERATOR_ROLE,
    ANCHOR_OPERATOR_ROLE,
    ANCHOR_TRANSITION_ROLE,
  ];
  const confirmReachabilityWalls = [
    OWNER_ROLE,
    APP_ROLE,
    APP_LOGIN_ROLE,
    ANCHOR_OPERATOR_ROLE,
    ANCHOR_TRANSITION_ROLE,
    ANCHOR_CONFIRM_ROLE,
  ];
  steps.push({
    id: "verify:anchor-confirmation-acl-and-roles",
    sql: `
DO $$
DECLARE
  v_fn oid;
  v_owner text;
  v_definer boolean;
  v_config text[];
  v_args text;
  v_result text;
  v_count int;
  v_sel text[];
  v_upd text[];
  v_evi text[];
  rec record;
  v_role text;
BEGIN
  -- (A) Resolve the function by its EXACT signature (signature-qualified
  --     to_regprocedure; a name-only lookup would mask a drifted overload).
  SELECT to_regprocedure('${PONTE_SCHEMA}.${ANCHOR_CONFIRM_FUNCTION.name}(${identityTypesOnly(ANCHOR_CONFIRM_FUNCTION.args)})')::oid
    INTO v_fn;
  IF v_fn IS NULL THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRM_FUNCTION.name}(${identityTypesOnly(ANCHOR_CONFIRM_FUNCTION.args)}) is missing or has drifted identity arguments; run db:migrate before Phase 2';
  END IF;
  IF to_regrole('${ANCHOR_CONFIRM_ROLE}') IS NULL
     OR to_regrole('${ANCHOR_CONFIRMER_ROLE}') IS NULL THEN
    RAISE EXCEPTION 'one or both confirmation roles are missing; Phase 1 must run before Phase 2';
  END IF;
  IF (SELECT COUNT(*) FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = '${PONTE_SCHEMA}'
         AND p.proname = '${ANCHOR_CONFIRM_FUNCTION.name}') <> 1 THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRM_FUNCTION.name} has an unexpected number of overloads';
  END IF;

  -- (B) Shape: owner, SECURITY DEFINER, exactly the approved search_path
  --     pin (not merely containing it), the exact identity arguments and
  --     the void result.
  SELECT p.proowner::regrole::text,
         p.prosecdef,
         p.proconfig,
         pg_get_function_identity_arguments(p.oid),
         pg_get_function_result(p.oid)
    INTO v_owner, v_definer, v_config, v_args, v_result
    FROM pg_proc p WHERE p.oid = v_fn;
  IF v_owner <> '${ANCHOR_CONFIRM_ROLE}' THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRM_FUNCTION.name} must be owned by ${ANCHOR_CONFIRM_ROLE} (owner=%)', v_owner;
  END IF;
  IF v_definer <> true THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRM_FUNCTION.name} must be SECURITY DEFINER';
  END IF;
  IF v_config IS DISTINCT FROM ARRAY['${ANCHOR_SEARCH_PATH}']::text[] THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRM_FUNCTION.name} proconfig must equal exactly [''${ANCHOR_SEARCH_PATH}''] (found %)',
      COALESCE(v_config::text, '<NULL>');
  END IF;
  IF v_args IS DISTINCT FROM '${ANCHOR_CONFIRM_FUNCTION.args}' THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRM_FUNCTION.name} has drifted identity arguments (%)', v_args;
  END IF;
  IF v_result <> '${ANCHOR_CONFIRM_FUNCTION.result}' THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRM_FUNCTION.name} must return ${ANCHOR_CONFIRM_FUNCTION.result} (result=%)', v_result;
  END IF;

  -- (C) The expanded function ACL, entry by entry: EXECUTE only, never
  --     grantable, never PUBLIC, only the owner itself or the confirmer as
  --     grantee, and every grantor rewritten to the owner by the
  --     migration-018 ownership transfer (aclnewowner) — the matrix was
  --     granted post-transfer by the owner itself.
  FOR rec IN
    SELECT acl.grantor,
           acl.grantee,
           acl.privilege_type,
           acl.is_grantable
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace,
      LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
     WHERE n.nspname = '${PONTE_SCHEMA}'
       AND p.oid = v_fn
  LOOP
    IF rec.privilege_type <> 'EXECUTE' THEN
      RAISE EXCEPTION 'unexpected privilege % on ${ANCHOR_CONFIRM_FUNCTION.name}', rec.privilege_type;
    END IF;
    IF rec.is_grantable THEN
      RAISE EXCEPTION 'unexpected grant option on ${ANCHOR_CONFIRM_FUNCTION.name}';
    END IF;
    IF rec.grantee = 0 THEN
      RAISE EXCEPTION 'PUBLIC still holds EXECUTE on ${ANCHOR_CONFIRM_FUNCTION.name}';
    END IF;
    IF rec.grantee NOT IN (to_regrole('${ANCHOR_CONFIRM_ROLE}'), to_regrole('${ANCHOR_CONFIRMER_ROLE}')) THEN
      RAISE EXCEPTION 'unexpected EXECUTE grantee % on ${ANCHOR_CONFIRM_FUNCTION.name}', rec.grantee::regrole::text;
    END IF;
    IF rec.grantor <> to_regrole('${ANCHOR_CONFIRM_ROLE}') THEN
      RAISE EXCEPTION 'unexpected grantor % on ${ANCHOR_CONFIRM_FUNCTION.name}', rec.grantor::regrole::text;
    END IF;
  END LOOP;

  -- (D) EXECUTE matrix across identities: exactly the confirmer may call
  --     the function; PUBLIC and every application / provider / operator /
  --     transition / owner identity are denied.
  IF NOT has_function_privilege('${ANCHOR_CONFIRMER_ROLE}', v_fn, 'EXECUTE') THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRMER_ROLE} must hold EXECUTE on ${ANCHOR_CONFIRM_FUNCTION.name}';
  END IF;
  FOREACH v_role IN ARRAY ${arrayLiteral([...confirmDenyRoles])} LOOP
    IF has_function_privilege(v_role, v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION '% must not hold EXECUTE on ${ANCHOR_CONFIRM_FUNCTION.name}', v_role;
    END IF;
  END LOOP;
  IF has_function_privilege('public', v_fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC must not hold EXECUTE on ${ANCHOR_CONFIRM_FUNCTION.name}';
  END IF;

  -- (E) Role attributes: the function owner is NOLOGIN / NOINHERIT /
  --     hardened; the confirmer is LOGIN / NOINHERIT / hardened. LOGIN and
  --     NOINHERIT are load-bearing on both (an inherited privilege or a
  --     login on the wrong role breaks the boundary).
  IF EXISTS (
    SELECT 1 FROM pg_roles
     WHERE rolname = '${ANCHOR_CONFIRM_ROLE}'
       AND (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb
            OR rolcreaterole OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRM_ROLE} must be NOLOGIN, NOINHERIT and hardened';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles
     WHERE rolname = '${ANCHOR_CONFIRMER_ROLE}'
       AND (NOT rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb
            OR rolcreaterole OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRMER_ROLE} must be LOGIN, NOINHERIT and hardened';
  END IF;

  -- (F) Membership graph, asserted in both directions with exact options:
  --     the single transfer membership (owner IN confirm, INHERIT FALSE,
  --     SET TRUE, ADMIN FALSE), optionally the provisioner's automatic
  --     ADMIN OPTION row, and nothing else — plus the confirmer as a leaf
  --     with zero memberships either way.
  IF NOT EXISTS (
    SELECT 1 FROM pg_auth_members
     WHERE roleid = '${ANCHOR_CONFIRM_ROLE}'::regrole
       AND member = '${OWNER_ROLE}'::regrole
       AND inherit_option = FALSE
       AND set_option = TRUE
       AND admin_option = FALSE
  ) THEN
    RAISE EXCEPTION '${OWNER_ROLE} membership of ${ANCHOR_CONFIRM_ROLE} must be exactly INHERIT FALSE, SET TRUE, ADMIN FALSE';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members
     WHERE roleid = '${ANCHOR_CONFIRM_ROLE}'::regrole
       AND member <> '${OWNER_ROLE}'::regrole
       AND member <> current_user::regrole
  ) THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRM_ROLE} has unexpected members';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members
     WHERE roleid = '${ANCHOR_CONFIRM_ROLE}'::regrole
       AND member = current_user::regrole
       AND NOT (admin_option = TRUE AND inherit_option = FALSE AND set_option = FALSE)
  ) THEN
    RAISE EXCEPTION 'a non-ADMIN-OPTION membership for current_user survived Phase 2 on ${ANCHOR_CONFIRM_ROLE}';
  END IF;
  -- The confirmer never holds a membership (no path to any privileged
  -- role), and receives none beyond provisioner ADMIN OPTION-only rows —
  -- the fixture administrators the provisioning suites run Phase 1 as,
  -- which confer no capability (INHERIT FALSE, SET FALSE, ADMIN TRUE).
  IF EXISTS (
    SELECT 1 FROM pg_auth_members
     WHERE member = '${ANCHOR_CONFIRMER_ROLE}'::regrole
        OR (roleid = '${ANCHOR_CONFIRMER_ROLE}'::regrole
            AND NOT (admin_option = TRUE
                     AND inherit_option = FALSE
                     AND set_option = FALSE))
  ) THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRMER_ROLE} must be a leaf role with no memberships in either direction (provisioner ADMIN OPTION rows excepted)';
  END IF;

  -- (G) Reachability. Positive: the transfer hop is SET-enabled from
  --     ponte_owner, and the transitive path ponte_migrator ->
  --     ponte_owner -> ponte_anchor_confirm resolves (SET TRUE on
  --     every hop - pg_has_role SET mode walks the membership closure).
  --     Walls: neither application identity may inherit from or SET ROLE
  --     into either confirmation role; the confirmer may reach no
  --     privileged identity at all; neither anchor-submission role may
  --     reach a confirmation role.
  IF NOT pg_has_role('${OWNER_ROLE}', '${ANCHOR_CONFIRM_ROLE}', 'SET') THEN
    RAISE EXCEPTION '${OWNER_ROLE} must be able to SET ROLE to ${ANCHOR_CONFIRM_ROLE} (ownership-transfer hop)';
  END IF;
  IF NOT pg_has_role('${MIGRATOR_ROLE}', '${ANCHOR_CONFIRM_ROLE}', 'SET') THEN
    RAISE EXCEPTION 'transitive SET ROLE reachability ${MIGRATOR_ROLE} -> ${OWNER_ROLE} -> ${ANCHOR_CONFIRM_ROLE} must hold (SET TRUE on every hop)';
  END IF;
  FOREACH v_role IN ARRAY ${arrayLiteral([APP_ROLE, APP_LOGIN_ROLE])} LOOP
    IF pg_has_role(v_role, '${ANCHOR_CONFIRM_ROLE}', 'SET')
       OR pg_has_role(v_role, '${ANCHOR_CONFIRM_ROLE}', 'USAGE')
       OR pg_has_role(v_role, '${ANCHOR_CONFIRMER_ROLE}', 'SET')
       OR pg_has_role(v_role, '${ANCHOR_CONFIRMER_ROLE}', 'USAGE') THEN
      RAISE EXCEPTION 'a confirmation role is reachable from the application identity %', v_role;
    END IF;
  END LOOP;
  FOREACH v_role IN ARRAY ${arrayLiteral([...confirmReachabilityWalls])} LOOP
    IF pg_has_role('${ANCHOR_CONFIRMER_ROLE}', v_role, 'SET')
       OR pg_has_role('${ANCHOR_CONFIRMER_ROLE}', v_role, 'USAGE') THEN
      RAISE EXCEPTION '${ANCHOR_CONFIRMER_ROLE} can reach %; the EXECUTE-only identity must be isolated', v_role;
    END IF;
  END LOOP;
  IF pg_has_role('${ANCHOR_OPERATOR_ROLE}', '${ANCHOR_CONFIRM_ROLE}', 'SET')
     OR pg_has_role('${ANCHOR_OPERATOR_ROLE}', '${ANCHOR_CONFIRM_ROLE}', 'USAGE')
     OR pg_has_role('${ANCHOR_OPERATOR_ROLE}', '${ANCHOR_CONFIRMER_ROLE}', 'USAGE')
     OR pg_has_role('${ANCHOR_TRANSITION_ROLE}', '${ANCHOR_CONFIRM_ROLE}', 'SET')
     OR pg_has_role('${ANCHOR_TRANSITION_ROLE}', '${ANCHOR_CONFIRM_ROLE}', 'USAGE')
     OR pg_has_role('${ANCHOR_TRANSITION_ROLE}', '${ANCHOR_CONFIRMER_ROLE}', 'USAGE') THEN
    RAISE EXCEPTION 'an anchor-submission role can reach a confirmation role';
  END IF;

  -- (H) Column-level privilege matrix for the function owner, compared as
  --     exact sorted sets: four SELECT + seven UPDATE columns on
  --     evidence_outbox, three SELECT columns on route_decision_evidence,
  --     nothing on any other relation, and no table-level entry anywhere.
  SELECT array_agg(DISTINCT att.attname ORDER BY att.attname)
    INTO v_sel
    FROM pg_attribute att
    JOIN pg_class c ON c.oid = att.attrelid
    JOIN pg_namespace ns ON ns.oid = c.relnamespace,
    LATERAL aclexplode(att.attacl) acl
   WHERE ns.nspname = '${PONTE_SCHEMA}'
     AND c.relname = 'evidence_outbox'
     AND acl.grantee = to_regrole('${ANCHOR_CONFIRM_ROLE}')
     AND acl.privilege_type = 'SELECT';
  IF v_sel IS DISTINCT FROM ${arrayLiteral([
    "evidence_record_id",
    "id",
    "submission_state",
    "transaction_hash",
  ])} THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRM_ROLE} evidence_outbox SELECT columns must be exactly the four approved columns (found %)',
      COALESCE(v_sel::text, '<NULL>');
  END IF;
  SELECT array_agg(DISTINCT att.attname ORDER BY att.attname)
    INTO v_upd
    FROM pg_attribute att
    JOIN pg_class c ON c.oid = att.attrelid
    JOIN pg_namespace ns ON ns.oid = c.relnamespace,
    LATERAL aclexplode(att.attacl) acl
   WHERE ns.nspname = '${PONTE_SCHEMA}'
     AND c.relname = 'evidence_outbox'
     AND acl.grantee = to_regrole('${ANCHOR_CONFIRM_ROLE}')
     AND acl.privilege_type = 'UPDATE';
  IF v_upd IS DISTINCT FROM ${arrayLiteral([
    "attestor_address",
    "confirmed_at",
    "confirmed_block_hash",
    "confirmed_block_number",
    "last_failure_at",
    "last_failure_class",
    "submission_state",
  ])} THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRM_ROLE} evidence_outbox UPDATE columns must be exactly the seven approved columns (found %)',
      COALESCE(v_upd::text, '<NULL>');
  END IF;
  SELECT array_agg(DISTINCT att.attname ORDER BY att.attname)
    INTO v_evi
    FROM pg_attribute att
    JOIN pg_class c ON c.oid = att.attrelid
    JOIN pg_namespace ns ON ns.oid = c.relnamespace,
    LATERAL aclexplode(att.attacl) acl
   WHERE ns.nspname = '${PONTE_SCHEMA}'
     AND c.relname = 'route_decision_evidence'
     AND acl.grantee = to_regrole('${ANCHOR_CONFIRM_ROLE}')
     AND acl.privilege_type = 'SELECT';
  IF v_evi IS DISTINCT FROM ${arrayLiteral(["chain_id", "id", "public_evidence_id"])} THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRM_ROLE} route_decision_evidence SELECT columns must be exactly the three approved columns (found %)',
      COALESCE(v_evi::text, '<NULL>');
  END IF;
  -- Exactly thirteen column ACL entries in total for the function owner on
  -- these two tables, and zero column entries on every other relation.
  SELECT COUNT(*) INTO v_count
    FROM pg_attribute att
    JOIN pg_class c ON c.oid = att.attrelid
    JOIN pg_namespace ns ON ns.oid = c.relnamespace,
    LATERAL aclexplode(att.attacl) acl
   WHERE ns.nspname = '${PONTE_SCHEMA}'
     AND c.relname IN ('evidence_outbox', 'route_decision_evidence')
     AND acl.grantee = to_regrole('${ANCHOR_CONFIRM_ROLE}');
  -- 4 SELECT + 7 UPDATE on evidence_outbox, plus 3 SELECT on
  -- route_decision_evidence = 14 column-level entries.
  IF v_count <> 14 THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRM_ROLE} must hold exactly 14 column privilege entries on the two confirmation tables (found %)', v_count;
  END IF;
  SELECT COUNT(*) INTO v_count
    FROM pg_attribute att
    JOIN pg_class c ON c.oid = att.attrelid
    JOIN pg_namespace ns ON ns.oid = c.relnamespace,
    LATERAL aclexplode(att.attacl) acl
   WHERE ns.nspname = '${PONTE_SCHEMA}'
     AND c.relname NOT IN ('evidence_outbox', 'route_decision_evidence', '${AUDIT_TABLE}')
     AND acl.grantee = to_regrole('${ANCHOR_CONFIRM_ROLE}');
  IF v_count <> 0 THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRM_ROLE} holds column privileges outside the confirmation tables and the audit table (% entries)', v_count;
  END IF;
  -- PR-E1: on the audit table this identity is one of the four approved
  -- writers — exactly the nine INSERT entries (the capture trigger supplies
  -- the columns explicitly and captured_at takes its DEFAULT) and nothing
  -- else (verified per-column by the audit-objects:verify step as well).
  SELECT COUNT(*) INTO v_count
    FROM pg_attribute att
    JOIN pg_class c ON c.oid = att.attrelid
    JOIN pg_namespace ns ON ns.oid = c.relnamespace,
    LATERAL aclexplode(att.attacl) acl
   WHERE ns.nspname = '${PONTE_SCHEMA}'
     AND c.relname = '${AUDIT_TABLE}'
     AND acl.grantee = to_regrole('${ANCHOR_CONFIRM_ROLE}');
  IF v_count <> 9 THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRM_ROLE} must hold exactly 9 column privilege entries on ${AUDIT_TABLE} (found %)', v_count;
  END IF;
  -- No table-level (or sequence-level) ACL entry for the function owner
  -- anywhere: its access is column-scoped by construction.
  SELECT COUNT(*) INTO v_count
    FROM pg_class c
    JOIN pg_namespace ns ON ns.oid = c.relnamespace,
    LATERAL aclexplode(c.relacl) acl
   WHERE ns.nspname = '${PONTE_SCHEMA}'
     AND acl.grantee = to_regrole('${ANCHOR_CONFIRM_ROLE}');
  IF v_count <> 0 THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRM_ROLE} holds table-level privileges (% entries); only column-level grants are approved', v_count;
  END IF;
  -- The confirmer holds NO relation privilege of any kind — its entire
  -- object surface is the single function EXECUTE asserted in (C)/(D).
  SELECT COUNT(*) INTO v_count
    FROM pg_class c
    JOIN pg_namespace ns ON ns.oid = c.relnamespace,
    LATERAL aclexplode(c.relacl) acl
   WHERE ns.nspname = '${PONTE_SCHEMA}'
     AND acl.grantee = to_regrole('${ANCHOR_CONFIRMER_ROLE}');
  IF v_count <> 0 THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRMER_ROLE} holds table-level privileges (% entries); it must be EXECUTE-only', v_count;
  END IF;
  SELECT COUNT(*) INTO v_count
    FROM pg_attribute att
    JOIN pg_class c ON c.oid = att.attrelid
    JOIN pg_namespace ns ON ns.oid = c.relnamespace,
    LATERAL aclexplode(att.attacl) acl
   WHERE ns.nspname = '${PONTE_SCHEMA}'
     AND acl.grantee = to_regrole('${ANCHOR_CONFIRMER_ROLE}');
  IF v_count <> 0 THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRMER_ROLE} holds column privileges (% entries); it must be EXECUTE-only', v_count;
  END IF;
  -- The confirmer's function surface is exactly one EXECUTE entry, on the
  -- confirmation function itself.
  SELECT COUNT(*) INTO v_count
    FROM pg_proc p
    JOIN pg_namespace ns ON ns.oid = p.pronamespace,
    LATERAL aclexplode(p.proacl) acl
   WHERE ns.nspname = '${PONTE_SCHEMA}'
     AND acl.grantee = to_regrole('${ANCHOR_CONFIRMER_ROLE}')
     AND acl.privilege_type = 'EXECUTE';
  IF v_count <> 1 THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRMER_ROLE} must hold EXECUTE on exactly one function (found %)', v_count;
  END IF;
  SELECT COUNT(*) INTO v_count
    FROM pg_proc p
    JOIN pg_namespace ns ON ns.oid = p.pronamespace,
    LATERAL aclexplode(p.proacl) acl
   WHERE ns.nspname = '${PONTE_SCHEMA}'
     AND acl.grantee = to_regrole('${ANCHOR_CONFIRMER_ROLE}')
     AND p.oid <> v_fn;
  IF v_count <> 0 THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRMER_ROLE} holds EXECUTE on functions other than ${ANCHOR_CONFIRM_FUNCTION.name} (% entries)', v_count;
  END IF;

  -- (I) Schema reachability for the confirmer: USAGE only, never CREATE.
  IF NOT has_schema_privilege('${ANCHOR_CONFIRMER_ROLE}', '${PONTE_SCHEMA}', 'USAGE') THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRMER_ROLE} must have USAGE on schema ${PONTE_SCHEMA}';
  END IF;
  IF has_schema_privilege('${ANCHOR_CONFIRMER_ROLE}', '${PONTE_SCHEMA}', 'CREATE') THEN
    RAISE EXCEPTION '${ANCHOR_CONFIRMER_ROLE} must not have CREATE on schema ${PONTE_SCHEMA}';
  END IF;
END $$;`,
  });

  // (PR-E1) Audit-object verification: the approved evidence_outbox_audit
  // surface exactly as migration 019 created it, re-read after every grant in
  // this plan has run. Any drift — a widened privilege, a lost writer grant, a
  // re-enabled PUBLIC EXECUTE, a swapped trigger, a weakened guard — fails
  // the provisioning run explicitly.
  steps.push({
    id: "audit-objects:verify",
    sql: `DO $$
DECLARE
  v_relid oid;
  v_owner text;
  v_count integer;
  v_grantees text;
  v_grantable boolean;
  v_config text[];
  v_mode boolean;
  v_role text;
  v_one text;
  v_src text;
  v_tgtype integer;
  v_enabled text;
  v_actual text;
  v_expected text;
  v_foid oid;
  v_cols CONSTANT text[] := ARRAY[${AUDIT_INSERT_COLUMNS.map((c) => `'${c}'`).join(", ")}];
BEGIN
  v_relid := to_regclass('${PONTE_SCHEMA}.${AUDIT_TABLE}');
  IF v_relid IS NULL THEN
    RAISE EXCEPTION 'audit verify: ${AUDIT_TABLE} is missing (run db:migrate before Phase 2)';
  END IF;

  SELECT c.relowner::regrole::text INTO v_owner
    FROM pg_class c WHERE c.oid = v_relid;
  IF v_owner <> '${OWNER_ROLE}' THEN
    RAISE EXCEPTION 'audit verify: ${AUDIT_TABLE} must be owned by ${OWNER_ROLE} (got %)', v_owner;
  END IF;

  -- No table-level privilege on the audit table for any managed identity
  -- (ponte_owner excluded: it owns the table and inherently holds every
  -- privilege on it — ownership is not an ACL grant).
  FOREACH v_role IN ARRAY ARRAY[
    ${[APP_ROLE, APP_LOGIN_ROLE, ANCHOR_TRANSITION_ROLE, ANCHOR_CONFIRM_ROLE, ANCHOR_OPERATOR_ROLE, REWRAP_OPERATOR_ROLE, ANCHOR_CONFIRMER_ROLE, MIGRATOR_ROLE, ROUTING_LOCK_ROLE, DEK_REWRAP_ROLE]
      .map((r) => `'${r}'`)
      .join(", ")}
  ] LOOP
    IF has_table_privilege(v_role, v_relid, 'SELECT')
       OR has_table_privilege(v_role, v_relid, 'INSERT')
       OR has_table_privilege(v_role, v_relid, 'UPDATE')
       OR has_table_privilege(v_role, v_relid, 'DELETE')
       OR has_table_privilege(v_role, v_relid, 'TRUNCATE') THEN
      RAISE EXCEPTION 'audit verify: % holds a table-level privilege on ${AUDIT_TABLE}', v_role;
    END IF;
  END LOOP;

  -- The four writers hold the column-scoped INSERT (for ponte_owner that
  -- falls out of ownership); the three column-grant writers must hold nothing
  -- beyond INSERT.
  -- The COMPLETE column ACL entry set per runtime writer (including
  -- aclexplode().is_grantable) must equal the approved nine-column INSERT
  -- set WITHOUT any grant option — presence-only checks would allow extras
  -- (such as the retired captured_at grant) or a leaked grant option.
  SELECT string_agg(u.col || ':INSERT:false', ',' ORDER BY u.col)
    INTO v_expected
    FROM unnest(v_cols) AS u(col);
  FOREACH v_role IN ARRAY ARRAY[${[APP_LOGIN_ROLE, ANCHOR_TRANSITION_ROLE, ANCHOR_CONFIRM_ROLE]
    .map((r) => `'${r}'`)
    .join(", ")}] LOOP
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
        'audit verify: % column ACL set must be exactly the approved non-grantable INSERT set (got %, want %)',
        v_role, COALESCE(v_actual, '<none>'), v_expected;
    END IF;
  END LOOP;
  -- ${OWNER_ROLE} is handled separately: the trusted table owner's EXPLICIT
  -- column grants must be exactly the approved nine INSERT entries, but its
  -- inherent ownership capabilities are not ordinary runtime grants, so
  -- grantability is deliberately not asserted for the owner here.
  SELECT string_agg(u.col || ':INSERT', ',' ORDER BY u.col)
    INTO v_expected
    FROM unnest(v_cols) AS u(col);
  SELECT string_agg(att.attname || ':' || acl.privilege_type,
                    ',' ORDER BY att.attname, acl.privilege_type)
    INTO v_actual
    FROM pg_attribute att
    JOIN pg_class c ON c.oid = att.attrelid,
    LATERAL aclexplode(att.attacl) acl
   WHERE c.oid = v_relid
     AND acl.grantee = to_regrole('${OWNER_ROLE}');
  IF v_actual IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION
      'audit verify: ${OWNER_ROLE} explicit column ACL set must be exactly the approved INSERT set (got %, want %)',
      COALESCE(v_actual, '<none>'), v_expected;
  END IF;
  FOREACH v_role IN ARRAY ARRAY[${[APP_LOGIN_ROLE, ANCHOR_TRANSITION_ROLE, ANCHOR_CONFIRM_ROLE]
    .map((r) => `'${r}'`)
    .join(", ")}] LOOP
    FOREACH v_one IN ARRAY v_cols LOOP
      IF has_column_privilege(v_role::name, v_relid, v_one, 'SELECT')
         OR has_column_privilege(v_role::name, v_relid, v_one, 'UPDATE')
         OR has_column_privilege(v_role::name, v_relid, v_one, 'REFERENCES') THEN
        RAISE EXCEPTION 'audit verify: % must hold INSERT only on %.%', v_role, '${AUDIT_TABLE}', v_one;
      END IF;
    END LOOP;
  END LOOP;

  -- Every non-writer managed identity holds ZERO column ACL entries across
  -- the complete inventory of actual user columns (not just the nine
  -- approved writer columns): a privilege on id or captured_at must be
  -- rejected too.
  FOREACH v_role IN ARRAY ARRAY[
    ${[
      APP_ROLE,
      ANCHOR_OPERATOR_ROLE,
      REWRAP_OPERATOR_ROLE,
      ANCHOR_CONFIRMER_ROLE,
      MIGRATOR_ROLE,
      ROUTING_LOCK_ROLE,
      DEK_REWRAP_ROLE,
    ]
      .map((r) => `'${r}'`)
      .join(", ")}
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
      RAISE EXCEPTION 'audit verify: non-writer % holds % column ACL entries on ${AUDIT_TABLE} (want0)', v_role, v_count;
    END IF;
  END LOOP;

  -- The complete set of column-ACL grantees on the audit table is exactly
  -- the four approved writer identities — no unexpected role may hold any
  -- column privilege.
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
     '${[ANCHOR_CONFIRM_ROLE, ANCHOR_TRANSITION_ROLE, APP_LOGIN_ROLE, OWNER_ROLE]
       .sort()
       .join(",")}' THEN
    RAISE EXCEPTION
      'audit verify: audit column ACL grantees must be exactly the four approved writers (got %)',
      COALESCE(v_actual, '<none>');
  END IF;

  -- No PUBLIC column ACL entry on the table.
  SELECT count(*) INTO v_count
    FROM pg_attribute att
    JOIN pg_class c ON c.oid = att.attrelid,
    LATERAL aclexplode(att.attacl) acl
   WHERE c.oid = v_relid AND acl.grantee = 0;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'audit verify: PUBLIC holds % column entries on ${AUDIT_TABLE}', v_count;
  END IF;

  -- The three CHECK constraints are present.
  SELECT count(*) INTO v_count
    FROM pg_constraint
   WHERE conrelid = v_relid AND contype = 'c'
     AND conname IN (
       'evidence_outbox_audit_operation_check',
       'evidence_outbox_audit_shape_check',
       'evidence_outbox_audit_digest_check'
     );
  IF v_count <> 3 THEN
    RAISE EXCEPTION 'audit verify: expected3 CHECK constraints, found %', v_count;
  END IF;

  -- Capture trigger: present, enabled in the ordinary 'O' state (not merely
  -- "not D": 'R' would fire only in replica mode), AFTER+ROW+INSERT/UPDATE/
  -- DELETE, and referencing exactly the capture function (tgfoid identity —
  -- name/event matching alone would accept a re-pointed trigger). Measured
  -- tgtype encoding: AFTER carries no bit (absence of BEFORE), so
  -- ROW|AFTER|INSERT|UPDATE|DELETE = 1+4+8+16 = 29.
  SELECT t.tgtype, t.tgenabled::text, t.tgfoid
    INTO v_tgtype, v_enabled, v_foid
    FROM pg_trigger t
   WHERE t.tgrelid = '${PONTE_SCHEMA}.evidence_outbox'::regclass
     AND t.tgname = 'audit_outbox_row' AND NOT t.tgisinternal;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'audit verify: audit_outbox_row trigger missing on evidence_outbox';
  END IF;
  IF v_tgtype <> 29 THEN
    RAISE EXCEPTION 'audit verify: audit_outbox_row tgtype % (want29)', v_tgtype;
  END IF;
  IF v_enabled <> 'O' THEN
    RAISE EXCEPTION 'audit verify: audit_outbox_row tgenabled % (want O)', v_enabled;
  END IF;
  IF v_foid IS DISTINCT FROM
     to_regprocedure('${PONTE_SCHEMA}.audit_outbox_row()') THEN
    SELECT p.oid::regprocedure::text INTO v_src
      FROM pg_proc p WHERE p.oid = v_foid;
    RAISE EXCEPTION
      'audit verify: audit_outbox_row trigger references % (want ${PONTE_SCHEMA}.audit_outbox_row())',
      COALESCE(v_src, '<unresolvable function oid>');
  END IF;

  -- Guard trigger: present, enabled in the ordinary 'O' state,
  -- BEFORE+ROW+INSERT (7), and referencing exactly the guard function
  -- (tgfoid identity).
  SELECT t.tgtype, t.tgenabled::text, t.tgfoid
    INTO v_tgtype, v_enabled, v_foid
    FROM pg_trigger t
   WHERE t.tgrelid = v_relid
     AND t.tgname = 'enforce_evidence_outbox_audit_insert'
     AND NOT t.tgisinternal;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'audit verify: enforce_evidence_outbox_audit_insert trigger missing';
  END IF;
  IF v_tgtype <> 7 THEN
    RAISE EXCEPTION 'audit verify: guard trigger tgtype % (want7)', v_tgtype;
  END IF;
  IF v_enabled <> 'O' THEN
    RAISE EXCEPTION 'audit verify: enforce_evidence_outbox_audit_insert tgenabled % (want O)', v_enabled;
  END IF;
  IF v_foid IS DISTINCT FROM
     to_regprocedure('${PONTE_SCHEMA}.enforce_evidence_outbox_audit_insert()') THEN
    SELECT p.oid::regprocedure::text INTO v_src
      FROM pg_proc p WHERE p.oid = v_foid;
    RAISE EXCEPTION
      'audit verify: enforce_evidence_outbox_audit_insert trigger references % (want ${PONTE_SCHEMA}.enforce_evidence_outbox_audit_insert())',
      COALESCE(v_src, '<unresolvable function oid>');
  END IF;

  -- No runtime identity holds direct TRUNCATE on evidence_outbox: the
  -- row-level capture trigger does not fire for TRUNCATE, so a direct
  -- TRUNCATE would silently destroy rows without an audit record.
  -- ponte_owner is excluded — the trusted-owner boundary is documented,
  -- and the fixture reset truncates both tables together by design.
  FOREACH v_role IN ARRAY ARRAY[
    '${APP_ROLE}', '${APP_LOGIN_ROLE}', '${ANCHOR_TRANSITION_ROLE}',
    '${ANCHOR_CONFIRM_ROLE}', '${ANCHOR_OPERATOR_ROLE}',
    '${ANCHOR_CONFIRMER_ROLE}', '${REWRAP_OPERATOR_ROLE}',
    '${MIGRATOR_ROLE}', '${ROUTING_LOCK_ROLE}', '${DEK_REWRAP_ROLE}'
  ] LOOP
    IF has_table_privilege(v_role, '${PONTE_SCHEMA}.evidence_outbox'::regclass, 'TRUNCATE') THEN
      RAISE EXCEPTION 'audit verify: % holds TRUNCATE on evidence_outbox', v_role;
    END IF;
  END LOOP;

  -- Function properties: owner, invoker mode, pinned search_path, volatility.
  FOR v_role, v_config, v_mode IN
    SELECT p.proowner::regrole::text, p.proconfig, p.prosecdef
      FROM pg_proc p
     WHERE p.oid IN (
       to_regprocedure('${PONTE_SCHEMA}.${AUDIT_DIGEST_FUNCTION.name}(jsonb)'),
       to_regprocedure('${PONTE_SCHEMA}.audit_outbox_row()'),
       to_regprocedure('${PONTE_SCHEMA}.enforce_evidence_outbox_audit_insert()')
     )
  LOOP
    IF v_role <> '${OWNER_ROLE}' THEN
      RAISE EXCEPTION 'audit verify: audit function owned by %, want ${OWNER_ROLE}', v_role;
    END IF;
    IF v_mode THEN
      RAISE EXCEPTION 'audit verify: audit functions must be SECURITY INVOKER';
    END IF;
  END LOOP;
  -- The capture function pins DateStyle, TimeZone and bytea_output on top of
  -- search_path so to_jsonb(NEW) serialization is GUC-independent (bytea
  -- must stay hex; timestamps ISO/UTC) — the other two helpers pin only
  -- search_path.
  SELECT p.proconfig INTO v_config
    FROM pg_proc p
   WHERE p.oid = to_regprocedure('${PONTE_SCHEMA}.audit_outbox_row()');
  IF v_config IS DISTINCT FROM ARRAY[
    'search_path=pg_catalog, public, pg_temp',
    'DateStyle=ISO, MDY',
    'TimeZone=UTC',
    'bytea_output=hex'
  ]::text[] THEN
    RAISE EXCEPTION 'audit verify: capture function proconfig drift: %', v_config;
  END IF;
  FOR v_role, v_config IN
    SELECT p.proowner::regrole::text, p.proconfig
      FROM pg_proc p
     WHERE p.oid IN (
       to_regprocedure('${PONTE_SCHEMA}.${AUDIT_DIGEST_FUNCTION.name}(jsonb)'),
       to_regprocedure('${PONTE_SCHEMA}.enforce_evidence_outbox_audit_insert()')
     )
  LOOP
    IF v_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp']::text[] THEN
      RAISE EXCEPTION 'audit verify: audit function search_path drift: %', v_config;
    END IF;
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
     WHERE oid = to_regprocedure('${PONTE_SCHEMA}.${AUDIT_DIGEST_FUNCTION.name}(jsonb)')
       AND provolatile = 'i'
  ) THEN
    RAISE EXCEPTION 'audit verify: digest helper must exist and be IMMUTABLE';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc
     WHERE oid IN (
       to_regprocedure('${PONTE_SCHEMA}.audit_outbox_row()'),
       to_regprocedure('${PONTE_SCHEMA}.enforce_evidence_outbox_audit_insert()')
     )
       AND provolatile <> 'v'
  ) THEN
    RAISE EXCEPTION 'audit verify: audit trigger functions must be VOLATILE';
  END IF;

  -- The guard source still carries the depth-plus-identity checks.
  SELECT pg_get_functiondef(oid) INTO v_src
    FROM pg_proc
   WHERE oid = to_regprocedure('${PONTE_SCHEMA}.enforce_evidence_outbox_audit_insert()');
  IF v_src NOT LIKE '%pg_trigger_depth()%'
     OR v_src NOT LIKE '%ponte_app_login%'
     OR v_src NOT LIKE '%${ANCHOR_CONFIRM_ROLE}%'
     OR v_src NOT LIKE '%${OWNER_ROLE}%' THEN
    RAISE EXCEPTION 'audit verify: guard function lost the depth+identity checks';
  END IF;

  -- Digest EXECUTE ACL exactly: owner, app group, transition, confirm.
  SELECT count(*),
         string_agg(a.grantee::regrole::text, ',' ORDER BY a.grantee::regrole::text),
         bool_or(a.is_grantable)
    INTO v_count, v_grantees, v_grantable
    FROM pg_proc p,
         LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
   WHERE p.oid = to_regprocedure('${PONTE_SCHEMA}.${AUDIT_DIGEST_FUNCTION.name}(jsonb)');
  IF v_count <> 4
     OR v_grantees IS DISTINCT FROM '${[
       ANCHOR_CONFIRM_ROLE,
       ANCHOR_TRANSITION_ROLE,
       APP_ROLE,
       OWNER_ROLE,
     ].sort().join(",")}'
     OR v_grantable THEN
    RAISE EXCEPTION
      'audit verify: digest EXECUTE ACL must be owner+app+transition+confirm (count=%, grantees=%, grantable=%)',
      v_count, v_grantees, v_grantable;
  END IF;

  -- Trigger functions: PUBLIC revoked; owner-only ACL.
  FOR v_count, v_grantees, v_grantable IN
    SELECT count(*),
           string_agg(a.grantee::regrole::text, ',' ORDER BY a.grantee::regrole::text),
           bool_or(a.is_grantable)
      FROM pg_proc p,
           LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
     WHERE p.oid IN (
       to_regprocedure('${PONTE_SCHEMA}.audit_outbox_row()'),
       to_regprocedure('${PONTE_SCHEMA}.enforce_evidence_outbox_audit_insert()')
     )
     GROUP BY p.oid
  LOOP
    IF v_count <> 1 OR v_grantees <> '${OWNER_ROLE}' OR v_grantable THEN
      RAISE EXCEPTION
        'audit verify: trigger function ACL must be owner-only (count=%, grantees=%, grantable=%)',
        v_count, v_grantees, v_grantable;
    END IF;
  END LOOP;
END $$;`,
  });

  // (final) Final membership verification. Strict: every approved edge exists
  //      and no temporary elevation row survived the phase.
  steps.push(
    managedRoleMembershipGuard(MEMBERSHIP_VERIFY_STEP, {
      requirePermanent: true,
      allowOwnElevation: false,
    }),
  );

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
export async function verifyExpectedObjects(client: {
  query: (sql: string) => Promise<{ rows: unknown[] }>;
}): Promise<{ missingTables: string[]; missingFunctions: string[] }> {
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
    (
      (await client.query(
        `SELECT p.proname
           FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = '${PONTE_SCHEMA}'
            AND (p.proname || '()') = ANY(${arrayLiteral([...TRIGGER_FUNCTIONS])})`,
      )) as { rows: { proname: string }[] }
    ).rows.map((row) => row.proname),
  );
  for (const fn of TRIGGER_FUNCTIONS) {
    if (!present.has(fn.replace("()", ""))) missingFunctions.push(fn);
  }

  // Phase 2C.3: the two SECURITY DEFINER lock functions are matched by exact
  // signature (identity arguments and return type), not by name. A function
  // with the right name but the wrong signature would pass a name-only check
  // and then fail the call site; reporting it as missing here is the
  // explicit, early failure the two-phase design promises.
  const lockFunctions = (
    (await client.query(
      `SELECT p.proname,
              pg_get_function_identity_arguments(p.oid) AS args,
              pg_get_function_result(p.oid) AS result
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = '${PONTE_SCHEMA}'
          AND p.proname = ANY(${arrayLiteral([
            ...ROUTING_LOCK_FUNCTIONS.map((fn) => fn.name),
          ])})`,
    )) as { rows: { proname: string; args: string; result: string }[] }
  ).rows;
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
  const dekWrappingFunctions = (
    (await client.query(
      `SELECT p.proname,
              pg_get_function_identity_arguments(p.oid) AS args,
              pg_get_function_result(p.oid) AS result
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = '${PONTE_SCHEMA}'
          AND p.proname = ANY(${arrayLiteral([
            ...DEK_WRAPPING_FUNCTIONS.map((fn) => fn.name),
          ])})`,
    )) as { rows: { proname: string; args: string; result: string }[] }
  ).rows;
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

  // PR-A: the eight migration-017 functions are matched by exact signature
  // (identity arguments and return type), on the same principle as the lock
  // and DEK functions above. The trigger function is covered by the
  // TRIGGER_FUNCTIONS name check at the top of this function.
  const anchorFunctions = (
    (await client.query(
      `SELECT p.proname,
              pg_get_function_identity_arguments(p.oid) AS args,
              pg_get_function_result(p.oid) AS result
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = '${PONTE_SCHEMA}'
          AND p.proname = ANY(${arrayLiteral([
            ...ANCHOR_FUNCTIONS.map((fn) => fn.name),
          ])})`,
    )) as { rows: { proname: string; args: string; result: string }[] }
  ).rows;
  for (const expected of ANCHOR_FUNCTIONS) {
    const found = anchorFunctions.find((row) => row.proname === expected.name);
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

  // PR-C: the migration-018 confirmation function is matched by exact
  // signature (identity arguments and return type), on the same principle
  // as the lock, DEK and anchor functions above. Phase 2 grants EXECUTE on
  // exactly this signature, so a name-only presence check would let a
  // drifted signature pass the preflight and then fail the grant.
  const confirmFunctions = (
    (await client.query(
      `SELECT p.proname,
              pg_get_function_identity_arguments(p.oid) AS args,
              pg_get_function_result(p.oid) AS result
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = '${PONTE_SCHEMA}'
          AND p.proname = '${ANCHOR_CONFIRM_FUNCTION.name}'`,
    )) as { rows: { proname: string; args: string; result: string }[] }
  ).rows;
  for (const expected of [ANCHOR_CONFIRM_FUNCTION]) {
    const found = confirmFunctions.find(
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

  // PR-E1: the migration-019 digest helper is matched by exact signature (one
  // jsonb identity argument, bytea result), on the same principle as the lock,
  // DEK, anchor and confirmation functions above. Phase 2 grants EXECUTE on
  // exactly this signature, so a name-only presence check would let a drifted
  // signature pass the preflight and then fail the grant.
  const auditDigestFunctions = (
    (await client.query(
      `SELECT p.proname,
              pg_get_function_identity_arguments(p.oid) AS args,
              pg_get_function_result(p.oid) AS result
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = '${PONTE_SCHEMA}'
          AND p.proname = '${AUDIT_DIGEST_FUNCTION.name}'`,
    )) as { rows: { proname: string; args: string; result: string }[] }
  ).rows;
  for (const expected of [AUDIT_DIGEST_FUNCTION]) {
    const found = auditDigestFunctions.find(
      (row) => row.proname === expected.name,
    );
    if (
      !found ||
      found.args !== "p_state jsonb" ||
      found.result !== "bytea"
    ) {
      missingFunctions.push(
        `${expected.name}(p_state jsonb) returns bytea`,
      );
    }
  }

  return { missingTables, missingFunctions };
}

type Queryable = {
  query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
};

/**
 * Applies the Phase 1 plan on an already-connected client.
 *
 * Runs as the authenticated non-superuser CREATEROLE administrator. The plan
 * includes read-only preflight and verification steps that fail closed before
 * or after mutations as appropriate. Each step is executed in its own implicit
 * transaction; the `ALTER DEFAULT PRIVILEGES` step wraps its temp membership
 * grant, role switch, ADP, and revoke in a single implicit transaction so the
 * temp grant never persists independently.
 *
 * Provisioning is a catalogue-only operation, so partial application is
 * recoverable by simply running it again — which is the property that makes
 * idempotency worth having.
 */
export async function applyProvisioningPhase1(
  client: Queryable,
  options: ProvisioningOptions,
): Promise<ProvisioningReport> {
  const steps = provisioningPlanPhase1(options);
  const stepsApplied: string[] = [];
  for (const step of steps) {
    try {
      await client.query(step.sql);
    } catch (error) {
      // The membership guard's message is what tells the operator which row
      // to reconcile, so it is typed for sanitized display by the runner.
      // Every other Phase 1 failure keeps its existing, untyped contract.
      if (
        step.id === MEMBERSHIP_PREFLIGHT_STEP ||
        step.id === MEMBERSHIP_VERIFY_STEP
      ) {
        throw ProvisioningFailureError.wrap("phase1", step.id, step.id, error);
      }
      throw error;
    }
    stepsApplied.push(step.id);
  }
  return readProvisioningReport(client, { stepsApplied, phase: "phase1" });
}

/**
 * Applies the Phase 2 plan on an already-connected client.
 *
 * First verifies every expected table and trigger function exists, failing
 * explicitly (`ProvisioningObjectsMissingError`) if any are absent. Then
 * applies the drift revocations and the approved privilege matrix.
 *
 * Phase 2 runs as the connecting identity (bootstrap superuser OR a
 * non-superuser CREATEROLE administrator). Each drift revocation and grant is
 * executed in the context of the role that OWNS the object — via a temporary
 * SET-enabled self-grant created and removed inside each owner-context block —
 * because a role can only revoke or grant on objects it owns. Running a
 * blanket `REVOKE ALL ON ALL TABLES IN SCHEMA` as a non-owner fails on every
 * table owned by another role (42501), and a blanket function revoke silently
 * skips functions owned by other roles. The owner-context blocks split the
 * operations by actual object owner: `ponte_owner` (tables, sequences,
 * trigger functions, evidence/sidecar grants), `ponte_routing_lock` (lock
 * functions), and `ponte_dek_rewrap` (DEK functions). Temporary memberships
 * and schema grants never survive a completed or failed run: each block is a
 * single implicit transaction that creates and removes its own temporary
 * grant.
 *
 * Every failure is attributed without changing what runs: an unexpected
 * preflight error is rethrown as a `ProvisioningFailureError` with stage
 * `verifyExpectedObjects`; a failing step carries that step's own `id` as
 * its stage, plus the SQLSTATE and a sanitized, bounded message — never the
 * statement text, SQL parameters, or driver detail/hint/context/stack; and
 * a failing catalogue read-back carries stage `readProvisioningReport`.
 * The missing-objects verdict keeps its own class and its fail-closed
 * semantics. Step order, owner-context blocks, transaction boundaries and
 * idempotency are untouched.
 */
export async function applyProvisioningPhase2(
  client: Queryable,
  options: ProvisioningOptions,
): Promise<ProvisioningReport> {
  let missing: { missingTables: string[]; missingFunctions: string[] };
  try {
    missing = await verifyExpectedObjects(client);
  } catch (error) {
    throw ProvisioningFailureError.wrap(
      "phase2",
      PROVISIONING_PREFLIGHT_STAGE,
      undefined,
      error,
    );
  }
  const { missingTables, missingFunctions } = missing;
  if (missingTables.length || missingFunctions.length) {
    throw new ProvisioningObjectsMissingError(missingTables, missingFunctions);
  }

  const steps = provisioningPlanPhase2(options);
  const stepsApplied: string[] = [];
  for (const step of steps) {
    try {
      await client.query(step.sql);
    } catch (error) {
      throw ProvisioningFailureError.wrap("phase2", step.id, step.id, error);
    }
    stepsApplied.push(step.id);
  }
  try {
    return await readProvisioningReport(client, {
      stepsApplied,
      phase: "phase2",
    });
  } catch (error) {
    throw ProvisioningFailureError.wrap(
      "phase2",
      PROVISIONING_REPORT_STAGE,
      undefined,
      error,
    );
  }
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
   * from `pg_auth_members` for both privileged roles. `ponte_dek_rewrap`
   * is a leaf in both directions. `ponte_rewrap_operator` may have
   * exactly one member — the Aiven service administrator (`avnadmin`) —
   * and no parent memberships.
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
    rows: {
      object_type: string;
      object_name: string;
      privilege_type: string;
    }[];
  };

  const appUpdateColumns: Record<string, string[]> = {};
  for (const row of appUpdate.rows) {
    (appUpdateColumns[row.table_name] ??= []).push(row.column_name);
  }

  // Phase 1 Aiven-compatible readback: provider-login `pg_db_role_setting`
  // inspection. Checks for role-specific default `role=` settings.
  const providerDbRoleSetting = (await client.query(
    `SELECT ro.rolname, s.setconfig
       FROM pg_db_role_setting s
       JOIN pg_roles ro ON ro.oid = s.setrole
      WHERE ro.rolname = ANY(${arrayLiteral([
        APP_LOGIN_ROLE,
        MIGRATOR_ROLE,
        REWRAP_OPERATOR_ROLE,
      ])})`,
  )) as { rows: { rolname: string; setconfig: string[] }[] };

  // Phase 1 Aiven-compatible readback: ALL pg_auth_members rows for the
  // authenticated administrator's memberships in SQL-managed group roles.
  // Every row is preserved (including duplicate role/member pairs with
  // different grantors), along with the grantor and all three option flags.
  // No filtering — reconciliation compares the complete expected graph.
  const adminMemberships = (await client.query(
    `SELECT g.rolname AS roleid,
            am.grantor::regrole::text AS grantor,
            am.member::regrole::text AS member,
            am.admin_option,
            am.inherit_option,
            am.set_option
       FROM pg_auth_members am
       JOIN pg_roles g ON g.oid = am.roleid
      WHERE g.rolname = ANY(${arrayLiteral([
        OWNER_ROLE,
        APP_ROLE,
        ROUTING_LOCK_ROLE,
        DEK_REWRAP_ROLE,
      ])})
        AND am.member = current_user::regrole
      ORDER BY g.rolname, am.grantor::regrole::text`,
  )) as {
    rows: {
      roleid: string;
      grantor: string;
      member: string;
      admin_option: boolean;
      inherit_option: boolean;
      set_option: boolean;
    }[];
  };

  // Phase 1 Aiven-compatible readback: effective schema privileges for
  // `ponte_owner` on the app schema.
  const schemaOwnerEffective = (await client.query(
    `SELECT has_schema_privilege('${OWNER_ROLE}', '${PONTE_SCHEMA}', 'USAGE') AS usage,
            has_schema_privilege('${OWNER_ROLE}', '${PONTE_SCHEMA}', 'CREATE') AS create`,
  )) as { rows: { usage: boolean; create: boolean }[] };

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
    providerLoginAttributes: Object.fromEntries(
      [APP_LOGIN_ROLE, MIGRATOR_ROLE, REWRAP_OPERATOR_ROLE].map((name) => {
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
    providerLoginDbRoleSetting: Object.fromEntries(
      [APP_LOGIN_ROLE, MIGRATOR_ROLE, REWRAP_OPERATOR_ROLE].map((name) => {
        const rows = providerDbRoleSetting.rows.filter(
          (row) => row.rolname === name,
        );
        const hasUnsafeRoleSetting = rows.some((row) =>
          row.setconfig.some((s) => s.startsWith("role=")),
        );
        return [name, { hasUnsafeRoleSetting }];
      }),
    ),
    adminMemberships: adminMemberships.rows.map((row) => ({
      roleid: row.roleid,
      grantor: row.grantor,
      member: row.member,
      adminOption: row.admin_option,
      inheritOption: row.inherit_option,
      setOption: row.set_option,
    })),
    schemaOwnerEffective: {
      usage: schemaOwnerEffective.rows[0]?.usage ?? false,
      create: schemaOwnerEffective.rows[0]?.create ?? false,
    },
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
  options: { allowScratchSchemaCreates: boolean; database?: string; aivenDirect?: boolean },
): Promise<ProvisioningReport> {
  const db = await pool.connect();
  try {
    const database = await resolveDatabase(db, options.database);
    return await applyProvisioningPhase1(db, {
      allowScratchSchemaCreates: options.allowScratchSchemaCreates,
      database,
      aivenDirect: options.aivenDirect,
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
    aivenDirect?: boolean;
  },
): Promise<ProvisioningReport> {
  const phase = options.phase ?? "all";
  if (phase === "phase1") return provisionDatabasePhase1(pool, options);
  if (phase === "phase2") return provisionDatabasePhase2(pool, options);

  const phase1 = await provisionDatabasePhase1(pool, options);
  const phase2 = await provisionDatabasePhase2(pool, options);
  // The combined report reflects the final (Phase 2) object state, while the
  // applied-step lists from both phases are preserved for the log.
  return {
    ...phase2,
    stepsApplied: [...phase1.stepsApplied, ...phase2.stepsApplied],
  };
}
