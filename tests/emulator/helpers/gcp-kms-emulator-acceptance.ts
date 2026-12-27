// Shared acceptance suite for the test-only GCP KMS emulator transport and
// provider. TEST ONLY.
//
// The same suite runs twice: once against the deterministic in-process REST
// fixture (`gcp-kms-emulator-rest-fixture.ts`) and once against the pinned
// Blackwell emulator container in the isolated CI job. It proves the
// emulator-backed wrap/unwrap contract — never genuine Cloud KMS behavior —
// and it proves the production adapter rejects emulator provenance and
// ciphertext.
import assert from "node:assert/strict";
import test, { before } from "node:test";
import { randomBytes } from "node:crypto";
import {
  ARBITRUM_SEPOLIA_CHAIN_ID,
  EVIDENCE_SCHEMA_VERSION,
} from "../../../src/server/evidence/commitment";
import {
  buildCanonicalPrivateEvidenceAad,
  buildKmsWrappingContext,
} from "../../../src/server/evidence/aad";
import { EvidenceCandidatePreparationError } from "../../../src/server/evidence/errors";
import {
  decryptEvidenceEnvelope,
  encryptEvidenceEnvelope,
  EvidenceEnvelopeAuthenticationError,
} from "../../../src/server/evidence/envelope";
import {
  crc32c,
  GcpKmsDekProvider,
  type GcpKmsClient,
  type GcpKmsDecryptRequest,
  type GcpKmsDecryptResponse,
  type GcpKmsEncryptRequest,
  type GcpKmsEncryptResponse,
} from "../../../src/server/evidence/gcp-kms-provider";
import type { ApprovedKmsKeyVersions } from "../../../src/server/evidence/approved-kms-key-versions";
import {
  assertDekWrappingMetadata,
  DekProviderContractError,
  KMS_PROVIDER,
  WRAPPED_DEK_ALGORITHM,
  WRAPPED_DEK_FORMAT,
  type DekUnwrappingInput,
  type DekWrappingMetadata,
} from "../../../src/server/evidence/kms";
import {
  GCP_KMS_EMULATOR_DEK_CIPHERTEXT_BYTES,
  GCP_KMS_EMULATOR_RAW_CIPHERTEXT_OVERHEAD,
  GCP_KMS_EMULATOR_TEST_ALGORITHM,
  GCP_KMS_EMULATOR_TEST_FORMAT,
  GCP_KMS_EMULATOR_TEST_LOCATION,
  GCP_KMS_EMULATOR_TEST_PROJECT,
  GCP_KMS_EMULATOR_TEST_PROVIDER,
  GcpKmsEmulatorRestTransport,
  GcpKmsEmulatorTestError,
} from "./gcp-kms-emulator-transport";
import {
  GcpKmsEmulatorTestDekProvider,
  type GcpKmsEmulatorTestApprovedVersions,
  type GcpKmsEmulatorTestMetadata,
  type GcpKmsEmulatorTestUnwrappingInput,
  type GcpKmsEmulatorTestWrappingContext,
} from "./gcp-kms-emulator-test-provider";

const PRODUCTION_CRYPTO_KEY_REFERENCE =
  "projects/ponte-kms-12345/locations/africa-south1/keyRings/ponte-evidence/cryptoKeys/route-evidence";
const PRODUCTION_CRYPTO_KEY_VERSION = `${PRODUCTION_CRYPTO_KEY_REFERENCE}/cryptoKeyVersions/7`;

const DEK_BYTES = 32;

function isEmulatorProviderFailure(error: unknown): boolean {
  return (
    error instanceof GcpKmsEmulatorTestError &&
    error.code === "PROVIDER_FAILURE"
  );
}

function isProviderFailure(error: unknown): boolean {
  return (
    error instanceof EvidenceCandidatePreparationError &&
    error.code === "PROVIDER_FAILURE"
  );
}

function isEmulatorTestError(error: unknown, code: string): boolean {
  return error instanceof GcpKmsEmulatorTestError && error.code === code;
}

/**
 * Byte comparison for key material. Node's assert.deepEqual prints both
 * buffers on failure, which would write DEK bytes into CI logs. These helpers
 * report only the outcome, never the contents.
 */
function assertSameBytes(
  actual: Uint8Array,
  expected: Uint8Array,
  message: string,
): void {
  if (
    actual.length !== expected.length ||
    !Buffer.from(actual).equals(Buffer.from(expected))
  ) {
    throw new assert.AssertionError({ message });
  }
}

function assertDifferentBytes(
  actual: Uint8Array,
  expected: Uint8Array,
  message: string,
): void {
  if (
    actual.length === expected.length &&
    Buffer.from(actual).equals(Buffer.from(expected))
  ) {
    throw new assert.AssertionError({ message });
  }
}

/** Records every request the provider sends, for protocol assertions. */
class RecordingEmulatorClient implements GcpKmsClient {
  readonly encryptRequests: GcpKmsEncryptRequest[] = [];
  readonly decryptRequests: GcpKmsDecryptRequest[] = [];

  constructor(private readonly inner: GcpKmsClient) {}

  async encrypt(
    request: GcpKmsEncryptRequest,
  ): Promise<readonly [GcpKmsEncryptResponse]> {
    // Copy plaintext at call time: the provider zeroes its DEK buffers after use.
    this.encryptRequests.push({
      ...request,
      plaintext: Buffer.from(request.plaintext),
    });
    return this.inner.encrypt(request);
  }

  async decrypt(
    request: GcpKmsDecryptRequest,
  ): Promise<readonly [GcpKmsDecryptResponse]> {
    this.decryptRequests.push({
      ...request,
      ciphertext: Buffer.from(request.ciphertext),
    });
    return this.inner.decrypt(request);
  }
}

/** Production adapter mock that must never be reached by emulator metadata. */
class ProductionRejectionClient implements GcpKmsClient {
  readonly encryptRequests: GcpKmsEncryptRequest[] = [];
  readonly decryptRequests: GcpKmsDecryptRequest[] = [];

  async encrypt(
    request: GcpKmsEncryptRequest,
  ): Promise<readonly [GcpKmsEncryptResponse]> {
    this.encryptRequests.push(request);
    throw new Error("production client must not be reached");
  }

  async decrypt(
    request: GcpKmsDecryptRequest,
  ): Promise<readonly [GcpKmsDecryptResponse]> {
    this.decryptRequests.push(request);
    throw new Error("production client must not be reached");
  }
}

/**
 * A real 96-byte canonical wrapping context built from the frozen canonical
 * AAD v1 contract, exactly as production constructs it.
 */
function testWrappingContext(): GcpKmsEmulatorTestWrappingContext {
  const canonicalAad = buildCanonicalPrivateEvidenceAad({
    aadVersion: 1,
    evidenceRecordId: "11111111-1111-4111-8111-111111111111",
    businessId: "22222222-2222-4222-8222-222222222222",
    invoiceId: "33333333-3333-4333-8333-333333333333",
    quoteId: "44444444-4444-4444-8444-444444444444",
    publicEvidenceId: `0x${"ab".repeat(32)}`,
    evidenceSchemaVersion: EVIDENCE_SCHEMA_VERSION,
    chainId: ARBITRUM_SEPOLIA_CHAIN_ID,
    registryAddress: "0x1111111111111111111111111111111111111111",
  });
  return { canonicalContext: buildKmsWrappingContext(canonicalAad) };
}

function approvedVersions(
  cryptoKeyReference: string,
  currentWriteVersion: string,
  approvedHistoricalVersions: readonly string[] = [],
): GcpKmsEmulatorTestApprovedVersions {
  return Object.freeze({
    cryptoKeyReference,
    currentWriteVersion,
    approvedHistoricalVersions: Object.freeze([...approvedHistoricalVersions]),
  });
}

function productionApprovedVersions(): ApprovedKmsKeyVersions {
  return {
    cryptoKeyReference: PRODUCTION_CRYPTO_KEY_REFERENCE,
    currentWriteVersion: PRODUCTION_CRYPTO_KEY_VERSION,
    approvedHistoricalVersions: [],
  };
}

/** Builds the exact seven-field unwrapping input the test provider validates. */
function unwrappingInput(
  metadata: GcpKmsEmulatorTestMetadata & { readonly wrappedDek: Buffer },
  canonicalContext: Buffer,
): GcpKmsEmulatorTestUnwrappingInput {
  return {
    kmsProvider: metadata.kmsProvider,
    kmsKeyReference: metadata.kmsKeyReference,
    kmsKeyVersion: metadata.kmsKeyVersion,
    wrappedDekAlgorithm: metadata.wrappedDekAlgorithm,
    wrappedDekFormat: metadata.wrappedDekFormat,
    wrappedDek: metadata.wrappedDek,
    canonicalContext,
  };
}

function productionUnwrappingInput(
  overrides: Record<string, unknown> = {},
): DekUnwrappingInput {
  return {
    kmsProvider: KMS_PROVIDER.GCP_CLOUD_KMS,
    kmsKeyReference: PRODUCTION_CRYPTO_KEY_REFERENCE,
    kmsKeyVersion: PRODUCTION_CRYPTO_KEY_VERSION,
    wrappedDekAlgorithm: WRAPPED_DEK_ALGORITHM.GOOGLE_SYMMETRIC_ENCRYPTION,
    wrappedDekFormat: WRAPPED_DEK_FORMAT.GCP_KMS_ENCRYPT_CIPHERTEXT_V1,
    wrappedDek: Buffer.alloc(60, 0x11),
    canonicalContext: Buffer.alloc(96, 0x22),
    ...overrides,
  } as DekUnwrappingInput;
}

export interface GcpKmsEmulatorAcceptanceOptions {
  /** Connects to a started endpoint; called once, in the suite's before hook. */
  readonly connect: () => Promise<GcpKmsEmulatorRestTransport>;
  readonly label: string;
  /**
   * Optional test-controlled response-integrity faults. Only the deterministic
   * fixture can inject them; the pinned emulator container is always healthy.
   */
  readonly faults?: {
    encryptResponseCrc: boolean;
    decryptResponseCrc: boolean;
  };
}

/**
 * Registers the Phase 1 emulator acceptance tests against one transport. The
 * setup creates an isolated key ring, one CryptoKey with two versions, and
 * the scenarios rotate the primary between them.
 */
export function runGcpKmsEmulatorAcceptanceSuite(
  options: GcpKmsEmulatorAcceptanceOptions,
): void {
  const { label, faults } = options;
  const canonicalContext = testWrappingContext().canonicalContext;
  assert.equal(canonicalContext.length, 96);

  let transport!: GcpKmsEmulatorRestTransport;
  let parent = "";
  let versionOne = "";
  let versionTwo = "";

  // Setup runs once, before any scenario, against an ephemeral key ring.
  before(async () => {
    transport = await options.connect();
    const keyRingId = `ponte-emu-${randomBytes(6).toString("hex")}`;
    const location = `projects/${GCP_KMS_EMULATOR_TEST_PROJECT}/locations/${GCP_KMS_EMULATOR_TEST_LOCATION}`;
    const keyRing = `${location}/keyRings/${keyRingId}`;
    await transport.createKeyRing(location, keyRingId);
    const cryptoKey = await transport.createCryptoKey(
      keyRing,
      "route-evidence",
    );
    parent = cryptoKey.name;
    versionOne = cryptoKey.primary.name;
    versionTwo = (await transport.createCryptoKeyVersion(parent)).name;
    assert.ok(versionOne.endsWith("/cryptoKeyVersions/1"));
    assert.ok(versionTwo.endsWith("/cryptoKeyVersions/2"));
  });

  const setPrimary = async (version: string): Promise<void> => {
    const versionId = version.slice(version.lastIndexOf("/") + 1);
    await transport.updateCryptoKeyPrimaryVersion(parent, versionId);
  };

  test(`${label}: emulator AES-256-GCM wrap and unwrap round trip`, async () => {
    await setPrimary(versionOne);
    const client = new RecordingEmulatorClient(transport);
    const provider = new GcpKmsEmulatorTestDekProvider({
      approvedVersions: approvedVersions(parent, versionOne),
      client,
    });
    const created = await provider.createAndWrapDek({ canonicalContext });
    try {
      assert.equal(created.plaintextDek.length, DEK_BYTES);
      assertDifferentBytes(
        created.plaintextDek,
        Buffer.alloc(DEK_BYTES),
        "DEK must not be all zero bytes",
      );
      assert.equal(
        created.wrappedDek.length,
        GCP_KMS_EMULATOR_DEK_CIPHERTEXT_BYTES,
      );
      assert.equal(
        created.wrappedDek.length - created.plaintextDek.length,
        GCP_KMS_EMULATOR_RAW_CIPHERTEXT_OVERHEAD,
      );
      assert.equal(created.kmsProvider, GCP_KMS_EMULATOR_TEST_PROVIDER);
      assert.notEqual(created.kmsProvider, KMS_PROVIDER.GCP_CLOUD_KMS);
      assert.equal(created.kmsKeyReference, parent);
      assert.equal(created.kmsKeyVersion, versionOne);
      assert.equal(
        created.wrappedDekAlgorithm,
        GCP_KMS_EMULATOR_TEST_ALGORITHM,
      );
      assert.equal(created.wrappedDekFormat, GCP_KMS_EMULATOR_TEST_FORMAT);
      assert.notEqual(
        created.wrappedDekFormat,
        WRAPPED_DEK_FORMAT.GCP_KMS_ENCRYPT_CIPHERTEXT_V1,
      );

      const recovered = await provider.unwrapDek(
        unwrappingInput(created, canonicalContext),
      );
      try {
        assertSameBytes(
          recovered,
          created.plaintextDek,
          "recovered DEK does not match the wrapped DEK",
        );
      } finally {
        recovered.fill(0);
      }

      // The emulator-wrapped DEK is a usable AES-256-GCM content key.
      const plaintext = Buffer.from("private emulator-backed evidence", "utf8");
      const envelope = encryptEvidenceEnvelope({
        plaintext,
        dek: created.plaintextDek,
        canonicalAad: canonicalContext,
      });
      assertSameBytes(
        decryptEvidenceEnvelope({
          ...envelope,
          dek: created.plaintextDek,
          canonicalAad: canonicalContext,
        }),
        plaintext,
        "envelope plaintext does not round-trip",
      );
      assert.throws(
        () =>
          decryptEvidenceEnvelope({
            ...envelope,
            dek: created.plaintextDek,
            canonicalAad: Buffer.alloc(96, 0x7f),
          }),
        EvidenceEnvelopeAuthenticationError,
      );
    } finally {
      created.plaintextDek.fill(0);
      created.wrappedDek.fill(0);
    }
  });

  test(`${label}: emulator wrap authenticates the exact 96-byte wrapping context`, async () => {
    await setPrimary(versionOne);
    const client = new RecordingEmulatorClient(transport);
    const provider = new GcpKmsEmulatorTestDekProvider({
      approvedVersions: approvedVersions(parent, versionOne),
      client,
    });
    const created = await provider.createAndWrapDek({ canonicalContext });
    try {
      assert.equal(client.encryptRequests.length, 1);
      const request = client.encryptRequests[0];
      assert.equal(request.name, versionOne);
      assert.strictEqual(request.additionalAuthenticatedData, canonicalContext);
      assert.equal(request.additionalAuthenticatedData.length, 96);
      assert.equal(request.plaintext.length, DEK_BYTES);
      assert.equal(request.plaintextCrc32c.value, crc32c(request.plaintext));
      assert.equal(
        request.additionalAuthenticatedDataCrc32c.value,
        crc32c(canonicalContext),
      );
      // A context of the wrong length is rejected before any emulator request.
      await assert.rejects(
        provider.createAndWrapDek({
          canonicalContext: Buffer.alloc(95, 0x33),
        }),
        isEmulatorProviderFailure,
      );
      assert.equal(client.encryptRequests.length, 1);
    } finally {
      created.plaintextDek.fill(0);
      created.wrappedDek.fill(0);
    }
  });

  test(`${label}: emulator rejects modified authenticated data`, async () => {
    await setPrimary(versionOne);
    const client = new RecordingEmulatorClient(transport);
    const provider = new GcpKmsEmulatorTestDekProvider({
      approvedVersions: approvedVersions(parent, versionOne),
      client,
    });
    const created = await provider.createAndWrapDek({ canonicalContext });
    try {
      const modified = Buffer.from(canonicalContext);
      modified[0] = modified[0] ^ 0xff;
      assert.equal(modified.length, 96);
      await assert.rejects(
        provider.unwrapDek(unwrappingInput(created, modified)),
        isEmulatorProviderFailure,
      );
      assert.equal(client.decryptRequests.length, 1);
      assert.equal(client.encryptRequests.length, 1);
    } finally {
      created.plaintextDek.fill(0);
      created.wrappedDek.fill(0);
    }
  });

  test(`${label}: emulator enforces CRC32C request integrity`, async () => {
    await setPrimary(versionOne);
    const plaintext = randomBytes(DEK_BYTES);
    const badPlaintextRequest: GcpKmsEncryptRequest = {
      name: versionOne,
      plaintext,
      additionalAuthenticatedData: canonicalContext,
      plaintextCrc32c: { value: (crc32c(plaintext) ^ 1) >>> 0 },
      additionalAuthenticatedDataCrc32c: { value: crc32c(canonicalContext) },
    };
    await assert.rejects(
      transport.encrypt(badPlaintextRequest),
      (error: unknown) => isEmulatorTestError(error, "EMULATOR_REQUEST_FAILED"),
    );

    const ciphertext = randomBytes(GCP_KMS_EMULATOR_DEK_CIPHERTEXT_BYTES);
    const badCiphertextRequest: GcpKmsDecryptRequest = {
      name: parent,
      ciphertext,
      additionalAuthenticatedData: canonicalContext,
      ciphertextCrc32c: { value: (crc32c(ciphertext) ^ 1) >>> 0 },
      additionalAuthenticatedDataCrc32c: { value: crc32c(canonicalContext) },
    };
    await assert.rejects(
      transport.decrypt(badCiphertextRequest),
      (error: unknown) => isEmulatorTestError(error, "EMULATOR_REQUEST_FAILED"),
    );
    plaintext.fill(0);
    ciphertext.fill(0);
  });

  if (faults) {
    test(`${label}: emulator enforces CRC32C response integrity`, async () => {
      await setPrimary(versionOne);
      const provider = new GcpKmsEmulatorTestDekProvider({
        approvedVersions: approvedVersions(parent, versionOne),
        client: transport,
      });
      const created = await provider.createAndWrapDek({ canonicalContext });
      try {
        // A corrupted Encrypt response checksum must fail closed.
        const plaintext = randomBytes(DEK_BYTES);
        faults.encryptResponseCrc = true;
        try {
          await assert.rejects(
            transport.encrypt({
              name: versionOne,
              plaintext,
              additionalAuthenticatedData: canonicalContext,
              plaintextCrc32c: { value: crc32c(plaintext) },
              additionalAuthenticatedDataCrc32c: {
                value: crc32c(canonicalContext),
              },
            }),
            (error: unknown) =>
              isEmulatorTestError(error, "EMULATOR_RESPONSE_INVALID"),
          );
        } finally {
          faults.encryptResponseCrc = false;
          plaintext.fill(0);
        }

        // A corrupted Decrypt response checksum must fail closed.
        faults.decryptResponseCrc = true;
        try {
          await assert.rejects(
            provider.unwrapDek(unwrappingInput(created, canonicalContext)),
            isEmulatorProviderFailure,
          );
        } finally {
          faults.decryptResponseCrc = false;
        }
      } finally {
        created.plaintextDek.fill(0);
        created.wrappedDek.fill(0);
      }
    });
  }

  test(`${label}: test transport maps an exact version to the parent primary`, async () => {
    await setPrimary(versionTwo);
    const client = new RecordingEmulatorClient(transport);

    // The transport refuses to send a non-primary version to the emulator's
    // primary-version Encrypt, even though the emulator would accept the key.
    const plaintext = randomBytes(DEK_BYTES);
    await assert.rejects(
      transport.encrypt({
        name: versionOne,
        plaintext,
        additionalAuthenticatedData: canonicalContext,
        plaintextCrc32c: { value: crc32c(plaintext) },
        additionalAuthenticatedDataCrc32c: { value: crc32c(canonicalContext) },
      }),
      (error: unknown) => isEmulatorTestError(error, "VERSION_NOT_PRIMARY"),
    );

    // A stale write version fails closed at the provider boundary.
    const stale = new GcpKmsEmulatorTestDekProvider({
      approvedVersions: approvedVersions(parent, versionOne),
      client,
    });
    await assert.rejects(
      stale.createAndWrapDek({ canonicalContext }),
      isEmulatorProviderFailure,
    );
    // The stale attempt reached the transport once and was refused there.
    assert.equal(client.encryptRequests.length, 1);
    assert.equal(client.encryptRequests[0].name, versionOne);

    const provider = new GcpKmsEmulatorTestDekProvider({
      approvedVersions: approvedVersions(parent, versionTwo),
      client,
    });
    const created = await provider.createAndWrapDek({ canonicalContext });
    try {
      assert.equal(client.encryptRequests.length, 2);
      assert.equal(client.encryptRequests[1].name, versionTwo);
      assert.equal(created.kmsKeyVersion, versionTwo);
    } finally {
      created.plaintextDek.fill(0);
      created.wrappedDek.fill(0);
    }
    plaintext.fill(0);
  });

  test(`${label}: emulator decrypts a historical version after rotation`, async () => {
    await setPrimary(versionOne);
    const wrapped = await new GcpKmsEmulatorTestDekProvider({
      approvedVersions: approvedVersions(parent, versionOne),
      client: transport,
    }).createAndWrapDek({ canonicalContext });
    try {
      await setPrimary(versionTwo);
      const historical = new GcpKmsEmulatorTestDekProvider({
        approvedVersions: approvedVersions(parent, versionTwo, [versionOne]),
        client: transport,
      });
      const recovered = await historical.unwrapDek(
        unwrappingInput(wrapped, canonicalContext),
      );
      try {
        assertSameBytes(
          recovered,
          wrapped.plaintextDek,
          "recovered DEK does not match the wrapped DEK",
        );
      } finally {
        recovered.fill(0);
      }
    } finally {
      wrapped.plaintextDek.fill(0);
      wrapped.wrappedDek.fill(0);
    }
  });

  test(`${label}: emulator rotates the primary and keeps both versions decryptable`, async () => {
    await setPrimary(versionOne);
    const first = await new GcpKmsEmulatorTestDekProvider({
      approvedVersions: approvedVersions(parent, versionOne),
      client: transport,
    }).createAndWrapDek({ canonicalContext });
    try {
      await setPrimary(versionTwo);
      const second = await new GcpKmsEmulatorTestDekProvider({
        approvedVersions: approvedVersions(parent, versionTwo, [versionOne]),
        client: transport,
      }).createAndWrapDek({ canonicalContext });
      try {
        assertDifferentBytes(
          first.plaintextDek,
          second.plaintextDek,
          "rotated DEKs must differ",
        );
        assert.equal(first.kmsKeyVersion, versionOne);
        assert.equal(second.kmsKeyVersion, versionTwo);

        const rotated = new GcpKmsEmulatorTestDekProvider({
          approvedVersions: approvedVersions(parent, versionTwo, [versionOne]),
          client: transport,
        });
        const recoveredFirst = await rotated.unwrapDek(
          unwrappingInput(first, canonicalContext),
        );
        const recoveredSecond = await rotated.unwrapDek(
          unwrappingInput(second, canonicalContext),
        );
        try {
          assertSameBytes(
            recoveredFirst,
            first.plaintextDek,
            "recovered DEK does not match the wrapped DEK",
          );
          assertSameBytes(
            recoveredSecond,
            second.plaintextDek,
            "recovered DEK does not match the wrapped DEK",
          );
        } finally {
          recoveredFirst.fill(0);
          recoveredSecond.fill(0);
        }
      } finally {
        second.plaintextDek.fill(0);
        second.wrappedDek.fill(0);
      }
    } finally {
      first.plaintextDek.fill(0);
      first.wrappedDek.fill(0);
    }
  });

  test(`${label}: emulator provider rejects provider and ciphertext-format mismatch`, async () => {
    await setPrimary(versionOne);
    const client = new RecordingEmulatorClient(transport);
    const provider = new GcpKmsEmulatorTestDekProvider({
      approvedVersions: approvedVersions(parent, versionOne),
      client,
    });
    const created = await provider.createAndWrapDek({ canonicalContext });
    try {
      // The shared metadata validator has no emulator tuple.
      assert.throws(
        () =>
          assertDekWrappingMetadata(created as unknown as DekWrappingMetadata),
        DekProviderContractError,
      );
      // Deliberately outside the shared production tuple set: the cast is
      // the test asserting the rejection, not a claim the tuple is supported.
      assert.throws(
        () =>
          assertDekWrappingMetadata({
            kmsProvider: GCP_KMS_EMULATOR_TEST_PROVIDER,
            kmsKeyReference: parent,
            kmsKeyVersion: versionOne,
            wrappedDekAlgorithm: GCP_KMS_EMULATOR_TEST_ALGORITHM,
            wrappedDekFormat: GCP_KMS_EMULATOR_TEST_FORMAT,
          } as unknown as DekWrappingMetadata),
        DekProviderContractError,
      );

      const mismatches: readonly Record<string, unknown>[] = [
        { kmsProvider: KMS_PROVIDER.GCP_CLOUD_KMS },
        { kmsProvider: KMS_PROVIDER.LOCAL_TEST_ONLY },
        {
          wrappedDekAlgorithm:
            WRAPPED_DEK_ALGORITHM.GOOGLE_SYMMETRIC_ENCRYPTION,
        },
        {
          wrappedDekFormat: WRAPPED_DEK_FORMAT.GCP_KMS_ENCRYPT_CIPHERTEXT_V1,
        },
        { kmsKeyReference: PRODUCTION_CRYPTO_KEY_REFERENCE },
        { kmsKeyVersion: `${parent}/cryptoKeyVersions/99` },
      ];
      for (const mismatch of mismatches) {
        await assert.rejects(
          provider.unwrapDek({
            ...unwrappingInput(created, canonicalContext),
            ...mismatch,
          }),
          isEmulatorProviderFailure,
        );
      }
      assert.equal(client.decryptRequests.length, 0);
      assert.equal(client.encryptRequests.length, 1);
    } finally {
      created.plaintextDek.fill(0);
      created.wrappedDek.fill(0);
    }
  });

  test(`${label}: emulator rewrap preserves the exact DEK under the new primary`, async () => {
    await setPrimary(versionOne);
    const wrapped = await new GcpKmsEmulatorTestDekProvider({
      approvedVersions: approvedVersions(parent, versionOne),
      client: transport,
    }).createAndWrapDek({ canonicalContext });
    try {
      await setPrimary(versionTwo);
      const client = new RecordingEmulatorClient(transport);
      const rewrapper = new GcpKmsEmulatorTestDekProvider({
        approvedVersions: approvedVersions(parent, versionTwo, [versionOne]),
        client,
      });
      const rewrapped = await rewrapper.rewrapDek(
        unwrappingInput(wrapped, canonicalContext),
      );
      try {
        assert.equal(client.decryptRequests.length, 1);
        assert.equal(client.decryptRequests[0].name, parent);
        assert.equal(client.encryptRequests.length, 1);
        assert.equal(client.encryptRequests[0].name, versionTwo);
        // Same-DEK rewrap: the exact recovered DEK is re-encrypted.
        assertSameBytes(
          client.encryptRequests[0].plaintext,
          wrapped.plaintextDek,
          "recovered DEK does not match the wrapped DEK",
        );
        assert.equal(rewrapped.kmsKeyVersion, versionTwo);
        assert.equal(rewrapped.kmsProvider, GCP_KMS_EMULATOR_TEST_PROVIDER);
        assert.equal(rewrapped.wrappedDekFormat, GCP_KMS_EMULATOR_TEST_FORMAT);

        const recovered = await rewrapper.unwrapDek(
          unwrappingInput(rewrapped, canonicalContext),
        );
        try {
          assertSameBytes(
            recovered,
            wrapped.plaintextDek,
            "recovered DEK does not match the wrapped DEK",
          );
        } finally {
          recovered.fill(0);
        }
      } finally {
        rewrapped.wrappedDek.fill(0);
      }
    } finally {
      wrapped.plaintextDek.fill(0);
      wrapped.wrappedDek.fill(0);
    }
  });

  test(`${label}: production adapter rejects emulator ciphertext and metadata`, async () => {
    const client = new ProductionRejectionClient();
    const production = new GcpKmsDekProvider({
      approvedVersions: productionApprovedVersions(),
      client,
    });

    // Emulator provenance with emulator resources.
    await assert.rejects(
      production.unwrapDek(
        productionUnwrappingInput({
          kmsProvider: GCP_KMS_EMULATOR_TEST_PROVIDER,
          wrappedDekAlgorithm: GCP_KMS_EMULATOR_TEST_ALGORITHM,
          wrappedDekFormat: GCP_KMS_EMULATOR_TEST_FORMAT,
          kmsKeyReference: parent,
          kmsKeyVersion: versionOne,
        }),
      ),
      isProviderFailure,
    );

    // Emulator provenance using otherwise production-shaped resources.
    await assert.rejects(
      production.unwrapDek(
        productionUnwrappingInput({
          kmsProvider: GCP_KMS_EMULATOR_TEST_PROVIDER,
          wrappedDekAlgorithm: GCP_KMS_EMULATOR_TEST_ALGORITHM,
          wrappedDekFormat: GCP_KMS_EMULATOR_TEST_FORMAT,
        }),
      ),
      isProviderFailure,
    );

    // Genuine provider provenance with the emulator format must still fail.
    await assert.rejects(
      production.unwrapDek(
        productionUnwrappingInput({
          wrappedDekFormat: GCP_KMS_EMULATOR_TEST_FORMAT,
        }),
      ),
      isProviderFailure,
    );

    assert.equal(client.encryptRequests.length, 0);
    assert.equal(client.decryptRequests.length, 0);
  });

  test(`${label}: emulator metadata is not genuine GCP KMS metadata`, async () => {
    await setPrimary(versionOne);
    const created = await new GcpKmsEmulatorTestDekProvider({
      approvedVersions: approvedVersions(parent, versionOne),
      client: transport,
    }).createAndWrapDek({ canonicalContext });
    try {
      assert.equal(created.kmsProvider, "gcp-kms-emulator-test");
      assert.equal(
        (created.kmsProvider as string) === KMS_PROVIDER.GCP_CLOUD_KMS,
        false,
      );
      assert.equal(created.wrappedDekFormat, "gcp-kms-emulator-raw-aes-gcm-v1");
      assert.equal(
        (created.wrappedDekFormat as string) ===
          WRAPPED_DEK_FORMAT.GCP_KMS_ENCRYPT_CIPHERTEXT_V1,
        false,
      );
    } finally {
      created.plaintextDek.fill(0);
      created.wrappedDek.fill(0);
    }
  });
}
