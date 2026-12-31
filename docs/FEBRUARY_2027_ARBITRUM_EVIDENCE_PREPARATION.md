# PONTE — January Synthetic Route-Decision Preparation and February 2027 Anchoring Plan

**Status:** January preparation slice only. The February implementation is proposed, gated work and is not enabled by this document.

**Target February build window:** 8–28 February 2027.

## 1. Purpose and scope

This preparation slice establishes a reproducible synthetic route-decision payload that can be used in tests and design review before the February Arbitrum Sepolia work.

January work is deliberately limited to:

- a typed synthetic route-decision payload schema;
- deterministic canonical JSON serialization with recursively sorted object keys;
- deterministic, domain-separated fixture payload hash and content-derived evidence ID helpers;
- tests for canonical ordering, integer minor-unit amounts, hash stability, content mismatch, invalid values and missing/unsupported fields;
- synthetic fixtures and this future-flow/acceptance-test design.

This slice does not change the anonymous demo, the private workspace, the Routing transition, persistence, evidence outbox, private evidence encryption, confirmation worker, Registry contract, chain configuration, environment, or database.

## 2. January synthetic payload contract

The V1 shape is implemented in:

- `src/lib/evidence/synthetic-route-decision.ts`
- `tests/evidence/fixtures/synthetic-route-decision-v1.ts`
- `tests/evidence/synthetic-route-decision.test.ts`

The payload repeats the funding minor-unit string in both the funding snapshot and quote snapshot; validation requires exact equality. The fixed simulation profile requires the 525/100 rate and execution cost of 2 minor units. The payload identifies itself as `ponte-synthetic-route-decision/v1`, carries the `SIMULATED_ROUTE_DECISION` kind and an explicit `synthetic: true` marker, and contains BRL funding, the fixed synthetic BRL-to-USDG quote profile, all three route candidates, and one selected route.

### Canonical JSON rules

1. Object keys are sorted recursively using JavaScript's deterministic string-key ordering.
2. Array order is preserved. Route arrays must already be exactly `direct`, `split`, `multi`; the helper rejects a reordered or partial route set.
3. The schema rejects missing and unknown properties, non-plain objects, accessors, and values that JSON cannot represent.
4. Money is expressed only as canonical unsigned base-10 integer strings in minor units. It rejects floating point numbers, fractional text, signs, exponent notation, leading zeroes, and values outside the allowed unsigned width.
5. BPS and decimal-count fields are integers with explicit bounds. Output/minimum-output and selected-route consistency are validated before serialization.

### Deterministic fixture fingerprints

The helper produces:

- `canonicalPayload`: canonical JSON text;
- `payloadHash`: Keccak-256 of the fixed JSON-fingerprint domain plus canonical JSON bytes;
- `evidenceId`: a second domain-separated Keccak-256 derived from the fixture payload hash.

For the checked-in synthetic vector:

| Value | Fixture result |
|---|---|
| Funding | BRL `2500000` minor units |
| Quote | Fixed synthetic rate `525/100` |
| Selected route | `direct` |
| Canonical JSON length | 843 UTF-8 bytes |
| Synthetic JSON payload hash | `0xa49a03e951fdc504c758b658b798c0d3e8364988076e7b290f02e58523b6fab3` |
| Synthetic content-derived evidence ID | `0x094253c459d531c710a547a91e858844acc5a14abc53ed1a24ab6760ef7cf84e` |

These values are public, deterministic test fixtures. They do not contain customer data, secret material or live chain evidence.

### Critical hash and identity distinction

The January `payloadHash` is a canonical-JSON fixture fingerprint only. It is **not** the Arbitrum Registry payload hash. The Registry's existing V1 commitment remains the ABI-encoded protocol implemented by `src/server/evidence/commitment.ts`, with its pinned domain, typed fields, evidence ID, sequence, predecessor and salt.

Likewise, the January evidence ID is deterministic and content-derived for fixture reproducibility. It must never replace the fresh, securely generated `publicEvidenceId` required by the private-evidence pipeline. A changed fixture produces a different ID; identical fixture content deliberately reproduces the same ID.

Do not import this helper into the demo or server lifecycle as an anchoring implementation. Its current consumers are tests/fixtures only.

## 3. February 2027 anchoring flow — proposed, not enabled

The future integration target is the existing Solidity `PonteRouteDecisionEvidenceRegistry` on **Arbitrum Sepolia only** (chain ID `421614`). This is a route-decision evidence attestation, not a payment or settlement action.

The proposed path, subject to the gates below, is:

1. **Authoritative route decision.** The authenticated backend validates the tenant-scoped invoice, persisted quote and selected route. It must use locked persisted values, not a browser-supplied payload or display amount.
2. **Private evidence preparation.** The backend creates a fresh public evidence ID and private salt, derives the frozen route/quote/Registry ABI commitments using the existing V1 helper, and builds the fixed private plaintext and AAD. The JSON fixture fingerprint is not substituted for this ABI payload hash.
3. **Encryption before the final database transaction.** Generate a fresh DEK and nonce, encrypt the private plaintext with AES-256-GCM and wrap the DEK using the approved KMS boundary. Do not perform KMS or RPC calls inside the Routing database transaction.
4. **Atomic persistence.** In one final PostgreSQL transaction, create the simulated settlement state, encrypted private evidence record, pending evidence-outbox instruction, invoice Routing state, lifecycle event and idempotency response. A rollback must leave none of those partial results.
5. **Post-commit testnet anchoring.** Only after the P1 and operational prerequisites are explicitly cleared, an approved attestor submits the already-fixed Registry commitment to the Arbitrum Sepolia Registry. The worker must not invent a new ID, salt, sequence, predecessor, quote or hash during a retry.
6. **Independent receipt confirmation.** A successful transaction receipt and the expected Registry event fields must be checked against the pinned network, Registry, evidence ID, sequence, kind, predecessor, payload hash and attestor. A transaction hash alone is not confirmation.
7. **Separate evidence presentation.** A future verifier/status surface may report only the verified evidence fact. It must not imply that a Pix payment, USDG transfer, escrow release or settlement occurred.

Evidence transaction identity remains separate from the simulated settlement's transaction-hash field. The Registry does not custody funds, execute transfers, provide escrow, source liquidity or establish payment finality.

## 4. February work packages and schedule

| Window | Proposed package | Exit evidence |
|---|---|---|
| 8–12 February | Freeze protocol inputs, compare fixture serialization with existing ABI V1 commitment vectors, resolve outstanding prerequisites | Reviewed schema/ABI mapping, reproducible golden vectors, signed-off test plan |
| 13–18 February | Implement the separately approved Arbitrum Sepolia-only anchor submission seam and controlled testnet invocation | Successful testnet anchor with captured transaction receipt and matching event |
| 19–23 February | Implement/verify independent evidence read-back, retry/reconciliation behaviour and negative cases | Mismatch, replay, RPC outage and receipt/event rejection tests |
| 24–28 February | Complete controlled end-to-end validation, reviewer evidence package and demo/submission materials | Reproducible testnet evidence package and approved demo/submission decision |

The dates are a proposed sequencing plan, not permission to bypass a gate or make a deployment. A blocked prerequisite moves the dependent package; it does not justify weakening controls.

## 5. Mandatory prerequisites before February chain work

- **P1 independent Registry review:** an independent technically competent reviewer must finish the scoped manifest/deployment/source/build/role review and sign the actual review record. The operator's own checks, AI pre-review, CI or source-verification badge are not substitutes.
- **P5 query plan:** the bounded submitted-outbox enumeration query must have its actual PostgreSQL execution plan inspected and recorded on PostgreSQL 16 and 18.
- **P6 fixture synchronization:** the fixture-reset/concurrency blocker must be resolved and tested before concurrent worker operation or scheduling.
- **Registry identity:** the committed Arbitrum Sepolia deployment manifest, build identity and runtime bytecode must be validated against the approved reviewed commit.
- **Signer and attestor operation:** any testnet signing must use the separately approved attestor identity, with key custody, funding, access and recovery reviewed before use. No secret or signing material belongs in this preparation slice.
- **Operational controls:** retry, finality, reorganisation, rate-limit, alerting, operator reconciliation and least-privilege boundaries must be reviewed before an operational confirmation pass.

A P1 approval does not by itself activate a worker or authorize production operation. Any operational enablement requires its own approval and must remain Arbitrum Sepolia-only for this February scope.

## 6. February acceptance tests

### Payload, canonicalization and protocol parity

- Same semantic object with different property insertion order produces identical canonical JSON, fixture hash and fixture ID.
- Different array order is not silently normalized; non-canonical route order is rejected.
- Missing, additional, malformed or incorrectly typed fields fail closed.
- All monetary values are integer minor-unit strings; fractional, negative, exponent, unsafe-number, leading-zero and over-width cases are rejected.
- A single changed committed field changes the fixture fingerprint and fails comparison against the expected identity.
- Existing Solidity ABI V1 route, routes, quote-snapshot and payload golden vectors remain unchanged and independently reproducible.
- The JSON fixture hash is never accepted as the on-chain ABI payload hash.

### Persistence and transaction boundary

- The payload is assembled from locked persisted invoice/quote/route values and authoritative minor-unit columns.
- Tampered or missing persisted quote data and a route that is not one of the locked canonical routes are rejected.
- KMS operations occur before the final Routing transaction; no RPC transaction submission occurs inside it.
- The final transaction commits all route/evidence/outbox/lifecycle/idempotency records together or rolls them all back.
- Retries reuse the exact persisted commitment, evidence ID, sequence, predecessor and salt; they never generate replacement evidence identity or payload.

### Registry and confirmation

- Chain ID is exactly `421614`; the Registry address and runtime hash match the approved manifest/build identity.
- Only the approved attestor can anchor; admin/attestor role separation remains intact.
- First sequence/predecessor and subsequent sequence/hash-chain rules are enforced.
- Wrong emitter, evidence ID, sequence, kind, predecessor, payload hash, attestor, reverted receipt, malformed receipt and insufficient finality are rejected.
- A successful receipt/event is evidence of a simulated route-decision attestation only, never a payment or settlement.
- RPC outage, duplicate submission, already-anchored state, conflicting head and reorganisation scenarios are reconciled without fabricating a new commitment.

### Security and public disclosure

- Private workspace remains GitHub-gated.
- Anonymous private API requests continue to return `401` and do not reveal or mutate private records.
- The public demo remains synthetic/browser-only and makes no Registry write.
- No real Pix, FX conversion, USDG transfer, custody or escrow capability is introduced by the evidence work.
- The confirmation worker remains disabled unless a later, separately approved operational milestone explicitly enables it.

## 7. Explicit exclusions from the January preparation slice

The following are not part of this branch and must not be pulled into its scope:

- live Registry anchor calls from `/demo`;
- verify-evidence UI or any claim of anchored evidence;
- testnet escrow contracts or escrow integration;
- production confirmation worker or production outbox changes;
- P1 approval-record or approval-gate changes;
- environment variables, production database settings, credentials or permissions;
- real Pix, FX, USDG settlement, token transfer or custody;
- Stylus activation or changes to the Solidity Registry deployment;
- demo polish tied to an Arbitrum proof;
- video production or Buildathon submission.

The only permitted artifacts here are pure preparation code, unit tests, synthetic fixtures and documentation. No PR from this slice may be merged or deployed without explicit owner approval.

## 8. Current status and non-claims

January preparation does not mean February anchoring has started. The payload helpers do not create an evidence record, write an outbox row, access a Registry, sign a transaction or contact Arbitrum. The deterministic fixture evidence ID is not a live or production ID. Passing unit tests proves only the local helper contract; it does not prove Registry deployment state, signer control, customer demand, payment-provider eligibility or on-chain evidence.

Record every February acceptance item as PASS, FAIL or NOT VERIFIED with reproducible evidence. Do not mark a prerequisite complete from a planned test or a synthetic fixture.
