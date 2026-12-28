# Phase 2C.2A — Trusted Arbitrum Sepolia Reader and Finality Foundation

Status: **read-only implementation; application anchoring remains unavailable.**

**Deployment update (23 December 2026):** the Registry is deployed on Arbitrum Sepolia (chain ID `421614`), and the canonical deployment manifest/build identity are committed under `contracts/`. The trusted-reader configuration resolver now loads and validates those committed records, and the runtime reader can be constructed from the pinned deployment configuration. PR-E2 adds a dormant CLI shell, but no application route or operational worker invokes the reader for a chain observation or confirmation, and no application evidence has been anchored. The operator's separate read-only RPC verification passed; this phase's tests remain controlled test fixtures and do not contact a public RPC. No wallet signing, transaction submission, USDG integration or settlement change is enabled.

The original no-manifest / unconditional-`CONFIG_MISSING` descriptions in this historical phase record refer to its pre-deployment implementation baseline and are superseded only as stated above.

This document records what was built, what it genuinely guarantees, and — more
importantly — what it does not.

---

## 1. The defect this phase closes

Phase 2C.1 could mint a `confirmation-authorizing` proof from a **caller-supplied**
`ChainObservation`. The evaluator checked that observation thoroughly, but nothing
established where it came from. A caller who fabricated an observation, and declared
`registryIdentity: "verified"`, could obtain a proof. That was documented honestly in
Phase 2C.1 as a limitation, and it was the single largest security gap in the evidence
pipeline.

Phase 2C.2A separates three concerns that were previously one:

| Concern           | Module                                   | Input                     | Output                      |
| ----------------- | ---------------------------------------- | ------------------------- | --------------------------- |
| **Evaluation**    | `anchor-verification.ts`                 | commitment + observation  | `AnchorEvaluationProof`     |
| **Acquisition**   | `trusted-reader.ts`                      | transaction hash + config | `TrustedReaderResult`       |
| **Authorization** | `trusted-pipeline.ts`, `trusted-seal.ts` | evaluation + acquisition  | `TrustedAnchorVerification` |

A confirmation now requires the third. Synthetic data still reaches the evaluator —
that is what makes the evaluator testable — but it can never become a
`TrustedAnchorVerification`, so it can never confirm.

### Renames that carry the semantics

- `verifyAnchorObservation` → `evaluateAnchorObservation`
- `AnchorVerificationProof` → `AnchorEvaluationProof`
- `AnchorVerificationResult` → `AnchorEvaluationResult`
- `isAnchorVerificationProof` → `isAnchorEvaluationProof`

These are not cosmetic. The old names implied that running the pure function produced
something authoritative. It does not: it produces an _evaluation_. The authoritative
object is `TrustedAnchorVerification`, and only the pipeline can issue it.

---

## 2. Runtime-enforced branding (not types alone)

> **Revised after security review pass 1.** An earlier revision exported
> `sealTrustedObservation(fields)` and `createTrustedAnchorVerification(proof, seal)`.
> Any module could import them, and neither cross-checked that the proof and the seal
> described the same acquisition. Both exports have been removed; §2a explains the
> closed boundary that replaced them.

### 2a. The closed authorization boundary

All issuance machinery is **module-private** to `trusted-authorization.ts`:

| Name                        | Status                    |
| --------------------------- | ------------------------- |
| `SEALED`, `TRUSTED_RESULTS` | module-private `WeakSet`s |
| `TrustedObservationSeal`    | unexported class          |
| `issueSeal`                 | unexported function       |
| `issueTrustedVerification`  | unexported function       |

A non-exported binding in an ES module is unreachable from other modules, which is the
strongest closure a single Node process offers, and it is a runtime property rather
than a naming convention. The test suite asserts directly on the module namespace
that all five names are absent (`typeof mod.sealTrustedObservation === "undefined"`).

The one exported entry point is `runTrustedVerification(reader, commitment, hash)`.

### 2b. What a trusted result is bound to

Issuance derives a `TrustedBinding` from the evaluation proof **and** the seal's own
observation, and refuses if any corresponding field disagrees:

```
transactionHash, chainId, registryAddress, evidenceId, payloadHash,
evidenceKind, sequence, previousPayloadHash, receiptBlockNumber,
receiptBlockHash, attestor, finalizedBlockNumber, finalizedBlockHash,
runtimeBytecodeHash
```

The binding is checked twice:

1. **at issuance**, inside `runTrustedVerification`, so a result is never created
   unless proof and acquisition agree;
2. **at the confirmation boundary**, via `rebindTrustedResult`, which re-derives the
   binding from the proof and the seal and compares it with the stored one. It does
   _not_ trust the stored `binding` on the strength of `isTrustedAnchorVerification`
   alone, so a mutated nested observation is caught. A mismatch returns
   `PROVENANCE_BINDING_MISMATCH`.

### 2c. Deep freezing and defensive copying

The seal holds a **deeply frozen copy** of the observation, not the object the reader
returned, so a caller that kept a reference to the observation cannot mutate what the
seal represents afterwards. Every nested value — the receipt, the `logs` array, each
log object and each `topics` array — is copied and frozen. Shallow freezing the outer
field bag was insufficient, as the review noted. Tests assert `Object.isFrozen` at
every level and that mutation attempts throw.

## 2d. Runtime-enforced branding (not types alone)

Two independent brands, both enforced at runtime:

**The evaluation brand.** `AnchorEvaluationProof` carries an ECMAScript private field
(`#brands`) and is registered in a module-private `WeakSet` (`ISSUED_PROOFS`). Only
`AnchorEvaluationProof.create` adds to that set. `isAnchorEvaluationProof` requires
`instanceof`, presence in the set, and `owns(value)` — so a spread copy,
`structuredClone`, JSON round-trip, `Object.create(prototype)` or a hand-built object
with the right shape are all rejected.

**The provenance seal.** `TrustedObservedAnchor` is a class instance with a private
`#token` compared against a module-private symbol, registered in a separate
`SEALED` WeakSet, and the instance is frozen. `isTrustedObservedAnchor` requires
`instanceof`, WeakSet membership and token equality.

**The combined result.** `TrustedAnchorVerification` is an ordinary frozen object
registered in `TRUSTED_RESULTS`. `isTrustedAnchorVerification` checks that registry
membership _and_ re-validates both the proof and the seal. Forging it requires
producing a genuine evaluation proof and a genuine seal, which requires the pipeline.

TypeScript types are a developer aid here, not the security boundary. Every check
above survives `as never` casts and is exercised that way in the test suite.

---

## 3. How the reader obtains observations

`TrustedEvidenceChainReader` is constructed only from a validated
`TrustedReaderConfig`. It performs, in order:

1. **`eth_chainId`** must decode to exactly `421614`. No other chain is accepted.
2. **`eth_getCode`** at the **`finalized`** tag must be non-empty, must be valid hex,
   and must **not** begin with `0xef0100` (the EIP-7702 delegation designator — such an
   account delegates every call elsewhere and is not our Registry).
3. **Keccak-256** of that bytecode must equal the operator-pinned
   `runtimeBytecodeHash`. This hash is computed locally by `ethers`; it never comes
   from the RPC.
4. **Positive control**: `eth_call` of `admin()` (selector `0xf851a440`) at the same
   `finalized` block must return exactly 32 bytes decoding to a valid, nonzero address,
   and that address must equal the manifest's pinned `administrator`. A revert, empty
   return or truncated return is rejected.
5. The **persisted commitment's** Registry address must equal the configured one. A
   reader cannot be redirected at another contract by its caller; this check happens
   before any network call.
6. **`eth_getTransactionByHash`**: hash must match, sender and destination must parse,
   destination must be the pinned Registry.
7. **`eth_getTransactionReceipt`**: hash must match the request, `to` must be the pinned
   Registry, `status` must be `0x0`/`0x1` (anything else is malformed), logs must be an
   array, and every log address/topic must be canonical.
8. **`eth_getBlockByNumber(receipt.blockNumber)`** must return a block whose `number`
   and `hash` match the receipt's block metadata exactly.
9. **`eth_getBlockByNumber("finalized")`** yields the finalized head; the receipt block
   number must be **≤** it.
10. The receipt block is **re-read after** the finality query and its canonical hash
    must be unchanged.
11. `registryIdentity: "verified"` is set **by the reader**, from the checks above. It
    is not a parameter of any function in the reader.

Every numeric value is a canonical decimal string or a `bigint`. No block number,
sequence or timeout is ever held in a JavaScript `number` on the verification path.

### Why the reader is not "trustless"

The reader trusts the endpoint to answer honestly. It does **not** verify receipt
inclusion, a Merkle path, a state root, or any chain-level commitment, and it is not a
light client. "Finalized" is the endpoint's assertion about Arbitrum's parent-chain
finality. Pinning the bytecode hash and the Registry address removes the _caller_ from
the trust path; it does not remove the _endpoint_. A compromised RPC that answers
consistently can still lie, and this design cannot detect that.

---

## 4. Registry identity

Identity is established from **four independent sources** that must agree:

| Fact             | Source                                      |
| ---------------- | ------------------------------------------- |
| Chain            | `eth_chainId` (RPC) vs. pinned constant     |
| Address          | Operator manifest only                      |
| Runtime bytecode | Keccak of `eth_getCode` vs. pinned manifest |
| Administrator    | `admin()` result vs. pinned manifest        |

The expected runtime hash comes **only** from the operator-pinned manifest, which is
derived from a reviewed build artifact. It is never taken from a hash the same RPC
returned — that would make the comparison circular and worthless.

`admin()` as a positive control catches a contract whose bytecode hashes correctly but
which is not answering as our Registry (for example, code replaced at the same address
in a way that preserves the hash is impossible, but a self-destructed or
not-yet-deployed account returning empty data is not).

### Configuration provenance, not configuration shape

Validating an object proves only that it _looks_ like configuration. Any request
handler could build a structurally valid object with an attacker-chosen Registry
address and RPC endpoint, and a plain validator would bless it.

So a validated configuration is returned as a **branded** object: an unexported class,
registered in a module-private `WeakSet`, carrying a private field. The reader
constructor accepts nothing else and throws
`TRUSTED_READER_REQUIRES_BRANDED_CONFIG` otherwise. A JSON round-trip of a valid config
is therefore rejected — asserted in the suite.

Review pass 1 added three restrictions, and review pass 2 **removed the *production
seams* that made test authority convenient** — the injectable transport and the
`validateTestReaderConfig` helper. It did not remove every test-related function from
`src/`; a test-scoped issuer remains there and is described below.

- **The production resolver takes no parameters.** `resolveTrustedEvidenceReader()` and
  `resolveTrustedReaderConfig()` accept no input at all; an earlier revision accepted a
  caller-supplied pinned configuration, which let any module manufacture the production
  reader.
- **No injectable transport, anywhere.** The constructor has no second argument.
  `registerTestTransport` and its `TEST_TRANSPORTS` table were **deleted** in pass 2.
  The suite reaches a loopback mock server by substituting `globalThis.fetch` for the
  duration of a call from test code, which requires no production seam.
- **Operator issuance no longer exists; a test-scoped issuer remains, exported, in
  `src/`.** These are two different claims and an earlier revision of this section
  conflated them. Stated precisely:

  - **No operator-scoped configuration can be created from caller input.** Pass 2 left a
    production function, `__issueConfigForHarness(input, operatorScope)`, that could mint
    a configuration the trusted pipeline accepted. **Review pass 3 deleted it.** No
    caller-supplied input, option, flag, environment variable or prototype-carried value
    anywhere produces an operator brand.
  - **Current production resolver state:** the no-input
    `resolveTrustedReaderConfig()` loads and validates the committed Sepolia
    manifest/build identity. `resolveEvidenceChainReader()` can construct the
    read-only reader; construction makes no RPC request. This does not complete
    the independent manifest-review prerequisite or enable the operator
    submission/confirmation path.
  - **The internal test issuer is present in `src/` and is still exported.**
    `__issueTestConfigForHarness(input)` lives in
    `src/server/evidence/trusted-reader-config.ts` and is exported from it. It is *not*
    absent from production source and this document does not claim it is.
  - **Its output is always test-scoped and cannot authorize confirmation.** It has no
    scope parameter; it always yields `testOnly: true`. The reader records that as
    `operatorScoped: false`, and `acquireForVerification()` refuses it unconditionally
    with `READER_NOT_TRUSTED` before invoking the acquisition closure.
  - **Its endpoint restriction is enforced before branding.** The numeric-loopback HTTP
    rule below runs inside the validator, ahead of any brand (review pass 4).
  - **Its only current importer is the test bridge.** A source scan of the repository
    finds `tests/evidence/helpers/test-config-bridge.ts` as the sole importer of
    `__issueTestConfigForHarness`; the other occurrences are this module's own definition
    and the tests that assert on the export surface.
  - **No API route exposes it.** No module under `src/app/` references the issuer, so it
    is not reachable as a user-facing configuration mechanism.

  What makes this safe is therefore not the issuer's physical absence from production
  source — it is not absent — but the fact that everything it can produce is refused at
  the authorization boundary, and that its endpoint rule is enforced at issuance.
- **The test issuer itself enforces numeric-loopback HTTP.** Review pass 4 found that
  `__issueTestConfigForHarness` called the validator in a mode that admitted **any** HTTPS
  endpoint, because the loopback condition was consulted only when the protocol was not
  HTTPS. A server-side module could therefore obtain a test-scoped brand for a remote
  host, construct a reader, and drive outbound requests through its public
  `readAnchorObservation()` method. The pipeline refused to *authorize* from such a
  reader, but the outbound capability should not have existed.

  The restriction is now enforced **at issuance, inside the validator**, before any
  brand is created. Test scope accepts exactly one shape: an `http:` URL whose *parsed*
  hostname is a numeric loopback literal (`127.0.0.0/8` or `::1`). Names (including
  `localhost`), HTTPS of any kind (including TLS to loopback), link-local, private
  ranges, remote hosts, the wildcard address, IPv4-mapped IPv6 and credentialed URLs are
  all refused with `CONFIG_RPC_URL`. No DNS lookup is performed: the predicate reads
  `URL.hostname`, which the WHATWG parser resolves numerically, so a hostname that
  merely *contains* `127.0.0.1` — in a path, query, fragment, userinfo or as a suffix —
  cannot pass.

  This is the only authoritative loopback implementation; the issuer has no argument
  that relaxes it. There is no environment variable or request flag that enables test
  authorization.

No API handler, request body, header, query parameter or ordinary service can reach any
of this. The runtime boundary is the function's **signature and body**, not merely its
current callers:

- `resolveTrustedReaderConfig()` takes **no arguments at all** — its parameter list is
  empty — and loads/validates the committed manifest/build identity internally. No
  argument, environment variable, file path or request field can change or override
  the pinned records.
- `resolveEvidenceChainReader()` constructs a reader from that validated config;
  construction itself does not call the RPC endpoint. The read-only
  `readAnchorObservation()` method is the point at which chain I/O begins.

Both statements are asserted by execution in the suite, not inferred from a lack of
callers.

### Reader provenance is a runtime capability, not a type

Review pass 2 found that `runTrustedVerification` accepted **any** object with a
plausible shape. A plain object returning a synthetic observation, synthetic finality
evidence and a synthetic bytecode hash drove the pipeline to mint a genuine
`TrustedAnchorVerification`. The TypeScript class type was never a boundary, and neither
is `instanceof` — anything carrying the prototype satisfies it.

Review pass 2 introduced a module-private `WeakMap` for this. Review pass 3 found that
it returned the stored registry entry itself, so the authority was a live object: a
caller could take its own test-scoped reader's entry and set `operatorScoped = true`,
replace `read` with a fabricated acquisition, or repoint `pinnedRegistryAddress`.
`readonly` is erased at runtime, so that object *was* the authority.

The entry is now never returned by anything. The map, its single writer and the entry
records live in `trusted-reader.ts` in module scope, unexported. The only capability
export is `acquireForVerification`, which looks the reader up, refuses anything
unregistered, refuses a test-scoped entry **before touching it**, reads the entry's
fixed values from the private record, invokes the closure and returns a fresh result
object. There is no object to mutate because none escapes; freezing would also have
worked, but returning nothing removes the attack surface rather than hardening it.

A Proxy, an `Object.create(TrustedEvidenceChainReader.prototype)` imitation, a prototype
swap, a plain literal, a spread copy and a cross-realm clone all miss, because none of
them ran the constructor. `tests/evidence/reader-capability.test.ts` proves this with a
range of forgeries, and specifically attempts every mutation the review named —
overwriting, redefining and deleting `operatorScoped`, `read`, `pinnedRegistryAddress`
and `readAnchorObservation` — including the decisive case where `read` is replaced with
an otherwise valid fabricated acquisition.

### What this costs, stated plainly

Because no operator-scoped reader can be constructed anywhere in this codebase, **no
test can mint a `TrustedAnchorVerification` any more.** That is the intended consequence
of removing test-only operator issuance, not a gap that was worked around.

The affected tests are `skip`ped with a recorded reason, not deleted and not faked —
minting a production-authorizing result in a fixture is exactly the vulnerability this
pass closes. In particular:

- the seal/binding property tests in `tests/evidence/trusted-authorization.test.ts`;
- the positive confirmation and SQL write-metadata tests in
  `tests-backend/evidence-anchor-confirmation.test.ts`.

Everything that does not need a sealed result still runs: transport, decoding, finality
ordering, ABI validation, hash binding, every forgery and look-alike rejection, and the
confirmation boundary's `TRUSTED_PROVENANCE_REQUIRED` path.

**Production reader status.** The committed Sepolia manifest/build identity now resolves and the trusted reader can be constructed. PR-E2's manual CLI is its only current production-code consumer: it performs reader construction plus a read-only confirmer identity preflight, then stops at a code-held gate before any chain observation. No application route or operational worker performs trusted verification or confirmation. The operator submission capabilities remain disabled, and independent manifest review is still outstanding.

### Authorization success-path coverage boundary

> **Dated update, post-M-3 remediation.** The "skip inventory" below describes the state
> before the P1 approval gate. The evidence suite no longer skips the authorization tests:
> they run through the pure evaluator (see section 4a). The backend confirmation
> success-path tests are skipped conditionally on the gate (`P1_APPROVAL_SKIP`), with the
> reason taken from `resolveTrustedReaderConfig()`. The coverage table below still
> describes the production success paths, which **remain unexecuted** while the gate
> refuses.

The tests above are skipped, so an explicit statement of what is and is not covered is
required. **No executed test in this repository reaches any of the following success
paths:**

| Function / path                          | Executed coverage of the success path |
| ---------------------------------------- | ------------------------------------- |
| `issueSeal()`                            | **None**                              |
| `issueTrustedVerification()`             | **None**                              |
| successful `runTrustedVerification()`    | **None** (every executed call asserts `ok: false`) |
| `rebindTrustedResult()`                  | **None** (every call site is inside a skipped test) |
| successful `confirmVerifiedAnchor()`     | **None** (no executed test performs the SQL write) |

In plain terms:

- No executed test currently reaches successful seal issuance.
- No executed test currently reaches successful trusted-result issuance.
- No executed test calls `rebindTrustedResult()` at all, so neither its success path
  nor its `null` return is exercised.
- No executed test exercises successful confirmation persistence.

These tests are skipped **because no operator-scoped configuration can currently be
created** — that is a deliberate property of the issuance boundary described above, not
an accident of scheduling or an unfinished test.

**The skipped tests are not evidence that these success paths work.** A skipped callback
never runs, so it cannot fail, cannot detect a regression, and does not exercise a single
statement of the code under test. Retaining the source preserves the *intent* of each
test; it does not preserve, and must not be read as, coverage. Neither a green local run
nor a green CI run demonstrates that seal issuance, trusted-result issuance, the
successful rebind or confirmation persistence behave correctly.

**Skip inventory, with the reasons kept distinct:**

- **8 skipped in the evidence suite**, all in `tests/evidence/trusted-authorization.test.ts`,
  all with `SEAL_BLOCKED` — seal- and binding-dependent assertions. These account for
  every skip in the evidence suite (`336 passed, 8 skipped`).
- **8 skipped in the backend suite** with `NEEDS_OPERATOR_READER`, all in
  `tests-backend/evidence-anchor-confirmation.test.ts` — positive confirmation and
  SQL write-metadata assertions.
- **2 further backend skips are unrelated** to authorization. They live in
  `tests-backend/pool-reconnect.test.ts` and are opt-in guards that require
  `PONTE_RECONNECT_TEST=1` with a disposable database. They are not part of this
  coverage gap and must not be counted as such. Backend totals are therefore
  `198 passed, 10 skipped`.

**What remains actively tested.** The negative and forgery-rejection paths are executed
on every run: the capability gate (including `Object.defineProperty`, property deletion,
proxy wrapping, a substituted `read`, and a test reader over a perfect mock chain), every
look-alike `isTrustedAnchorVerification` rejection, `TRUSTED_PROVENANCE_REQUIRED`,
commitment and transaction mismatches, transport allowlisting/timeouts/size limits,
finality ordering, `admin()` ABI padding, and the whole manifest parity matrix. Those
tests are what make the refusal side of the boundary trustworthy.

**What re-enabling requires.** The positive tests can only run against a genuinely
operator-pinned reader produced through the reviewed production configuration path — a
real deployment manifest loaded internally by `resolveTrustedReaderConfig()`. Creating an
operator brand from test code, a test-only operator issuer, or a fabricated trusted
acquisition would defeat the boundary these tests exist to verify, so none of those was
introduced.

### Manifest handling: a deliberate, documented duplication

`contracts/tools/registry-deployment-manifest.mjs` is the authoritative manifest
validator. **This phase does not import it into the runtime**, because that module:

- imports `node:fs` and `node:path` at module scope;
- ends with a `if (import.meta.url === ...) main()` CLI entry point;
- transitively pulls in `registry-build-identity.mjs`, which reads foundry artefacts
  from disk.

Importing it from `src/` would drag build-only tooling and a CLI into the Next.js
server bundle and make module loading depend on filesystem layout.

Instead, `trusted-reader-config.ts` revalidates the **same fields with the same
constants**, imported from `registry-deployment-constants.mjs` — 19 lines of pure
frozen values, safe for runtime. The canonical manifest remains the artefact of record
and is still validated by the existing tooling. To prevent silent drift,
`tests/evidence/trusted-reader-config.test.ts` **cross-checks both validators on the
same inputs**, asserting that they agree on valid manifests and both reject the same
tampered ones (compiler mismatch, runtime-hash inconsistency, chain mismatch).

This is a duplication of assertions, not of format, and it is the only acceptable
option short of refactoring the build tooling — which would exceed this phase's scope.

### Parity status: complete for every consumed field

Review pass 1 found that the runtime validator skipped the nested `abi` and
`sourceVerification` blocks entirely, so a manifest with an unsupported ABI version or an
invalid source-verification status was accepted at runtime while the canonical validator
rejected it. Both blocks are now validated in full:

| Field                       | Runtime rule (matches canonical)             |
| --------------------------- | -------------------------------------------- |
| `abi.version`               | must equal `REGISTRY_ABI_VERSION`            |
| `abi.hashAlgorithm`         | must equal `ABI_HASH_ALGORITHM`              |
| `abi.hash`                  | `0x` + 64 hex, and not all zeroes            |
| `sourceVerification.status` | one of `not_submitted`, `verified`, `failed` |
| `sourceVerification.url`    | `null` for **every** status except `verified`; a `verified` status requires a credential-free HTTPS URL |

The build-identity cross-check was likewise narrowened to compare the ABI block, the
compiler, optimizer, EVM version, viaIR and both runtime hashes against the manifest,
mirroring `assertManifestMatchesBuildIdentity`.

**Parity is enforced by tests, not by intent**: `trusted-reader-config.test.ts` runs 25
tampered manifests through **both** validators and requires both to reject every one, and
requires both to accept the same valid manifest. That matrix is what caught the ABI and
source-verification gaps: they were invisible until a test asserted the canonical
validator's behaviour alongside the runtime one.

---

## 4a. P1 registry approval gate and the acquisition/policy split

> **Status at commit `3ee4da9` (historical, before this change).** The committed deployment
> manifest and build identity were sufficient to produce an operator-scoped reader
> configuration. No independent review record was part of the configuration path. The
> independent P1 review recorded this as finding **M-3** (latent: no confirmation pass
> was enabled).
>
> **Status after the M-3 remediation (this section).** Operator configuration is
> additionally conditional on a committed approval record. While that record is pending,
> which it is in this repository, production resolution refuses and no operator-scoped
> reader can exist. The P1 review itself is not recorded as approved anywhere in this
> repository.

### The boundary, in order

1. `resolveTrustedReaderConfig()` validates the committed manifest and build identity
   against the fixed endpoint, exactly as before.
2. It then calls `committedRegistryApprovalGate()` (`src/server/evidence/registry-approval.ts`).
   Any result other than success returns a refusal, and no branded configuration is
   created.
3. Only a branded configuration reaches `new TrustedEvidenceChainReader(config)`, which
   is the only construction path for a reader that `acquireForVerification` will accept.

The gate is code on the issuance path. It is not a comment, an environment variable, a
CLI argument, a test flag or a request field, and no such input is read by it. There is
no test-only operator issuer. `__issueTestConfigForHarness` still mints only test-scoped
configurations, which `acquireForVerification` refuses.

### Acquisition, evaluation and issuance are separate

`trusted-authorization.ts` is organised in three layers:

| Layer | Function | Authority |
| ----- | -------- | --------- |
| Acquisition | `acquireForVerification()` (in `trusted-reader.ts`) | Production only. Refuses test-scoped and unregistered readers. |
| Evaluation | `evaluateAcquisition()` (private core), exposed to tests and policy as `evaluateAnchorPolicy()` | **None.** Pure. Returns a non-authoritative value. |
| Issuance | `issueSeal()` and `issueTrustedVerification()` | Private. Reachable only from `runTrustedVerification()` after a complete acquisition and a successful evaluation. |

`evaluateAnchorPolicy(expected, input)` takes validated synthetic acquisition data
(canonical transaction hash, canonical Registry address, non-zero runtime hash, finalized
finality evidence, and an observation). It returns a `PolicyEvaluation` with
`authority: "none"`. That value:

- is never registered in the module-private `TRUSTED_RESULTS` set, so
  `isTrustedAnchorVerification()` is `false` for it and for every copy of it;
- has no seal, so `rebindTrustedResult()` returns `null`;
- is refused by `confirmVerifiedAnchor()` with `TRUSTED_PROVENANCE_REQUIRED` before the
  confirmation store is touched.

The export surface of the authorization module is pinned by a test to exactly
`evaluateAnchorPolicy`, `isTrustedAnchorVerification`, `isTrustedObservedAnchor`,
`rebindTrustedResult` and `runTrustedVerification`. No issuer, seal constructor or
registration function is exported.

### The approval record

The committed record is `contracts/ponte-registry-p1-approval.json`. Its fields are:

| Field | Meaning |
| ----- | ------- |
| `recordVersion` | Must be `1`. |
| `reviewedCommit` | The exact reviewed repository commit, 40 lowercase hex. For this record, `3ee4da962517f7c6b5f6d8da68bf23fd25317bff`. |
| `fingerprints.algorithm` | `sha256`. |
| `fingerprints.canonicalization` | `sorted-keys-json-v1`: object keys sorted recursively, no insignificant whitespace, UTF-8. |
| `fingerprints.deploymentManifest` | SHA-256 of the canonical JSON of `contracts/ponte-registry-deployment-manifest.json`. |
| `fingerprints.buildIdentity` | SHA-256 of the canonical JSON of `contracts/ponte-registry-build-identity.json`. |
| `review.decision` | `pending`, `rejected` or `approved`. |
| `review.reviewer` | `null` while pending. Otherwise `displayName`, `organisation` and `independenceDeclaration`. **Self-asserted, validated for shape only.** |
| `review.decidedAt` | UTC timestamp `YYYY-MM-DDTHH:MM:SSZ`. `null` while pending. |
| `review.approvalReference` | HTTPS link to the human sign-off record, without credentials. **Self-asserted, validated for shape only.** |
| `review.authentication` | `null`, or `{ method, keyId, signature }`. The only field that could carry authentication. |

Validation is strict. Extra or missing keys are malformed, whatever the decision. A
pending record must have `null` for every field after `decision`.

The canonical-JSON fingerprint is used because the JSON artefacts are imported as objects
at build time, so their original bytes are not available at runtime. The rule is named in
the record so it can be checked independently.

### Evaluation order and refusals

`evaluateRegistryApproval()` returns the first refusal that applies:

1. `CONFIG_APPROVAL_MISSING`: no record.
2. `CONFIG_APPROVAL_MALFORMED`: the record does not match the documented shape.
3. `CONFIG_APPROVAL_FINGERPRINT_MISMATCH`: a fingerprint differs from the artefact it names.
   This is checked before the decision, so a stale approval cannot be read.
4. `CONFIG_APPROVAL_PENDING`: the decision is `pending`.
5. `CONFIG_APPROVAL_REJECTED`: the decision is `rejected`.
6. `CONFIG_APPROVAL_UNAUTHENTICATED`: the decision is `approved` and the approval is not
   authenticated.

### Approval trust model (required before any approval can succeed)

A reviewer's name, an organisation, a declaration and a link are **not** authentication.
Anyone who can edit the repository can write them. An approval may pass only when all of
the following hold, and each must be established by a mechanism outside the record's own
claims:

- **Independence.** The reviewer is not the author, and the disclosure is checked by a
  process the author cannot control.
- **Authentication.** The approval is signed by a key whose public half is pinned
  somewhere the approval cannot change in the same change, and the signature covers
  `reviewedCommit`, both fingerprints and the decision. The verifier is part of the
  codebase and has its own tests.
- **Binding.** The signed payload names the exact reviewed commit and the artefact
  fingerprints. The fingerprint check above already enforces the artefact binding at
  runtime.
- **Write path.** Changing the approval must require the same independent approval that
  it records, through branch protection and review rules that the author cannot bypass.

**Current state.** `SUPPORTED_AUTHENTICATION_METHODS` is empty. The validator therefore
refuses every `approved` record with `CONFIG_APPROVAL_UNAUTHENTICATED`, and a test pins
that list. This is a permanent refusal for this implementation, not a placeholder.
Adding a method requires a verifier, tests and an update to this section. It is not a
configuration change.

### Coverage that moved, and coverage that cannot be preserved

The eleven tests in `tests/evidence/trusted-authorization.test.ts` previously obtained a
genuine authorization result from the production reader. The gate removes that route. The
tests were kept, and each assertion was rewritten to run through `evaluateAnchorPolicy()`
over synthetic observations, or through the gate. The following was **not** preserved,
because it needs a genuine `TrustedAnchorVerification`, which cannot be produced without
production authority:

| Former assertion | Current treatment |
| ---------------- | ----------------- |
| Spread and structured-clone copies of a genuine result are not genuine | Preserved for policy results and copies. |
| Splicing a foreign proof into a genuine result is refused | Preserved as a refusal of a spliced policy result, and the foreign-observation mismatch is refused by policy directly. |
| Swapping one genuine seal for another is refused | **Not preserved.** Seals exist only in production. Replaced by a cross-binding check on two policy bindings. |
| A genuine result's nested observation is frozen after issuance | **Not preserved for seals.** The policy result and binding are frozen and do not alias input, which is tested. |
| `rebindTrustedResult()` re-derives a genuine binding | **Not preserved for genuine results.** Replaced by a check that policy results are refused. |
| End-to-end production success | **Not preserved.** Replaced by end-to-end policy success with `authority: "none"`. |
| Production refusal of a different-registry observation and an evidence-ID event mismatch | Preserved through the policy evaluator, with the evaluator's reason. |

The backend confirmation success-path tests (`tests-backend/evidence-anchor-confirmation.test.ts`)
also need a genuine result. They are now conditional on the gate through
`P1_APPROVAL_SKIP` in `tests-backend/helpers/trusted-verification.ts`. The skip reason is
derived from `resolveTrustedReaderConfig()`, not hard-coded. When an authenticated
approval is committed they run again, unchanged, through the production composition.
The non-finalized production test in `tests-backend/evidence-anchor-confirmation.test.ts`
is conditional in the same way. Finality ordering is still exercised at the reader level
through test readers in `tests/evidence/trusted-reader.test.ts` and
`tests/evidence/trusted-pipeline.test.ts`.

### Database coverage, measured against a disposable PostgreSQL

The confirmation SQL boundary (`ponte_anchor_confirm`, migration 018) is exercised by
`tests-backend/anchor-confirmation-boundary.test.ts` through the genuine
`ponte_anchor_confirmer` login. That suite includes a persistence success case: a
correct `submitted` row becomes `confirmed` with full metadata, cleared failure metadata,
and untouched artifact and evidence columns. Its inputs are supplied by the test. The
database cannot verify chain facts, so this case proves the **write boundary only**. It
does not prove that the facts came from a verified chain observation, and it is not
production confirmation authority.

The nine production-pipeline cases in `tests-backend/evidence-anchor-confirmation.test.ts`
(eight success paths and the non-finalized case) need a genuine `TrustedAnchorVerification`.
They are skipped by `P1_APPROVAL_SKIP` while the approval is pending. Against a
disposable PostgreSQL provisioned exactly as CI provisions it, they **passed at
`3ee4da9`** (831 pass, 0 fail, 2 skip) and are skipped on this branch (823 pass, 0 fail,
11 skipped leaf tests of 834; the companion case described below passes). Two further suite-level
skips are environmental and unrelated to P1. A companion case, "while the P1 approval is pending, production trusted authority
is refused", runs in their place and asserts `CONFIG_APPROVAL_PENDING` and a null operator
reader. The production success path is therefore **not covered end to end** until an
authenticated approval is committed. This is a stated limitation, not a passing result.

## 4b. Approval authentication design (proposed; not implemented)

This section is design only. No verifier exists, `SUPPORTED_AUTHENTICATION_METHODS`
remains empty, and the committed record remains `pending`. Nothing in this section opens a
path to production authority.

**Statement.** The reviewer signs a canonical JSON statement (the same sorted-key
canonicalization as the fingerprints) containing: `purpose`
(`ponte-registry-reader-authority`), `chainId` (421614), the registry address and runtime
hash, `reviewedCommit` (40 hex), `deploymentManifestSha256`, `buildIdentitySha256`,
`decision`, `reviewerKeyId`, `issuedAt`, `expiresAt` (at most 30 days later) and a unique
`approvalId`. Unknown fields are refused.

**Signature.** Ed25519, detached, over `"PONTE-P1-APPROVAL-V1\n" || SHA-256(canonical statement)`,
verified with `node:crypto` and no new dependency. The algorithm is fixed by the method
name `ed25519-detached-v1`. It is never read from the record, which prevents algorithm
confusion.

**Trust anchor.** A committed key registry, `contracts/ponte-reviewer-keys.json`, holds public
keys only: `keyId`, `algorithm`, `publicKey`, `reviewer`, `validFrom`, `validUntil`, `status`
(`active` or `revoked`) and `revokedAt`. The registry's SHA-256 is pinned in a code constant
that a separate code owner must review. Reviewer private keys are held offline, on a
hardware token, and never in the repository, CI or the sandbox.

**Rotation and revocation.** A new key is added with a `validFrom` date, and old keys
remain for audit with `validUntil`. A key id is never reused. A revoked key refuses every
approval with `issuedAt >= revokedAt`. A missing or unparseable `revokedAt` refuses.

**Replay and scope.** The signature covers both fingerprints, so an approval cannot be
moved to a different manifest or build identity. Reuse across commits with identical
artifacts is intended. Expiry bounds reuse in time. CI keeps an append-only log of
`approvalId` values and fails if an id is reused with different content. The runtime gate
cannot read that log, so this check lives in CI.

**Commit binding.** The runtime gate binds artifact hashes and never reads git. CI verifies
that `reviewedCommit` contains artifacts whose hashes match the record, and that
`reviewedCommit` is an ancestor of the commit that introduced the approval.

**Fail-closed refusals.** Each of these produces a distinct code: unknown method, unknown
key, algorithm mismatch, invalid signature, key revoked, key not yet valid or expired, time
outside `[issuedAt, expiresAt)`, clock unavailable, registry hash mismatch, unexpected
fields, and any verifier exception.

**Self-asserted fields.** Reviewer name, organisation, independence declaration and
approval link are display data only. They are never used for authorization.

**Limitations of this design.** A repository administrator who can merge code can change the
gate itself. The design moves that control behind a separately reviewed constant and a
separate signing key, but it does not remove the need for branch protection and code
ownership. GitHub review records are not cryptographic evidence, so they are corroboration
at most.

**Preconditions before any implementation.** An offline key ceremony. Branch protection
and code owners configured. Independent completion of the NOT VERIFIED items: explorer source
verification, block-timestamp check, and live RPC re-verification. Tests for each refusal
above, including a forged signature, a wrong key, a revoked key, an expired key, a replayed
approval with altered artifacts, a registry hash mismatch, and unknown fields.

## 5. Finality

Arbitrum exposes three block tags. This phase uses exactly one of them for
confirmation eligibility:

| Tag         | Meaning                | Sufficient? |
| ----------- | ---------------------- | ----------- |
| `latest`    | Soft confirmation (L2) | **No**      |
| `safe`      | Parent-chain safe head | **No**      |
| `finalized` | Parent-chain finalized | **Yes**     |

Reference: `https://developer.arbitrum.io/how-arbitrum-works/reference/finality-and-reorgs`

The reader queries `finalized` and requires `receiptBlockNumber <= finalizedBlockNumber`.
It records `level: "finalized"`, `finalizedBlockNumber`, `finalizedBlockHash`,
`receiptBlockNumber` and `receiptBlockHash` in the `FinalityEvidence` carried by the
seal, so a logged or persisted result can never be retroactively mistaken for a
weaker observation.

**No substitution is permitted.** A fixed L2 confirmation count is not equivalent to
parent-chain finality and is not accepted. The reader never queries `latest` or `safe`
for a bounded decision, and the test suite asserts that neither tag appears in the
issued call sequence.

### If finality is unavailable

If the endpoint errors on the `finalized` tag (the common case for providers without
Arbitrum support), returns malformed data, or returns `null`, the result is
`FINALITY_UNAVAILABLE` / `FINALITY_MALFORMED`. There is **no fallback** to `latest`,
`safe`, or a confirmation count. Evidence becomes ineligible, which is the intended
fail-closed behaviour.

---

## 6. Reorganisation handling

Two independent checks bracket the finality query:

1. **Before**: the receipt's `blockHash` and `blockNumber` must match the block
   fetched by number. A receipt referring to a block the node does not have is
   rejected.
2. **After**: the same block is re-read and its canonical hash must be **unchanged**.
   A hash change means the block was reorged out between the two reads
   (`RECEIPT_BLOCK_CHANGED_DURING_FINALITY_CHECK`), and a missing block is treated the
   same way.

This catches an inconsistent node that serves a stale receipt and a reorged block, and
it catches an RPC that answers differently to the same query inside one verification.

### Residual risk, stated honestly

**An exceptionally deep reorganisation that reverts an already-finalized Arbitrum
block is not prevented by this design, and cannot be.** "Finalized" substantially
reduces the probability of reversal; it does not make it mathematically impossible. A
parent-chain reorganisation deeper than the finality boundary would invalidate a
confirmation performed on a now-orphaned block, and this code would not detect it
after the fact because nothing re-checks persisted confirmations.

This is a monitoring and reconciliation problem, not something a single verification
can solve. Any future claim that a confirmed record is irreversible would be false.

---

## 7. Read-only transport

`rpc-read-only-transport.ts` is the only network client in the evidence path.

**Method allowlist** — six methods, with fixed arity:

```
eth_chainId                (0 args)
eth_getTransactionByHash   (1)
eth_getTransactionReceipt  (1)
eth_getBlockByNumber       (2)
eth_getCode                (2)
eth_call                   (2)
```

Everything else is rejected **locally, before a socket is opened**: `eth_sendTransaction`,
`eth_sendRawTransaction`, `eth_sign`, `personal_sign`, `eth_accounts`,
`wallet_switchEthereumChain`, `eth_estimateGas`, `debug_*`, `admin_*`, and unknown
methods. The rejection is by exact lookup in a frozen object, so `__proto__` and
`constructor` do not resolve to a handler.

**Envelope validation** — HTTP status, content type, JSON parse, `jsonrpc === "2.0"`,
`id` echo equality, absence of an `error` member, and presence of `result`. A mismatched
id is an error, never a silent accept.

**Other properties** — `redirect: "error"` so a 3xx cannot forward the request
elsewhere, `credentials: "omit"` so ambient cookies are never attached, and URL
validation that rejects non-HTTP(S) schemes and embedded credentials.

### The deadline covers the whole operation

An earlier revision cleared the `AbortController` timer once `fetch()` returned
headers, leaving body transfer and parsing unbounded. The timer now covers the wait for
headers and the transfer of the body, and is cleared only after the body has been
consumed. An endpoint that sends headers promptly and then stalls the body is timed out
(`RPC_TIMEOUT`). Tests cover: no headers at all, headers-then-stall, abort mid-body, and
valid responses after each failure.

**Correction (review pass 2).** This section previously claimed the deadline also
covered the `JSON.parse` call. It did not: `clearTimeout` ran in the `finally` block
before parsing began, so a body that arrived in time but parsed slowly was accepted
regardless of elapsed time. The claim was wrong and has been replaced by an
implementation that matches it. The transport now captures `deadlineAt` before the
request, re-checks it immediately before parsing and again immediately after, and
reports `RPC_TIMEOUT` if either check fails. A small body with a pathological payload
therefore cannot outlive its deadline.

Proving this needs care, because a body large enough to parse slowly would hit the size
cap first. The test therefore substitutes a slow `JSON.parse` for one call, keeping the
payload small and well-formed, so only elapsed time can reject it. A companion test
confirms the deadline is computed per call and does not leak into later ones. None of
this weakens the 2 MiB cap, which still rejects before and during body consumption.

### Response size is bounded

`MAX_RPC_RESPONSE_BYTES` is **2 MiB**. It is far above any legitimate response for the
six read methods — the largest is a contract's runtime bytecode, typically well under
30 KiB — and small enough to bound process memory.

The cap is enforced twice: from `Content-Length` when the endpoint declares an honest
one (rejected before a byte is buffered), and **while streaming** otherwise, so an
endpoint that omits or understates the length still cannot exhaust memory. Crossing the
limit cancels the reader and returns `RPC_RESPONSE_TOO_LARGE`. The body reader is
released on every path.

---

## 8. Trusted-reader construction and operational activation

> **Dated update, post-M-3 remediation.** The statements below that say
> `resolveEvidenceChainReader()` can construct the production reader describe the state
> before the P1 approval gate. With the committed approval record pending, that function
> returns `null`, `resolveTrustedReaderConfig()` returns `CONFIG_APPROVAL_PENDING`, and no
> production reader exists. See section 4a. Item 4 below is also superseded: the
> authorization tests run through the pure evaluator, and the backend success-path tests
> are conditional on the gate.

The original phase baseline had no Registry deployment manifest. That blocker
has changed: the committed Arbitrum Sepolia manifest and build identity are now
loaded and validated by `resolveTrustedReaderConfig()`. The resolver takes no
arguments; callers, request fields, environment variables and arbitrary file
paths cannot supply or override the Registry address, bytecode hash or trusted
RPC endpoint.

`resolveEvidenceChainReader()` can now construct the trusted read-only reader
from those committed records. Construction validates configuration only; it
does not issue an RPC request. A chain observation occurs only when
`readAnchorObservation()` is explicitly invoked.

That construction capability is not operational activation:

1. **Independent manifest review remains outstanding.** The Sepolia manifest
   has operator verification evidence, but independent review is not recorded.
2. **There is no application confirmation route or scheduled worker.** PR-E2
   adds a manual, single-shot CLI shell. It validates the pinned reader and
   dedicated confirmer database principal, then stops at a code-held PR-E3 gate.
3. **The CLI does not enumerate rows, call `readAnchorObservation()`, invoke
   `confirmVerifiedAnchor()`, or submit a transaction.** No application
   evidence has been anchored or confirmed.
4. **Trusted-authorization success-path tests remain skipped.** The committed
   manifest does not itself grant test authority; independent review and a
   safe, genuinely operator-pinned success-path test setup remain required.
   *(Superseded by the M-3 remediation, see section 4a: the evidence-suite
   authorization tests now run through the pure evaluator, and the backend
   success-path tests are conditional on the approval gate.)*

There is no environment variable, feature flag, CLI argument or test hook that
can override the committed configuration or open the PR-E3 gate. Test-scoped
readers remain separate from production-issued trusted readers.

Mock RPC servers and fixture helpers under `tests/` exercise the reader against
loopback endpoints; they do not contact the public RPC endpoint. The
test-scoped configuration issuer remains separate from the production resolver.

## 9. Historical local privilege baseline and current audit boundary

The following table records the **historical local development database
measurement from this phase**, before the later role-separation and audit
migrations. It is not a measurement of current hosted production identities;
production privilege parity remains an open prerequisite.

Measured, not assumed (local development database at that phase):

| Question                          | Answer                                                          |
| --------------------------------- | --------------------------------------------------------------- |
| Role used by the application      | `ponte` (from `DATABASE_URL`)                                   |
| Is that role a superuser?         | **Yes** — `rolsuper = true`                                     |
| Can it create roles?              | Yes — `rolcreaterole = true`                                    |
| Does it bypass RLS?               | Yes — `rolbypassrls = true`                                     |
| Does it own `evidence_outbox`?    | **Yes** — `tableowner = ponte`                                  |
| Does it own the database?         | Yes                                                             |
| Table privileges                  | `SELECT, INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES` |
| Row-level security                | Disabled (`relrowsecurity = false`)                             |
| Existing `SECURITY DEFINER` funcs | None                                                            |

**Historical consequence at that baseline:** the measured local application role
could directly set `submission_state = 'confirmed'` on any row and could
`TRUNCATE` the table. Do not treat this as the current provisioned application
role's privilege set: migration 018 added the dedicated confirmation function
and identity boundary, and migration 019 added the database-local audit trail.
Hosted production role/ownership parity still requires a separate authorised
inventory.

### What a fix would require — and what Phase 2C.4 (PR-C) implemented

Two mechanisms were identified, addressing different parts of the gap:

1. **Role separation.** A dedicated confirmation path that cannot be reached by the
   application's ordinary request identity, with column-level grants so a confirmer
   cannot rewrite evidence pointers.
2. **A narrowing `UPDATE` policy plus a write-audit table.** A trigger that records
   `current_user`, the statement and the row state at each transition would at least
   make a divergent write _detectable_, which the current schema cannot do at all.

**Mechanism 1 is implemented by Phase 2C.4 (PR-C), migration
`018_anchor_confirmation_boundary.sql`.** The measurements above remain the accurate
description of the pre-2C.4 environment; the consequence they state — "the application
role can directly set `submission_state = 'confirmed'`" — is closed for the
confirmation path by:

- `ponte_anchor_confirm(...)`, a `SECURITY DEFINER` function owned by the hardened
  NOLOGIN role `ponte_anchor_confirm`, with an exact pinned `search_path`, which
  performs the submitted → confirmed transition as the only write of that state. Its
  WHERE clause requires `submission_state = 'submitted'` and the persisted transaction
  hash, re-reads the persisted evidence binding (chain exactly 421614, public evidence
  id) inside the write, and refuses every deviation with a fixed `confirm_*` text and
  SQLSTATE `22023`. It never writes artifacts, `transaction_hash` or `updated_at`.
- `ponte_anchor_confirmer`, the only non-owner grantee of `EXECUTE`, holding **no**
  table privileges at all — no direct `UPDATE`, no `SELECT` on any column (protected
  or plain), no `SET ROLE` into any privileged role. The function owner's own
  privileges are exactly the column matrix the write needs:
  `evidence_outbox SELECT (id, evidence_record_id, submission_state,
  transaction_hash)` and `UPDATE (submission_state, confirmed_at,
  confirmed_block_number, confirmed_block_hash, attestor_address, last_failure_class,
  last_failure_at)`, plus `route_decision_evidence SELECT (id, public_evidence_id,
  chain_id)`. Note `transaction_hash` is deliberately **read-only** for the
  confirmation path — it is matched against the persisted value, never written.
- The application identity never invokes the write: the confirmation store resolves
  `PONTE_ANCHOR_CONFIRMATION_DATABASE_URL` (fail-closed; no `DATABASE_URL` fallback)
  with the confirmer principal pinned in the URL, and the ordinary path performs no
  confirmation at all.

**Deployment update — PR #61 / migration 019:** Mechanism 2 is now implemented.
Every committed INSERT, UPDATE and DELETE of `evidence_outbox` is captured in
`evidence_outbox_audit` by a SECURITY INVOKER trigger. It records
`session_user`, `current_user`, operation, row states and canonical digests;
direct inserts are blocked by the depth-plus-identity guard; privilege and
provisioning checks and PostgreSQL 16/18 CI coverage are present. This is a
row-mutation audit, not a statement-attempt log: permission-denied statements,
zero-row updates and TRUNCATE are not captured. A trusted owner or database
superuser remains outside the tamper-protection guarantee.

**The measurements above were taken in this phase against the local development
database.** The production privilege model was **unknown** then and is not changed by
this documentation section: establishing it still requires inspecting the actual hosted
role, ownership and grants. A local embedded Postgres created by
`scripts/local-postgres.ts` makes its user a superuser and owner by construction, so
the table above describes the local environment, not production. What Phase 2C.4 adds
is an enforced *write path* for confirmation itself: the credential designated for
confirmation work holds no table privileges at all and can reach the transition solely
through the bound function, and the application identity cannot invoke that function.
It does **not** make a direct table `UPDATE` impossible for an over-privileged
identity — that residual remains §11.3.

---

## 10. What this phase does not do

- No Registry deployment, activation, or interaction.
- No RPC request to any public endpoint, in code or in tests.
- No wallet, private key, signature or transaction.
- No USDG, transfer, or token integration.
- No KMS change and no plaintext fallback.
- No automatic outbox submitter.
- No change to financial calculation, Pix, routing, or settlement behaviour.
- No migration, schema change, or database role change.
- No claim that PONTE is on-chain integrated or deployed.

---

## 11. Residual limitations

1. **The endpoint is trusted.** Not a light client; no inclusion or commitment proofs.
2. **No reorg monitoring after confirmation.** A deep finalized reorganisation would
   invalidate a confirmation silently.
3. **The audit trail is not tamper-proof** (§9). Migration 019 records committed
   outbox mutations and blocks untrusted direct/alternative-path audit insertion,
   but a trusted owner or database superuser can alter or bypass database-local
   protections. Permission-denied statements and TRUNCATE are not row-trigger-
   captured. Hosted-role parity still requires an authorised production inventory.
4. **The runtime re-implements manifest assertions** rather than importing the canonical
   validator (§4), kept honest by a 25-case cross-check matrix but still a second
   implementation that must be maintained in step.
5. **The authorization closure is a module-privacy property**, not a process boundary.
   It prevents any _module_ in this codebase from minting authority, which is what the
   review asked for. It does not defend against arbitrary code execution inside the
   server process — a compromised dependency could still reach module internals.
6. **No operational confirmation reader/worker.** The trusted reader can now be
   constructed from the committed Sepolia manifest, but no application route or
   worker performs chain reads or confirmation. PR-E2 adds a dormant CLI that
   stops at the code-held PR-E3 gate; independent manifest review remains
   outstanding.
7. **`registryIdentity` is derived by the reader**, but the reader itself is only as
   trustworthy as its endpoint and its pinned manifest.
8. **No key rotation story** for a future manifest update: rotating the pinned bytecode
   hash requires a reviewed artefact and a code change.
9. **The authorization success path is untested** (§3). `issueSeal()`,
   `issueTrustedVerification()`, the successful `rebindTrustedResult()` and successful
   `confirmVerifiedAnchor()` have no executed coverage — 8 evidence skips
   (`SEAL_BLOCKED`) and 8 backend skips (`NEEDS_OPERATOR_READER`). Passing tests do not
   demonstrate that these paths work. The `ponte_anchor_confirm` SQL function itself
   now has executed coverage (`anchor-confirmation-boundary.test.ts`), but that is a
   different subject: it proves the database boundary, not the application-side success
   path of `confirmVerifiedAnchor()`.
