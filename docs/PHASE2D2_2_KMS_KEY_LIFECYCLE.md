# PONTE Phase 2D.2.2 — KMS key lifecycle: approved historical versions

**Status:** approved historical-version recovery and cryptographic DEK
rewrapping are implemented in the GCP KMS provider. This phase establishes
a fail-closed, server-controlled configuration contract for the approved
versions of the existing GCP symmetric Cloud KMS key; the provider recovers
DEKs wrapped by any version in the effective approved set and can rewrap an
existing DEK under the current write version. It does **not** change the
`DekProvider` write contract, does **not** mutate the database, and does
**not** activate production KMS or production evidence delivery.

## What this phase adds

`src/server/evidence/approved-kms-key-versions.ts` defines the approved
version configuration for the one GCP symmetric Cloud KMS key used by the
production evidence composition root:

| Field                     | Meaning                                                                 |
| ------------------------- | ----------------------------------------------------------------------- |
| `cryptoKeyReference`      | The stable parent `CryptoKey` resource shared by every approved version. |
| `currentWriteVersion`     | The single current write `CryptoKeyVersion` resource.                    |
| `approvedHistoricalVersions` | Zero or more explicitly approved historical `CryptoKeyVersion` resources. |

`resolveApprovedKmsKeyVersions()` is the production-facing resolver. It
takes **no caller-supplied arguments**: the authority is a
server-controlled, reviewed deployment configuration source — the same
class of source as the Registry deployment manifest used by
`resolveTrustedReaderConfig()`. No request data, database row,
caller-supplied value, or client-controlled value is configuration
authority. No key resource is invented and no version is fabricated.

**No reviewed KMS key-version deployment configuration exists today**, so
`resolveApprovedKmsKeyVersions()` fails closed with the stable
`CONFIG_MISSING` result. This is now separate from the Registry deployment:
the Arbitrum Sepolia Registry manifest/build identity are committed and the
trusted-reader resolver validates them, while the approved GCP KMS key-version
configuration and production key provisioning remain outstanding. Wiring that
reviewed KMS configuration is an independent deployment prerequisite, not a
Registry-manifest task or a reason to alter the reader's pinned configuration.

## Current write version vs approved historical decrypt versions

- The **current write version** is the only `CryptoKeyVersion` used when
  `GcpKmsDekProvider.createAndWrapDek()` wraps a fresh DEK. The adapter
  pins encryption to the exact immutable `CryptoKeyVersion` resource and
  re-verifies `EncryptResponse.name` against it.
- **Approved historical versions** are the versions the historical unwrap
  path is permitted to recover DEKs under. `GcpKmsDekProvider.unwrapDek()`
  authorizes a stored version by **approved-set membership**: the stored
  `kms_key_version` must belong to the effective approved set
  `{ currentWriteVersion } ∪ approvedHistoricalVersions`. Historical
  versions are **decrypt-only**: they are accepted for recovery (including
  by `DekRewrapper.rewrapDek()`), but they are never used for the Encrypt
  step of fresh wrapping or rewrapping — that step always targets the
  exact `currentWriteVersion`.
- The current write version belongs to the approved set by construction:
  it is validated with the same exact-resource rules as every historical
  version, and the effective approved set is the union
  `{ currentWriteVersion } ∪ approvedHistoricalVersions`.

## Server-controlled trust boundary

- The resolver reads only the reviewed deployment configuration source and
  takes no input. There is no request parameter, database row, environment
  override, or caller value that can select a KMS resource.
- Every approved version must parse as an exact immutable
  `CryptoKeyVersion` resource through the adapter's own parser
  (`parseGcpCryptoKeyVersion` / `parseGcpCryptoKey`), including the
  approved `africa-south1` location restriction.
- **Same-parent restriction:** every approved version must derive to
  exactly the one configured parent `CryptoKey`. A version under a
  different parent, an alias, a `CryptoKey` parent where a version is
  required, a wrong location, an empty entry, a malformed resource, a
  duplicate, or the current version repeated as historical all fail
  closed with `CONFIG_INVALID`. Supporting multiple parent `CryptoKeys`
  is outside this phase; the contract can never authorize cross-key
  decryption.
- The parser validates resource *syntax and policy only*. It never
  contacts Cloud KMS and never determines whether a version is enabled at
  runtime; that is a separate operational concern.

## Consistency with the PR #24 current-version configuration

The existing `PONTE_KMS_CRYPTO_KEY_VERSION` environment variable is the
PR #24 authority for the write version selected by the production
composition root (`src/server/evidence/production-routing-config.ts`). It
is not a second, independent source of the current version. Every
successful resolution enforces **exact consistency** between the reviewed
configuration's `currentWriteVersion` and the validated
`PONTE_KMS_CRYPTO_KEY_VERSION`: absence, malformation, or mismatch fails
closed with `CONFIG_INVALID`. The two sources may not disagree.

## Process restart requirement

The approved set, the parent reference, and the current write version are
one configuration unit. Following the immutable process-configuration
principle introduced in PR #24:

- The first successful resolution initializes the process-scoped
  configuration and records the unit.
- Later resolutions with the same unit reuse it.
- A later resolution yielding a different unit (different parent, write
  version, or approved set) **fails closed with `CONFIG_CHANGED`** and
  requires a **process restart**. The configuration is never silently
  reloaded or replaced while requests may be using it.
- A failed change never corrupts the initialized configuration.

This phase does not alter or weaken the existing KMS client lifecycle:
the process-scoped `KeyManagementServiceClient` introduced in PR #24
remains lazy, immutable, and restart-gated exactly as before.

## Historical unwrap authorization contract

`GcpKmsDekProvider.unwrapDek()` validates one persisted unwrapping input
against the immutable approved configuration and fails closed with the
existing fixed `PROVIDER_FAILURE` boundary — **before any Cloud KMS
request** — when any of the following does not hold:

- The stored provider, algorithm, and format match the supported GCP
  combination (`GCP_CLOUD_KMS`, `GOOGLE_SYMMETRIC_ENCRYPTION`,
  `GCP_KMS_ENCRYPT_CIPHERTEXT_V1`).
- The stored `kms_key_reference` equals the configured parent `CryptoKey`
  exactly.
- The stored `kms_key_version` parses as an exact immutable
  `CryptoKeyVersion` resource and derives to that same parent.
- The stored `kms_key_version` belongs to the effective approved set
  (`currentWriteVersion ∪ approvedHistoricalVersions`).

No arbitrary key reference or version list is accepted from request data,
database metadata, or caller configuration. The provider re-validates the
approved-version configuration at construction (defense in depth) and
never uses a historical version for `createAndWrapDek()`: fresh wrapping
remains pinned to the exact `currentWriteVersion` resource, with the
`EncryptResponse.name` equality, CRC32C, and size-budget checks intact.

## DEK rewrapping (cryptographic primitive)

`src/server/evidence/kms.ts` defines a separate `DekRewrapper` contract
with `rewrapDek(input: DekUnwrappingInput): Promise<RewrappedDek>`, and
`GcpKmsDekProvider` implements it alongside its existing `DekProvider` and
`DekUnwrapper` contracts. The rewrapping capability is **not** part of the
`DekProvider` interface.

The operation is a cryptographic primitive only:

1. **Validate and recover.** The existing `unwrapDek()` path is used, so
   every approved-version membership, same-parent, provider, algorithm,
   format, canonical-context, request-size and CRC32C validation remains
   enforced before any KMS request. An approved historical version is
   accepted for recovery.
2. **Rewrap the same DEK.** The recovered 32-byte plaintext DEK itself is
   used as the Encrypt plaintext — **no new DEK is generated**. Encrypt
   targets only the exact immutable `currentWriteVersion`, never a
   historical version, and the exact original canonical wrapping context is
   reused as additional authenticated data. The existing request-size and
   CRC32C checks are preserved.
3. **Validate the new wrapped result.** A valid non-empty ciphertext,
   `EncryptResponse.name` exactly equal to `currentWriteVersion`, verified
   plaintext CRC32C, verified additional-authenticated-data CRC32C, and a
   valid ciphertext CRC32C matching the returned bytes are all required.
   Any failure maps to the existing fixed `PROVIDER_FAILURE` boundary; no
   partial metadata or ciphertext is returned.
4. **Clear the plaintext.** The recovered DEK is cleared best effort inside
   `rewrapDek()` using `finally` — after successful encryption and on
   every failure path. The caller never owns or sees the plaintext; it is
   never logged, included in errors, or exposed in the result.

The result metadata (`RewrappedDek`) accurately identifies the GCP
provider, the same parent `CryptoKey`, the current write
`CryptoKeyVersion`, and the existing supported wrapping algorithm and
wrapped-DEK format. Only the new opaque wrapped DEK and its metadata are
returned — no plaintext DEK, raw KMS response, SDK client, or
key-management capability.

**Same-DEK preservation and evidence identity.** The rewrapper operates
only on the wrapped DEK. It does not modify or regenerate the evidence
ciphertext, AES-GCM nonce, authentication tag, canonical private-evidence
AAD, KMS wrapping context, payload hash, canonical AAD digest,
wrapping-context digest, or evidence identity / public evidence ID. The
original canonical wrapping context is supplied unchanged to both Decrypt
and Encrypt. AAD v1 and the evidence envelope format are unchanged.

**No database mutation.** This is a cryptographic-only operation: it
performs no database update, no persisted rewrapping, no evidence-row
mutation, and no rewrap audit table. **No production KMS activation or
actual key rotation has occurred** — the reviewed KMS configuration source
remains missing, so production resolution still fails closed with
`CONFIG_MISSING` translated through the existing provider boundary.

## Stored `kms_key_version` is application provenance

Cloud KMS `Decrypt` is invoked against the parent `CryptoKey`; the server
selects the version identified by the ciphertext. The `DecryptResponse`
schema carries no version-identifying field (only `plaintext`,
`plaintextCrc32c`, `usedPrimary`, and `protectionLevel`). Therefore the
`kms_key_version` stored in `route_decision_evidence` is **provenance
recorded by the application during successful wrapping** — it is not a
version independently identified by the Cloud KMS `Decrypt` response, and
the `Decrypt` response alone neither confirms nor attests the stored
version.

This distinction matters because the stored version label is **not
cryptographically bound** by the persisted evidence: the canonical AAD v1
and the wrapping context authenticate the wrapped DEK ciphertext and the
wrapping context, but they do **not** cryptographically bind the stored
KMS version field. Approved-set membership is therefore an **application
authorization policy**, not a cryptographic proof of the version used.
It relies on:

- trusted record insertion: the application writes the `kms_key_version`
  it actually used when wrapping, and that write is the only legitimate
  source of the label;
- the database's evidence immutability and access controls, which protect
  the persisted row from modification after insertion.

A sufficiently privileged database operator capable of modifying evidence
metadata or bypassing the immutability controls could alter the stored
version label without changing the wrapped ciphertext. Because the
ciphertext is unchanged, the `Decrypt` response would still succeed and
would not detect that the stored version label was altered. The
cryptographic guarantees provided by KMS and the wrapping-context AAD
(plaintext confidentiality, ciphertext and plaintext CRC32C integrity,
AAD binding) remain intact and are unaffected by this label; the stored
version label itself is an application trust assumption, not a
cryptographic attestation.

## What remains blocked (preserved limitations)

- **No persisted rewrapping.** `DekRewrapper.rewrapDek()` is a
  cryptographic primitive only: it performs no database update, no
  evidence-row mutation, and no rewrap audit table. Applying a rewrapped
  DEK to existing evidence is a separate, future operation.
- **No reviewed KMS deployment configuration and no provisioned
  production key.** The resolver fails closed until a reviewed
  configuration exists; no real KMS call is made in CI, and no cloud
  resource, IAM, or credential is provisioned.
- **No production evidence delivery.** The Registry deployment manifest
  is still missing, so the production composition root still fails
  closed.

## Related documentation

- [`PHASE1_2_4_KMS_ENVELOPE_METADATA.md`](PHASE1_2_4_KMS_ENVELOPE_METADATA.md)
  — persisted envelope metadata, provider contract, and the version-pinning
  boundary.
- [`PHASE2D2_1_PRODUCTION_KMS_COMPOSITION.md`](PHASE2D2_1_PRODUCTION_KMS_COMPOSITION.md)
  — the fail-closed production composition root and the immutable
  process-scoped KMS client.
