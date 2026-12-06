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

### 1.1 Forward-only migration `011_intent_creation_lifecycle.sql`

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
   persisted `idempotency_key` → commit. The intent UUID is the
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
| Definite provider rejection | `failed` (terminal) | same key replays `PROVIDER_REJECTED`; a new attempt needs a new idempotency key (D4 replacement still possible) |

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
   correlate an intent and is recorded as reconciliation (the
   idempotency-key retry completes Phase C; a redelivery then funds).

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
| `npm run test:migrations` | pass — includes the 011 lifecycle block (Phase A shape, both creation states in the status CHECK, live-index blocking, per-business idempotency uniqueness, atomic Phase C completion with a single-writer guard) and the full 010 tenant-integrity matrix |
| `npm run test:backend` | **440 tests / 417 pass / 0 fail / 23 skip** (Phase 3A.1 baseline was 432/409/0/23; +8 new Phase 3A.2 tests) |
| `npm run build` | pass |
| Playwright (`PONTE_BROWSER_FALLBACK=1 npm test`) | **25 passed** |

New/changed contract tests (`tests-backend/payments-contract.test.ts`, suite
now 36/36):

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
7. webhook arriving before Phase C persists the provider id → recorded as
   `reconciliation_required` with zero invoice/intent state change; after
   key recovery, redelivery funds exactly once.
8. delayed out-of-order observation after funding → `processed` with no
   regression (paid intent stays paid, invoice stays Funded, one payment).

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
4. **Deployment blockers (§8)** — production migration (migrations 010 and
   011 have only ever touched disposable local/CI databases; the shared
   Aiven and production databases are NOT migrated), Render/Aiven changes
   and production payment activation all remain blocked.
