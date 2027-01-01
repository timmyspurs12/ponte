# P1 — Independent Registry Review Package (Reviewer Brief)

**Packet status:** PREPARED FOR INDEPENDENT REVIEW  
**P1 status:** OUTSTANDING — no independent approval is recorded by this packet.  
**Review target commit:** `e8d76bb0b7e2cab872cf4e0d4cd2457c4296c40b`  
**Target network:** Arbitrum Sepolia, chain ID `421614`  
**Review scope:** deployed `PonteRouteDecisionEvidenceRegistry` v1.0.0 only.

This brief is the cover sheet and evidence map for an independent Solidity/EVM reviewer. The controlling checklist and sign-off form are in [P1_REGISTRY_INDEPENDENT_REVIEW.md](./P1_REGISTRY_INDEPENDENT_REVIEW.md). The reviewer must complete that record, attach or link reproducible evidence, and sign it. The packet author, project owner, operator, CI, or an AI assistant must not fill in the reviewer's findings or signature.

---

## 1. Independence and decision required

The reviewer must be a technically competent person or organisation with demonstrable Solidity/EVM deployment-review experience. They must not be the person who authored the Registry, prepared its deployment manifest, or deployed it. Any material relationship, prior involvement, or conflict must be disclosed.

The review must independently establish whether the committed manifest identifies the deployed contract, source/build, deployment transaction and block, current administrator, initial attestor, and role history accurately. It must reach one of:

- **APPROVE** — all critical identifiers and required evidence independently verified; no unresolved critical discrepancy.
- **REJECT** — a critical mismatch, unsafe condition, or material defect is established.
- **INCOMPLETE** — one or more required checks cannot be independently completed or evidenced.

Do not turn an unavailable explorer/RPC endpoint, incomplete event history, missing build dependency, or unresolved mismatch into PASS. Record the exact reason and evidence.

**This is not** a full application audit, financial audit, payment-provider approval, KMS review, confirmation-worker approval, signing authorisation, or production-readiness approval. P1 sign-off does not activate any worker or permit a confirmation write.

## 2. Freeze the review target

The review target is the immutable Git commit:

`e8d76bb0b7e2cab872cf4e0d4cd2457c4296c40b`

The reviewer should clone the public repository and check out this exact commit before examining source or calculating hashes:

```bash
git clone https://github.com/timmyspurs12/ponte.git
cd ponte
git checkout e8d76bb0b7e2cab872cf4e0d4cd2457c4296c40b
git rev-parse HEAD
```

The final command must print the exact SHA above. Do not silently substitute a later `main`, branch head, tag, or local working tree. If the reviewer believes a later commit is the proper target, stop and obtain a new review-target decision; do not mix files from different commits.

At minimum, calculate and retain SHA-256 digests for:

- `contracts/ponte-registry-deployment-manifest.json`
- `contracts/ponte-registry-build-identity.json`
- `contracts/src/PonteRouteDecisionEvidenceRegistry.sol`
- `contracts/foundry.toml`
- `contracts/package.json`
- `contracts/package-lock.json`
- `contracts/script/DeployPonteRouteDecisionEvidenceRegistry.s.sol`
- `contracts/tools/verify-registry-deployment.mjs`
- `contracts/tools/registry-deployment-manifest.mjs`
- `contracts/tools/registry-build-identity.mjs`

Record the digests in the formal review record or in a referenced evidence file. Git blob IDs are not substitutes for SHA-256 file digests.

## 3. Canonical files and reading order

All files below must be read from the frozen commit, not copied from an unpinned branch.

| Purpose | Canonical file |
|---|---|
| Formal scope, required checks, findings and reviewer sign-off | [`docs/P1_REGISTRY_INDEPENDENT_REVIEW.md`](./P1_REGISTRY_INDEPENDENT_REVIEW.md) |
| Canonical deployment record | [`contracts/ponte-registry-deployment-manifest.json`](../contracts/ponte-registry-deployment-manifest.json) |
| Canonical build identity | [`contracts/ponte-registry-build-identity.json`](../contracts/ponte-registry-build-identity.json) |
| Manifest schema | [`contracts/ponte-registry-deployment-manifest.schema.json`](../contracts/ponte-registry-deployment-manifest.schema.json) |
| Solidity implementation | [`contracts/src/PonteRouteDecisionEvidenceRegistry.sol`](../contracts/src/PonteRouteDecisionEvidenceRegistry.sol) |
| Deployment script | [`contracts/script/DeployPonteRouteDecisionEvidenceRegistry.s.sol`](../contracts/script/DeployPonteRouteDecisionEvidenceRegistry.s.sol) |
| Registry unit tests | [`contracts/test/PonteRouteDecisionEvidenceRegistry.t.sol`](../contracts/test/PonteRouteDecisionEvidenceRegistry.t.sol) |
| Deployment-guard tests | [`contracts/test/DeployPonteRouteDecisionEvidenceRegistry.t.sol`](../contracts/test/DeployPonteRouteDecisionEvidenceRegistry.t.sol) |
| Strict manifest validator | [`contracts/tools/registry-deployment-manifest.mjs`](../contracts/tools/registry-deployment-manifest.mjs) |
| Build-identity generator | [`contracts/tools/registry-build-identity.mjs`](../contracts/tools/registry-build-identity.mjs) |
| Read-only deployment verifier | [`contracts/tools/verify-registry-deployment.mjs`](../contracts/tools/verify-registry-deployment.mjs) |
| Pinned toolchain and build/test instructions | [`contracts/README.md`](../contracts/README.md), [`contracts/foundry.toml`](../contracts/foundry.toml), [`contracts/package.json`](../contracts/package.json) |
| Contracts CI workflow | [`.github/workflows/contracts-quality.yml`](../.github/workflows/contracts-quality.yml) |
| Frozen protocol / scope specification | [`docs/PHASE0_1_ROUTE_DECISION_EVIDENCE_REGISTRY.md`](./PHASE0_1_ROUTE_DECISION_EVIDENCE_REGISTRY.md) |
| Trusted confirmation architecture and operational gates | [`docs/PRD_TRUSTED_CONFIRMATION_ARCHITECTURE.md`](./PRD_TRUSTED_CONFIRMATION_ARCHITECTURE.md) |

The detailed formal checklist remains authoritative if this brief and the checklist ever appear inconsistent.

## 4. Manifest comparison values (not review conclusions)

These are values recorded in the committed manifest/build identity. They are supplied to help the reviewer identify a mismatch; they are not proof that the live chain currently agrees.

| Field | Committed value |
|---|---|
| Network / chain ID | Arbitrum Sepolia / `421614` |
| Contract | `PonteRouteDecisionEvidenceRegistry` / `1.0.0` |
| Registry address | `0xf35e06d6c1c93be386f130c20b7ee57300a32a4e` |
| Deployment transaction | `0x00e7d71fea2fe5ea8742a8e99cd4efeab527cacaf1e4e1961469c9be453c3c06` |
| Deployment block | `340277748` |
| README-recorded block time | `2026-12-23 14:44:02 UTC` |
| Runtime bytecode hash | Keccak-256 `0x4ee5b039c8cc55805c1b22d97eab5f3165693c3baa8bffb11d540c7fc0483345` |
| ABI hash | SHA-256 `0x57b13e4d181c4ccdd584a71cf26fe8277fb34cc991b5d59b591ba630cc82e88a` |
| Administrator recorded at deployment | `0xbba605128ce1c3f0d2ed078b09e2330b6c9dfe4a` |
| Initial attestor | `0x0dff874a01a2ca7b95b534bae649facb3c6affff` |
| Compiler | `0.8.28+commit.7893614a` |
| Optimizer | enabled, 200 runs |
| EVM target | `prague` |
| `viaIR` | `false` |
| Runtime bytecode length | 2,131 bytes (build identity) |
| Creation bytecode hash | Keccak-256 `0x940b3099535852d50430c006678e4d35aafd493e6659bda1250e5f6ea9d56573` |

The manifest's `sourceVerification.status: "verified"` and explorer URL are metadata in a committed JSON file. They are not an independent source-verification result. Verify the explorer-published source and its compiler/build metadata independently against the frozen Solidity source and reproduced build.

The deployment-time administrator is not necessarily the current administrator. Establish current state separately and account for all role-change events.

## 5. Reproduce the committed build

The contracts package documents this pinned, offline-oriented workflow. From `contracts/` at the frozen commit:

```bash
npm ci --ignore-scripts
npm run fmt:check
npm run forge -- clean
npm run build
npm test
npm run test:deployment
npm run manifest:check -- --manifest ponte-registry-deployment-manifest.json
node tools/registry-build-identity.mjs > /tmp/ponte-registry-build-identity.json
diff -u ponte-registry-build-identity.json /tmp/ponte-registry-build-identity.json
```

Also record Node/npm versions, operating system, Forge version, compiler version, command exit codes and complete relevant output. The CI workflow additionally runs `npm audit --audit-level=low`.

The build-identity comparison must independently reproduce the manifest's compiler settings, runtime hash, creation hash, bytecode length and ABI hash. Investigate any metadata, library, immutable, or artifact-path difference; do not hand-edit generated output to force a match.

**Interpretation limit:** Foundry tests and deployment-tooling tests are local deterministic tests. The deployment-tooling tests use controlled/fake JSON-RPC responses. They do not prove the live deployment, source publication, current role state, or canonical chain state. A passing CI result is corroboration of the committed test suite, not the independent deployment review.

## 6. Independent live-chain verification

Use an RPC endpoint selected independently by the reviewer. Prefer a second independent RPC or explorer as corroboration. Record provider name, endpoint identity without credentials, request time (UTC), chain head/block tags used, and raw request/response evidence with secrets redacted.

### 6.1 Deployment identity and canonical block

Independently retrieve and compare:

1. `eth_chainId` — must identify chain `421614`.
2. The deployment transaction by the committed hash — inspect sender, destination/creation status, input data and constructor arguments.
3. The deployment receipt — transaction hash, successful status, created contract address and block number.
4. The deployment block by number — compare its number and hash with the receipt's block number and block hash; record the block timestamp and the finality/canonicality method.
5. Decode the constructor arguments from the transaction input and compare them with the manifest's administrator and initial-attestor addresses.
6. Inspect the constructor's `AdminTransferred` and `AttestorSet` logs and compare them with the decoded arguments and manifest.

Do not infer constructor arguments solely from current getters; verify the deployment transaction input and event topics/data.

### 6.2 Source and bytecode correspondence

- Independently inspect the source published for the exact deployed address on the explorer, and use an independent verification source where available.
- Establish that the published source, compiler version, optimizer settings, EVM target, `viaIR` setting, constructor arguments and metadata correspond to the frozen source/build.
- Rebuild the runtime and ABI using §5, then independently retrieve deployed runtime code at the deployment block (and at the reviewer-selected current canonical block if useful). Hash the returned runtime bytes with Keccak-256 and compare them with the build identity and manifest.
- The contract is not described as upgradeable in the committed source; still verify that the address is not a proxy or a forwarding shell and that the retrieved code is the code being reviewed.

Do not accept an explorer badge or the manifest's `sourceVerification` field as a substitute for inspecting the source/build correspondence.

### 6.3 Current administrator, attestors and evidence history

At both the deployment block and a reviewer-selected current canonical/finalized block, query and record:

- `admin()`
- `pendingAdmin()`
- `isAttestor(manifest.roles.administrator)`
- `isAttestor(manifest.roles.initialAttestor)`
- `evidenceHead(bytes32(0))` (record its narrow meaning; see below)

Independently retrieve the complete Registry event history from the deployment block through the chosen current block, including `AttestorSet`, `AdminTransferProposed`, `AdminTransferred`, and `EvidenceAnchored`. Replay the role events to reconstruct every address ever granted/revoked as an attestor and every administrator proposal/acceptance. Cross-check the reconstructed state with the contract getters for every address present in the event history. Record any query-range, provider pagination, archive, or log-completeness limitation.

**Important non-enumerability constraint:** `isAttestor(address)` is a mapping getter, not an enumerable role list. Checking only the administrator and initial attestor does not prove that no other attestors exist. Complete event history is needed to reconstruct the set of addresses ever changed, subject to the reviewer's confidence in log completeness.

**Important empty-head constraint:** `evidenceHead(bytes32(0))` reports only the head for the zero evidence ID. It does not prove that every possible evidence ID has an empty head. Use the full `EvidenceAnchored` event history to assess whether any evidence has been recorded, and state the limits of that conclusion.

### 6.4 Verifier-script caveat to address explicitly

The committed `verify-registry-deployment.mjs` is documented as read-only, but the source currently requests runtime code and role getters using the `latest` block tag after checking the deployment receipt's canonical block. It does not query `pendingAdmin()` or enumerate role changes. Therefore:

- do not treat a successful script result as the complete P1 review;
- independently perform the deployment-block and current-state reads at explicit block references;
- inspect `pendingAdmin()` and replay the full role-event history;
- record exactly which block each state value represents.

This is a scope/evidence limitation for the reviewer to assess, not a pre-judged finding that the deployed contract is incorrect.

## 7. Solidity review focus

Review the actual source and tests, not just this summary. At minimum assess:

- constructor chain restriction to chain ID `421614`, nonzero role addresses and initial admin/attestor separation;
- whether only authorised attestors can call `anchor`;
- rejection of zero evidence IDs and payload hashes and unsupported evidence kinds;
- strictly increasing per-evidence sequence and previous-payload-hash continuity;
- sequence overflow handling;
- administrator-only `setAttestor` and its add/revoke semantics;
- two-step `proposeAdmin` / `acceptAdmin` flow, including role-overlap and pending-admin edge cases;
- emitted events and whether event replay is sufficient to reconstruct the role history relevant to this review;
- the absence of asset custody, token transfers, payable functions, external calls, or a proxy/upgrade path in the reviewed contract;
- trust assumptions and key-control implications of the administrator and attestor roles.

The code labels the sole evidence kind `SimulatedRouteDecision`. The Registry attests commitments; it does not verify the truth of route inputs, Pix receipt, USDG movement, settlement, supplier identity, or off-chain business facts. Do not describe an anchor as payment finality or a funds transfer.

## 8. Required reviewer deliverables

Return all of the following:

1. The completed [formal P1 review record](./P1_REGISTRY_INDEPENDENT_REVIEW.md), with the exact commit SHA, manifest/build/source SHA-256 digests, tools and versions, independently selected RPC/explorer identities, block numbers/hashes, and PASS / FAIL / NOT VERIFIED for every required check.
2. A signed review report or a verifiable signed approval reference identifying the reviewer, organisation (if applicable), relevant experience, independence/conflict declaration, review date (UTC), final decision, findings/severity, and any conditions.
3. Reproducible supporting evidence: build output and identity comparison; deployment transaction/receipt/block evidence; constructor-argument decoding; source verification/build match; bytecode hash computation; state reads; full role/evidence event-history evidence.
4. An explicit list of limitations or evidence that could not be obtained. Do not write “None” unless the work supports it.

Do not send secrets, RPC credentials, private keys, seed phrases, signed transactions, or account recovery material. Redact endpoint credentials while retaining the provider and endpoint identity needed to reproduce the review.

A GitHub comment or unsigned document can be supporting context, but is not the required signed independent-review record. The reviewer should return the completed record and report through a channel where their identity and signature can be independently checked.

## 9. Current gate and prohibited actions

As of this packet's preparation, the P1 independent approval remains **OUTSTANDING**. The Registry deployment and operator's previous read-only verification are background evidence only.

Until P1 and all other separately specified gates are closed:

- keep the confirmation worker disabled;
- do not enumerate production outbox rows or run the confirmation CLI past its code-held gate;
- do not configure a confirmation database URL or add a scheduler;
- do not broadcast a Registry transaction or alter roles;
- do not treat this review packet, CI, an AI pre-review, or operator verification as approval.

P1 approval alone still does not authorise operational confirmation. The separate P5 query-plan, P6 fixture-synchronisation and remaining operational gates in [the trusted-confirmation architecture](./PRD_TRUSTED_CONFIRMATION_ARCHITECTURE.md) remain distinct prerequisites.

---

**Packet prepared from:** `e8d76bb0b7e2cab872cf4e0d4cd2457c4296c40b`  
**Packet preparer:** project-side documentation preparation; not an independent reviewer.  
**Reviewer decision:** NOT PROVIDED — to be completed only by the independent reviewer.
