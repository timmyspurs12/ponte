# GCP KMS Emulator Testing (Phase 1, test-only)

Status: test-only. This is not production KMS, not genuine Google Cloud KMS
behaviour, and not evidence that Cloud KMS is configured. Emulator ciphertext
must never reach production. The production adapter is unchanged.

## Provenance

- Provider: `gcp-kms-emulator-test` (never `gcp-cloud-kms`).
- Wrapped DEK algorithm: `GCP_KMS_EMULATOR_TEST_AES_256_GCM`.
- Wrapped DEK format: `gcp-kms-emulator-raw-aes-gcm-v1` (28-byte raw overhead,
  60-byte wrapped DEK for a 32-byte DEK).
- The shared production metadata validator rejects this tuple. The production
  adapter in `src/server/evidence/gcp-kms-provider.ts` is unchanged.

## Pinned emulator

- Image: `ghcr.io/blackwell-systems/gcp-kms-emulator-rest@sha256:699c5931862b5b4f27d46e7b4cea71a832479c409f171589b0fca8c61b2369f0`
  (upstream release `v0.12.0`, platform `linux/amd64`). The runner pulls by this
  digest, not by the mutable `0.12.0` tag.
- Entrypoint `/app/server`, runtime user `kmsmock` (non-root).
- Identity rules live in `scripts/emulator/image-identity.mjs`. The runner
  fails closed unless the pulled image:
  - carries the pinned digest in its RepoDigests;
  - matches the Docker daemon's `linux/<arch>`;
  - has entrypoint `["/app/server"]` and user `kmsmock`;
  - does not set `GCP_KMS_DATA_DIR`;
  - prints `GCP KMS Emulator v0.12.0 (REST API)` at startup.
- The container is started with `--pull never`, so it runs only the image that
  was verified.
- In-memory state only. `GCP_KMS_DATA_DIR` is never set, because that option
  writes plaintext key material to `state.json`. The CI job asserts that no
  `state.json` or `gcp-kms-emulator*.json` file exists in the workspace.
- Known differences from genuine Cloud KMS: Encrypt uses the parent's primary
  version, not an exact version. The test transport therefore refuses any
  non-primary version (`VERSION_NOT_PRIMARY`) and the provider pins it to the
  approved current write version. Raw ciphertext layout differs.

## Test layers

| Layer                 | Command                      | Requires                | Proves                                                          |
| --------------------- | ---------------------------- | ----------------------- | --------------------------------------------------------------- |
| Deterministic fixture | `npm run test:emulator`      | Node only               | Acceptance suite, CRC32C response faults, pinned-identity rules |
| Pinned container      | `npm run test:emulator:live` | Docker, isolated CI job | Same acceptance suite against the pinned published image        |

The backend suite does not depend on either layer. Genuine GCP KMS tests remain
separate and are not run here.

## CI isolation

- Workflow: `.github/workflows/emulator-kms.yml`, separate from `frontend.yml`.
- Least privilege (`contents: read`). Google credential variables are blanked,
  and the runners refuse to start if any is set.
- The runner removes the container in one `finally` block. It also stops the
  `docker run` client and the test child on SIGINT or SIGTERM. The `if: always()`
  step removes any leftover container and fails the job.
- The workflow runs `npm run test:emulator:live`, which pulls and runs the
  published digest. It does not run only the in-process fixture.
- Test failure messages never include key bytes. Buffer comparisons go through
  redacted helpers, since Node's `deepEqual` prints both buffers on failure.
- No emulator artifacts are uploaded.

## CI evidence (GitHub Actions)

Latest directly reviewed run for the current documentation head:

- Run [`52078954456`](https://github.com/timmyspurs12/ponte/actions/runs/52078954456),
  head commit `38a91e774749d81f6995e19e25bae59421ca29fa`, job `gcp-kms-emulator`.
- The job log was directly retrieved and reviewed. It confirms:
  - Pinned image `ghcr.io/blackwell-systems/gcp-kms-emulator-rest@sha256:699c5931862b5b4f27d46e7b4cea71a832479c409f171589b0fca8c61b2369f0`.
  - Digest verification succeeded.
  - Emulator `v0.12.0`, platform `linux/amd64`, entrypoint `/app/server`, runtime user `kmsmock`.
  - Live acceptance: **12 passed, 0 failed**.
  - Container successfully destroyed.
  - No emulator key-state file exists.
  - All GitHub Actions steps succeeded.
- The run metadata agrees: job and every step `success`.

Earlier evidence, superseded by the run above:

- Run [`52077481353`](https://github.com/timmyspurs12/ponte/actions/runs/52077481353)
  on commit `cb101cd1ac1f4838454224d0195abced8bb6ffb2` also completed with
  `success`. The code it tested is the same as `38a91e7`, which changed only this
  documentation file.
- Run [`52075100002`](https://github.com/timmyspurs12/ponte/actions/runs/52075100002)
  on `2433e71` completed with `success`. It predates the digest pin and the
  fail-closed identity checks, so it is not the authoritative result.

Note on this sandbox: the authoring sandbox could read the run metadata but
could not download the job log, and it has no Docker daemon. The log review
above was performed outside the sandbox. This document records that review; it
does not claim that the sandbox re-read the log.

## Local evidence

Local Docker testing of the published image was not performed in the authoring
sandbox. The sandbox has no Docker daemon and cannot reach `ghcr.io`.

| Check                                                                                | Result                                                                      |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| Deterministic fixture suite, Node v24.22.1                                           | 17 pass, 0 fail                                                             |
| Pinned-identity unit tests (`tests/emulator/image-identity.test.mjs`)                | 13 pass, 0 fail                                                             |
| Live suite against a v0.12.0 REST server built from the release tag, Node v24.22.1   | 12 pass, 0 fail (locally built binary, not the published image)             |
| Local `docker pull` and live run of the published digest                             | NOT PERFORMED: no Docker daemon in the authoring sandbox                    |
| Container lifecycle (success, health failure, cleanup failure, test failure, SIGINT) | Verified with a Docker CLI shim, not real Docker                            |
| Digest-pinned runner, shim success path (`--pull never`, logs check, cleanup)        | 12 of 12 pass, container removed, no server left running (shim, not Docker) |
| Digest-pinned runner, shim refusals (wrong digest, wrong arch, pull failure)         | Exit 1 each, `docker run` never invoked, no removal needed                  |

The locally built binary is evidence for the emulator contract only, not for the
published image. The shim results show the runner's lifecycle and refusal logic,
not Docker behaviour.

### Emulator contract findings

- Primary-version change is `POST .../cryptoKeys/{key}:updatePrimaryVersion`
  with body `{"cryptoKeyVersionId": "<n>"}`. An earlier transport and fixture
  used `:updateCryptoKeyPrimaryVersion`, which the real server answers with
  `501 UNIMPLEMENTED`. The fixture shared that error, so the fixture was not
  independent evidence for this route. It is now corrected.
- Encrypt always uses the primary version. Decrypt of a version after it is
  disabled fails with `400`.
- Request CRC32C mismatches for plaintext, AAD, and ciphertext are rejected with
  `400`. Tampered ciphertext, wrong AAD, and random bytes are rejected with `400`.
- The 60-byte wrapped DEK for a 32-byte DEK matches the emulator's raw format.

### Go module hashes (`go.sum`) history

- First check: 7 of 20 zip hashes in the emulator `go.sum` did not match when
  computed through a local proxy.
- Cause: packaging, not upstream content. Go's module zip rules include the
  repository-root `LICENSE` for modules in a subdirectory, and the local proxy
  omitted it. Recomputed from the upstream tag commits, and through
  `go mod download` with `GOPROXY=direct`, all 20 reproduce the release
  `go.sum` values.
- `go.sum` was not edited, and checksum verification was not disabled.

### Supply-chain status of the image

- BuildKit provenance metadata was generated for the published image. This is
  BuildKit's default provenance. The upstream release workflow sets no explicit
  provenance option.
- The trusted publisher identity and the provenance attestation have **not** been
  independently cryptographically verified.
- The upstream tag `v0.12.0` is annotated and **unsigned**. The release workflow
  has no cosign or other signing step.
- The upstream Dockerfile's builder and base images are **tag-pinned**
  (`golang:1.27-alpine`, `alpine:latest`), not digest-pinned. Digest pinning in
  this repository protects the emulator image from tag drift only. It does not
  verify the upstream build chain.

### Workflow validation

- actionlint: upstream `v1.7.12`, built from its tag source with Go 1.27.5. The
  official release binary could not be downloaded (release-asset host blocked),
  so its published checksum was not checked. The built binary is local evidence
  only.
- Findings in `emulator-kms.yml` (fixed): an unquoted `docker rm` argument
  (SC2086) and a `find | grep -q` race under pipefail (SC2337).
- Findings in `frontend.yml` (pre-existing, not changed): two shellcheck warnings
  (SC2034, SC2209). That workflow is production CI and is out of scope.

## Phase 1.2 verdict

| Requirement                                                              | Status                       | Basis                                                                          |
| ------------------------------------------------------------------------ | ---------------------------- | ------------------------------------------------------------------------------ |
| Published, digest-pinned image passes live acceptance on `linux/amd64`   | PASS (GitHub Actions)        | Run `52078954456` on `38a91e7`: job log directly reviewed, 12 passed, 0 failed |
| Digest verification, entrypoint `/app/server`, user `kmsmock`            | PASS (GitHub Actions)        | Same run, job log directly reviewed                                            |
| Container cleanup and no persistent key-state file                       | PASS (GitHub Actions)        | Same run: container destroyed, no key-state file; cleanup steps `success`      |
| Local Docker pull of the published digest                                | NOT PERFORMED                | No Docker daemon in the authoring sandbox                                      |
| Publisher identity and provenance attestation cryptographically verified | NOT VERIFIED                 | BuildKit provenance metadata was generated; not independently verified         |
| Upstream `v0.12.0` tag signature                                         | NOT SIGNED                   | Annotated tag, unsigned                                                        |
| Deterministic fixture suite                                              | PASS 17/17                   | Local                                                                          |
| Pinned-identity unit tests                                               | PASS 13/13                   | Local                                                                          |
| Go module hashes                                                         | PASS                         | 20 of 20 reproduce; the 7 earlier diffs were packaging                         |
| actionlint                                                               | PASS (upstream source build) | Release checksum not checked                                                   |
| Container runner lifecycle                                               | PASS (shim)                  | Docker CLI shim, not real Docker                                               |

Phase 1.2's published-image acceptance gate is met by GitHub Actions run
`52078954456` on commit `38a91e7`. The job log was directly reviewed. The
supply-chain caveats above still apply.

## Not covered

- The published image was not pulled or run locally in the authoring sandbox.
  Its acceptance result rests on the GitHub Actions run above.
- The trusted publisher identity and the provenance attestation were not
  cryptographically verified. The `v0.12.0` tag is unsigned.
- Response-side CRC32C fault injection runs only against the in-process fixture.
  The real server is healthy and cannot be told to corrupt responses.
- The `ghcr.io` package visibility (public or private) decides whether CI can
  pull without credentials. The CI run is the evidence that it can.
- Production KMS composition, rotation operations, and rewrap worker migration
  are out of scope for Phase 1.
