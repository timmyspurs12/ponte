# Phase 3A.2 — Transaction Reliability and Payment Recovery

**Scope:** provider-neutral transaction-boundary and recovery hardening for the
Pix sandbox described in [`PHASE3A_PIX_PROVIDER_READINESS.md`](./PHASE3A_PIX_PROVIDER_READINESS.md)
§5.9 and §7. This document is the Phase 3A.2 evidence record: what changed, the
transaction-boundary audit, exact test results, and the remaining blockers.

**Restrictions honored:** no real provider adapter, no real provider
credentials or secrets, no external payment API calls, no Aiven database
mutation, no production migration, no Render configuration or deployment
changes, no production payment activation. The local deterministic `fake`
adapter remains the only adapter, and existing simulation-mode behavior is
unchanged. Unrelated PRs #45, #13 and #15 were not touched.

---

## 1. What changed

### 1.1 Forward-only migrations `011`–`016`

The Phase 3A.1 schema assumed a provider round-trip had already happened
(`provider_payment_id` and `qr_payload` were `NOT NULL`, and the status
CHECK had no creation state). Intent-first creation needs the row to exist
*before* the provider call, so 011 makes the smallest safe change:

| Change | Why |
| --- | --- |
| `provider_payment_id` and `qr_payload` DROP `NOT NULL` | Phase A persists the intent before any provider fact exists; Phase C fills both from the authoritative result |
| Status CHECK gains `'creating'` and `'creation_unknown'` | explicit durable marker for "Phase A committed, provider outcome not persisted" and for "attempt outcome ambiguous — never blind-retried" |
| `payment_intent_live` unique index now also covers both creation states | a concurrent duplicate request cannot open a second charge for one invoice; terminal states still drop out so D4 replacement intents keep working |
| `idempotency_key text` + `UNIQUE (business_id, idempotency_key) WHERE NOT NULL` | a duplicate API request finds its OWN logical intent (recovery) instead of 409-ing or mints a second charge |

Migration `012_deferred_webhook_outcome.sql` (independent-review correction)
widens exactly one CHECK constraint — `provider_webhook_events_outcome_check`
— from (`processed`,`ignored`,`reconciliation_required`) to also allow
`'deferred'`, the recoverable webhook state described in §1.5. Forward-only:
no row is rewritten, no grant, index, trigger or tenant-integrity object is
touched.

Migration `013_adjustment_observation_identity.sql` gives
`payment_adjustments` an explicit observation identity that is NOT a
webhook delivery: `provider_event_id` becomes nullable (FK unchanged,
still enforced when set), a new `provider_observation_id text` column
carries deterministic recovery identities (`recovery:<intent>:<state-hash>`),
a CHECK enforces exactly-one-of-the-two, and the replay uniqueness becomes
`UNIQUE NULLS NOT DISTINCT (provider, provider_reference, kind,
provider_event_id, provider_observation_id)` — for event-sourced rows this
is exactly the previous unique key, and recovery-sourced rows get the same
at-most-once guarantee per observation. No fabricated event ids, no weakened
replay protection, no row rewrites.

Migration `014_planned_intent_expiry.sql` adds
`payment_intents.planned_expires_at timestamptz`, written once by the
Phase A INSERT as `clock_timestamp() + interval '30 minutes'` (the ACTUAL
insertion instant — `created_at`'s `now()` is the transaction start and
keeps its general-purpose semantics) and backfilled for existing rows with
the historical `created_at + 30 min` formula. Deliberately not
app-updatable: no application UPDATE ever names it.

Migration `015_webhook_provider_payment_id.sql` (final-review correction)
adds `provider_webhook_events.provider_payment_id text` — the ADAPTER-
NORMALIZED provider payment identity persisted at the same INSERT as the
verified raw payload, with a one-shot backfill from the current fake
payload shape for pre-existing rows. Discovery and operator recovery read
this stored column (join and persisted identity) instead of reparsing raw
JSON with provider-specific top-level field names — a requirement no real
nested-payload adapter could satisfy. The immutability trigger
`deny_webhook_payload_mutation()` is extended (same function, `CREATE
OR REPLACE`, trigger name unchanged) to reject any UPDATE of the new
column; no grant changes (the application holds column-scoped UPDATE on
exactly `outcome`/`processed_at` and never names this column).

Migration `016_adjustment_observation_ordering.sql` changes
`payment_adjustments.created_at`'s DEFAULT from `now()` (transaction
start) to `clock_timestamp()` (the ACTUAL insert instant), so
`findBlockingAdjustment`'s `ORDER BY created_at DESC, id DESC` guard
cannot be inverted by a transaction that started earlier but inserted
later. This is OUR observation instant only — provider-issued observation
timestamps/versions do not exist on the adapter interface yet and remain
a mandatory provider-sandbox / production-readiness gate (readiness §5.9).

No tenant-integrity, uniqueness, audit or authorization constraint was
weakened — uniqueness only grows. The privilege matrix gains UPDATE on the
three provider-generated columns (`provider_payment_id`, `qr_payload`,
`provider_expires_at`) that Phase C now legitimately writes; identity,
business, invoice, amount and idempotency-key columns remain non-updatable
by the application.

### 1.2 Durable intent-first charge creation (three phases)

`POST /invoices/:id/charges` no longer runs inside the single request
transaction (`src/server/service.ts` → `createChargeIntent`):

1. **Phase A (one short transaction):** advisory idempotency lock →
   replay check → invoice lock + validation → same-key recovery lookup →
   `INSERT payment_intents` with status `'creating'`, NULL provider facts,
   persisted `idempotency_key` → commit. The intended expiry is derived
   from the returned `created_at` (intent creation timestamp + 30 min), so
   every retry of the same logical charge sends byte-identical creation
   parameters — same intent UUID idempotency key, same `expiresAt`, same
   amount and external reference. The intent UUID is the
   provider-side idempotency key. No provider call.
2. **Phase B (outside every transaction and row lock):**
   `adapter.createCharge({ intentId, … })`. Ambiguous outcomes
   (timeout / lost response) persist `'creation_unknown'` in a tiny
   follow-up transaction; a definite rejection goes terminal (`failed`).
   Recovery of an in-flight intent consults
   `adapter.findChargeByIdempotencyKey(intentId)` **first** and only
   re-creates when the provider confirms the key is unknown — uncertain
   outcomes are never blind-retried.
3. **Phase C (one short transaction):** atomic completion behind the
   status guard (`status IN ('creating','creation_unknown') AND
   provider_payment_id IS NULL`) persists `provider_payment_id`, QR
   payload, expiry and the `payment_intent.created` audit event (D3 —
   human actor, unchanged invoice state), then stores the idempotency
   response race-tolerantly (`ON CONFLICT DO NOTHING`). A failure here
   leaves the intent `creating`; the provider charge is findable by the
   persisted key and a retry with the original idempotency key completes
   Phase C without a second charge.

Failure matrix:

| Scenario | Persisted state | Recovery |
| --- | --- | --- |
| Duplicate request, same key (sequential or concurrent) | one intent, one charge | replay stored response, or consult + complete the in-flight intent |
| Concurrent requests, different keys | one intent (invoice lock + live index) | loser gets `LIVE_INTENT_EXISTS` **before** Phase B — no orphan provider charge exists |
| Provider timeout, nothing created | `creation_unknown` | retry consults by key → not found → re-creates with the SAME key |
| Provider success, response lost | `creation_unknown`, charge exists | retry consults by key → finds charge → Phase C |
| Provider success, Phase C DB failure | `creating`, charge exists, no audit event | retry consults by key → Phase C commits → exactly one audit event |
| Definite provider rejection | `failed` (terminal) — from `creating` OR `creation_unknown` (never from a completed intent: the update also requires `provider_payment_id IS NULL`) | same key replays `PROVIDER_REJECTED` without reaching the provider again; a new attempt needs a new idempotency key (D4 replacement still possible) |

### 1.3 Two-phase webhook processing

`processProviderWebhook` (`src/server/payments/webhook.ts`) now:

1. **Phase 1 — before any transaction:** mode/registry/config gates →
   bounded body read → signature verify → parse → **`fetchCharge`**.
   An outage is a clean 503 with **zero writes** (no claim to roll
   back); an unknown charge is recorded as reconciliation in a tiny
   claim transaction.
2. **Phase 2 — one short transaction:** inbox claim (replay guard) →
   intent lock → correlation → adjustment sync → classification →
   outcome → commit. Conflicting or uncertain observations become
   `reconciliation_required`, never a silent wrong write. A webhook
   arriving before Phase C persisted `provider_payment_id` cannot
   correlate an intent and is recorded as **`deferred`** — a
   *recoverable* claim (§1.5): the provider's genuine retry with the SAME
   event id may re-claim it once the idempotency-key retry completes
   Phase C, after which it correlates and funds exactly once. Terminal
   outcomes (`processed`, `ignored`, `reconciliation_required`) stay
   terminal no-ops, so integrity conflicts can never be retried into a
   funding operation. The route NEVER acknowledges a committed `deferred`
   claim with 200 — it answers **HTTP 503 + `Retry-After`** (the record is
   never rolled back to produce the response), so a real provider keeps
   redelivering; because provider retry guarantees are unknown until D1,
   an authenticated **operator recovery endpoint** (D8 — operator-driven,
   no background scheduler) discovers this business's deferred events
   (`GET /api/v1/payments/webhooks/deferred`) and reprocesses one
   (`POST`, same endpoint, `{provider, eventId}`): session-authenticated,
   non-viewer only, same-origin, tenant-scoped to the caller's business,
   reusing the persisted event id + verified immutable payload and the
   normal claim → fetch → correlate → adjust → classify pipeline. Terminal
   outcomes answer `409 EVENT_NOT_DEFERRED` and are never reprocessed.

### 1.4 Fault injection in the `fake` adapter

Deterministic, test-only, reset between suites:

- `__testOnlySetFakeCreateChargeFault("timeout_before_create")` — throws
  `ProviderUnavailableError`, charge never created (unknown outcome,
  provider has nothing).
- `__testOnlySetFakeCreateChargeFault("timeout_after_create")` — charge IS
  created, then throws (lost response; provider has it).
- `__testOnlySetFakeCreateChargeFault("rejected")` — definite refusal,
  nothing created, outcome known.
- `__testOnlySetFakeProviderDown(true)` — outage for every authoritative
  read (`fetchCharge`, `findChargeByIdempotencyKey`).
- `createCharge` is idempotent per `intentId`: a duplicate create returns
  the SAME charge and never resets its state (provider-side idempotency
  contract).
- `__testOnlySetFakeCallObserver(...)` — records every external-call entry
  with the transaction depth of its async scope (the audit evidence).
- `__testOnlyGetFakeCreateChargeInputs(intentId)` — every `createCharge`
  attempt's INPUT for one idempotency key, in call order (recorded before
  fault injection), so tests can prove retries send identical creation
  parameters (§1.5 correction 4).

### 1.5 Independent-review corrections (same PR)

Four defects raised in review of this PR, each fixed with a regression test:

1. **Same-event-ID webhook recovery (critical).** The inbox claim was
   `ON CONFLICT DO NOTHING`, so a delivery that arrived before Phase C was
   claimed as `reconciliation_required` and the provider's genuine retry
   with the ORIGINAL event id was forever a duplicate — it could never
   correlate, and the payment could never fund. Fixed with a durable
   **`deferred`** state (migration 012): a temporarily-uncorrelatable
   delivery is claimed `deferred` and re-claimable by the SAME event id
   (`INSERT … ON CONFLICT DO UPDATE SET outcome=NULL, processed_at=NULL
   WHERE outcome='deferred'`, one atomic statement so concurrent
   deliveries serialise on the row). `processed` / `ignored` /
   `reconciliation_required` rows remain terminal no-ops — amount and
   reference mismatches stay fail-closed and are never auto-retried into
   funding. Replay protection is preserved: exactly one processing window
   per event id at a time, exactly one funding per event.
2. **Definite rejection during uncertain-state recovery.**
   `markIntentCreationFailed` only matched `status='creating'`, so a
   definite `ProviderRejectedError` on a recovery re-create (intent in
   `creation_unknown`) updated zero rows and left the uncertain state
   stuck — a later same-key request could re-reach the provider. The
   transition now matches `status IN ('creating','creation_unknown')` and
   additionally requires `provider_payment_id IS NULL`, so a completed
   intent can never become `failed`.
3. **Recovered charge with authoritative paid status.** Phase C used to
   persist `pending` even when the recovery consult had already read an
   authoritative `paid` charge — silently losing the paid state until some
   later webhook. Phase C now persists first (audit event included, invoice
   still untouched), then applies the recovered authoritative status
   through the SAME validated logic the webhook uses — shared
   `chargeMatchesIntent` correlation (D5) then `classifyAndApply` (invoice
   lock, D5 funds-available, D4/D6 guards, provider audit attribution) —
   and re-reads the row so the stored response reflects the applied
   status. A correlation conflict goes sticky `reconciliation_required`,
   never a silent fund on mismatching facts.
4. **Stable provider creation request across retries.** `plannedExpiry`
   was recalculated with `Date.now()` per retry while the same intent UUID
   served as the provider idempotency key — retries sent different
   `expiresAt` values for one logical charge. The intended expiry is now
   derived from the durable `created_at` returned by the Phase A insert
   (creation timestamp + 30 min) for both fresh and recovery paths, so
   every attempt sends identical parameters (verified by comparing the
   fake's recorded `createCharge` inputs attempt-over-attempt).

### 1.6 Final independent-review corrections (same PR)

Three further findings, each fixed with regression tests:

1. **Deferred deliveries were acknowledged with HTTP 200.** A provider
   treats 200 as final and may never redeliver, stranding the event even
   though the `deferred` row was durable. The route now answers **503 +
   `Retry-After`** after the committed claim (never rolling the record
   back), and — because provider retry behavior is unknown before D1 — an
   authenticated, tenant-scoped **operator recovery endpoint** (D8) lists
   and reprocesses deferred events using the original persisted event id
   and verified immutable payload, through the unchanged two-phase
   pipeline (authoritative fetch outside any transaction, atomic deferred
   re-claim inside it). Unauthenticated calls get 401, viewers 403,
   non-deferred (terminal) rows 409; concurrent provider + operator
   attempts cannot process or fund the same event twice.
2. **The recovered-charge path bypassed D6 adjustment synchronisation.**
   Phase C recovery called `classifyAndApply` without `syncAdjustments`,
   so authoritative refunds/disputes read during recovery never reached
   `payment_adjustments` or the provider-attributed `payment_events`
   mirrors the routing guard depends on. Both paths now run the one
   exported pipeline `applyAuthoritativeObservation` = **D6 adjustment
   sync FIRST → classification/funding switch**, with recovery-sourced
   rows carrying the migration-013 observation identity (deterministic
   `recovery:<intent>:<state-hash>` — same observation replays to one row,
   changed state appends to the same thread without erasing history).
   Funding therefore can never proceed without the ledger, an unresolved
   refund/dispute blocks routing exactly as on the webhook path, and no
   path can produce a duplicate payment or activity event.
3. **Planned expiry used the transaction-start `now()`.** Phase A takes
   locks before the INSERT, so `created_at + 30 min` could understate the
   intended expiry by any delay inside the transaction. Migration 014
   persists `planned_expires_at` from `clock_timestamp()` at the actual
   INSERT; every retry reads the same durable value (byte-identical
   provider parameters), and `created_at` keeps its semantics.

Restrictions for these rounds were honored: PR #51 was updated in place
(no new implementation PR), no merge/deploy/Aiven/Render/production-
migration action, no real provider API call or credential, and Phase 3A.1
/ simulation-mode behavior, the provider-neutral adapter seam, composite
tenant-integrity constraints, least-privilege grants and the
transaction-boundary audit are unchanged (regression-tested below).

### 1.7 Final tenant-isolation and provider-contract review (same PR)

Five further findings, each fixed with regression tests:

1. **Operator recovery had a tenant-isolation race.** The advisory
   `findPaymentIntentByProviderPayment` lookup only rejected when an
   intent existed AND belonged to another business — an event with no
   completed association fell through into `processVerifiedEvent`, which
   had no tenant context and never re-checked the locked intent's
   business. Now: no completed association → fail-closed **404 BEFORE any
   provider read or processing**; recovery passes `expectedBusinessId`
   into the shared pipeline; and AFTER `lockPaymentIntent()` the locked
   intent's `business_id` must equal `expectedBusinessId` BEFORE
   correlation, adjustment insertion or funding. The check is an
   invariant of the processing transaction — a throw rolls back the
   deferred re-claim, so a missing/mismatched association NEVER changes
   the webhook inbox outcome. The public provider webhook path passes no
   tenant context and is unchanged. Tests: foreign-business attempt → 404
   with zero payment changes; no-association attempt → 404 with zero
   provider reads, inbox stays deferred; Phase C completing between
   lookup and processing → the same key then recovers for the legitimate
   business; a direct pipeline call with a foreign expected business →
   404 with the re-claim rolled back (inbox still `deferred`); the
   legitimate operator still recovers.
2. **The operator recovery body bypassed the 16 KiB limit.**
   `JSON.parse(await request.text())` read the whole stream unbounded.
   `readBoundedJsonBody` now enforces 16 KiB WHILE STREAMING: a declared
   `Content-Length` over the cap is rejected before the body is read, an
   oversized body without `Content-Length` trips the running total and
   `reader.cancel()`s immediately, and malformed JSON is a strict 400 —
   all after the existing auth/origin/content-type gates and before Zod
   or `recoverDeferredWebhook`, so rejected requests create no database
   transaction and no provider call (contract-tested: zero `fetchCharge`
   entries, transaction depth 0, inbox/payments/intents unchanged).
3. **The inbox stored only part of the webhook identity.** Discovery
   reparsed `payload->>'providerPaymentId'` and recovery re-read raw
   top-level `eventId`/`providerPaymentId`/`eventType` — an undocumented
   fake-shape requirement. Migration 015 (§1.1) persists the
   adapter-normalized `provider_payment_id` column (backfilled) and
   extends the immutability trigger; `insertWebhookEvent` writes it at
   the claim (raw payload untouched, immutability + replay protection
   intact); discovery joins on the stored column; recovery builds its
   identity from the persisted columns and passes the original verified
   raw payload through unchanged. Contract-tested with a nested raw
   payload whose identity lives under different field names inside
   `data` — normalized at verification, persisted, discoverable and
   recoverable with NO top-level identity fields anywhere.
4. **Authoritative correlation ignored the provider payment id.**
   `chargeMatchesIntent()` now requires `charge.providerPaymentId ===
   expectedProviderPaymentId` AND the locked intent's persisted
   `provider_payment_id === expectedProviderPaymentId`, ahead of the
   amount/currency/reference checks, on BOTH the webhook path (expected =
   the event's identity) and Phase C recovery (expected = the intent's
   persisted id — evaluated even when a concurrent winner completed the
   row first). Any mismatch fails closed to `reconciliation_required`:
   no funding, no adjustment association, no duplicate payment. Tested
   with a test-adapter response deliberately echoing a different provider
   payment id on each path.
5. **Adjustment guard ordering could be inverted.** `created_at` was
   `now()` (transaction start), so a delayed transaction inserting later
   could be ordered before a later inserter. Migration 016 (§1.1) moves
   the default to `clock_timestamp()` — ordering now reflects our actual
   observation instant; the two-connection interleaved-insert test proves
   the later inserter wins the guard order. Provider-issued observation
   timestamps/versions are NOT available on the adapter interface
   (`AuthoritativeRefund`/`AuthoritativeDispute` carry none) — provider-
   ordered observations remain a MANDATORY provider-sandbox and
   production-readiness gate (readiness §5.9); no production-ordering
   claim is made without it.

Restrictions for this round were honored identically: PR #51 updated in
place, no merge/deploy/Aiven/Render/production-migration action, no real
provider adapter, credential or external payment API call.

### 1.8 Deferred event identity consistency (same PR)

One remaining replay-integrity issue: the deferred re-claim in
`insertWebhookEvent()` was conditional only on
`provider_webhook_events.outcome='deferred'` — it never compared the
incoming NORMALIZED identity against the persisted row. A delivery that
reused an event id with a different `provider_payment_id` (or a different
`event_type`) could therefore re-claim the original deferred event and
run the pipeline against a different payment.

**Correction (no schema change):** the `ON CONFLICT … DO UPDATE` clause
now requires ALL of — existing outcome `deferred`, persisted `event_type`
`IS NOT DISTINCT FROM EXCLUDED.event_type`, and persisted
`provider_payment_id` `IS NOT DISTINCT FROM EXCLUDED.provider_payment_id`
(NULL-safe). The `DO UPDATE` still touches only the maintenance columns
(`outcome`, `processed_at`) — the original normalized identity and the
stored JSONB `payload` value are never overwritten. The regression test
asserts `deepStrictEqual` of the stored payload against its pre-conflict
value after each conflicting delivery: the guarantee is preservation of
the stored JSONB payload VALUE, not byte-identity of the original raw
HTTP bytes. A conflicting identity gets `rowCount` 0
and surfaces as the **`duplicate` no-op** at both claim sites (fresh-
unknown-charge path and phase-2 claim), BEFORE intent lock, correlation,
adjustment insertion or funding: the original row keeps its identity and
stays `deferred`, the newly supplied payment is never correlated, no
adjustment is inserted and no invoice is funded. The legitimate retry —
same event id with matching `event_type` + `provider_payment_id`
(provider redelivery or operator recovery, which builds its identity
from the persisted columns) — re-claims and processes exactly as before.

Regression test (contract suite, item 29): event X deferred for payment
A → same event id delivered with payment B (completed, PAID intent — the
case that would fund if wrongly re-claimed) → `duplicate` no-op, inbox row
still `deferred` with A's identity, untouched maintenance columns and a
`deepStrictEqual` payload, zero payments/adjustments on both invoices
and both intents unchanged; same event id with payment A but
`charge.refunded` → also `duplicate`, original `event_type` and stored
payload preserved (`deepStrictEqual`); Phase C for A completes → genuine same-
identity redelivery → `processed`, invoice A `Funded` with exactly one
payment, further redelivery `duplicate`; payment B never funded. The
existing concurrent provider/operator recovery tests are unchanged and
green.

---

## 2. Transaction-boundary audit

**Claim:** no external provider call executes inside a database transaction.

**Mechanism** (`src/server/tx-boundary.ts`): every server transaction
(`repository.transaction`, `transactionWithCommitOutcome`, and the
read-only helper) wraps its work in `runInDbTransaction`, which records
depth +1 in an `AsyncLocalStorage` scope. Every adapter external-call entry
(`fake.createCharge`, `fake.fetchCharge`,
`fake.findChargeByIdempotencyKey`) calls
`assertOutsideDbTransaction` first: a call made from inside a
transaction's work function throws `TX_BOUNDARY_VIOLATION` immediately.
Async scoping is deliberate — a concurrent unrelated request holding its
own transaction is *not* a violation; only the caller's own scope counts.

**Evidence — call-site-by-call-site:**

| External call | Call site | Phase | Scope depth asserted | Test |
| --- | --- | --- | --- | --- |
| `createCharge` | `service.createChargeIntent` Phase B | charge creation, no tx open (Phase A committed) | 0 | contract suite "transaction-boundary audit" records depth 0 for every observed call |
| `findChargeByIdempotencyKey` | `service.createChargeIntent` recovery (consult-before-retry) | recovery, no tx open | 0 | same audit test (uncertain attempt + retry) |
| `fetchCharge` | `webhook.processProviderWebhook` Phase 1 | before the inbox-claim transaction opens | 0 | same audit test (paid webhook) |
| (violation detection) | `transaction(() => fakeAdapter.fetchCharge(...))` | deliberately inside a tx | throws `TX_BOUNDARY_VIOLATION` | same audit test — the audit fails closed |

The audit test also runs the three real flows (creation, webhook,
recovery consult) with the observer enabled and asserts **every** recorded
depth equals 0 and all three call kinds were observed.

---

## 3. Test results (exact)

Local disposable PostgreSQL, full chain:

| Suite | Result |
| --- | --- |
| `npm run lint` | pass |
| `npx tsc --noEmit` | pass |
| `npm run test:migrations` | pass — includes the 011 lifecycle block (Phase A shape, both creation states in the status CHECK, live-index blocking, per-business idempotency uniqueness, atomic Phase C completion with a single-writer guard), the 012 outcome-vocabulary block (`deferred` accepted, unknown outcome words still rejected), the 013 observation-identity block (recovery-sourced adjustment accepted, same-observation replay rejected 23505, both/neither identities rejected by `payment_adjustments_observation_source_check`), the 014 planned-expiry column, the 015 normalized inbox-identity block (column persisted at INSERT, trigger-immutable `provider_payment_id`), the 016 `clock_timestamp()` adjustment-observation default, and the full 010 tenant-integrity matrix |
| `npm run test:backend` | **460 tests / 437 pass / 0 fail / 23 skip** (Phase 3A.1 baseline was 432/409/0/23; contract suite grew 36 → 56) |
| `npm run build` | pass |
| Playwright (`PONTE_BROWSER_FALLBACK=1 npm test`) | **25 passed** |

New/changed contract tests (`tests-backend/payments-contract.test.ts`, suite
now 56/56):

1. duplicate charge-creation requests collapse onto one charge (same key →
   identical response, one intent, one provider charge, one audit event;
   different key → `LIVE_INTENT_EXISTS`).
2. concurrent charge requests: different keys → exactly one winner and one
   `LIVE_INTENT_EXISTS`, one intent row; same key → both responses deep-equal,
   one intent, one audit event.
3. provider success with a lost response → `creation_unknown`, provider
   keeps the charge, retry with the ORIGINAL key consults by key, completes
   Phase C with the same provider id, exactly one audit event.
4. provider timeout with unknown outcome → `creation_unknown`, nothing at
   the provider, retry consults (not found) and re-creates with the same key.
5. database failure after provider success (injected inside Phase C) →
   intent stays `creating`, no audit event committed, provider charge
   intact; retry with the original key completes with exactly one audit
   event.
6. transaction-boundary audit (section 2).
7. **same event id delivered before Phase C** → claimed `deferred` with
   zero invoice/intent state change; Phase C completes through the
   ORIGINAL idempotency key; THE EXACT SAME event (same id, same provider
   identity) is redelivered → re-claims, correlates and funds exactly once
   (one payment, one `invoice.Funded`, one `payment_intent.created`); a
   further redelivery of the same id is a terminal `duplicate` no-op.
8. **concurrent delivery of one event** → exactly one `processed` and one
   `duplicate`, one payment, one funding event.
9. **already-processed event redelivered** → `duplicate`, state unchanged.
10. **permanent amount mismatch** → `reconciliation_required` + sticky
    intent reconciliation; redelivery of the SAME event id stays a
    terminal no-op — never auto-retried into funding.
11. **definite rejection on the initial attempt** → intent `failed`,
    same key replays `PROVIDER_REJECTED` without another logical intent,
    a new key still creates (D4).
12. **recovery re-create rejection** (timeout → consult confirms not
    found → re-create rejected) → `creation_unknown` moves to `failed`
    (the zero-row-update regression), same key never reaches the provider
    again, a new key still works.
13. **recovery of an already-`paid` charge** → Phase C persists first,
    then the authoritative paid status is applied through the validated
    funding path (intent `paid`, invoice `Funded`, provider audit
    attribution, one payment; same-key replay stays one payment).
14. **identical creation parameters across retries** → the initial and
    recovery `createCharge` inputs are deep-equal and `expiresAt` equals
    the durable `created_at` + 30 min.
15. delayed out-of-order observation after funding → `processed` with no
    regression (paid intent stays paid, invoice stays Funded, one payment).
16. early deferred delivery → committed claim + **retryable HTTP 503**
    (`WEBHOOK_DEFERRED`), never a 200 (§1.6 correction 1).
17. operator recovery without any provider redelivery (D8): discovery
    listing contains the event, POST processes it exactly once (funded,
    one payment, inbox `processed`), a repeated attempt gets
    `409 EVENT_NOT_DEFERRED`, an unauthenticated caller gets 401 and a
    viewer 403.
18. concurrent provider redelivery + operator recovery of the SAME event
    id → exactly one `processed`, the loser a no-op, one funding event.
19. operator recovery of a permanent amount mismatch → terminal
    `reconciliation_required`; every later attempt is 409, never a fund.
20. recovery with a completed partial refund → D6 ledger row with the
    recovery observation identity + provider-attributed mirror, funding
    refused, routing guard blocks; same observation replayed twice keeps
    one row/one mirror; same-key API replay changes nothing.
21. recovery with an open dispute → dispute row + mirror, intent
    `disputed`, no payment, routing guard blocks.
22. recovery with an already-resolved dispute → funds exactly once with
    one dispute row/mirror; replay adds nothing; a reopened observation
    APPENDS to the same thread (history intact) and routing is blocked
    again (`FUNDS_UNAVAILABLE`).
23. planned expiry under an injected pre-INSERT delay → persisted
    `planned_expires_at` reflects the actual insertion instant
    (≥ delay after `created_at`), and the provider request carries exactly
    that value; retry inputs deep-equal against the durable column.
24. operator-recovery tenant invariant (§1.7 correction 1): no completed
    association → 404 with zero provider reads and the inbox still
    deferred; foreign-business attempt → 404 with zero payment changes;
    Phase C completing between lookup and processing → same-key recovery
    succeeds for the legitimate business; a direct pipeline call with a
    foreign expected business → 404 with the re-claim rolled back.
25. operator body bound (§1.7 correction 2): declared Content-Length
    over 16 KiB → `BODY_TOO_LARGE` before the body is read; oversized
    streaming body without Content-Length → `BODY_TOO_LARGE` mid-stream;
    malformed JSON → `INVALID_JSON`; all three with zero `fetchCharge`
    entries, transaction depth 0 and unchanged inbox/payments/intents.
26. normalized inbox identity (§1.7 correction 3): standard payload
    persists `provider_payment_id`; nested raw payload (different field
    names inside `data`) is normalized at verification, stored, and
    recoverable with no top-level identity fields; discovery reads the
    stored column; replay of the terminal row stays `duplicate`; payload
    immutability (admin and app paths) and tenant-scoped discovery intact.
27. provider payment id mismatch (§1.7 correction 4): a test-adapter
    response echoing a different provider payment id →
    `reconciliation_required` on the webhook path (no second payment, no
    adjustments) and on Phase C recovery behind a concurrent-writer
    simulation (invoice stays Pending, nothing funded).
28. adjustment guard ordering (§1.7 correction 5): two interleaved
    connections where the EARLIER-started transaction inserts SECOND →
    the later insert carries the later `created_at` and wins the exact
    `DISTINCT ON … created_at DESC` guard order; the blocking-adjustment
    guard still sees the thread.
29. deferred re-claim identity consistency (§1.8): event X deferred for
    payment A → same event id with payment B (completed PAID intent) →
    `duplicate` no-op, inbox row keeps A's identity and stays deferred
    with the stored JSONB payload `deepStrictEqual` to its pre-conflict
    value, no payment/adjustment on either invoice; same id with payment
    A but a different event type → also `duplicate`, original identity
    and stored payload preserved; Phase C for A completes → genuine
    retry processes and funds exactly once (further redelivery
    `duplicate`); payment B never funded.

Existing coverage retained: forged webhook (401, zero writes), duplicate
webhook delivery, provider-outage fetch (503, zero writes — now with no
claim attempted at all), refund/dispute routing restrictions (D6),
funds_pending/unknown-status/expiry-replacement/correlation (D5/D4), mode
gates (D7), simulation-mode regression tests — all unchanged and green.

---

## 4. Remaining provider-specific and deployment blockers

1. **Provider selection (D1) and eligibility answers (§3, P4 unsent)** —
   no real provider adapter may be written until the chosen provider and
   its `classifyStatus` mapping come back for explicit approval (P6).
   `resolvePixAdapter()` continues to fail closed for every non-`fake`
   adapter.
2. **Real provider sandbox execution (§7 Phase 3A.2 criteria)** — the code
   precondition (§5.9) is satisfied on this PR; the actual sandbox run
   needs the selected provider's account, request-id/event-id evidence and
   the §8 blockers cleared. Real-sandbox suites stay manual/opt-in.
3. **USDG / FX partner integration (D9)** — outstanding.
4. **Deployment blockers (§8)** — production migration (migrations 010–016
   have only ever touched disposable local/CI databases; the shared
   Aiven and production databases are NOT migrated), Render/Aiven changes
   and production payment activation all remain blocked.
