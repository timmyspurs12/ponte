# PR-D — Trusted Confirmation Architecture and Security Design

> **Status: staged implementation tracker, updated after PR-E3 test work (PR #79).**
> PR-E1 is complete in PR #61: migration 019, audit capture/guard, privilege
> verification, PostgreSQL 16/18 coverage and fixture-reset integration are
> merged. PR-E2 adds bounded submitted-row enumeration and a single-shot
> confirmation-worker CLI. PR #79 adds executed trusted-authorization and backend
> confirmation success-path coverage using a synthetic loopback RPC fixture and
> disposable database. The operational confirmation pass remains code-gated off:
> no production enumeration, live RPC observation, confirmation write, schedule,
> or production activation is enabled.
>
> **Current reality at the original PR-D review baseline:** the Registry was not deployed and no manifest existed. **Deployment update (23 December 2026):** the Registry is now deployed on Arbitrum Sepolia; the canonical manifest/build identity are committed and the no-input trusted-reader resolver can construct a read-only reader from them. PR-E2 adds a manual CLI shell, but its code-held PR-E3 gate prevents row enumeration, RPC observations and confirmation writes. Independent manifest review remains outstanding; no application evidence has been anchored or confirmed. Arbitrum One/mainnet remain out of scope.

**Label convention** used throughout: **[V]** verified against the cited
implementation, migration or test evidence at the repository revision under review · **[R]**
recommendation, not yet implemented · **[O]** open decision requiring review.

**PR-E2 scope:** bounded read-only submitted-row enumeration, a read-only
confirmer-identity assertion, a manual single-shot dormant CLI, and focused
integration/smoke tests. No migration, role/privilege expansion, scheduling,
concurrent worker, runtime row enumeration, RPC read, confirmation write,
blockchain transaction or deployment activity. Target chain throughout is
**Arbitrum Sepolia only**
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
[the PR-E2 worker CLI shell exists — §5; its operational pass is code-gated off]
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

**[V]** Verified production boundaries that the design relies on: no raw
`UPDATE … SET submission_state = 'confirmed'` exists in `src/`. The only
`resolveEvidenceChainReader()` call site is the manual PR-E2 confirmation CLI;
it constructs the manifest-backed read-only reader but stops before any
`readAnchorObservation()` call. The CLI resolves
`PONTE_ANCHOR_CONFIRMATION_DATABASE_URL` through the dedicated confirmation
store and performs only its read-only principal assertion before the
code-held refusal gate. `confirmVerifiedAnchor` and
`runTrustedVerification` still have no operational production callers.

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

**[V]** The canonical Arbitrum Sepolia manifest and matching build identity
are committed under `contracts/`; the Registry is deployed at the pinned
address recorded in those artefacts. The runtime's no-input resolver loads
and validates them. Independent review of the committed manifest remains
outstanding (P1), so committed configuration must not be confused with
independent approval for operational confirmation.

### 2.2 Fail-closed configuration model (must be preserved unchanged)

**[V]** Production paths remain fail-closed at their respective boundaries:

| Resolver | Current behaviour | Source |
| --- | --- | --- |
| `resolveTrustedReaderConfig()` | takes **no input**; loads and validates the committed manifest/build identity against the fixed HTTPS RPC endpoint; independent manifest review remains outstanding | `trusted-reader-config.ts`; committed files under `contracts/` |
| `resolveEvidenceChainReader()` / `resolveTrustedEvidenceReader()` | constructs a read-only reader from that committed configuration; construction does not issue an RPC request. No caller can supply or override the pinned values | `chain-reader-runtime.ts`; PR-E2 CLI |
| `resolveAnchorOperatorConfig()` | returns `CONFIG_MISSING` unconditionally pending operator-specific review/approval and resolver activation; submission CLI refuses before claiming | `operator-config.ts`; `scripts/anchor-operator.ts` |
| `resolveAnchorConfirmationStore()` | requires `PONTE_ANCHOR_CONFIRMATION_DATABASE_URL`, pins `ponte_anchor_confirmer`, checks TLS and never falls back to `DATABASE_URL`; PR-E2 uses it for a read-only identity preflight only | `confirmation-store.ts`; `scripts/anchor-confirmation-worker.ts` |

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

1. `resolveTrustedReaderConfig()` must continue loading only the committed,
   server-controlled manifest/build identity; it accepts no argument,
   environment variable, CLI flag or request field. The separate independent
   review prerequisite (P1) must be recorded before operational confirmation.
2. `resolveEvidenceChainReader()` may construct the read-only reader from
   those pinned records, but construction must remain distinct from invoking
   `readAnchorObservation()`; no caller input may override the endpoint or
   Registry identity.
3. The confirmation URL remains mandatory and principal-pinned; no fallback
   to `DATABASE_URL`. PR-E2's manual CLI performs a read-only identity
   assertion, then refuses at its code-held gate.
4. No caller input, environment variable, CLI argument or test fixture may
   manufacture production reader authority.
5. No raw application `UPDATE` may become an alternative confirmed-state
   write path; `ponte_anchor_confirm(...)` remains the only sanctioned
   writer of `confirmed`.
6. No document or code change may activate row enumeration, chain reads,
   signing, broadcasting or confirmation before the manifest-review,
   success-path, access-plan and concurrency gates are closed.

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

### 5.1 Shape **[V]/[R]**

PR-E2 adds `scripts/anchor-confirmation-worker.ts` as a **manual, single-shot
CLI**, following the refusal discipline of `scripts/anchor-operator.ts`.
It accepts no arguments, emits fixed-vocabulary JSON refusal events, and uses
exit codes `0` completed / `1` refused-or-failed / `2` usage. It is not a
daemon and no scheduler or recurring trigger is registered. Any future
scheduling belongs to separately authorised operational enablement (PR-E5).

### 5.2 Gate order (normative) **[V]/[R]**

The E2 CLI applies these gates in order:

1. **Reader configuration:** `resolveTrustedReaderConfig()` validates the
   committed manifest/build identity; `resolveEvidenceChainReader()`
   constructs the pinned reader without issuing an RPC request.
2. **Confirmation store:** `resolveAnchorConfirmationStore()` requires
   `PONTE_ANCHOR_CONFIRMATION_DATABASE_URL`, pins the confirmer principal and
   TLS policy, and never falls back to `DATABASE_URL`. The worker invokes the
   store's read-only `assertIdentity()`.
3. **Code-held operational gate:** `resolveApprovedConfirmationPass()`
   returns `null` in PR-E2. It cannot be changed by environment variable,
   feature flag or CLI argument. The CLI therefore refuses before row
   enumeration, RPC reads or confirmation writes until PR-E3 closes the
   independent manifest-review and trusted-authorization success-path gates.
4. **Future pass only:** `listSubmittedOutboxIds` →
   `readConfirmableOutboxRow` → `runTrustedVerification` →
   `confirmVerifiedAnchor`. This sequence is not invoked in PR-E2.

### 5.3 Submitted-row enumeration **[V]**

PR-E2 adds `listSubmittedOutboxIds(db, limit)` in
`src/server/evidence/anchor-confirmation.ts`. It performs a parameterised
`SELECT id FROM evidence_outbox WHERE submission_state = 'submitted' ORDER BY
id ASC LIMIT $1` using the application's existing read identity. Primary-key
ordering is deterministic; the query is bounded (default 25, maximum 100),
read-only, takes no row locks, and returns identifiers only. The three-column
app projection is unchanged; no confirmation fields, `next_attempt_at`, or
`created_at` are granted. The confirmer receives no table `SELECT`.
The function is implemented and tested but the dormant worker does not call
it. Its returned row count is capped; the query's actual access plan is not
yet proven to avoid a scan/sort at scale. The current
`evidence_outbox_ready(next_attempt_at, created_at, id)` index does not match
the primary-key-only ordering. Before any operational worker is enabled,
capture `EXPLAIN (ANALYZE, BUFFERS)` against representative, disposable
PostgreSQL 16 and 18 fixtures. If the plan is not acceptable, add a reviewed
partial index on `(id) WHERE submission_state = 'submitted'` and include its
provisioning/catalogue checks in a separate migration. Do not label this
enumeration index-backed until that evidence exists.

### 5.4 Dormancy and refusal table (required behaviour) **[V]/[R]**

| Condition | Required behaviour |
| --- | --- |
`resolveTrustedReaderConfig()` rejects malformed/missing committed artefacts | refuse; committed manifest is present and validates; independent review remains P1 |
`resolveEvidenceChainReader()` cannot construct a reader due invalid/missing pinned config | same |
| `PONTE_ANCHOR_CONFIRMATION_DATABASE_URL` absent | refuse; **no** `DATABASE_URL` fallback (existing test: `tests-backend/anchor-confirmation-boundary.test.ts:422`) |
| URL present but principal ≠ `ponte_anchor_confirmer` | refuse (`CONFIRMATION_URL_IDENTITY`) |
| `current_user` assertion fails on first use | refuse (`IDENTITY_MISMATCH`) |
| Verification typed failure for a row | record fixed failure vocabulary; never confirm; continue or exit per run policy |
| Any gate passes but capability/signer-style production capability is absent | treat as refuse — mirrors the PR-B capability gate |

**[V]** No configuration can enable the operational pass accidentally:
`resolveApprovedConfirmationPass()` returns `null` in PR-E2. There is no
`PONTE_*` environment variable, feature flag, test hook or CLI argument that
bypasses the code-held PR-E3 gate. The CLI constructs the trusted reader and
asserts the confirmer identity, but stops before enumeration or RPC.

---

## 6. Mechanism 2 — write-audit design (corrected)

### 6.1 What exists today

**[V]** Mechanism 2 is implemented by PR #61 and migration
`019_evidence_outbox_audit.sql`. The audit table, SECURITY INVOKER capture
trigger, depth-plus-identity guard, canonical digest, append-only privilege
surface, provisioning verification and fixture-reset integration are present.
PR #61 includes PostgreSQL 16/18 CI coverage. Mechanism 1 (role separation
via migration 018) and Mechanism 2 are implemented. The audit captures
committed row mutations; it does not claim to capture permission-denied
statements, and it is not tamper-proof against the trusted owner or a
database superuser.

### 6.2 Capture taxonomy — what a row-level trigger does and does not see

**[V]** This is the load-bearing correction to earlier shorthand. The
migration 019 row-level audit must be described by these four categories:

| # | Category | Captured by the row-level trigger in migration 019? | Why |
| --- | --- | --- | --- |
| 1 | **Successful row mutations** — `INSERT`, `UPDATE` or `DELETE` operations that pass permission checks and affect rows | **Yes** | PostgreSQL fires row triggers only after permission checks succeed and only for rows actually visited |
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

**[V] — implemented identity capture.** Migration 019's SECURITY INVOKER
capture trigger records both `session_user` and `current_user` for each
captured row mutation. This preserves the authenticated login and effective
writer identity established by the lifecycle function or direct writer.
The privilege and audit suites exercise the approved identity paths and the
untrusted alternative-trigger boundary on PostgreSQL 16 and 18. A NOLOGIN
role appearing as `session_user` would be anomalous and is covered by the
identity/privilege assertions.

### 6.3.1 Implemented trigger-function execution identity

Migration 019 implements the SECURITY INVOKER design. The capture trigger
records the login identity (`session_user`) and effective writer identity
(`current_user`) while the originating effective identity is still in force.
The migration provisions column-scoped audit INSERT grants to the four
approved writer identities and revokes PUBLIC access.

The audit-table guard requires both `pg_trigger_depth() >= 2` and
`current_user` in the fixed whitelist: `ponte_app_login`,
`ponte_anchor_transition`, `ponte_anchor_confirm`, and `ponte_owner`.
PR-E1 reproduced a bypass of a depth-only guard through a forged trigger at
the same nesting depth; the identity whitelist is an essential part of the
implemented guard. Tests cover direct INSERT denial, untrusted
alternative-trigger paths, and documented trusted-owner/writer-with-CREATE
residuals.

Audit insertion shares the outbox mutation's transaction. If audit capture
cannot insert its row, the originating mutation fails closed and rolls back.
The required PostgreSQL 16/18 CI matrix passed on PR #61.

### 6.4 Implemented audit-table contract (migration 019)

**Ownership.** Migrations execute under `SET LOCAL ROLE ponte_owner`.
The audit table, capture trigger function, guard trigger function and digest
function are owned by `ponte_owner`. The outbox trigger is a dependent
object of `evidence_outbox`; PostgreSQL does not store a separate trigger
owner.

**Capture.** An AFTER row trigger records committed INSERT, UPDATE and DELETE
operations on `evidence_outbox`. Each audit row includes the operation,
`session_user`, `current_user`, trigger depth, before/after JSON row states
and corresponding digests. The audit row commits or rolls back with the
mutation. Permission-denied statements, zero-row updates and TRUNCATE are not
captured by this row-trigger mechanism.

**Digest.** `ponte_evidence_outbox_digest(jsonb)` implements the frozen
`PONTE_EVIDENCE_OUTBOX_AUDIT_V1` format over eight fields, in order:
`submission_state`, `transaction_hash`, `confirmed_at`,
`confirmed_block_number`, `confirmed_block_hash`, `attestor_address`,
`last_failure_class`, and `last_failure_at`. It uses domain separation,
explicit null framing, canonical scalar encodings and PostgreSQL's built-in
SHA-256. The independent TypeScript oracle and frozen digest vectors are
covered by the audit-digest tests.

**Privileges and append-only behaviour.** Exactly the approved writer
identities receive column-scoped INSERT on the audit table; PUBLIC receives
nothing. Runtime roles receive no UPDATE, DELETE or TRUNCATE. The guard is
SECURITY INVOKER and checks trigger depth and writer identity. Provisioning
verifies ownership, trigger/function properties, ACLs, digest grants and
role boundaries. Fixture reset truncates `evidence_outbox_audit` immediately
after `evidence_outbox` in the approved lock order. A trusted owner or
database superuser can still alter/drop these protections or otherwise
tamper with the table.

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

**[V]/[R]** Mechanism 2 is deployed in migration 019, before any
confirmation worker is operational. PR-E2 adds only a dormant CLI shell;
it cannot enumerate or write. Any later operational pass must preserve the
audit trail, and successful confirmation writes must be tested for expected
§6.3 identities before scheduling or enablement.

### 6.7 PR-E1 design decisions — resolved by PR #61

All five blocking decisions were resolved and implemented in PR #61:

- **D1 — execution identity and provenance:** SECURITY INVOKER preserves
  `session_user` and `current_user`. A depth-only bypass was reproduced;
  the implemented guard combines trigger depth with the four-role identity
  whitelist. The audit-guard suite covers direct inserts, untrusted
  alternative-trigger paths and documented privileged residuals.
- **D2 — ownership:** migration 019 creates the audit table and functions
  under `ponte_owner`; migration/provisioning catalogue checks assert
  ownership and privilege surfaces.
- **D3 — write protection:** exact column-scoped grants, PUBLIC revocation,
  role-membership and CREATE/TEMP capability checks, transactional
  fail-closed capture, guard tests and provisioning drift repair are
  implemented.
- **D4 — metadata integrity:** the eight-field, domain-separated
  `PONTE_EVIDENCE_OUTBOX_AUDIT_V1` digest and canonical null/encoding rules
  are frozen in migration 019 and verified by digest tests.
- **D5 — fixture reset:** fixture helpers truncate the audit table immediately
  after `evidence_outbox`; the audit reset lock-order test covers the pair.

Evidence includes `migrations/019_evidence_outbox_audit.sql`,
`tests-backend/evidence-outbox-audit-guard.test.ts`,
`tests-backend/evidence-outbox-audit-privileges.test.ts`,
`tests-backend/evidence-outbox-audit.test.ts`,
`tests-backend/evidence-outbox-audit-digest.test.ts`, and
`tests-backend/fixture-reset-audit-lock-order.test.ts`. PR #61 includes
the required PostgreSQL 16/18 CI coverage. No duplicate audit migration is
required for PR-E2.

## 7. Outstanding prerequisites and staged roadmap

### 7.1 Prerequisites **[V]** (all verified at `c76bf16`)

| # | Prerequisite | Status | Source |
| --- | --- | --- | --- |
| P1 | Independent review of the committed Registry deployment manifest | **outstanding**; manifest exists and operator RPC verification passed, but independent review is not recorded | `contracts/ponte-registry-deployment-manifest.json`; `trusted-reader-config.ts` |
| P2 | Internal manifest loader keeping the no-input contract | **implemented**; resolver validates committed manifest/build identity without caller-supplied address/config | `trusted-reader-config.ts`; `chain-reader-runtime.ts` |
| P3 | Production reader construction site | **runtime construction available** from pinned configuration; no application route/worker invokes it | `chain-reader-runtime.ts`; call-path audit |
| P4 | Confirmation worker process | **dormant single-shot CLI implemented in PR-E2**; no scheduled or operational pass | `scripts/anchor-confirmation-worker.ts` |
| P5 | Confirmable-row enumeration query | **functional query implemented in PR-E2**; bounded ID-only result; actual index plan not yet verified; worker does not call it | `anchor-confirmation.ts:listSubmittedOutboxIds`; §5.3 |
| P6 | Fixture-reset synchronization before concurrent worker | documented blocker; no concurrent worker or scheduling enabled | `docs/BACKEND_ARCHITECTURE.md:114` |
| P7 | Mechanism 2 write-audit | **implemented in PR #61 / migration 019** | `migrations/019_evidence_outbox_audit.sql`; PR #61 tests |
| P8 | Executed trusted-authorization and backend confirmation success-path coverage | **implemented and passing in PR #79**: eight trusted-authorization tests and eight backend confirmation tests execute against a synthetic loopback RPC fixture and disposable database; this does not replace P1 or prove live-chain state | `tests/evidence/trusted-authorization.test.ts`; `tests-backend/evidence-anchor-confirmation.test.ts`; PR #79 |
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
| 2 | **PR-E1 — complete (PR #61)** | Migration 019, write-audit table, capture/guard triggers, canonical digest, exact grants, provisioning checks and fixture-reset integration | Merged; required PostgreSQL 16/18 CI coverage green; D1–D5 resolved and implemented (§6.7). |
| 3 | **PR-E2 — complete (PR #78)** | Bounded submitted-ID enumeration and manual, **dormant** worker CLI (§5) | Merged; ID-only read query with validated limit; confirmer principal assertion; fixed-vocabulary refusal and usage exits; code-held PR-E3 gate stops before enumeration, RPC reads or confirmation writes; no scheduler or concurrent worker. Index-plan evidence remains deferred to pre-activation review (§5.3). |
| 4 | **PR-E3 — test coverage merged; operational gate open** | Independent manifest review and trusted-reader success-path coverage | PR #79 executes and passes the trusted-authorization and backend confirmation success-path tests using synthetic fixtures. Preserve the no-input resolver; do not permit operational confirmation until P1 is independently approved, the P5 access plan is verified, and remaining operational gates are closed. No env/flag bypass. |
| 5 | **PR-E4** | Reconciliation + reorganisation handling (wire §4.2 vocabulary; decide post-confirm monitoring) | `confirmed` unreachable via reconcile (tested); budgets/windows/observed-hash enforced; policy documented |
| 6 | **PR-E5** | Separately authorised operational enablement | Separate approval; URL provisioning; production privilege inspection (P12); scheduling; still Arbitrum Sepolia only; no claim of live funds |

**Hard gates [V/R]:** PR-E1, PR-E2 and the PR #79 success-path test
coverage are complete. The confirmation worker's operational pass remains
code-gated off. **P1 remains outstanding:** do not activate trusted confirmation
until the committed Sepolia manifest has been independently reviewed and
approved. P5's submitted-row query plan must be verified on disposable
PostgreSQL 16/18 fixtures before operational enumeration. P6 remains a hard
gate before any concurrent worker or scheduling; P12 must be inspected in the
actual hosted environment before hosted operation. No stage may weaken a
fail-closed condition listed in §2.2.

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

- The Registry is deployed on Arbitrum Sepolia and the read-only reader can be constructed from its committed manifest. The PR-E2 CLI stops at its code-held gate; no operational chain observation or application confirmation is active. Independent manifest review remains outstanding.
- Endpoint trust; no reorg monitoring after confirmation (:727–729).
- Mechanism 2 is implemented by migration 019. It audits committed outbox row mutations and blocks untrusted direct/alternative-path audit inserts; it is not tamper-proof against the trusted owner or database superuser (§6.4–6.5). Hosted-role parity remains unknown (P12).
- Manifest validation is a deliberate second implementation kept honest by
  the parity matrix, not by import (:733–735; §2.1).
- Module privacy is not a process boundary (:736–737).
- No key rotation story for a pinned bytecode hash (:743–744).
- The authorization **success path has executed test coverage** since PR #79:
  eight trusted-authorization tests and eight backend confirmation tests pass
  against synthetic RPC responses and a disposable database. This exercises
  production code paths but does not establish live-chain correctness, replace
  independent manifest review (P1), or authorize operational use.
- Production privilege model unknown (P12); local embedded Postgres
  measurements do not describe production (:697–702).

### 8.4 Explicit non-claims

**[V]** PR-E2 adds a dormant single-shot worker CLI and bounded ID-only
enumeration. PR #79 adds passing test coverage using a synthetic loopback RPC
fixture and a disposable database; those tests do not perform a live RPC read,
submit a transaction, or activate the worker. The operational pass remains
code-gated off: no production enumeration, confirmation write, scheduler,
role/privilege expansion, or KMS activation is enabled. Mechanism 2 is
implemented by migration 019. This does not activate application anchoring,
claim live settlement, or place funds on Arbitrum One/mainnet.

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
| reader constructor uses committed config and causes no RPC until observation; PR-E2 CLI is its only consumer | `src/server/evidence/chain-reader-runtime.ts`; `scripts/anchor-confirmation-worker.ts` |
| confirmation URL mandatory, principal-pinned, no fallback | `src/server/evidence/confirmation-store.ts:17,22–24,60–61` |
| 9-step acquisition, `finalized`-only, no fallback | `src/server/evidence/trusted-reader.ts:1–31` |
| receipt success + event uniqueness + six-field match | `src/server/evidence/anchor-verification.ts:379–493` |
| four confirmation gates + commitment equality | `src/server/evidence/anchor-confirmation.ts:229–348` |
| reconcile vocabulary, windows, budgets; never `confirmed` | `migrations/017_anchor_submission_recovery.sql:1245–1500` |
| app outbox projection: no `UPDATE`, no `submission_state` INSERT | `docs/PHASE2C2B_PRIVILEGE_MODEL.md:43–44,86–99` |
| fixture-reset lock-order precondition for a worker | `docs/BACKEND_ARCHITECTURE.md:114` |
| Mechanism 2 implemented in migration 019; capture/guard/digest/privilege evidence | `migrations/019_evidence_outbox_audit.sql`; `tests-backend/evidence-outbox-audit-*.test.ts`; `tests-backend/fixture-reset-audit-lock-order.test.ts` |
| audit-identity expectations (`session_user`/`current_user`) | `scripts/migrate.ts:104`; `scripts/database-operation-runner.ts:116`; `migrations/018_anchor_confirmation_boundary.sql:371–372`; `src/server/evidence/confirmation-store.ts:37–40` |
| trigger-function hardening precedent (`REVOKE EXECUTE … FROM PUBLIC`) | `docs/PHASE2C2B_PRIVILEGE_MODEL.md:104–117` |
| drift repair: explicit `REVOKE` then exact re-grant | `docs/PHASE2C2B_PRIVILEGE_MODEL.md:119–124` |
| domain-tagged, length-prefixed digest convention | `migrations/017_anchor_submission_recovery.sql:36,237`; `src/server/evidence/anchor-verification.ts:176` |
| no fixed operation-code mechanism in anchor/evidence code | verified absent at `c76bf16` (`SET LOCAL` / `set_config` absent from `src/server/anchor` and `src/server/evidence`) |
| audit table/function ownership and outbox-trigger dependency | migration 019 and provisioning catalogue checks; PR-E1 PostgreSQL 16/18 tests |
| depth-only audit guard is insufficient; migration 019 combines trigger depth with a fixed writer-identity whitelist | `migrations/019_evidence_outbox_audit.sql`; `tests-backend/evidence-outbox-audit-guard.test.ts` |
