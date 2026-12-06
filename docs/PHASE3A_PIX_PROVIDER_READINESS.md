# PONTE Phase 3A — Real Payment Integration Readiness Assessment

**Status:** assessment only — no implementation started, no PR opened, no deployment or database change made.
**Revision 2 — 5 December 2026** (supersedes Revision 1 of the same date): provider eligibility reassessment under an eligibility-first selection rule; architecture decisions D1–D10 recorded; adapter, migration, sandbox and blocker sections updated accordingly.
**Branch:** `arena/4aa6a003-ponte` (from `main` @ `73a93d6`).
**Scope guardrails observed:** no real customer money, no production payment credentials, no secret requested or stored, no Render/Aiven change, no production database mutation, no PR merged or closed, no new implementation PR, all existing security controls retained, the simulation stays available for isolated development.

Every claim below is tagged **[V]** verified in this repository or in provider documentation/terms fetched during this assessment, **[A]** assumed, or **[B]** blocked (cannot be resolved from here; needs your decision, provider support, or a later phase).

---

## 1. Source-grounded architecture assessment (unchanged from Revision 1)

### 1.1 Request path and API surface

- One catch-all route handler, `src/app/api/v1/[...path]/route.ts`, forwards to `execute(request, parts)` in `src/server/service.ts`. Success/error envelopes, `Cache-Control: no-store`, request IDs, and status mapping live there. **[V]**
- Every request — read or write — passes through `authenticate()` (`src/server/auth.ts`) which resolves a `Context { business, user, role, authMode, isPublicDemo }` from a verified session and a fresh active-membership read. The browser never supplies tenant, role, or user IDs. **[V]**
- Mutations additionally require: `admin|operator` role (viewers 403), `sameOrigin()` check (`src/server/security.ts`), `Content-Type: application/json`, a body ≤ 16 KiB, and a valid `Idempotency-Key` (8–128, `[\w-]+`). **[V]**
- There is **no webhook route of any kind** today. `docs/API.md` states it explicitly: *"There is no public PSP webhook, actual payment initiation or chain execution."* **[V]**

### 1.2 Invoice lifecycle and the current simulated Pix confirmation

State machine (enforced by an explicit `allowed` map in `src/server/service.ts`, mirrored by a DB `CHECK` on `invoices.status`):

```
Draft → Pending payment → Funded → Routing → Settled
                 ↘ Failed ↙   ↘ Failed ↙        (Failed and Settled are terminal)
```

Simulated Pix confirmation flow, end to end: **[V]**

1. `POST /invoices/:id/transitions {"status":"Pending payment"}` — locks the invoice row `FOR UPDATE`, validates the edge, updates `invoices` (relational columns + JSONB snapshot in one statement), appends `invoice.Pending payment` to `payment_events`, stores the idempotent response.
2. `POST /invoices/:id/payments` with body `{}` — the **browser-facing "Simulate Pix payment received" button** (`src/components/invoice-detail.tsx`). It inserts one `payments` row with `provider='simulation'`, `provider_reference = SIM-<uuid>` (globally unique), the exact invoice `funding_minor`, and `received_at=now()`, then transitions the invoice to `Funded` and appends `invoice.Funded` correlated to the payment UUID.
3. From `Funded`, quotes/routing/settlement proceed exactly as documented in `docs/API.md`.

**Critical property for this phase:** today any authenticated operator/browser call to `POST /invoices/:id/payments` marks the invoice paid. That is correct for a simulation and unacceptable for a provider-backed invoice — under **D7** this endpoint is rejected server-side for *all* invoices whenever sandbox mode is active, and its UI control is disabled (§5.4). **[V]**

### 1.3 Persistence model relevant to payments

From `migrations/001_foundation.sql` + `002_audit_metadata.sql`: **[V]**

| Table | Constraint that matters for a real provider |
| --- | --- |
| `payments` | `invoice_id UNIQUE` (**exactly one payment ever per invoice**), `provider CHECK (provider='simulation')`, `provider_reference UNIQUE`, `status CHECK (status='Confirmed')`, `funding_currency CHECK (='BRL')`, composite FK `(business_id, invoice_id) → invoices` |
| `payment_events` | append-only (`BEFORE UPDATE OR DELETE` trigger raises), `actor_id uuid NOT NULL REFERENCES users` (**no system/provider actor possible today — D3 changes this**), correlation to invoice |
| `idempotency` | PK `(business_id, key)`, exact raw-body SHA-256 fingerprint, committed response replay |
| `quotes` | `source CHECK (='simulation-fixed-525')`, `simulated CHECK (simulated = true)` — quotes are simulation-only by schema |
| `settlements` | `transaction_hash CHECK IS NULL`, `simulated` implied by API response (`simulated: true` is server-added) |
| `rate_limits` | per `business:user` fixed DB minute, 120 hits |

There is **no** table for: a pending provider charge (QR code state), raw provider webhook events, provider-side IDs, expiry timestamps, refunds/disputes, or reconciliation state. **[V]**

### 1.4 Idempotency and replay protection today

- Client mutations: transaction-scoped `pg_advisory_xact_lock(hashtextextended(business:key))` → fingerprint compare → replay committed response or 409 `IDEMPOTENCY_CONFLICT`. Concurrent duplicates serialize; the invoice row lock + unique constraints make double-funding impossible (tested in `tests-backend/foundation.test.ts`). **[V]**
- This mechanism keys on a **client-supplied header**. A provider webhook has no such header; webhook replay protection needs its own durable key (§5.5). **[V]**

### 1.5 Authentication, tenant isolation, authorization

- Production: Auth.js v5 GitHub OAuth, fail-closed `503 AUTH_NOT_CONFIGURED`, immutable `external_identities` mapping, per-request active-membership re-read, narrow bootstrap policy, public-demo tenant read-only. Local: `PONTE_DEV_*` bearer/cookie only, disabled in production. **[V]**
- Tenant isolation is application-level predicates + composite FKs (RLS explicitly not claimed); cross-tenant reads are 404. Least-privilege role separation exists (`ponte_migrator` / `ponte_owner` / app identity; the app identity has column-level grants that make some writes unreachable). **[V]**
- A webhook endpoint cannot use any of this: it has no session. It must be a **separate route with its own authenticity proof** (§5), and it must still land every write inside tenant-scoped transactions. **[V]**

### 1.6 Migrations and deployment configuration

- Forward-only versioned SQL under `migrations/` (001–009), applied by an advisory-locked runner; `npm run test:migrations` proves non-destructive upgrades and event-immutability after backfill. No automatic migration at request time. **[V]**
- Deployment posture: Stage A Render runbook (Frankfurt, paid plans, manual steps) and a zero-cost Render Free + Neon path via `workflow_dispatch`; Aiven direct mode exists behind `PONTE_DATABASE_POOLING=aiven-direct` with CA pinning. Production auth fails closed. **Nothing is deployed by this assessment.** **[V]**
- CI: PostgreSQL 18 service, backend tests on real PG, Playwright, lint/typecheck/build. **[V]**

### 1.7 Gap list for a real integration

1. `payments.provider`/`status` CHECKs hard-code the simulation. **[V]**
2. One-payment-per-invoice + `status='Confirmed'` cannot represent *pending charge → paid / expired / failed / refunded / disputed*. **[V]**
3. No durable record of a created provider charge (external ID, QR payload, expiry) before money arrives. **[V]**
4. No raw-event inbox → no webhook replay defense. **[V]**
5. `payment_events.actor_id NOT NULL → users` cannot attribute provider/system events without a fake user — **D3 forbids a fake user; schema must change**. **[V]**
6. All `/api/v1` routes assume session auth + `Idempotency-Key` + same-origin; a webhook fits none of them. **[V]**
7. `POST /invoices/:id/payments` lets the browser mark an invoice paid — rejected in sandbox mode under D7. **[V]**
8. The TS `Payment` interface types `simulated: true` as a literal, and `service.ts` stamps `simulated: true` on every event payload; provider-backed records need provenance, not a forced literal. **[V]**

---

## 2. Revised provider comparison and eligibility findings

### 2.1 Selection rule applied

A provider is eligible for selection only if it offers **a plausible, legitimate path for PONTE's eventual operating entity to collect Pix** — not merely a good API or a working sandbox. A developer sandbox does not establish production eligibility. Where eligibility remains unresolved, the correct outcome is a **provider-neutral Pix adapter plus local contract tests with the provider selection left open** (recorded as **D1**). **[rule as directed]**

### 2.2 The eight criteria, per provider

#### Asaas

| # | Criterion | Finding |
| --- | --- | --- |
| 1 | Nigerian-owned business legitimately obtain an account? | **Unresolved [B].** Account opening requests **CPF/CNPJ**, date of birth, address, phone, and selfie + ID photo (app) or a bank account (web); analysis up to 2 business days; foreign applicants' RNE/CRNM is an accepted ID **but a CPF is required**. A consular CPF is legitimate for an individual, but **no documented path exists for a non-resident foreign company** to hold an account. Subaccounts (the BaaS model) require a **CNPJ parent** (BCB Resolutions 16/17). **[V for the documented requirements, B for eligibility]** |
| 2 | CNPJ required for the exact Pix charge-creation API? | **CNPJ not strictly; a Brazilian tax ID is. [V]** `POST /v3/payments` with `billingType: PIX` works from CPF (PF) and CNPJ (PJ) accounts alike — the docs even describe Pix behavior specific to PF accounts. The blocking requirement is the account itself (CPF or CNPJ), not CNPJ per se. |
| 3 | International company access to sandbox? | **Unresolved [B].** Sandbox (`sandbox.asaas.com`, `api-sandbox.asaas.com/v3`, keys `$aact_hmlg_…`) is separate from production and auto-approves with valid data, but signup "follows the normal registration flow" — which asks for CPF/CNPJ. Whether a foreign company can complete it is undocumented. |
| 4 | Sandbox charge → real test QR + lifecycle? | **Yes [V].** Customer → `POST /v3/payments` → `GET /v3/payments/{id}/pixQrCode` returns copia-e-cola `payload`, base64 `encodedImage`, `expirationDate`; payment simulated via `POST /v3/sandbox/payment/{id}/confirm` (sandbox-only) or the panel; webhooks fire; `GET /v3/payments/{id}` reads state. |
| 5 | Signed webhooks? | **No payload signature [V].** Authenticity is a **static shared token** in the `asaas-access-token` header (32–255 chars, mandatory since the Feb 2026 changelog), optionally plus an official IP allowlist. The body is unsigned — amount/status must be re-fetched from the API before any state change. |
| 6 | Charge queryable server-side after a webhook? | **Yes [V].** `GET /v3/payments/{id}` and `GET /v3/payments?externalReference=…`. |
| 7 | Operate without false Brazilian identity / borrowed credentials? | **Only with genuinely obtained Brazilian credentials [V/B].** A personally held consular CPF is legitimate; using another person's CPF/CNPJ or borrowed credentials violates Asaas's terms and Brazilian rules and is excluded by **D2**. A foreign *company* account remains undocumented. |
| 8 | What is required for eventual production access? | Account approval with documents + selfie, an active Pix key (recommended for dynamic QR), webhook token, IP allowlist, production key `$aact_prod_…`, and — for any platform/subaccount model — a CNPJ parent under regulatory evaluation limits (10 subaccounts / R$2,000 each / 60 days until homologation). Asaas provides **no IBAN/SWIFT and no international transfers** — BRL collection only. **[V]** |

#### Woovi / OpenPix

| # | Criterion | Finding |
| --- | --- | --- |
| 1 | Nigerian-owned business legitimately obtain an account? | **Plausible path exists; eligibility for Nigeria unresolved [V/B].** Woovi runs an explicit **international registration** for companies *without* CNPJ ("cadastro internacional", KYC performed by responsible PSAV partners), and a US-specific flow signs up LLCs/corporations with an **EIN, no CNPJ** after KYB. The general eFX page addresses "empresas de todo o mundo". Whether **Nigerian** (or other non-US, non-Brazilian) companies are accepted is not stated — open question **W1**. |
| 2 | CNPJ required for the exact Pix charge-creation API? | **For the standard charge API with signed webhooks: effectively yes [V].** `POST /api/v1/charge` sits behind an activated **Conta Virtual**, whose activation requires **CNPJ, razão social, contrato social, every administrative sócio with CPF + selfie + ID** (review up to 3 business days); withdrawals go only to the CNPJ Pix key; each account needs a Pix key that charges default to. **The international account does NOT automatically enable this API [V]:** the no-CNPJ path maps to the **eFX pay-in API** (`GET /api/v1/efx/quote`, `POST /api/v1/efx/payment-in`, `GET /api/v1/efx/payment-in/{id}`), a different product surface. Worse, the merged eFX developer guide lists **CNPJ among its requirements** while the US marketing page says "no CNPJ needed" — a direct contradiction (open question **W2**). International registration therefore does **not** establish Pix charge-creation capability. |
| 3 | International company access to sandbox? | **Partially [V/B].** `api.woovi-sandbox.com` and the sandbox panel are documented and used for charge/webhook development; signup requirements for international (non-CNPJ) registrants in the sandbox are undocumented — open question **W3**. Whether the **eFX** flow has any sandbox presence is undocumented. |
| 4 | Sandbox charge → real test QR + lifecycle? | **Yes for the standard charge API [V]** (charge → QR/copia-e-cola → pay action in sandbox → `OPENPIX:CHARGE_COMPLETED` → query by `correlationID`; `return_existing=true` gives idempotent creation). **Unverified for eFX [B]** — no documented sandbox confirm path for `payment-in`. |
| 5 | Signed webhooks? | **Yes for standard charges [V]:** `x-webhook-signature` = **RSA-SHA256 over the raw body** with Woovi's published public keys (accept any key in the rotated list), plus a deprecated HMAC-SHA1 `x-openpix-signature`. **But for the international/eFX product: "webhooks not available yet" [V]** — the documented flow is quote → create payment-in → show Pix → **poll status**. A poll-only confirmation path must be designed for (§5.7). |
| 6 | Charge queryable server-side after a webhook? | **Yes [V].** `GET /api/v1/charge/{correlationID}` (standard); `GET /api/v1/efx/payment-in/{id}` and list endpoint (eFX). |
| 7 | Operate without false Brazilian identity / borrowed credentials? | **Yes by design for the international path [V].** It onboard real foreign entities with formation documents and owner details — no Brazilian identity is needed or implied. The standard path requires a real CNPJ; fabricating one is excluded by **D2**. |
| 8 | What is required for eventual production access? | KYB/KYC compliance review (company formation documents, owners, source of funds). For eFX specifically: a **non-resident BRL account (CNR)** per Res. BCB 277 arts. 67/68, CNPJ (per developer docs — see W2), a Pix key, the CNR registered at Woovi, eFX enabled, scopes `EFX_PAYMENT_CREATE`/`EFX_PAYMENT_LIST`, and BCB Resolution 561/2026 discipline (own customer paying from own account, no netting, **US$10k per operation** by PTAX, **no stablecoin settlement**). Pricing: R$0,50 per Pix transaction + 1% FX spread + 3.5% IOF; B2B invoices up to US$100k/operation. **[V]** |

#### Mercado Pago (Brazil)

| # | Criterion | Finding |
| --- | --- | --- |
| 1 | Nigerian-owned business legitimately obtain an account? | **Excluded for self-serve Brazil signup [V].** The official Terms and Conditions, clause **1.1.1.3**: *"Só poderão se cadastrar no Mercado Pago pessoas físicas ou jurídicas … que sejam **residentes no Brasil**."* Registration additionally requires an active CPF or CNPJ. A Nigerian company/resident cannot legitimately register on mercadopago.com.br. The only foreign-seller route is **Cross Border**, which businesses outside the seven LatAm countries **cannot sign up for themselves** — it "has to be set up by Mercado Pago's team", and **no eligible-country list is published** (secondary source, medium confidence) — open question **M1**. |
| 2 | CNPJ required for the exact Pix charge-creation API? | **For a Brazilian account: a CPF or CNPJ suffices [V]** (Conta Negócio activates with CPF alone). The API itself (`Checkout API`, Pix) does not additionally demand CNPJ. The residency wall comes first. |
| 3 | International company access to sandbox? | **Unresolved [B].** Test accounts (up to 15 per application) and a test-mode webhook URL exist, but creating an application presupposes an account — i.e., residency. Whether Cross Border accounts receive test mode is undocumented. |
| 4 | Sandbox charge → real test QR + lifecycle? | **Partially verified [A/B].** Test cards and the notification **simulator** are documented; **test payments created with test credentials do not send notifications** — reception is tested only through the panel simulator. A fully documented *payable* test Pix QR lifecycle in test mode is not confirmed from the official pages read; third-party guides describe sandbox Pix flows, which remains an assumption pending **M2**. |
| 5 | Signed webhooks? | **Yes — the strongest of the three [V].** `x-signature: ts=…,v1=…` where `v1` is **HMAC-SHA256** over the manifest `id:<data.id>;request-id:<x-request-id>;ts:<ts>;` keyed by the panel secret, constant-time compared, with a timestamp window; official SDK support exists. The body itself is unsigned — the signature covers the resource id in the query string, so a server-side re-fetch is still mandatory. |
| 6 | Charge queryable server-side after a webhook? | **Yes [V].** `GET /v1/payments/{id}` with the same credential that created the payment; official guidance is to re-fetch on every notification. |
| 7 | Operate without false Brazilian identity / borrowed credentials? | **No legitimate self-serve path for a non-resident [V].** Terms require Brazilian residency and a CPF/CNPJ in the registrant's own name; account sharing/renting is expressly prohibited (clause 1.3.2) and using another person's identity is excluded by **D2**. Cross Border is the only legitimate foreign route and is sales-team gated. |
| 8 | What is required for eventual production access? | Either: a Brazilian-resident PF/PJ account with CPF/CNPJ in good standing, approved by Mercado Pago, with Pix keys registered; **or** Cross Border onboarding arranged by Mercado Pago's sales team — eligible countries unpublished, Pix API surface for Cross Border unverified, payout in USD abroad. Brazilian entity route implies local tax presence. **[V/B]** |

### 2.3 Eligibility verdicts

| Provider | Self-serve eligibility for PONTE's eventual entity | Verdict |
| --- | --- | --- |
| **Mercado Pago (BR)** | Non-residents barred by published terms; Cross Border undocumented for Pix | **Excluded as self-serve [V]; Cross Border unresolved [B]** |
| **Woovi** | Explicit no-CNPJ international path exists, but maps to the **eFX** product (poll-only, no webhooks yet, CNPJ listed in its own dev requirements), not the full Pix charge API; Nigeria specifically unconfirmed | **Plausible path, capability gap unresolved [V/B]** |
| **Asaas** | CPF/CNPJ account wall; excellent sandbox; foreign-company path undocumented; BRL-only | **Sandbox strong, production eligibility unresolved [B]** |

**None of the three has a confirmed legitimate production path for PONTE's operating entity today.** Under the selection rule, the recommendation is therefore:

> **Keep provider selection open (D1).** Build a **provider-neutral Pix adapter** and **local contract tests** against a recorded/fake provider now. Send the open questions in §3 to Woovi and Asaas (and optionally Mercado Pago's Cross Border team) and select only when a plausible legitimate path is confirmed. Do not pick a provider on API quality or sandbox ergonomics alone.

**Woovi is the only candidate with a documented international onboarding path** and should be the first outreach, with these explicit caveats recorded: international registration ≠ Pix charge-creation capability; the eFX product is poll-only today; its developer docs contradict its marketing on the CNPJ requirement.

Sources: Asaas — [Sandbox](https://docs.asaas.com/docs/sandbox), [account creation](https://central.ajuda.asaas.com/hc/pt-br/articles/31406336360987-Como-criar-minha-conta-no-Asaas), [Conta digital](https://www.asaas.com/conta-digital), [subaccounts/CNPJ](https://docs.asaas.com/docs/criacao-de-subcontas), [Pix QR](https://docs.asaas.com/docs/payments-via-pix-or-dynamic-qr-code), [sandbox confirm](https://docs.asaas.com/reference/confirm-payment), [webhooks](https://docs.asaas.com/docs/sobre-os-webhooks), [no IBAN/SWIFT](https://central.ajuda.asaas.com/hc/pt-br/articles/32059697584027-Posso-solicitar-uma-transfer%C3%AAncia-internacional-para-minha-conta); Woovi — [international registration category](https://ajuda.woovi.com/hc/pt-br/categories/abertura-de-conta-e-envio-de-documentos-prazos-regras-e-checklist), [Conta Virtual activation](https://ajuda.woovi.com/hc/duvidas-frequentes/articles/como-ativar-a-conta-virtual-da-minha-empresa), [virtual account](https://developers.woovi.com/docs/faq/faq-virtual-account), [eFX product](https://woovi.com/produtos/efx/), [Pix USA](https://woovi.com/us/pix-usa/), [eFX docs PR #840](https://github.com/woovibr/woovi-developers/pull/840), [webhook signature](https://developers.woovi.com/en/docs/tags/webhook), [charge](https://developers.woovi.com/en/docs/charge); Mercado Pago — [Terms clause 1.1.1.3](https://www.mercadopago.com.br/ajuda/termos-e-condicoes_300), [webhooks + HMAC](https://www.mercadopago.com.br/developers/en/docs/your-integrations/notifications/webhooks), [CPF requirement](https://www.mercadopago.com.br/blog/cpf-obrigatorio-abrir-conta-digital), [Cross Border overview](https://www.theinternets.money/providers/mercado-pago) (secondary).

---

## 3. Open questions for provider support teams

To be sent by you (no outreach is made by this assessment). Drafted to be answerable with yes/no + pointer to docs.

### Woovi (priority — only documented international path)

- **W1.** Does Woovi accept **Nigerian**-incorporated (or generally non-US, non-Brazilian) companies through the international registration / eFX onboarding? Which countries are supported? What formation documents are required?
- **W2.** The eFX developer guide lists **CNPJ** among requirements while the Pix-USA page says "no CNPJ needed". Which is correct for a foreign company? Is a **non-resident CNPJ** (CDNR/Redesim) required, or can onboarding complete with the foreign tax ID alone?
- **W3.** Can an international (no-CNPJ) account obtain **sandbox** access? Does the sandbox include the **eFX** payment-in flow, and is there a test-confirm mechanism?
- **W4.** Does an international/eFX account have access to **`POST /api/v1/charge`** (standard Pix charge with RSA-signed webhooks), or only the eFX pay-in API? If only eFX: confirm **"webhooks not available yet"** is still current, and what the recommended confirmation path is (polling interval, status diagram, eventual webhook ETA).
- **W5.** For eFX, confirm the status vocabulary of `GET /api/v1/efx/payment-in/{id}` end-to-end (pending → paid → settled/expired/refunded) and which status means **funds are irrevocably available** to us (relevant to D5).
- **W6.** Refunds, MED disputes and partial returns for international accounts: which are API-driven, which are support-driven, and what events/statuses must we track (D6)?
- **W7.** Production timeline and artifacts: KYB SLA, CNR account partner, eFX enablement, limits under Res. 561 (US$10k/operation), and anything specific to African-domiciled owners.

### Asaas

- **A1.** Can a company **owned by non-Brazilian residents** (Nigeria) open an Asaas account? Which documents? Is a CPF required for the legal representative, and can it be obtained consularly?
- **A2.** Can a foreign individual with a **consular CPF** complete sandbox signup today? And production?
- **A3.** For `billingType: PIX` charge creation, is an activated account + Pix key required first, or can charges be created immediately after signup?
- **A4.** Confirm webhook authenticity is limited to the static `asaas-access-token` header (+ optional IP allowlist); is an HMAC over the body on the roadmap?
- **A5.** Are there country restrictions, source-of-funds requirements, or enhanced review for foreign-owned businesses? Expected approval SLA?

### Mercado Pago (optional — Cross Border)

- **M1.** Which countries/entities are eligible for **Cross Border**, who must initiate it, and does Cross Border expose a **Pix charge-creation API** with signed webhooks — or only managed collection?
- **M2.** Do Cross Border accounts receive **test mode**, and is there a payable test Pix QR lifecycle (vs. the notification simulator only)?
- **M3.** Confirm that no self-serve path exists for non-residents beyond Cross Border.

---

## 4. Recorded architecture decisions (D1–D10)

Recorded as decided. These are not pending; implementation must conform to them.

| # | Decision |
| --- | --- |
| **D1** | **Keep provider selection open pending eligibility confirmation.** No provider is chosen on API/sandbox quality alone. Build provider-neutral now; select only after a plausible legitimate collection path is confirmed. |
| **D2** | **Do not incorporate a Brazilian company solely for this hackathon, and never use another person's identity or borrowed credentials.** Verify the entity's existing legitimate business eligibility first. |
| **D3** | **Represent human, system and provider actions distinctly in the audit model. Do not create a fake human user for webhook events.** |
| **D4** | **Expired payment intents do not automatically fail or reverse invoices.** The invoice remains `Pending payment` and may receive a replacement intent. |
| **D5** | **Only a provider-verified final payment state with the required funds available can fund an invoice.** Provider-specific statuses must be mapped carefully; unknown statuses never fund. |
| **D6** | **Record refunds and disputes separately from invoice state.** Prevent routing when a refund or dispute makes the funds unavailable. Do not fabricate automatic blockchain reversals. |
| **D7** | **Keep simulation unchanged in simulation mode. In sandbox mode, reject all simulated payment confirmations at the server and disable their UI controls.** |
| **D8** | **Begin with operator-controlled reconciliation.** Do not introduce a paid scheduler and do not depend solely on webhook delivery. |
| **D9** | **Defer the USDG integration** until the Pix collection architecture and legal/partner feasibility are separately assessed. |
| **D10** | **Prefer provider-neutral payment intent and webhook event tables, with provider-specific adapters.** |

---

## 5. Updated adapter and webhook architecture

All design below conforms to D1–D10. Server-only modules; no client import; `server-only` enforced. No code exists yet — this is the spec implementation must follow.

### 5.1 Provider-neutral adapter boundary

`src/server/payments/provider.ts` — the only module that knows provider URLs, credential headers, and status vocabularies. Because selection is open (D1), **no provider adapter is implemented first**; the seam ships with a `fake` adapter used exclusively by local contract tests.

```ts
// All amounts are integer BRL minor units (centavos), matching funding_minor.
type MoneyMinor = string;

/** Normalized lifecycle states. Provider vocabularies map INTO this, never out. */
type NormalizedStatus =
  | "pending"          // charge open, awaiting payer
  | "funds_pending"    // payer paid, funds not yet irrevocably available
  | "paid"             // D5: final state, funds available — the ONLY fundable state
  | "expired"
  | "failed"
  | "cancelled"
  | "refunded"         // D6: full money-back
  | "partially_refunded"
  | "disputed"         // D6: MED/chargeback-type hold
  | "unknown";         // never fundable; routes to reconciliation_required

interface StatusClassification {
  normalized: NormalizedStatus;
  fundable: boolean;        // true only for "paid"
  fundsAvailable: boolean;  // D5 — distinguishes e.g. Asaas CONFIRMED vs RECEIVED
  moneyMovementRisk: boolean; // refunded/partial/disputed/funds-not-available → blocks routing (D6)
}

interface PixProviderAdapter {
  readonly id: "fake" | "asaas" | "woovi" | "mercadopago"; // grows only by reviewed change

  createCharge(input: {
    businessId: string;
    invoiceId: string;
    amountMinor: MoneyMinor;      // must equal invoices.funding_minor
    externalReference: string;    // "<businessId>:<invoiceId>"
    expiresAt: string;            // our expiry, clamped to provider limits
  }): Promise<{
    providerPaymentId: string;
    qrPayload: string;
    qrImageBase64: string;
    providerExpiresAt: string | null;
  }>;

  /** Authoritative re-read. NEVER trust a webhook body for money facts (D5). */
  fetchCharge(providerPaymentId: string): Promise<{
    providerStatus: string;       // raw provider vocabulary, for audit
    classification: StatusClassification;
    amountMinor: MoneyMinor;
    externalReference: string;
    paidAt: string | null;
    refundedMinor: MoneyMinor;
    disputed: boolean;
  }>;

  /**
   * Verify webhook authenticity against RAW body bytes and headers.
   * Throws WebhookAuthError → 401 with zero writes.
   * Asaas: constant-time asaas-access-token compare (+ IP allowlist if configured).
   * Woovi: RSA-SHA256 over raw body against published key list.
   * Mercado Pago: HMAC-SHA256 manifest + timestamp window.
   * A provider with no webhook product (eFX today) simply has no implementation
   * of this method; confirmation then flows through polling/reconciliation (D8).
   */
  verifyWebhook?(rawBody: Uint8Array, headers: Headers): VerifiedWebhookEvent;

  /** Map raw status → classification. Unit-tested per provider; unknown → "unknown". */
  classifyStatus(providerStatus: string): StatusClassification;
}

// VerifiedWebhookEvent = { eventId, providerPaymentId, eventType, receivedAt }
```

Boundary rules:

1. **Only `fetchCharge`-verified `paid` funds an invoice (D5).** The webhook/poll payload says *which* charge changed; the re-fetch supplies *whether/how much/funds available*. Amount, currency (BRL only), `externalReference`→invoice/tenant binding, and classification all come from the re-fetch.
2. Provider base URLs are **compile-time constants per environment**; no outbound URL derives from payload data (SSRF guard).
3. Credentials are server-only env vars (`PONTE_PIX_PROVIDER`, `PONTE_PIX_API_KEY`, `PONTE_PIX_WEBHOOK_TOKEN`, …), fail closed when missing in sandbox mode (mirroring `AUTH_NOT_CONFIGURED`), never `NEXT_PUBLIC_*`, never logged. **No secret is requested here.**
4. Adapters are additive (D10): selecting a provider later means adding one adapter module + its status-classification table + its contract-test fixtures — not reshaping tables or routes.

### 5.2 Creating a charge for an invoice

```
Operator ──POST /api/v1/invoices/:id/charges──▶ service
   1. authenticate() + role/origin/idempotency (unchanged)
   2. lock invoice FOR UPDATE; require status = "Pending payment"
   3. require sandbox mode ON and no live intent (partial unique index, §6)
   4. adapter.createCharge({ amountMinor = funding_minor,
                             externalReference = "<business>:<invoice>" })
   5. INSERT payment_intents(... provider_payment_id UNIQUE ...)
   6. append payment_events kind = "payment_intent.created",
      actor_kind = "user" — the authenticated operator asked for the
      charge (ratified in review: never fabricate a system identity for a
      valid human actor; provider attribution is reserved for
      provider-originated events such as invoice.Funded)
   7. return { chargeId, qrPayload, qrImageBase64, expiresAt } → UI renders QR
```

- Failure at step 4 leaves the invoice untouched (`Pending payment`, no intent). **[design]**
- **D4:** an expired/failed intent never touches invoice state; the partial unique index excludes terminal-dead intents so a **replacement intent** can be created while the invoice stays `Pending payment`. **[design]**

### 5.3 Webhook flow (new route, outside `/api/v1`)

`POST /api/webhooks/pix/[provider]` — raw body retained (own cap, 64 KiB), **no session auth**, no `Idempotency-Key`, no same-origin requirement (server-to-server). Only exists for providers whose adapter implements `verifyWebhook`.

**Body handling (review correction):** the fail-closed gates (mode → registry → configuration) run **before the body is read**, then the body is read **incrementally from the request stream** with the 64 KiB cap enforced **cumulatively while streaming** — the stream is cancelled the moment the limit is crossed, so an unauthenticated sender can never force an unbounded read. `Content-Length`, when present, is only a cheap early reject, never the sole bound. Raw bytes are preserved for signature verification. A gate rejection or 413 performs **zero database writes**.

```
provider ──▶ 0. mode/registry/config gates  ── fail ──▶ 409/404/503, zero writes, body never read
             1. read raw body incrementally (64 KiB cumulative, cancel on overflow → 413, zero writes)
             2. adapter.verifyWebhook(raw, headers)  ── fail ──▶ 401, zero writes
             3. INSERT provider_webhook_events(provider, event_id, payload, …)
                  ON CONFLICT DO NOTHING
                  ── duplicate ──▶ 200 {duplicate:true}          (replay safe)
             4. adapter.fetchCharge(providerPaymentId)  ── provider down ──▶ 500 → provider retries
             5. resolve intent by provider_payment_id (tenant-scoped);
                  missing → 200 + reconciliation_required flag (no storm)
             6. validate re-fetched facts:
                  amountMinor === intent.amount === invoice.funding_minor
                  currency === BRL (schema-enforced)
                  externalReference === "<business>:<invoice>"
                  ── mismatch ──▶ 200 + reconciliation_required, NO state change, alert
             7. classification = adapter.classifyStatus(raw status)   (D5)
                  fundable && fundsAvailable && all matches →
                      one transaction, invoice locked FOR UPDATE:
                        INSERT payments(provider, provider_reference, …)
                        invoice Pending payment → Funded
                        append payment_events "invoice.Funded"
                          actor_kind="provider", actor identity = provider+event (D3)
                        intent → paid
                  "funds_pending" → record on intent only; wait for the
                      funds_available event (never fund early)            (D5)
                  "expired"/"failed"/"cancelled" → intent terminal;
                      invoice UNTOUCHED (stays Pending payment)           (D4)
                  "refunded"/"partially_refunded"/"disputed" →
                      D6 branch (§5.6); invoice state unchanged
                  "unknown" → reconciliation_required, no state change    (D5)
                  already paid + this event → idempotent no-op
             8. UPDATE provider_webhook_events SET processed_at, outcome
             9. COMMIT ──▶ exactly HTTP 200 AFTER persistence
```

- **Out-of-order events** are harmless: every handler re-fetches and only applies forward transitions; a stale `PAYMENT_CREATED` after `RECEIVED` re-reads `paid` and no-ops. **[design]**
- **Unknown event types:** recorded, 200, ignored — never 500 (no retry storms). **[design]**

### 5.4 Simulation vs sandbox mode (D7)

Single server-only switch `PONTE_PAYMENTS_MODE = off | simulation | sandbox` (default `simulation`):

- **`simulation` — unchanged, byte-for-byte.** The simulated button, `POST /invoices/:id/payments`, `SIM-` records, all existing tests: identical behavior. **[design]**
- **`sandbox` — all simulated confirmations rejected server-side:** `POST /invoices/:id/payments` returns 409 (`SIMULATION_DISABLED`) for **every** invoice, not only those with intents; the UI control is disabled/hidden (not merely ignored); charge creation + webhook route enabled. **[design]**
- `off`: charges/webhooks disabled, reads only.
- Production deployment of `sandbox` mode is a separate approval gate (§8).

### 5.5 Confirmation-only-from-verified-events invariant

The single write that sets `invoices.status='Funded'` for a provider-backed invoice lives in the webhook/poll transaction above (step 7). Contract tests prove:

- `POST /invoices/:id/payments` cannot fund anything in sandbox mode (D7);
- forged webhook (bad token/signature) writes nothing;
- valid webhook with tampered amount (re-fetch mismatch) writes nothing;
- a `funds_pending` status never funds (D5);
- an `unknown` status never funds (D5);
- duplicate delivery writes exactly one `payments` row and one `invoice.Funded` event;
- expired intent leaves invoice `Pending payment` and permits a replacement intent (D4).

### 5.6 Refunds and disputes (D6)

- Refund/dispute events **never change `invoices.status`** and never write a fabricated reversal identifier or chain effect (settlements' `transaction_hash` stays NULL; no invented blockchain state).
- They write to the **refund/dispute record layer** (`payment_adjustments`, §6) plus the intent's money-state column. **The adjustment ledger and the `provider_webhook_events` inbox are the authoritative refund/dispute records.** Each adjustment row that is actually inserted is additionally mirrored, in the same transaction, into `payment_events` with `actor_kind='provider'` (D3, correlation = the adjustment id, previous/new state = the unchanged invoice state) so refunds and disputes are visible in the business activity history; replayed observations write neither a row nor an event.
- **Adjustment identity (review correction):** each refund/dispute carries its OWN provider reference (refund id / dispute id) — never the payment reference. Every webhook delivery appends one row per adjustment observation, replay-guarded by `UNIQUE (provider, provider_reference, kind, provider_event_id)` behind the inbox's `(provider, event_id)` claim. Successive observations of the same adjustment from different deliveries (a refund growing 200 → 500, a dispute reopened after resolution) therefore persist as their own append-only rows instead of colliding, and multiple disputes on one payment are independent threads.
- **Routing guard:** before any `Funded → Routing` transition (and inside routing orchestration preflight), the service reads the **latest row per (reference, kind) thread** under the invoice row lock the webhook also takes: any pending/completed refund or open dispute → 409 `FUNDS_UNAVAILABLE`. The guard also fails closed when adjustment state is ambiguous — an intent in a money state (`refunded`/`partially_refunded`/`disputed`) or flagged `reconciliation_required` blocks regardless of rows. Resolving a dispute unblocks **its own thread only**. Settlement of an already-Routing invoice when a refund lands is a **reconciliation case**, handled manually under D8 — never an automatic state change.
- Which provider events set `disputed` (Woovi `OPENPIX:DISPUTE_*`, MED flows, Asaas chargeback events) is adapter-specific classification, unit-tested.

### 5.7 Confirmation paths without webhooks (D1 + D8)

Some candidate products are poll-first (Woovi eFX today). The architecture therefore treats webhooks as **one notification input, never the sole path**:

1. **Webhook** (when the adapter supports it) → fast confirmation, same verification pipeline.
2. **Operator-controlled reconciliation (D8):** a read-only-then-transactional command (CLI script or admin-only endpoint invoked manually — no scheduler, no paid cron) that scans open intents past a threshold, calls `fetchCharge`, and runs the identical step-7 logic. This is the recovery path for missed webhooks and the *primary* path for poll-only providers.
3. **Optional lightweight poll** while a user has the QR screen open (client asks server; server calls `fetchCharge` at a bounded rate) — convenience only, still verified server-side.

### 5.8 Audit actor model (D3)

Three distinct actor kinds, no fake humans:

| `actor_kind` | `actor_id` | Produced by |
| --- | --- | --- |
| `user` | UUID → `users` (FK, nullable) | Session-authenticated human actions (today's events, unchanged) |
| `system` | NULL | PONTE-internal automated actions (expiry bookkeeping, reconciliation runs — attributed to the command, not a person) |
| `provider` | NULL | Provider-originated events; the provider identity + provider event id live in the event payload/correlation fields |

Existing rows backfill as `user`. The append-only trigger is untouched. See §6 for the exact schema shape (pending approval, §10).

### 5.9 External-call transaction boundaries — Phase 3A.2 gate

**Status: IMPLEMENTED on the Phase 3A.2 PR** — the three-phase creation flow, the pre-transaction webhook fetch, a fault-injecting `fake` adapter and the transaction-boundary audit are in place and contract-tested (evidence: `docs/PHASE3A2_TRANSACTION_RELIABILITY.md`). Phase 3A.1 shipped two boundaries that would have been **blocking defects** against a real provider API; both are now fixed:

1. ~~Charge creation called the adapter from inside the database transaction~~ — `POST /invoices/:id/charges` now runs the §5.9 three-phase flow: no invoice lock and no transaction is held across `createCharge`.
2. ~~Webhook processing performed the authoritative re-fetch inside the transaction~~ — `fetchCharge` now runs BEFORE any transaction opens; an outage is a clean 503 with zero writes, and drift between fetch and commit surfaces as `reconciliation_required`, never as a silent wrong write.

**Implemented design (Phase 3A.2):**

1. **Durable intent-first charge creation (three short phases, no network inside any transaction):**
   - *Phase A (tx):* advisory idempotency lock → replay check → invoice lock + validation (Pending payment, no live intent — the live index now also covers `creating`/`creation_unknown`, so a concurrent duplicate cannot open a second charge) → `INSERT payment_intents` with status `'creating'`, NULL provider facts, and the persisted API `idempotency_key`; commit. The intent UUID is both our row identity and the **provider-side idempotency key**; no provider call.
   - *Phase B (no tx):* `adapter.createCharge({ intentId, ... })` outside every transaction and outside every row lock. Ambiguous outcomes (timeout/lost response) persist `'creation_unknown'` in a tiny follow-up transaction; definite rejections go terminal (`failed`) from EITHER pre-completion state — `creating` or a recovery's `creation_unknown` — and never from a completed intent (`provider_payment_id IS NULL` guard).
   - *Phase C (tx):* atomic completion behind a status guard (`creating|creation_unknown` + `provider_payment_id IS NULL`) persists `provider_payment_id`, QR payload, expiry and the `payment_intent.created` audit event; the idempotency response is stored race-tolerantly. A failure here leaves the intent `creating` — the provider charge is findable by the persisted key and a retry completes Phase C without a second charge. The intended expiry is the durable `planned_expires_at` column (migration 014), written by the Phase A INSERT from `clock_timestamp()` at the actual insertion instant — not the transaction-start `now()` behind `created_at` — so every retry of one logical charge sends byte-identical provider creation parameters. If the recovery consult had already read an authoritative charge (paid, refunded, disputed), Phase C persists first and then applies that observation through the SAME pipeline the webhook uses — correlation (D5) → **D6 adjustment synchronisation first** (`payment_adjustments` rows with an explicit migration-013 recovery observation identity `recovery:<intent>:<state-hash>`, provider-attributed `payment_events` mirrors, invoice lock) → classification/funding switch (D5 funds-available, D4/D6 guards) — so recovery can never fund past an unresolved refund/dispute, can never bypass the routing guard's ledger, and can never produce a duplicate payment or activity event; the payment also never stays pending merely because the notification arrived too early.
   - *Duplicate/concurrent requests:* same API idempotency key → the request finds its OWN intent (`idempotency_key` unique per business) and runs recovery (consult → complete) instead of 409-ing or recharging; a different key hits `LIVE_INTENT_EXISTS` (the loser never reaches Phase B, so no orphan provider charge exists to reverse); same-key races converge on one provider charge via adapter-side idempotency and one audit event via the Phase C guard.
   - *Uncertain outcomes are never blind-retried:* recovery consults `findChargeByIdempotencyKey` FIRST and only re-creates when the provider confirms the key is unknown; a consult outage keeps `creation_unknown` and returns retryable 503.
2. **Two-phase webhook processing (no network inside the transaction):**
   - *Phase 1 (no tx):* gates → bounded body read → signature verify → parse → **`fetchCharge` before any transaction opens**. An outage is a clean 503 with zero writes (no claim to roll back); an unknown charge is recorded as reconciliation in a tiny claim transaction.
   - *Phase 2 (one short tx):* inbox claim → intent lock → correlation → adjustment sync → classification → outcome → commit. The claim still serialises duplicate deliveries; the facts are at most one fetch old, and drift between fetch and commit is bounded by the intent lock — a conflict surfaces as `reconciliation_required` (sticky, D8), never as a silent wrong write. A delivery that cannot yet correlate (Phase C has not persisted `provider_payment_id`) is claimed **`deferred`** (migration 012): the route answers that committed claim with a **retryable HTTP 503** (never a 200 — a 200 would tell the provider delivery succeeded and it may never retry), the provider's genuine retry with the SAME event id may re-claim it once the intent completes, after which it funds exactly once — and an authenticated, tenant-scoped **operator recovery endpoint** (D8: `GET`/`POST /api/v1/payments/webhooks/deferred`, session + non-viewer + same-origin only) reprocesses deferred events from the persisted verified payload when provider retries cannot be relied on. `processed`/`ignored`/`reconciliation_required` stay terminal no-ops (later attempts → `409 EVENT_NOT_DEFERRED`), so amount/reference mismatches are never auto-retried into funding.
3. **Boundary audit:** every server transaction runs inside an `AsyncLocalStorage` scope (`src/server/tx-boundary.ts`), and every adapter external-call entry asserts that scope is outside any transaction — a regression fails tests with `TX_BOUNDARY_VIOLATION` instead of silently holding row locks across a network round-trip. The contract suite records the transaction depth of every observed call and asserts it is zero.

**Independent-review corrections (same PR):** seven review findings were fixed with regression tests — (1) same-event-ID recovery via the durable `deferred` inbox state (critical: `ON CONFLICT DO NOTHING` had made genuine provider retries of an early delivery permanent duplicates); (2) definite rejection during recovery moves `creation_unknown` → `failed` (the old clause matched only `creating`); (3) an authoritative `paid` charge read during recovery is applied through the validated funding path instead of being overwritten with `pending`; (4) creation retries reuse a durable expiry so one logical charge always sends identical provider parameters; (5) a committed `deferred` claim is answered with retryable **HTTP 503** (never 200) plus an authenticated D8 **operator recovery endpoint**, because provider retry guarantees are unknown until D1; (6) charge recovery runs the **D6 adjustment synchronisation** (`applyAuthoritativeObservation` = sync → classify, with migration-013 recovery observation identities) so refunds/disputes observed during recovery can never bypass the ledger or the routing guard; (7) `planned_expires_at` (migration 014) derives the expiry from `clock_timestamp()` at the actual Phase A insertion, not the transaction-start `created_at`. Evidence: `docs/PHASE3A2_TRANSACTION_RELIABILITY.md` §1.5–§1.6.

**Final tenant-isolation and provider-contract review (same PR, five further corrections):** (1) operator recovery is now tenant-isolated as a PROCESSING-TRANSACTION invariant — no completed Phase C association fails closed 404 before any provider read, recovery carries `expectedBusinessId` into the shared pipeline, and the LOCKED intent's business is re-checked before correlation/adjustment/funding (a throw rolls the deferred re-claim back, so the inbox outcome never changes on a missing/mismatched association; the public webhook path is unchanged); (2) the operator recovery body is **stream-bounded to 16 KiB** (declared Content-Length rejected up front, oversized streams cancelled mid-read, malformed JSON → 400 — no transaction, no provider call for rejected requests); (3) the inbox persists the **adapter-normalized `provider_payment_id`** (migration 015, trigger-immutable, backfilled) so discovery and recovery never reparse raw payload JSON with provider-specific field names — proven end-to-end with a nested raw payload carrying no top-level identity fields; (4) authoritative correlation requires `charge.providerPaymentId` to equal BOTH the expected identity and the locked intent's persisted `provider_payment_id` on the webhook path and Phase C recovery — any mismatch fails closed to `reconciliation_required` (no funding, no adjustment association, no duplicate payment); (5) adjustment guard ordering uses the actual insert instant (`payment_adjustments.created_at` default → `clock_timestamp()`, migration 016) — a delayed transaction can no longer be ordered before a later inserter. **Provider-issued observation timestamps/versions do not exist on the adapter interface (`AuthoritativeRefund`/`AuthoritativeDispute` carry none)** — provider-ordered observations remain a MANDATORY provider-sandbox and production-readiness gate; no production ordering claim is made without it. Evidence: `docs/PHASE3A2_TRANSACTION_RELIABILITY.md` §1.7.

**Gate:** the §5.9 code precondition for Phase 3A.2 real-provider work is **satisfied on this PR** (implemented, fault-injection tested, audited). `resolvePixAdapter()` still fails closed for every non-`fake` adapter until provider selection (D1/P6) is resolved and a real adapter is separately reviewed; no real adapter, credential or network payment operation exists here.

---

## 6. Database migration implications

**Status:** `010_payment_provider_sandbox.sql` was **merged to `main` in PR #50** (merge commit `e93f98a`, post-merge CI green); the Phase 3A.2 PR adds `011_intent_creation_lifecycle.sql`, `012_deferred_webhook_outcome.sql`, `013_adjustment_observation_identity.sql`, `014_planned_intent_expiry.sql`, `015_webhook_provider_payment_id.sql` and `016_adjustment_observation_ordering.sql` (all unmerged, forward-only). All are versioned, non-destructive, runner-compatible, explicit grants. They have been applied only to disposable local/CI databases — **the shared Aiven and production databases have NOT been migrated** (this repository contains no record of any shared-DB application, and no production migration happens without the §8 blockers clearing). The items below describe the migrations as actually implemented (earlier draft shapes that drifted — e.g. `refunded_minor`/`disputed` columns — are corrected here; money state lives in `payment_intents.status` plus the adjustment ledger).

1. **`payment_intents` (new, provider-neutral — D10):**
   `id uuid PK`, `business_id`, `invoice_id`, `provider text`, `provider_payment_id text`,
   `amount_minor bigint CHECK > 0`, `funding_currency text CHECK (='BRL')`,
   `status text CHECK IN ('pending','funds_pending','paid','expired','failed','cancelled','refunded','partially_refunded','disputed','reconciliation_required')`,
   `provider_status text` (raw vocabulary for audit),
   `qr_payload text`, `provider_expires_at timestamptz`, `paid_at timestamptz`,
   `created_at/updated_at` (DB-maintained trigger pattern),
   `UNIQUE(provider, provider_payment_id)`,
   `UNIQUE(provider, business_id, invoice_id, id)` — FK target that binds provider + tenant + invoice + intent identity for `payment_adjustments`,
   `UNIQUE(business_id, invoice_id) WHERE status IN ('pending','funds_pending','paid')` — partial unique index: at most one *live-or-funding* intent per invoice; expired/failed/cancelled intents drop out so **D4 replacement intents** work,
   composite FK `(business_id, invoice_id) → invoices`.
   **Phase 3A.2 additions (migration 011):** `provider_payment_id` and `qr_payload` become nullable so intent-first creation can persist the row *before* any provider call; the status CHECK gains `'creating'` and `'creation_unknown'`; the live-intent index now also covers both creation states (in-flight creation blocks a replacement; terminal states still drop out for D4); `idempotency_key text` persists the API idempotency key with `UNIQUE (business_id, idempotency_key) WHERE NOT NULL` so a duplicate request collapses onto its own logical intent. **(Migration 014):** `planned_expires_at timestamptz` persists the intended provider expiry from `clock_timestamp()` at the actual INSERT (the `created_at` `now()` semantics are untouched); not app-updatable.

2. **`provider_webhook_events` (new, provider-neutral — D10):**
   `provider text`, `event_id text`, `event_type text`, `payload jsonb`, `received_at`, `processed_at timestamptz NULL`, `outcome text`,
   `PRIMARY KEY (provider, event_id)`, append-only trigger (same pattern as `payment_events`).
   **Phase 3A.2 addition (migration 012):** the `outcome` CHECK widens to include the recoverable `'deferred'` state (temporarily-uncorrelatable deliveries stay re-claimable by the same event id; `processed`/`ignored`/`reconciliation_required` remain terminal). Forward-only: one CHECK constraint, no row rewrites, no grant/index/trigger change.

**Phase 3A.2 addition (migration 013, `payment_adjustments`):** `provider_event_id` becomes nullable (the webhook-event FK is unchanged and still enforced when set) and a new `provider_observation_id text` carries explicit recovery-observation identities (`recovery:<intent>:<state-hash>`) — never fabricated event ids; a CHECK enforces exactly one identity and `UNIQUE NULLS NOT DISTINCT (provider, provider_reference, kind, provider_event_id, provider_observation_id)` preserves at-most-once replay per observation (equivalent to the previous unique key for event-sourced rows).

3. **`payment_events` actor model (D3) — approved as option (a) (P2) and implemented:**
   `actor_kind text NOT NULL DEFAULT 'user' CHECK (actor_kind IN ('user','system','provider'))`;
   `actor_id` **nullable** with the conditional constraint `event_actor_combination_valid`:
   `(actor_kind='user' AND actor_id IS NOT NULL AND actor_ref IS NULL)
    OR (actor_kind='system' AND actor_id IS NULL AND actor_ref IS NOT NULL AND actor_ref LIKE 'system:%')
    OR (actor_kind='provider' AND actor_id IS NULL AND actor_ref IS NOT NULL AND actor_ref LIKE 'provider:%')`;
   the existing FK to `users` stays (satisfied whenever non-null); existing rows default to `user`. The append-only trigger and all immutability tests are unchanged.

4. **`payments` — widen, don't rewrite (as implemented):**
   `provider` CHECK → `IN ('simulation','fake')` (whitelist grows only by reviewed migration alongside `payment_intents`);
   add `UNIQUE (business_id, invoice_id, id)` — the FK target for `payment_adjustments.payment_id`;
   `status` stays `CHECK (='Confirmed')` and no money-state columns are added here: refund/dispute state lives in the adjustment ledger (the original draft's `Refunded`/`PartiallyRefunded`/`Disputed` statuses and `refunded_minor`/`disputed` columns were **not** implemented; `invoices.status` is never reversed either).
   Existing `simulation` rows untouched.

5. **Refund/dispute layer (D6) — the dedicated `payment_adjustments` table (P3), as implemented:**
   `id uuid PK`, `business_id`, `invoice_id`, `intent_id`, `payment_id` (nullable — legal before funding),
   `provider`, `kind CHECK IN ('refund','dispute')`, status paired with kind
   (`pending|completed|failed` / `open|resolved`), `amount_minor`, `provider_reference`
   (the adjustment's OWN refund/dispute id), `provider_event_id`, `created_at`;
   `UNIQUE (provider, provider_reference, kind, provider_event_id)` replay guard;
   append-only trigger; **composite foreign keys binding every reference to its exact context:**
   - `(business_id, invoice_id) → invoices(business_id, id)`
   - `(provider, business_id, invoice_id, intent_id) → payment_intents(provider, business_id, invoice_id, id)`
   - `(business_id, invoice_id, payment_id) → payments(business_id, invoice_id, id)` (skipped while `payment_id IS NULL`)
   - `(provider, provider_event_id) → provider_webhook_events(provider, event_id)`

   The Routing guard (§5.6) reads this table; each inserted row is mirrored transactionally into `payment_events` with a provider actor for the activity history.

6. **Grants** — app identity: `INSERT/SELECT` on new tables; `UPDATE` only on `payment_intents` status columns and `provider_webhook_events.processed_at/outcome`; **no UPDATE/DELETE** on either event store. Follows the column-level least-privilege pattern of migration 007. **[design]**

7. **Explicitly *not* changed:** `invoices.status` CHECK/state machine (reuse `Pending payment → Funded`), `idempotency`, `rate_limits`, quote/settlement simulation constraints, event immutability, snapshot-consistency CHECK. Simulation keeps working with zero schema friction (D7). **[design]**

8. **TS model:** `Payment.simulated` becomes provenance (`simulated: boolean` or `provider` field); API keeps stamping `simulated: true` for `provider='simulation'` rows; settlement responses unchanged. **[design]**

---

## 7. Sandbox acceptance criteria

### Phase 3A.1 — seam + schema, zero network (runs before any provider exists)

- Migration applies twice idempotently on a disposable local DB; `test:migrations` green; full `test:backend`, lint, typecheck, build, Playwright green.
- `fake` adapter implements the §5.1 interface; contract-test suite exercises every §5.5 invariant against it (forged webhook, tampered amount, funds_pending, unknown status, duplicate delivery, expired→replacement intent, refund→routing block).
- **D7 proof:** in `simulation` mode every existing test passes unchanged; in `sandbox` mode `POST /invoices/:id/payments` returns 409 for *all* invoices and the UI control is disabled (Playwright assertion).
- **D3 proof:** provider/system events persist with correct `actor_kind`; no row is inserted into `users` by any webhook path; immutability trigger still rejects UPDATE/DELETE.
- **D4 proof:** expired intent → invoice still `Pending payment`, replacement intent insert succeeds.
- **D6 proof:** refund/dispute recorded; `Funded → Routing` rejected with `FUNDS_UNAVAILABLE` while open; no invoice state change; `transaction_hash` remains NULL.

### Phase 3A.2 — first provider sandbox (only after D1 selection + your sandbox account)

**Precondition:** the §5.9 transaction-boundary design (durable intent-first creation, provider-side idempotency, pre-transaction webhook fetch) is implemented and fault-injection tested — no provider API call inside a database transaction. **Code status: satisfied on the Phase 3A.2 PR** (see `docs/PHASE3A2_TRANSACTION_RELIABILITY.md`); the remaining preconditions are D1 provider selection, a provider sandbox account and the §8 blockers.

End-to-end, recorded as evidence in a Phase 3A.2 doc, with request-id/event-id logs from the provider panel:

1. Invoice → `Pending payment` → real sandbox charge + QR rendered.
2. Provider-side payment simulation → webhook (or poll run for poll-only providers) → **exactly one** `Funded`.
3. Duplicate provider resend → no-op; forged token/signature → 401, zero rows.
4. Amount/reference tamper injection → `reconciliation_required`, no state change.
5. Funds-not-available state observed → no funding until funds-available (D5).
6. Expiry → intent expired, invoice `Pending payment`, replacement works (D4).
7. Refund/dispute event → recorded, routing blocked, invoice unchanged (D6).
8. Provider-down window → operator reconciliation run recovers the missed event (D8).
9. Poll-only provider variant: confirmation achieved via operator reconciliation alone, webhooks absent.

Real-sandbox suites stay manual/opt-in; the stubbed equivalents run in CI.

---

## 8. Production blockers

All unresolved; none may be bypassed by sandbox success.

1. **Provider eligibility (D1, D2):** answers to §3 needed; then your explicit provider selection approval. No Brazilian incorporation solely for this hackathon; no borrowed identity.
2. **Operating entity & compliance:** the eventual entity's KYB/KYC package, Brazilian tax/residency posture (or a legitimate non-resident/CNR structure), IOF and Res. 561/521 treatment, AML screening — legal/accounting review, not engineering.
3. **Regulatory lane for collection:** whether PONTE collects directly (needs the provider account) or through an eFX/acquiring partner (different architecture — a separate feasibility study).
4. **Deployment approval:** any hosted webhook endpoint requires an approved Render/deployment change and secret-manager provisioning — explicitly out of scope until separately approved.
5. **Security review** of the webhook surface, secrets handling, and least-privilege grants before any production credential exists.
6. **D5/D6 provider status tables:** the concrete `classifyStatus` mappings for the selected provider, approved at selection time.
7. **D9:** USDG/FX leg deferred — separate Pix-collection-architecture and legal/partner assessment first.
8. **No production credential** may exist in any environment before blockers 1–5 clear.

---

## 9. Verified / assumed / blocked — summary

**Verified [V]:** all repository facts in §1; Mercado Pago's residency clause (1.1.1.3) and CPF/CNPJ requirement from official terms/help; MP HMAC webhook scheme; Woovi's international no-CNPJ registration category, US EIN flow, Conta Virtual CNPJ activation requirements, eFX product scope and requirements (CNPJ listed, poll-only, "webhooks not available yet", Res. 561 limits, pricing) from official docs/PR, RSA webhook signature; Asaas account requirements (CPF/CNPJ, docs, selfie), sandbox mechanics incl. payment-confirm endpoint, static-token webhooks, CNPJ-only subaccounts, no IBAN/SWIFT; BCB Resolutions 561/521 effects.

**Assumed [A]:** that MP's third-party-described sandbox Pix flows exist as described (official pages emphasize cards + notification simulator); that Woovi's international path will accept a Nigerian entity pending **W1**; that tunnel-based local webhook exposure remains acceptable for sandbox testing.

**Blocked [B]:** eligibility answers from all three providers (§3); live sandbox execution (needs your account; no credential requested here); production deployment of any kind; the eventual provider choice (D1); eFX sandbox existence; Cross Border Pix API surface; USDG/FX partner choice (D9).

**Current implementation status:** Phase 3A.1 is **merged to `main` via PR #50** (merge commit `e93f98a`; migration 010 with the composite tenant-integrity foreign keys, the mode gate, `fake` adapter, signed webhook pipeline, charge creation, fail-closed client gate, adjustment ledger + inbox, and the contract/Playwright suites — **P1, P2, P3, P5 and P7 approved and implemented**). The Phase 3A.2 PR (this branch) adds the §5.9 transaction-boundary implementation: migrations 011–016, durable intent-first three-phase charge creation, the pre-transaction webhook fetch (with the recoverable `deferred` inbox state, retryable 503 responses, the stream-bounded authenticated D8 operator recovery endpoint and the processing-transaction tenant invariant), recovery-time D6 adjustment synchronisation with explicit observation identities, the adapter-normalized inbox identity (migration 015), authoritative provider-payment-id correlation, `clock_timestamp()` adjustment-observation ordering (migration 016), deterministic fault injection in the `fake` adapter, the transaction-boundary audit, the seven independent-review corrections and the five final tenant-isolation/provider-contract review corrections (see `docs/PHASE3A2_TRANSACTION_RELIABILITY.md` §1.5–§1.7). Migrations have been applied only to disposable local/CI databases — **the shared Aiven and production databases have NOT been migrated**. Still unresolved: **provider selection (D1) and provider eligibility (§3 answers)**; the **real provider sandbox run (§7 Phase 3A.2 criteria)** and the **USDG/FX integration (D9)** remain outstanding, gated as documented (§7 criteria, §8 blockers).

**Not done, by instruction:** no real provider adapter, no provider credential created or requested, no network payment operations, no Aiven or Render contact or mutation, no production migration, no unrelated PR touched (PRs #45, #13 and #15 untouched; PR #50 was merged to `main` by maintainer approval before this phase), no security control removed, simulation behavior untouched.

---

## 10. Decisions still requiring your approval

**D1–D10 are recorded as decided — they are not on this list.** Status of the Phase 3A decision package (Phase 3A.1 merged to `main` in PR #50; Phase 3A.2 transaction reliability is on the current PR branch, **unmerged**):

| # | Decision | Status |
| --- | --- | --- |
| **P1** | **Start Phase 3A.1 implementation** (migration 010 + provider-neutral tables + adapter seam + `fake` adapter + contract tests + mode switch). | **APPROVED, IMPLEMENTED and MERGED** to `main` via PR #50 (migration 010; shared/production databases not migrated). |
| **P2** | **Schema shape for D3's actor model:** (a) `actor_kind` CHECK column + nullable `actor_id` with a conditional constraint, or (b) a separate `principals` table. | **APPROVED as (a) and IMPLEMENTED** (010 §2; contract-tested; merged in PR #50). |
| **P3** | **Refund/dispute storage shape for D6:** columns on `payments`/`payment_intents` vs. a dedicated `payment_adjustments` table. | **APPROVED as the dedicated `payment_adjustments` ledger and IMPLEMENTED** (010 §5, with composite tenant-integrity FKs, append-only trigger, inbox replay guard, provider-attributed activity mirror; merged in PR #50). |
| **P4** | **Send the §3 open-question package** to Woovi (priority), Asaas, and optionally Mercado Pago — you send it; confirm recipients/edits first. | **OPEN** — no contact has been made. |
| **P5** | **Approve the §7 sandbox acceptance criteria** as the gate for Phase 3A.2. | **APPROVED and in force** (Phase 3A.1 executed against them; the §5.9 transaction-boundary precondition is now implemented and fault-injection tested on the current PR; the real-provider sandbox run stays gated on P6/D1). |
| **P6** | **Provider selection itself** — remains open by D1; when eligibility answers arrive, the chosen provider **and** its D5 `classifyStatus` mapping table come back for explicit approval before any provider adapter is written. | **OPEN** — provider selection and provider eligibility are unresolved. |
| **P7** | **Webhook route/table naming** (cosmetic): `/api/webhooks/pix/[provider]`, `payment_intents`, `provider_webhook_events`. | **APPROVED as proposed and IMPLEMENTED** (merged in PR #50). |

**Outstanding work items (not decision rows):** the **real provider sandbox run (§7 Phase 3A.2 criteria)** — gated on P6/D1 eligibility (the §5.9 code gate itself is now satisfied on the current PR) — and the **USDG/FX integration (D9)**, both remain outstanding. No real provider adapter, credential, or network payment operation exists in this PR.
