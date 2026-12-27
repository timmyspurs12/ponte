# PR-D — Trusted Confirmation Architecture and Security Design

> **Status: design-review checkpoint. Documentation only.**
> This document converts the reviewed read-only readiness audit into the
> durable architecture specification for PONTE's trusted anchoring and
> confirmation lifecycle. It is a deliberate review gate **before** any
> Mechanism 2 migration (PR-E1) or confirmation worker (PR-E2+) is
> implemented. It changes no code, no SQL, no roles and no configuration.
>
> **Current reality at the original PR-D review baseline:** the Registry was not deployed, no manifest existed, no production reader was active, and no confirmation worker existed. **Deployment update (23 December 2026):** the Registry is now deployed on Arbitrum Sepolia and the canonical manifest/build identity are committed; the trusted-reader configuration resolver and reader construction path now resolve from those records. This does not activate an application reader, operator, worker or confirmation flow. No application evidence has been anchored and no real confirmation is operational. The historical audit and roadmap below must be read with this dated correction; Arbitrum One/mainnet remain out of scope.

**Label convention** used throughout: **[V]** verified against current source
at `c76bf16baac951bd475c65f321e5e42b84347762` (PR-D base, post-merge CI run
`48380093967` green) · **[R]** recommendation, not yet implemented ·
**[O]** open decision requiring review.

**Scope of this PR:** documentation only — no application code, SQL,
migration, trigger, role, privilege or provisioning change; no worker
implementation; no change to trusted-reader configuration or manifest
resolution; no RPC call, database connection, blockchain transaction or
deployment activity. Target chain throughout is **Arbitrum Sepolia only**
(chain id `421614`); Arbitrum One / mainnet are out of scope by construction
(`src/server/evidence/anchor-verification.ts:37`).

---

## 1. Verified current architecture (PR-A, PR-B, PR-C)

### 1.1 PR-A — submission lifecycle (migration `017`)

Seven `SECURITY DEFINER` functions, all owned after the migration's transfer
choreography by `ponte_anchor_transition` — a **NOLOGIN, NOINHERIT, leaf**
role (`src/server/database-provisioning.ts:109,128,1327,3403`):

| Function | Migration 017 | Purpose |
| --- | --- | --- |
| `ponte_claim_anchor_attempt` | :511 | Budgeted claim: pending rows claim immediately, retryable rows only when due |
| `ponte_record_anchor_signed` | :726 | Atomic four-column artifact persistence (before any broadcast) |
| `ponte_mark_anchor_submitted` | :817 | Complete-artifacts `→ submitted` transition |
| `ponte_record_anchor_failure` | :903 | Failure/retry classification under fresh-5 / recovery-15 budgets |
| `ponte_claim_anchor_reconcile` | :1050 | Budgeted claim **on a submitted row** for reconciliation work |
| `ponte_record_anchor_reconcile_result` | :1223 | Reconcile decision write (§5 below) |
| `ponte_clear_anchor_artifacts` | :1507 | Owner-only destructive clear, approval-gated |

**[V]** Supporting invariants (migration `017`):

- `enforce_evidence_outbox_transition()` (:289) — invoker-mode BEFORE UPDATE
  trigger: **every transition to `confirmed` except `submitted → confirmed`
  is refused** (:305–310); artifact changes are all-or-nothing; reopening a
  `failed`/`reconciliation_required` row requires a consumed-matching
  approval and zero attempts; `confirmed` is never written by any PR-A
  function (:56–58).
- `PUBLIC EXECUTE` revoked on all seven functions plus the fingerprint
  helper (:1714–1720 and the verification block that follows); Phase 2
  provisioning grants **EXECUTE on exactly six** to `ponte_anchor_operator`
  — `ponte_clear_anchor_artifacts` is owner-only
  (`src/server/database-provisioning.ts:184–194,2468,3240–3246`).
- `ponte_anchor_transition`'s column UPDATE grant covers the fifteen
  lifecycle columns and **never** `confirmed_at` / `confirmed_block_*` /
  `attestor_address` (017:1686–1691, header :44–46).
- `anchor_artifact_clearance` — append-only approval audit: no DELETE grant,
  irreversible consumption trigger, at most one unconsumed approval per
  artifact fingerprint (017:24,130,164).

### 1.2 PR-B — operator CLI and orchestration

**[V]** `scripts/anchor-operator.ts` → `runAnchorSubmissionJob()`
(`src/server/anchor/submission-orchestrator.ts:1–47`) runs one submission
job per invocation through injected ports, in this order:

1. `resolveAnchorOperatorConfig()` — reports **`CONFIG_MISSING`
   unconditionally**; the CLI refuses **before claiming any work**
   (`src/server/anchor/operator-config.ts:54–55`).
2. Signer / broadcaster / read-only lookup capabilities — none exists for
   production; wired `null` → refuse (`scripts/anchor-operator.ts:10–16`).
3. `PONTE_ANCHOR_OPERATOR_DATABASE_URL` must name `ponte_anchor_operator`;
   `current_user` asserted after connecting
   (`src/server/anchor/lifecycle-client.ts:71`).
4. `findEligibleJob()` — eligibility evaluated against PostgreSQL's
   `statement_timestamp()` for both the due-time and lease clauses (PR #59).
5. Claim via `ponte_claim_anchor_attempt`.
6. Validate the persisted evidence commitment against the trusted
   configuration; build calldata from persisted fields only
   (`src/server/anchor/registry-call.ts`).
7. Sign, then `ponte_record_anchor_signed` — **always before any broadcast**.
8. Read-only existence check (`src/server/anchor/rpc-transaction-lookup.ts`):
   allowlist limited to `eth_chainId` + `eth_getTransactionByHash`, chain
   pinned to `421614`, full `TransactionInfo` schema validation. Explicitly
   *"an existence check only… does not independently verify transaction
   inclusion, block confirmation or finality"*.
9. Broadcast the exact persisted bytes → `ponte_mark_anchor_submitted`;
   every failure classified via `ponte_record_anchor_failure`.

**[V]** The orchestrator never writes `confirmed`
(`submission-orchestrator.ts:40,593`); its module contract states
confirmation belongs to the trusted verification pipeline.

### 1.3 PR-C — the confirmation persistence boundary (migration `018`)

**[V]** `migrations/018_anchor_confirmation_boundary.sql`:

- `ponte_anchor_confirm(uuid, bytea, bytea, timestamptz, numeric, bytea,
  bytea)` (:111) — `SECURITY DEFINER`, pinned `search_path`, owned by the
  hardened **NOLOGIN** role `ponte_anchor_confirm` (ownership transfer
  :319–394, `ALTER FUNCTION … OWNER` :371–372).
- Its WHERE clause requires `submission_state = 'submitted'` **and** the
  persisted `transaction_hash`; it re-reads the persisted evidence binding
  (chain exactly `421614`, public evidence id) inside the write, refuses
  every deviation with a fixed `confirm_*` text and SQLSTATE `22023`, and
  never writes artifacts, `transaction_hash` or `updated_at`
  (`docs/PHASE2C2A_TRUSTED_ARBITRUM_READER.md:673–679`).
- The owner's privileges are exactly the matrix the write needs:
  `evidence_outbox SELECT(id, evidence_record_id, submission_state,
  transaction_hash)` + `UPDATE(submission_state, confirmed_at,
  confirmed_block_number, confirmed_block_hash, attestor_address,
  last_failure_class, last_failure_at)`; `route_decision_evidence
  SELECT(id, public_evidence_id, chain_id)` (:310–316).
  **`transaction_hash` is read-only for the confirmation path.**
- EXECUTE matrix: `REVOKE … FROM PUBLIC` (:406–407); `GRANT … TO
  ponte_anchor_confirmer` (:408–409); assertions enforce PUBLIC revoked
  (:417–421), the confirmer holds EXECUTE (:423–427), **no other grantee**
  (:509), and the confirmer is a leaf role with no memberships (:559–565).
- `ponte_anchor_confirmer` — LOGIN, NOINHERIT, **zero table privileges**;
  EXECUTE on this one function is its entire surface
  (`src/server/database-provisioning.ts:146–168,1594–1647`).

### 1.4 Verified call paths

**Submission path (PR-A + PR-B) [V]:**

```
anchor-operator CLI (one shot)
  → resolveAnchorOperatorConfig()            [CONFIG_MISSING today → refuse]
  → capability gates (signer/broadcaster/lookup = null → refuse)
  → connect as ponte_anchor_operator (URL principal pinned, identity asserted)
  → findEligibleJob()  (statement_timestamp)
  → ponte_claim_anchor_attempt
  → validatePersistedEvidence + buildAnchorCalldata (persisted fields only)
  → sign → ponte_record_anchor_signed        (durably persisted first)
  → read-only existence check (eth_chainId = 421614, eth_getTransactionByHash)
  → broadcast → ponte_mark_anchor_submitted  (never confirmed)
  → failures → ponte_record_anchor_failure   (fresh-5 / recovery-15 budgets)
```

**Confirmation path (PR-C + Phase 2C.2A pipeline; built, no production
caller) [V]:**

```
[worker does not exist yet — §6]
  → readConfirmableOutboxRow(db, outboxId)          anchor-confirmation.ts:98
      (application read identity; no lock; needs a known outbox id — no
       enumeration query exists, see §8 P5)
  → runTrustedVerification(reader, expected, txHash) trusted-authorization.ts:353
      (capability = module-private WeakMap, trusted-reader.ts:128,148;
       transaction + receipt hash match; evaluateAnchorObservation;
       seal issuance unexported, :233/:259)
  → confirmVerifiedAnchor(row, trusted, proof)      anchor-confirmation.ts:229
      Gate 1 isTrustedAnchorVerification → Gate 2 proof brand → Gate 3
      rebindTrustedResult (binding re-derived, never trusted from storage)
      → Gate 4 seal-vs-proof equality → commitment vs persisted row
      (commitmentDigest, domain "ponte.anchor-commitment.v1",
       anchor-verification.ts:176)
  → confirmation-store.confirm()                    confirmation-store.ts:257
      the ONLY code connecting as ponte_anchor_confirmer
  → public.ponte_anchor_confirm(...)  →  submitted → confirmed
```

**[V]** Verified absences that the design relies on: no raw
`UPDATE … SET submission_state = 'confirmed'` anywhere in `src/`; no
production call site reads `PONTE_ANCHOR_CONFIRMATION_DATABASE_URL`
(`confirmation-store.ts:17`); `resolveEvidenceChainReader()` has no callers
and returns `null` by construction (`chain-reader-runtime.ts:41–57`);
`confirmVerifiedAnchor` and `runTrustedVerification` have no production
callers.

### 1.5 Reconciliation machinery — provisioned, unwired

**[V]** `ponte_claim_anchor_reconcile` and
`ponte_record_anchor_reconcile_result` exist (017:1050,1223), `EXECUTE` is
granted to `ponte_anchor_operator` (six-function list,
`database-provisioning.ts:194–232`), but **no client statement or module
calls them**: `OPERATOR_STATEMENTS` (`lifecycle-client.ts:366–404`)
contains no reconcile entry, and `src/server/anchor/` has no reconcile usage.
The state vocabulary they implement is specified in §5.

---

## 2. Trusted registry manifest requirements and the fail-closed configuration model

### 2.1 Manifest contract

**[V]** `contracts/tools/registry-deployment-manifest.mjs:139`
(`validateDeploymentManifest`) requires **exact** keys:

| Section | Exact fields | Rules |
| --- | --- | --- |
| top | `manifestVersion`, `chainId`, `contract`, `deployment`, `roles`, `build`, `abi`, `sourceVerification` | `chainId` must equal `ARBITRUM_SEPOLIA_CHAIN_ID` (`421614`) |
| `contract` | `name`, `version` | must equal the pinned registry constants |
| `deployment` | `registryAddress`, `transactionHash`, `blockNumber`, `runtimeBytecodeHash` | canonical address; nonzero bytes32; positive decimal |
| `roles` | `administrator`, `initialAttestor` | canonical addresses; **must differ** (`ROLES_MUST_BE_SEPARATED`) |
| `build` | build identity block incl. `runtimeBytecodeHashAlgorithm`, `runtimeBytecodeHash` | cross-checked against `deployment.runtimeBytecodeHash` |
| `abi` | `version`, `hashAlgorithm`, `hash` | pinned ABI version/algorithm |
| `sourceVerification` | `status`, `url` | `not_submitted \| verified \| failed`; HTTPS URL rules |

Supporting tooling exists and is tested: `registry-deployment-constants.mjs`
(pure constants), `registry-build-identity.mjs`,
`verify-registry-deployment.mjs`, the JSON schema
`contracts/ponte-registry-deployment-manifest.schema.json`, and the Solidity
source `contracts/src/PonteRouteDecisionEvidenceRegistry.sol`. Parity between
the runtime's re-implementation and the canonical validator is kept honest by
`tests/evidence/manifest-parity.test.ts` (25-case matrix,
`docs/PHASE2C2A_TRUSTED_ARBITRUM_READER.md:411–461`).

**[V]** **No manifest artifact exists in the repository**, and the Registry
is not deployed (`docs/PHASE2C2A_TRUSTED_ARBITRUM_READER.md:4`).

### 2.2 Fail-closed configuration model (must be preserved unchanged)

**[V]** Every production resolution path fails closed today:

| Resolver | Behaviour | Source |
| --- | --- | --- |
| `resolveTrustedReaderConfig()` | takes **no input**; returns `{ ok: false, failure: "CONFIG_MISSING" }` unconditionally | `trusted-reader-config.ts:566–568` |
| `resolveEvidenceChainReader()` / `resolveTrustedEvidenceReader()` | returns `null` while no pinned deployment exists; no parameter, env var, flag or request field can supply configuration | `chain-reader-runtime.ts:41–57,15–33` |
| `resolveAnchorOperatorConfig()` | returns `CONFIG_MISSING` unconditionally; CLI refuses before claiming | `operator-config.ts:54–55`; `scripts/anchor-operator.ts:11–15` |
| `resolveAnchorConfirmationStore()` | throws `CONFIRMATION_URL_MISSING` unless `PONTE_ANCHOR_CONFIRMATION_DATABASE_URL` is present — **never** falls back to `DATABASE_URL` | `confirmation-store.ts:22–24,60–61,290–301` |

**[V]** Authority cannot be manufactured:

- A validated reader configuration is a **branded** instance from an
  unexported class in a module-private `WeakSet`; *"No function in this
  module turns caller input into operator authority"*
  (`trusted-reader-config.ts:9–15`). The only input-accepting issuer
  produces a **test-scoped brand**, which the pipeline refuses
  unconditionally — no flag, environment variable or build define alters
  that (`trusted-reader-config.ts:17–31`).
- The reader registers its capability in a module-private `WeakMap`; plain
  objects, proxies, prototype swaps and spread copies miss the map entirely
  (`trusted-authorization.ts:360–374`; `trusted-reader.ts:106–148`).
- The confirmation store pins the principal: the URL username must be
  exactly `ponte_anchor_confirmer` before any socket opens, remote endpoints
  require `sslmode=verify-full` with `rejectUnauthorized: true`, and
  `current_user` is asserted on first use (`IDENTITY_MISMATCH`)
  (`confirmation-store.ts:26–40`).

**Fail-closed requirements for all future PRs (normative) [V/R]:**

1. `resolveTrustedReaderConfig()` remains `CONFIG_MISSING` until a real,
   independently reviewed manifest exists — loaded **internally** from an
   approved server-controlled artifact, never from an argument, environment
   variable, CLI flag or request field (`chain-reader-runtime.ts:29–33`).
2. `resolveEvidenceChainReader()` remains unavailable (`null`) until that
   approved configuration exists.
3. The confirmation URL remains mandatory and principal-pinned; no fallback.
4. No caller input, environment variable, CLI argument or test fixture may
   manufacture production reader authority.
5. No raw application `UPDATE` may become an alternative confirmed-state
   write path; `ponte_anchor_confirm(...)` remains the only sanctioned
   writer of `confirmed`.
6. Nothing in this document enables live signing, broadcasting,
   confirmation or reader activation.

---

## 3. Chain verification policy — Arbitrum Sepolia (`421614`) only

**[V]** All of the following is existing, tested behaviour of
`TrustedEvidenceChainReader` (`src/server/evidence/trusted-reader.ts:1–31`)
and `evaluateAnchorObservation`
(`src/server/evidence/anchor-verification.ts:379`). The policy applies only
to chain id `421614` (`anchor-verification.ts:37`); the PR-B lookup enforces
the same chain independently (`rpc-transaction-lookup.ts`,
`ANCHOR_LOOKUP_CHAIN_ID = 421614n`); the SQL confirmation function re-reads
the persisted chain and requires exactly `421614`
(`docs/PHASE2C2A_TRUSTED_ARBITRUM_READER.md:673–679`).

### 3.1 Registry address and runtime bytecode hash (pinning)

**[V]** The reader's acquisition sequence, in order:

1. `eth_chainId` must equal `421614` — an endpoint on any other chain can
   vouch for nothing.
2. `eth_getCode` at the **finalized** block must be non-empty and must not
   be an EIP-7702 delegation designator.
3. Keccak-256 of that code must equal the **operator-pinned manifest
   runtime bytecode hash** — *the expected hash never comes from this RPC*.
4. A positive control (`admin()` via `eth_call` at the finalized block) must
   succeed and return a valid nonzero address matching the manifest.
5. The configured Registry address must equal the persisted commitment's
   address.

The pinned values originate only from the branded manifest configuration
(§2); a mismatch fails closed before any further I/O
(`trusted-authorization.ts:376` — the registry comparison happens
inside the boundary before any network call).

### 3.2 Receipt execution status

**[V]** Transaction and receipt are fetched and cross-checked (step 6), the
receipt's block is fetched by number and its canonical hash compared
(step 7), and `evaluateAnchorObservation` then requires, with fixed failure
vocabulary:

- a receipt exists for exactly the requested transaction hash
  (`RECEIPT_TRANSACTION_MISMATCH` otherwise);
- **`receipt.status === "success"`** — a reverted receipt is
  `TRANSACTION_REVERTED` and can never verify;
- `receipt.to` **and** the transaction destination both equal the expected
  Registry address (`WRONG_REGISTRY_ADDRESS`);
- the transaction sender equals the expected attestor path
  (`ATTESTOR_MISMATCH` / `ATTESTOR_NOT_EVENT_SENDER`).

### 3.3 Expected event validation

**[V]** From the receipt's logs:

- **exactly one** log whose address is the Registry and whose `topics[0]`
  equals `EVIDENCE_ANCHORED_TOPIC`
  (`anchor-verification.ts:47–50`); zero → `EVENT_MISSING`, more than one →
  `EVENT_AMBIGUOUS`;
- the log decodes (`decodeEvidenceAnchored`, strict field-shape checks);
- all **six commitment fields** match the persisted expectation exactly:
  `evidenceId` (`WRONG_EVIDENCE_ID`), `payloadHash`
  (`WRONG_PAYLOAD_HASH`), `kind` (`WRONG_EVIDENCE_KIND`, checked both
  against the constant route-decision kind and the expected value, before
  field comparison), `sequence` (`WRONG_SEQUENCE`),
  `previousPayloadHash` (`WRONG_PREVIOUS_PAYLOAD_HASH`), and the event's
  `attestor` must be the account that actually sent the transaction
  (`ATTESTOR_NOT_EVENT_SENDER`, cross-checked against `receipt.from`).

### 3.4 Evidence commitment matching

**[V]** Two independent layers:

1. **Application side** (`confirmVerifiedAnchor`, four gates,
   `anchor-confirmation.ts:229–348`): the trusted result must be one the
   authorization module actually issued; the proof must be a genuine
   `AnchorEvaluationProof`; the binding is **re-derived** from the proof and
   the seal's own observation (`rebindTrustedResult`) and must equal what was
   recorded at issuance; the seal must describe the same transaction, chain,
   Registry, evidence record, block, attestor and measured bytecode as the
   proof; and the proof's own commitment digest — captured inside the
   verification pipeline — must equal the persisted row's commitment
   (`commitmentFromRow` + `commitmentDigest`, domain
   `ponte.anchor-commitment.v1`, `anchor-verification.ts:176`).
2. **Database side** (`ponte_anchor_confirm`): the function independently
   re-reads the persisted binding (chain, public evidence id) and the
   persisted transaction hash inside the write, so a stale or mutated
   in-memory row cannot marry a different receipt
   (`docs/PHASE2C2A_TRUSTED_ARBITRUM_READER.md:673–679`).

### 3.5 Finalized-block verification

**[V]** Finality is the Arbitrum **`finalized` block tag and nothing else**
(`trusted-observation.ts:18–23`: `latest` is "never sufficient", `safe`
"still not the final confirmed state", `finalized` "the only tag that makes
evidence eligible"). Concretely:

- the L2 `finalized` head is fetched and the receipt block must be at or
  below it (step 8);
- the receipt block is **re-read after** the finality query and must be
  unchanged (step 9 — the in-acquisition reorg defense);
- *"Any failure yields a typed unverified outcome; there is no fallback to
  `latest`, `safe`, or a fixed confirmation count"*
  (`trusted-reader.ts:20–22`);
- the confirmation gate requires `seal.finality.level === "finalized"` and
  equality of the finalized block number/hash recorded in the seal, the
  binding and the proof (`anchor-confirmation.ts:275–277`);
- `FinalityEvidence.level` is the literal `"finalized"` so a stored or
  logged result can never be mistaken for a weaker observation
  (`trusted-observation.ts:33–46`).

---

## 4. Reorganisation and reconciliation policy

### 4.1 Defenses that exist today

**[V]**

- **Within one acquisition:** canonical block-hash comparison (step 7),
  finalized-head comparison (step 8), and the post-finality re-read (step 9)
  make a reorg *during* verification observable as a typed failure.
- **Pre-confirmation, across runs:** the PR-A reconcile state machine
  (§4.2) lets a submitted row be re-observed under budgets, windows and
  observed-hash binding before any decision is recorded.
- **Post-confirmation:** *no* reorg monitoring exists — a deep finalized
  reorganisation would invalidate a confirmation silently. This is a
  documented residual, not an oversight to be papered over
  (`docs/PHASE2C2A_TRUSTED_ARBITRUM_READER.md:728–729`).

### 4.2 Reconcile state vocabulary (existing, migration `017`)

**[V]** `ponte_claim_anchor_reconcile(outbox, evidence, claimed_by, force)`
claims a **submitted** row (budgeted; moves it to `retryable` under a
5-minute lease while the observation runs) and
`ponte_record_anchor_reconcile_result(...)` records exactly one of the
following. **No result ever writes `confirmed`** — `ponte_anchor_confirm`
remains the only writer of that state.

| `p_result` | Required conditions (all `22023`/`55000` on violation) | Effect on `submission_state` |
| --- | --- | --- |
| `keep_submitted` | `finality_standard ∈ {safe, finalized}`; no failure fields; observed hash matches; `submitted_at` within **7 days** | stays `submitted`; `attempt_count` reset to 0; recheck `+24 h`; failures cleared |
| `tx_pending`, `awaiting_finality`, `reverted_awaiting` | observed hash matches; observation window; recovery budget < 15 | stays `submitted`; recheck scheduled |
| `defer_retry` | failure class ∈ `rpc_unavailable`, `rpc_timeout`, `rpc_response_unusable`; failure note ≥ 32 chars; `submitted_at` within **1 hour**; budget < 15; observed hash, when supplied, must match | stays `submitted`; recheck `+1 hour`; failure class/note recorded |
| `failed` | `finality_standard = finalized`; `receipt_reverted`; complete artifacts retained; failure note | → `failed` |
| `reconciliation_required` | artifact-shape and observed-hash rules; failure class/note | → `reconciliation_required` (gates to the approval/clearance path) |

Anything else raises `anchor_reconcile_invalid_result` (017:1245–1500).

### 4.3 Reorganisation policy going forward **[R]/[O]**

- **Recommendation:** the confirmation worker (PR-E2+) should drive the
  reconcile path for rows left in `submitted`, using the vocabulary above,
  rather than inventing a second observation state machine.
- **Open decision (PR-E4):** whether and how to add *post-confirmation*
  reorg detection (e.g. re-reading the confirmed block hash at a later
  `finalized` head and reacting to a mismatch). Until that exists, the
  §4.1 residual stands and must remain stated in any operational document.
- The reconcile functions are already granted to the operator identity but
  unwired (§1.5); wiring them is explicitly PR-E4 scope, not part of this
  document.

---

## 5. Confirmation worker architecture and required dormant behaviour

### 5.1 Shape **[R]**

**[V]** precedents exist: `scripts/anchor-operator.ts` (single-shot job,
exit codes `0` completed / `1` refused-or-failed / `2` usage) and
`scripts/rewrap-worker.ts` (dormant-on-missing-configuration with a fixed
log line, `rewrap-worker.ts:112`). The confirmation worker should be the
same **single-shot, scheduled invocation** pattern — not a daemon — so every
run re-evaluates all gates from scratch and a missing configuration yields a
clean refusal rather than a half-started process.

### 5.2 Gate order (normative) **[R]**

1. **Reader configuration** — `resolveTrustedReaderConfig()`; `CONFIG_MISSING`
   → refuse (no work attempted). The worker is the consumer of
   `resolveEvidenceChainReader()`; `null` → refuse.
2. **Confirmation store** — `resolveAnchorConfirmationStore()`; missing URL,
   wrong principal, TLS violation, identity mismatch → refuse. The URL is
   read **only** by this module and never falls back to `DATABASE_URL`
   (`confirmation-store.ts:17,22–24`).
3. **Enumeration** — list candidate `submitted` rows (see §5.3).
4. **Per row:** `readConfirmableOutboxRow` → `runTrustedVerification` →
   `confirmVerifiedAnchor` (the verified path in §1.4). Any typed failure is
   recorded through the existing fixed vocabulary; it never degrades into a
   weaker check.
5. **Log sink discipline** (inherited invariant): enums, uuids, integers and
   fixed text only — no row data, no secrets
   (`submission-orchestrator.ts:42`).

### 5.3 Enumeration requirement (currently missing) **[V]/[R]**

**[V]** `readConfirmableOutboxRow(db, outboxId)` needs a known outbox id;
**no query anywhere in `src/` enumerates
`submission_state = 'submitted'` candidates**. Index support already
exists: the partial index `evidence_outbox_ready` includes `'submitted'`
(`migrations/003_route_decision_evidence.sql:135–137`). **[R]** PR-E2 adds a
read-only, index-backed enumeration statement on the application read
identity — the confirmer identity itself holds no `SELECT` on the table and
must not gain one.

### 5.4 Dormancy and refusal table (required behaviour) **[V]/[R]**

| Condition | Required behaviour |
| --- | --- |
| No approved manifest / `resolveTrustedReaderConfig()` = `CONFIG_MISSING` | refuse before reading any work; exit non-zero; log fixed text only |
| `resolveEvidenceChainReader()` returns `null` | same |
| `PONTE_ANCHOR_CONFIRMATION_DATABASE_URL` absent | refuse; **no** `DATABASE_URL` fallback (existing test: `tests-backend/anchor-confirmation-boundary.test.ts:422`) |
| URL present but principal ≠ `ponte_anchor_confirmer` | refuse (`CONFIRMATION_URL_IDENTITY`) |
| `current_user` assertion fails on first use | refuse (`IDENTITY_MISMATCH`) |
| Verification typed failure for a row | record fixed failure vocabulary; never confirm; continue or exit per run policy |
| Any gate passes but capability/signer-style production capability is absent | treat as refuse — mirrors the PR-B capability gate |

**[V]** Nothing may enable the worker by configuration accident: there is
deliberately no `PONTE_*` environment variable, feature flag or test hook
that bypasses §2.2 (`chain-reader-runtime.ts:15–24`).

---

## 6. Mechanism 2 — write-audit design (corrected)

### 6.1 What exists today

**[V]** Nothing: *"Mechanism 2 (write-audit table) was not implemented…
there is still no audit trail of* attempted *writes by other identities"*
(`docs/PHASE2C2A_TRUSTED_ARBITRUM_READER.md:692–695`); the provenance gap
is documented in `docs/PHASE2C1_ONCHAIN_EVIDENCE_VERIFICATION.md:264–276`.
Mechanism 1 (role separation via migration `018`) is implemented; Mechanism
2 is PR-E1 scope and its contract is specified here for review.

### 6.2 Capture taxonomy — what a row-level trigger does and does not see

**[V]/[R]** This is the load-bearing correction to earlier shorthand. Any
future audit design must keep these four categories apart:

| # | Category | Captured by a row-level `BEFORE/AFTER UPDATE` trigger? | Why |
| --- | --- | --- | --- |
| 1 | **Successful row mutations** — any `UPDATE` that passes permission checks and matches rows (direct writes by an over-privileged identity, writes made inside `SECURITY DEFINER` lifecycle functions, owner/admin writes) | **Yes** | PostgreSQL fires row triggers only after permission checks succeed and only for rows actually visited |
| 2 | **Statements PostgreSQL rejects before triggers execute** — e.g. `42501` permission denied (the provisioned application identity has **no** `UPDATE` on `evidence_outbox` at all, `docs/PHASE2C2B_PRIVILEGE_MODEL.md:43–44,86–99`), parse/planner errors, and **zero-row `UPDATE`s** (statement succeeds, no row visited → no row trigger) | **No** | Row triggers never run. **Do not claim otherwise.** If such attempts must be captured, that requires a *separate* database audit/logging mechanism (statement- or connection-level audit, e.g. an audit extension or log pipeline) — a distinct requirement, not a property of Mechanism 2 |
| 3 | **Changes made through `SECURITY DEFINER` lifecycle functions** (`ponte_record_anchor_signed`, `ponte_mark_anchor_submitted`, reconcile functions, `ponte_anchor_confirm`) | **Yes** — but with the *effective* identity | The `UPDATE` is issued as the function owner; the trigger observes `current_user` = owner role, `session_user` = the invoking login (§6.3) |
| 4 | **Changes made directly by the application identity** | Only if the identity holds `UPDATE` — under the provisioned privilege matrix it does **not**, so the attempt is category 2 (`42501`, no trigger). In an over-privileged environment (as measured pre-2C.4, `PHASE2C2A:640–646`) the mutation succeeds and is category 1 with `session_user = current_user =` app login | Environment-dependent; the audit must be able to represent both outcomes honestly |

Additional trigger-semantics notes **[V]**: an audit row inserted by a row
trigger shares the mutation's transaction — it commits only if the mutation
commits (so a later constraint failure rolls the audit row back too; the
table records *committed* transitions), and `TRUNCATE` fires no row triggers
at all (a statement-level `TRUNCATE` trigger would be a separate, explicit
design choice — and must interact with fixture reset, §6.6).

### 6.3 Identity fields: `session_user` vs `current_user`

**[V] — definitions.** `session_user` identifies the **authenticated login**
established at connection time; it does not change during the session
absent reconnect. `current_user` is the **effective execution identity**;
it changes under `SET ROLE` / `SET LOCAL ROLE` and is rewritten to the
function **owner** for the duration of `SECURITY DEFINER` execution —
including inside triggers fired by that execution. The application request
paths issue no `SET ROLE` (the only occurrences are migration and
provisioning scripts: `scripts/migrate.ts:104`,
`scripts/database-operation-runner.ts:116`, bootstrap scripts), so for
direct application writes the two coincide.

**[V] — expected identities for the four required paths:**

| Write path | `session_user` (authenticated login) | `current_user` (effective, during function **and** its fired triggers) |
| --- | --- | --- |
| Direct application `UPDATE` | the application login (`ponte_app_login` in provisioned environments — `docs/PHASE2C2B_PRIVILEGE_MODEL.md:126–134`; locally the `DATABASE_URL` identity, which may differ) | **same as `session_user`** (no `SET ROLE` in application request paths). Note: under the provisioned matrix this write is denied (`42501`) and never reaches a trigger — category 2 |
| `ponte_record_anchor_signed` | the invoking login — expected **`ponte_anchor_operator`** when driven by the operator client (`scripts/anchor-operator.ts:47`; admin/test callers differ and will show their own login) | **`ponte_anchor_transition`** (SECURITY DEFINER owner; NOLOGIN, so it can never appear as `session_user`) |
| `ponte_mark_anchor_submitted` | as above — expected **`ponte_anchor_operator`** | **`ponte_anchor_transition`** |
| `ponte_anchor_confirm` | **`ponte_anchor_confirmer`** — the only EXECUTE grantee; the store pins it in the URL and asserts `current_user` on first use (`confirmation-store.ts:53,37–40`) | **`ponte_anchor_confirm`** (SECURITY DEFINER owner after the 018 transfer, `018:371–372`) |

**[V] — related path for completeness:** fixture/admin elevation connects
as `ponte_migrator` and executes `SET LOCAL ROLE ponte_owner`
(`tests-backend/helpers/admin-database.ts`), so those writes show
`session_user = ponte_migrator`, `current_user = ponte_owner`.

**[R] — normative requirement for the audit table:** it must record **both**
columns on every captured transition. `session_user` alone cannot
distinguish "the operator invoked a lifecycle function" from "the definer
role acted"; `current_user` alone cannot say which login is accountable.
Because NOLOGIN roles can never be a `session_user`, an audit row whose
`session_user` is a NOLOGIN role is itself an anomaly worth asserting
against in tests.

**[R] — how the audit can observe these identities:** the requirement
above is only satisfiable by a **SECURITY INVOKER** audit trigger function
(§6.3.1). The expected identities in the table are a **requirement, not a
guaranteed property of this document** — they become guaranteed only when
the execution-identity design below is implemented and tested in PR-E1
(blocking decision D1, §6.7).

### 6.3.1 Trigger-function execution identity: SECURITY INVOKER vs SECURITY DEFINER

**[V] — the PostgreSQL rule, and why SECURITY DEFINER fails here.** A
`SECURITY DEFINER` function executes with `current_user` set to **that
function's owner** for the duration of the call, and PostgreSQL exposes no
way to read the effective identity that was in force *before* that
rewrite — there is no "previous `current_user`". Consequently a
`SECURITY DEFINER` audit trigger function would record **its own owner**
as `current_user`, silently replacing the originating effective writer
identity (`ponte_anchor_transition`, `ponte_anchor_confirm`, `ponte_owner`,
…) that §6.3 requires. That failure mode must not be assumed away: the
originating identity is only observable while it is still the *current*
effective identity.

**[R] — viable design (PR-E1 input, not implemented):**

1. **SECURITY INVOKER audit trigger function** on `evidence_outbox` (the
   default mode). It executes as the effective identity already in force
   at fire time, so inside it `current_user` *is* the originating writer
   identity of §6.3 and `session_user` is the connection's login:
   - fired from inside `ponte_record_anchor_signed` /
     `ponte_mark_anchor_submitted` → `current_user = ponte_anchor_transition`,
     `session_user =` the invoking login (expected `ponte_anchor_operator`);
   - fired from inside `ponte_anchor_confirm` → `current_user = ponte_anchor_confirm`,
     `session_user = ponte_anchor_confirmer`;
   - fired by a direct or owner-elevated write → `current_user` equals the
     writing identity (§6.3, related path).
2. **Allowing the insert.** An invoker-mode trigger runs with the
   caller's privileges, so each identity that can write `evidence_outbox`
   must hold a **column-scoped `INSERT`** on the audit table:
   `ponte_anchor_transition`, `ponte_anchor_confirm`, and the
   administrative identity used by fixture reset. `ponte_app_login`,
   `ponte_anchor_operator` and `ponte_anchor_confirmer` receive **no**
   `INSERT` (their mutations execute as the definer roles above, which
   hold it), and `PUBLIC` is revoked.
3. **Candidate guard against direct inserts — not proof of provenance.**
   A `BEFORE INSERT` trigger on the audit table can reject *direct*
   inserts using `pg_trigger_depth()`: an insert issued outside any outer
   trigger arrives at depth 1 and fails a threshold set above it, so even
   an identity that legitimately holds `INSERT` (including the table
   owner) is stopped from inserting audit rows directly. What
   `pg_trigger_depth()` reports is only the **current trigger nesting
   level** — it does not identify which trigger initiated the nesting
   chain. A depth threshold alone therefore does **not** prove that an
   audit insertion originated specifically from the `evidence_outbox`
   trigger: an **alternative nested trigger chain** (a trigger on another
   table, a chain of function/trigger calls, a temporary-table trigger,
   …) that reaches the same depth would present the same depth
   signature. Whether any such alternative chain is reachable by an
   untrusted identity under the proposed privilege model is exactly what
   PR-E1 must demonstrate with the privilege inventory and negative tests
   in D1/D3 (§6.7) — **this document does not claim it is impossible.**
   The guard is a candidate mechanism against direct inserts, not an
   independently sufficient proof of trigger provenance; if it cannot
   satisfy the D1/D3 requirements, a **stronger provenance mechanism must
   be designed before PR-E1 implementation begins**.
4. **Write protection.** No runtime identity ever holds `UPDATE`,
   `DELETE` or `TRUNCATE` on the audit table; grants follow the
   drift-repair pattern (explicit `REVOKE` before exact re-grant —
   `docs/PHASE2C2B_PRIVILEGE_MODEL.md:119–124`), and `EXECUTE` on the
   trigger functions is revoked from `PUBLIC` following the existing
   trigger-function hardening precedent
   (`docs/PHASE2C2B_PRIVILEGE_MODEL.md:104–117`).
5. **Identity capture ≠ origin authentication [V]/[R].** The SECURITY
   INVOKER design (point 1) *preserves* the effective writer identity —
   it is a faithful read of the identity in force at fire time. It does
   **not** independently authenticate *where the audit insertion itself
   originated*. Origin is a separate write-authorisation question,
   addressed (subject to point 3's limitation) by the grant matrix and
   the candidate depth guard. The two properties must be specified,
   reviewed and tested as separate designs: a correct identity read says
   nothing about whether the row was forged through another path, and a
   provenance guard says nothing about whether the recorded identity is
   the one §6.3 requires.

**[O] — blocking for PR-E1 (D1/D3, §6.7):** the exact guard condition and
its `pg_trigger_depth()` threshold, the final column-scoped grant matrix,
executed confirmation of `pg_trigger_depth()` semantics on the supported
PostgreSQL versions (16 and 18), and — decisively — whether that depth
guard is sufficient provenance evidence at all (vs. requiring a stronger
mechanism, per point 3) must be settled by tests before PR-E1 begins.
Until then the §6.3 identities remain a requirement, not a guaranteed
property — no part of this document claims they are already enforced.

### 6.4 Proposed audit-table contract **[R] (PR-E1 design input, not implemented)**

**Ownership terminology — four distinct objects [V]/[O]:**

| Object | Owner today / proposed | Notes |
| --- | --- | --- |
| the `evidence_outbox` **table** | migrations execute under `SET LOCAL ROLE ponte_owner` (`scripts/migrate.ts:104`; `017` header), so provisioned schema objects are expected to be owned by `ponte_owner`; the Phase 2C.2A measurement recorded `tableowner = ponte` for the **local embedded** environment and explicitly does not describe production (`PHASE2C2A:640–646,697–702`) | production owner must be verified (P12) **[O]** |
| the **trigger object** on `evidence_outbox` | **not independently owned** — PostgreSQL's `pg_trigger` catalog records no owner column; a trigger is a dependent object of its table, and creating or dropping it is the **table owner's** privilege | never describe the trigger object as "owned by a role"; confirm catalog details on PG 16/18 during PR-E1 **[O]** |
| the **audit table** | proposed: owned by `ponte_owner`, *or* by a dedicated hardened NOLOGIN role with `ponte_owner` holding only the reset/administration rights it needs | **[O] — blocking decision D2 (§6.7)**; any new role is a provisioning change, out of scope for PR-D |
| the **audit trigger functions** (outbox row trigger + audit-table guard trigger) | proposed: created by `ponte_owner` (or the dedicated role); **SECURITY INVOKER** (§6.3.1); `EXECUTE` revoked from `PUBLIC` (`PHASE2C2B:104–117`) | effective identity inside an invoker function = `current_user` at fire time **[V]** |

- **Trigger:** row-level on `evidence_outbox` (at minimum `AFTER UPDATE`,
  so the committed new state is known; the same-transaction rule in §6.2
  applies), **SECURITY INVOKER** per §6.3.1; fires for **every** writer
  identity — including `SECURITY DEFINER` execution and owner-elevated
  writes.
- **Fields (minimum):** monotonic id; `captured_at` (database clock;
  `statement_timestamp()` vs `clock_timestamp()` **[O]**); `session_user`;
  `current_user` (both per §6.3); a **fixed operation identifier** — the
  trigger's `TG_OP`, the constant table name `evidence_outbox`, and, if
  adopted, a fixed per-function operation code (**[O]**: no such mechanism
  exists today — `SET LOCAL` / `set_config` appears nowhere in
  `src/server/anchor` or `src/server/evidence`, so attributing the exact
  lifecycle function would require each function to publish a fixed code;
  that is a PR-E1 code change, not a PR-D one); transaction id; row
  identity (`evidence_outbox.id`, evidence id); old/new
  `submission_state`; and before/after **digests** of the protected
  metadata tuple (next bullet).
- **Statement attribution — no raw SQL text [R]:** storing arbitrary
  statement text can capture sensitive literals or other application data
  (parameters, failure notes, payload material) and is unbounded; the
  fixed identifiers above, the writer identities and the row state are
  sufficient for attribution and match the fixed-vocabulary discipline of
  the anchor log sink (`submission-orchestrator.ts:42`). Raw statement
  text is **excluded** from the proposed contract.
- **Metadata integrity — presence alone is insufficient [V]/[R]:**
  present/absent flags cannot detect a change from one non-null value to
  another non-null value (e.g. one `confirmed_block_hash` replaced by a
  different one — both "present"). The contract therefore stores a
  **canonical, deterministic, domain-separated digest** of the protected
  before/after metadata tuple — `submission_state`, `confirmed_at`,
  `confirmed_block_number`, `confirmed_block_hash`, `attestor_address`,
  `transaction_hash`, `last_failure_*` (exact membership **[O]**) — as
  `before_digest` / `after_digest` (32 bytes each), using the
  domain-tagged, length-prefixed SHA-256 convention already established
  by `ponte_anchor_artifact_fingerprint` (`017:36,237` — "domain tag +
  length-prefixed OLD artifact values") and `commitmentDigest`
  (`anchor-verification.ts:176`, domain `ponte.anchor-commitment.v1`),
  with an explicit NULL marker so both presence and value are covered
  and sensitive fields are not duplicated into the audit row. Exact tuple
  membership, domain tag and encoding are **blocking design decision D4
  (§6.7)** for PR-E1.
- **Write surface:** `INSERT` only, column-scoped, granted solely to the
  identities named in §6.3.1; **no `UPDATE`, `DELETE` or `TRUNCATE`
  grant to any runtime role**; `PUBLIC` revoked; direct `INSERT`s further
  rejected by the *candidate* depth guard (§6.3.1 — trigger provenance
  remains subject to D1/D3); append-only immutability trigger
  following the `anchor_artifact_clearance` precedent (017:24,164) and the
  append-only `payment_events` pattern
  (`migrations/010_payment_provider_sandbox.sql:34–54`).
- **Fixture reset [V]/[R]:** suites reset `evidence_outbox` through ordered
  helpers whose lock order is a tested invariant
  (`docs/BACKEND_ARCHITECTURE.md:114`; `tests-backend/fixture-reset-lock-order.test.ts`);
  PR-E1 must extend both the reset order and that test to the audit table.
  Reset order, resetting identity and guard-trigger interaction are
  **blocking design decision D5 (§6.7)**.

### 6.5 What append-only does **not** buy (explicit limitation)

**[V]/[R]** An append-only table plus row triggers makes divergent writes
*detectable*; it does **not** make the database tamper-proof. A superuser or
a sufficiently privileged owner can `ALTER`/`DROP` the trigger, re-grant
itself, `UPDATE` or `DELETE` audit rows directly, or `TRUNCATE` — grants and
triggers are database objects under the same authority. The honest statement
(this document's normative wording): *Mechanism 2 raises the cost and
visibility of divergence for ordinary privileged writers; it is not a
countermeasure against the database superuser or the table owner.*

**[R] — separate requirement:** any tamper-evidence that must survive those
identities is an **external** mechanism — e.g. periodic export of an
order-dependent digest of the audit table, signed and held outside the
database (separate system, separate credentials). It is explicitly **not**
part of Mechanism 2 and must be scoped as its own future item if required.

### 6.6 Relationship to the worker

**[R]** Mechanism 2 must exist **before** the confirmation worker's first
write (roadmap §7): the worker introduces the first dedicated privileged
writer, and the audit is what makes any *other divergent writer*
retroactively visible from day one. PR-D defines this contract; PR-E1
implements it — only after the blocking decisions in §6.7 are resolved —
and PR-E2's worker tests assert that its writes appear in the audit with
the §6.3 identities.

### 6.7 Blocking design decisions for PR-E1 **[O]**

PR-E1 (the Mechanism 2 migration) **must not begin** until all five
decisions below are resolved in review and reflected in this document:

- **D1 — audit-function execution identity:** confirm the SECURITY
  INVOKER design of §6.3.1 point 1 (identity capture) with executed
  tests on PostgreSQL 16 and 18, and — as a separate determination —
  decide whether the *candidate* `pg_trigger_depth()` guard (point 3) is
  sufficient trigger-provenance evidence or a stronger provenance
  mechanism must be designed before PR-E1 implementation. No claim that
  the §6.3 identities are guaranteed may be made before D1 closes.
- **D2 — ownership model:** the four ownership roles of §6.4 — production
  verification of the `evidence_outbox` owner, the audit-table owner, the
  audit trigger-function owners, and the effective identity inside each —
  plus the final column-scoped grant matrix.
- **D3 — write protection:** `INSERT` grants, the *candidate* depth
  guard, `PUBLIC` and `EXECUTE` revocations, drift-repair verification,
  and the defined behaviour of any over-privileged writer that reaches
  the outbox trigger without an audit `INSERT` grant (fail closed by
  design **[R]**).

  **D1 and D3 close only with all of the following executed evidence:**

  1. an exact inventory of every role granted `INSERT` on the audit
     table;
  2. verification of which login identities can assume those roles,
     including `SET ROLE` paths and role memberships;
  3. verification of those identities' `CREATE` / `TRIGGER` privileges
     and temporary-table capabilities (a temporary-table trigger chain is
     one candidate alternative path reaching the same depth);
  4. a negative test attempting an audit insertion through an
     alternative nested trigger path at the same depth as the legitimate
     `evidence_outbox` trigger path;
  5. proof that an untrusted runtime identity cannot forge an audit
     record through either a direct `INSERT` or an alternative nested
     path.

  If the depth guard cannot satisfy (4)–(5), a stronger provenance
  mechanism must be designed and specified before PR-E1 implementation
  begins.
- **D4 — metadata integrity:** exact digest tuple membership, domain tag,
  NULL/encoding convention, and whether any raw field retention remains
  justified alongside the digests.
- **D5 — fixture-reset behaviour:** reset order and resetting identity
  for both tables, extension of the lock-order test
  (`docs/BACKEND_ARCHITECTURE.md:114`), and interaction with the audit
  guard trigger.

---

## 7. Outstanding prerequisites and staged roadmap

### 7.1 Prerequisites **[V]** (all verified at `c76bf16`)

| # | Prerequisite | Status | Source |
| --- | --- | --- | --- |
| P1 | Independent review of the committed Registry deployment manifest | **outstanding**; manifest exists and operator RPC verification passed, but independent review is not recorded | `contracts/ponte-registry-deployment-manifest.json`; `trusted-reader-config.ts` |
| P2 | Internal manifest loader keeping the no-input contract | **implemented**; resolver validates committed manifest/build identity without caller-supplied address/config | `trusted-reader-config.ts`; `chain-reader-runtime.ts` |
| P3 | Production reader construction site | **runtime construction available** from pinned configuration; no application route/worker invokes it | `chain-reader-runtime.ts`; call-path audit |
| P4 | Confirmation worker process | does not exist | `docs/BACKEND_ARCHITECTURE.md:114`; `docs/RENDER_STAGE_A_DEPLOYMENT_RUNBOOK.md:410` |
| P5 | Confirmable-row enumeration query | missing (index support exists) | `anchor-confirmation.ts:98`; `migrations/003_route_decision_evidence.sql:135–137` |
| P6 | Fixture-reset synchronization revisited before any concurrent worker | documented blocker, not done | `docs/BACKEND_ARCHITECTURE.md:114` |
| P7 | Mechanism 2 write-audit | not implemented | `docs/PHASE2C2A_TRUSTED_ARBITRUM_READER.md:692–695` |
| P8 | Executed success-path coverage (8 `SEAL_BLOCKED` + 8 `NEEDS_OPERATOR_READER` skips) | blocked on a genuine operator-pinned reader | `tests/evidence/trusted-authorization.test.ts:177`; `tests-backend/evidence-anchor-confirmation.test.ts:376` |
| P9 | Reconcile/reorg client wiring | DB-ready, client-unwired | §1.5 |
| P10 | Post-confirmation reorg monitoring | absent (acknowledged residual) | `PHASE2C2A:728–729` |
| P11 | `PONTE_ANCHOR_CONFIRMATION_DATABASE_URL` provisioning per environment | role exists; URL provisioned nowhere (no production op now) | `confirmation-store.ts:17,60–61` |
| P12 | Production privilege-model inspection (hosted identities) | unknown — local measurements do not transfer | `PHASE2C2A:697–702` |
| P13 | Production endpoint policy (the endpoint is trusted by design) | constant exists; pinning decision pending | `trusted-reader-config.ts:62`; `PHASE2C2A:727` |
| P14 | Key-rotation story for the pinned bytecode hash | documented as absent (reviewed artefact + code change) | `PHASE2C2A:743–744` |

### 7.2 Staged implementation roadmap **[R] (normative sequence)**

| Stage | PR | Content | Acceptance criteria |
| --- | --- | --- | --- |
| 1 | **PR-D** (this document) | Architecture + security design, documentation only | Review-approved; all statements trace to source; fail-closed language preserved; CI green; **not merged without review** |
| 2 | **PR-E1** | Mechanism 2 migration + audit tests (§6 contract), **only after §6.7 decisions D1–D5 are resolved** | SECURITY INVOKER audit path captures both §6.3 identities for every committed transition (executed tests, PG 16 + 18); trigger provenance proven per the D1/D3 executed-evidence list (INSERT-grant inventory, role-assumption + `CREATE`/`TRIGGER`/temp capability verification, alternative nested-path negative test, no-forge proof); digests detect non-null→non-null metadata changes; no raw SQL text stored; permission-denied attempts **not** claimed as captured (documented as out of row-trigger scope); append-only enforced by grants + triggers with no runtime `UPDATE`/`DELETE`/`TRUNCATE`; fixture reset + lock-order test extended; provisioning catalogue updated; pg16+18 green; no new skips |
| 3 | **PR-E2** | Confirmable-row enumeration + **dormant** worker skeleton (§5 gates, exit codes, log discipline) | Refuses before any work when any gate fails; enumeration is read-only and index-backed; `CONFIG_MISSING`/`null`-reader/missing-URL all yield refusal; unit + integration green; concurrency with fixture reset still not enabled (P6) |
| 4 | **PR-E3** | Independent manifest review, then trusted-reader activation and success-path coverage | Do not activate until the committed Sepolia manifest is independently reviewed; preserve no-input resolver contract; eliminate P8 success-path skips with executed passing coverage; manifest parity green; no env/flag bypass. The missing-manifest prerequisite is satisfied; independent review and safe activation remain open |
| 5 | **PR-E4** | Reconciliation + reorganisation handling (wire §4.2 vocabulary; decide post-confirm monitoring) | `confirmed` unreachable via reconcile (tested); budgets/windows/observed-hash enforced; policy documented |
| 6 | **PR-E5** | Separately authorised operational enablement | Separate approval; URL provisioning; production privilege inspection (P12); scheduling; still Arbitrum Sepolia only; no claim of live funds |

**Hard gates [V/R]:** PR-E1 must not begin until PR-D is reviewed and
approved **and** the five blocking design decisions in §6.7 (execution
identity, ownership model, write protection, metadata integrity,
fixture-reset behaviour) are resolved and reflected in this document.
PR-E3 must not begin until a real, independently reviewed manifest
exists — this document creates no authority for one. No stage may weaken
a fail-closed condition listed in §2.2.

---

## 8. Security boundaries, role separation and known limitations

### 8.1 Role separation **[V]**

| Role | Attributes | Surface |
| --- | --- | --- |
| `ponte_anchor_operator` | LOGIN, NOINHERIT, leaf | `SELECT` projections + `EXECUTE` on the six lifecycle functions; **no** `UPDATE`/`TRUNCATE` on lifecycle tables (asserted, `database-provisioning.ts:3360`) |
| `ponte_anchor_transition` | NOLOGIN, NOINHERIT, leaf | owner of the PR-A functions; column UPDATE on the 15 lifecycle columns, **never** confirmation metadata columns (017:1686–1691) |
| `ponte_anchor_confirm` | NOLOGIN, hardened | owner of `ponte_anchor_confirm(...)`; exact column matrix (018:310–316) |
| `ponte_anchor_confirmer` | LOGIN, NOINHERIT, leaf | **only** `EXECUTE` on `ponte_anchor_confirm(...)`; zero table privileges (018:408–565) |
| application login (`ponte_app_login`) | provider-managed | outbox projection: `SELECT` 3 columns, `INSERT` 2 columns, **no `UPDATE`**, no confirmation-column reads (`PHASE2C2B_PRIVILEGE_MODEL.md:43–44,86–99`) |

### 8.2 Trust boundaries **[V]**

1. **RPC endpoint** — trusted; not a light client; no inclusion or
   commitment proofs; a compromised endpoint can answer consistently and
   lie. Pinning removes the *caller* from the trust path, not the endpoint
   (`trusted-reader.ts:23–31`; `PHASE2C2A:727`).
2. **Manifest reviewer** — the sole future source of address, bytecode hash
   and attestor; both resolvers take no input, so no request, environment
   variable or CLI can mint that authority (§2.2).
3. **Identity tiers** — confirmer (EXECUTE-only) < function owners (NOLOGIN,
   column-scoped) < operator (SELECT+EXECUTE) < app login (projection-scoped)
   < owner/superuser (§8.1).
4. **Module-privacy capability** — WeakMap reader registration and branded
   config; *not* a process boundary: a compromised dependency inside the
   server process could reach module internals (`PHASE2C2A:736–737`).
5. **Test-brand separation** — test-scoped brands refused unconditionally;
   no flag exists (§2.2).

### 8.3 Known limitations (unchanged by this document) **[V]**

From `docs/PHASE2C2A_TRUSTED_ARBITRUM_READER.md:725–751` and this audit:

- The Registry is deployed on Arbitrum Sepolia, but no application reader/worker invokes it and no application evidence is anchored. No live application anchoring claim is possible. Independent manifest review remains outstanding.
- Endpoint trust; no reorg monitoring after confirmation (:727–729).
- Database provenance gap open until Mechanism 2: a direct writer *with
  table privileges* can still forge `confirmed`; the provisioned app login
  cannot (§6.2), but owner/superuser/over-privileged identities can
  (:730–731).
- Manifest validation is a deliberate second implementation kept honest by
  the parity matrix, not by import (:733–735; §2.1).
- Module privacy is not a process boundary (:736–737).
- No key rotation story for a pinned bytecode hash (:743–744).
- The authorization **success path is untested** — 8 + 8 skips (P8);
  passing tests do not demonstrate it works (:745–751).
- Production privilege model unknown (P12); local embedded Postgres
  measurements do not describe production (:697–702).

### 8.4 Explicit non-claims

**[V]** This document: does not deploy or interact with any Registry; makes
no RPC call; changes no configuration, role or privilege; does not implement
a worker or Mechanism 2; does not claim PONTE is on-chain integrated; and
does not permit merging or starting any PR-E stage as part of PR-D.

---

## 9. Verification index (selected load-bearing statements → source)

| Statement | Source |
| --- | --- |
| `confirmed` reachable only from `submitted` | `migrations/017_anchor_submission_recovery.sql:305–310` |
| `confirmed` never written by PR-A functions | `migrations/017_anchor_submission_recovery.sql:56–58` |
| only sanctioned `confirmed` write is `ponte_anchor_confirm` | `migrations/018_anchor_confirmation_boundary.sql:23–30`; `docs/PHASE2C2A_TRUSTED_ARBITRUM_READER.md:673–679` |
| operator EXECUTE on exactly six functions | `src/server/database-provisioning.ts:184–194,2468,3240–3246` |
| confirmer: EXECUTE only, leaf, no table privileges | `migrations/018_anchor_confirmation_boundary.sql:408–565` |
| Trusted reader configuration is loaded from committed deployment records (post-deployment update) | `src/server/evidence/trusted-reader-config.ts`; `contracts/ponte-registry-deployment-manifest.json` |
| `CONFIG_MISSING` unconditional (operator) | `src/server/anchor/operator-config.ts:54–55` |
| reader resolver returns `null`, no bypass | `src/server/evidence/chain-reader-runtime.ts:41–57,15–33` |
| confirmation URL mandatory, principal-pinned, no fallback | `src/server/evidence/confirmation-store.ts:17,22–24,60–61` |
| 9-step acquisition, `finalized`-only, no fallback | `src/server/evidence/trusted-reader.ts:1–31` |
| receipt success + event uniqueness + six-field match | `src/server/evidence/anchor-verification.ts:379–493` |
| four confirmation gates + commitment equality | `src/server/evidence/anchor-confirmation.ts:229–348` |
| reconcile vocabulary, windows, budgets; never `confirmed` | `migrations/017_anchor_submission_recovery.sql:1245–1500` |
| app outbox projection: no `UPDATE`, no `submission_state` INSERT | `docs/PHASE2C2B_PRIVILEGE_MODEL.md:43–44,86–99` |
| fixture-reset lock-order precondition for a worker | `docs/BACKEND_ARCHITECTURE.md:114` |
| Mechanism 2 not implemented | `docs/PHASE2C2A_TRUSTED_ARBITRUM_READER.md:692–695` |
| audit-identity expectations (`session_user`/`current_user`) | `scripts/migrate.ts:104`; `scripts/database-operation-runner.ts:116`; `migrations/018_anchor_confirmation_boundary.sql:371–372`; `src/server/evidence/confirmation-store.ts:37–40` |
| trigger-function hardening precedent (`REVOKE EXECUTE … FROM PUBLIC`) | `docs/PHASE2C2B_PRIVILEGE_MODEL.md:104–117` |
| drift repair: explicit `REVOKE` then exact re-grant | `docs/PHASE2C2B_PRIVILEGE_MODEL.md:119–124` |
| domain-tagged, length-prefixed digest convention | `migrations/017_anchor_submission_recovery.sql:36,237`; `src/server/evidence/anchor-verification.ts:176` |
| no fixed operation-code mechanism in anchor/evidence code | verified absent at `c76bf16` (`SET LOCAL` / `set_config` absent from `src/server/anchor` and `src/server/evidence`) |
| trigger objects carry no independent owner (`pg_trigger` has no owner column) | PostgreSQL object model — confirm catalog details on PG 16/18 during PR-E1 (D2) |
| `pg_trigger_depth()` reports the current nesting level only — not which trigger started the chain; depth alone is not provenance proof | PostgreSQL built-in semantics — alternative-chain reachability must be demonstrated by the D1/D3 inventory and negative tests |
