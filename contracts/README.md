# PONTE Route-Decision Evidence Registry contracts

This directory is a self-contained Foundry project for the Solidity implementation and unit tests of `PonteRouteDecisionEvidenceRegistry`.

**Deployment status (23 December 2026):** the registry is deployed on Arbitrum Sepolia (chain ID `421614`). The canonical deployment record and build identity are committed as `ponte-registry-deployment-manifest.json` and `ponte-registry-build-identity.json`. The deployment address is `0xf35e06d6c1c93be386f130c20b7ee57300a32a4e`; transaction `0x00e7d71fea2fe5ea8742a8e99cd4efeab527cacaf1e4e1961469c9be453c3c06`; block `340277748` (2026-12-23 14:44:02 UTC). The runtime bytecode Keccak-256 is `0x4ee5b039c8cc55805c1b22d97eab5f3165693c3baa8bffb11d540c7fc0483345`. The operator's read-only RPC verification passed for chain, receipt/canonical block, runtime bytecode, administrator, initial attestor and interface checks. The manifest records `sourceVerification.status` as `verified` and includes the Arbiscan source URL; independent review of the deployment manifest remains outstanding. No application evidence has been anchored; the registry is not wired into the app.

The deployment script remains configuration-guarded. This repository does not commit RPC credentials, private keys or wallet material; the manifest is a deployment record, not a signing credential. Application integration code is not present.

## Pinned tooling

| Tool                   | Exact pinned version | Purpose                                                       |
| ---------------------- | -------------------: | ------------------------------------------------------------- |
| Foundry Forge          |              `1.7.1` | Build, formatter, and local unit-test runner                  |
| Solidity compiler      |             `0.8.28` | Solidity compiler provided by the `solc` npm package          |
| Solidity source pragma |             `0.8.28` | Prevents compiling this project with another compiler version |

The exact package artifacts and transitive package versions are locked in `package-lock.json`. The Foundry package is published by the `@foundry-rs` npm scope. `tools/forge.mjs` selects the corresponding locked platform package and forwards Forge's exit status, avoiding a floating global Foundry installation. The compiler implementation is the locked `solc` package's Solidity `0.8.28` Emscripten build.

`foundry.toml` sets an explicit local compiler path and `offline = true`, preventing Foundry from downloading or auto-selecting a different compiler. Foundry's official configuration reference permits `solc` to be a local compiler path. The repository-local `tools/solcjs-foundry-wrapper.mjs` delegates to the locked Standard JSON compiler while removing only Foundry's native-`solc` `--allow-paths` CLI option, which `solcjs` does not support. It also strips solcjs's non-JSON SMT-availability prelude so Foundry receives the Standard JSON object it expects. It does not alter Standard JSON compiler input, JSON output, optimizer settings, or the compiler exit status.

The official Solidity compiler documentation distinguishes native `solc` command-line options from `solcjs`; this wrapper exists solely for that documented CLI difference while retaining the standard JSON compiler interface used by Foundry.

No Solidity test-library dependency is used. The test suite declares the small Foundry cheatcode interface it needs directly, avoiding a floating `forge-std` dependency.

## Reproducible local commands

From this directory:

```bash
npm ci --ignore-scripts
npm run fmt:check
npm run build
npm test
npm run build:identity
npm run test:deployment
```

`npm run build:identity` reports the local compiler/build/ABI/runtime identity without a network request. `npm run test:deployment` validates the deployment-script guards, strict manifest tooling, and controlled read-only RPC verification responses; it does not contact an RPC endpoint. See [`../docs/PHASE1_3_1_ARBITRUM_REGISTRY_DEPLOYMENT_READINESS.md`](../docs/PHASE1_3_1_ARBITRUM_REGISTRY_DEPLOYMENT_READINESS.md) for the later operator procedure and approval gates.

To apply Foundry formatting locally:

```bash
npm run fmt
```

The successful deployment tests set the simulated EVM chain ID to `421614` with Foundry's `vm.chainId` cheatcode before construction. The negative network test sets another local test-chain ID and confirms that construction reverts. This does not change or bypass the constructor's immutable Arbitrum Sepolia restriction.

## Contract boundary

The registry is an append-only attestation registry for **simulated route-decision commitments**. It is non-payable, has no token or asset handling, makes no external contract calls, has no upgradeability mechanism, and stores no invoice, supplier, customer, wallet, payment-reference, salt, or quote-preimage data.

See `../docs/PHASE0_1_ROUTE_DECISION_EVIDENCE_REGISTRY.md` for the frozen product, commitment, privacy, and operational specification.

## Read-only deployment verification

The deployment verifier is read-only. It requires the locally rebuilt Foundry artifact and verifies the deployment transaction input against the artifact's creation bytecode plus the manifest's ABI-encoded constructor addresses. It validates the receipt and constructor events, pins bytecode and state reads to explicit deployment/finalized block numbers, and replays the Registry's complete event history in bounded log ranges before reconciling role and evidence-head getters.

Both endpoints must be **archive-capable**: verification reads runtime code at the deployment block and scans logs from deployment through the pinned finalized block. A standard/free endpoint that prunes historical state may fail with `RPC_ARCHIVE_STATE_UNAVAILABLE` and a sanitised `providerDiagnostic.category = "archive_state_unavailable"`; use an archive-capable endpoint instead. `eth_getLogs` also has provider- and plan-specific range/response-size limits. The verifier defaults to 5,000-block log chunks and halves the chunk size only after a sanitised JSON-RPC range-limit diagnostic confirming that the provider explicitly reported a log-query block-range or response-size restriction. Rate-limit, throughput, compute-unit, request-quota, and generic request-limit messages are excluded from `query_range_limit` and fail closed without consuming adaptive range retries. HTTP `400` and `413` responses are not classified as range-limit failures: the HTTP response body is never read, so the status alone cannot confirm a range or response-size limitation, and these responses fail closed with the sanitised `http_error` diagnostic. Other HTTP statuses, authentication failures, archive-state failures, and transport failures are also not retried. A smaller accepted query does not skip any blocks: successful ranges remain contiguous from the deployment block through the pinned finalized block, and the entire returned history is still replayed and reconciled. Adaptive reductions after provider range-limit responses are capped at 16 per endpoint and fail closed with `HISTORY_LOG_RANGE_RETRY_BUDGET_EXCEEDED` if exhausted. Successful history pages do not consume this retry budget: the full interval is still scanned contiguously from deployment through the pinned finalized block. HTTP 429 responses have a separate per-request retry budget of five attempts. Both endpoints should be independently operated providers, not merely different URLs owned by the same provider.

The recommended execution path is the manual GitHub Actions workflow `.github/workflows/registry-deployment-verification.yml`. Add these four values under **Repository Settings → Secrets and variables → Actions → New repository secret**:

| Secret name | Value |
| --- | --- |
| `PONTE_REGISTRY_RPC_URL` | Alchemy Arbitrum Sepolia base URL: `https://arb-sepolia.g.alchemy.com/v2` |
| `PONTE_REGISTRY_RPC_AUTHORIZATION` | Alchemy API key (the workflow sends it as `Authorization: Bearer …`) |
| `PONTE_REGISTRY_RPC_URL_SECONDARY` | QuickNode Arbitrum Sepolia Base URL, without the auth token |
| `PONTE_REGISTRY_RPC_X_TOKEN` | QuickNode endpoint Auth token (sent in the `x-token` header) |

The verifier also accepts the two URL values from `PONTE_REGISTRY_RPC_URL` and `PONTE_REGISTRY_RPC_URL_SECONDARY` in its process environment. Authentication values are read only from `PONTE_REGISTRY_RPC_AUTHORIZATION` and `PONTE_REGISTRY_RPC_X_TOKEN`; they are sent in headers and are never command-line arguments. Do not use URL-path or query-string authentication for this verification run.

After saving all four secrets, open **Actions → Registry deployment verification → Run workflow** on `main`. The workflow builds the committed contract artifact, validates the manifest, runs the two-provider read-only verification, and uploads the sanitised JSON result as an artifact even when the verification fails. It has read-only repository permission and contains no transaction-signing or broadcasting step.

For the approval-grade two-endpoint comparison, configure two HTTPS RPC endpoints from distinct providers:

```bash
npm run verify:deployment -- \
  --manifest ponte-registry-deployment-manifest.json \
  --rpc-url https://<primary-provider-endpoint> \
  --rpc-url-secondary https://<secondary-provider-endpoint>
```

The verifier resolves the primary endpoint's `finalized` block once, pins both endpoints to that block number/hash, and compares the deployment transaction, runtime hashes, replayed state, and event-history fingerprint. The tool rejects two URLs with the same origin. Different origins do not by themselves prove provider independence; the operator must ensure the providers are independently operated.

A result of `checks_passed` means the implemented read-only checks passed. It is not a human audit, an independent sign-off, or approval to enable the confirmation worker. With only one endpoint the command exits with code `2` and explicitly reports that second-endpoint corroboration is missing. With two endpoints it exits `0` only when both checks pass and the pinned snapshots agree. RPC endpoint comparison still cannot prove that the providers are independently operated or replace independent human review.

The verifier reports any checks it did not perform in `scope.notChecked`. When a JSON-RPC provider rejects a read, the result may include a sanitised `providerDiagnostic` with a safe category and provider numeric error code. When the HTTP request itself returns a non-success status, the diagnostic also records the numeric `httpStatus` and the allow-listed JSON-RPC `method`; statuses `401`, `403`, `429`, and `5xx` are classified as authentication rejection, access denial, rate limiting, and provider unavailability respectively. Other statuses, including `400` and `413`, use the generic `http_error` category. The verifier does not read or copy the HTTP response body. Raw provider messages, URLs, response bodies and credentials are never copied into the result.

Provider base URLs are read from environment variables, and credentials are sent only through HTTP headers. This keeps keys out of command-line arguments, process listings and URLs. Prefer this header-based configuration and run the verifier in a restricted operator session. Do not expose endpoint URLs or credentials in logs, tickets or screenshots. The verifier never broadcasts transactions or creates a signer. The RPC HTTP client retries HTTP `429` rate-limit responses up to five times, honoring a valid `Retry-After` header (capped at 60 seconds) or using bounded exponential backoff with jitter (up to 17 seconds per delay). It does not read a 429 response body. After the retry budget is exhausted, verification fails with the sanitised `rate_limited` diagnostic; no verification check is skipped or marked successful.
