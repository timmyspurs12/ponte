# Assumptions this inventory cannot verify — summary

The inventory (`inventory.sql`) verifies everything derivable from repository
sources and visible in the PostgreSQL catalogue. The following assumptions
**cannot** be verified by it — some need an authorized inspection with wider
authority, some are outside what any catalogue read can prove. Each entry
states how to close the gap.

## 1. Requires connecting to the (authorized) target — not done here

Per the standing boundaries of this task, **no connection to any
production/target database was made**; no credentials were requested or
exposed. Everything below is pending an authorized run of this runbook.

| # | Assumption | Why the script cannot close it alone | How to close it |
| --- | --- | --- | --- |
| A1 | The endpoint inspected is the intended production target | The script deliberately prints no host/credential (`BOOT-04` shows only the database name) | Operator confirms the URL origin out of band against the deployment record (Aiven/Render console) before running |
| A2 | The account used is the intended inspector | `BOOT-02` records the identity but not its provenance | Run under the named change-control identity; record the result with the change ticket |
| A3 | Provider control-plane state (Aiven) matches the catalogue | `avnadmin`-style memberships and provider-managed login *passwords* live outside PostgreSQL's catalogue (MEM-02/MEM-05 show membership rows only) | Cross-check the Aiven console: the five provider-managed logins exist with the approved attributes, and any `avnadmin` membership matches the pinned shape — `admin=t,inherit=t,set=t` granted by the `postgres` superuser (MEM-05 enforces this for `ponte_rewrap_operator`; MEM-02 tolerates it on the logins) |
| A4 | No out-of-band change is in flight (a grant issued between inspection and merge) | Point-in-time read | Re-run the inventory immediately before merge; keep the report with the change record |
| A5 | The *selected* stage matches operational intent (the target is supposed to be pre-, post-019, or post-020/guarded) | The script never infers the stage; it can only check the selected value against the `schema_migrations` 019/020 rows (`MIG-01`/`MIG-02`, `LEDGER-02`) — intent itself lives outside the database | The change ticket / runbook step states the stage explicitly; `LEDGER-01`'s recorded `stage=…` is compared with it |

## 2. Visible in principle, but deliberately not asserted (documented scope)

| # | Item | Why not asserted | Residual handling |
| --- | --- | --- | --- |
| B1 | Raw owner ACL strings (e.g. `ponte_owner=arwdDxtm` on the outbox) | Encoding is PostgreSQL-version-dependent (the `m`/MAINTAIN bit exists only on PG17+) | Effective/exact-set checks cover the semantics; raw strings appear in `INFO` rows (`OUT-09`, `AUD-10`) for review |
| B2 | `ponte_owner`'s database CREATE on scratch test databases | Test vs production differ by design (`allowScratchSchemaCreates`) | `DB-04` reports it; production expectation is `false` — verify against production, where Phase 1 `database:owner-create-absent` runs |
| B3 | Grantor identities on individual ACL entries | Migration 019 and Phase 2 assert grantees/privileges/options, not grantors (cross-grantor grants collapse to one aclitem) | `AUD-10`/`OUT-09` include grantors in the `INFO` inventory for manual review |
| B4 | Presence of *extra* CHECK constraints on the audit table | Migration 019's verify requires the three named constraints present but does not forbid extras | `AUD-09`'s `actual` lists every CHECK; review anything beyond the three |
| B5 | Session GUCs of *live application connections* | The script sees cluster defaults (`BOOT-05`) and function pins (`FN-02`); it cannot sample other sessions | Function-level pins make captured bytes session-independent by design; optionally sample `pg_stat_activity` + `SHOW` under separate authorization |
| B6 | Server configuration file (`postgresql.conf`) values beyond the three reported GUCs | Not repository-defined; provider-managed | Provider console / `pg_file_settings` under superuser, if policy requires |
| B7 | The *identity* behind automatic `ADMIN OPTION` membership rows | Provisioning recognizes its own rows via `current_user` at run time; a later inventory can only match the shape (`admin=t,inherit=f,set=f`, non-managed member). A forged row with that shape is indistinguishable from the provisioner's | Compare the member role against your change records / provider console during sign-off |
| B8 | Mismatch paths exercised against live drifted state | Creating drift requires writes, which this pass prohibits; validation covered structure, execution, graceful-degradation probes and expression-level shape logic only | Before first production use, rehearse the script against a disposable provisioned database with a few deliberate (then reverted) drifts, or rely on the repository's own failing-verifies tests which cover the same predicates |
| B9 | That the pinned expected migration sequence in `inventory.sql` matches the repository's `migrations/*.sql` **at run time** | `LEDGER-02` enforces completeness against the list *as pinned in the script's checkout* — a target migrated by a newer checkout (an unfamiliar later migration) blocks as `unexpected: …`, and a stale script would pin a stale list | The validation test pins the list against `migrations/*.sql`; when adding a migration, update the script's expected list (and the test's pin) in the same change — the inventory then blocks cleanly on version skew instead of passing silently |
| B10 | *(closed this pass)* The healthy **pre-stage profile** was executed on an isolated disposable database: a `TEMPLATE ponte` copy with migration 019's purely-additive objects reverted (table, identity sequence, index, CHECKs, both triggers, three functions, ledger row) → `0 blocking / 0 total mismatches of 76 checks (40 OK, 10 INFO, 26 N/A)`, `SUMMARY = OK` | What this does **not** cover: a database where migrations 001–018 were applied *fresh* (rather than the provisioned reference minus 019), and drift-created states — see B8 | For first production use, optionally rehearse against a database built by `db:migrate` stopping at 018 (or an authorized pre-019 target) and confirm the same `SUMMARY = OK`; the conflict, ledger and orphan paths are already exercised by the suite |

## 3. Unverifiable by any catalogue inspection (inherent limits)

| # | Assumption | Why | Residual handling |
| --- | --- | --- | --- |
| C1 | Audit **content** completeness (every committed outbox mutation since 019 is recorded; no rows pre-019 exist by design) | The inventory inspects structure, not data; row-level reconciliation needs the application's own evidence model | Out of scope for PR #61 (capture-only mechanism); fixture-reset and digest tests cover content semantics in CI |
| C2 | Behaviour under load (trigger depth at runtime, race windows, guard firing) | Static state, not dynamics | Covered by the repository's runtime test suites (guard, digest, provisioning, full backend) executed in CI |
| C3 | That CI's PostgreSQL 16/18 results transfer to the target's exact minor version | CI runs the matrix legs, not the target | `PG-01` enforces the tested floor (16+); record the exact target version from `PG-01`/`BOOT-05` context in the change record |
| C4 | Replication/DR replicas, backups, PITR state | Outside the database catalogue and outside PR #61's scope | Operational runbooks (e.g. `docs/RENDER_STAGE_A_DEPLOYMENT_RUNBOOK.md`) own this |
| C5 | That no superuser will alter objects after inspection | Superusers bypass everything (`ROLE-05` lists them) | Organisational control: change review + re-run inventory at merge time |
| C6 | Credentials/passwords themselves (never read) | Deliberately excluded — the script must not touch `rolpassword` or any secret | Handled by the provider credential store, never by this repository |

## 4. Assumptions the inventory *does* pin (for contrast)

For clarity, the following are **not** assumptions — they are checked
directly and are listed here only because they are commonly confused with the
gaps above: PostgreSQL ≥ 16; the mandatory stage selection (unset/invalid
`ponte.inventory_stage` aborts the run — never defaulted, never inferred);
migration 019's ledger row *for the selected stage*; the11-role model with
attributes and login split; the six permanent memberships, the three
membership allowances (MEM-02/MEM-05) and all SET ROLE walls; schema
USAGE/CREATE and database CONNECT/TEMP/CREATE surfaces (including the
explicit-datacl requirement); the complete audit column ACL (including
`id`/`captured_at` = existence + zero entries and the exact four grantees);
the outbox grant matrix — column grantees, per-role exact sets, the
table-level relacl shape (owner + transition SELECT) and the column-grantee
set; both audit triggers plus both pre-audit outbox triggers with exact
linkage (post stage) and their stage-exemption plus the pre-stage trigger
allow-list (pre stage); function ownership/mode/pins/volatility and EXECUTE
ACLs; default-ACL invariants; the confirmation role's relation surface; and
the login's zero-direct-surface property.

---

**Sign-off summary:** with `SUMMARY = OK` from an authorized run *in the
stage the target is actually in* (post: `62 OK, 11 INFO, 0 N/A`; genuine
pre-019: `40 OK, 10 INFO, 23 N/A` — the latter executed on a disposable
copy), all catalogue-verifiable parity assumptions for PR #61 hold —
including full migration-ledger completeness for the stage (`LEDGER-02`)
and the absence of every migration-019 object in pre (`MIG-02`, `ABS-01`–
`ABS-03`, `TRG-05`). Remaining risk is limited to items A1–A5
(target/inspector identity, provider state, point-in-time, stage intent),
the documented scope items B1–B10 (incl. the expected-list pinning B9 and
the fresh-migrations pre-target variant of B10) and the inherent limits
C1–C6, none of which PR #61's database objects can refute.
