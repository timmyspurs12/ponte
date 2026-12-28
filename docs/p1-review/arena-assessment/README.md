# PONTE P1 Registry — Arena AI-Assisted Technical Assessment

> **Status: AI-assisted technical assessment. This is not an independent human audit and is not approval.**
> The P1 approval record (`contracts/ponte-registry-p1-approval.json`) remains `pending`. This folder does not change that record, the gates, the manifest, the build identity or any Solidity source.

## 1. What this is

This folder publishes the technical review of the P1 Registry, `PonteRouteDecisionEvidenceRegistry`, together with the scripts and raw outputs that support it.

| Item | Value |
|---|---|
| Contract | `PonteRouteDecisionEvidenceRegistry` |
| Address | `0xf35e06d6c1c93be386f130c20b7ee57300a32a4e` |
| Network | Arbitrum Sepolia, chain ID 421614 |
| Deployment tx | `0x00e7d71fea2fe5ea8742a8e99cd4efeab527cacaf1e4e1961469c9be453c3c06`, block 340277748 (operator-supplied) |
| Review checkpoint | block 341827131 (`0x145fde3b`), hash `0xb17d2c88…90e0d` (operator-supplied; hash not independently retrieved) |
| **Pinned review target** | **commit `3ee4da962517f7c6b5f6d8da68bf23fd25317bff`** |
| Branch base | `origin/main` at `5e605f7`, used only as the publishing base. It is **not** the review target. |

The review is pinned to `3ee4da9`. Its Solidity source, deployment manifest, build identity and `foundry.toml` are unchanged on `origin/main`. Application-layer evidence code on `main` was not reviewed.

## 2. Files

The main report is `P1_INDEPENDENT_TECHNICAL_REVIEW.md`. Everything else supports it.

```
P1_INDEPENDENT_TECHNICAL_REVIEW.md   Main report: findings, statuses, conclusions A/B/C
README.md                            This file
SHA256SUMS.txt                       SHA-256 of every other file in this folder
scripts/
  harness.cjs                        Local-EVM harness: loads creation bytecode, deploys, and provides helpers
  poc.cjs                            27-check local-EVM test script (runs the checks, writes poc-results.json)
  poc2.cjs                           23-check local-EVM test script added in revision 2
  build.cjs                          Independent solc 0.8.28 recompile of the pinned source; prints creation and runtime keccak
  rebuild-registry.mjs               Operator-packet rebuild script (earlier session; unchanged)
  compare-and-derive.mjs             Operator-packet comparison script (earlier session; unchanged; see §6)
outputs/
  run.out                            Complete console output of poc.cjs: the 27-check results (JSON array)
  poc-results.json                   The same 27 results as written by poc.cjs
  poc2.out                           Console output of poc2.cjs: the 23-check results
  poc2-results.json                  The same 23 results as written by poc2.cjs
  build.out                          Output of build.cjs: independent recompile hashes
inputs/
  abi.json                           ABI from the solc output (read by the PoC scripts)
  rebuilt-creation.hex               Creation bytecode (2593 bytes) from the operator's rebuild; keccak 0x940b3099…
  rebuilt-runtime.hex                Runtime bytecode (2131 bytes) from the operator's rebuild; keccak 0x4ee5b039…
  rebuild-summary.json               Recorded summary of the operator's rebuild (compiler, settings, hashes)
  solc-standard-json-output.json     solc standard-JSON output used for the ABI comparison
  compare-and-derive.json            Recorded output of the operator's offline derivation (see §6)
  network-attempts.txt               Recorded log of failed live-endpoint attempts from the sandbox
```

**Not published, and why:**

| Excluded | Reason |
|---|---|
| `Registry.sol` (copy of the pinned source) | Not needed in the review folder. A copy could be mistaken for the source of record. Obtain it with `git show 3ee4da962517f7c6b5f6d8da68bf23fd25317bff:contracts/src/PonteRouteDecisionEvidenceRegistry.sol`. Its SHA-256 at the pin is `27170a206018b42ad1f6bfc0f65b724b2fc3d1b1bc4d8ef3c41de85477b4a51b`. |
| `P1_OPERATOR_EVIDENCE_PACKET.md` | Operator-side document, not part of the Arena assessment. |
| Operator archive `ponte-p1-live-evidence.tar.gz` | **Not available to Arena.** Not found in the sandbox (see §4). Nothing from it is published or relied on here. |
| Unrelated modified files in the development workspace | Not part of this review. Excluded by publishing from a clean worktree based on `origin/main`. |
| `docs-registry-deliverables/p1-evidence/*`, `transfer/*`, `p1-m3-remediation/*` | Other workstreams. Not used as evidence in this review. |

## 3. Execution methodology

### 3.1 Evidence categories

Each claim in the report is tagged with one of these categories:

- **Arena offline reproduction [AR-REB]**: Arena recompiled the pinned source with the pinned compiler and compared hashes. `scripts/build.cjs`, output `outputs/build.out`.
- **Arena local-EVM execution [AR-EVM]**: Arena ran the creation bytecode and calls in a local EVM. `scripts/poc.cjs` (27 checks) and `scripts/poc2.cjs` (23 checks). The EVM is `@ethereumjs/evm` 10.2.0 with chain ID 421614 and Prague. **This is not Arbitrum Sepolia and is not deployed-chain evidence.**
- **Operator-collected [OP]**: deployment tx and block, checkpoint hash, matchId 64041134, Tenderly, RPC, PublicNode, event sets, Sourcify responses, and the handover document. These are described in the operator packet and task text. **Arena did not retrieve them and could not read the archive that contains them.**
- **Inaccessible to Arena [NOT VERIFIED]**: any live RPC, explorer or Sourcify response, and the operator archive. See §4.

### 3.2 Reproducing the offline recompile

`scripts/build.cjs` reads `Registry.sol` from its working directory. Place the pinned source there first:

```bash
git show 3ee4da962517f7c6b5f6d8da68bf23fd25317bff:contracts/src/PonteRouteDecisionEvidenceRegistry.sol > Registry.sol
# expected SHA-256: 27170a206018b42ad1f6bfc0f65b724b2fc3d1b1bc4d8ef3c41de85477b4a51b
node scripts/build.cjs
```

It needs `solc` 0.8.28+commit.7893614a (the version used here comes from the pinned repository's `contracts/node_modules/solc`; its `soljson.js` SHA-256 was recorded as `9ef37cc1…3861970`, but this has not been checked against an upstream release) and `ethers`. Expected output is in `outputs/build.out`.

### 3.3 Reproducing the PoC runs

Both PoC scripts use the `@ethereumjs/*` packages and `ethers`. The packages used were `@ethereumjs/evm@10`, `@ethereumjs/common@10`, `@ethereumjs/util@10`, `@ethereumjs/statemanager@10` and `ethers@6.17.0`.

**Path dependencies, important:** the scripts were preserved exactly as run and contain absolute paths from the working environment, which were not changed:

- `/tmp/p1-remediation/node_modules/ethers` and `/tmp/poc/node_modules/ethers`
- `/tmp/poc/abi.json`, `/tmp/poc/node_modules/...`
- `/home/user/ponte/p1-evidence-packet/raw/rebuilt-creation.hex` (in `poc.cjs`, `poc2.cjs`) and `/home/user/ponte/p1-evidence-packet/raw/` (in `poc2.cjs`, `harness.cjs`)
- `git -C /tmp/p1-remediation show 3ee4da9:contracts/ponte-registry-deployment-manifest.json`
- Result files written to `/home/user/ponte/p1-evidence-packet/…`

To run them elsewhere, the paths must be edited to point at this folder (`inputs/` for the hex, ABI and manifest; `outputs/` for results). **These scripts were run in the original workspace, not from this published folder. Their behaviour from this location has not been re-tested.** Do not treat a re-run from a different path as reproducing the recorded outputs until it has been done and compared.

### 3.4 What the two PoC runs check

- **`poc.cjs` (27 checks, `outputs/run.out`)**: constructor deploys on chain 421614, constructor events, admin decode, role boundaries (non-attestor, non-admin, admin cannot anchor, admin/attestor overlap), sequence and hash continuity, zero-value guards, a second-attestor first-claim scenario, pending-admin handover, admin-key-loss ABI check, and two constructor guards.
- **`poc2.cjs` (23 checks, `outputs/poc2.out`)**: runtime hash equals the manifest (V-1), exact event topic checks (V-2, V-8), revocation and re-add (V-4..V-7), SOL-F1 conditions (F1-1..F1-4), SOL-F2 overwrite and cancel attempts (F2-1..F2-6), and SOL-F3 admin-loss behaviour (F3-1..F3-5).

**Test-quality notes (from the report, §8.2):**

- Some `poc.cjs` checks (R-2..R-5) assert only that a call reverts, not the reason.
- The `detail` strings in `poc.cjs` are partly literal text. The pass conditions are computed.
- **F2-6 in `poc2.cjs` failed. This is a test-design error, not a contract failure.** It asked the EVM to prove that a burn address has no key, which a local simulation cannot show, because any caller can act as any address.
- F1-4 checks only that the head is non-zero, not that it is unchanged.
- F3-5 only shows that an outsider cannot anchor. It does not fully test the compound admin-loss-plus-attestor-compromise case.

The 27 `poc.cjs` results are reported as PASS for behaviour observed locally. They are not proof that the contract is secure.

## 4. What Arena could not access

| Item | Status | Reason |
|---|---|---|
| Operator archive `ponte-p1-live-evidence.tar.gz` | **NOT VERIFIED; not found** | Not in the sandbox, git history, GitHub releases or code search. Its SHA-256 (expected `b08d2d61d9d1e09f31fdbe15af578a327b5f7579f0bea0ffbf67a8d1049b423a`) was not computed. |
| `SHA256SUMS.txt`, `OPERATOR-HANDOVER.md` from the archive | **NOT VERIFIED** | Same reason. |
| Official Arbitrum RPC (`sepolia-rollup.arbitrum.io/rpc`) | **NOT VERIFIED** | HTTP 000 (connection failure). See `inputs/network-attempts.txt`. |
| PublicNode (`public-en.sepolia.arbitrum.io`) | **NOT VERIFIED** | DNS resolution failure. |
| Arbiscan (`sepolia.arbiscan.io`) | **NOT VERIFIED** | HTTP 000. |
| Sourcify (`sourcify.dev`, `repo.sourcify.dev`) | **NOT VERIFIED** | HTTP 000. Matches matchId 64041134 and the exact-match status are therefore unverified by Arena. |
| Tenderly historical state at 341827131 | **NOT VERIFIED** | Only available inside the archive, which Arena could not access. |
| On-chain deployment receipt, event history | **NOT VERIFIED** | Requires RPC. |
| Repository Solidity test suite | **NOT VERIFIED (not run)** | No Foundry toolchain was available. |

The sandbox's outbound access is limited to GitHub, npm and PyPI hosts. The endpoint failures above are environmental, not findings about the registry. Endpoints were not retried in the final revision.

## 5. Findings

Statuses: PASS, FAIL, NOT VERIFIED, INCOMPLETE, NOT APPLICABLE. Severities: CRITICAL, HIGH, MEDIUM, LOW, INFORMATIONAL. The full table, with evidence references, is in the report, §2.

### 5.1 Reproduced by Arena offline or locally

| ID | Result | Severity | Basis |
|---|---|---|---|
| TI-1 | PASS | INFORMATIONAL | Pinned artefact hashes at `3ee4da9` |
| TI-2 | PASS (pin held) | MEDIUM | `origin/main` is 4 commits ahead; Solidity, manifest, build identity and `foundry.toml` unchanged |
| SRC-2 / BLD-1 | PASS (offline) | INFORMATIONAL | Recompile reproduces creation `0x940b3099…` (2593 bytes) and runtime `0x4ee5b039…` (2131 bytes) |
| BLD-2 | INCOMPLETE | LOW | `solc` binary provenance not compared with an upstream release checksum |
| DEP-2 | PASS (local EVM) | INFORMATIONAL | Runtime returned by the pinned creation code hashes to the manifest runtime hash |
| EVT-2 / EVT-3 | PASS (local) | INFORMATIONAL | Constructor and `EvidenceAnchored` event topics asserted |
| SOL-P1..P4 | PASS (local) | INFORMATIONAL | Role boundaries, sequence and continuity, constructor guards, revocation and re-add |
| SOL-F4 | NOT APPLICABLE | INFORMATIONAL | Payload content is out of scope by design |
| SOL-F5 | PASS (no replay path identified) | INFORMATIONAL | Chain-ID check only in the constructor |
| EV-2 | PASS | INFORMATIONAL | Approval-JSON fingerprints equal canonical hashes of the pinned manifest and build identity |
| EV-3 | PASS (observed) | INFORMATIONAL | Approval JSON on `origin/main` is `pending`, with no reviewer or decision |

### 5.2 The three Solidity findings (revised)

**SOL-F1: any attestor can claim an unused evidence ID first. Severity: LOW as deployed (previously MEDIUM); MEDIUM if a second attestor is authorised.**
- With the manifest's configuration (one attestor), an outsider is refused (F1-1). With one attestor, no other writer exists to pre-empt its IDs.
- The risk requires a second attestor, which requires an admin action or a compromised attestor key.
- Revoking the squatting attestor does not clear the squatted head (F1-4), because the registry is append-only with no reset.
- The live attestor set is **NOT VERIFIED**. This rating assumes the manifest configuration.
- Options: namespace heads by attestor, derive IDs from the attestor, or commit to a single-attestor deployment. Any of these changes the contract and needs a new deployment and review target. None has been applied.

**SOL-F2: a pending admin cannot be cleared to zero or cancelled by the admin's own address, but it can be overwritten. Severity: LOW (wording corrected).**
- `proposeAdmin(0)` reverts (`ZeroAddress`, F2-2). `proposeAdmin(admin)` reverts (`AlreadyAdmin`, F2-3).
- Overwriting works (F2-1), and the overwritten candidate is refused (F2-4).
- Exposure: while a candidate is pending, its key can take over admin. Overwriting neutralises it. Proposing a burn address is a workaround (F2-5), but its inertness cannot be shown by simulation (F2-6 test-design error).

**SOL-F3: loss of the admin key disables `setAttestor` and `proposeAdmin`. Severity: LOW for admin loss alone (previously MEDIUM); a conditional MEDIUM compound case.**
- Permanently unavailable: adding or revoking attestors, and changing the admin (F3-2, F3-3).
- Still available: `anchor` by existing attestors, with no admin check (F3-1). Existing attestors keep anchoring.
- Compound case: if an attestor key is also compromised, the attacker can keep anchoring forward and nothing can revoke it on chain. If the sole attestor key is lost, anchoring stops and cannot be restored without the admin.
- Mitigation is key custody (e.g. a multisig for the admin role). Not a contract change.

### 5.3 Operator-collected, not verified by Arena

| ID | Claim | Status |
|---|---|---|
| DEP-1 | Deployed code and deployment receipt | NOT VERIFIED |
| SRC-1 | Sourcify matchId 64041134 (exact, creation and runtime match) | NOT VERIFIED |
| HIST-1 | Historical state at 341827131 | NOT VERIFIED |
| EVT-1 | Full on-chain event history | NOT VERIFIED |
| EV-1 | Manifest field `sourceVerification.status: verified` | NOT VERIFIED (operator claim) |
| EV-4 | Handover document claims | NOT VERIFIED (archive not available) |
| TI-3 / TI-4 | Archive SHA-256 and internal checksums | NOT VERIFIED (archive not available) |

## 6. Notes on recorded outputs

- `inputs/compare-and-derive.json` was produced in the earlier operator-packet session. It reports that the rebuilt creation and runtime match a Foundry artefact, and that the derived deployment input has keccak `0x676ebe27…`. The script reads that artefact from `/tmp/p1-remediation/contracts/out/...`. **Arena did not re-run this script for the publication step, and did not re-verify the Foundry artefact.** Treat its contents as recorded output only.
- The same file records its own limit: the deployment input is **not** compared with the on-chain transaction input, which needs RPC and is NOT VERIFIED.

## 7. Limitations

1. The operator archive was not available to Arena. Nothing in it has been verified or relied on.
2. No live RPC, explorer or Sourcify response was obtained. Deployment, state, event history and source verification on chain are unverified.
3. The local EVM is not Arbitrum Sepolia. It does not model L2 gas, precompiles or sequencer behaviour.
4. The PoC scripts are Arena's own. They have not been independently reviewed. Some checks are weak, and one check (F2-6) is a test-design error. See §3.4.
5. Repository Solidity tests were not run.
6. The `solc` binary's provenance was checked only by its recorded hash.
7. Application code on `origin/main` (the trusted reader, confirmation worker, and gate) was not reviewed.
8. The live admin and attestor sets are unknown. SOL-F1 and SOL-F3 assume the manifest configuration.
9. The scripts were run from their original workspace paths and have not been re-run from this folder (§3.3).

## 8. Conclusions (summary; full text in the report, §12)

- **A. Solidity and registry technical assessment:** no invariant failure was found in local-EVM execution. The three findings are design properties, with the revised severities above.
- **B. Confidence in operator-supplied evidence:** not assessable for the live evidence, because none of it could be read. Moderate confidence in the offline build artefacts, which Arena reproduced.
- **C. Readiness for independent human review:** ready for offline review of the source, build and local-EVM behaviour. Not ready for an approval package until the archive is supplied and the live checks are re-run from raw responses.

This is an AI-assisted technical assessment. It is not an independent human audit and not approval. The P1 decision remains `pending`.
