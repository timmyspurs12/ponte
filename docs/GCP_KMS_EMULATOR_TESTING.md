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
  (upstream release `v0.12.0`). The runner pulls by this digest, not by the
  mutable `0.12.0` tag.
- Identity rules live in `scripts/emulator/image-identity.mjs`. The runner
  fails closed unless the pulled image:
  - carries the pinned digest in its RepoDigests;
  - matches the Docker daemon's `linux/<arch>`;
  - has entrypoint `["/app/server"]` and user `kmsmock` (non-root);
  - does not set `GCP_KMS_DATA_DIR`;
  - prints `GCP KMS Emulator v0.12.0 (REST API)` at startup.
- The container is started with `--pull never`, so it runs only the image that
  was verified.
- In-memory state only. `GCP_KMS_DATA_DIR` is never set, because that option
  writes plaintext key material to `state.json`.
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

## CI evidence (GitHub Actions, reported, not independently re-checked)

- Run `52075100002` on head `2433e71`: `completed / success`, every step green,
  including the live acceptance step and both cleanup assertions.
- The reported result for that run is 12 of 12 live acceptance tests, against the
  pinned digest above.
- The job log could not be downloaded from the authoring sandbox (the log blob
  host is unreachable). The digest value and the 12/12 count therefore rest on
  the CI status, not on a log this document has read.
- The follow-up commit (digest pinning, fail-closed image identity, and this
  document) changes the workflow's input. Its CI result is PENDING until that
  run completes. Record the new run ID here once it does.

## Local evidence

| Check                                                                                | Result                                                                      |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| Deterministic fixture suite, Node v24.22.1                                           | 17 pass, 0 fail                                                             |
| Pinned-identity unit tests (`tests/emulator/image-identity.test.mjs`)                | 13 pass, 0 fail                                                             |
| Live suite against a v0.12.0 REST server built from the release tag, Node v24.22.1   | 12 pass, 0 fail (locally built binary, not the published image)             |
| Live suite against the published digest, run locally with a real Docker daemon       | NOT VERIFIED: no Docker daemon in the sandbox, `ghcr.io` unreachable        |
| Container lifecycle (success, health failure, cleanup failure, test failure, SIGINT) | Verified with a Docker CLI shim, not real Docker                            |
| Digest-pinned runner, shim success path (`--pull never`, logs check, cleanup)        | 12 of 12 pass, container removed, no server left running (shim, not Docker) |
| Digest-pinned runner, shim refusals (wrong digest, wrong arch, pull failure)         | Exit 1 each, `docker run` never invoked, no removal needed                  |

The local build used Go 1.27.5 and a source checkout of the `v0.12.0` tag. It is
evidence for the emulator contract only, not for the published image.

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

- BuildKit default provenance only. The upstream release workflow sets no
  explicit provenance option and has no cosign or other signing step.
- The upstream tag `v0.12.0` is annotated and unsigned.
- The Dockerfile's builder and base images are tag-pinned (`golang:1.27-alpine`,
  `alpine:latest`), not digest-pinned.
- No publisher signature or provenance attestation for the pinned digest was
  retrieved or verified. Digest pinning protects against tag drift only.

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

| Requirement                                                    | Status       | Basis                                                  |
| -------------------------------------------------------------- | ------------ | ------------------------------------------------------ |
| Published image pulled and digest recorded locally             | NOT VERIFIED | No Docker daemon; `ghcr.io` unreachable                |
| Published image architecture, entrypoint, version line checked | NOT VERIFIED | Enforced by the runner; not run locally                |
| Publisher signature / provenance attestation                   | NOT VERIFIED | None retrieved                                         |
| Live acceptance suite against the published image              | CI-REPORTED  | Run 52075100002 success; log not retrieved             |
| Live acceptance suite against a locally built v0.12.0 binary   | PASS 12/12   | Local, not the published image                         |
| Deterministic fixture suite                                    | PASS 17/17   | Local                                                  |
| Go module hashes                                               | PASS         | 20 of 20 reproduce; the 7 earlier diffs were packaging |
| Container runner lifecycle                                     | PASS (shim)  | Docker CLI shim, not real Docker                       |

Phase 1.2 is therefore NOT complete in the sense of the published-image gate.
The CI run reports the published-image live suite passing, but this sandbox
cannot independently confirm it.

## Not covered

- The published image was not pulled, run, or checked by signature in this
  sandbox. The digest value is recorded from the CI report and was not re-pulled.
- Response-side CRC32C fault injection runs only against the in-process fixture.
  The real server is healthy and cannot be told to corrupt responses.
- The `ghcr.io` package visibility (public or private) decides whether CI can
  pull without credentials. The CI run is the only evidence that it can.
- Production KMS composition, rotation operations, and rewrap worker migration
  are out of scope for Phase 1.
