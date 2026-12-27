# GCP KMS Emulator Testing (Phase 1, test-only)

Status: test-only. This is not production KMS, not genuine Google Cloud KMS
behaviour, and not evidence that Cloud KMS is configured.

## Provenance

- Provider: `gcp-kms-emulator-test` (never `gcp-cloud-kms`).
- Wrapped DEK algorithm: `GCP_KMS_EMULATOR_TEST_AES_256_GCM`.
- Wrapped DEK format: `gcp-kms-emulator-raw-aes-gcm-v1` (28-byte raw overhead,
  60-byte wrapped DEK for a 32-byte DEK).
- The shared production metadata validator rejects this tuple. The production
  adapter in `src/server/evidence/gcp-kms-provider.ts` is unchanged.

## Pinned emulator

- Image: `ghcr.io/blackwell-systems/gcp-kms-emulator-rest:0.12.0`
  (Blackwell Systems, release `v0.12.0`). Digest recorded in the CI log.
- In-memory state only. `GCP_KMS_DATA_DIR` is never set, because that option
  writes plaintext key material to `state.json`.
- Known differences from genuine Cloud KMS: Encrypt uses the parent's primary
  version, not an exact version. The test transport therefore refuses any
  non-primary version (`VERSION_NOT_PRIMARY`) and the provider pins it to the
  approved current write version. Raw ciphertext layout differs.

## Test layers

| Layer                 | Command                      | Requires                | Proves                                                           |
| --------------------- | ---------------------------- | ----------------------- | ---------------------------------------------------------------- |
| Deterministic fixture | `npm run test:emulator`      | Node only               | Full acceptance suite, CRC32C response faults, ephemeral cleanup |
| Pinned container      | `npm run test:emulator:live` | Docker, isolated CI job | Same suite against the pinned emulator                           |

The backend suite does not depend on either layer. Genuine GCP KMS tests remain
separate and are not run here.

## CI isolation

- Workflow: `.github/workflows/emulator-kms.yml`, separate from `frontend.yml`.
- Least privilege (`contents: read`). Google credential variables are blanked,
  and the runners refuse to start if any is set.
- The runner removes the container in one `finally` block. It also stops the
  `docker run` client and the test child on SIGINT or SIGTERM. The `if: always()`
  step removes any leftover container and fails the job.
- Test failure messages never include key bytes. Buffer comparisons go through
  redacted helpers, since Node's `deepEqual` prints both buffers on failure.
- No emulator artifacts are uploaded.

## Phase 1.1 verification (what was actually run)

| Check                                                                                | Result                                                                        |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| Deterministic fixture suite, Node v24.22.1                                           | 17 pass, 0 fail                                                               |
| Live suite against the v0.12.0 REST server built from the release tag, Node v24.22.1 | 12 pass, 0 fail                                                               |
| Pinned Docker image run (`npm run test:emulator:live`)                               | NOT RUN: Docker and `ghcr.io` are not reachable from the verification sandbox |
| Container lifecycle (success, health failure, cleanup failure, test failure, SIGINT) | Verified with a Docker CLI shim, not real Docker                              |

The live results come from a server compiled from the `v0.12.0` tag with Go
1.27.5. Build caveats: 13 of 20 module zip hashes reproduce the release
`go.sum`; 7 subdirectory-module hashes do not, and the cause is not determined.
The release tag is unsigned.

### Emulator contract findings

- Primary-version change is `POST .../cryptoKeys/{key}:updatePrimaryVersion`
  with body `{"cryptoKeyVersionId": "<n>"}`. The earlier transport and fixture
  used `:updateCryptoKeyPrimaryVersion`, which the real server answers with
  `501 UNIMPLEMENTED`. The fixture shared that error, so the fixture was not
  independent evidence for this route. It is now corrected.
- Encrypt always uses the primary version. Decrypt of a version after it is
  disabled fails with `400`.
- Request CRC32C mismatches for plaintext, AAD, and ciphertext are rejected with
  `400`. Tampered ciphertext, wrong AAD, and random bytes are rejected with `400`.
- The 60-byte wrapped DEK for a 32-byte DEK matches the emulator's raw format.

## Phase 1.2 release gate (what was run, and what was not)

Official published image: NOT VERIFIED. The sandbox cannot reach
`ghcr.io` (the TLS handshake is reset; the egress allowlist does not include it),
Docker is not installed, and the GitHub Packages API requires a `read:packages`
scope that was not granted. No digest, architecture, entrypoint, signature, or
provenance could be read, and no image was pulled. The live suite has not run
against the published image.

| Item                                                                            | Result                                                        |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Pull `ghcr.io/blackwell-systems/gcp-kms-emulator-rest:0.12.0` and record digest | NOT VERIFIED (registry blocked by sandbox egress)             |
| Architecture, entrypoint, version string of the published image                 | NOT VERIFIED                                                  |
| Publisher signature / provenance attestation                                    | NOT VERIFIED (none retrieved; tag is unsigned)                |
| Live acceptance suite against the published image                               | NOT VERIFIED                                                  |
| Container runner without Docker                                                 | Fails closed, exit 1, one clear error, no false cleanup error |
| Container runner success path (Docker shim)                                     | 12 of 12 pass, container removed                              |
| Container runner with refused removal (Docker shim)                             | exit 1, `Failed to destroy` reported                          |
| SIGINT while the container is starting (Docker shim)                            | container destroyed, no test child left behind                |

### Go module hashes (`go.sum`)

All 20 zip hashes in the emulator `go.sum` now reproduce. The seven earlier
differences came from the local proxy's packaging, not from upstream content.
Go's module zip rules include the repository-root `LICENSE` file for modules that
live in a subdirectory, and the proxy omitted it. The hashes were recomputed
from the upstream tag commits on GitHub, and `go mod download` (with
`GOPROXY=direct`) reproduced the `secp256k1` value independently.

### Workflow validation

- actionlint: upstream `v1.7.12` built from its tag commit `914e7df` with the
  Go 1.27.5 toolchain. The official release binary could not be downloaded
  (release-asset host blocked). The build used the repository `go.sum` values,
  and three dependencies came from GitHub mirrors whose trees hash to the
  official `go.sum` values. Shellcheck 0.12.0 came from PyPI and matched PyPI's
  published SHA-256.
- Findings in `emulator-kms.yml` (fixed): an unquoted `docker rm` argument
  (SC2086) and a `find | grep -q` race under pipefail (SC2337).
- Findings in `frontend.yml` (pre-existing, not changed): two shellcheck warnings
  (SC2034, SC2209). That workflow is production CI and is out of scope.

## Not covered

- The pinned image was not pulled, run, or checked by digest or signature.
  `ghcr.io` is not reachable from the sandbox, and no image digest could be read
  through the GitHub API.
- Response-side CRC32C fault injection runs only against the in-process fixture.
  The real server is healthy and cannot be told to corrupt responses.
- The workflow has not run on GitHub. The `ghcr.io` package visibility (public
  or private) decides whether CI can pull without credentials, and was not
  verified.
- actionlint was checked with a community WebAssembly build of unknown
  provenance, not the upstream binary. It flags only the `ubuntu-24.04` runner
  label, which that build's list does not include. `frontend.yml` gets the same
  finding.
- Production KMS composition, rotation operations, and rewrap worker migration
  are out of scope for Phase 1.
