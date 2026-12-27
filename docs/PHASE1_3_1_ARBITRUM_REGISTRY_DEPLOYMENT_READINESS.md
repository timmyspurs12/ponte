# Phase 1.3.1 — Reproducible Arbitrum Sepolia Registry Deployment Readiness

> **Historical pre-deployment readiness baseline.** The tooling and approval-gate descriptions below document the state before the 23 December 2026 Arbitrum Sepolia deployment. The dated post-deployment status immediately below supersedes statements that the manifest, deployment, receipt, or live read-only verification do not exist. It does not imply Routing activation or application evidence anchoring.

## Post-deployment status — 23 December 2026

The registry was deployed on Arbitrum Sepolia (chain ID `421614`):

- address: `0xf35e06d6c1c93be386f130c20b7ee57300a32a4e`;
- transaction: `0x00e7d71fea2fe5ea8742a8e99cd4efeab527cacaf1e4e1961469c9be453c3c06`;
- block: `340277748`, timestamp `2026-12-23 14:44:02 UTC`;
- runtime bytecode Keccak-256: `0x4ee5b039c8cc55805c1b22d97eab5f3165693c3baa8bffb11d540c7fc0483345`.

The canonical deployment manifest and build identity are committed in `contracts/`. The operator's read-only RPC verification passed for chain ID, receipt status and fields, canonical block/hash, runtime bytecode, administrator, initial attestor and interface checks. The manifest records source verification as `verified` with an Arbiscan URL. Independent review of the committed manifest remains open.

No application evidence has been anchored: the zero evidence ID still has an empty head (sequence zero, zero hash). The registry has not been integrated into Routing; no worker, signer, broadcaster, KMS operation or production confirmation flow is enabled. This is an Arbitrum Sepolia testnet deployment, not Arbitrum One/mainnet.

## 1. Scope and current status

The target remains the existing append-only simulated route-decision registry:

- source: `contracts/src/PonteRouteDecisionEvidenceRegistry.sol`;
- contract name/version for manifest purposes: `PonteRouteDecisionEvidenceRegistry` / `1.0.0`;
- target chain ID: **Arbitrum Sepolia `421614`**;
- ABI version: `1`;
- frozen product/commitment specification: `docs/PHASE0_1_ROUTE_DECISION_EVIDENCE_REGISTRY.md`.

The original readiness baseline had no deployment manifest. **That statement is historical and was superseded on 23 December 2026:** `contracts/ponte-registry-deployment-manifest.json` is now the canonical record for the Arbitrum Sepolia deployment. The schema remains `contracts/ponte-registry-deployment-manifest.schema.json`; local tests still use in-memory fixtures unless an operator explicitly runs the read-only verifier.

This phase does not modify the registry ABI, Solidity behavior, commitment format, golden vectors, evidence persistence schema, application service, or Routing activation.

## 2. Pinned reproducible build

`contracts/foundry.toml` and the locked `contracts/package-lock.json` establish the build:

| Input                          |                         Required value |
| ------------------------------ | -------------------------------------: |
| Foundry Forge package          |                                `1.7.1` |
| Solidity package/source pragma |                               `0.8.28` |
| Compiler metadata version      |               `0.8.28+commit.7893614a` |
| Optimizer                      |                  enabled, `runs = 200` |
| EVM version                    |                               `prague` |
| `viaIR`                        |                                `false` |
| Compiler resolution            | local `solc` wrapper; `offline = true` |

`contracts/foundry.toml` explicitly declares `evm_version = "prague"`. This pins the existing tested compiler target rather than changing it; the artifact identity command must continue to report the same `prague` value and bytecode hashes after every approved build.

Run, from `contracts/`:

```sh
npm ci --ignore-scripts
npm run fmt:check
npm run build
npm test
npm run build:identity
npm run test:deployment
```

`npm run build:identity` reads only the local Foundry artifact at:

```text
out/PonteRouteDecisionEvidenceRegistry.sol/PonteRouteDecisionEvidenceRegistry.json
```

It prints canonical build identity JSON. For the reviewed V1 source and pinned build inputs, it reports:

| Derived value                | Value                                                                |
| ---------------------------- | -------------------------------------------------------------------- |
| Creation bytecode Keccak-256 | `0x940b3099535852d50430c006678e4d35aafd493e6659bda1250e5f6ea9d56573` |
| Runtime bytecode Keccak-256  | `0x4ee5b039c8cc55805c1b22d97eab5f3165693c3baa8bffb11d540c7fc0483345` |
| Runtime bytecode length      | `2131` bytes                                                         |
| Canonical ABI SHA-256        | `0x57b13e4d181c4ccdd584a71cf26fe8277fb34cc991b5d59b591ba630cc82e88a` |

These are artifact-derived build identities, not an address, deployment receipt, or proof of public availability. Operators must rerun the command from the exact approved revision rather than copy values from this document after any compiler, source, or build-setting change.

## 3. Constructor and role requirements

The registry constructor is:

```solidity
constructor(address initialAdmin, address initialAttestor)
```

The immutable contract itself rejects:

1. `block.chainid != 421614`;
2. a zero administrator or attestor; and
3. an administrator equal to the initial attestor.

The deployment script adds the same pre-broadcast safeguards in:

```text
contracts/script/DeployPonteRouteDecisionEvidenceRegistry.s.sol
```

It requires exactly these operator environment values:

```text
PONTE_REGISTRY_ADMIN
PONTE_REGISTRY_INITIAL_ATTESTOR
```

Both must parse as valid EVM addresses. Missing variables become `address(0)` only so the script can return an explicit configuration error; there is no fallback address, test-registry address, RPC URL, private key, credential, or contract address in source. Malformed address text is rejected by Foundry environment parsing. Zero values and role overlap are rejected by the script before `startBroadcast()`.

The script calls parameterless `vm.startBroadcast()`. It does not read a private key. A later approved operator chooses a broadcaster outside the repository, such as a managed Foundry account or an approved hardware-backed process.

## 4. Deployment script behavior

`DeployPonteRouteDecisionEvidenceRegistry.run()` follows this fixed order:

1. load administrator and initial-attestor addresses from the two named environment variables;
2. require the current EVM chain ID is exactly `421614`;
3. require both roles are nonzero and distinct;
4. begin broadcast only after every guard passes;
5. deploy the existing registry with those exact constructor arguments;
6. stop broadcast.

The script performs no role grants, revocations, admin handovers, evidence anchoring, application configuration, or verification submission. The contract constructor initializes the one supplied attestor and emits the established `AdminTransferred` and `AttestorSet` events.

A later operator-run command has this shape only after all approval gates below are complete:

```sh
cd contracts
export PONTE_REGISTRY_ADMIN='0x…'
export PONTE_REGISTRY_INITIAL_ATTESTOR='0x…'
npm run forge -- script/DeployPonteRouteDecisionEvidenceRegistry.s.sol:DeployPonteRouteDecisionEvidenceRegistry \
  --sig 'run()' \
  --rpc-url "$PONTE_SEPOLIA_RPC_URL" \
  --account "$PONTE_OPERATOR_ACCOUNT" \
  --broadcast
```

The ellipsis is deliberate: it is not an address, credential, or deployment instruction for this phase. The operator must first validate the RPC chain ID independently and must not use an unreviewed broadcaster, plaintext private-key shell argument, or shared admin/attestor identity.

## 5. Deployment manifest V1

A post-deployment JSON record must conform to:

```text
contracts/ponte-registry-deployment-manifest.schema.json
```

The executable strict validator is:

```text
contracts/tools/registry-deployment-manifest.mjs
```

Its required V1 fields are:

| Area                | Required fields                                                                                                             |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Top level           | `manifestVersion: 1`, `chainId: "421614"`                                                                                   |
| Contract            | exact V1 contract name and version                                                                                          |
| Deployment          | lowercase nonzero registry address, deployment transaction hash, positive decimal block number, runtime bytecode Keccak-256 |
| Roles               | lowercase nonzero administrator and initial attestor, which must differ                                                     |
| Build               | exact compiler/optimizer/EVM/IR configuration and the same runtime-bytecode hash as deployment                              |
| ABI                 | ABI version `1`, SHA-256 algorithm, and canonical ABI hash                                                                  |
| Source verification | `not_submitted`, `verified`, or `failed`; a verification URL is required only for `verified` and must be HTTPS              |

Addresses and hashes are canonical lowercase `0x` hex. Block number is stored as a decimal string to prevent JSON number ambiguity. The validator rejects unknown fields, missing fields, zero addresses/hashes, malformed transaction details, a non-Sepolia chain ID, role overlap, unexpected compiler settings, inconsistent deployment/build runtime hashes, and malformed verification metadata.

After an operator records a real manifest, validate it against a fresh local artifact without network access:

```sh
npm run manifest:check -- \
  --manifest path/to/authorized-deployment-manifest.json
```

The command proves manifest/build identity agreement; it does not prove that the chain contains the registry.

## 6. Independent read-only deployment verification

`contracts/tools/verify-registry-deployment.mjs` exports an injectable:

```text
verifyRegistryDeployment(manifest, rpcCall)
```

The production command accepts a later-selected endpoint, but no endpoint is configured or contacted by this phase:

```sh
npm run verify:deployment -- \
  --manifest path/to/authorized-deployment-manifest.json \
  --rpc-url "$PONTE_SEPOLIA_RPC_URL"
```

Before it performs any contract call, it validates the manifest against the freshly rebuilt local artifact. It then executes only these read-only JSON-RPC requests:

1. `eth_chainId`, requiring `421614`;
2. `eth_getTransactionReceipt` for the manifest deployment transaction hash, requiring a receipt whose transaction hash, successful status, contract address, block number, and nonzero block hash match the manifest;
3. `eth_getBlockByNumber` for that manifest block, requiring the canonical block number and hash, with the hash exactly matching the receipt block hash;
4. `eth_getCode` for the manifest registry address, hashing returned runtime bytecode with Keccak-256 and comparing it to the manifest;
5. `eth_call` to `admin()`;
6. `eth_call` to `isAttestor(administrator)`, requiring `false`;
7. `eth_call` to `isAttestor(initialAttestor)`, requiring `true`;
8. `eth_call` to `evidenceHead(bytes32(0))`, expecting the empty initial head.

A wrong chain stops before receipt access. A missing, failed, malformed, mismatched, or noncanonical deployment receipt stops before bytecode access. A bytecode mismatch stops before role/interface calls. The verifier reports fixed failure codes such as `DEPLOYMENT_RECEIPT_MISSING`, `DEPLOYMENT_RECEIPT_FAILED`, `DEPLOYMENT_RECEIPT_TRANSACTION_HASH_MISMATCH`, `DEPLOYMENT_RECEIPT_CONTRACT_ADDRESS_MISMATCH`, `DEPLOYMENT_RECEIPT_BLOCK_NUMBER_MISMATCH`, `DEPLOYMENT_RECEIPT_BLOCK_HASH_INVALID`, and `DEPLOYMENT_CANONICAL_BLOCK_HASH_MISMATCH`.

No request can sign, broadcast, deploy, fund, mutate roles, or anchor evidence. The command emits only a fixed JSON result shape with a status of `verified`, `failed`, `rpc_error`, `invalid_manifest`, or `invalid_arguments`. It reports machine-readable check outcomes and fixed error categories rather than RPC URLs, credentials, raw receipt/block objects, or provider error text.

## 7. Local tests versus public deployment

The Foundry contract suite uses `vm.chainId(421614)` to exercise the constructor locally. The new deployment-script suite tests the script's guard with both `421614` and `31337`; it never calls `run()` and never starts a broadcast. The Node suite injects controlled RPC responses and does not create a fetch client or contact an endpoint.

Passing those tests establishes only local behavior:

- bytecode reproducibility under the pinned local compiler, including the explicit `prague` target;
- configuration guard correctness;
- strict manifest validation;
- receipt transaction/address/status/block provenance checks; and
- deterministic read-only verification behavior against fake responses.

It does **not** establish an approved account, funded address, live RPC behavior, public deployment, block-explorer source verification, testnet confirmation, or attestor authorization on any public chain.

## 8. Mandatory approval gates before public deployment

All of the following must be approved and evidenced before an operator may broadcast:

1. an Arbitrum Sepolia RPC endpoint, chain-ID check, rate-limit/failure policy, and public-read verification path;
2. separate named administrator and attestor custody/rotation/revocation owners;
3. an approved broadcaster custody method and minimum testnet gas funding plan;
4. the exact deployment revision, clean worktree, pinned dependency lockfile, successful formatter/build/test/build-identity output, and reviewed bytecode/ABI hashes;
5. the real deployment manifest storage/review procedure;
6. public source-verification venue and any account/API approval it needs;
7. post-deployment receipt, block number, runtime-bytecode, role, and interface verification through the independent verifier; and
8. an explicit decision about later app configuration, outbox worker, signer, KMS, confirmation/reorganization, and judge-verification flows.

Deployment remains separate from application Routing activation. A deployed registry alone is not payment, settlement, custody, evidence-worker, KMS, or hosted-demo readiness.
