// Test-only Blackwell GCP KMS emulator REST transport.
//
// This module deliberately does not use the Google Cloud SDK or Application
// Default Credentials. It is reachable only in the explicit emulator test
// runtime and only through a loopback HTTP endpoint. The emulator's raw
// AES-GCM ciphertext and primary-version Encrypt behavior are not genuine
// Cloud KMS interoperability guarantees.
import "server-only";

import {
  crc32c,
  type GcpKmsClient,
  type GcpKmsDecryptRequest,
  type GcpKmsDecryptResponse,
  type GcpKmsEncryptRequest,
  type GcpKmsEncryptResponse,
} from "../../../src/server/evidence/gcp-kms-provider";

export const GCP_KMS_EMULATOR_TEST_PROVIDER = "gcp-kms-emulator-test" as const;
export const GCP_KMS_EMULATOR_TEST_ALGORITHM =
  "GCP_KMS_EMULATOR_TEST_AES_256_GCM" as const;
export const GCP_KMS_EMULATOR_TEST_FORMAT =
  "gcp-kms-emulator-raw-aes-gcm-v1" as const;
export const GCP_KMS_EMULATOR_TEST_PROJECT = "ponte-emulator-test" as const;
export const GCP_KMS_EMULATOR_TEST_LOCATION = "global" as const;
export const GCP_KMS_EMULATOR_RAW_CIPHERTEXT_OVERHEAD = 28;
export const GCP_KMS_EMULATOR_DEK_CIPHERTEXT_BYTES = 32 + 28;

export type GcpKmsEmulatorTestErrorCode =
  | "TEST_RUNTIME_REQUIRED"
  | "ENDPOINT_INVALID"
  | "EMULATOR_REQUEST_FAILED"
  | "EMULATOR_RESPONSE_INVALID"
  | "VERSION_NOT_PRIMARY"
  | "PROVIDER_FAILURE";

export class GcpKmsEmulatorTestError extends Error {
  readonly code: GcpKmsEmulatorTestErrorCode;

  constructor(code: GcpKmsEmulatorTestErrorCode) {
    super(code);
    this.name = "GcpKmsEmulatorTestError";
    this.code = code;
  }
}

function fail(code: GcpKmsEmulatorTestErrorCode): never {
  throw new GcpKmsEmulatorTestError(code);
}

const GOOGLE_CREDENTIAL_VARIABLES = [
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_API_KEY",
  "GOOGLE_OAUTH_ACCESS_TOKEN",
  "GOOGLE_CLOUD_ACCESS_TOKEN",
] as const;

/** Fail before any endpoint or key operation if the test boundary is absent. */
export function assertGcpKmsEmulatorTestRuntime(): void {
  if (
    process.env.NODE_ENV !== "test" ||
    process.env.PONTE_GCP_KMS_EMULATOR_TEST !== "1"
  ) {
    fail("TEST_RUNTIME_REQUIRED");
  }
  for (const name of GOOGLE_CREDENTIAL_VARIABLES) {
    if (process.env[name]) fail("TEST_RUNTIME_REQUIRED");
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCrc32c(value: unknown): number {
  const raw = isObject(value) && "value" in value ? value.value : value;
  let parsed: number;
  if (typeof raw === "number") parsed = raw;
  else if (typeof raw === "string" && /^(0|[1-9][0-9]{0,9})$/.test(raw)) {
    parsed = Number(raw);
  } else return fail("EMULATOR_RESPONSE_INVALID");
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 0xffffffff
    ? parsed
    : fail("EMULATOR_RESPONSE_INVALID");
}

function decodeBytes(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) {
    return value.length > 0
      ? Buffer.from(value)
      : fail("EMULATOR_RESPONSE_INVALID");
  }
  if (value instanceof Uint8Array) {
    return value.length > 0
      ? Buffer.from(value)
      : fail("EMULATOR_RESPONSE_INVALID");
  }
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      value,
    )
  ) {
    return fail("EMULATOR_RESPONSE_INVALID");
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.length === 0 || decoded.toString("base64") !== value)
    return fail("EMULATOR_RESPONSE_INVALID");
  return decoded;
}

/**
 * Validates an emulator Encrypt response and normalizes its REST JSON CRC32C
 * scalar to the narrow GCP response shape used by the test provider.
 */
export function validateEmulatorEncryptResponse(
  value: unknown,
  expectedName: string,
  expectedPlaintextBytes?: number,
): GcpKmsEncryptResponse {
  if (!isObject(value) || value.name !== expectedName)
    return fail("EMULATOR_RESPONSE_INVALID");
  if (
    value.verifiedPlaintextCrc32c !== true ||
    value.verifiedAdditionalAuthenticatedDataCrc32c !== true
  ) {
    return fail("EMULATOR_RESPONSE_INVALID");
  }
  const ciphertext = decodeBytes(value.ciphertext);
  const checksum = parseCrc32c(value.ciphertextCrc32c);
  if (
    checksum !== crc32c(ciphertext) ||
    (expectedPlaintextBytes !== undefined &&
      ciphertext.length !== expectedPlaintextBytes + 28)
  ) {
    return fail("EMULATOR_RESPONSE_INVALID");
  }
  return {
    name: expectedName,
    ciphertext,
    ciphertextCrc32c: { value: checksum },
    verifiedPlaintextCrc32c: true,
    verifiedAdditionalAuthenticatedDataCrc32c: true,
  };
}

/** Validates and normalizes an emulator Decrypt response. */
export function validateEmulatorDecryptResponse(
  value: unknown,
): GcpKmsDecryptResponse {
  if (!isObject(value)) return fail("EMULATOR_RESPONSE_INVALID");
  const plaintext = decodeBytes(value.plaintext);
  const checksum = parseCrc32c(value.plaintextCrc32c);
  if (checksum !== crc32c(plaintext)) return fail("EMULATOR_RESPONSE_INVALID");
  return { plaintext, plaintextCrc32c: { value: checksum } };
}

const PROJECT_PATTERN = "[a-z][a-z0-9-]{4,28}[a-z0-9]";
const LOCATION_RESOURCE = new RegExp(
  `^projects/(?<project>${PROJECT_PATTERN})/locations/(?<location>global)$`,
);
const KEY_RING_RESOURCE = new RegExp(
  `^projects/(?<project>${PROJECT_PATTERN})/locations/(?<location>global)/keyRings/(?<keyRing>[A-Za-z0-9_-]{1,63})$`,
);
const CRYPTO_KEY_RESOURCE = new RegExp(
  `^projects/(?<project>${PROJECT_PATTERN})/locations/(?<location>global)/keyRings/(?<keyRing>[A-Za-z0-9_-]{1,63})/cryptoKeys/(?<cryptoKey>[A-Za-z0-9_-]{1,63})$`,
);
const CRYPTO_KEY_VERSION_RESOURCE = new RegExp(
  `^projects/(?<project>${PROJECT_PATTERN})/locations/(?<location>global)/keyRings/(?<keyRing>[A-Za-z0-9_-]{1,63})/cryptoKeys/(?<cryptoKey>[A-Za-z0-9_-]{1,63})/cryptoKeyVersions/(?<version>[1-9][0-9]{0,18})$`,
);

export interface EmulatorCryptoKeyResource {
  readonly cryptoKeyReference: string;
  readonly project: typeof GCP_KMS_EMULATOR_TEST_PROJECT;
  readonly location: typeof GCP_KMS_EMULATOR_TEST_LOCATION;
  readonly keyRing: string;
  readonly cryptoKey: string;
}

export interface EmulatorCryptoKeyVersionResource extends EmulatorCryptoKeyResource {
  readonly cryptoKeyVersion: string;
  readonly version: string;
}

function assertEmulatorProject(project: string): void {
  if (project !== GCP_KMS_EMULATOR_TEST_PROJECT) fail("PROVIDER_FAILURE");
}

export function parseEmulatorLocation(resourceName: unknown): string {
  if (typeof resourceName !== "string") fail("PROVIDER_FAILURE");
  const match = LOCATION_RESOURCE.exec(resourceName);
  if (!match?.groups) fail("PROVIDER_FAILURE");
  assertEmulatorProject(match.groups.project);
  return resourceName;
}

export function parseEmulatorKeyRing(resourceName: unknown): string {
  if (typeof resourceName !== "string") fail("PROVIDER_FAILURE");
  const match = KEY_RING_RESOURCE.exec(resourceName);
  if (!match?.groups) fail("PROVIDER_FAILURE");
  assertEmulatorProject(match.groups.project);
  return resourceName;
}

export function parseEmulatorCryptoKey(
  resourceName: unknown,
): EmulatorCryptoKeyResource {
  if (typeof resourceName !== "string") fail("PROVIDER_FAILURE");
  const match = CRYPTO_KEY_RESOURCE.exec(resourceName);
  if (!match?.groups) fail("PROVIDER_FAILURE");
  assertEmulatorProject(match.groups.project);
  const { project, keyRing, cryptoKey } = match.groups;
  return Object.freeze({
    cryptoKeyReference: resourceName,
    project: project as typeof GCP_KMS_EMULATOR_TEST_PROJECT,
    location: GCP_KMS_EMULATOR_TEST_LOCATION,
    keyRing,
    cryptoKey,
  });
}

export function parseEmulatorCryptoKeyVersion(
  resourceName: unknown,
): EmulatorCryptoKeyVersionResource {
  if (typeof resourceName !== "string") fail("PROVIDER_FAILURE");
  const match = CRYPTO_KEY_VERSION_RESOURCE.exec(resourceName);
  if (!match?.groups) fail("PROVIDER_FAILURE");
  assertEmulatorProject(match.groups.project);
  const { version } = match.groups;
  const cryptoKeyReference = resourceName.slice(
    0,
    resourceName.lastIndexOf("/cryptoKeyVersions/"),
  );
  const parent = parseEmulatorCryptoKey(cryptoKeyReference);
  return Object.freeze({
    ...parent,
    cryptoKeyVersion: resourceName,
    version,
  });
}

export interface EmulatorCryptoKey {
  readonly name: string;
  readonly primary: { readonly name: string };
}

export interface EmulatorCryptoKeyVersion {
  readonly name: string;
  readonly state?: string;
  readonly algorithm?: string;
}

function cryptoKeyFromJson(value: unknown): EmulatorCryptoKey {
  if (
    !isObject(value) ||
    typeof value.name !== "string" ||
    !isObject(value.primary) ||
    typeof value.primary.name !== "string"
  ) {
    return fail("EMULATOR_RESPONSE_INVALID");
  }
  parseEmulatorCryptoKey(value.name);
  return { name: value.name, primary: { name: value.primary.name } };
}

function cryptoKeyVersionFromJson(value: unknown): EmulatorCryptoKeyVersion {
  if (
    !isObject(value) ||
    typeof value.name !== "string" ||
    (value.state !== undefined && typeof value.state !== "string") ||
    (value.algorithm !== undefined && typeof value.algorithm !== "string")
  ) {
    return fail("EMULATOR_RESPONSE_INVALID");
  }
  parseEmulatorCryptoKeyVersion(value.name);
  return {
    name: value.name,
    state: value.state as string | undefined,
    algorithm: value.algorithm as string | undefined,
  };
}

function requestCrc(value: unknown): string {
  const raw = isObject(value) && "value" in value ? value.value : value;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0)
    return String(raw);
  if (typeof raw === "string" && /^(0|[1-9][0-9]{0,9})$/.test(raw)) return raw;
  return fail("PROVIDER_FAILURE");
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Credential-free REST transport for the pinned emulator. Encrypt accepts an
 * exact version like the production narrow client, but explicitly maps it to
 * the parent only after verifying that the requested version is the current
 * primary. This makes the emulator difference visible instead of hiding it.
 */
export class GcpKmsEmulatorRestTransport implements GcpKmsClient {
  // Assigned only after endpoint validation; invalid input throws earlier.
  private readonly baseUrl!: string;
  private readonly fetchImpl!: typeof fetch;

  constructor(options: {
    readonly baseUrl: string;
    readonly fetchImpl?: typeof fetch;
  }) {
    assertGcpKmsEmulatorTestRuntime();
    let url: URL;
    try {
      url = new URL(options.baseUrl);
    } catch {
      return fail("ENDPOINT_INVALID");
    }
    if (
      url.protocol !== "http:" ||
      !LOOPBACK_HOSTNAMES.has(url.hostname) ||
      url.username !== "" ||
      url.password !== "" ||
      url.pathname !== "/" ||
      url.search !== "" ||
      url.hash !== ""
    ) {
      return fail("ENDPOINT_INVALID");
    }
    this.baseUrl = url.origin;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async requestJson(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      return fail("EMULATOR_REQUEST_FAILED");
    }
    if (!response.ok) return fail("EMULATOR_REQUEST_FAILED");
    try {
      return await response.json();
    } catch {
      return fail("EMULATOR_RESPONSE_INVALID");
    }
  }

  async createKeyRing(parent: string, keyRingId: string): Promise<void> {
    parseEmulatorLocation(parent);
    if (!/^[A-Za-z0-9_-]{1,63}$/.test(keyRingId)) fail("PROVIDER_FAILURE");
    await this.requestJson(
      "POST",
      `/v1/${parent}/keyRings?keyRingId=${encodeURIComponent(keyRingId)}`,
    );
  }

  async createCryptoKey(
    keyRing: string,
    cryptoKeyId: string,
  ): Promise<EmulatorCryptoKey> {
    parseEmulatorKeyRing(keyRing);
    if (!/^[A-Za-z0-9_-]{1,63}$/.test(cryptoKeyId)) fail("PROVIDER_FAILURE");
    const value = await this.requestJson(
      "POST",
      `/v1/${keyRing}/cryptoKeys?cryptoKeyId=${encodeURIComponent(cryptoKeyId)}`,
      {
        purpose: "ENCRYPT_DECRYPT",
        versionTemplate: {
          algorithm: "GOOGLE_SYMMETRIC_ENCRYPTION",
          protectionLevel: "SOFTWARE",
        },
      },
    );
    return cryptoKeyFromJson(value);
  }

  async getCryptoKey(name: string): Promise<EmulatorCryptoKey> {
    parseEmulatorCryptoKey(name);
    return cryptoKeyFromJson(await this.requestJson("GET", `/v1/${name}`));
  }

  async createCryptoKeyVersion(
    parent: string,
  ): Promise<EmulatorCryptoKeyVersion> {
    parseEmulatorCryptoKey(parent);
    const value = await this.requestJson(
      "POST",
      `/v1/${parent}/cryptoKeyVersions`,
      { algorithm: "GOOGLE_SYMMETRIC_ENCRYPTION", protectionLevel: "SOFTWARE" },
    );
    const version = cryptoKeyVersionFromJson(value);
    if (!version.name.startsWith(`${parent}/cryptoKeyVersions/`))
      fail("EMULATOR_RESPONSE_INVALID");
    return version;
  }

  async getCryptoKeyVersion(name: string): Promise<EmulatorCryptoKeyVersion> {
    parseEmulatorCryptoKeyVersion(name);
    return cryptoKeyVersionFromJson(
      await this.requestJson("GET", `/v1/${name}`),
    );
  }

  async updateCryptoKeyPrimaryVersion(
    parent: string,
    versionId: string,
  ): Promise<void> {
    parseEmulatorCryptoKey(parent);
    if (!/^[1-9][0-9]{0,18}$/.test(versionId)) fail("PROVIDER_FAILURE");
    await this.requestJson("POST", `/v1/${parent}:updatePrimaryVersion`, {
      cryptoKeyVersionId: versionId,
    });
  }

  async encrypt(
    request: GcpKmsEncryptRequest,
  ): Promise<readonly [GcpKmsEncryptResponse]> {
    if (
      !Buffer.isBuffer(request.plaintext) ||
      !Buffer.isBuffer(request.additionalAuthenticatedData)
    ) {
      fail("PROVIDER_FAILURE");
    }
    const version = parseEmulatorCryptoKeyVersion(request.name);
    const storedVersion = await this.getCryptoKeyVersion(request.name);
    if (
      (storedVersion.state !== undefined &&
        storedVersion.state !== "ENABLED") ||
      (storedVersion.algorithm !== undefined &&
        storedVersion.algorithm !== "GOOGLE_SYMMETRIC_ENCRYPTION")
    ) {
      fail("VERSION_NOT_PRIMARY");
    }
    const key = await this.getCryptoKey(version.cryptoKeyReference);
    // Blackwell v0.12.0 Encrypt looks up the parent and uses its primary
    // version. Never silently encrypt with a different requested version.
    if (key.primary.name !== request.name) fail("VERSION_NOT_PRIMARY");

    const value = await this.requestJson(
      "POST",
      `/v1/${version.cryptoKeyReference}:encrypt`,
      {
        plaintext: request.plaintext.toString("base64"),
        additionalAuthenticatedData:
          request.additionalAuthenticatedData.toString("base64"),
        plaintextCrc32c: requestCrc(request.plaintextCrc32c),
        additionalAuthenticatedDataCrc32c: requestCrc(
          request.additionalAuthenticatedDataCrc32c,
        ),
      },
    );
    return [
      validateEmulatorEncryptResponse(
        value,
        request.name,
        request.plaintext.length,
      ),
    ];
  }

  async decrypt(
    request: GcpKmsDecryptRequest,
  ): Promise<readonly [GcpKmsDecryptResponse]> {
    if (
      !Buffer.isBuffer(request.ciphertext) ||
      !Buffer.isBuffer(request.additionalAuthenticatedData)
    ) {
      fail("PROVIDER_FAILURE");
    }
    const parent = parseEmulatorCryptoKey(request.name);
    const value = await this.requestJson(
      "POST",
      `/v1/${parent.cryptoKeyReference}:decrypt`,
      {
        ciphertext: request.ciphertext.toString("base64"),
        additionalAuthenticatedData:
          request.additionalAuthenticatedData.toString("base64"),
        ciphertextCrc32c: requestCrc(request.ciphertextCrc32c),
        additionalAuthenticatedDataCrc32c: requestCrc(
          request.additionalAuthenticatedDataCrc32c,
        ),
      },
    );
    return [validateEmulatorDecryptResponse(value)];
  }
}
