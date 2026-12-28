# PONTE P1 Registry — Arena AI-Assisted Technical Assessment (Revision 3.1)

> **This is an AI-assisted technical assessment. It is not an independent human audit and not approval.**
> P1 remains `pending`. No reviewer, decision, signature or approval field has been filled.

**Subject:** `PonteRouteDecisionEvidenceRegistry` at `0xf35e06d6c1c93be386f130c20b7ee57300a32a4e`
**Network:** Arbitrum Sepolia, chain ID 421614
**Deployment tx:** `0x00e7d71f…3c3c06`, block 340277748 (operator-supplied)
**Review checkpoint:** block 341827131 (`0x145fde3b`), hash `0xb17d2c88…90e0d` (operator-supplied; not independently retrieved)
**Pinned review target:** commit `3ee4da962517f7c6b5f6d8da68bf23fd25317bff`

---

## 0. Revision 3: what changed and why

Revision 2 was published as `ab9096a`. This revision corrects that work. The earlier commit is preserved, and this revision is a new commit on the same branch.

| Item | Revision 2 problem | Revision 3 action |
|---|---|---|
| F3-4 (poc2) | `true` was hard-coded. The check proved nothing. | Retained in `poc2` unchanged for history and marked superseded. Replaced by computed authorization classification **F3-4R** in `poc3`, built from executed reverts and an admin success probe. ABI alone is not claimed to prove gating. |
| F3-2 / F3-3 (poc2) | Actual authorization tests | Kept. Re-executed on fresh deployments in `poc3` (F3A-1..5, F3B-5, F3C-3). |
| SOL-F3 analysis (poc2) | A pending candidate was created before the admin-loss discussion, so the scenario was not separated. | Three separate fresh deployments: **A** (lost, no pending), **B** (lost after a valid proposal), **C** (lost, candidate never acts). Observable behaviour is separated from custody assumptions. Severity explanation revised (§7.3). |
| F1-4 (poc2) | Checked only that the head was non-zero. | Replaced by **F1-4R**: head captured after the squatter's anchor and again after revocation. `latestSequence` and `latestPayloadHash` are compared with exact equality, and the complete returned bytes too. |
| F3-5 (poc2) | Described as an outsider probe, but worded as if it simulated key loss plus compromise. | Renamed **F3-5R**. It is an outsider-refusal probe only. The compound conclusion is labelled as source reasoning plus an assumption (§7.3, §8.5). |
| F2-6 (poc2) | Expected the EVM to refuse a call from the burn address. This asks the simulator to prove a key does not exist, which it cannot. **FAILED.** | The original FAIL is **retained** in `poc2-results.json` for historical transparency. It is reclassified as a test-design limitation, not a contract vulnerability. **F2-6R** shows the limitation (§7.2). |
| Non-executed items | Some entries in the new script would have been recorded as PASS without any execution. | Moved to **NOTE**: source reasoning, assumptions and method notes never carry PASS or FAIL. |

**Revision 3.1 (final PoC3 authorization-classification correction).** The F3-4R `acceptAdmin` probe ran with no pending candidate, so it showed only the no-pending precondition. It was renamed `F3-4R-acceptAdmin-precondition` and its classification label changed to `no-pending precondition observed`. Candidate-only authorization is now tested on a fresh deployment (`F3-4R-acceptAdmin-candidate-0..6`): an outsider and the existing attestor are refused `NotPendingAdmin`, the proposed candidate succeeds, `admin()` equals the candidate, and `pendingAdmin()` is zero. All assertions are computed. The other 38 `poc3` entries are byte-identical to revision 3. The `poc.cjs` and `poc2.cjs` outputs are unchanged.

**Preserved from earlier revisions (unchanged):** `scripts/poc.cjs`, `outputs/run.out`, `outputs/poc-results.json` (27 checks, 27 PASS as behaviour observations); `scripts/poc2.cjs`, `outputs/poc2.out`, `outputs/poc2-results.json` (23 checks, 22 PASS, 1 FAIL; F2-6 failure retained); build outputs; inputs.

**Not used in this revision:** the operator archive (`ponte-p1-live-evidence.tar.gz`) was not available to Arena. No live RPC, explorer or Sourcify endpoint was retried. All archive-dependent and live items remain NOT VERIFIED.

---

## 1. Methodology and evidence categories

Each claim is tagged:

- **[AR-REB]** Arena offline reproduction (`scripts/build.cjs`, `outputs/build.out`).
- **[AR-EVM]** Arena local-EVM execution (`@ethereumjs/evm` 10.2.0, chain ID 421614, Prague). **Not Arbitrum Sepolia; not deployed-chain evidence.**
- **[AR-SRC]** Arena reasoning from the pinned source. **Not executed.**
- **[ASSUMPTION]** A custody or operational fact the EVM cannot establish.
- **[OP]** Operator-collected material described in the operator packet or task text. **Not retrieved by Arena.**
- **[NOT VERIFIED]** Anything Arena could not access.

Statuses: PASS, FAIL, NOT VERIFIED, INCOMPLETE, NOT APPLICABLE. Severity: CRITICAL, HIGH, MEDIUM, LOW, INFORMATIONAL. **PASS in a local-EVM check means the stated behaviour was observed locally, not that the contract is secure.** NOTE entries are not checks.

---

## 2. Summary of findings and statuses

| ID | Area | Status | Severity | Evidence |
|---|---|---|---|---|
| TI-1 | Pinned artefact hashes at `3ee4da9` | PASS | INFORMATIONAL | AR-REB |
| TI-2 | `origin/main` drift from pinned target | PASS (pin held) | MEDIUM | AR-REB |
| TI-3 | Operator archive present; SHA-256 match | NOT VERIFIED | HIGH | not available |
| TI-4 | Archive internal SHA256SUMS | NOT VERIFIED | HIGH | not available |
| DEP-1 | On-chain code, deployment tx and receipt | NOT VERIFIED | HIGH | [OP] only |
| DEP-2 | Deployed runtime hash equals manifest (offline) | PASS (local EVM) | INFORMATIONAL | AR-EVM V-1 |
| SRC-1 | Sourcify matchId 64041134 | NOT VERIFIED | HIGH | [OP] only |
| SRC-2 | Exact source comparison at `3ee4da9` (offline) | PASS (offline rebuild) | INFORMATIONAL | AR-REB |
| BLD-1 | Reproducible build at `3ee4da9` | PASS (offline) | INFORMATIONAL | AR-REB |
| BLD-2 | Compiler binary provenance | INCOMPLETE | LOW | not compared upstream |
| HIST-1 | Historical state at block 341827131 | NOT VERIFIED | HIGH | [OP] only |
| EVT-1 | Full on-chain event history | NOT VERIFIED | HIGH | [OP] only |
| EVT-2 | Constructor events (topics asserted) | PASS (local EVM) | INFORMATIONAL | AR-EVM V-2, V-3 |
| EVT-3 | `EvidenceAnchored` emission | PASS (local EVM) | INFORMATIONAL | AR-EVM V-8 |
| SOL-P1 | Role boundaries | PASS (local EVM) | INFORMATIONAL | AR-EVM R-1..R-5, L1-5, V-6 |
| SOL-P2 | Sequence and continuity | PASS (local EVM) | INFORMATIONAL | AR-EVM S-1..S-7 |
| SOL-P3 | Constructor guards | PASS (local EVM) | INFORMATIONAL | AR-EVM C-1, C-2 |
| SOL-P4 | Attestor revocation and re-add | PASS (local EVM) | INFORMATIONAL | AR-EVM V-4..V-7 |
| SOL-F1 | Cross-attestor first claim of an evidence ID | Design property, conditional | **LOW** as deployed; MEDIUM if a second attestor is authorised | AR-EVM F1-1..F1-4, **F1-4R** (exact head equality) |
| SOL-F2 | Pending admin cannot be cleared to zero | Design property | **LOW** | AR-EVM F2-1..F2-5, F2-6R (limitation) |
| SOL-F3 | Administrator-key loss | Design property; recovery depends on prior proposal and candidate key | **LOW**, with explicit escalation criteria (rationale revised) | AR-EVM **F3A**, **F3B**, **F3C**, **F3-4R**, F3-5R; AR-SRC notes |
| SOL-F4 | Payload content not verified on chain | NOT APPLICABLE | INFORMATIONAL | AR-SRC |
| SOL-F5 | Chain-ID check only at construction | PASS (no replay path identified) | INFORMATIONAL | AR-SRC |
| TEST-1 | Repository Solidity test suite | NOT VERIFIED (not run) | MEDIUM | — |
| TEST-2 | Harness coverage and test-quality issues | INCOMPLETE (corrected in part by poc3) | LOW | §8.2 |
| EV-1 | Manifest `sourceVerification.status: verified` | NOT VERIFIED | HIGH | [OP] claim |
| EV-2 | Approval fingerprints vs pinned artefacts | PASS | INFORMATIONAL | AR-REB |
| EV-3 | Approval JSON on `origin/main` (pending, no approval) | PASS (observed) | INFORMATIONAL | AR-REB |
| EV-4 | Operator handover claims | NOT VERIFIED | HIGH | not available |
| EV-5 | Gate design on `origin/main` | INCOMPLETE (grep only) | LOW | not executed |

---

## 3. Archive validation — NOT VERIFIED

The operator archive was not available to Arena in this revision. Its SHA-256 was not computed, nothing was extracted, and no checksum was verified. Nothing from it is relied on.

## 4. Live-evidence reconciliation — NOT VERIFIED

No live RPC, explorer or Sourcify response is available to Arena. The recorded endpoint failures are in `inputs/network-attempts.txt`. DEP-1, SRC-1, HIST-1, EVT-1 and EV-1 remain NOT VERIFIED and have not been converted to PASS.

## 5. Offline verification of pinned artefacts and build

Unchanged from revision 2. Summary:

- **TI-1 (PASS):** pinned hashes at `3ee4da9`. `contracts/src/PonteRouteDecisionEvidenceRegistry.sol` `27170a20…4b51b`; manifest `9f8057ae…2010`; build identity `11b4b375…e338`; `foundry.toml` `40bea580…9e59`.
- **TI-2 (PASS, pin held):** `origin/main` is four commits ahead. The Solidity source, manifest, build identity and `foundry.toml` are unchanged. The approval JSON was created on `main`.
- **BLD-1 / SRC-2 (PASS, offline):** `scripts/build.cjs` with solc 0.8.28+commit.7893614a, optimizer 200 runs, Prague, IPFS metadata. Creation 2593 bytes, keccak `0x940b3099…6573`. Runtime 2131 bytes, keccak `0x4ee5b039…7345`. Both match the build identity and the manifest.
- **EV-2 (PASS):** approval fingerprints equal canonical hashes of the pinned manifest and build identity.
- **EV-3 (PASS, observed):** the approval record on `main` is `pending`, with no reviewer or decision.

## 6. Local-EVM verification of runtime and events

- **DEP-2 (PASS, local):** runtime returned by the pinned creation code hashes to the manifest runtime hash (`poc2` V-1).
- **EVT-2 / EVT-3 (PASS, local):** constructor and `EvidenceAnchored` topics asserted (`poc2` V-2, V-3, V-8).

Local event checks do not establish the on-chain event history.

## 7. Solidity reassessment

Source: `3ee4da9:contracts/src/PonteRouteDecisionEvidenceRegistry.sol`, 172 lines, Solidity 0.8.28. No external calls, no ETH handling, no upgrade mechanism.

Relevant pinned code, read directly from the source for this revision:

- `setAttestor` is `_requireAdmin()`-gated and refuses the admin or the pending admin.
- `proposeAdmin(candidate)` is `_requireAdmin()`-gated and refuses zero, the current admin, and any attestor. It sets `pendingAdmin`.
- `acceptAdmin()` reads `pendingAdmin`. It reverts `NoPendingAdmin` if zero, `NotPendingAdmin` unless `msg.sender == pendingAdmin`, and `RoleOverlap` if the sender is an attestor. It then sets `admin = msg.sender` and clears `pendingAdmin`. It has no admin check, no time limit and no expiry.
- `pendingAdmin` is a public state variable. The only writer is `proposeAdmin`, which is admin-gated.
- There is no cancel, renounce, pause or recovery function.

**Deployed configuration (manifest, not confirmed on chain):** one administrator `0xbBa605…DFe4A` and one attestor `0x0dff874a…affff`.

### 7.1 SOL-F1 — first claim of an evidence ID by any attestor — LOW as deployed; MEDIUM if a second attestor is authorised

**Observed (AR-EVM):**
- An outsider cannot claim an unused ID (F1-1, `Unauthorized`).
- After the admin adds a second attestor, that attestor can claim an unused ID first (F1-2). The intended attestor is then refused sequence 1 with `InvalidSequence` (F1-3).
- **F1-4R (exact comparison):** the squatter anchors sequence 1 with payload P. The head read immediately afterwards is `latestSequence = 1` and `latestPayloadHash = P`. The admin revokes the squatter. The head is read again. `latestSequence` and `latestPayloadHash` are identical before and after (F1-4R-d, F1-4R-e). The complete returned bytes are identical (F1-4R-f).
- After revocation the squatter cannot extend its head (`Unauthorized`, F1-4R-h).

**Source reasoning [AR-SRC]:** `_evidenceHeads` is keyed only by `evidenceId`. The head is append-only, and no admin function resets or removes it.

**Assessment:** Only an attestor can write, so an outsider has no path. With one attestor, no other writer exists. The risk requires a second attestor, which requires an admin action or a compromised attestor key. Revocation does not clear a squat. Whether this matters depends on how evidence IDs are derived off chain, which is outside the source. If IDs are bound to the attestor off chain, the squat is harmless. This is not established here.

**Remediation options (not applied):** namespace heads by `(attestor, evidenceId)`; derive IDs from the attestor address; or commit to a single-attestor deployment. Each option changes the contract and requires a new deployment and review target.

### 7.2 SOL-F2 — a pending administrator cannot be cleared — LOW

**Observed (AR-EVM):**
- `proposeAdmin(0)` reverts `ZeroAddress` (F2-2).
- `proposeAdmin(admin)` reverts `AlreadyAdmin` (F2-3).
- The admin can overwrite the pending candidate (F2-1). The overwritten candidate is then refused `NotPendingAdmin` (F2-4).
- Proposing a burn address neutralises a live candidate in practice (F2-5).

**Exposure:** while a candidate is pending, its key alone can take over the admin role. Overwriting is the only remedy.

**F2-6 history, retained and reclassified.** The original test asserted that a call from the burn address `0x…dEaD` is refused, and was meant to show the proposal is inert. It **failed** (`poc2-results.json`, F2-6). The failure is kept in the record.

**Why EVM simulation cannot establish this (AR-EVM / ASSUMPTION):** the local EVM accepts the caller address as an input and does not authenticate it. Any address can be made the `msg.sender` of a simulated call. A simulated run therefore shows only what the contract does when given that caller. It cannot show whether anyone holds the private key for that address. Key status is a custody fact outside the EVM. The original F2-6 expectation was an unsupported claim about key absence, and the failure is a test-design error, not a contract vulnerability.

**F2-6R (limitation demonstrated):** the burn address's `acceptAdmin` call succeeded inside the simulator and the admin became the burn address. This confirms the simulator's limit. It is not a contract finding.

### 7.3 SOL-F3 — administrator-key loss — LOW (rationale revised; escalation criteria added)

The earlier revision treated administrator loss as one scenario. The pinned source supports three distinct cases, each tested on a fresh deployment (`poc3` F3A, F3B, F3C).

**Case A — administrator lost, no pending administrator (F3A-0..F3A-7).** [OBSERVED and AR-SRC]
- An ordinary attestor cannot initiate replacement (`proposeAdmin` → `Unauthorized`, F3A-1). An outsider cannot either (F3A-2).
- With no pending candidate, `acceptAdmin` reverts `NoPendingAdmin` for both attestor and outsider (F3A-3, F3A-4).
- An attestor cannot change the attestor set (`setAttestor` → `Unauthorized`, F3A-5).
- Admin and `pendingAdmin` are unchanged after all attempts (F3A-6).
- The attestor can still anchor (F3A-7).
- **Recovery mechanisms in the source:** none. The only writer of `pendingAdmin` is the admin-gated `proposeAdmin`. Without a prior proposal, no caller can change the admin. Result: `setAttestor` and `proposeAdmin` are permanently unavailable.

**Case B — administrator lost after proposing a valid candidate (F3B-1..F3B-6).** [OBSERVED]
- The admin proposes candidate C (valid: not admin, not attestor) before the loss.
- C calls `acceptAdmin` and succeeds (F3B-2). The computed count of admin-originated transactions after the proposal is zero (F3B-3). **The candidate becomes admin without the original administrator's signature at acceptance time.** The authorization is the admin's earlier proposal.
- C becomes admin and `pendingAdmin` is cleared (F3B-4). The former admin is refused (F3B-5). The new admin can administer (F3B-6).
- **Candidate-only authorization (F3-4R-acceptAdmin-candidate-1..6, fresh deployment):** with C pending, an outsider and the existing attestor are each refused `NotPendingAdmin`. The pending slot is unchanged by those refusals. C's call then succeeds, `admin()` equals C, and `pendingAdmin()` is zero.
- **Recovery exists in this case, but only if (i) a proposal was made before the loss and (ii) the candidate's key is available.** The pending candidate is therefore a standing recovery credential. Its key is the same exposure described in SOL-F2.

**Case C — administrator lost, candidate's key unavailable (F3C-1..F3C-7).** [OBSERVED on-chain consequence; ASSUMPTION on custody]
- The EVM run models unavailability as "the candidate never calls". This is a model, not a proof.
- The attestor and outsider cannot accept (`NotPendingAdmin`, F3C-1, F3C-2). Nobody except the lost admin can overwrite (`Unauthorized`, F3C-3).
- Admin and `pendingAdmin` are unchanged (F3C-4). The attestor can still anchor (F3C-5).
- **Source reasoning [AR-SRC]:** there is no expiry, cancel or timeout. The stuck state persists until the candidate acts. Indefinite persistence cannot be shown by a single EVM run (F3C-6, NOTE).
- **Assumption [ASSUMPTION]:** whether C's private key is lost, destroyed, or held by someone is outside the EVM. The EVM cannot prove a key does not exist. Only the on-chain consequence is observed (F3C-7, NOTE).
- Result: admin-gated functions are stuck. This is the worst-case recovery state, and it depends on a custody fact the EVM cannot establish.

**Computed authorization classification (F3-4R, replaces the hard-coded F3-4).** The class of each function is computed from observed outsider and attestor reverts and an admin success probe:

- `setAttestor`: admin-gated (outsider `Unauthorized`, attestor `Unauthorized`, admin ok).
- `proposeAdmin`: admin-gated.
- `acceptAdmin`: with no pending candidate, reverts `NoPendingAdmin` for an outsider and for an attestor. **This is a precondition observation only.** Candidate-only authorization is tested separately on a fresh deployment with a pending candidate (`F3-4R-acceptAdmin-candidate-1..6`): the outsider and the attestor are refused with `NotPendingAdmin`, the candidate succeeds, `admin()` becomes the candidate and `pendingAdmin()` is zero.
- `anchor`: attestor-gated (outsider `Unauthorized`, attestor ok).

This classification comes from executed probes. The ABI alone is not claimed to prove gating.

**Severity: LOW, with explicit escalation.**
- Admin-key loss does not stop the current attestor from anchoring (F3A-7, F3C-5). It stops only attestor-set changes and admin changes.
- Recovery is possible only in Case B, under conditions. Cases A and C leave admin-gated functions permanently or indefinitely stuck.
- **Escalate to MEDIUM** if an attestor key is also compromised or lost while the admin is unavailable. Then no revocation or replacement is possible. A compromised attestor can keep anchoring forward (F3-1 behaviour), and a lost sole attestor key stops anchoring with no replacement. Both conditions require a second key failure, so the rating is not raised now.
- **Operational trade-off:** keeping a standing pending candidate (Case B) provides a recovery path, but adds the SOL-F2 exposure. This is a custody and governance decision, not a contract defect.

### 7.4 SOL-F4, SOL-F5 and SOL-P1..P4

Unchanged from revision 2. SOL-P1..P4 are PASS (local EVM, executed in `poc.cjs` and `poc2.cjs`). SOL-F4 is NOT APPLICABLE (payload scope is documented). SOL-F5 is PASS (no replay path identified, not tested on other chains).

---

## 8. PoC verification

### 8.1 Scripts and their status

| Script | Checks | Output | Status in this revision |
|---|---|---|---|
| `scripts/poc.cjs` | 27 | `outputs/run.out`, `outputs/poc-results.json` | Preserved unchanged. 27 PASS. |
| `scripts/poc2.cjs` | 23 | `outputs/poc2.out`, `outputs/poc2-results.json` | Preserved unchanged for history. 22 PASS, 1 FAIL (F2-6). **F3-4 is a hard-coded `true` (superseded). F3-5 is an outsider probe (renamed in poc3). F1-4 is a non-zero check (superseded by F1-4R).** |
| `scripts/poc3.cjs` | 46 entries: 40 executed checks (PASS) and 6 NOTE entries | `outputs/poc3.out`, `outputs/poc3-results.json` | New. Corrections in this revision. Only PASS and FAIL are checks. NOTE entries are source reasoning, assumptions and method. |

### 8.2 Test-quality issues and their status

| Issue | Where | Effect | Status |
|---|---|---|---|
| Pass conditions check only that a call reverted (no reason) | poc.cjs R-2..R-5 | An unrelated revert would pass | Weak. Reasons spot-checked in poc2 and poc3. |
| Constructor event topics only printed | poc.cjs D-2 | Not asserted | Closed by poc2 V-2. |
| Runtime hash not asserted in the PoC run | poc.cjs | Only in the harness | Closed by poc2 V-1. |
| Revocation untested in poc.cjs | poc.cjs | Untested | Closed by poc2 V-5..V-7. |
| F3-4 hard-coded `true` | poc2.cjs | Proved nothing | **Superseded by poc3 F3-4R (computed).** poc2 retained for history. |
| F1-4 checked only non-zero | poc2.cjs | Weak | **Superseded by poc3 F1-4R (exact equality).** |
| F2-6 expected refusal of a burn-address call | poc2.cjs | Asked the simulator to prove key absence. **FAILED.** | **Retained as FAIL. Reclassified as a test-design limitation (§7.2). F2-6R added.** |
| F3-5 worded as key-loss simulation | poc2.cjs | Overstated | **Renamed F3-5R in poc3. Outsider probe only.** |
| Non-executed items recorded as PASS | candidate poc3 design | Would overstate | **Corrected. Now NOTE entries, never PASS.** |
| Fixed-value details in poc.cjs | poc.cjs | Some `detail` strings are literal text | Pass conditions are computed. Noted. |

### 8.3 Results — `poc.cjs` (27 checks, preserved)

Output: `outputs/run.out` and `outputs/poc-results.json`. 27 of 27 PASS, as behaviour observations.

| ID | Result | Claim | Observed detail |
|---|---|---|---|
| D-1 | PASS | Constructor on chainid 421614 deploys | 0xec460241764b533aa75e6571fa3342b18f46f3c8 |
| D-2 | PASS | Constructor emits exactly AdminTransferred(0,admin) and AttestorSet(attestor,true) | log count=2; topics=["0xf8ccb027dfcd135e000e9d45e6cc2d662578a8825d4c45b5e32e0adf67e79ec6","0xef9cbc9f13d403... |
| D-3 | PASS | admin() equals manifest administrator at deployment | 0xbBa605128ce1C3f0D2ED078b09e2330B6c9DFe4A |
| R-1 | PASS | Non-attestor cannot anchor | expected revert Unauthorized |
| R-2 | PASS | Non-admin cannot setAttestor |  |
| R-3 | PASS | Admin cannot anchor (not attestor) |  |
| R-4 | PASS | Admin cannot be added as attestor |  |
| R-5 | PASS | Pending admin cannot be made attestor |  |
| S-1 | PASS | First anchor (sequence 1, previous 0) succeeds |  |
| S-2 | PASS | Sequence gap rejected (InvalidSequence) | InvalidSequence |
| S-3 | PASS | Wrong previous payload hash rejected (PreviousHashMismatch) | PreviousHashMismatch |
| S-4 | PASS | Zero evidenceId rejected | ZeroEvidenceId |
| S-5 | PASS | Zero payloadHash rejected | ZeroPayloadHash |
| S-6 | PASS | EvidenceKind None rejected | InvalidEvidenceKind |
| S-7 | PASS | Correct continuation (sequence 2) succeeds |  |
| M2-0 | PASS | Admin adds a second attestor |  |
| M2-1 | PASS | Attestor B anchors sequence 1 on an ID first used by legitimate attestor A (no per-attestor ownership) | squat succeeds: first claim wins |
| M2-2 | PASS | Legitimate attestor A is then unable to anchor sequence 1 for that ID | InvalidSequence |
| L1-1 | PASS | Pending admin cannot be cleared to zero (no cancel path) | ZeroAddress |
| L1-2 | PASS | Pending admin persists until accepted or overwritten | 0x0000000000000000000000000000000000000033 |
| L1-3 | PASS | Stranger cannot accept pending admin | NotPendingAdmin |
| L1-4 | PASS | Candidate accepts two-step handover |  |
| L1-5 | PASS | Former admin loses admin rights after handover | Unauthorized |
| K-1 | PASS | Admin can still act while holding the key (baseline) |  |
| K-2 | PASS | No recovery/renounce/pause function in ABI (admin key loss is unrecoverable) | functions: acceptAdmin,admin,anchor,evidenceHead,isAttestor,pendingAdmin,proposeAdmin,setAttestor |
| C-1 | PASS | Constructor refuses a chain other than 421614 | revert |
| C-2 | PASS | Constructor refuses admin == initialAttestor | revert |

### 8.4 Results — `poc2.cjs` (23 checks, preserved for history)

Output: `outputs/poc2.out` and `outputs/poc2-results.json`. 22 PASS and 1 FAIL. **The F2-6 FAIL is retained deliberately (§7.2). F3-4 is superseded (hard-coded `true`). F1-4 is superseded. F3-5 is renamed in poc3.**

| ID | Result | Claim | Observed detail |
|---|---|---|---|
| V-1 | PASS | Runtime returned by pinned creation code hashes to manifest runtimeBytecodeHash | keccak=0x4ee5b039c8cc55805c1b22d97eab5f3165693c3baa8bffb11d540c7fc0483345 bytes=2131 |
| V-2 | PASS | Constructor emits AdminTransferred then AttestorSet (topic0 asserted) | 0xf8ccb027dfcd135e000e9d45e6cc2d662578a8825d4c45b5e32e0adf67e79ec6,0xef9cbc9f13d4031b15fee4cd02650f88f0bab3... |
| V-3 | PASS | AdminTransferred newAdmin equals manifest administrator | 0xbBa605128ce1C3f0D2ED078b09e2330B6c9DFe4A |
| V-4 | PASS | Initial attestor anchors sequence 1 (baseline) |  |
| V-5 | PASS | Admin revokes initial attestor (setAttestor false) succeeds |  |
| V-6 | PASS | Revoked attestor cannot anchor (Unauthorized) | Unauthorized |
| V-7 | PASS | Admin re-adds the attestor and anchoring resumes at sequence 2 |  |
| V-8 | PASS | EvidenceAnchored emitted with correct topic0 and indexed payloadHash | 0x6bd4f5c02eeac0a08f35ca85bcbba051d66e48590784ae18eabfab4926a5e5ca |
| F1-1 | PASS | As deployed (one attestor): non-attestor cannot claim an unused evidence ID | Unauthorized |
| F1-2 | PASS | Conditional: after admin adds a second attestor, it can claim an unused ID first |  |
| F1-3 | PASS | Consequence: the intended attestor is then locked out of sequence 1 for that ID | InvalidSequence |
| F1-4 | PASS | Revoking the squatting attestor does not clear the squatted head (no admin-level reset) | latestPayloadHash unchanged |
| F2-1 | PASS | Admin replaces a pending candidate by proposing another address (overwrite works) | 0x0000000000000000000000000000000000000034 |
| F2-2 | PASS | Cancel-by-zero is rejected (ZeroAddress) | ZeroAddress |
| F2-3 | PASS | Cancel-by-proposing-self is rejected (AlreadyAdmin) | AlreadyAdmin |
| F2-4 | PASS | Overwritten candidate c1 can no longer accept (NotPendingAdmin) | NotPendingAdmin |
| F2-5 | PASS | Operational workaround: propose an unowned burn address to neutralise a stale candidate |  |
| F2-6 | FAIL | Burn address cannot be used to accept (no key), so the proposal is inert |  |
| F3-1 | PASS | Admin-loss scenario: existing attestor keeps anchoring without any admin action |  |
| F3-2 | PASS | Attestor cannot add or revoke attestors (Unauthorized) | Unauthorized |
| F3-3 | PASS | Admin cannot be changed without the admin key (Unauthorized) | Unauthorized |
| F3-4 | PASS | Source ABI: admin-gated functions are exactly setAttestor and proposeAdmin | abi check: acceptAdmin,admin,anchor,evidenceHead,isAttestor,pendingAdmin,proposeAdmin,setAttestor |
| F3-5 | PASS | Compound case: no admin and no attestor key means no further anchoring by anyone | Unauthorized |

### 8.5 Results — `poc3.cjs` (46 entries: 40 executed checks, 6 NOTE)

Output: `outputs/poc3.out` and `outputs/poc3-results.json`. Each row is marked by kind. `behaviour` means executed. `limitation-demo` means the EVM limit was demonstrated. NOTE rows are not checks.

Source-level (`source-reasoning`), assumption, and method entries are NOTE rows and carry no PASS:

- F3A-8 (source reasoning): no in-contract admin change without a prior admin proposal.
- F3B-7 (source reasoning): `acceptAdmin` authorization is the earlier proposal.
- F3C-6 (source reasoning): no expiry, so the stuck state persists.
- F3C-7 (assumption): candidate key custody is outside the EVM.
- F3-4R-note (method): classification from probes, not from ABI names.
- F3-5R-b (source reasoning and assumption): compound case is not executed as one scenario.

| ID | Kind | Result | Claim | Observed detail |
|---|---|---|---|---|
| F1-4R-a | behaviour | PASS | Squatting attestor anchors sequence 1 on an unused ID | ok=true |
| F1-4R-b | behaviour | PASS | Head captured after first anchor equals (sequence 1, squatter payload) exactly | latestSequence=1 latestPayloadHash=0xc250dcbeaa1c534e8ba1ce31ebdabb8596e5d8c2d83133ca548424d2e34d06bf |
| F1-4R-c | behaviour | PASS | Squatting attestor revoked by admin | ok=true |
| F1-4R-d | behaviour | PASS | latestSequence identical before and after revocation (exact equality) | before=1 after=1 |
| F1-4R-e | behaviour | PASS | latestPayloadHash identical before and after revocation (exact equality) | before=0xc250dcbeaa1c534e8ba1ce31ebdabb8596e5d8c2d83133ca548424d2e34d06bf after=0xc250dcbeaa1c534e8ba1ce31e... |
| F1-4R-f | behaviour | PASS | Complete returned head bytes identical before and after revocation | bytes equal=true |
| F1-4R-g | behaviour | PASS | Intended attestor still refused sequence 1 on the squatted ID after revocation (InvalidSequence) | InvalidSequence |
| F1-4R-h | behaviour | PASS | Revoked squatter cannot extend its head (Unauthorized) | Unauthorized |
| F3A-0 | behaviour | PASS | Fresh deployment: pendingAdmin is zero | 0x0000000000000000000000000000000000000000 |
| F3A-1 | behaviour | PASS | Ordinary attestor cannot initiate administrator replacement (Unauthorized) | Unauthorized |
| F3A-2 | behaviour | PASS | Outsider cannot initiate administrator replacement (Unauthorized) | Unauthorized |
| F3A-3 | behaviour | PASS | With no pending administrator, acceptAdmin reverts for the attestor (NoPendingAdmin) | NoPendingAdmin |
| F3A-4 | behaviour | PASS | With no pending administrator, acceptAdmin reverts for an outsider (NoPendingAdmin) | NoPendingAdmin |
| F3A-5 | behaviour | PASS | Ordinary attestor cannot change the attestor set (Unauthorized) | Unauthorized |
| F3A-6 | behaviour | PASS | After all attempts: admin unchanged and pendingAdmin still zero | admin=0xbBa605128ce1C3f0D2ED078b09e2330B6c9DFe4A pending=0x0000000000000000000000000000000000000000 |
| F3A-7 | behaviour | PASS | Existing attestor can still anchor (no admin action needed) | ok=true |
| F3A-8 | source-reasoning | NOTE | Source-reasoning: no in-contract path changes admin without a prior pending proposal by the admin (proposeAdmin is the only writer of pendingAdmin and is admin-gated; acceptAdmin cannot run with pendingAdmin zero). Source-level claim; corroborated by F3A-1..F3A-4. | not an executed check |
| F3B-1 | behaviour | PASS | Admin proposes a valid candidate (not admin, not attestor) before the loss | pending=0x0000000000000000000000000000000000000055 |
| F3B-2 | behaviour | PASS | Pending candidate calls acceptAdmin and succeeds | ok=true |
| F3B-3 | behaviour | PASS | Computed count of original-admin transactions after the proposal is zero | adminCallsAfterProposal=0 |
| F3B-4 | behaviour | PASS | Candidate becomes admin; pendingAdmin cleared to zero | admin=0x0000000000000000000000000000000000000055 pending=0x0000000000000000000000000000000000000000 |
| F3B-5 | behaviour | PASS | Former administrator is refused afterwards (Unauthorized) | Unauthorized |
| F3B-6 | behaviour | PASS | New administrator can administer (setAttestor succeeds) | ok=true |
| F3B-7 | source-reasoning | NOTE | Source-reasoning: acceptAdmin checks pendingAdmin == msg.sender and not an attestor, with no admin signature, no time limit, and no expiry. The authorization is the admin's earlier proposal. Corroborated by F3B-2..F3B-4. | not an executed check |
| F3C-1 | behaviour | PASS | Attestor cannot accept the pending handover (NotPendingAdmin) | NotPendingAdmin |
| F3C-2 | behaviour | PASS | Outsider cannot accept the pending handover (NotPendingAdmin) | NotPendingAdmin |
| F3C-3 | behaviour | PASS | Nobody other than the lost administrator can overwrite the pending candidate (Unauthorized) | Unauthorized/Unauthorized |
| F3C-4 | behaviour | PASS | Pending candidate and admin are unchanged after refused attempts | pending=0x0000000000000000000000000000000000000056 admin=0xbBa605128ce1C3f0D2ED078b09e2330B6c9DFe4A |
| F3C-5 | behaviour | PASS | Existing attestor can still anchor while the handover is stuck | ok=true |
| F3C-6 | source-reasoning | NOTE | Source-reasoning: no expiry, cancel or timeout path exists in the source. The stuck state persists indefinitely. The EVM run covers one execution and cannot demonstrate indefinite persistence; that part is source reasoning. | not an executed check |
| F3C-7 | assumption | NOTE | Assumption (not EVM-provable): whether C's private key is lost, destroyed, or held by someone is a custody fact outside the EVM. Only the on-chain consequence (no caller can accept unless it is C) is observed here. | not an executed check |
| F3-4R-setAttestor | behaviour | PASS | Observed authorization class of setAttestor (computed from outsider and attestor reverts and admin success) | outsider=Unauthorized attestor=Unauthorized class=admin-gated |
| F3-4R-proposeAdmin | behaviour | PASS | Observed authorization class of proposeAdmin (computed from outsider and attestor reverts and admin success) | outsider=Unauthorized attestor=Unauthorized class=admin-gated |
| F3-4R-acceptAdmin-precondition | behaviour | PASS | PRECONDITION ONLY: with pendingAdmin zero, acceptAdmin reverts NoPendingAdmin for an outsider and for an attestor. This does NOT test candidate-only authorization (see F3-4R-acceptAdmin-candidate-*). | outsider=NoPendingAdmin attestor=NoPendingAdmin class=no-pending precondition observed (candidate-only auth... |
| F3-4R-anchor | behaviour | PASS | Observed authorization class of anchor (computed from outsider and attestor reverts and admin success) | outsider=Unauthorized attestor=ok class=attestor-gated |
| F3-4R-note | method | NOTE | ABI alone does not establish gating. This classification comes from executed probes, so it is observation, not an inference from function names. | not an executed check |
| F3-4R-acceptAdmin-candidate-0 | behaviour | PASS | Administrator proposes a valid candidate; pendingAdmin equals the candidate before any acceptAdmin probe | pending=0x0000000000000000000000000000000000000058 |
| F3-4R-acceptAdmin-candidate-1 | behaviour | PASS | Outsider calling acceptAdmin with a pending candidate reverts NotPendingAdmin | NotPendingAdmin |
| F3-4R-acceptAdmin-candidate-2 | behaviour | PASS | Existing attestor calling acceptAdmin with a pending candidate reverts NotPendingAdmin | NotPendingAdmin |
| F3-4R-acceptAdmin-candidate-3 | behaviour | PASS | pendingAdmin still equals the candidate after the two refused probes | pending=0x0000000000000000000000000000000000000058 |
| F3-4R-acceptAdmin-candidate-4 | behaviour | PASS | Proposed candidate calling acceptAdmin succeeds | ok=true reason= |
| F3-4R-acceptAdmin-candidate-5 | behaviour | PASS | admin() equals the candidate after acceptance | admin=0x0000000000000000000000000000000000000058 |
| F3-4R-acceptAdmin-candidate-6 | behaviour | PASS | pendingAdmin() is zero after acceptance | pending=0x0000000000000000000000000000000000000000 |
| F3-5R-a | behaviour | PASS | Outsider anchor is refused (Unauthorized). Source-level probe only; it does not simulate admin-key loss or attestor-key compromise. | Unauthorized |
| F3-5R-b | source-reasoning | NOTE | Compound administrator-loss plus attestor-compromise conclusions are source reasoning, combining F3A/F3C (admin loss, no revocation) with the assumption that an attacker holds an attestor key. They are not executed as one scenario here. | not an executed check |
| F2-6R | limitation-demo | PASS | LIMITATION DEMONSTRATED: the EVM lets a call originate from the burn address, so an accepted call here does not show whether anyone holds its key. This is a simulation property, not a contract vulnerability. (The original F2-6 expected a refusal and FAILED; see poc2 output.) | acceptAdmin from burn address ok=true; admin=0x000000000000000000000000000000000000dEaD |

---

## 9. Operator evidence versus Arena's own tests

| Item | Source | Reproduced by Arena? |
|---|---|---|
| Deployment tx `0x00e7d71f…`, block 340277748 | [OP] | NO |
| Checkpoint 341827131 and hash `0xb17d2c88…` | [OP] | Number only; hash NO |
| Tenderly historical state | [OP] archive | NO |
| Official RPC and PublicNode receipts and event sets | [OP] archive | NO |
| Sourcify matchId 64041134 and responses | [OP] | NO |
| Manifest `sourceVerification: verified` | [OP] | NO |
| Handover claims | [OP] archive | NO |
| Creation and runtime hashes | Operator file and Arena rebuild | YES (offline) |
| Runtime behaviour, role and sequence rules | Arena local EVM | YES (local only) |
| Admin-loss recovery analysis (Cases A, B, C) | Arena local EVM and source reasoning | YES for observable behaviour; custody is ASSUMPTION |
| Approval fingerprints | Repository | YES (offline) |

This assessment is AI-assisted. It is not independent human approval.

---

## 10. Files changed in revision 3 and revision 3.1

**Revision 3.1 changes:** modified `scripts/poc3.cjs`, `outputs/poc3.out`, `outputs/poc3-results.json`, this report, the README and `SHA256SUMS.txt`. All other files are preserved from `38cef73`.

**Created**
- `scripts/poc3.cjs`
- `outputs/poc3.out`
- `outputs/poc3-results.json`

**Modified**
- `P1_INDEPENDENT_TECHNICAL_REVIEW.md` (this document)
- `README.md`
- `SHA256SUMS.txt`

**Preserved unchanged**
- `scripts/poc.cjs`, `scripts/poc2.cjs`, `scripts/harness.cjs`, `scripts/build.cjs`, `scripts/rebuild-registry.mjs`, `scripts/compare-and-derive.mjs`
- `outputs/run.out`, `outputs/poc-results.json`, `outputs/poc2.out`, `outputs/poc2-results.json`, `outputs/build.out`
- All `inputs/` files

**Not modified:** repository Solidity source, the deployment manifest, the build identity, the approval JSON, deployment records, and operational gates. P1 remains `pending`. No transaction was sent, nothing was signed, and no private key was accessed.

---

## 11. Limitations

1. **The operator archive was not available to Arena.** Nothing in it is verified or relied on.
2. **No live RPC, explorer or Sourcify response.** Deployment, state, event history and source verification on chain are NOT VERIFIED.
3. **The local EVM is not Arbitrum Sepolia.** It does not model L2 gas, precompiles or sequencer behaviour.
4. **The EVM does not authenticate callers.** No simulation can show whether a private key is held or lost (§7.2, §7.3 Case C).
5. **Case C is modelled, not proven.** The "candidate never calls" model is an assumption about custody.
6. **Compound conclusions are source reasoning plus assumptions.** Admin loss combined with attestor compromise is not executed as one scenario (F3-5R-b).
7. **Repository Solidity tests were not run.**
8. **`solc` provenance** is checked only by recorded hash (BLD-2).
9. **`origin/main` application code** (trusted reader, confirmation worker, gate) was not executed or reviewed (EV-5).
10. **Live admin and attestor sets are unknown.** SOL-F1 and SOL-F3 assume the manifest configuration.
11. **The PoC scripts use absolute paths from the working environment.** They are preserved unchanged and were run from that environment (see README §3.3).
12. **This assessment is AI-assisted, not independent human approval.**

---

## 12. Conclusions

### A. Solidity and registry technical assessment

The contract is small (172 lines), with no external calls, no value handling and no upgrade path. Its stated invariants hold in local-EVM execution: role separation, admin and attestor non-overlap, per-ID sequence and hash continuity, and the constructor chain guard. The runtime hash and build identity reproduce offline.

The three findings, as revised:

- **SOL-F1 (first claim of an evidence ID): LOW as deployed.** Exact comparison shows a revoked squatter leaves the head unchanged (F1-4R). The risk requires a second attestor. It rises to MEDIUM if a second attestor is authorised and IDs are not bound to the attestor.
- **SOL-F2 (pending administrator): LOW.** The pending slot can be overwritten but not cleared. The earlier FAIL (F2-6) reflects the simulator's inability to establish key status, not a contract defect.
- **SOL-F3 (administrator-key loss): LOW, with a revised rationale.** The admin is recoverable only if a candidate was proposed before the loss and the candidate's key is available (Case B). With a candidate pending, `acceptAdmin` is restricted to that candidate: an outsider and the existing attestor are refused (`NotPendingAdmin`), verified on a fresh deployment. Without a prior proposal (Case A), admin-gated functions are permanently unavailable. With a stuck candidate (Case C), they remain unavailable for as long as the candidate's key is unavailable, which is a custody fact. Existing attestors keep anchoring in all cases. Escalate to MEDIUM if an attestor key is also compromised or lost while the admin is unavailable.

### B. Confidence in the supplied operator evidence

**Not assessable for the live evidence.** The archive was not available, so the operator's Tenderly, RPC, PublicNode, event, Sourcify and handover material cannot be checked. The manifest's `sourceVerification: verified` is an operator claim. **Moderate confidence in the offline build artefacts**, which Arena reproduced exactly. Approval fingerprints are consistent with the pinned artefacts.

### C. Readiness for independent human review

**Ready for offline review of the source, build, local-EVM behaviour and the revised admin-recovery analysis. Not ready for an approval package.** A human reviewer should start from the pinned commit, the reproducible build, the three harnesses, and §7. The reviewer should inspect the NOTE entries as source reasoning and assumptions, not as tests. Before any approval package is assembled, these remain open:

1. Supply the operator archive, or its path, and verify its SHA-256 against `b08d2d61…b423a` (TI-3, TI-4).
2. Verify `SHA256SUMS.txt` in the archive and read the handover and JSON evidence (EV-4).
3. Re-run deployment, historical-state (block 341827131), event-history and Sourcify checks against raw responses (DEP-1, SRC-1, HIST-1, EVT-1, EV-1).
4. Run the repository Solidity test suite at `3ee4da9` (TEST-1).
5. Decide explicitly how SOL-F1 (attestor namespacing before a second attestor), and SOL-F3 (a standing pending candidate versus its exposure, and attestor key custody), are handled.
6. Keep the pin at `3ee4da9` and state the reviewed tree in any record.

This is an AI-assisted technical assessment, not independent human approval. No reviewer, decision, signature or approval field has been filled, and P1 remains `pending`.
