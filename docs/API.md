# PONTE API

Base: `/api/v1`. Node runtime; JSON; all `/api/v1` operations require a verified tenant context.

Scope of the current implementation:

- **Simulation mode (the default):** the original simulated flow — simulated invoice funding (`POST /invoices/:id/payments`), quotes and settlement demo records. No external payment occurs.
- **Sandbox mode:** a server-gated payment pipeline that runs through the deterministic **`fake` adapter only** — a local test double, not a real payment service and not a real Pix provider. It implements charge creation (`POST /invoices/:id/charges`), the signed webhook route below, and operator recovery of deferred webhook events.
- **Public webhook route:** `POST /api/webhooks/pix/[provider]` lives **outside** `/api/v1` (no session authentication; adapter-signature authentication instead) and currently serves only the registered `fake` adapter, only in sandbox mode.
- **Real PSP integration does NOT exist yet.** No Asaas, Woovi or Mercado Pago adapter is implemented; adapter resolution fails closed for any non-`fake` provider and the `fake` adapter itself is refused when `NODE_ENV=production`. Nothing here is a real Pix payment service.
- **No customer funds move through this implementation.** Nothing initiates or settles real Pix payments; USDG "settlement" remains a demonstration state (see Units and receipts); wallet signing and blockchain settlement are not connected; QR-screen polling does not exist.

Provider selection and the real-provider sandbox acceptance run remain open — see `docs/PHASE3A_PIX_PROVIDER_READINESS.md`.

## Authorization

Production uses Auth.js GitHub OAuth at `/api/auth/[...nextauth]`; the verified GitHub **numeric account ID** is mapped through the immutable `external_identities` table to an internal user. Email and display name are not identity/authorization inputs. Every API request then reads an active PostgreSQL membership before selecting either the configured private business or, only when explicitly enabled, the configured synthetic public-demo business. The browser cannot select a user, business, or role. OAuth session data is not an authorization grant by itself.

Active admin/operator: read and write. Active viewer: read only. Missing/incorrect credentials: 401. Missing/disabled membership or unauthorized role: 403. Other tenant's invoice: 404, including nested resources. Production configuration missing/invalid: fixed 503 `AUTH_NOT_CONFIGURED`. Auth.js state/CSRF protections and strict same-origin redirect validation protect the OAuth flow; production cookies are Secure, HttpOnly, and SameSite=Lax.

Local development remains separate: set up `.env.local`/seed per README, then log in at `/dev-login`. Browser uses a HttpOnly SameSite=Strict cookie. Local CLI clients may send `Authorization: Bearer <your local PONTE_DEV_TOKEN>`. Never put tokens into URLs, repository files, client bundles or documentation examples with real values. Tenant/user IDs are server configuration in local mode, not request-controlled fields. `/dev-login` and all local tokens are disabled in a production runtime.

Every mutation requires `Content-Type: application/json` and an **`Idempotency-Key`** of 8–128 letters/digits/underscore/hyphen. Generate a fresh UUID for each intended operation and **reuse that same key and exact body when retrying** a lost response. Same tenant+key+method/path/body returns the original committed response; changed request under the same key returns 409. Keys are not currently automatically expired. A missing or malformed key on a mutation that requires one is 422 `VALIDATION_ERROR`. HTTP and durable domain correlation IDs are separate.

**Exception:** `POST /api/v1/payments/webhooks/deferred` does **not** take an `Idempotency-Key` header at all. Its replay protection is the persisted `(provider, event_id)` inbox identity plus the atomic, identity-consistent deferred re-claim; a repeated attempt after success is a clean 409 (see Deferred webhook recovery).

## Envelopes and codes

Success: `{ "data": ..., "requestId": "uuid" }`. Lists put the array directly in `data`.

Error: `{ "error": { "code": "INVALID_TRANSITION" }, "requestId": "uuid" }`. No SQL text, stack, credentials or invoice existence outside the tenant is returned. Responses are `Cache-Control: no-store`.

- 200: read, update, transition, successful replay of those operations; deferred-webhook recovery success; webhook outcomes (`processed`, `duplicate`, `ignored`, `reconciliation_required`).
- 201: create invoice, quote, simulated payment **or charge** (including its replay).
- 400 `INVALID_JSON`; the webhook route additionally returns `INVALID_WEBHOOK_EVENT` (authenticated but malformed webhook payload).
- 401 `UNAUTHENTICATED`; the webhook route additionally returns `WEBHOOK_SIGNATURE_INVALID` (missing/mismatched/expired signature — zero writes).
- 403 `FORBIDDEN` / `ORIGIN_REJECTED` (`FORBIDDEN` includes a viewer attempting `POST /payments/webhooks/deferred`).
- 404 `NOT_FOUND`; 405 for unsupported methods. (`NOT_FOUND` also covers an unregistered provider path segment on the webhook route.)
- 409: `DUPLICATE_REFERENCE`, `IDEMPOTENCY_CONFLICT`, `INVALID_TRANSITION`, `INVOICE_LOCKED`, `ROUTE_LOCKED`, `QUOTE_EXPIRED_OR_MISSING`, `CHARGES_DISABLED` (charge creation outside sandbox mode), `LIVE_INTENT_EXISTS` (invoice already has a live intent), `SIMULATION_DISABLED` (sandbox mode rejects simulated funding), `PAYMENTS_OFF` (`off` mode rejects simulated funding), `WEBHOOKS_DISABLED` (webhook route or deferred-recovery POST while mode is not `sandbox`), `EVENT_NOT_DEFERRED` (deferred recovery targeted at a terminal inbox row).
- 413 `BODY_TOO_LARGE` (16 KiB maximum JSON stream on `/api/v1`; 64 KiB cumulative streaming limit on the webhook route); 415 `UNSUPPORTED_MEDIA_TYPE` for non-JSON mutations.
- 422 `VALIDATION_ERROR`, `INVALID_DUE_DATE`, `QUOTE_AND_ROUTE_REQUIRED` (`VALIDATION_ERROR` also covers a missing/malformed `Idempotency-Key`, strict-body violations such as non-empty charge bodies, and malformed deferred-recovery fields).
- 429 `RATE_LIMITED`, with `Retry-After: 60`; 120 authenticated requests per tenant/user per fixed DB minute.
- 502 `PROVIDER_REJECTED`: the configured adapter definitively refused charge creation (including a replay of an already-failed intent — retry those with a NEW `Idempotency-Key`).
- 503 `AUTH_NOT_CONFIGURED`: local development auth is off/unconfigured, or production GitHub OAuth configuration is absent, malformed, or contradictory.
- 503 `PAYMENTS_MODE_INVALID`: `PONTE_PAYMENTS_MODE` is set to an unrecognised value — fails closed, no fallback mode.
- 503 `PROVIDER_NOT_CONFIGURED`: no adapter configured, an unknown/non-`fake` `PONTE_PIX_PROVIDER`, missing/short fake-webhook secret, or `fake` under `NODE_ENV=production`.
- 503 `PROVIDER_UNAVAILABLE`: the adapter could not answer (ambiguous create outcome or recovery-consult outage) — retryable with the same `Idempotency-Key`; zero writes on the webhook path.
- 503 `WEBHOOK_DEFERRED` (webhook route only, with `Retry-After: 1`): the delivery was durably claimed `deferred`; redeliver the same event id later or use deferred recovery.
- 500 `INTERNAL_ERROR`: unexpected server failure; use requestId for server-side investigation.

JSON bodies are strict; unknown fields (including caller-supplied status, receipt, amount outputs, tenant, simulated=false) are rejected. UUID path IDs and bounded fields are parsed by Zod. Native unsupported-method responses come from Next.js and may not use the JSON envelope.

## Resources

| Method/path                                           | Input                                                                             | Result                                                                                                 |
| ----------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| GET `/activity?limit=50&offset=0&type=invoice.Funded` | limit 1–100, offset 0–100000, optional exact event type                           | Business-wide tenant-scoped event history, newest first                                                |
| POST `/invoices`                                      | Invoice fields below                                                              | Draft invoice                                                                                          |
| GET `/invoices?limit=100&offset=0&status=Funded`      | limit 1–100, offset 0–100000, optional exact canonical status                     | Tenant invoices, created descending then UUID; next offset is offset+limit; a shorter page is the end  |
| GET `/invoices/:id`                                   | UUID                                                                              | Persisted invoice snapshot                                                                             |
| PATCH `/invoices/:id`                                 | Full invoice fields below                                                         | Updated Draft only; not partial merge                                                                  |
| POST `/invoices/:id/transitions`                      | `{ "status": "Pending payment" }`, or authorized next state; routing inputs below | Updated invoice                                                                                        |
| POST `/invoices/:id/payments`                         | `{}`                                                                              | Confirm simulated funding, equivalent to transition to Funded; Pending payment only (409 in sandbox/off modes) |
| POST `/invoices/:id/charges`                          | `{}` (strict empty object) + `Idempotency-Key`                                    | Sandbox only: durable payment intent + adapter charge (201); see Charge creation                       |
| GET `/invoices/:id/payments`                          | —                                                                                 | Array, zero/one simulated provider record                                                              |
| GET `/invoices/:id/payments/:paymentId`               | UUID                                                                              | Same-tenant, same-invoice payment record                                                               |
| POST `/invoices/:id/quotes`                           | `{}`                                                                              | Persisted server quote; Pending payment/Funded only                                                    |
| GET `/invoices/:id/quotes`                            | —                                                                                 | Quote history including source/expiry/candidate snapshot                                               |
| GET `/invoices/:id/quotes/:quoteId`                   | UUID                                                                              | Same-tenant, same-invoice quote record                                                                 |
| GET `/invoices/:id/settlements`                       | —                                                                                 | Array, zero/one locked settlement record with server-owned `simulated: true`                           |
| GET `/invoices/:id/activity`                          | —                                                                                 | Append-only correlated event history                                                                   |
| GET `/invoices/:id/evidence`                          | —                                                                                 | Read-only public commitment and exact persisted outbox state; never private evidence/envelope material |
| GET `/payments/mode`                                  | —                                                                                 | Current payment mode: `simulation` (default), `sandbox` or `off`                                       |
| GET `/payments/webhooks/deferred`                     | —                                                                                 | Tenant-scoped list of recoverable `deferred` webhook events                                            |
| POST `/payments/webhooks/deferred`                    | `{ "provider": "fake", "eventId": "…" }`, no `Idempotency-Key`                    | Operator/admin reprocessing of one deferred event; viewers 403                                         |

Invoice-scoped history endpoints return that invoice's complete history in this foundation. Pagination applies to the top-level invoice collection and business-wide activity; a production history-retention/cursor strategy remains a scaling gate. Same-timestamp event ordering is not a sequence-number guarantee.

### Payment modes

`GET /api/v1/payments/mode` — any authenticated tenant context (read-only; no `Idempotency-Key`, no mode gate of its own). Normal envelope:

```json
{ "data": { "mode": "simulation" }, "requestId": "uuid" }
```

- `simulation` — **default** when `PONTE_PAYMENTS_MODE` is unset: the simulated funding endpoint (`POST /invoices/:id/payments`) is active; charge creation and the webhook route are disabled.
- `sandbox` — enables the configured **`fake` adapter** (a deterministic local test double, not a real provider): charge creation, the signed webhook route and deferred-recovery POST become available; the simulated funding endpoint is rejected with 409 `SIMULATION_DISABLED`.
- `off` — payment writes are disabled: simulated funding is rejected with 409 `PAYMENTS_OFF`; charges and webhooks are disabled.
- An unrecognised `PONTE_PAYMENTS_MODE` value fails closed: 503 `PAYMENTS_MODE_INVALID` (never a silent fallback).

Errors: 401 `UNAUTHENTICATED`; 503 `PAYMENTS_MODE_INVALID`.

### Charge creation

`POST /api/v1/invoices/:id/charges` — creates a durable payment intent and a charge through the configured adapter. **Sandbox mode only** (409 `CHARGES_DISABLED` otherwise).

Authorization and transport:

- Active `admin` or `operator`; **viewer → 403 `FORBIDDEN`**.
- Same-origin: when an `Origin` header is present it must match the request host, else 403 `ORIGIN_REJECTED`; non-browser Bearer clients without an `Origin` header pass.
- `Content-Type: application/json` (415 `UNSUPPORTED_MEDIA_TYPE` otherwise); the body is streamed with a **16 KiB bound** (413 `BODY_TOO_LARGE` on overflow — the stream is cancelled immediately); malformed JSON → 400 `INVALID_JSON`.
- `Idempotency-Key` required (8–128 `[\w-]+`; missing or malformed → 422 `VALIDATION_ERROR`). Retry with the **same key and exact body** to recover a lost response: the original committed response is replayed as 201. The same key with a changed body, or the same key for a different invoice → 409 `IDEMPOTENCY_CONFLICT`.
- Body: the **strict empty JSON object `{}`** — any field, including unknown ones, is 422 `VALIDATION_ERROR`.

Creation flow (three phases; the provider call never runs inside a database transaction or row lock):

1. **Phase A — durable intent first (transaction):** advisory idempotency lock → replay check → invoice lock. The invoice must be `Pending payment` (else 409 `INVALID_TRANSITION`). **One live intent per invoice**: a pre-check returns 409 `LIVE_INTENT_EXISTS`, and a partial unique index makes the same true under concurrency. The `payment_intents` row is inserted with status `creating`, NULL provider facts, the API idempotency key, and the durable planned expiry every retry re-sends. No provider call happens here.
2. **Phase B — adapter call (no transaction):** the **intent UUID is the provider-side idempotency key** (external reference `business:invoiceId` is secondary), so a retry can never create a second charge at the provider. Definite refusal → intent `failed`, response 502 `PROVIDER_REJECTED` (replaying a failed intent needs a NEW `Idempotency-Key`). Ambiguous outcome (timeout / lost response) → intent `creation_unknown`, response 503 `PROVIDER_UNAVAILABLE`; the next request with the same key consults the provider by idempotency key FIRST and only re-creates if the provider confirms the key is unknown — never a blind retry. A provider outage during that consult is also 503 `PROVIDER_UNAVAILABLE` with zero writes.
3. **Phase C — completion (transaction):** an atomic `creating`-guarded update persists `providerPaymentId`, `qrPayload`, `expiresAt` and the `payment_intent.created` audit event. A failure here leaves the intent `creating`; the retry completes Phase C against the same provider charge.

Adapter resolution: the **only currently resolvable adapter is `fake`** — a deterministic local test double with an in-memory charge registry, not a real payment service. It is refused when `NODE_ENV=production`, when the fake-webhook secret is missing or shorter than 32 characters, and for any other `PONTE_PIX_PROVIDER` value; all of these fail closed with 503 `PROVIDER_NOT_CONFIGURED`. **No Asaas, Woovi or Mercado Pago adapter exists.**

Response — HTTP **201** (including idempotent replay), normal envelope:

```json
{
  "data": {
    "id": "0f1e2d3c-4b5a-4968-8776-655443322110",
    "provider": "fake",
    "providerPaymentId": "fake_0f1e2d3c-4b5a-4968-8776-655443322110",
    "status": "pending",
    "qrPayload": "pix-fake://pay/fake_0f1e2d3c-4b5a-4968-8776-655443322110?amount=2500001&ref=illustrative-business%3Aillustrative-invoice",
    "expiresAt": "2026-12-06T17:30:00.000Z"
  },
  "requestId": "uuid"
}
```

- `id` — payment-intent UUID (also the provider-side idempotency key).
- `provider` — adapter id (`fake` today).
- `providerPaymentId` — adapter payment identity (`fake_<intent-uuid>` for the fake adapter).
- `status` — the persisted intent status (`pending` for a fresh charge; a recovery replay may return the already-applied authoritative state such as `paid`).
- `qrPayload` — adapter QR/pix payload string; the fake adapter returns an illustrative `pix-fake://…` string, **never a real BR Code**.
- `expiresAt` — ISO-8601 durable expiry (`planned_expires_at`).

Other errors: 401 `UNAUTHENTICATED`; 404 `NOT_FOUND` (missing or other-tenant invoice); 409 `CHARGES_DISABLED` / `IDEMPOTENCY_CONFLICT` / `INVALID_TRANSITION` / `LIVE_INTENT_EXISTS`; 413/415/422 as above; 429 `RATE_LIMITED`; 502 `PROVIDER_REJECTED`; 503 `PROVIDER_NOT_CONFIGURED` / `PROVIDER_UNAVAILABLE` / `PAYMENTS_MODE_INVALID`.

### Deferred webhook recovery

Operator-controlled recovery of webhook deliveries that were claimed **`deferred`** (claimed before the matching charge intent completed Phase C). Authenticated, tenant-scoped, operator-driven — there is no background scheduler and this endpoint is never unauthenticated.

`GET /api/v1/payments/webhooks/deferred` — lists **this business's** recoverable events. Any authenticated role (read-only, no mode gate, no `Idempotency-Key`). Response `data` is an array ordered by `receivedAt`, then `eventId`:

```json
{
  "data": [
    {
      "provider": "fake",
      "eventId": "7c9e6d5a-1b2f-4a3c-9d4e-5f6a7b8c9d0e",
      "eventType": "charge.paid",
      "receivedAt": "2026-12-06T16:00:00.000Z",
      "providerPaymentId": "fake_0f1e2d3c-4b5a-4968-8776-655443322110"
    }
  ],
  "requestId": "uuid"
}
```

Only rows with `outcome='deferred'` whose normalized `provider_payment_id` joins to a payment intent **of the requesting business** are returned (tenant isolation in the query itself).

`POST /api/v1/payments/webhooks/deferred` — reprocesses **one** deferred event through the normal verified pipeline (signature already captured at first receipt; the persisted identity is reused verbatim; the authoritative charge is re-fetched outside every transaction; invoice funding, when it happens, follows the same D5/D6 rules as the webhook route).

- Authorization: active `admin` or `operator`; **viewer → 403 `FORBIDDEN`** (checked first).
- Origin protection: when an `Origin` header is present it must match the request host (403 `ORIGIN_REJECTED` otherwise). Requests without an `Origin` header are accepted, including non-browser Bearer clients. `Content-Type: application/json` (415 `UNSUPPORTED_MEDIA_TYPE`), body streamed with a **16 KiB bound** (413 `BODY_TOO_LARGE` — the stream is cancelled immediately), malformed JSON → 400 `INVALID_JSON`.
- **No `Idempotency-Key` header is read or required.** Replay protection is the persisted `(provider, event_id)` inbox identity plus the atomic, identity-consistent deferred re-claim (`event_type` and `provider_payment_id` must match); a second attempt after the row reached a terminal outcome is 409 `EVENT_NOT_DEFERRED`.
- Body (strict JSON): `{ "provider": "fake", "eventId": "7c9e6d5a-1b2f-4a3c-9d4e-5f6a7b8c9d0e" }` — `provider` 1–64, `eventId` 1–200; missing, unknown or oversized fields → 422 `VALIDATION_ERROR`.
- Mode gate (same preauthorization as the webhook route): mode must be `sandbox`, else 409 `WEBHOOKS_DISABLED`; an unresolvable adapter → 503 `PROVIDER_NOT_CONFIGURED`.

Behavior and errors:

- Success → 200, normal envelope: `data` carries `outcome` (`processed` normally; `duplicate` on a lost race; `reconciliation_required` when authoritative facts conflict), plus `eventId` and `providerPaymentId`.
- 404 `NOT_FOUND` — unknown event, missing normalized identity, **no completed Phase-C association yet**, or the charge belongs to another business. All of these fail closed **before any provider read**; the inbox row stays `deferred`, nothing is correlated and nothing is funded.
- 409 `EVENT_NOT_DEFERRED` — the row is terminal (`processed`, `ignored` or `reconciliation_required`); terminal rows are never reprocessed.
- 409 `WEBHOOKS_DISABLED` — mode is not `sandbox`.
- Other transport errors: 401 `UNAUTHENTICATED`, 403, 413, 415, 422, 429 as usual.

### Public webhook route (outside /api/v1)

`POST /api/webhooks/pix/[provider]` — server-to-server delivery. **No browser session, no `Idempotency-Key`, no same-origin requirement**: the only authentication is the adapter's signature over the raw body. Today only `[provider] = fake` is servable (registered adapter + sandbox mode).

Request:

- `Content-Type: application/json`, plus `x-fake-signature` in the format `t=<unix-seconds>,v1=<64-hex-chars>`. `v1` is the lowercase hex **HMAC-SHA256** of the exact raw body prefixed with the timestamp — `HMAC_SHA256(secret, "${t}.${rawBody}")` — keyed by the server-side fake-webhook secret (≥32 characters; the secret value is never published). Timestamp `t` must be within **±300 seconds** of server time (else rejected); the comparison is constant-time.
- Top-level identity fields in the JSON body: `eventId` (1–256), `providerPaymentId` (1–256), `eventType` (1–128). Missing, malformed, wrongly typed or out-of-range required identity fields produce 400 `INVALID_WEBHOOK_EVENT`. Additional JSON properties are not rejected by the fake adapter and are not used as normalized event identity. Known fake event types: `charge.confirmed`, `charge.paid`, `charge.expired`, `charge.failed`, `charge.refunded`, `charge.dispute_opened`, `charge.dispute_resolved`, `ping`. An unknown `eventType` yields outcome `ignored` only after a successful authoritative charge lookup and correlation (see outcome semantics below); the invoice and intent business state remain unchanged.
- **64 KiB cumulative body limit while streaming** — crossing it cancels the stream → 413 `BODY_TOO_LARGE`; a present `Content-Length` above the limit is rejected early. No request-size or identity claim is trusted before the signature check.

Gates (fail closed, before the body is read):

- mode must be `sandbox`, else 409 `WEBHOOKS_DISABLED`;
- the path segment must be a registered adapter id, else 404 `NOT_FOUND`;
- adapter resolution must succeed → otherwise 503 `PROVIDER_NOT_CONFIGURED` (no adapter configured, unknown/non-`fake` `PONTE_PIX_PROVIDER`, missing/short secret, or `fake` under `NODE_ENV=production`). **No Asaas, Woovi or Mercado Pago adapter exists.**

Processing, in actual pipeline order: signature verified against the raw bytes (401 `WEBHOOK_SIGNATURE_INVALID` on any mismatch — zero writes) → JSON parse (400 `INVALID_WEBHOOK_EVENT`) → **authoritative `fetchCharge` before any database transaction** (provider outage → 503 `PROVIDER_UNAVAILABLE`, zero writes; an unknown charge is recorded as `reconciliation_required` in the inbox claim) → one short transaction: inbox claim (fresh insert or atomic identity-consistent re-claim of a `deferred` row; a lost claim → `duplicate`) → intent lock (charge exists but no completed Phase-C association yet → inbox `deferred`, answered as 503 `WEBHOOK_DEFERRED`) → **charge-to-intent correlation (amount/currency/reference AND provider payment id), which occurs BEFORE event-type classification** → event-type gate: an unknown `eventType` is recorded `ignored` only after a successful charge lookup and correlation → for known types, D6 adjustment sync → classification → funding only on a verified `paid` with funds available → outcome recorded → commit. On a correlation mismatch, the existing intent is marked `reconciliation_required` and the inbox records its terminal outcome; no invoice funding or payment is applied on that path. The tenant check and correlation happen **inside** that transaction.

Responses (normal envelope):

- 200 `data` with `outcome`:
  - `processed` — verified, correlated, applied (funding only when all D5 rules pass);
  - `duplicate` — this event id is already terminal, or its identity conflicts with a deferred row — no-op, nothing written for it;
  - `ignored` — unknown `eventType` for the adapter, reached only after a successful authoritative charge lookup and correlation: the inbox records the `ignored` outcome while invoice and intent business state remain unchanged;
  - `reconciliation_required` — authoritative facts conflict: an unknown charge is recorded as `reconciliation_required` in the inbox, and on a correlation mismatch the existing intent is marked `reconciliation_required` while the inbox records its terminal outcome. No invoice funding or payment is applied on this path; the outcome is sticky and never auto-retried into funding.
- 503 `{ "error": { "code": "WEBHOOK_DEFERRED" }, "requestId": "uuid" }` with **`Retry-After: 1`** — the claim was committed as `deferred` (no completed intent association yet), so a 200 is deliberately NOT returned. The provider should redeliver the **same** `eventId`, which the atomic deferred re-claim then processes once Phase C has completed; for providers that do not retry, operators use `POST /api/v1/payments/webhooks/deferred`.
- Errors: 400 `INVALID_WEBHOOK_EVENT`, 401 `WEBHOOK_SIGNATURE_INVALID`, 404 `NOT_FOUND`, 409 `WEBHOOKS_DISABLED`, 413 `BODY_TOO_LARGE`, 503 `PROVIDER_NOT_CONFIGURED` / `PROVIDER_UNAVAILABLE` / `WEBHOOK_DEFERRED`, 500 `INTERNAL_ERROR`.

### Invoice evidence status

`GET /invoices/:id/evidence` has the same active-tenant read boundary as `GET /invoices/:id`: active admin/operator and active viewer memberships may read their own business's invoice; a disabled/missing membership is 403 and another business's invoice is 404. It is read-only apart from the established authenticated rate-limit accounting. The response is `Cache-Control: no-store` and uses the normal `{ "data": ..., "requestId": ... }` envelope.

When no evidence exists, `data` is exactly the empty state:

```json
{
  "state": "missing",
  "invoiceId": "invoice-uuid",
  "evidence": null
}
```

When evidence exists, the deliberate public projection is:

```json
{
  "state": "persisted",
  "invoiceId": "invoice-uuid",
  "evidence": {
    "publicEvidenceId": "0x32-byte-hex",
    "evidenceKind": 1,
    "evidenceSchemaVersion": 1,
    "chainId": "421614",
    "registryAddress": "0x20-byte-hex",
    "sequence": "1",
    "previousPayloadHash": "0x32-byte-hex",
    "payloadHash": "0x32-byte-hex",
    "provenance": {
      "provider": "local-test-only",
      "category": "synthetic-local-test",
      "disclosure": "Synthetic local-test bytes were used. No real cloud KMS operation occurred."
    },
    "createdAt": "2026-11-19T00:00:00.000Z",
    "outboxSubmissionState": "pending"
  },
  "anchoring": { "verified": false, "status": "not_verified" }
}
```

`outboxSubmissionState` is the exact stored outbox value (`pending`, `submitted`, `confirmed`, `retryable`, `failed`, or `reconciliation_required`) or `null` if no outbox row exists. It is operational metadata, **not** an anchoring assertion. This phase persists neither an independently verified chain receipt nor a verified registry event, so the endpoint never returns a transaction hash, block number, confirmation, `submitted`, `confirmed`, or `anchored` product claim. It always reports `anchoring.verified: false` for persisted evidence.

`local-test-only` visibly identifies synthetic local bytes, not a real cloud KMS operation or Arbitrum result. `gcp-cloud-kms`/`aws-kms` disclosures identify recorded genuine-provider metadata only; they do not prove a provider RPC or registry anchoring. The API never returns ciphertext, wrapped DEKs, plaintext DEKs, nonce, authentication tag, AAD/wrapping context, private payload, salts, private preimages, key references, provider errors, or raw database errors. It performs no decryption.

### Invoice fields

```json
{
  "reference": "PNT-LOCAL-001",
  "supplier": "Illustrative supplier",
  "wallet": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "fundingMinor": "2500001",
  "due": "2027-12-20",
  "description": "Simulation only — never send funds"
}
```

`fundingMinor` is canonical positive **BRL cents**, string, range 100–1000000000 (R$1–R$10,000,000). No decimals, exponents, leading zeros, numeric JSON values or negative signs. Due is a valid ISO calendar date, today or later at creation/update (server UTC). Reference is 1–100 characters, supplier 2–200, description up to 2000; strings are trimmed where appropriate. Wallet is a syntactically valid 0x/40-hex illustrative address: no network ownership, checksum, token availability or recipient identity verification is implied.

Response includes `fundingMinor`, canonical `status`, UUID, precise database `createdAt`/`updatedAt` timestamps and server-created date, plus a persisted server-generated illustrative `quote` for display. `amount: 25000.01` and `payment.amount` remain backward-compatible **display-only** fields for approved visual components; they are never accepted as authority by the server. Funding currency is fixed BRL, illustrative settlement asset USDG. Actual token base units are unknown and not used.

Reference uniqueness is **case-insensitive within a tenant**. Different tenants may use the same reference. Draft edits do not affect funded or locked invoices.

## Full local lifecycle example

The following uses a shell variable `TOKEN` set privately to the generated development token. Replace `<id>`/`<quote-id>` using actual `data.id` values returned by the preceding calls. These are documentation placeholders, not real IDs. Use a new reference for a second intended invoice.

```sh
curl http://localhost:3000/api/v1/invoices \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: local-create-001' \
  --data '{"reference":"PNT-LOCAL-001","supplier":"Illustrative supplier","wallet":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","fundingMinor":"2500001","due":"2027-12-20","description":"Simulation only"}'
```

Then send authenticated POST requests with distinct idempotency keys to:

1. `/invoices/<id>/transitions`, body `{"status":"Pending payment"}`.
2. `/invoices/<id>/payments`, body `{}`. Writes a unique simulated provider reference and received timestamp; no external Pix occurred.
3. `/invoices/<id>/quotes`, body `{}`. Save `data.id` as quote ID. `data.data` holds all candidates; `data.expires_at` is 15 minutes after quote creation. Source is `simulation-fixed-525`, never live liquidity.
4. `/invoices/<id>/transitions`, body `{"status":"Routing","route":"split","quoteId":"<quote-id>"}`. Route is one of `direct`, `split`, `multi`; quote must belong to the same tenant/invoice and be unexpired.
5. `/invoices/<id>/transitions`, body `{"status":"Settled","route":"split"}`. Rechecks persisted quote expiry and locked route. Optional route cannot change it. Server writes receipt/output/timestamp and actual=expected demo output. No browser output, timestamp or receipt is accepted.
6. GET `/invoices/<id>` after reload/new authenticated client, then GET its `/activity` and `/settlements`.

A second funding or settlement under a different key returns 409; a replay with its original key returns the original success. The unique payment/settlement constraints and invoice row lock also protect concurrent requests. No transition out of Settled/Failed is allowed. Any nonterminal state can fail only along the documented [state table](BACKEND_ARCHITECTURE.md#state-machine-and-atomicity).

A failed expired quote settlement does not partially update a receipt or append a success event. There is no in-place route replacement after Routing. Mark it Failed; requote/recovery requires future explicit workflow design.

## Units and receipts

Quote `fundingMinor`: BRL cents. Candidate `outputMinor`, `feeMinor`, `minimumOutputMinor`: **illustrative USDG two-decimal units**, not verified ERC-20 decimals. `executionCostMinor: "2"`: illustrative **USD accounting cents**, separate from token output. Rational rate `525/100` is fixed demonstration BRL per USDG. Financial arithmetic is BigInt with documented floors, not floating-point execution math.

Each settlement-history record exposes `expected_minor`, `minimum_minor`, `actual_minor`, locked `route_id`, `status`, timestamps, NULL `transaction_hash`, and **`simulated: true`**. The server adds this boolean when returning settlement history; it is not supplied or controlled by the client. The current lifecycle and schema support only simulated payments and quotes, and settlement records reference those quotes. Therefore all existing records, including records created before this response field existed and records in Routing, Failed, or Settled state, receive the same flag without a database migration or backfill. Other history resources are unchanged.

The flag identifies simulation provenance; it is **not proof of payment, blockchain settlement, or any transfer**. `Settled` and `actual_minor` describe a completed demo state, not a real financial outcome. Receipt `execution.identifier` begins `SIM-`; it is not a transaction hash or proof of a blockchain transfer. If real settlement is ever introduced, this response must first be redesigned around independently verified, persisted provenance; it must not label unknown or real records by assuming this simulation-only invariant. See [FINANCIAL_MODEL.md](FINANCIAL_MODEL.md).

## Relational audit metadata

The forward `002_audit_metadata` migration adds created/updated timestamps to businesses, users and memberships, and a DB-maintained invoice update time. Invoice descriptive fields, currencies, asset and due date are generated relational columns from one snapshot, so they cannot be edited independently into inconsistent copies. A CHECK requires the snapshot's ID/reference/status/funding/display amount to agree with authoritative relational columns (including rejecting JSON null). API timestamp values are hydrated from columns, never accepted from clients or saved as stale snapshot timestamps.

Payments expose fixed `funding_currency: "BRL"`, `status: "Confirmed"`, creation time and `received_at` as the authoritative confirmation time. Settlements expose fixed `settlement_asset: "USDG"` and update time; Settled requires non-null actual output and completion time.

Events expose `previous_state` (null for creation) and `new_state`. Quote and Draft-edit events keep the same state on both sides; only lifecycle events advance it. `/activity` returns only the authenticated business's events with the same no-store/error/rate-limit boundary as invoices. The overview uses this endpoint for real workspace activity rather than presenting invoice creation dates as an event feed.

For pre-migration business/user/membership records that had no historical timestamps, added metadata reflects migration time, not a recovered original time. Existing invoice created time and all financial records are preserved. Event state history is backfilled in chronological order and the immutable-event trigger is restored in the same migration transaction.

## Phase 2A.2 interface consistency

Failed remains terminal. The invoice screen offers **Create replacement invoice** (`/app/invoices/new`) rather than an unsupported Failed → Pending payment retry. Merely opening the replacement form performs no financial mutation; the original invoice and audit events remain unchanged. Creating a replacement is a new invoice operation, not resetting or resuming the original.

The copied `/pay/:id` URL is **workspace-restricted**, for internal demonstrations. Readers must already be authenticated with access to that invoice's workspace. External supplier access has not been implemented. The URL is not a public checkout capability, and its data is not a browser-local store. Anonymous invoice API reads return 401 without invoice data; authorized workspace reads return 200, while cross-tenant reads remain excluded. The HTML application shell can load without authentication, but it does not expose invoice details. No authentication or tenant enforcement was relaxed for these interface fixes. Both languages explain the restriction beside the copy-link action.
