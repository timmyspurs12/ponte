// Deterministic in-process REST fixture for the pinned Blackwell GCP KMS
// emulator API. TEST ONLY.
//
// It reproduces the emulator's observable REST contract — primary-version
// Encrypt, enabled-version Decrypt, CRC32C request verification and response
// checksums, AES-256-GCM raw ciphertext, Cloud KMS REST error shape — so the
// test-only transport and test-only provider can be exercised without Docker,
// without Google Cloud credentials, and without any network egress. It is not
// the emulator, it is not genuine Cloud KMS, and it must never be reachable
// from production code or used to protect real data.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { crc32c } from "../../../src/server/evidence/gcp-kms-provider";

/** Explicit test-only fixture tag; never a provider provenance value. */
export const GCP_KMS_EMULATOR_REST_FIXTURE_TAG =
  "gcp-kms-emulator-rest-fixture-v1" as const;

/**
 * Raw AES-256-GCM ciphertext overhead reproduced by the fixture: 12-byte
 * nonce prefix plus 16-byte GCM tag suffix. Must stay equal to the test
 * transport's declared overhead.
 */
export const FIXTURE_CIPHERTEXT_OVERHEAD = 28;

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const VERSION_ID_PATTERN = /^[1-9][0-9]{0,18}$/;
const RESOURCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,63}$/;

interface FixtureVersion {
  readonly name: string;
  readonly version: number;
  state: "ENABLED" | "DISABLED" | "DESTROY_SCHEDULED" | "DESTROYED";
  readonly algorithm: string;
  readonly keyMaterial: Buffer;
}

interface FixtureCryptoKey {
  readonly name: string;
  primary: string;
  readonly versions: Map<string, FixtureVersion>;
}

interface FixtureState {
  readonly keyRings: Set<string>;
  readonly cryptoKeys: Map<string, FixtureCryptoKey>;
}

type FixtureRequest =
  | { readonly kind: "createKeyRing"; readonly location: string }
  | { readonly kind: "createCryptoKey"; readonly keyRing: string }
  | { readonly kind: "getCryptoKey"; readonly cryptoKey: string }
  | { readonly kind: "createCryptoKeyVersion"; readonly cryptoKey: string }
  | { readonly kind: "getCryptoKeyVersion"; readonly cryptoKeyVersion: string }
  | { readonly kind: "updatePrimary"; readonly cryptoKey: string }
  | { readonly kind: "encrypt"; readonly cryptoKey: string }
  | { readonly kind: "decrypt"; readonly cryptoKey: string }
  | { readonly kind: "health" }
  | { readonly kind: "notFound" };

/**
 * Matches the REST paths the test transport and the pinned emulator's REST
 * gateway expose. Key-management and cryptographic methods only; no IAM, no
 * import, no asymmetric surface.
 */
function matchPath(pathname: string): FixtureRequest {
  if (
    pathname === "/healthz" ||
    pathname === "/readyz" ||
    pathname === "/health"
  ) {
    return { kind: "health" };
  }
  const prefix = "/v1/projects/";
  if (!pathname.startsWith(prefix)) return { kind: "notFound" };
  const segments = pathname.slice(prefix.length).split("/");
  if (
    segments.length < 4 ||
    segments[1] !== "locations" ||
    segments[3] !== "keyRings"
  ) {
    return { kind: "notFound" };
  }
  const base = `projects/${segments[0]}/locations/${segments[2]}`;
  const rest = segments.slice(4);
  if (rest.length === 0) return { kind: "createKeyRing", location: base };
  const keyRing = `${base}/keyRings/${rest[0]}`;
  if (rest.length === 1 || rest[1] !== "cryptoKeys")
    return { kind: "notFound" };
  if (rest.length === 2) return { kind: "createCryptoKey", keyRing };
  const last = rest[2];
  const actionSeparator = last.indexOf(":");
  if (actionSeparator !== -1) {
    const cryptoKey = `${keyRing}/cryptoKeys/${last.slice(0, actionSeparator)}`;
    const action = last.slice(actionSeparator + 1);
    if (action === "encrypt") return { kind: "encrypt", cryptoKey };
    if (action === "decrypt") return { kind: "decrypt", cryptoKey };
    if (action === "updatePrimaryVersion")
      return { kind: "updatePrimary", cryptoKey };
    return { kind: "notFound" };
  }
  const cryptoKey = `${keyRing}/cryptoKeys/${last}`;
  if (rest.length === 3) return { kind: "getCryptoKey", cryptoKey };
  if (rest.length === 4 && rest[3] === "cryptoKeyVersions")
    return { kind: "createCryptoKeyVersion", cryptoKey };
  if (rest.length === 5 && rest[3] === "cryptoKeyVersions")
    return {
      kind: "getCryptoKeyVersion",
      cryptoKeyVersion: `${cryptoKey}/cryptoKeyVersions/${rest[4]}`,
    };
  return { kind: "notFound" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A disposable, credential-free REST endpoint with in-memory keys. Every
 * instance is an isolated ephemeral key store: `dispose()` closes the server
 * and zeroes every key material buffer it created.
 */
export class GcpKmsEmulatorRestFixture {
  /** Test-controlled response-integrity faults, reset by the acceptance suite. */
  readonly faults: {
    encryptResponseCrc: boolean;
    decryptResponseCrc: boolean;
  } = { encryptResponseCrc: false, decryptResponseCrc: false };

  /** Reasons the fixture rejected a request, for integrity assertions. */
  readonly rejectedRequests: string[] = [];

  private server: Server | undefined;
  private port = 0;
  private state: FixtureState = { keyRings: new Set(), cryptoKeys: new Map() };
  private readonly allKeyMaterial: Buffer[] = [];

  async start(): Promise<void> {
    if (this.server) throw new Error("fixture is already started");
    const server = createServer((request, response) => {
      void this.handle(request, response);
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        const address = server.address();
        if (typeof address !== "object" || address === null) {
          reject(new Error("fixture address unavailable"));
          return;
        }
        this.port = address.port;
        resolve();
      });
    });
  }

  /** Loopback base URL with an empty path, as required by the test transport. */
  get baseUrl(): string {
    if (!this.server) throw new Error("fixture is not started");
    return `http://127.0.0.1:${this.port}`;
  }

  get isListening(): boolean {
    return this.server?.listening ?? false;
  }

  get keyRingCount(): number {
    return this.state.keyRings.size;
  }

  get cryptoKeyCount(): number {
    return this.state.cryptoKeys.size;
  }

  get versionCount(): number {
    let total = 0;
    for (const key of this.state.cryptoKeys.values())
      total += key.versions.size;
    return total;
  }

  /** True only after `dispose()` has zeroed every key material buffer. */
  keyMaterialIsZeroed(): boolean {
    return this.allKeyMaterial.every((material) =>
      material.every((byte) => byte === 0),
    );
  }

  /** Closes the server, clears the ephemeral key store, and zeroes key material. */
  async dispose(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
    for (const material of this.allKeyMaterial) material.fill(0);
    this.state = { keyRings: new Set(), cryptoKeys: new Map() };
    this.rejectedRequests.length = 0;
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      const method = request.method ?? "GET";
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const body =
        method === "POST" || method === "PUT"
          ? await this.readJson(request)
          : {};
      const matched = matchPath(url.pathname);
      switch (matched.kind) {
        case "health":
          this.send(response, 200, { status: "ok" });
          return;
        case "notFound":
          this.sendError(
            response,
            404,
            "NOT_FOUND",
            `${method} ${url.pathname} is not implemented by the test fixture`,
          );
          return;
        case "createKeyRing": {
          if (method !== "POST") {
            this.sendError(response, 400, "INVALID_ARGUMENT", "POST required");
            return;
          }
          const keyRingId = url.searchParams.get("keyRingId") ?? "";
          const name = `${matched.location}/keyRings/${keyRingId}`;
          if (!RESOURCE_ID_PATTERN.test(keyRingId)) {
            this.sendError(
              response,
              400,
              "INVALID_ARGUMENT",
              "keyRingId is invalid",
            );
            return;
          }
          if (this.state.keyRings.has(name)) {
            this.sendError(
              response,
              409,
              "ALREADY_EXISTS",
              `${name} already exists`,
            );
            return;
          }
          this.state.keyRings.add(name);
          this.send(response, 200, { name });
          return;
        }
        case "createCryptoKey": {
          if (method !== "POST") {
            this.sendError(response, 400, "INVALID_ARGUMENT", "POST required");
            return;
          }
          const cryptoKeyId = url.searchParams.get("cryptoKeyId") ?? "";
          const name = `${matched.keyRing}/cryptoKeys/${cryptoKeyId}`;
          if (!RESOURCE_ID_PATTERN.test(cryptoKeyId)) {
            this.sendError(
              response,
              400,
              "INVALID_ARGUMENT",
              "cryptoKeyId is invalid",
            );
            return;
          }
          if (this.state.cryptoKeys.has(name)) {
            this.sendError(
              response,
              409,
              "ALREADY_EXISTS",
              `${name} already exists`,
            );
            return;
          }
          if (body.purpose !== "ENCRYPT_DECRYPT") {
            this.sendError(
              response,
              400,
              "INVALID_ARGUMENT",
              "unsupported key purpose",
            );
            return;
          }
          const template = isRecord(body.versionTemplate)
            ? body.versionTemplate
            : {};
          if (template.algorithm !== "GOOGLE_SYMMETRIC_ENCRYPTION") {
            this.sendError(
              response,
              400,
              "INVALID_ARGUMENT",
              "unsupported key algorithm",
            );
            return;
          }
          const versionName = `${name}/cryptoKeyVersions/1`;
          const keyMaterial = randomBytes(KEY_BYTES);
          this.allKeyMaterial.push(keyMaterial);
          this.state.cryptoKeys.set(name, {
            name,
            primary: versionName,
            versions: new Map([
              [
                versionName,
                {
                  name: versionName,
                  version: 1,
                  state: "ENABLED",
                  algorithm: "GOOGLE_SYMMETRIC_ENCRYPTION",
                  keyMaterial,
                },
              ],
            ]),
          });
          this.send(response, 200, {
            name,
            purpose: "ENCRYPT_DECRYPT",
            primary: { name: versionName },
          });
          return;
        }
        case "getCryptoKey": {
          const key = this.state.cryptoKeys.get(matched.cryptoKey);
          if (!key) {
            this.sendError(
              response,
              404,
              "NOT_FOUND",
              `${matched.cryptoKey} not found`,
            );
            return;
          }
          this.send(response, 200, {
            name: key.name,
            purpose: "ENCRYPT_DECRYPT",
            primary: { name: key.primary },
          });
          return;
        }
        case "createCryptoKeyVersion": {
          if (method !== "POST") {
            this.sendError(response, 400, "INVALID_ARGUMENT", "POST required");
            return;
          }
          const key = this.state.cryptoKeys.get(matched.cryptoKey);
          if (!key) {
            this.sendError(
              response,
              404,
              "NOT_FOUND",
              `${matched.cryptoKey} not found`,
            );
            return;
          }
          if (body.algorithm !== "GOOGLE_SYMMETRIC_ENCRYPTION") {
            this.sendError(
              response,
              400,
              "INVALID_ARGUMENT",
              "unsupported key algorithm",
            );
            return;
          }
          const nextVersion = key.versions.size + 1;
          const versionName = `${key.name}/cryptoKeyVersions/${nextVersion}`;
          const keyMaterial = randomBytes(KEY_BYTES);
          this.allKeyMaterial.push(keyMaterial);
          key.versions.set(versionName, {
            name: versionName,
            version: nextVersion,
            state: "ENABLED",
            algorithm: "GOOGLE_SYMMETRIC_ENCRYPTION",
            keyMaterial,
          });
          this.send(response, 200, {
            name: versionName,
            state: "ENABLED",
            algorithm: "GOOGLE_SYMMETRIC_ENCRYPTION",
            protectionLevel: "SOFTWARE",
          });
          return;
        }
        case "getCryptoKeyVersion": {
          const version = this.findVersion(matched.cryptoKeyVersion);
          if (!version) {
            this.sendError(
              response,
              404,
              "NOT_FOUND",
              `${matched.cryptoKeyVersion} not found`,
            );
            return;
          }
          this.send(response, 200, {
            name: version.name,
            state: version.state,
            algorithm: version.algorithm,
            protectionLevel: "SOFTWARE",
          });
          return;
        }
        case "updatePrimary": {
          if (method !== "POST") {
            this.sendError(response, 400, "INVALID_ARGUMENT", "POST required");
            return;
          }
          const key = this.state.cryptoKeys.get(matched.cryptoKey);
          if (!key) {
            this.sendError(
              response,
              404,
              "NOT_FOUND",
              `${matched.cryptoKey} not found`,
            );
            return;
          }
          const versionId = String(body.cryptoKeyVersionId ?? "");
          if (!VERSION_ID_PATTERN.test(versionId)) {
            this.sendError(
              response,
              400,
              "INVALID_ARGUMENT",
              "cryptoKeyVersionId is invalid",
            );
            return;
          }
          const versionName = `${key.name}/cryptoKeyVersions/${versionId}`;
          const version = key.versions.get(versionName);
          if (!version) {
            this.sendError(
              response,
              404,
              "NOT_FOUND",
              `${versionName} not found`,
            );
            return;
          }
          if (version.state !== "ENABLED") {
            this.sendError(
              response,
              400,
              "FAILED_PRECONDITION",
              `${versionName} is not enabled, current state is: ${version.state}.`,
            );
            return;
          }
          key.primary = versionName;
          this.send(response, 200, {
            name: key.name,
            primary: { name: versionName },
          });
          return;
        }
        case "encrypt": {
          if (method !== "POST") {
            this.sendError(response, 400, "INVALID_ARGUMENT", "POST required");
            return;
          }
          const plaintext = this.decodeBytes(body.plaintext);
          const aad = this.decodeBytes(body.additionalAuthenticatedData);
          if (!plaintext || !aad) {
            this.sendError(
              response,
              400,
              "INVALID_ARGUMENT",
              "plaintext and additionalAuthenticatedData must be base64",
            );
            return;
          }
          const plaintextCrc = this.parseCrc(body.plaintextCrc32c);
          const aadCrc = this.parseCrc(body.additionalAuthenticatedDataCrc32c);
          if (
            plaintextCrc !== undefined &&
            plaintextCrc !== crc32c(plaintext)
          ) {
            this.rejectedRequests.push("encrypt:plaintextCrc32c");
            this.sendError(
              response,
              400,
              "INVALID_ARGUMENT",
              "plaintext CRC32C mismatch",
            );
            return;
          }
          if (aadCrc !== undefined && aadCrc !== crc32c(aad)) {
            this.rejectedRequests.push(
              "encrypt:additionalAuthenticatedDataCrc32c",
            );
            this.sendError(
              response,
              400,
              "INVALID_ARGUMENT",
              "additional authenticated data CRC32C mismatch",
            );
            return;
          }
          const key = this.state.cryptoKeys.get(matched.cryptoKey);
          if (!key) {
            this.sendError(
              response,
              404,
              "NOT_FOUND",
              `${matched.cryptoKey} not found`,
            );
            return;
          }
          const primary = key.versions.get(key.primary);
          if (!primary || primary.state !== "ENABLED") {
            this.sendError(
              response,
              400,
              "FAILED_PRECONDITION",
              `${key.name} has no enabled primary version.`,
            );
            return;
          }
          const nonce = randomBytes(NONCE_BYTES);
          const cipher = createCipheriv(
            "aes-256-gcm",
            primary.keyMaterial,
            nonce,
          );
          cipher.setAAD(aad);
          const ciphertext = Buffer.concat([
            nonce,
            cipher.update(plaintext),
            cipher.final(),
            cipher.getAuthTag(),
          ]);
          const checksum =
            this.faults.encryptResponseCrc === true
              ? (crc32c(ciphertext) ^ 1) >>> 0
              : crc32c(ciphertext);
          this.send(response, 200, {
            name: primary.name,
            ciphertext: ciphertext.toString("base64"),
            ciphertextCrc32c: checksum,
            verifiedPlaintextCrc32c: plaintextCrc !== undefined,
            verifiedAdditionalAuthenticatedDataCrc32c: aadCrc !== undefined,
          });
          return;
        }
        case "decrypt": {
          if (method !== "POST") {
            this.sendError(response, 400, "INVALID_ARGUMENT", "POST required");
            return;
          }
          const ciphertext = this.decodeBytes(body.ciphertext);
          const aad = this.decodeBytes(body.additionalAuthenticatedData);
          if (
            !ciphertext ||
            ciphertext.length < NONCE_BYTES + TAG_BYTES ||
            !aad
          ) {
            this.sendError(
              response,
              400,
              "INVALID_ARGUMENT",
              "ciphertext and additionalAuthenticatedData must be base64",
            );
            return;
          }
          const ciphertextCrc = this.parseCrc(body.ciphertextCrc32c);
          const aadCrc = this.parseCrc(body.additionalAuthenticatedDataCrc32c);
          if (
            ciphertextCrc !== undefined &&
            ciphertextCrc !== crc32c(ciphertext)
          ) {
            this.rejectedRequests.push("decrypt:ciphertextCrc32c");
            this.sendError(
              response,
              400,
              "INVALID_ARGUMENT",
              "ciphertext CRC32C mismatch",
            );
            return;
          }
          if (aadCrc !== undefined && aadCrc !== crc32c(aad)) {
            this.rejectedRequests.push(
              "decrypt:additionalAuthenticatedDataCrc32c",
            );
            this.sendError(
              response,
              400,
              "INVALID_ARGUMENT",
              "additional authenticated data CRC32C mismatch",
            );
            return;
          }
          const key = this.state.cryptoKeys.get(matched.cryptoKey);
          if (!key) {
            this.sendError(
              response,
              404,
              "NOT_FOUND",
              `${matched.cryptoKey} not found`,
            );
            return;
          }
          const enabledVersions = [...key.versions.values()]
            .filter((version) => version.state === "ENABLED")
            .sort((left, right) => left.version - right.version);
          let plaintext: Buffer | undefined;
          for (const version of enabledVersions) {
            try {
              const nonce = ciphertext.subarray(0, NONCE_BYTES);
              const tag = ciphertext.subarray(ciphertext.length - TAG_BYTES);
              const data = ciphertext.subarray(
                NONCE_BYTES,
                ciphertext.length - TAG_BYTES,
              );
              const decipher = createDecipheriv(
                "aes-256-gcm",
                version.keyMaterial,
                nonce,
              );
              decipher.setAAD(aad);
              decipher.setAuthTag(tag);
              plaintext = Buffer.concat([
                decipher.update(data),
                decipher.final(),
              ]);
              break;
            } catch {
              // Try the next enabled version, exactly like the emulator.
            }
          }
          if (!plaintext) {
            this.rejectedRequests.push("decrypt:ciphertext");
            this.sendError(
              response,
              400,
              "INVALID_ARGUMENT",
              "Decryption failed: the ciphertext is invalid.",
            );
            return;
          }
          const checksum =
            this.faults.decryptResponseCrc === true
              ? (crc32c(plaintext) ^ 1) >>> 0
              : crc32c(plaintext);
          this.send(response, 200, {
            plaintext: plaintext.toString("base64"),
            plaintextCrc32c: checksum,
            verifiedCiphertextCrc32c: ciphertextCrc !== undefined,
            verifiedAdditionalAuthenticatedDataCrc32c: aadCrc !== undefined,
          });
          return;
        }
      }
    } catch {
      this.sendError(response, 500, "INTERNAL", "internal fixture error");
    }
  }

  private findVersion(versionName: string): FixtureVersion | undefined {
    for (const key of this.state.cryptoKeys.values()) {
      const version = key.versions.get(versionName);
      if (version) return version;
    }
    return undefined;
  }

  private async readJson(
    request: IncomingMessage,
  ): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    if (chunks.length === 0) return {};
    try {
      const parsed: unknown = JSON.parse(
        Buffer.concat(chunks).toString("utf8"),
      );
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  private decodeBytes(value: unknown): Buffer | undefined {
    if (typeof value !== "string" || value.length === 0) return undefined;
    const decoded = Buffer.from(value, "base64");
    if (decoded.toString("base64") !== value) return undefined;
    return decoded;
  }

  private parseCrc(value: unknown): number | undefined {
    const raw = isRecord(value) && "value" in value ? value.value : value;
    if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0)
      return raw <= 0xffffffff ? raw : undefined;
    if (typeof raw === "string" && /^(0|[1-9][0-9]{0,9})$/.test(raw)) {
      const parsed = Number(raw);
      return parsed <= 0xffffffff ? parsed : undefined;
    }
    return undefined;
  }

  private send(response: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body);
    response.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(payload),
    });
    response.end(payload);
  }

  private sendError(
    response: ServerResponse,
    status: number,
    statusText: string,
    message: string,
  ): void {
    this.send(response, status, {
      error: { code: status, message, status: statusText },
    });
  }
}
