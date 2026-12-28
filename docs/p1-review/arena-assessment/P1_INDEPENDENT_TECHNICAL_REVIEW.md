# PONTE P1 Registry — Independent Adversarial Technical Review (Revision 2)

**Subject:** `PonteRouteDecisionEvidenceRegistry` at `0xf35e06d6c1c93be386f130c20b7ee57300a32a4e`
**Network:** Arbitrum Sepolia, chain ID 421614
**Deployment tx:** `0x00e7d71f…3c3c06`, block 340277748
**Review checkpoint:** block 341827131 (`0x145fde3b`), hash `0xb17d2c88…90e0d`
**Pinned review target:** commit `3ee4da962517f7c6b5f6d8da68bf23fd25317bff`
**Reviewer:** Arena Agent Mode (AI assistant). **This is not an independent human audit and is not approval.**
**P1 status:** remains `pending`. No reviewer, decision, signature or approval field has been filled.

---

## 0. Revision status and what changed

This revision was requested after the operator said an evidence archive (`ponte-p1-live-evidence.tar.gz`) had been attached. **The archive was not found in the sandbox.** Searches covered `/home`, `/tmp`, `/mnt`, `/data`, `/workspace`, `/uploads`, `/srv`, `/var/tmp`, `/root`, the Arena workspace, the repository, its `transfer/`, `docs-registry-deliverables/` and `p1-m3-remediation/` folders, and a filename and mtime scan for `*live-evidence*`, `SHA256SUMS.txt` and `OPERATOR-HANDOVER.md`. None was present. The absence is a sandbox fact, not a finding about the archive's validity. The archive's SHA-256 has therefore **not** been computed or compared, and nothing in it has been extracted or read.

Consequently:

- **Step 1 (archive verification): BLOCKED.** No hash, no extraction, no checksum verification, no handover inspection.
- **Step 2 (live-evidence reconciliation): BLOCKED.** No Tenderly, RPC, PublicNode, event-set or Sourcify raw response could be examined. No prior NOT VERIFIED finding was reassessed on the basis of archive contents.
- **Step 3 (Solidity reassessment): COMPLETED** offline against the pinned source and the local EVM harness.
- **Step 4 (PoC verification): COMPLETED.** Two harnesses were inspected and a second harness was added for the gaps found.
- **Step 5 (report update): COMPLETED** as this document, with blocked items left as blocked.

Live endpoints were not retried in this revision. In the previous revision, `sepolia-rollup.arbitrum.io/rpc`, `sepolia.arbiscan.io` and `sourcify.dev` returned no connection (HTTP 000), and `public-en.sepolia.arbitrum.io` failed DNS resolution. The sandbox has outbound access only to GitHub, npm and PyPI hosts, so these failures are environmental restrictions.

An untracked workspace folder, `docs-registry-deliverables/p1-evidence/`, contains `verify-deployment-live.json`, `build-identity-rebuilt.json`, `expected-values.json`, `forge-test.log`, `slither-summary.log` and similar files (dated Dec 28 07:05). **These are not the operator archive**, their provenance is unknown, and they were **not** used as evidence in this revision.

**Action needed from the operator:** re-attach `ponte-p1-live-evidence.tar.gz`, or give an absolute workspace path to it. Then this review can compute the SHA-256 and run Steps 1 and 2.

---

## 1. Methodology and evidence categories

Every item below is labelled with one of three evidence categories:

- **[OP]** Operator-supplied material, as described in the operator packet or task text. Not retrieved by this review.
- **[AR-REB]** Reproduced by Arena's own offline recompilation of the pinned source.
- **[AR-EVM]** Executed by Arena in a local EVM (`@ethereumjs/evm` 10.2.0, chain ID 421614, Prague). This is **not** the Arbitrum Sepolia execution environment and is **not** deployed-chain evidence.

Statuses: PASS, FAIL, NOT VERIFIED, INCOMPLETE, NOT APPLICABLE. Severity: CRITICAL, HIGH, MEDIUM, LOW, INFORMATIONAL.

Raw outputs: `p1-evidence-packet/independent-review-raw/`.

---

## 2. Summary of findings and statuses

| ID | Area | Status | Severity | Evidence |
|---|---|---|---|---|
| TI-1 | Pinned artefact hashes at `3ee4da9` | PASS | INFORMATIONAL | AR-REB (`git show \| sha256sum`) |
| TI-2 | `origin/main` drift from pinned target | PASS (pin held) | MEDIUM | AR-REB (git diff) |
| TI-3 | Operator archive present; SHA-256 match | NOT VERIFIED (archive not found) | HIGH | §3 |
| TI-4 | Archive internal SHA256SUMS entries | NOT VERIFIED (blocked by TI-3) | HIGH | §3 |
| DEP-1 | On-chain code, deployment tx and receipt | NOT VERIFIED | HIGH | [OP] only, unreadable |
| DEP-2 | Deployed runtime hash equals manifest (offline) | PASS (local EVM) | INFORMATIONAL | AR-EVM V-1 |
| SRC-1 | Sourcify matchId 64041134 (exact, creation, runtime) | NOT VERIFIED | HIGH | [OP] only, unreadable |
| SRC-2 | Exact source comparison at `3ee4da9` | PASS (offline rebuild) | INFORMATIONAL | AR-REB |
| BLD-1 | Reproducible build at `3ee4da9` | PASS (offline) | INFORMATIONAL | AR-REB |
| BLD-2 | Compiler binary provenance | INCOMPLETE | LOW | not compared upstream |
| HIST-1 | Historical state at block 341827131 | NOT VERIFIED | HIGH | [OP] only, unreadable |
| EVT-1 | Full on-chain event history | NOT VERIFIED | HIGH | [OP] only, unreadable |
| EVT-2 | Constructor events (topics asserted) | PASS (local EVM) | INFORMATIONAL | AR-EVM V-2, V-3 |
| EVT-3 | `EvidenceAnchored` emission (topic0, indexed payloadHash) | PASS (local EVM) | INFORMATIONAL | AR-EVM V-8 |
| SOL-P1 | Role boundaries (attestor, admin, pending admin) | PASS (local EVM) | INFORMATIONAL | AR-EVM R-1..R-5, L1-5, V-6 |
| SOL-P2 | Sequence and continuity | PASS (local EVM) | INFORMATIONAL | AR-EVM S-1..S-7 |
| SOL-P3 | Constructor chain-ID and role-overlap guards | PASS (local EVM) | INFORMATIONAL | AR-EVM C-1, C-2 |
| SOL-P4 | Attestor revocation and re-add | PASS (local EVM) | INFORMATIONAL | AR-EVM V-4..V-7 |
| SOL-F1 | Cross-attestor evidence-ID first-claim (squatting) | Design property; **conditional** | **LOW** as deployed; MEDIUM if a second attestor is added (was MEDIUM) | AR-EVM F1-1..F1-4 |
| SOL-F2 | Pending admin cannot be cleared to zero | Design property | **LOW** (unchanged; wording corrected) | AR-EVM F2-1..F2-5 |
| SOL-F3 | Admin-key loss: admin-gated functions unavailable | Design property | **LOW** for admin loss alone (was MEDIUM); compound scenario noted | AR-EVM F3-1..F3-5 |
| SOL-F4 | Payload content not verified on chain | NOT APPLICABLE (documented) | INFORMATIONAL | source NatSpec |
| SOL-F5 | Chain-ID check only at construction | PASS (no replay path identified) | INFORMATIONAL | source review |
| TEST-1 | Repository Solidity test suite | NOT VERIFIED (not run; no Foundry) | MEDIUM | — |
| TEST-2 | Harness coverage gaps (PoC) | INCOMPLETE (closed in part by poc2) | LOW | §8 |
| EV-1 | Manifest `sourceVerification.status: verified` | NOT VERIFIED | HIGH | [OP] claim |
| EV-2 | Approval JSON fingerprints vs pinned manifest and build identity | PASS | INFORMATIONAL | AR-REB (canonical hash) |
| EV-3 | Approval JSON on `origin/main` (no approval recorded) | PASS (observed) | INFORMATIONAL | AR-REB (git show) |
| EV-4 | Operator handover claims | NOT VERIFIED (archive not found) | HIGH | §3 |
| EV-5 | Gate design on `origin/main` | INCOMPLETE (grep only) | LOW | not executed |

---

## 3. Archive validation (Step 1) — BLOCKED

| Check | Expected | Result |
|---|---|---|
| Archive present | `ponte-p1-live-evidence.tar.gz` | **Not found** |
| SHA-256 | `b08d2d61d9d1e09f31fdbe15af578a327b5f7579f0bea0ffbf67a8d1049b423a` | **Not computed** (no file) |
| Extraction | to a temporary review directory | **Not performed** |
| `SHA256SUMS.txt` entries | every entry verified | **Not performed** |
| `OPERATOR-HANDOVER.md` | inspected | **Not performed** |
| Underlying JSON | inspected | **Not performed** |

The hash mismatch procedure in the brief (stop and investigate) has **not** been triggered, because no hash was computed. The archive is not treated as invalid.

Operator-supplied material used in this revision (from the operator packet and the task text, not retrieved here): the deployment tx and block, the checkpoint number and hash, the matchId 64041134, the `verified` manifest status, and the handover content. All of these remain **[OP]** and **NOT VERIFIED**.

---

## 4. Live-evidence reconciliation (Step 2) — BLOCKED

Each item was checked against what can be done without the archive.

| Item | Raw evidence in hand? | Status |
|---|---|---|
| Tenderly historical state at 341827131 | No | NOT VERIFIED |
| Deployment tx and receipt, official Arbitrum RPC | No | NOT VERIFIED |
| Deployment tx and receipt, PublicNode | No | NOT VERIFIED |
| Event sets from the three providers | No | NOT VERIFIED; cannot compare providers |
| Sourcify minimal and full responses | No | NOT VERIFIED |
| Exact source comparison at `3ee4da9` | Partly: offline source hash and rebuild (SRC-2) | PASS for the offline rebuild; the comparison against Sourcify's stored source is NOT VERIFIED |
| Checkpoint block number and hash | Number is `341827131` = `0x145fde3b`; hash only from [OP] | Number consistent; hash NOT VERIFIED |
| SHA-256 evidence inventory | No | NOT VERIFIED |

**Prior NOT VERIFIED findings that could be reassessed with raw evidence, and their status now:** DEP-1, SRC-1, HIST-1, EVT-1 and EV-1 remain NOT VERIFIED. Each needs the archive or a live re-run. Nothing has been converted to PASS.

Independent reproduction in this revision is limited to offline items. It does not include any live RPC, explorer or Sourcify response.

---

## 5. Offline verification of pinned artefacts and build

### TI-1 — Pinned artefact hashes — PASS — INFORMATIONAL [AR-REB]
- `contracts/src/PonteRouteDecisionEvidenceRegistry.sol` `27170a20…4b51b`
- `contracts/ponte-registry-deployment-manifest.json` `9f8057ae…2010`
- `contracts/ponte-registry-build-identity.json` `11b4b375…e338`
- `contracts/foundry.toml` `40bea580…9e59`

### TI-2 — `origin/main` drift — PASS (pin held) — MEDIUM [AR-REB]
- `origin/main` = `5e605f7`, four commits ahead of `3ee4da9`. The Solidity source, manifest, build identity and `foundry.toml` are unchanged. Application-layer evidence code, the approval JSON (created on main) and docs changed.
- This review stays pinned to `3ee4da9`. Any approval record must name the pin explicitly.

### SRC-2 / BLD-1 — Exact source and reproducible build — PASS (offline) — INFORMATIONAL [AR-REB]
Independent recompilation: `p1-evidence-packet/independent-review-raw/build.cjs` and `build.out`, using `solc` 0.8.28+commit.7893614a from `contracts/node_modules/solc`, optimizer on with 200 runs, EVM `prague`, default IPFS metadata.

| Artefact | Result | Build identity |
|---|---|---|
| Creation, 2593 bytes | keccak `0x940b3099535852d50430c006678e4d35aafd493e6659bda1250e5f6ea9d56573` | matches |
| Runtime, 2131 bytes | keccak `0x4ee5b039c8cc55805c1b22d97eab5f3165693c3baa8bffb11d540c7fc0483345` | matches; manifest runtime hash matches |
| `bytecodeHash: none` (control) | 2552 / 2090 bytes; different | expected to differ, confirms IPFS setting is part of identity |

The operator's `raw/rebuilt-creation.hex` also hashes to `0x940b3099…`, and `raw/rebuilt-runtime.hex` to `0x4ee5b039…`, so the operator rebuild and this rebuild are byte-identical. This is a consistency check, not an independent origin for the operator's file.

### BLD-2 — Compiler provenance — INCOMPLETE — LOW
`soljson.js` SHA-256 `9ef37cc1…3861970` has been recorded but not compared with an upstream solc 0.8.28 release checksum.

### EV-2 — Approval fingerprints — PASS — INFORMATIONAL [AR-REB]
On `origin/main`, the approval JSON records `deploymentManifest` `0faddb6e…8fcdf` and `buildIdentity` `a33696a3…8efa`. These equal the SHA-256 of the sorted-keys compact canonical JSON of the pinned manifest and build identity. The raw file hashes differ, so the record uses canonical hashing. Consistent.

### EV-3 — Approval state — PASS (observed) — INFORMATIONAL [AR-REB]
`decision: "pending"`, `reviewer: null`, `decidedAt: null`, `approvalReference: null`, `authentication: null`. The file does not exist at `3ee4da9`. P1 remains pending.

---

## 6. Local EVM verification of runtime, constructor and events

Harness: `harness.cjs` and `poc.cjs` (27 checks), and `poc2.cjs` (23 checks, added in this revision). Both load the pinned creation bytecode from `raw/rebuilt-creation.hex` (hash verified above) and append `abi.encode(administrator, initialAttestor)` from the manifest roles. The constructor arguments are `0xbBa605128ce1C3f0D2ED078b09e2330B6c9DFe4A` and `0x0dff874a01a2ca7b95b534bae649facb3c6affff`.

### DEP-2 — Deployed runtime hash (local) — PASS — INFORMATIONAL [AR-EVM]
V-1: runtime returned by the constructor hashes to `0x4ee5b039…7345` (2131 bytes), equal to the manifest's `runtimeBytecodeHash`. This is a local execution result, not on-chain code.

### EVT-2 / EVT-3 — Constructor and anchor events — PASS (local) — INFORMATIONAL [AR-EVM]
- V-2: constructor emits `AdminTransferred` (topic0 `0xf8ccb027…`) then `AttestorSet` (topic0 `0xef9cbc9f…`), both asserted.
- V-3: `AdminTransferred.newAdmin` equals the manifest administrator.
- V-8: `EvidenceAnchored` topic0 `0x6bd4f5c0…` (keccak of the event signature, checked against the computed signature hash) and the indexed `payloadHash` equal the expected value.

Local event checks do not establish the on-chain event history (EVT-1 remains NOT VERIFIED).

---

## 7. Solidity reassessment (Step 3)

Source: `3ee4da9:contracts/src/PonteRouteDecisionEvidenceRegistry.sol`, 172 lines, Solidity 0.8.28, no external calls, no ETH handling, no upgrade mechanism.

**Deployed role configuration (from the manifest, not yet confirmed on chain):** one administrator, `0xbBa605…DFe4A`, and one attestor, `0x0dff874a…affff`. Evidence in this review shows the registry as deployed has a single attestor and no second attestor **unless the admin has since added one**. That live attestor set is part of the NOT VERIFIED EVT-1 / HIST-1 checks.

### SOL-F1 — Cross-attestor evidence-ID first-claim — **LOW** as deployed (was MEDIUM); conditional MEDIUM

**Mechanism (confirmed locally, F1-2 and F1-3):** `_evidenceHeads` is keyed only by `evidenceId`. Any address that passes `isAttestor` can anchor sequence 1 on any unused ID. Once written, the head belongs to that ID, and the intended attestor is refused with `InvalidSequence`.

**Is it exploitable as deployed?** Not by an outsider: a non-attestor is refused with `Unauthorized` (F1-1). With exactly one attestor, there is no second writer who could pre-empt that attestor's own IDs. The risk exists only if at least one more attestor is authorised.

**Who must act for the risk to exist?** The admin must add a second attestor (`setAttestor`), or an existing attestor key must be compromised (the attacker then needs an attestor key, which is a stronger precondition than any outsider's).

**Does revocation fix it?** No. Revoking the squatting attestor leaves the head unchanged (F1-4). The registry is append-only, and there is no admin reset, so a squat cannot be removed on chain.

**Is it a defect?** It is a property of the first-claim model, not a bug in the checks. The source NatSpec describes attestor-authored commitments but does not state that IDs are namespaced per attestor. Whether this is acceptable depends on how evidence IDs are derived off chain: if IDs are derived from the attestor's own identity, a squat is harmless to the intended payload, but this is not established by the source.

**Severity and reasoning:** LOW for the registry as deployed, which has one attestor and no outsider path. The finding becomes MEDIUM once a second attestor is authorised, unless the ID scheme is namespaced per attestor.

**Remediation options:** namespace heads by `(attestor, evidenceId)`; derive IDs from the attestor address; or formally commit to a single-attestor deployment. Each of these changes the contract and requires a new deployment and review target. None is applied here.

### SOL-F2 — Pending administrator cannot be cleared — **LOW** (unchanged; wording corrected)

**Corrected statement:** a pending administrator *cannot be cleared to zero and cannot be cancelled by the admin's own address*, but *can be overwritten* by a new valid proposal.

Confirmed locally:
- F2-1: the admin replaces a pending candidate by proposing another address; the new candidate is stored.
- F2-2: `proposeAdmin(0)` reverts with `ZeroAddress`.
- F2-3: `proposeAdmin(admin)` reverts with `AlreadyAdmin`.
- F2-4: the overwritten candidate's `acceptAdmin` reverts with `NotPendingAdmin`.

**Operational consequences:** while a candidate is pending, that address alone can call `acceptAdmin` and take full admin control. If a candidate's key is lost or compromised before acceptance, the admin can neutralise the proposal only by overwriting it with another address. Overwriting with a burn address (e.g. `0x…dEaD`) effectively removes a live candidate, since no key is known for it. This workaround changes state (F2-5), but whether the burn address is truly unowned cannot be verified by simulation (see TEST-2 below).

**Severity:** LOW. The admin retains full control of the pending slot, and the only exposure is a compromised candidate that accepts before it is overwritten.

### SOL-F3 — Admin-key loss — **LOW** for admin loss alone (was MEDIUM); compound scenario noted

**Precise unavailability after admin-key loss (F3-2, F3-3):**
- `setAttestor` is permanently unavailable. No attestor can be added or revoked.
- `proposeAdmin` is permanently unavailable. The administrator cannot be changed.

**Still available (F3-1):** `anchor` by any current attestor. It requires only `isAttestor` and sequence continuity, with no admin check. Existing attestors can continue to anchor forward indefinitely.

**Not present:** no pause, renounce or recovery function (ABI check, F3-4). The admin-gated function list is exactly `setAttestor` and `proposeAdmin`.

**Compound scenario:** admin loss alone does not stop anchoring. It becomes significant only if an attestor key is also compromised: the attacker can keep anchoring forward, and no one can revoke it on chain. If the sole attestor key is lost, anchoring stops permanently and cannot be restored without the admin. F3-5 was written to show this, but the check only shows that an outsider cannot anchor, which F1-1 already covers. It does not test the compound case fully. This is a limitation of the check, not a contract failure.

**Severity:** LOW for admin-key loss alone, since it has no direct effect on existing or future anchoring by the current attestor. The compound scenario (admin lost and attestor compromised) is a conditional MEDIUM that depends on key custody. Operational mitigation: hold admin and attestor keys in separate, recoverable custody (e.g. multisig for admin).

### SOL-F4 — Payload not verified — NOT APPLICABLE — INFORMATIONAL
Documented scope: the contract stores hashes and does not verify quote inputs.

### SOL-F5 — Chain-ID check only in constructor — PASS (no replay path) — INFORMATIONAL
The constructor reverts unless `chainid == 421614` (C-1). `anchor` has no chain check, but the contract cannot be deployed elsewhere through this path. Not tested on other chains.

### SOL-P1..P4 — Role, sequence, constructor and revocation — PASS (local EVM) — INFORMATIONAL
- Role boundaries: R-1..R-5, L1-5, V-6 (revoked attestor refused with `Unauthorized`).
- Sequence and continuity: S-1..S-7 (gap, wrong previous hash, zero ID, zero payload hash and `None` kind are all refused).
- Constructor: C-1 (chain 1 refused) and C-2 (admin equal to attestor refused).
- Revocation and re-add: V-4..V-7 (new coverage in poc2).

---

## 8. PoC verification (Step 4)

### 8.1 What was executed

Both harnesses executed in the local EVM. Each check's PASS is computed from the executed result (`ok` or `reason`), not hard-coded. The **detail** strings in `poc.cjs` are partly literal text: for example R-1 says "expected revert Unauthorized" but the pass condition is `!ok` only.

### 8.2 Findings about the harness (TEST-2)

| Issue | Where | Effect | Status |
|---|---|---|---|
| Pass conditions check only `!ok` (no revert reason) | R-2, R-3, R-4, R-5 | A revert for an unrelated reason would still pass | Weak; reasons spot-checked in poc2 |
| `D-2` counts logs but topics were only printed | poc.cjs | Constructor event signatures were checked by eye, not asserted | Closed by V-2 in poc2 |
| Runtime hash not checked | poc.cjs | Runtime equality was only in `harness.cjs` | Closed by V-1 in poc2 |
| No attestor-revocation test | poc.cjs | Revocation path untested | Closed by V-5..V-7 in poc2 |
| `F1-4` head check is only "non-zero" | poc2.cjs | Weak; proves non-zero, not equality to the prior head | Recorded as weak |
| `F2-6` asserts a key is absent | poc2.cjs | Test design error: any EVM caller can impersonate any address, so inertness of a burn address cannot be shown by simulation | **Test-design error, not a contract failure** |
| `F3-5` only tests an outsider | poc2.cjs | Does not fully cover the compound scenario | Weak; limitation recorded |
| Creation bytes from operator file | both | Hash-verified (§5) | Closed |

### 8.3 Results: poc.cjs (27 checks)

Source file: `independent-review-raw/poc.cjs`. Output: `poc-results.json`. Result: 27 of 27 `PASS` (as behaviour observations; see §8.2 for weak assertions).

| ID | Claim | Result | Detail |
|---|---|---|---|
| D-1 | Constructor on chainid 421614 deploys | PASS | 0xec460241…46f3c8 (local EVM address) |
| D-2 | Constructor emits two events | PASS | log count 2 |
| D-3 | `admin()` equals manifest administrator | PASS | 0xbBa6…DFe4A |
| R-1 | Non-attestor cannot anchor | PASS | Unauthorized (revert only) |
| R-2 | Non-admin cannot setAttestor | PASS | revert (reason not checked) |
| R-3 | Admin cannot anchor (not attestor) | PASS | revert (reason not checked) |
| R-4 | Admin cannot be added as attestor | PASS | revert (reason not checked) |
| R-5 | Pending admin cannot be made attestor | PASS | revert (reason not checked) |
| S-1 | First anchor (sequence 1, previous 0) succeeds | PASS | ok |
| S-2 | Sequence gap rejected | PASS | InvalidSequence |
| S-3 | Wrong previous hash rejected | PASS | PreviousHashMismatch |
| S-4 | Zero evidenceId rejected | PASS | ZeroEvidenceId |
| S-5 | Zero payloadHash rejected | PASS | ZeroPayloadHash |
| S-6 | EvidenceKind None rejected | PASS | InvalidEvidenceKind |
| S-7 | Sequence 2 succeeds | PASS | ok |
| M2-0 | Admin adds a second attestor | PASS | ok |
| M2-1 | Attestor B claims sequence 1 on A's unused ID | PASS | squat succeeds (first claim) |
| M2-2 | Attestor A then refused | PASS | InvalidSequence |
| L1-1 | Pending admin cannot be cleared to zero | PASS | ZeroAddress |
| L1-2 | Pending admin persists until accepted or overwritten | PASS | pendingAdmin = candidate |
| L1-3 | Stranger cannot accept pending admin | PASS | NotPendingAdmin |
| L1-4 | Candidate accepts handover | PASS | ok |
| L1-5 | Former admin loses rights | PASS | Unauthorized |
| K-1 | Admin can act while holding the key (baseline) | PASS | ok |
| K-2 | No recovery/renounce/pause function in ABI | PASS | ABI list (no such names) |
| C-1 | Constructor refuses chain 1 | PASS | revert |
| C-2 | Constructor refuses admin == attestor | PASS | revert |

### 8.4 Results: poc2.cjs (23 checks, added in this revision)

Source: `independent-review-raw/poc2.cjs`. Output: `poc2-results.json` and `poc2.out`. Result: **22 PASS, 1 FAIL**. The FAIL (F2-6) is a test-design error, not a contract failure (§8.2).

| ID | Claim | Result | Detail |
|---|---|---|---|
| V-1 | Pinned creation code returns runtime with manifest hash | PASS | keccak `0x4ee5b039…7345`, 2131 bytes |
| V-2 | Constructor emits AdminTransferred then AttestorSet (topic0 asserted) | PASS | `0xf8ccb027…`, `0xef9cbc9f…` |
| V-3 | AdminTransferred newAdmin equals manifest admin | PASS | `0xbBa6…DFe4A` |
| V-4 | Initial attestor anchors sequence 1 (baseline) | PASS | ok |
| V-5 | Admin revokes initial attestor | PASS | ok, AttestorSet emitted |
| V-6 | Revoked attestor cannot anchor | PASS | Unauthorized |
| V-7 | Re-add restores anchoring at sequence 2 | PASS | ok |
| V-8 | EvidenceAnchored topic0 and indexed payloadHash | PASS | `0x6bd4f5c0…` |
| F1-1 | As deployed, outsider cannot claim unused ID | PASS | Unauthorized |
| F1-2 | After second attestor added, it claims unused ID first | PASS | ok |
| F1-3 | Intended attestor then refused sequence 1 | PASS | InvalidSequence |
| F1-4 | Revoking squatter does not clear head | PASS | non-zero head (weak check) |
| F2-1 | Admin overwrites pending candidate | PASS | pending = new candidate |
| F2-2 | Cancel-by-zero rejected | PASS | ZeroAddress |
| F2-3 | Cancel-by-self rejected | PASS | AlreadyAdmin |
| F2-4 | Overwritten candidate cannot accept | PASS | NotPendingAdmin |
| F2-5 | Admin proposes burn address | PASS | ok |
| F2-6 | Burn address cannot accept (no key) | **FAIL** | **Test-design error**: simulation lets any caller act as any address |
| F3-1 | Existing attestor keeps anchoring after admin loss | PASS | ok |
| F3-2 | Attestor cannot add or revoke attestors | PASS | Unauthorized |
| F3-3 | Admin cannot be changed without admin key | PASS | Unauthorized |
| F3-4 | Admin-gated function list | PASS | abi list |
| F3-5 | Outsider cannot anchor (compound case, weak) | PASS | Unauthorized |

### 8.5 Confirmations requested in Step 4

- **Which checks executed:** all 27 in `poc.cjs` and all 23 in `poc2.cjs` ran to completion. No check was skipped.
- **Observable results:** each check asserts a status, a reason, an event topic, an address or a stored value. Exceptions are the weak checks noted in §8.2.
- **Exact pinned creation bytecode:** yes, the operator file that hashes to `0x940b3099…` (§5). Its origin is operator-produced; it matches the independent rebuild, not a separate deployment.
- **Constructor arguments:** correct. Administrator and initial attestor come from the manifest roles, and D-3 and V-3 confirm the admin decoded from the event.
- **Hard-coded or inferred checks:** some detail strings are literal text; the pass conditions are computed. F3-4 and K-2 are ABI checks, not behaviour checks.
- **Support for the findings:** SOL-F1, SOL-F2 and SOL-F3 are supported by executed results (F1-x, F2-x, F3-x) with the corrections above. Each finding now has a stated condition (a second attestor, or a pending candidate, or an admin-key loss).
- **Limits:** the local EVM is not Arbitrum Sepolia, does not model L2 gas or precompile differences, and is not deployed-chain evidence.

---

## 9. Operator evidence versus Arena's own tests

| Item | Source | Reproduced by Arena? |
|---|---|---|
| Deployment tx `0x00e7d71f…`, block 340277748 | [OP] | NO |
| Checkpoint 341827131 and hash `0xb17d2c88…` | [OP] | Number only (hex conversion); hash NO |
| Tenderly historical state | [OP] archive | NO (archive not found) |
| Official RPC and PublicNode receipts and event sets | [OP] archive | NO |
| Sourcify matchId 64041134 and minimal and full responses | [OP] | NO |
| Manifest `sourceVerification: verified` | [OP] (manifest file) | NO |
| Handover claims | [OP] archive | NO |
| Creation and runtime hashes | Operator file **and** Arena rebuild | YES (offline, §5) |
| Runtime behaviour, role and sequence rules | Arena local EVM | YES (local only) |
| Approval fingerprints | Repository | YES (offline, §5) |

Arena's results are not an independent human audit. They are offline reproductions and local executions only. Operator statements are not confirmed by any Arena retrieval.

---

## 10. Files created or modified in this revision

**Created**
- `p1-evidence-packet/independent-review-raw/poc2.cjs`
- `p1-evidence-packet/independent-review-raw/poc2.out`
- `p1-evidence-packet/independent-review-raw/poc2-results.json`

**Modified**
- `p1-evidence-packet/P1_INDEPENDENT_TECHNICAL_REVIEW.md` (this document, fully rewritten)

**Also present from the previous revision (unchanged in this revision)**
- `p1-evidence-packet/independent-review-raw/` (`build.cjs`, `build.out`, `Registry.sol`, `poc.cjs`, `harness.cjs`, `abi.json`, `run.out`, `poc-results.json`)

**Not modified:** repository source, `contracts/ponte-registry-p1-approval.json`, deployment records, gates. No commits, PRs, transactions, signatures or key access. No change to P1 (pending).

---

## 11. Limitations

1. **The operator archive was not found in the sandbox.** Archive hash, internal checksums, handover content and every archive-dependent item remain NOT VERIFIED.
2. **No live RPC, explorer or Sourcify access.** Deployment, state, event history and Sourcify status are NOT VERIFIED. External endpoints were not retried in this revision.
3. **The local EVM is not Arbitrum Sepolia.** It does not model L2 gas, precompiles or any sequencer behaviour.
4. **The harnesses are Arena's own.** They were not independently reviewed. Two checks are weak (§8.2) and one is a test-design error (F2-6).
5. **Repository Solidity tests were not run.** No Foundry toolchain is present (TEST-1).
6. **`solc` provenance** is recorded by hash only (BLD-2).
7. **`origin/main` application code** (trusted reader, confirmation worker, gate) was not executed or reviewed. Main's gate is grep-observed only (EV-5).
8. **Live attestor and admin sets are unknown.** The Solidity assessment assumes the manifest's one-admin, one-attestor configuration, which has not been confirmed on chain. If an admin has since added an attestor, SOL-F1 is no longer LOW.
9. **The workspace contains other untracked and modified files** (including `docs-registry-deliverables/p1-evidence/`). They were not used as evidence in this revision.
10. **This AI assessment is not an independent human audit and not approval.**

---

## 12. Conclusions

### A. Solidity and Registry technical assessment

The contract is small (172 lines), makes no external calls, holds no funds, and has no upgrade path. Its stated invariants (role separation, admin and attestor non-overlap, per-ID sequence and hash continuity, chain-ID guard in the constructor) hold in local EVM execution across 50 checks (27 + 23, one of which is a test-design error). The runtime hash and build identity reproduce offline.

Corrected findings:

- **SOL-F1 (first-claim by any attestor): LOW as deployed.** It requires a second attestor. With one attestor, no outsider and no other writer can pre-empt IDs. It rises to MEDIUM once a second attestor is authorised, unless IDs are namespaced per attestor. Revocation does not clear a squat, so the choice should be made before a second attestor is added.
- **SOL-F2 (pending admin): LOW.** A pending candidate cannot be cleared to zero or self-cancelled, but it can be overwritten. The exposure is a compromised candidate that accepts before overwrite.
- **SOL-F3 (admin-key loss): LOW for admin loss alone.** It permanently disables `setAttestor` and `proposeAdmin`, but existing attestors keep anchoring. The compound case (admin lost and attestor compromised) is a conditional MEDIUM that depends on key custody.

Live state (deployment, admin and attestor sets, events) has not been established, so this assessment is conditional on the manifest configuration.

### B. Confidence in the supplied operator evidence

**Not assessable for the live evidence.** The archive was not found, so the operator's Tenderly, RPC, PublicNode, event, Sourcify and handover material cannot be checked, and no archive hash has been verified. The manifest's `sourceVerification: verified` is an operator claim. **Moderate confidence in the offline build artefacts**, which an independent rebuild reproduced exactly. The approval fingerprints are consistent with the pinned artefacts.

### C. Readiness for independent human review

**Ready for offline review of the source, build and local-EVM behaviour. Not ready for an approval package.** A human reviewer can start from the pinned commit, the reproducible build (§5), the local harnesses and §7 findings. Before any approval package is assembled, these remain open:

1. Re-attach the operator archive or provide its path, and compute its SHA-256 against `b08d2d61…b423a` (TI-3, TI-4).
2. Verify `SHA256SUMS.txt` and read the handover and JSON evidence (EV-4).
3. Re-run deployment, historical state at 341827131, event history and Sourcify checks against raw responses (DEP-1, SRC-1, HIST-1, EVT-1, EV-1).
4. Run the repository Solidity test suite at `3ee4da9` (TEST-1).
5. Decide explicitly how SOL-F1 (namespacing before any second attestor) and SOL-F3 (key custody) are handled.
6. Keep the pin at `3ee4da9` and state the reviewed tree in any record.

No reviewer, decision, signature, or approval field has been filled, and P1 remains `pending`.
