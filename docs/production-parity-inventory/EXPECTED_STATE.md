# Expected-state checklist — production parity for PR #61

Derived from repository sources only (see `RUNBOOK.md` §sources). Every line
is asserted by `inventory.sql`; check ids map1:1 to the report rows. Tick
each line only when the corresponding report row is `OK` (or `INFO` reviewed).

**Stage selection (mandatory, never inferred).** Set
`ponte.inventory_stage` to `pre` (migrations 001–018 applied, not 019),
`post` (019 applied, not 020), or `guarded` (001–020 applied) before
running; an unset or invalid stage aborts the run. `LEDGER-01` (first row) records the stage plus `schema_migrations`
facts; `MIG-01`/`MIG-02` block on any stage/ledger disagreement.

**Stage-exempt checks.** In the stage where their creating migration is
absent these checks report `N/A` (`blocking = -`, never a mismatch): the 23
whose objects migration 019 creates — `AUD-01`–`AUD-10`, `IDX-01`,
`PK-01`, `SEQ-01`, `SEQ-02`, `SEQ-03`, `TRG-01`, `TRG-02`, `FN-01`,
`FN-02`, `FN-04`–`FN-07` — are `N/A` in `pre`; the three whose objects
migration 020 creates — `VAL-01`–`VAL-03` — are `N/A` in `pre` and `post`.
Tick the 019 checks only in `post`/`guarded` and the `VAL-*` checks only in
`guarded` (in an exempt stage they are exempt, not satisfied). Every other
check is strict in every stage.

Reference counts (**77 rows = 76 checks + `SUMMARY`**), pinned by executions
against the local reference database and its disposable copies:

- **stage `post`, healthy**: `0 blocking / 0 total mismatches of 76 checks
  (62 OK, 11 INFO, 3 N/A)` → `SUMMARY OK` (the three `N/A` rows are the
  migration-020 value guards, absent from this profile); or `61 OK, 12
  INFO, 3 N/A` when the documented Aiven control-plane row makes `MEM-05`
  report `INFO`.
- **stage `guarded`, healthy** (001–020 applied): `0 blocking / 0 total
  mismatches of 76 checks (65 OK, 11 INFO, 0 N/A)` → `SUMMARY OK`.
- **stage `pre` against a post-019 database** (validation-test conflict
  path): mismatches exactly `{LEDGER-02, MIG-01, MIG-02, ABS-01, ABS-02,
  ABS-03, TRG-05}` → `7 blocking / 7 total mismatches of 76 checks
  (33 OK, 10 INFO, 26 N/A)` → `SUMMARY MISMATCH` — expected; the26
  stage-exempt checks (23 audit + 3 value-guard) are `N/A`, not mismatches,
  while the ledger/orphan checks block.
- **stage `pre` against a genuine pre-019 database** (executed on an
  isolated disposable copy with 019's objects reverted): `0 blocking / 0
  total mismatches of 76 checks (40 OK, 10 INFO, 26 N/A)` → `SUMMARY OK`.

Either way: **0 blocking mismatches in the stage the target is actually in.**

## A. Server & migration ledger

- [ ] `LEDGER-01` *(INFO)* — selected stage reported with `applied` count,
      `latest` migration name, and the `019=`/`020=` `applied|absent` facts
      (reviewed against the intended target).
- [ ] `PG-01` — `server_version_num >= 160000` (PostgreSQL 16+; Phase 1
      refuses15 with `PostgreSQL 16+ required`; CI tests 16 and 18).
- [ ] `MIG-01` — stage-aware: `pre` → no `019_evidence_outbox_audit` row in
      `schema_migrations` (`absent`); `post`/`guarded` → exactly one such
      row (`present`).
- [ ] `MIG-02` — stage-aware: `pre` → relation `evidence_outbox_audit`
      absent; `post`/`guarded` → exists, owner shown.
- [ ] `LEDGER-02` — stage-aware ledger completeness (always blocking when
      not `OK`): the applied set equals the expected sequence derived from
      `migrations/*.sql` — `pre` = `001_foundation … 018_anchor_confirmation_boundary`,
      `post` = `… 019_evidence_outbox_audit`, `guarded` =
      `… 020_evidence_outbox_value_guards` — with no missing row, gap,
      duplicate, or unexpected/later entry; `<ledger missing>` blocks too.
      A migration the selected stage does not expect (e.g. `020_…` at
      `post`) blocks until this script's expected list is updated alongside
      the stage's migration set.
- [ ] `ABS-01` — stage-aware: `pre` → identity sequence
      `evidence_outbox_audit_id_seq` **absent**; `post`/`guarded` → present.
- [ ] `ABS-02` — stage-aware: `pre` → none of the three 019 functions in
      `public` (`ponte_evidence_outbox_digest`, `audit_outbox_row`,
      `enforce_evidence_outbox_audit_insert`); `post`/`guarded` → all three
      exact signatures present.
- [ ] `ABS-03` — stage-aware: `pre` → neither 019 trigger on any `public`
      table; `post`/`guarded` → both present.

## B. Roles (11 managed identities)

- [ ] `ROLE-01` — all present:
      `ponte_anchor_confirm, ponte_anchor_confirmer, ponte_anchor_operator,
      ponte_anchor_transition, ponte_app, ponte_app_login, ponte_dek_rewrap,
      ponte_migrator, ponte_owner, ponte_rewrap_operator, ponte_routing_lock`.
- [ ] `ROLE-02` — none holds `SUPERUSER/CREATEDB/CREATEROLE/REPLICATION/BYPASSRLS`.
- [ ] `ROLE-03` — LOGIN exactly:
      `ponte_anchor_confirmer, ponte_anchor_operator, ponte_app_login,
      ponte_migrator, ponte_rewrap_operator`; the other six NOLOGIN.
- [ ] `ROLE-04` — NOINHERIT exactly:
      `ponte_anchor_confirm, ponte_anchor_confirmer, ponte_anchor_operator,
      ponte_anchor_transition, ponte_app, ponte_owner,
      ponte_rewrap_operator`; INHERIT: `ponte_app_login, ponte_migrator,
      ponte_routing_lock, ponte_dek_rewrap`.
- [ ] `ROLE-05` *(INFO)* — superuser list recorded (expected in CI/dev:
      `ponte`; production: the provider administrator).

## C. Membership graph

- [ ] `MEM-01` — six permanent rows, exact options, `admin=false`:
  - `ponte_app_login → ponte_app` — INHERIT **true**, SET **false**
  - `ponte_migrator → ponte_owner` — INHERIT **false**, SET **true**
  - `ponte_owner → ponte_anchor_confirm` — INHERIT **false**, SET **true**
  - `ponte_owner → ponte_anchor_operator` — INHERIT **false**, SET **true**
  - `ponte_owner → ponte_anchor_transition` — INHERIT **false**, SET **true**
  - `ponte_owner → ponte_routing_lock` — INHERIT **false**, SET **true**
- [ ] `MEM-02` — no other membership row involves a managed role, except
      three source-derived allowances: the creating administrator's
      automatic `ADMIN OPTION` rows (`admin=t, inherit=f, set=f`, member
      **not** a managed role, any managed grantee), the Aiven control-plane
      rows (member `avnadmin`, `admin=t, inherit=t, set=t`, on the five
      provider-managed logins: `ponte_app_login, ponte_migrator,
      ponte_rewrap_operator, ponte_anchor_operator, ponte_anchor_confirmer`),
      and the `postgres`-superuser admin row on `ponte_rewrap_operator`.
      A managed-role member outside the six approved rows is always a
      mismatch.
- [ ] `MEM-03` — all14 wall pairs unreachable in `SET` **and** `USAGE`:
      app/app_login → owner/transition/confirm/operator;
      confirmer → owner/transition/confirm; operator → confirm/owner;
      transition → confirm.
- [ ] `MEM-04` — administrative `SET` paths reachable:
      migrator→owner, owner→transition, owner→operator, owner→confirm,
      owner→routing_lock, migrator→confirm (transitive).
- [ ] `MEM-05` — `ponte_rewrap_operator` leaf: **zero rows → `OK`**;
      tolerated provider rows → `INFO` (review against the control plane):
      `avnadmin→ponte_rewrap_operator` with `admin=t, inherit=t, set=t`
      granted by the `postgres` superuser (observed Aiven pattern), the
      creating administrator's automatic `ADMIN OPTION` (`admin=t,
      inherit=f, set=f`, non-managed member), or a `postgres`-superuser
      admin row. **Any other row (including rewrap as a member of anything)
      → `MISMATCH` and blocks.**

## D. Schema & database privileges

- [ ] `SCH-01` — for `ponte_app, ponte_app_login, ponte_migrator,
      ponte_rewrap_operator, ponte_anchor_transition, ponte_anchor_operator,
      ponte_anchor_confirm, ponte_anchor_confirmer`: schema `public`
      USAGE = **true**, CREATE = **false**.
- [ ] `SCH-02` — `ponte_owner`: USAGE = **true**, CREATE = **true** on
      `public`.
- [ ] `SCH-03` — among the11 managed roles, effective schema CREATE only for
      `ponte_owner`.
- [ ] `DB-01` — database ACL **explicitly set** (`datacl IS NOT NULL` —
      NULL would mean the defaults still grant PUBLIC CONNECT+TEMP) with no
      `PUBLIC` (grantee 0) entry.
- [ ] `DB-02` — effective `CONNECT` for the five provider logins:
      `ponte_app_login, ponte_migrator, ponte_rewrap_operator,
      ponte_anchor_operator, ponte_anchor_confirmer`.
- [ ] `DB-03` — database `TEMP` false for **all11** managed roles; database
      `CREATE` false for the ten managed roles other than `ponte_owner`.
- [ ] `DB-04` *(INFO)* — `ponte_owner` effective database CREATE: the
      actual reads `false (production-parity)` on production; on scratch
      test databases it reads `true — NOT production-parity…` and must be
      reviewed, not accepted.

## E. Audit table ACL surface (`evidence_outbox_audit`)

*Stage note: `AUD-01`–`AUD-10` are `N/A` in the `pre` stage (019-created);
tick only in `post`/`guarded`.*

- [ ] `AUD-01` — owner = `ponte_owner`.
- [ ] `AUD-02` — zero table-level privileges (SELECT/INSERT/UPDATE/DELETE/
      TRUNCATE) for the ten non-owner managed identities, and no table-level
      `relacl` entry for any grantee other than `ponte_owner`.
- [ ] `AUD-03` — each of `ponte_app_login, ponte_anchor_transition,
      ponte_anchor_confirm` holds **exactly** these nine entries, all
      `is_grantable=false` (sorted-set equality):
      `after_digest, after_state, before_digest, before_state,
      current_user_name, evidence_id, operation, session_user_name,
      trigger_depth` — each `:INSERT:false`, and nothing else.
- [ ] `AUD-04` — `ponte_owner`'s explicit column set = the same nine columns,
      `INSERT` only (grantability not asserted for the owner).
- [ ] `AUD-05` — zero column ACL entries (all columns, all privilege types)
      for the seven untrusted identities: `ponte_app,
      ponte_anchor_operator, ponte_rewrap_operator, ponte_anchor_confirmer,
      ponte_migrator, ponte_routing_lock, ponte_dek_rewrap`.
- [ ] `AUD-06` — complete column-ACL grantee set =
      `ponte_anchor_confirm, ponte_anchor_transition, ponte_app_login,
      ponte_owner` (exactly four; no PUBLIC, no fifth role).
- [ ] `AUD-07` — zero PUBLIC column entries.
- [ ] `AUD-08` — columns `id` and `captured_at` **exist** and hold zero
      explicit ACL entries for **any** grantee.
- [ ] `AUD-09` — CHECK constraints present:
      `evidence_outbox_audit_operation_check`,
      `evidence_outbox_audit_shape_check`,
      `evidence_outbox_audit_digest_check`.
- [ ] `AUD-10` *(INFO)* — full column-ACL inventory (with grantors) recorded.

## F. Outbox table ACL surface (`evidence_outbox`)

- [ ] `OUT-01` — owner = `ponte_owner`.
- [ ] `OUT-02` — `ponte_app` column ACL exactly (all non-grantable):
      `evidence_record_id:INSERT`, `evidence_record_id:SELECT`,
      `id:INSERT`, `id:SELECT`, `submission_state:SELECT` — nothing else.
- [ ] `OUT-03` — `ponte_app_login` effective: no table-level
      SELECT/INSERT/UPDATE/DELETE/TRUNCATE; column INSERT on `id` and
      `evidence_record_id` **true**; column INSERT/UPDATE on
      `submission_state` **false**; no direct ACL rows (`DIR-01`).
- [ ] `OUT-04` — `ponte_anchor_transition`: table SELECT **true**; table
      INSERT/UPDATE/DELETE/TRUNCATE **false**; column UPDATE set exactly
      `attempt_count, calldata_hash, last_failure_at, last_failure_class,
      lease_acquired_at, lease_expires_at, lease_owner, lease_token,
      next_attempt_at, signed_transaction, submission_state, submitted_at,
      transaction_hash, transaction_nonce, updated_at` (all non-grantable).
- [ ] `OUT-05` — `ponte_anchor_operator`: column SELECT set exactly
      `attempt_count, calldata_hash, evidence_record_id, id, last_failure_at,
      last_failure_class, lease_acquired_at, lease_expires_at, lease_owner,
      lease_token, next_attempt_at, signed_transaction, submission_state,
      submitted_at, transaction_hash, transaction_nonce` (all non-grantable);
      zero table-level privileges.
- [ ] `OUT-06` — `ponte_anchor_confirm` column ACL exactly (all
      non-grantable): SELECT `evidence_record_id, id, submission_state,
      transaction_hash`; UPDATE `attestor_address, confirmed_at,
      confirmed_block_hash, confirmed_block_number, last_failure_at,
      last_failure_class, submission_state`.
- [ ] `OUT-07` — `TRUNCATE` false for the ten non-owner identities
      (app_login, transition, confirm, app, operator, rewrap_operator,
      confirmer, migrator, routing_lock, dek_rewrap); table-level `relacl`
      on the outbox holds no grantee other than `ponte_owner` and
      `ponte_anchor_transition`, and the transition entry is exactly
      `SELECT` non-grantable.
- [ ] `OUT-08` — zero PUBLIC table-level or column-level entries, and the
      complete column-ACL grantee set limited to `ponte_app,
      ponte_anchor_transition, ponte_anchor_operator, ponte_anchor_confirm`
      (plus `ponte_owner`, inherent).
- [ ] `OUT-09` *(INFO)* — raw `relacl` + full column inventory recorded.

## G. Sequence, identity, index & direct surfaces

- [ ] `IDX-01` *(pre-stage: `N/A`)* — `evidence_outbox_audit_evidence_id_idx`
      exists, is valid, keys exactly `evidence_id`, `indnatts=1` (no
      INCLUDE), `indpred IS NULL`, `indexprs IS NULL`, method `btree`.
- [ ] `PK-01` *(pre-stage: `N/A`)* — `evidence_outbox_audit_pkey` on `(id)`:
      constraint and backing index exist, index valid, key exactly `id`.
- [ ] `SEQ-01` *(pre-stage: `N/A`)* — `evidence_outbox_audit_id_seq` exists,
      owner `ponte_owner`, zero ACL entries for any other grantee.
- [ ] `SEQ-02` *(pre-stage: `N/A`)* — `evidence_outbox_audit.id` has
      `attidentity = 'a'` (GENERATED ALWAYS AS IDENTITY).
- [ ] `SEQ-03` *(pre-stage: `N/A`)* — a `pg_depend` row links the sequence
      to `evidence_outbox_audit.id` (`refobjsubid` = id's attnum, `deptype`
      = `'i'` exactly, `'a'` rejected) — the relationship, not name or
      owner.
- [ ] `DIR-01` — `ponte_app_login`: zero table/sequence-level ACL rows on
      any relation in `public`.
- [ ] `DIR-02` — `ponte_app_login`: zero direct function ACL rows in
      `public`.

## H. Confirmation boundary (relation surface)

- [ ] `CONF-01` — `ponte_anchor_confirm`: zero table-level rows anywhere in
      `public`; zero column rows outside `evidence_outbox`,
      `route_decision_evidence`, `evidence_outbox_audit`.
- [ ] `CONF-02` — `ponte_anchor_confirmer`: zero table-level and zero
      column rows on any relation in `public`.

## I. Triggers

- [ ] `TRG-01` *(pre-stage: `N/A`)* — `evidence_outbox.audit_outbox_row`:
      once, non-internal, `tgtype=29`, `tgenabled='O'`, linked to
      `audit_outbox_row()`.
- [ ] `TRG-02` *(pre-stage: `N/A`)* —
      `evidence_outbox_audit.enforce_evidence_outbox_audit_insert`:
      once, `tgtype=7`, `'O'`, linked to `enforce_evidence_outbox_audit_insert()`.
- [ ] `TRG-03` — `evidence_outbox.evidence_outbox_updated`: once,
      `tgtype=19`, `'O'`, linked to `touch_updated_at()`.
- [ ] `TRG-04` — `evidence_outbox.enforce_evidence_outbox_transition`: once,
      `tgtype=19`, `'O'`, linked to `enforce_evidence_outbox_transition()`.
- [ ] `TRG-05` — stage-aware approved set: `pre` → only the `TRG-03`/
      `TRG-04` triggers on the outbox (a 019 trigger present is a stage
      conflict); `post`/`guarded` → additionally the two 019 triggers; no
      other non-internal triggers on either table (internal RI triggers
      excluded).

## J. Functions

*Stage note: `FN-01`, `FN-02`, `FN-04`, `FN-05`, `FN-06`, `FN-07` are
`N/A` in the `pre` stage (019-created); tick only in `post`/`guarded`.
`FN-03` and `FN-08` are strict in every stage (`FN-03`'s pre-stage
expectation is the two pre-019 trigger functions VOLATILE).*

- [ ] `FN-01` — audit trio exists; each owned by `ponte_owner`;
      `prosecdef = false` (SECURITY INVOKER):
      `ponte_evidence_outbox_digest(jsonb)`, `audit_outbox_row()`,
      `enforce_evidence_outbox_audit_insert()`.
- [ ] `FN-02` — pinned `proconfig` (exact arrays):
      - `audit_outbox_row()`:
        `search_path=pg_catalog, public, pg_temp` |
        `DateStyle=ISO, MDY` | `TimeZone=UTC` | `bytea_output=hex`
      - `ponte_evidence_outbox_digest(jsonb)`,
        `enforce_evidence_outbox_audit_insert()`,
        `enforce_evidence_outbox_transition()`:
        `search_path=pg_catalog, public, pg_temp` only.
- [ ] `FN-03` — stage-aware: `pre` → `touch_updated_at()` +
      `enforce_evidence_outbox_transition()` VOLATILE (`v`); `post`/`guarded`
      → digest `provolatile = 'i'` (IMMUTABLE) and all four trigger
      functions `provolatile = 'v'` (VOLATILE).
- [ ] `FN-04` — guard source contains `pg_trigger_depth()`,
      `ponte_app_login`, `ponte_owner`.
- [ ] `FN-05` — digest EXECUTE ACL: exactly4 entries =
      `ponte_anchor_confirm, ponte_anchor_transition, ponte_app,
      ponte_owner`; every entry `is_grantable=false`; no PUBLIC entry.
- [ ] `FN-06` — effective digest EXECUTE **true**: `ponte_app`,
      `ponte_app_login`, `ponte_anchor_confirm`, `ponte_anchor_transition`,
      `ponte_owner`; **false**: `ponte_anchor_confirmer`,
      `ponte_anchor_operator`, `ponte_dek_rewrap`, `ponte_migrator`,
      `ponte_rewrap_operator`, `ponte_routing_lock`.
- [ ] `FN-07` — `audit_outbox_row()` and
      `enforce_evidence_outbox_audit_insert()`: exactly one ACL entry each,
      grantee `ponte_owner`, not grantable.
- [ ] `FN-08` — `touch_updated_at()` and
      `enforce_evidence_outbox_transition()`: owned by `ponte_owner`,
      invoker-mode, PUBLIC EXECUTE revoked; `ponte_app`,
      `ponte_app_login`, `ponte_rewrap_operator` cannot EXECUTE.

## K. Default privileges

- [ ] `DEF-01` — zero `pg_default_acl` entries anywhere grant PUBLIC
      anything.
- [ ] `DEF-02` *(INFO)* — `ponte_owner`/functions default row presence
      recorded (environment-dependent; typically
      `ponte_owner/f/{ponte_owner=X/ponte_owner}`).

## L. Bootstrap & provisioning context (all INFO)

- [ ] `BOOT-01` — `pg_db_role_setting` for the database recorded (expected:
      none — the repository sets no database/role GUC defaults).
- [ ] `BOOT-02` — executing identity + superuser flag recorded.
- [ ] `BOOT-03` — database owner (`datdba`) recorded.
- [ ] `BOOT-04` — database name recorded (endpoint verified out of band).
- [ ] `BOOT-05` — cluster session defaults for `bytea_output`, `DateStyle`,
      `TimeZone` recorded (function pins in `FN-02` are authoritative).

## M. Outbox value guards (migration 020)

*Each `VAL-*` row verifies the COMPLETE stored predicate by whole-definition
equality against the intended check — not by fragment containment — so a
tautology such as `… OR true` that still contains every expected fragment
(enforcing nothing) is a `MISMATCH`, not an `OK`.*

- [ ] `VAL-01` *(pre/post: `N/A`)* — stage `guarded`: CHECK
      `evidence_outbox_confirmed_block_number_not_nan_check` exists on
      `evidence_outbox`, its catalogue definition equals exactly
      `CHECK (((confirmed_block_number IS NULL) OR (confirmed_block_number <>
      'NaN'::numeric)))`, `convalidated = true`.
- [ ] `VAL-02` *(pre/post: `N/A`)* — stage `guarded`: CHECK
      `evidence_outbox_confirmed_at_finite_check`, its catalogue definition
      equals exactly `CHECK (((confirmed_at IS NULL) OR
      isfinite(confirmed_at)))`, `convalidated = true`.
- [ ] `VAL-03` *(pre/post: `N/A`)* — stage `guarded`: CHECK
      `evidence_outbox_last_failure_at_finite_check`, its catalogue
      definition equals exactly `CHECK (((last_failure_at IS NULL) OR
      isfinite(last_failure_at)))`, `convalidated = true`.

## N. Roll-up

- [ ] `SUMMARY` — stage `post` healthy: `OK` with `0 blocking / 0 total
      mismatches of 76 checks (62 OK, 11 INFO, 3 N/A)` (or `61 OK, 12 INFO,
      3 N/A` when `MEM-05` reports the documented Aiven row); stage
      `guarded` healthy: `OK` with `0 blocking / 0 total mismatches of 76
      checks (65 OK, 11 INFO, 0 N/A)`; stage `pre` on a genuine pre-019
      database: `OK` with `0 blocking / 0 total mismatches of 76 checks
      (40 OK, 10 INFO, 26 N/A)`. Every `INFO` row reviewed and recorded;
      `N/A` rows exempt by stage, not waived; any blocking
      `LEDGER-02`/`ABS-*`/`VAL-*` row resolved before sign-off.
- [ ] Gaps in `UNVERIFIED_ASSUMPTIONS.md` reviewed and closed (or waived in
      writing) before final sign-off.


**Current stage (001–021):** select `current` explicitly. The ledger must contain the exact 21-migration sequence; unknown later entries block. The 019/020 checks remain strict. This report does not validate migration 021 ownership constraints or triggers; run their dedicated behavioural and catalogue checks separately.
