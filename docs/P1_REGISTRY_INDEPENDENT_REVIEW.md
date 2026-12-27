# P1 — Independent Registry Deployment Manifest Review

**Review status: NOT STARTED — independent reviewer sign-off required.**

This packet is a review aid, not an approval. The operator's prior read-only
verification and the manifest's source-verification metadata are supporting
evidence only; neither substitutes for an independent review.

## 1. Purpose and decision

Independently determine whether the committed Arbitrum Sepolia deployment
manifest accurately identifies the deployed
`PonteRouteDecisionEvidenceRegistry`, its source/build, deployment, current
administrator and initial attestor.

The review is limited to the Registry deployment record. It does **not** approve
activation of the confirmation worker, provision credentials, authorise signing
or broadcasting, establish production readiness, or approve any real payment or
settlement activity.

## 2. Reviewer independence

The reviewer must be technically competent to inspect Solidity deployments,
EVM transaction receipts, bytecode and JSON-RPC results, and must not be the
person who prepared or deployed this Registry or authored the manifest being
reviewed. The reviewer should disclose any material involvement or conflict.

The reviewer must perform their own checks using independently selected
Arbitrum Sepolia RPC/explorer sources. Do not rely solely on screenshots,
copied terminal output, the operator's prior verification result, or this
packet's expected values.

## 3. Canonical artefacts

Review these exact files from the commit under review:

- [Deployment manifest](../contracts/ponte-registry-deployment-manifest.json)
- [Build identity](../contracts/ponte-registry-build-identity.json)
- [Solidity source](../contracts/src/PonteRouteDecisionEvidenceRegistry.sol)
- [Deployment verifier](../contracts/tools/verify-registry-deployment.mjs)
- [Manifest validator](../contracts/tools/registry-deployment-manifest.mjs)
- [Contracts build instructions](../contracts/README.md)

The deployment manifest and build identity are the canonical committed
records. Record the exact Git commit SHA from which they were reviewed.

## 4. Expected deployment identifiers

These are comparison values from the committed manifest, not conclusions of
this independent review.

| Field | Expected value |
|---|---|
| Network | Arbitrum Sepolia |
| Chain ID | `421614` |
| Contract | `PonteRouteDecisionEvidenceRegistry`, version `1.0.0` |
| Registry address | `0xf35e06d6c1c93be386f130c20b7ee57300a32a4e` |
| Deployment transaction | `0x00e7d71fea2fe5ea8742a8e99cd4efeab527cacaf1e4e1961469c9be453c3c06` |
| Deployment block | `340277748` |
| Runtime bytecode hash | `keccak256: 0x4ee5b039c8cc55805c1b22d97eab5f3165693c3baa8bffb11d540c7fc0483345` |
| ABI hash | `sha256: 0x57b13e4d181c4ccdd584a71cf26fe8277fb34cc991b5d59b591ba630cc82e88a` |
| Administrator recorded at deployment | `0xbba605128ce1c3f0d2ed078b09e2330b6c9dfe4a` |
| Initial attestor | `0x0dff874a01a2ca7b95b534bae649facb3c6affff` |

Build settings in the manifest/build identity:

- Solidity compiler: `0.8.28+commit.7893614a`
- Optimizer: enabled, 200 runs
- EVM version: `prague`
- `viaIR`: false
- Runtime bytecode: 2,131 bytes (build identity)
- Creation bytecode hash (build identity):
  `0x940b3099535852d50430c006678e4d35aafd493e6659bda1250e5f6ea9d56573`

## 5. Required independent checks

For each check, record **PASS**, **FAIL**, or **NOT VERIFIED**, the method,
source/endpoint, timestamp (UTC), observed value and evidence reference.

### A. Manifest integrity and schema

- Confirm exact field names and types; reject missing or unexpected fields.
- Confirm chain ID, contract name/version, address/hash formats and positive
  deployment block.
- Confirm administrator and initial-attestor addresses are nonzero and
  different.
- Confirm manifest build settings and runtime hash agree with the separate
  build-identity file.
- Confirm the ABI hash algorithm/value is consistent with the ABI supplied by
  the pinned build artifact.
- Record any mismatch; do not silently repair or reinterpret the manifest.

### B. Deployment transaction and canonical block

Using an independently selected Arbitrum Sepolia RPC endpoint and/or explorer:

- Query chain ID and confirm `421614`.
- Retrieve the specified transaction and receipt. Confirm transaction hash,
  successful receipt status, created contract address and block number match
  the manifest.
- Retrieve the deployment block by number and establish that its hash matches
  the receipt block hash. Record the confirmations/finality assumption used.
- Inspect the deployment transaction input and decode constructor arguments;
  confirm they correspond to the recorded administrator and initial attestor.
- Inspect deployment logs for the constructor's `AdminTransferred` and
  `AttestorSet` events and compare their addresses with the manifest.

### C. Source and reproducible build

- Inspect the verified source published for the Registry at the
  [Arbiscan contract page](https://sepolia.arbiscan.io/address/0xf35e06d6c1c93be386f130c20b7ee57300a32a4e#code).
  The manifest's `sourceVerification.status: verified` is metadata; independently
  confirm the published source is the source represented by this repository.
- Rebuild from the reviewed source using the exact compiler, optimizer,
  EVM-version and `viaIR` settings in the manifest/build identity.
- Compare the rebuilt runtime bytecode hash and ABI hash with both committed
  artefacts. Document metadata/library/immutable handling used for comparison.
- Independently retrieve deployed runtime code at the Registry address and
  hash the returned bytes with Keccak-256. Compare against the committed hash.
  Prefer a finalized/canonical block for the state observation and record its
  block number/hash.

### D. Deployed role state and Registry interface

At a recorded canonical block, call the deployed contract and record raw
responses plus decoded values:

- `admin()` — compare current administrator with the manifest. If different,
  inspect the complete administrator-transfer history and explain the
  discrepancy; do not assume it is benign.
- `isAttestor(manifest.roles.administrator)` — expected `false`.
- `isAttestor(manifest.roles.initialAttestor)` — expected `true`.
- `pendingAdmin()` — record whether an admin handover is pending.
- `evidenceHead(bytes32(0))` — record the current head. The prior deployment
  verification observed an empty head; independently establish current state.
- Confirm the relevant ABI selectors and return-data decoding match the
  source/ABI.

The mapping is not enumerable: checking the initial attestor does not prove
that no additional attestors exist. State explicitly what can and cannot be
concluded from the deployed getters and event history.

### E. Contract scope and security observations

Review the deployed source and confirm, at minimum:

- The constructor rejects chain IDs other than `421614`.
- Administrator and attestor cannot overlap under the implemented role logic.
- Only an authorised attestor can append an evidence record.
- Evidence sequence and previous-payload-hash continuity are enforced.
- The contract is an attestation registry for simulated route-decision
  commitments; it does not custody, transfer or settle assets.
- Record any material source, deployment, role-management or trust-boundary
  issue. This is a scoped deployment review, not a full protocol or application
  security audit.

## 6. Rejection / escalation criteria

Do **not** approve P1 when any critical identifier, receipt, canonical block,
reproducible build, runtime hash, constructor argument, source match or role
check fails or cannot be independently verified.

Record unresolved discrepancies as findings. A source-verification badge,
successful operator script, passing CI, or passing synthetic-RPC tests cannot
override an independent mismatch.

Any required manifest/source correction must be made through a separately
reviewed code change. Do not modify deployment records in place merely to make
the review pass.

## 7. Independent review record — complete only by the reviewer

**Reviewer name / organisation:** [REQUIRED]  
**Reviewer role and relevant experience:** [REQUIRED]  
**Independence / conflict disclosure:** [REQUIRED]  
**Review date and time (UTC):** [REQUIRED]  
**Repository commit SHA reviewed:** [REQUIRED]  
**Manifest SHA-256:** [REQUIRED]  
**Build-identity SHA-256:** [REQUIRED]  
**RPC provider(s) and endpoint identity (do not include credentials):** [REQUIRED]  
**Explorer URL(s):** [REQUIRED]  
**Canonical state block number/hash used for live state checks:** [REQUIRED]  
**Rebuild command, tool versions and output hashes:** [REQUIRED]  

| Required check | Result (PASS / FAIL / NOT VERIFIED) | Evidence reference / finding |
|---|---|---|
| Manifest schema and internal consistency | [REQUIRED] | [REQUIRED] |
| Deployment transaction and receipt | [REQUIRED] | [REQUIRED] |
| Canonical deployment block | [REQUIRED] | [REQUIRED] |
| Constructor arguments and deployment events | [REQUIRED] | [REQUIRED] |
| Verified source correspondence | [REQUIRED] | [REQUIRED] |
| Reproducible runtime bytecode and ABI hashes | [REQUIRED] | [REQUIRED] |
| Deployed runtime bytecode hash | [REQUIRED] | [REQUIRED] |
| Administrator / attestor state and separation | [REQUIRED] | [REQUIRED] |
| Pending administrator state | [REQUIRED] | [REQUIRED] |
| Registry interface and empty-head observation | [REQUIRED] | [REQUIRED] |
| Contract scope and material security observations | [REQUIRED] | [REQUIRED] |

**Findings and severity:** [REQUIRED — write “None” only after review]  
**Overall decision:** [APPROVE / REJECT / INCOMPLETE]  
**Conditions or remediation required:** [REQUIRED]  
**Reviewer signature / verifiable approval reference:** [REQUIRED]  

> P1 remains **OUTSTANDING** until this record is completed by an independent
> reviewer and the review evidence is retained. Completion of this template
> does not activate any worker or authorise an operational confirmation pass.
