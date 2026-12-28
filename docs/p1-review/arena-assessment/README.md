# PONTE P1 Registry — Arena AI-Assisted Technical Assessment (Revision 3.1)

> **Status: AI-assisted technical assessment. This is not an independent human audit and is not approval.**
> The P1 approval record (`contracts/ponte-registry-p1-approval.json`) remains `pending`. This folder does not change that record, the gates, the manifest, the build identity or any Solidity source.

## 1. What this is

This folder publishes Arena's technical review of the P1 Registry, `PonteRouteDecisionEvidenceRegistry`, with the scripts and raw outputs that support it.

| Item | Value |
|---|---|
| Contract | `PonteRouteDecisionEvidenceRegistry` |
| Address | `0xf35e06d6c1c93be386f130c20b7ee57300a32a4e` |
| Network | Arbitrum Sepolia, chain ID 421614 |
| Deployment tx | `0x00e7d71fea2fe5ea8742a8e99cd4efeab527cacaf1e4e1961469c9be453c3c06`, block 340277748 (operator-supplied) |
| Review checkpoint | block 341827131 (`0x145fde3b`), hash `0xb17d2c88…90e0d` (operator-supplied; hash not independently retrieved) |
| **Pinned review target** | **commit `3ee4da962517f7c6b5f6d8da68bf23fd25317bff`** |
| Publishing base | `origin/main` at `5e605f7`. Used only as the base for this branch. **It is not the review target.** |

The review is pinned to `3ee4da9`. Its Solidity source, deployment manifest, build identity and `foundry.toml` are unchanged on `origin/main`. Application-layer evidence code on `main` was not reviewed.

## 2. Revision history

- **Revision 1–2** (commit `ab9096a`): initial review, then 27-check and 23-check PoC runs.
- **Revision 3** (`38cef73`): corrections and a second validation pass.
- **Revision 3.1** (this commit): corrects the F3-4R `acceptAdmin` probe, which tested only the no-pending precondition. Adds fresh-deployment candidate-only authorization checks. Changes are listed in §6.

The main report is `P1_INDEPENDENT_TECHNICAL_REVIEW.md`. Everything else supports it.

## 3. Files

```
P1_INDEPENDENT_TECHNICAL_REVIEW.md   Main report (revision 3.1): findings, statuses, admin-recovery analysis, conclusions A/B/C
README.md                            This file
SHA256SUMS.txt                       SHA-256 of every other file in this folder
scripts/
  harness.cjs                        Local-EVM helper, loaded by poc.cjs (revision 1)
  poc.cjs                            27-check local-EVM script (revision 1). Preserved unchanged.
  poc2.cjs                           23-check local-EVM script (revision 2). Preserved unchanged for history. Contains a hard-coded F3-4 (see §5).
  poc3.cjs                           46-entry local-EVM script (revision 3.1): 40 executed checks plus 6 NOTE entries
  build.cjs                          Independent solc 0.8.28 recompile of the pinned source; prints creation and runtime keccak
  rebuild-registry.mjs               Operator-packet rebuild script (earlier session; unchanged)
  compare-and-derive.mjs             Operator-packet comparison script (earlier session; unchanged; see §8)
outputs/
  run.out                            Complete console output of poc.cjs: the 27 checks (JSON array)
  poc-results.json                   The same 27 results, as written by poc.cjs
  poc2.out                           Console output of poc2.cjs: the 23 checks
  poc2-results.json                  The same 23 results, as written by poc2.cjs (includes the retained F2-6 FAIL)
  poc3.out                           Console output of poc3.cjs: 46 entries (40 PASS, 6 NOTE)
  poc3-results.json                  The same 46 entries, as written by poc3.cjs
  build.out                          Output of build.cjs: independent recompile hashes
inputs/
  abi.json                           ABI from the solc output (read by the PoC scripts)
  rebuilt-creation.hex               Creation bytecode (2593 bytes) from the operator's rebuild; keccak 0x940b3099…
  rebuilt-runtime.hex                Runtime bytecode (2131 bytes) from the operator's rebuild; keccak 0x4ee5b039…
  rebuild-summary.json               Recorded summary of the operator's rebuild
  solc-standard-json-output.json     solc standard-JSON output used for the ABI comparison
  compare-and-derive.json            Recorded output of the operator's offline derivation (see §8)
  network-attempts.txt               Recorded log of failed live-endpoint attempts from the sandbox
```

**Not published, and why:**

| Excluded | Reason |
|---|---|
| `Registry.sol` (copy of the pinned source) | Not needed here. A copy could be mistaken for the source of record. Obtain it with `git show 3ee4da962517f7c6b5f6d8da68bf23fd25317bff:contracts/src/PonteRouteDecisionEvidenceRegistry.sol`. SHA-256 at the pin: `27170a206018b42ad1f6bfc0f65b724b2fc3d1b1bc4d8ef3c41de85477b4a51b`. |
| `P1_OPERATOR_EVIDENCE_PACKET.md` | Operator-side document, not part of the Arena assessment. |
| Operator archive `ponte-p1-live-evidence.tar.gz` | **Not available to Arena.** Nothing from it is published or relied on. |
| Unrelated modified files in the development workspace | Not part of this review. |
| `docs-registry-deliverables/`, `transfer/`, `p1-m3-remediation/` | Other workstreams, not used as evidence. |

## 4. Execution methodology

### 4.1 Evidence categories

- **[AR-REB]** Arena offline reproduction: `scripts/build.cjs`, `outputs/build.out`.
- **[AR-EVM]** Arena local-EVM execution (`@ethereumjs/evm` 10.2.0, chain ID 421614, Prague). **Not Arbitrum Sepolia. Not deployed-chain evidence.**
- **[AR-SRC]** Arena reasoning from the pinned source. **Not executed.**
- **[ASSUMPTION]** A custody or operational fact that the EVM cannot establish.
- **[OP]** Operator-collected material from the operator packet or task text. **Not retrieved by Arena.**
- **[NOT VERIFIED]** Anything Arena could not access.

**How to read the results.** A PASS in a local-EVM check means the stated behaviour was observed in the local EVM. It does not mean the contract is secure. A NOTE entry in `poc3` is not a check. It records source reasoning, an assumption or a method statement, and it never carries PASS or FAIL.

### 4.2 Reproducing the offline recompile

`scripts/build.cjs` reads `Registry.sol` from its working directory. Place the pinned source there first:

```bash
git show 3ee4da962517f7c6b5f6d8da68bf23fd25317bff:contracts/src/PonteRouteDecisionEvidenceRegistry.sol > Registry.sol
# expected SHA-256: 27170a206018b42ad1f6bfc0f65b724b2fc3d1b1bc4d8ef3c41de85477b4a51b
node scripts/build.cjs
```

It needs `solc` 0.8.28+commit.7893614a and `ethers`. The compiler used came from the pinned repository's `contracts/node_modules/solc`, with `soljson.js` SHA-256 `9ef37cc1…3861970`. That hash has not been checked against an upstream release. Expected output is `outputs/build.out`.

### 4.3 Reproducing the PoC runs

The PoC scripts use `@ethereumjs/evm@10`, `@ethereumjs/common@10`, `@ethereumjs/util@10`, `@ethereumjs/statemanager@10` and `ethers@6.17.0`.

**Path dependencies (important).** The scripts are preserved exactly as they were run. They contain absolute paths from the working environment, which were not changed:

- `/tmp/p1-remediation/node_modules/ethers` and `/tmp/poc/node_modules/...` (module resolution)
- `/tmp/poc/abi.json` (`poc.cjs`, `poc2.cjs`, `poc3.cjs`)
- `/home/user/ponte/p1-evidence-packet/raw/rebuilt-creation.hex` and `/home/user/ponte/p1-evidence-packet/raw/` (`poc.cjs`, `poc2.cjs`, `poc3.cjs`)
- `git -C /tmp/p1-remediation show 3ee4da9:contracts/ponte-registry-deployment-manifest.json` (reads the manifest for constructor arguments)
- Output paths under `/home/user/ponte/p1-evidence-packet/…` (`poc.cjs`, `poc2.cjs`, `poc3.cjs` write their JSON there)

To run from this folder, edit those paths to point at `inputs/` and `outputs/`. **The three scripts were run from the original workspace, not from this folder. Their behaviour from here has not been re-tested.** Do not treat a re-run from another path as reproducing the recorded outputs until it has been done and compared.

### 4.4 What each PoC run covers

- **`poc.cjs` (27 checks):** constructor deployment and events, role boundaries, sequence and hash continuity, zero-value guards, a second-attestor first claim, pending-admin handover, an ABI check for absent recovery functions, and two constructor guards.
- **`poc2.cjs` (23 checks):** runtime hash (V-1), exact event topics (V-2, V-8), revocation and re-add (V-4..V-7), SOL-F1 conditions (F1-1..F1-4), SOL-F2 overwrite and cancel attempts (F2-1..F2-6), SOL-F3 admin-loss behaviour (F3-1..F3-5).
- **`poc3.cjs` (46 entries: 40 checks and 6 NOTE):** on **fresh deployments** for each scenario. Candidate-only authorization of `acceptAdmin` is tested in `F3-4R-acceptAdmin-candidate-0..6`. The no-pending precondition is tested separately in `F3-4R-acceptAdmin-precondition`.
  - **F1-4R:** exact comparison of `latestSequence` and `latestPayloadHash` (and the full returned bytes) before and after revoking a squatting attestor.
  - **F3A:** administrator lost with no pending candidate.
  - **F3B:** administrator lost after proposing a valid candidate; the candidate accepts with no further admin transaction (computed count).
  - **F3C:** administrator lost, candidate never acts (a model of key unavailability, not a proof).
  - **F3-4R:** computed authorization classification of each function from executed reverts and an admin-success probe. It replaces the hard-coded F3-4 in `poc2`.
  - **F3-5R:** outsider-refusal probe, renamed. It is not a simulation of key loss or key compromise.
  - **F2-6R:** demonstrates that the simulator lets the burn-address caller act. It records a limitation, not a contract finding.

## 5. Superseded items in earlier scripts (kept for history)

Earlier outputs are preserved unchanged. The following items are superseded or corrected:

| Earlier item | Script | Problem | Replacement |
|---|---|---|---|
| F3-4 | `poc2.cjs` | `true` hard-coded. Proved nothing. | **F3-4R** in `poc3.cjs` (computed classification). |
| F1-4 | `poc2.cjs` | Checked only that the head was non-zero. | **F1-4R** in `poc3.cjs` (exact equality of both fields and the full bytes). |
| F2-6 | `poc2.cjs` | Expected the simulator to refuse a burn-address caller. **FAILED.** | **Retained as FAIL** for history. Reclassified as a test-design limitation (report §7.2). **F2-6R** added. |
| F3-5 | `poc2.cjs` | Worded as if it simulated key loss plus compromise. | **F3-5R** in `poc3.cjs`. Outsider probe only. |

The F2-6 FAIL is kept deliberately. It shows that a simulation cannot establish whether a private key is held or lost. It is not a vulnerability in the contract.

## 6. Corrections made in revision 3

1. **F3-4:** replaced the hard-coded `true` with a computed authorization classification (F3-4R). The ABI alone is not claimed to prove gating.
2. **SOL-F3:** replaced the single admin-loss scenario with three fresh-deployment cases (A: no pending candidate; B: lost after a valid proposal; C: candidate never acts). Separated observable behaviour from custody assumptions. Severity remains LOW, with an explicit escalation condition, and the rationale is revised.
3. **F1-4:** replaced the non-zero check with exact equality of `latestSequence` and `latestPayloadHash`, captured before and after revocation (F1-4R).
4. **F3-5:** renamed F3-5R. The compound conclusion is marked as source reasoning plus assumption.
5. **F2-6:** kept the original FAIL. Explained why EVM simulation cannot establish key status. Added F2-6R, which demonstrates that limit.
6. **Non-executed items** in the new script are NOTE entries, not PASS.
7. **`acceptAdmin` (revision 3.1):** the earlier probe showed only the no-pending precondition and was labelled as candidate-gated. It is renamed `F3-4R-acceptAdmin-precondition`. Candidate-only authorization is tested separately (`F3-4R-acceptAdmin-candidate-0..6`) with computed assertions.

Items 1–5 are described in the report, §0. Item 7 is described in report §0 (revision 3.1).

## 7. What Arena could not access

| Item | Status | Reason |
|---|---|---|
| Operator archive `ponte-p1-live-evidence.tar.gz` | **NOT VERIFIED** | Not available to Arena. Its SHA-256 (expected `b08d2d61…b423a`) was not computed. |
| `SHA256SUMS.txt`, `OPERATOR-HANDOVER.md` from the archive | **NOT VERIFIED** | Same reason. |
| Arbitrum RPC, PublicNode, Arbiscan, Sourcify | **NOT VERIFIED** | Connection failures or DNS failures. See `inputs/network-attempts.txt`. Not retried in revision 3. |
| Tenderly historical state at 341827131 | **NOT VERIFIED** | Only available in the archive. |
| On-chain receipt and event history | **NOT VERIFIED** | Requires RPC. |
| Repository Solidity test suite | **NOT VERIFIED (not run)** | No Foundry toolchain. |

The sandbox's outbound access is limited to GitHub, npm and PyPI hosts. These failures are environmental, not findings about the registry.

## 8. Notes on recorded outputs

- `inputs/compare-and-derive.json` was produced in the earlier operator-packet session. It reports that the rebuilt creation and runtime match a Foundry artefact, and that the derived deployment input has keccak `0x676ebe27…`. The script reads that artefact from `/tmp/p1-remediation/contracts/out/...`. **Arena did not re-run this script for publication, and did not re-verify the Foundry artefact.** Treat its contents as recorded output only.
- The same file states its own limit: the deployment input is not compared with the on-chain transaction input, which requires RPC and is NOT VERIFIED.

## 9. Findings at a glance

Full statuses and evidence references are in the report, §2.

**SOL-F1 — first claim of an evidence ID — LOW as deployed (MEDIUM if a second attestor is authorised).** Exact comparison (F1-4R) shows that revoking a squatting attestor leaves its head unchanged. The risk requires a second attestor.

**SOL-F2 — pending administrator cannot be cleared — LOW.** A pending candidate can be overwritten but not cleared to zero. The earlier FAIL (F2-6) reflects a simulator limit, not a contract defect.

**SOL-F3 — administrator-key loss — LOW, with explicit escalation.** Recovery is possible only if a candidate was proposed before the loss and its key is available (Case B). Without a prior proposal (Case A), the admin-gated functions are permanently unavailable. With a candidate that never acts (Case C), they remain unavailable while that candidate's key is unavailable, which is a custody fact. Existing attestors keep anchoring in every case. Escalate to MEDIUM if an attestor key is also compromised or lost while the admin is unavailable.

## 10. Limitations

1. The operator archive was not available to Arena. Nothing in it is verified or relied on.
2. No live RPC, explorer or Sourcify response was obtained. Deployment, state, event history and on-chain source verification are unverified.
3. The local EVM is not Arbitrum Sepolia. It does not model L2 gas, precompiles or sequencer behaviour.
4. **The EVM does not authenticate callers.** It cannot establish whether a private key is held or lost (report §7.2, §7.3 Case C).
5. **Case C is modelled, not proven.** The "candidate never calls" model is an assumption about custody.
6. **Compound conclusions are source reasoning plus assumptions.** Admin loss combined with attestor compromise is not executed as one scenario.
7. Repository Solidity tests were not run.
8. `solc` provenance is checked only by recorded hash.
9. `origin/main` application code (trusted reader, confirmation worker, gate) was not executed or reviewed.
10. The live admin and attestor sets are unknown. SOL-F1 and SOL-F3 assume the manifest configuration.
11. The PoC scripts were run from their original workspace paths and have not been re-run from this folder (§4.3).
12. This assessment is AI-assisted. It is not independent human approval.
