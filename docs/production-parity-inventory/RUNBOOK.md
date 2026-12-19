# Production-parity inventory — execution runbook (PR #61)

Pre-merge database inspection for **PR #61** (head
`dd6ac7eef56be7d5cdff93a74e753f0c231d0de2`): establishes whether the actual
target database matches the assumptions enforced by **migration
`019_evidence_outbox_audit.sql`** and **`src/server/database-provisioning.ts`
Phase 2** (`audit-objects:verify`, `verify:anchor-confirmation-acl-and-roles`,
and the Phase 1 role/schema/database hardening those steps presuppose).

Everything in this runbook is derived from repository sources — no expectation
invented. Sources of truth:

| Area | Repository source |
| --- | --- |
| Audit table, triggers, digest, grants, in-migration verify | `migrations/019_evidence_outbox_audit.sql` |
| Roles, memberships, schema/database grants, default ACLs, outbox grant matrix, Phase 2 verifies | `src/server/database-provisioning.ts` |
| Independent catalogue expectations (roles, walls, ACLs, triggers, functions, defaults) | `tests-backend/evidence-outbox-audit-privileges.test.ts` |
| Outbox triggers (pre-audit) | `migrations/002_audit_metadata.sql`, `migrations/003_route_decision_evidence.sql`, `migrations/017_anchor_submission_recovery.sql` |
| PostgreSQL version floor, provider-managed logins, CI identities | `.github/workflows/frontend.yml`, Phase 1 version guard |
| Migration ledger | `scripts/migrate.ts` (`schema_migrations`) |

Files in this directory:

- `inventory.sql` — the read-only inventory script (the deliverable you run).
- `RUNBOOK.md` — this document: procedure + per-check catalog.
- `EXPECTED_STATE.md` — the expected-state checklist for sign-off.
- `UNVERIFIED_ASSUMPTIONS.md` — what cannot be verified without an authorized
  database inspection (or at all), and how to close each gap.

---

## 1. What you need

- An existing login on the target database that can read the catalogue.
  **A superuser is not required** — every catalog read used
  (`pg_roles`, `pg_auth_members`, `pg_class`, `pg_attribute`, `pg_proc`,
  `pg_trigger`, `pg_constraint`, `pg_default_acl`, `pg_db_role_setting`,
  `pg_database`, `pg_namespace`, plus the `has_*_privilege` helpers) is
  available to ordinary roles. The one additional privilege the script needs
  is **`SELECT` on `schema_migrations`** (the migration ledger — a user
  table, not catalogue; the ledger checks cannot run without it). The script
  prints the executing identity as `BOOT-02` so the run is attributable.
- `psql` (any recent version; the script uses only PostgreSQL 16-compatible
  SQL).
- The connection URL **from your own secret store**, passed via an
  environment variable. Never write it into this repository, the script, a
  commit, or a shell history.

This runbook never contains credentials, hosts, or connection strings, and
neither does `inventory.sql` (enforced by the validation test).

## 2. How to run

**Select the stage first — it is explicit and never inferred.** The script
refuses to run unless the session GUC `ponte.inventory_stage` is set to
`pre` (target has migrations 001–018 applied, **not** 019), `post`
(target has migration 019 applied, **not** 020), or `guarded` (target has
migrations 001–020 applied), or `current` (migrations 001–021 applied):

- unset → the run aborts with
  `ERROR: unrecognized configuration parameter "ponte.inventory_stage"`;
- any other value → the run aborts with an error naming the allowed values
  (`… ponte.inventory_stage must be 'pre', 'post' or 'guarded'`).

`LEDGER-01` (first row) then reports the selected stage together with the
applied ledger as read from `schema_migrations`; `LEDGER-02` makes the
ledger authoritative — the applied set must equal the exact expected
sequence for the stage (see §6), and a missing ledger, missing row, gap,
duplicate, or unexpected/later entry **blocks**; `MIG-01`/`MIG-02` block
whenever the ledger disagrees with the selected stage — the stage is never
derived from the ledger, only checked against it.

```sh
# Set the URL in your environment from the secret store — do not echo it,
# do not pass it on a command line where it lands in shell history.
export PONTE_INVENTORY_DATABASE_URL='<your read-capable connection URL>'

PGOPTIONS="-c ponte.inventory_stage=post" \
  psql "$PONTE_INVENTORY_DATABASE_URL" -X \
  -f docs/production-parity-inventory/inventory.sql
```

Interactively: `SET ponte.inventory_stage='post'; \i inventory.sql`
(`'pre'` for a pre-019 target, `'guarded'` for a 001–020 target, `'current'` for a 001–021 target). `-X`
disables `.psqlrc`.

Equivalent with any driver: set the GUC on the session, then send the file's
contents as a single multi-statement query (the script is one transaction:
`BEGIN`, `SET TRANSACTION READ ONLY`, three `SET LOCAL` settings, one
`SELECT`, `COMMIT`). The validation test does exactly this with
`node-postgres`, once per stage.

### Safety properties (all enforced by the validation test)

1. **Read-only**: `SET TRANSACTION READ ONLY` precedes every query; the
   transaction contains only `SELECT`/`WITH` reporting.
2. **Timeouts**: `statement_timeout =30s`, `lock_timeout =5s` (both
   `SET LOCAL`, transaction-scoped).
3. **No mutation vocabulary**: after comments and string literals are
   stripped, the script contains no `INSERT/UPDATE/DELETE/ALTER/DROP/CREATE/
   GRANT/REVOKE/TRUNCATE/COPY/CALL/DO/LOCK/…` and no `SET ROLE` /
   `SET SESSION AUTHORIZATION`.
4. **No secrets**: no URL, no `password`, no connection string appears
   anywhere in the file (environment-variable *names* are allowed as
   placeholders).
5. The report itself never reads `rolpassword` or any credential material.

##3. Reading the result

One row per check plus a final `SUMMARY` row:

| Column | Meaning |
| --- | --- |
| `status` | `OK` (matches), `MISMATCH` (does not match), `INFO` (reported, environment-dependent), `N/A` (the stage exempts this check: its objects are created by migration 019 or 020 and do not exist before that stage) |
| `blocking` | `BLOCKS` (must be `OK` before merging PR #61), `-` (informational or N/A; never blocks) |
| `expected` | the derived expectation (short form; full derivation below and in `EXPECTED_STATE.md`) |
| `actual` | what the catalogue says now (diagnostic: mismatch rows name the drifting object) |
| `detail` | what a mismatch means |

**Decision rule**

- Any `MISMATCH` with `blocking = BLOCKS` → the target is **not** in PR #61's
  production-parity state. Do not merge until each is resolved (usually by
  running the repository's own provisioning/migration paths under change
  control — **never** repair by hand from this script, which is deliberately
  incapable of writing) or explicitly waived with written justification.
- `N/A` rows never block and never count as mismatches: in the `pre` stage
  the migration-019 objects do not exist yet, so their checks are stage-
  exempt (the row still prints its computed `actual` for context), and the
  migration-020 value guards (`VAL-01`–`VAL-03`) are exempt in `pre` and
  `post`. In every stage where the creating migration has applied, the
  checks are strict and blocking: 019's checks in `post` and `guarded`,
  the `VAL-*` checks in `guarded`.
- A stage/ledger disagreement (`LEDGER-02`, `MIG-01`/`MIG-02` blocking, an
  `ABS-01`–`ABS-03` orphan, or `TRG-05` flagging a 019 trigger in the `pre`
  stage) means the stage was selected wrong, the ledger is incomplete, or
  019 was applied partially — fix that first; it invalidates the rest of
  the report. A ledger that cannot establish the selected stage always
  **blocks** (it is never INFO-only).
- `SUMMARY.status = OK` (zero blocking mismatches) + all `INFO` rows reviewed
  → parity for everything this inventory can see. Close the remaining gaps
  listed in `UNVERIFIED_ASSUMPTIONS.md` before final sign-off.
- `INFO` rows never block; they exist so the operator records context
  (selected stage and ledger, superusers present, database name,
  scratch-CREATE state, default-ACL row, GUC settings).

Expected healthy output (**77 rows** = **76 checks** + `SUMMARY`), pinned by
executions against the local reference database and its disposable copies:

- **stage `post`, healthy** (the CI-validated state):
  `0 blocking / 0 total mismatches of 76 checks (62 OK, 11 INFO, 3 N/A)` —
  `SUMMARY = OK`, zero mismatches of any kind; the three `N/A` rows are the
  migration-020 value guards (020 is absent from this profile). With the
  documented Aiven control-plane row, `MEM-05` reports `INFO` instead of
  `OK` (`61 OK, 12 INFO, 3 N/A`).
- **stage `guarded`, healthy** (001–020 applied): `0 blocking / 0 total
  mismatches of 76 checks (65 OK, 11 INFO, 0 N/A)`, `SUMMARY = OK`.
- **stage `pre` against a post-019 database** (what the validation test
  asserts — the conflict path): mismatches exactly
  `{LEDGER-02, MIG-01, MIG-02, ABS-01, ABS-02, ABS-03, TRG-05}` →
  `7 blocking / 7 total mismatches of 76 checks (33 OK, 10 INFO, 26 N/A)`,
  `SUMMARY = MISMATCH`. This run is *expected* to conflict; it demonstrates
  that the26 stage-exempt checks (23 audit + 3 value-guard) report `N/A`
  instead of false mismatches while the ledger/orphan checks block on the
  019 state.
- **stage `pre` against a genuine pre-019 database** (executed on an
  isolated disposable copy with migration 019's objects reverted — 019 is
  purely additive, so this is the true pre-019 state): all rows clean →
  `0 blocking / 0 total mismatches of 76 checks (40 OK, 10 INFO, 26 N/A)`,
  `SUMMARY = OK`.

##4. Validation method

```sh
node --import tsx --test tests-backend/production-parity-inventory.test.ts
```

(Or simply `npm run test:backend` — the file is auto-discovered.)

The test (30 tests):

1. **Structure, no database needed**: `BEGIN` first, `COMMIT` last, exactly
   one `SET TRANSACTION READ ONLY`, statement timeout present, every
   statement head allow-listed (`BEGIN/SET/SELECT/WITH/COMMIT`), only the
   permitted `SET` forms, no mutation vocabulary after comment/string
   stripping, no `SET ROLE`, no URLs/passwords anywhere, the stage GUC
   validated without any default (an unset stage must abort), the exact 76
   check ids pinned in source order, and the three stage migration lists
   compared with exact equality against the `migrations/*.sql` directory
   (editing either requires a deliberate test update).
2. **`stage=post` execution** (when `PONTE_TEST_ADMIN_DATABASE_URL` is set —
   always in CI and in the provisioned dev environment): runs the script,
   asserts the exact 77-row report, the exact `INFO` set (11 ids incl.
   `LEDGER-01`), the exact `N/A` set (`VAL-01`–`VAL-03`), zero mismatches,
   62 `OK` checks, the exact `LEDGER-01`/`LEDGER-02` actual strings, and
   `SUMMARY = OK` with `0 blocking / 0 total mismatches of 76 checks (62 OK,
   11 INFO, 3 N/A)`.
3. **`stage=pre` execution** against the same post-019 database: asserts the
   mismatches are exactly `{LEDGER-02, MIG-01, MIG-02, ABS-01, ABS-02,
   ABS-03, TRG-05}` (all `BLOCKS`), the `N/A` set is exactly the 26
   stage-exempt checks — the 23 migration-019 checks plus `VAL-01`–`VAL-03`
   (blocking `-`) — the exact `INFO` set (10 ids), 33 `OK` checks, and
   `SUMMARY = MISMATCH` with `7 blocking / 7 total mismatches of 76 checks
   (33 OK, 10 INFO, 26 N/A)`.
4. **Stage refusals**: without the GUC the run rejects with
   `unrecognized configuration parameter "ponte.inventory_stage"`; with
   `ponte.inventory_stage='auto'` it rejects with the allowed-values error.
5. **Ledger fixtures** (each on a disposable copy of the admin database,
   dropped afterwards; creating the copy needs `CREATEDB`, so it runs
   through `PONTE_BOOTSTRAP_DATABASE_URL` when set — the CI convention —
   else through an admin URL whose role holds `CREATEDB`, and skips when
   neither exists — managed roles are `NOCREATEDB`, ROLE-02): a dropped `schema_migrations` → `LEDGER-02` =
   `<ledger missing>` blocking (with `MIG-01` = `<missing>`); a deleted
   entry → `LEDGER-02` = `missing: 007_evidence_outbox_pending_default`
   blocking; an inserted `020_future_thing` row → `LEDGER-02` =
   `unexpected: 020_future_thing` blocking — each with the exact pinned
   `SUMMARY` strings.
6. **Orphan fixture**: pre-stage ledger (001–018) plus leftover 019 objects
   (three functions, identity sequence, capture trigger) → exactly
   `{ABS-01, ABS-02, ABS-03, TRG-05}` blocking, ledger/MIG rows still `OK`.
7. **Genuine healthy pre-019 profile**: disposable copy with migration
   019's objects reverted → `SUMMARY = OK` with
   `0 blocking / 0 total mismatches of 76 checks (40 OK, 10 INFO, 26 N/A)`.
8. **Shape-defect fixtures** (each on a disposable copy, stage `post`):
   dropping the `id` identity (`DROP IDENTITY`) → `{ABS-01, SEQ-01, SEQ-02,
   SEQ-03}` blocking with `SEQ-02` = `attidentity=<empty>`; severing only
   the `pg_depend` link while name, owner and `attidentity='a'` stay intact
   → exactly `SEQ-03` = `no pg_depend link …` blocking (proves SEQ-03 reads
   the catalogue relationship, not the name); dropping
   `evidence_outbox_audit_pkey` → exactly `PK-01` = `<primary key missing>`;
   dropping `evidence_outbox_audit_evidence_id_idx` → exactly `IDX-01` =
   `<index missing>`; flipping `pg_index.indisvalid` off → exactly `IDX-01`
   = `evidence_outbox_audit_evidence_id_idx (invalid)`; downgrading only
   the dependency row's `deptype` from `'i'` to `'a'` (sequence, name,
   ownership, `attidentity` and `refobjsubid` all intact) → exactly
   `SEQ-03` = `identity dependency deptype=a (want i)`; rebuilding the
   index with `INCLUDE (operation)` → exactly `IDX-01` =
   `… has 2 columns (want 1: no INCLUDE)`; rebuilding it partial
   (`WHERE operation = 'INSERT'`) → exactly `IDX-01` =
   `… is partial (indpred present)` — each with the exact pinned
   `SUMMARY` string.
9. **Guarded-stage suite** (disposable copies): a clean 001–020 profile →
   `SUMMARY = OK` with `0 blocking / 0 total mismatches of 76 checks
   (65 OK, 11 INFO, 0 N/A)` and `LEDGER-02` =
   `complete: 20 entries, stage=guarded`; the same profile at stage `post`
   → exactly `LEDGER-02` = `unexpected: 020_evidence_outbox_value_guards`
   blocking (the `VAL-*` rows stay `N/A`); three single-drift fixtures —
   dropped `VAL-01`, `NOT VALID` `VAL-02`, semantically weakened `VAL-03` —
   each → exactly that one `VAL-*` row `MISMATCH`/`BLOCKS` with `SUMMARY` =
   `1 blocking / 1 total mismatches of 76 checks (64 OK, 11 INFO, 0 N/A)`;
   and three tautological-predicate fixtures — each guard replaced by
   `… OR true`, a definition that still contains every expected fragment
   yet enforces nothing — each → exactly that one `VAL-*` row
   `MISMATCH`/`BLOCKS` with the same `SUMMARY` pin (whole-definition
   predicate equality rejects what fragment containment would accept).

This is the same database state migration 019 and Phase 2 verify, so a green
test demonstrates the script both executes and correctly recognises the
approved state in the post and guarded stages, the stage-exempt profile in
pre, the authoritative-ledger conditions, orphan detection, and the
value-guard drift fixtures (including tautological predicates that contain
the expected fragments but enforce nothing).

---

##5. Check catalog — expected value, query, mismatch meaning, blocking

Notation: “managed11” = `ponte_anchor_confirm, ponte_anchor_confirmer,
ponte_anchor_operator, ponte_anchor_transition, ponte_app, ponte_app_login,
ponte_dek_rewrap, ponte_migrator, ponte_owner, ponte_rewrap_operator,
ponte_routing_lock`. All queries are in `inventory.sql` under the stated
check id; “query” below names the catalogue mechanism.

**Stage-exempt checks (status `N/A` in the stage where their creating
migration is absent, strict otherwise)** — 26 checks: the 23 over objects
created by migration 019 (`AUD-01`–`AUD-10`, `IDX-01`, `PK-01`, `SEQ-01`,
`SEQ-02`, `SEQ-03`, `TRG-01`, `TRG-02`, `FN-01`, `FN-02`, `FN-04`–`FN-07`,
`N/A` in `pre`) plus `VAL-01`–`VAL-03` over objects created by migration
020 (`N/A` in `pre` and `post`, strict in `guarded` and `current`). Their rows below
describe the expectation in the stage where they are strict; in an exempt
stage they print `blocking = -` and their computed `actual` (e.g.
`<audit table missing>` on a genuine pre-019 target) without ever blocking.
Everything else is strict in every stage.

| # | ID | Expected value | Query (essence) | A mismatch means | Blocks PR #61? |
| --- | --- | --- | --- | --- | --- |
| 0 | `LEDGER-01` | *(INFO)* explicit `stage=pre|post|guarded|current` plus `schema_migrations` facts: `applied` count, `latest` name, `019=`/`020=applied|absent`; an invalid stage value raises here with the allowed values | `current_setting('ponte.inventory_stage')` + ledger read (dynamic, so a missing ledger degrades to a row instead of a query error) | n/a — the stage/ledger *disagreement* blocks via `MIG-01`/`MIG-02`, ledger completeness via `LEDGER-02` | No |
| 0b | `LEDGER-02` | `schema_migrations` contains **exactly** the expected migration sequence for the stage: `pre` = `001_foundation … 018_anchor_confirmation_boundary` (019 absent), `post` = `…019_evidence_outbox_audit` (020 absent), `guarded` = `…020_evidence_outbox_value_guards`, `current` = `…021_idempotency_actor_ownership` — no missing, duplicate, unexpected or later entries; `<ledger missing>` when the table does not exist | ledger name set compared against the sequence pinned from `migrations/*.sql` (dynamic read) | The ledger cannot establish the selected stage: missing ledger (`<ledger missing>`), missing row (`missing: …`), sequence gap (same), duplicate (`duplicate: …`), or an unfamiliar/later migration (`unexpected: …`) — any of these **blocks**; an unknown future migration keeps blocking until this script's expected list is updated alongside the new file | **Yes** |
| 1 | `PG-01` | `server_version_num >= 160000` | `current_setting('server_version_num')` | Target runs PostgreSQL < 16, which Phase 1 refuses outright (`PostgreSQL 16+ required`) and CI does not test | **Yes** |
| 2 | `MIG-01` | stage-aware: `pre` → `schema_migrations` must **not** contain `019_evidence_outbox_audit` (`absent`); `post`/`guarded` → exactly one such row (`present`) | row lookup in `schema_migrations` vs the selected stage | Stage selected wrong, or 019 applied partially — the stage/ledger disagree | **Yes** |
| 3 | `MIG-02` | stage-aware: `pre` → relation `evidence_outbox_audit` must **not** exist; `post`/`guarded` → exists (owner shown) | `to_regclass('evidence_outbox_audit')` vs the selected stage | Audit surface present before its stage, or missing after it (dropped/recreated elsewhere) | **Yes** |
| 3a | `ABS-01` | stage-aware: `pre` → identity sequence `evidence_outbox_audit_id_seq` must **not** exist; `post`/`guarded` → must exist | `pg_class` (`relkind='S'`) in schema `public` | An orphaned 019 sequence in `pre` (partial/aborted 019 or manual residue); a missing sequence in `post`/`guarded` breaks audit INSERT identities | **Yes** |
| 3b | `ABS-02` | stage-aware: `pre` → none of `ponte_evidence_outbox_digest`, `audit_outbox_row`, `enforce_evidence_outbox_audit_insert` may exist in `public` (any signature); `post`/`guarded` → all three exact signatures exist | `pg_proc` name scan + `to_regprocedure` per signature | Orphaned 019 functions outlive a dropped audit table — in `pre` they are residue; in `post`/`guarded` a missing function breaks capture/digest/guard (`FN-01`/`FN-05`/`FN-06` assess correctness, this assesses presence) | **Yes** |
| 3c | `ABS-03` | stage-aware: `pre` → neither `audit_outbox_row` nor `enforce_evidence_outbox_audit_insert` trigger may exist on any table in `public`; `post`/`guarded` → both exist | `pg_trigger` name scan joined to `public` relations | `audit_outbox_row` hangs on the pre-existing outbox and can outlive any partial 019 state — orphaned in `pre`; missing in `post`/`guarded` stops capture or the insert guard | **Yes** |
| 4 | `ROLE-01` | all managed11 roles exist | `pg_roles` name set equality | Missing role breaks Phase 1 fail-closed checks and every named-privilege check | **Yes** |
| 5 | `ROLE-02` | zero managed11 roles with `rolsuper/rolcreatedb/rolcreaterole/rolreplication/rolbypassrls` | `pg_roles` attribute scan | A managed role gained a dangerous attribute — privilege widening | **Yes** |
| 6 | `ROLE-03` | LOGIN set = `ponte_anchor_confirmer, ponte_anchor_operator, ponte_app_login, ponte_migrator, ponte_rewrap_operator`; other six NOLOGIN | `pg_roles.rolcanlogin` | An owner-group role became a login (or a login lost login) — identity boundary broken | **Yes** |
| 7 | `ROLE-04` | NOINHERIT set = `ponte_anchor_confirm, ponte_anchor_confirmer, ponte_anchor_operator, ponte_anchor_transition, ponte_app, ponte_owner, ponte_rewrap_operator`; other four INHERIT | `pg_roles.rolinherit` | An inheritance path re-appeared (or a pinned wall role started inheriting) — derived from Phase 1 `alter-role:*` steps | **Yes** |
| 8 | `ROLE-05` | *(INFO)* list of superuser roles | `pg_roles.rolsuper` | n/a — review who bypasses every check | No |
| 9 | `MEM-01` | the six permanent membership rows with exact `inherit/set` options, `admin=false` (login→app i=t,s=f; migrator→owner, owner→confirm, owner→operator, owner→transition, owner→routing_lock all i=f,s=t) | `pg_auth_members` exact-row lookups | A permanent membership is missing or its options drifted — SET ROLE reachability or privilege flow changed | **Yes** |
| 10 | `MEM-02` | zero membership rows involving managed roles beyond the six; tolerated besides the six: the creating administrator's automatic `ADMIN OPTION` rows (`admin=t,i=f,s=f`, **member not a managed role**), the Aiven control-plane rows (member `avnadmin`, `admin=t,i=t,s=t`, on the five provider-managed logins), and the bootstrap-superuser row on `ponte_rewrap_operator` | `pg_auth_members` anti-join against the approved keys + the three source-derived allowances | An unexpected row is a new privilege path or option drift; a managed-role member outside the six is always flagged | **Yes** |
| 11 | `MEM-03` | all14 wall pairs unreachable in both `SET` and `USAGE` | `pg_has_role(frm, tgt, mode) IS TRUE` filter | An application/untrusted identity can assume a privileged role — the measured D1 walls broke | **Yes** |
| 12 | `MEM-04` | six administrative SET paths reachable (migrator→owner; owner→transition/operator/confirm/routing_lock; migrator→confirm transitive) | `pg_has_role(..., 'SET')` | The administrative elevation path is broken — migrations/provisioning cannot run | **Yes** |
| 13 | `MEM-05` | `ponte_rewrap_operator` is a leaf (zero rows → `OK`); tolerated provider rows → `INFO` (review against the control plane): `avnadmin→ponte_rewrap_operator` with **`admin=t,inherit=t,set=t` granted by the `postgres` superuser** (the observed Aiven pattern), the creating administrator's automatic `ADMIN OPTION` (`admin=t,i=f,s=f`, non-managed member), or a `postgres`-superuser admin row; **any other row → `MISMATCH`** | `pg_auth_members` filtered on the role, classified by the source-pinned shapes | A parent membership (rewrap as member) or a wrong-option/foreign row is an unapproved privilege path — provisioning fails closed on exactly these | **Yes** (when `MISMATCH`; `OK`/`INFO` never block) |
| 14 | `SCH-01` | for the eight runtime identities: schema `public` USAGE = true, CREATE = false | `has_schema_privilege(role,'public',…)` | Lost USAGE breaks sessions; held CREATE is an unapproved object-creation surface | **Yes** |
| 15 | `SCH-02` | `ponte_owner` effectively holds USAGE **and** CREATE on `public` | `has_schema_privilege('ponte_owner',…)` | The migration runner's elevation cannot create objects — every migration fails (Phase 1 `verify-role:schema-owner-effective`) | **Yes** |
| 16 | `SCH-03` | among managed11, only `ponte_owner` holds effective schema CREATE | `has_schema_privilege` scan | A second CREATE holder exists — unapproved | **Yes** |
| 17 | `DB-01` | the database ACL is **explicitly set** (`datacl IS NOT NULL` — a NULL datacl means the defaults still grant PUBLIC CONNECT+TEMP) with zero `grantee=0` entries | `pg_database.datacl IS NULL` guard + `aclexplode(datacl)` | Phase 1's `REVOKE ALL … FROM PUBLIC` never ran (NULL datacl) or was undone (PUBLIC entry) — anonymous roles reach the database | **Yes** |
| 18 | `DB-02` | effective CONNECT for the five provider logins (app_login, migrator, rewrap_operator, anchor_operator, anchor_confirmer) | `has_database_privilege` per login | A login cannot reach the database (Phase 1 `database:grant-*` missing) | **Yes** |
| 19 | `DB-03` | database TEMP = false for all managed11; database CREATE = false for the ten managed roles other than `ponte_owner` | `has_database_privilege` scan | Temp-object or scratch-schema surface opened to a runtime identity | **Yes** |
| 20 | `DB-04` | *(INFO)* effective database CREATE for `ponte_owner`: the actual reads `false (production-parity)` or `true — NOT production-parity: expected false on the production target…` — self-describing so it cannot be skimmed past | `has_database_privilege('ponte_owner',…,'CREATE')` | n/a — but `true` against production means scratch CREATE leaked; treat as drift, not as accepted state | No |
| 21 | `AUD-01` | `evidence_outbox_audit` owned by `ponte_owner` | `pg_class.relowner` | Owner-elevated verification and grants break (migration creates it as `ponte_owner`) | **Yes** |
| 22 | `AUD-02` | zero table-level privileges (SELECT/INSERT/UPDATE/DELETE/TRUNCATE) on the audit table for the ten non-owner managed identities, **and no table-level `relacl` entry for any grantee other than `ponte_owner`** (covers unmanaged roles and PUBLIC, which the effective loop cannot see) | `has_table_privilege` loop + `aclexplode(relacl)` anti-owner filter | The surface must be column-scoped only; a table-level grant or stray relacl row bypasses the column ACL and the depth guard; a missing table is reported, never vacuously OK | **Yes** |
| 23 | `AUD-03` | each runtime writer (app_login, anchor_transition, anchor_confirm) holds **exactly** the nine approved `col:INSERT:false` entries (sorted set equality, incl. `is_grantable`) | per-role `aclexplode(attacl)` set string | Missing grant → capture breaks; extra column/privilege/grant option → writer surface widened (PR #61's exact-set hardening) | **Yes** |
| 24 | `AUD-04` | `ponte_owner`'s explicit column set = exactly the nine `col:INSERT` entries (grantability not asserted for owner, per 019) | owner `aclexplode(attacl)` set string | Owner-side grant/revoke drifted outside the approved design | **Yes** |
| 25 | `AUD-05` | the seven untrusted identities hold **zero** column ACL entries across **every actual user column, every privilege type** | per-role `aclexplode` count over `attnum>0 AND NOT attisdropped` | Any entry — including on `id` or `captured_at` — is the exact PR #61 gap (complete-inventory correction) | **Yes** |
| 26 | `AUD-06` | the complete set of audit column-ACL grantees = exactly `ponte_anchor_confirm, ponte_anchor_transition, ponte_app_login, ponte_owner` | distinct `grantee` over all `attacl` (PUBLIC rendered `<PUBLIC>`) | A fifth grantee (any role, or PUBLIC) holds column privileges on the log | **Yes** |
| 27 | `AUD-07` | zero PUBLIC column ACL entries on the audit table | `aclexplode` grantee = 0 count | PUBLIC can read/write the audit log | **Yes** |
| 28 | `AUD-08` | columns `id` and `captured_at` **exist** and hold zero explicit ACL entries for any grantee | column-presence count over `pg_attribute` + `attacl` filtered on the two names | A missing column (table shape drift) or a column grant on an omitted column — specifically what this inventory was expanded to catch | **Yes** |
| 29 | `AUD-09` | the three named CHECK constraints exist (`operation`, `shape`, `digest`) | `pg_constraint` contype='c' by name | The row invariants of the audit record are gone (019 requires all three present) | **Yes** |
| 30 | `AUD-10` | *(INFO)* full column-ACL inventory string incl. grantor | `aclexplode(attacl)` listing | n/a — raw evidence for sign-off | No |
| 31 | `OUT-01` | `evidence_outbox` owned by `ponte_owner` | `pg_class.relowner` | The owner-context grant matrix cannot be maintained (003 creates it under the migration identity) | **Yes** |
| 32 | `OUT-02` | `ponte_app`'s column ACL on the outbox is exactly `evidence_record_id:INSERT/SELECT, id:INSERT/SELECT, submission_state:SELECT` (non-grantable, nothing else) | per-role `aclexplode(attacl)` set string | The application write/read projection changed — app can forge or observe more of the outbox | **Yes** |
| 33 | `OUT-03` | `ponte_app_login` effective outbox surface: no table-level SELECT/INSERT/UPDATE/DELETE/TRUNCATE; column INSERT on `id` + `evidence_record_id` true; column INSERT/UPDATE on `submission_state` false | `has_table_privilege` / `has_column_privilege` (inherited through `ponte_app`) | Direct table rights or a `submission_state` write bypass the pending-default design | **Yes** |
| 34 | `OUT-04` | `ponte_anchor_transition`: table SELECT true; table INSERT/UPDATE/DELETE/TRUNCATE false; column UPDATE set exactly the15 approved columns (non-grantable) | effective table checks + per-role `aclexplode` set string | Lifecycle writer lost its UPDATE (stalls state progression) or gained a table-level privilege — a table UPDATE would reach the trusted-confirmation columns the column set excludes (provisioning (H) fails closed on exactly that) | **Yes** |
| 35 | `OUT-05` | `ponte_anchor_operator`: column SELECT set exactly the16 approved columns (non-grantable); no table-level privileges at all | effective table checks + per-role `aclexplode` set string | The least-privilege read projection exceeded its approved shape | **Yes** |
| 36 | `OUT-06` | `ponte_anchor_confirm` column ACL exactly =4 SELECT (`evidence_record_id,id,submission_state,transaction_hash`) +7 UPDATE (`attestor_address,confirmed_at,confirmed_block_hash,confirmed_block_number,last_failure_at,last_failure_class,submission_state`), non-grantable | per-role `aclexplode(attacl)` set string (Phase 2 `verify:anchor-confirmation-acl-and-roles`) | The confirmation role can read/write outside its contract | **Yes** |
| 37 | `OUT-07` | TRUNCATE denied on the outbox for the ten non-owner identities (3 runtime writers + 7 untrusted); **the table-level `relacl` holds no grantee other than `ponte_owner` (inherent-equivalent) and `ponte_anchor_transition`, and the transition entry is exactly `SELECT` non-grantable** (the sole table-level grant in the provisioning matrix) | `has_table_privilege(…,'TRUNCATE')` loop + `aclexplode(relacl)` grantee/shape assertions | TRUNCATE does not fire the row capture trigger; any other relacl row is an unapproved blanket projection (e.g. a table SELECT on a role that must be column-scoped) that the per-role effective checks cannot all see | **Yes** |
| 38 | `OUT-08` | zero PUBLIC table-level or column-level entries on the outbox, **and the complete column-ACL grantee set limited to `ponte_app`, `ponte_anchor_transition`, `ponte_anchor_operator`, `ponte_anchor_confirm` (plus `ponte_owner`, inherent)** | `aclexplode` grantee = 0 over relacl + attacl, plus an anti-join of column grantees against the five allowed roles | PUBLIC can touch submission state; a fifth column grantee is a write/read surface outside the grant matrix | **Yes** |
| 39 | `OUT-09` | *(INFO)* raw `relacl` + full column-ACL inventory of the outbox | `relacl::text` + `aclexplode(attacl)` listing | n/a — owner table-rights encoding is version-dependent (MAINTAIN bit) and never asserted literally | No |
| 39a | `IDX-01` | stage-aware: `pre` → N/A; `post`/`guarded` → index `evidence_outbox_audit_evidence_id_idx` on `evidence_outbox_audit(evidence_id)`: exists, `indisvalid`, key exactly `evidence_id` (`indnkeyatts=1`, `indkey[0]` = the column's attnum), `indnatts=1` (no INCLUDE), `indpred IS NULL` (not partial), `indexprs IS NULL` (not expression-based), method `btree` | `pg_class`/`pg_index`/`pg_am` joins over `to_regclass` | The evidence_id lookup path is missing, invalid, misaligned, INCLUDE-carrying, partial, expression-based or on another method — it is not the plain B-tree index migration 019 declares, and by-audited-row access breaks or degrades while every other row reports OK | **Yes** |
| 39b | `PK-01` | stage-aware: `pre` → N/A; `post`/`guarded` → primary-key constraint `evidence_outbox_audit_pkey` on `(id)`: constraint exists, its backing index exists, `indisvalid`, key exactly `id` | `pg_constraint` (`contype='p'`) + `pg_index` on `conindid` | Audit id uniqueness/addressability is gone (or the backing index is invalid/misaligned) while every other row still reports OK | **Yes** |
| 40 | `SEQ-01` | `evidence_outbox_audit_id_seq` exists, owned by `ponte_owner`, zero ACL entries for any other grantee | `pg_class` + `aclexplode(relacl)` | An unapproved sequence grant (no identity needs one — the identity default runs under the table INSERT) | **Yes** |
| 40a | `SEQ-02` | stage-aware: `pre` → N/A; `post`/`guarded` → `pg_attribute.attidentity` of `evidence_outbox_audit.id` = `'a'` (GENERATED ALWAYS AS IDENTITY) | `pg_attribute` on the `id` column | The column is an ordinary bigint — inserts could supply id by hand and audit rows stop drawing from the sequence | **Yes** |
| 40b | `SEQ-03` | stage-aware: `pre` → N/A; `post`/`guarded` → a `pg_depend` row links `evidence_outbox_audit_id_seq` to `evidence_outbox_audit.id` (`classid`/`refclassid` `pg_class`, `refobjsubid` = id's attnum, `deptype = 'i'` exactly — `'a'` is rejected) — the relationship itself, not the name | `pg_depend` join between sequence and column | A detached sequence keeping name and owner, or a dependency downgraded to another `deptype`, would pass looser checks while PostgreSQL no longer treats the sequence as the column's identity sequence | **Yes** |
| 41 | `DIR-01` | `ponte_app_login` holds zero table/sequence-level ACL rows on **any** relation in `public` | `aclexplode(relacl)` grantee = login | A direct relacl row bypassed the group projection and the drift revokes | **Yes** |
| 42 | `DIR-02` | `ponte_app_login` holds zero direct function ACL rows in `public` | `aclexplode(proacl)` grantee = login | A direct function grant on the login is reported drift (the digest grant goes to the group) | **Yes** |
| 43 | `CONF-01` | `ponte_anchor_confirm`: zero table-level rows anywhere in `public`; zero column rows outside `evidence_outbox` / `route_decision_evidence` / `evidence_outbox_audit` | two `aclexplode` counts with relation filter | The confirmation function owner escaped its column-scoped boundary (Phase 2 (H)) | **Yes** |
| 44 | `CONF-02` | `ponte_anchor_confirmer` holds zero table-level and zero column rows on any relation in `public` | two `aclexplode` counts | The EXECUTE-only identity gained a relation privilege | **Yes** |
| 45 | `TRG-01` | `evidence_outbox.audit_outbox_row`: exists once, `tgtype=29` (AFTER ROW I/U/D), `tgenabled='O'`, `tgfoid = audit_outbox_row()` | `pg_trigger` + `to_regprocedure` identity | Capture lost/disabled/re-pointed — audit events stop or change meaning | **Yes** |
| 46 | `TRG-02` | `evidence_outbox_audit.enforce_evidence_outbox_audit_insert`: exists once, `tgtype=7` (BEFORE ROW INSERT), `'O'`, linked exactly | `pg_trigger` + `to_regprocedure` identity | The D3 depth-plus-identity guard is gone — the column INSERT grant becomes a direct-write surface | **Yes** |
| 47 | `TRG-03` | `evidence_outbox.evidence_outbox_updated`: exists once, `tgtype=19` (BEFORE ROW UPDATE), `'O'`, linked to `touch_updated_at()` | `pg_trigger` + `to_regprocedure` identity | `updated_at` stops tracking (003's trigger) — stale states in audit rows | **Yes** |
| 48 | `TRG-04` | `evidence_outbox.enforce_evidence_outbox_transition`: exists once, `tgtype=19`, `'O'`, linked to `enforce_evidence_outbox_transition()` | `pg_trigger` + `to_regprocedure` identity | The 017 lifecycle guard is gone — forbidden artifact/state transitions possible | **Yes** |
| 49 | `TRG-05` | stage-aware approved set: `pre` = `evidence_outbox_updated` + `enforce_evidence_outbox_transition` (003/017); `post`/`guarded` additionally = `audit_outbox_row` + `enforce_evidence_outbox_audit_insert` (019) — no other non-internal triggers on the two tables | `pg_trigger` name anti-join against the stage-approved array (RI/internal excluded) | An unreviewed trigger path can rewrite audit behaviour; a 019 trigger present in the `pre` stage is itself a stage conflict | **Yes** |
| 50 | `FN-01` | the audit trio exists, each owned by `ponte_owner` and SECURITY INVOKER | `pg_proc` owner + `prosecdef` | Owner/mode drift breaks invoker-mode provenance and owner-elevated verification | **Yes** |
| 51 | `FN-02` | pinned proconfig: capture = `search_path=pg_catalog, public, pg_temp` + `DateStyle=ISO, MDY` + `TimeZone=UTC` + `bytea_output=hex` (exact order); digest, audit guard, transition guard = `search_path=pg_catalog, public, pg_temp` only | `pg_proc.proconfig` array equality | Capture bytes become GUC-dependent (D4 digest drift) or a search_path hijack opens | **Yes** |
| 52 | `FN-03` | stage-aware: `pre` → `touch_updated_at` + `enforce_evidence_outbox_transition` VOLATILE (`v`) (the 019 trio is N/A); `post`/`guarded` → digest IMMUTABLE (`i`) and all four trigger functions VOLATILE (`v`) | `pg_proc.provolatile` | Digest caching/identity or row-image visibility breaks | **Yes** |
| 53 | `FN-04` | guard function source still contains `pg_trigger_depth()`, `ponte_app_login`, `ponte_owner` | `pg_get_functiondef` markers | A rewritten body silently removed a half of the D3 guard | **Yes** |
| 54 | `FN-05` | digest EXECUTE ACL exactly four entries (`ponte_anchor_confirm, ponte_anchor_transition, ponte_app, ponte_owner`), no grant option, no PUBLIC | `aclexplode(COALESCE(proacl, acldefault))` count/set/`bool_or` | Lost grant breaks capture; extra grantee/option widens it | **Yes** |
| 55 | `FN-06` | effective digest EXECUTE true for app, app_login, confirm, transition, owner; false for the other six untrusted identities | `has_function_privilege` per role (both directions) | A writer cannot compute digests, or an unapproved caller can | **Yes** |
| 56 | `FN-07` | the two 019 trigger functions: exactly one ACL entry each, grantee `ponte_owner`, not grantable | `aclexplode(proacl)` count per function | PUBLIC/application EXECUTE reopens direct invocation | **Yes** |
| 57 | `FN-08` | `touch_updated_at()` + `enforce_evidence_outbox_transition()`: owner-owned, invoker, PUBLIC EXECUTE revoked, app/app_login/rewrap_operator denied | `pg_proc` owner/`prosecdef` + `aclexplode` filters | Phase 2's trigger-function drift revokes were undone | **Yes** |
| 58 | `DEF-01` | zero `pg_default_acl` entries anywhere grant PUBLIC anything | `aclexplode(defaclacl)` grantee = 0 | New objects would inherit a PUBLIC default grant automatically | **Yes** |
| 59 | `DEF-02` | *(INFO)* presence/shape of the `ponte_owner` function-default row — environment-dependent, not pinned | `pg_default_acl` listing | n/a — DEF-01 already blocks any PUBLIC grant | No |
| 60 | `BOOT-01` | *(INFO)* database/role GUC settings (`pg_db_role_setting`) — the repository sets none | `pg_db_role_setting` for current database + `setdatabase=0` | n/a — review any listed setting; provisioning sets none of them | No |
| 61 | `BOOT-02` | *(INFO)* executing identity + superuser flag | `current_user`, `current_setting('is_superuser')` | n/a — record who inspected; superusers bypass every BLOCKS check | No |
| 62 | `BOOT-03` | *(INFO)* database owner (`datdba`) | `pg_database.datdba` | n/a — Phase 1 database steps need the admin to be owner or superuser | No |
| 63 | `BOOT-04` | *(INFO)* database name — confirm the endpoint out of band (the script prints no host) | `current_database()` | n/a — verify you inspected the intended target | No |
| 64 | `BOOT-05` | *(INFO)* cluster session defaults for `bytea_output`, `DateStyle`, `TimeZone` — function pins (FN-02) are authoritative | `current_setting` ×3 | n/a — context only | No |
| 65 | `VAL-01` | *(stage `pre`/`post`: `N/A`)* — stage `guarded`: `evidence_outbox_confirmed_block_number_not_nan_check` on `evidence_outbox` = `CHECK (((confirmed_block_number IS NULL) OR (confirmed_block_number <> 'NaN'::numeric)))` — the COMPLETE catalogue predicate compared by exact equality (a tautology such as `… OR true` that still contains the expected fragments mismatches), `convalidated = true` | `pg_constraint` by name + exact `pg_get_constraintdef` equality over the complete predicate | NaN would enter the digest's numeric input domain (fail-closed lockout upstream) | **Yes** (in `guarded`) |
| 65 | `VAL-02` | *(stage `pre`/`post`: `N/A`)* — stage `guarded`: `evidence_outbox_confirmed_at_finite_check` = `CHECK (((confirmed_at IS NULL) OR isfinite(confirmed_at)))` — the COMPLETE catalogue predicate compared by exact equality (a tautology such as `… OR true` that still contains the expected fragments mismatches), `convalidated = true` | `pg_constraint` by name + exact `pg_get_constraintdef` equality over the complete predicate | Infinite `confirmed_at` falls outside the canonical input domain | **Yes** (in `guarded`) |
| 65 | `VAL-03` | *(stage `pre`/`post`: `N/A`)* — stage `guarded`: `evidence_outbox_last_failure_at_finite_check` = `CHECK (((last_failure_at IS NULL) OR isfinite(last_failure_at)))` — the COMPLETE catalogue predicate compared by exact equality (a tautology such as `… OR true` that still contains the expected fragments mismatches), `convalidated = true` | `pg_constraint` by name + exact `pg_get_constraintdef` equality over the complete predicate | Infinite `last_failure_at` falls outside the canonical input domain | **Yes** (in `guarded`) |
| — | `SUMMARY` | healthy: `0 blocking / 0 total mismatches of 76 checks (… OK, … INFO, … N/A)` → `OK`; the `N/A` count is included | aggregate over the report | Non-zero blocking count = not production-parity | **Yes** (roll-up) |

##6. Notes and caveats

- **`ROLE-04` derivation**: the NOINHERIT expectation includes `ponte_app`
  because Phase 1's `alter-role:app` step issues
  `ALTER ROLE ponte_app NOLOGIN NOINHERIT …`, and the provisioned reference
  state agrees. The privileges test's NOINHERIT set and its stale comment
  were corrected in this review to the same seven-role set (with the four
  INHERIT roles asserted alongside).
- **Graceful degradation instead of aborts**: every name-resolving
  privilege helper in the script takes OID arguments (`to_regrole`,
  `to_regclass`, `to_regnamespace`, `to_regprocedure`) so a missing role,
  table, schema, function or column yields `NULL` → a `MISMATCH` row (or a
  `(participant missing)` marker) rather than a query error — the report is
  never lost to the very drift it exists to find. Negative probes confirmed
  each path (`has_function_privilege`, `pg_has_role`,
  `has_schema_privilege`, the `OUT-03` column guard).
- **Schema-level TEMP does not exist** in PostgreSQL 16/18 (verified:
  `has_schema_privilege(…, 'TEMP')` → *unrecognized privilege type*).
  TEMPORARY is a database-level privilege. The inventory therefore checks
  **schema CREATE** (effective, `SCH-01/02/03`) and **database TEMP**
  (effective, `DB-03`) — exactly what the repository's tests assert.
- **Owner ACL encodings are version-dependent** (e.g. the `m`/MAINTAIN bit in
  `arwdDxtm` appears on PG17+). The script asserts effective/exact-set facts
  and never compares raw ACL strings for owner entries; raw strings appear
  only in `INFO` rows.
- **Scratch vs production**: `DB-04` exists because test databases are
  provisioned with `allowScratchSchemaCreates` (owner gets database CREATE)
  while production is not. Everything else in the inventory is identical
  between the two because Phase 2 runs the same verifies.
- **`owner→ponte_anchor_confirmer` — classification (review question T6)**:
  this is **a deliberately stricter policy than provisioning, not an
  explicit security invariant**. Evidence: provisioning's reconcile step
  (`database-provisioning.ts`, membership reconciliation) explicitly
  *tolerates* `member ∈ {ponte_owner, current_user}` on the confirmer,
  while the design comments state "the confirmer deliberately gets NO
  membership" (leaf in both directions) and "the ONLY permanent
  memberships" are the six pinned rows — the policy side forbids what the
  reconcile side accepts. Consequences:
  1. *No privilege impact*: `ponte_owner` already dominates
     `ponte_anchor_confirmer` (it can `SET` it), and the row is SET-only
     with `inherit = false`, so nothing flows back; the D1 walls and the
     leaf contract are unaffected — the security-relevant direction
     (confirmer as *member* of anything) stays zero either way.
  2. *Inventory can block on a state provisioning accepts*: `MEM-02`
     flags any managed-role membership row outside the six, so a target
     carrying this tolerated row reports `MISMATCH` even though
     provisioning would leave it in place — provisioning never repairs or
     reports it, making this inventory the only detector.
  3. *Resolution is a policy choice, not a security fix*: revoke the row
     for exact parity with the documented membership set, or accept it in
     writing as a waiver. The strict check is kept because the design
     text forbids it; downgrading `MEM-02` to `INFO` would trade that
     signal for byte-exact provisioning parity (deliberately not done).
- **Provisioner identity cannot be re-derived post-hoc**: provisioning
  recognizes its own automatic `ADMIN OPTION` rows via `current_user` at run
  time; an inventory run later can only match the *shape*
  (`admin=t,inherit=f,set=f` with a non-managed member). A forged row with
  that shape from an unexpected non-managed role is indistinguishable from
  the provisioner's — see `UNVERIFIED_ASSUMPTIONS.md`.
- **Scope**: the inventory covers migration 019's audit surface, the
  outbox, the roles/memberships/schema/database layers, and the
  confirmation relation boundary. The `route_decision_evidence` grants for
  `ponte_anchor_transition` / `ponte_anchor_operator` (provisioning steps
  (G)/(H)) and the 017 function ACLs outside the audit trio are verified by
  provisioning's own verifies, not by this script.
- **`BOOT-01` prints operator-configured GUC values** (the repository sets
  none). Review that row before sharing a report externally — a custom GUC
  could carry operator data.
- **Repair policy**: this inventory detects, never repairs. Resolution paths
  are the repository's own `db:provision` / `db:migrate` runs under change
  control (both are fail-closed and idempotent), or a reviewed manual fix
  followed by re-running this script — plus migration 019's in-migration
  verification and Phase 2 `audit-objects:verify` as the authoritative
  re-checks.
- **Expected migration sequence** (pinned in `inventory.sql` and mirrored by
  the test): `001_foundation, 002_audit_metadata, 003_route_decision_evidence,
  004_kms_envelope_metadata, 005_local_test_provider_provenance,
  006_github_external_identities, 007_evidence_outbox_pending_default,
  008_routing_lock_functions, 009_dek_wrapping_revisions,
  010_payment_provider_sandbox, 011_intent_creation_lifecycle,
  012_deferred_webhook_outcome, 013_adjustment_observation_identity,
  014_planned_intent_expiry, 015_webhook_provider_payment_id,
  016_adjustment_observation_ordering, 017_anchor_submission_recovery,
  018_anchor_confirmation_boundary, 019_evidence_outbox_audit,
  020_evidence_outbox_value_guards, 021_idempotency_actor_ownership` — exactly
  `migrations/*.sql` sorted by filename, as `scripts/migrate.ts` applies them
  (`name` = filename minus `.sql`, `name` is `PRIMARY KEY`, so duplicates are
  a defence-in-depth condition). **An unfamiliar future migration**: a target
  whose ledger contains an entry this list does not know (e.g. `022_…` after
  a newer checkout ran there) is reported as `unexpected: …` and **blocks** —
  the inventory refuses to establish parity beyond the version its own
  repository checkout knows; the remedy is to update this list in the same
  change that adds the new migration file, then re-run.
- **Stage caveats**: the stage is an operator assertion checked against the
  ledger, never derived from it (a *partial* 019 would make a wrong `post`
  claim surface as `MIG-02`/audit mismatches rather than be hidden).
  `LEDGER-02` enforces full ledger completeness for the stage (missing
  ledger, missing rows, gaps, duplicates, unexpected/later entries all
  block). `TRG-05` in the `pre` stage doubles as a stray-019-object detector,
  but `ABS-01`–`ABS-03` cover the sequence, functions and triggers
  explicitly (the table is `MIG-02`; its index and CHECK constraints cannot
  exist without it; grants live on these objects and die with them). The
  genuine healthy pre-019 profile was executed on an isolated disposable
  database (019 is purely additive, so reverting exactly its objects from a
  `TEMPLATE` copy yields the true pre-019 state) — see
  `UNVERIFIED_ASSUMPTIONS.md` for what still cannot be exercised locally.


The `current` stage expects exactly migrations 001–021 and applies the same 019/020 object checks as `guarded`. Migration 021 ownership constraints and trigger require separate catalogue and behavioral validation; a clean inventory ledger alone does not prove them. Unexpected later migrations remain blocking.
