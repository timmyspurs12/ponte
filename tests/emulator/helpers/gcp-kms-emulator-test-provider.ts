// Isolated test-only DEK provider for Blackwell GCP KMS emulator v0.12.0.
//
// This is NOT the production GcpKmsDekProvider. It has its own provenance,
// algorithm, and raw-ciphertext format so emulator output can never be
// mistaken for genuine Cloud KMS metadata by the surrounding application.
import "server-only";

import { randomBytes } from "node:crypto";
import {
  crc32c,
  type GcpKmsClient,
  type GcpKmsDecryptRequest,
  type GcpKmsEncryptRequest,
} from "../../../src/server/evidence/gcp-kms-provider";
import {
  assertGcpKmsEmulatorTestRuntime,
  GCP_KMS_EMULATOR_DEK_CIPHERTEXT_BYTES,
  GCP_KMS_EMULATOR_TEST_ALGORITHM,
  GCP_KMS_EMULATOR_TEST_FORMAT,
  GCP_KMS_EMULATOR_TEST_PROJECT,
  GCP_KMS_EMULATOR_TEST_PROVIDER,
  GcpKmsEmulatorTestError,
  parseEmulatorCryptoKey,
  parseEmulatorCryptoKeyVersion,
  validateEmulatorDecryptResponse,
  validateEmulatorEncryptResponse,
} from "./gcp-kms-emulator-transport";

const DEK_BYTES = 32;
const WRAPPING_CONTEXT_BYTES = 96;

export interface GcpKmsEmulatorTestApprovedVersions {
  readonly cryptoKeyReference: string;
  readonly currentWriteVersion: string;
  readonly approvedHistoricalVersions: readonly string[];
}

export interface GcpKmsEmulatorTestMetadata {
  readonly kmsProvider: typeof GCP_KMS_EMULATOR_TEST_PROVIDER;
  readonly kmsKeyReference: string;
  readonly kmsKeyVersion: string;
  readonly wrappedDekAlgorithm: typeof GCP_KMS_EMULATOR_TEST_ALGORITHM;
  readonly wrappedDekFormat: typeof GCP_KMS_EMULATOR_TEST_FORMAT;
}

export interface CreatedGcpKmsEmulatorTestDek extends GcpKmsEmulatorTestMetadata {
  readonly plaintextDek: Buffer;
  readonly wrappedDek: Buffer;
}

export interface GcpKmsEmulatorTestWrappingContext {
  readonly canonicalContext: Buffer;
}

export interface GcpKmsEmulatorTestUnwrappingInput extends GcpKmsEmulatorTestMetadata {
  readonly wrappedDek: Buffer;
  readonly canonicalContext: Buffer;
}

export interface RewrappedGcpKmsEmulatorTestDek extends GcpKmsEmulatorTestMetadata {
  readonly wrappedDek: Buffer;
}

export interface GcpKmsEmulatorTestProviderOptions {
  readonly approvedVersions: GcpKmsEmulatorTestApprovedVersions;
  readonly client: GcpKmsClient;
}

function fail(): never {
  throw new GcpKmsEmulatorTestError("PROVIDER_FAILURE");
}

function clearBytes(value: Buffer | undefined): void {
  if (!value) return;
  try {
    value.fill(0);
  } catch {
    // Best-effort cleanup must not replace the fixed test-provider error.
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function assertContext(context: GcpKmsEmulatorTestWrappingContext): Buffer {
  if (
    !context ||
    !Buffer.isBuffer(context.canonicalContext) ||
    context.canonicalContext.length !== WRAPPING_CONTEXT_BYTES
  ) {
    fail();
  }
  return context.canonicalContext;
}

function assertApprovedVersions(
  value: unknown,
): GcpKmsEmulatorTestApprovedVersions {
  if (!isObject(value)) fail();
  const expected = [
    "approvedHistoricalVersions",
    "cryptoKeyReference",
    "currentWriteVersion",
  ].sort();
  const actual = Object.keys(value).sort();
  if (
    actual.length !== expected.length ||
    actual.some((key, index) => key !== expected[index])
  ) {
    fail();
  }
  const parent = parseEmulatorCryptoKey(value.cryptoKeyReference);
  const current = parseEmulatorCryptoKeyVersion(value.currentWriteVersion);
  if (
    parent.project !== GCP_KMS_EMULATOR_TEST_PROJECT ||
    current.cryptoKeyReference !== parent.cryptoKeyReference
  ) {
    fail();
  }
  if (!Array.isArray(value.approvedHistoricalVersions)) fail();
  const historical: string[] = [];
  for (const entry of value.approvedHistoricalVersions) {
    const parsed = parseEmulatorCryptoKeyVersion(entry);
    if (
      parsed.cryptoKeyReference !== parent.cryptoKeyReference ||
      parsed.cryptoKeyVersion === current.cryptoKeyVersion ||
      historical.includes(parsed.cryptoKeyVersion)
    ) {
      fail();
    }
    historical.push(parsed.cryptoKeyVersion);
  }
  return Object.freeze({
    cryptoKeyReference: parent.cryptoKeyReference,
    currentWriteVersion: current.cryptoKeyVersion,
    approvedHistoricalVersions: Object.freeze(historical),
  });
}

function assertUnwrappingInput(
  value: unknown,
  approved: GcpKmsEmulatorTestApprovedVersions,
): GcpKmsEmulatorTestUnwrappingInput {
  if (!isObject(value)) fail();
  const expected = [
    "canonicalContext",
    "kmsKeyReference",
    "kmsKeyVersion",
    "kmsProvider",
    "wrappedDek",
    "wrappedDekAlgorithm",
    "wrappedDekFormat",
  ].sort();
  const actual = Object.keys(value).sort();
  if (
    actual.length !== expected.length ||
    actual.some((key, index) => key !== expected[index]) ||
    value.kmsProvider !== GCP_KMS_EMULATOR_TEST_PROVIDER ||
    value.wrappedDekAlgorithm !== GCP_KMS_EMULATOR_TEST_ALGORITHM ||
    value.wrappedDekFormat !== GCP_KMS_EMULATOR_TEST_FORMAT ||
    !Buffer.isBuffer(value.wrappedDek) ||
    value.wrappedDek.length !== GCP_KMS_EMULATOR_DEK_CIPHERTEXT_BYTES ||
    !Buffer.isBuffer(value.canonicalContext) ||
    value.canonicalContext.length !== WRAPPING_CONTEXT_BYTES
  ) {
    fail();
  }
  const parent = parseEmulatorCryptoKey(value.kmsKeyReference);
  const version = parseEmulatorCryptoKeyVersion(value.kmsKeyVersion);
  if (
    parent.cryptoKeyReference !== approved.cryptoKeyReference ||
    version.cryptoKeyReference !== approved.cryptoKeyReference ||
    version.cryptoKeyReference !== parent.cryptoKeyReference
  ) {
    fail();
  }
  const approvedVersions = new Set([
    approved.currentWriteVersion,
    ...approved.approvedHistoricalVersions,
  ]);
  if (!approvedVersions.has(version.cryptoKeyVersion)) fail();
  return value as unknown as GcpKmsEmulatorTestUnwrappingInput;
}

function encryptRequest(
  name: string,
  plaintext: Buffer,
  canonicalContext: Buffer,
): GcpKmsEncryptRequest {
  return Object.freeze({
    name,
    plaintext,
    additionalAuthenticatedData: canonicalContext,
    plaintextCrc32c: Object.freeze({ value: crc32c(plaintext) }),
    additionalAuthenticatedDataCrc32c: Object.freeze({
      value: crc32c(canonicalContext),
    }),
  });
}

function decryptRequest(
  parent: string,
  wrappedDek: Buffer,
  canonicalContext: Buffer,
): GcpKmsDecryptRequest {
  return Object.freeze({
    name: parent,
    ciphertext: wrappedDek,
    additionalAuthenticatedData: canonicalContext,
    ciphertextCrc32c: Object.freeze({ value: crc32c(wrappedDek) }),
    additionalAuthenticatedDataCrc32c: Object.freeze({
      value: crc32c(canonicalContext),
    }),
  });
}

/**
 * Test-only provider implementing fresh wrap, approved historical unwrap,
 * and same-DEK rewrap. It has no environment-based production selection,
 * plaintext fallback, database access, or cloud credential discovery.
 */
export class GcpKmsEmulatorTestDekProvider {
  readonly provider = GCP_KMS_EMULATOR_TEST_PROVIDER;
  readonly approvedVersions: GcpKmsEmulatorTestApprovedVersions;
  private readonly currentWriteVersion: string;
  private readonly cryptoKeyReference: string;
  private readonly client: GcpKmsClient;

  constructor(options: GcpKmsEmulatorTestProviderOptions) {
    assertGcpKmsEmulatorTestRuntime();
    const approved = assertApprovedVersions(options?.approvedVersions);
    if (
      !options?.client ||
      typeof options.client.encrypt !== "function" ||
      typeof options.client.decrypt !== "function"
    ) {
      fail();
    }
    this.approvedVersions = approved;
    this.currentWriteVersion = approved.currentWriteVersion;
    this.cryptoKeyReference = approved.cryptoKeyReference;
    this.client = options.client;
  }

  async createAndWrapDek(
    context: GcpKmsEmulatorTestWrappingContext,
  ): Promise<CreatedGcpKmsEmulatorTestDek> {
    let plaintextDek: Buffer | undefined;
    let succeeded = false;
    try {
      const canonicalContext = assertContext(context);
      plaintextDek = randomBytes(DEK_BYTES);
      const request = encryptRequest(
        this.currentWriteVersion,
        plaintextDek,
        canonicalContext,
      );
      const [response] = await this.client.encrypt(request);
      const validated = validateEmulatorEncryptResponse(
        response,
        this.currentWriteVersion,
        DEK_BYTES,
      );
      if (!Buffer.isBuffer(validated.ciphertext)) fail();
      succeeded = true;
      return {
        plaintextDek,
        wrappedDek: validated.ciphertext,
        kmsProvider: GCP_KMS_EMULATOR_TEST_PROVIDER,
        kmsKeyReference: this.cryptoKeyReference,
        kmsKeyVersion: this.currentWriteVersion,
        wrappedDekAlgorithm: GCP_KMS_EMULATOR_TEST_ALGORITHM,
        wrappedDekFormat: GCP_KMS_EMULATOR_TEST_FORMAT,
      };
    } catch {
      return fail();
    } finally {
      if (!succeeded) clearBytes(plaintextDek);
    }
  }

  async unwrapDek(input: GcpKmsEmulatorTestUnwrappingInput): Promise<Buffer> {
    let recovered: Buffer | undefined;
    let succeeded = false;
    try {
      const valid = assertUnwrappingInput(input, this.approvedVersions);
      const request = decryptRequest(
        this.cryptoKeyReference,
        valid.wrappedDek,
        valid.canonicalContext,
      );
      const [response] = await this.client.decrypt(request);
      const validated = validateEmulatorDecryptResponse(response);
      if (!Buffer.isBuffer(validated.plaintext)) fail();
      recovered = validated.plaintext;
      if (recovered.length !== DEK_BYTES) fail();
      succeeded = true;
      return recovered;
    } catch {
      return fail();
    } finally {
      if (!succeeded) clearBytes(recovered);
    }
  }

  async rewrapDek(
    input: GcpKmsEmulatorTestUnwrappingInput,
  ): Promise<RewrappedGcpKmsEmulatorTestDek> {
    let recovered: Buffer | undefined;
    try {
      if (!isObject(input)) fail();
      // Snapshot caller-owned buffers before the first await. The rewrap
      // operation must use the exact bytes and context supplied by its caller.
      const wrappedDek = Buffer.isBuffer(input.wrappedDek)
        ? Buffer.from(input.wrappedDek)
        : undefined;
      const canonicalContext = Buffer.isBuffer(input.canonicalContext)
        ? Buffer.from(input.canonicalContext)
        : undefined;
      if (!wrappedDek || !canonicalContext) fail();
      const stableInput = {
        ...input,
        wrappedDek,
        canonicalContext,
      } as GcpKmsEmulatorTestUnwrappingInput;
      recovered = await this.unwrapDek(stableInput);
      const context = assertContext({ canonicalContext });
      const request = encryptRequest(
        this.currentWriteVersion,
        recovered,
        context,
      );
      const [response] = await this.client.encrypt(request);
      const validated = validateEmulatorEncryptResponse(
        response,
        this.currentWriteVersion,
        DEK_BYTES,
      );
      if (!Buffer.isBuffer(validated.ciphertext)) fail();
      return {
        wrappedDek: validated.ciphertext,
        kmsProvider: GCP_KMS_EMULATOR_TEST_PROVIDER,
        kmsKeyReference: this.cryptoKeyReference,
        kmsKeyVersion: this.currentWriteVersion,
        wrappedDekAlgorithm: GCP_KMS_EMULATOR_TEST_ALGORITHM,
        wrappedDekFormat: GCP_KMS_EMULATOR_TEST_FORMAT,
      };
    } catch {
      return fail();
    } finally {
      clearBytes(recovered);
    }
  }
}
