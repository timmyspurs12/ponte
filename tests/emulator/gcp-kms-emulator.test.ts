// Phase 1 emulator acceptance tests: deterministic in-process REST fixture.
//
// These tests never use Docker, Google Cloud credentials, or production KMS.
// They prove the test-only transport/provider contract and the production
// rejection boundary. The pinned Blackwell container runs the same acceptance
// suite in the isolated CI job (`gcp-kms-emulator-live.test.ts`).
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { KMS_PROVIDER } from "../../src/server/evidence/kms";
import {
  isLocalEvidenceRuntime,
  resolveEvidencePreparationDependencies,
} from "../../src/server/evidence/production-routing-config";
import { runGcpKmsEmulatorAcceptanceSuite } from "./helpers/gcp-kms-emulator-acceptance";
import {
  FIXTURE_CIPHERTEXT_OVERHEAD,
  GCP_KMS_EMULATOR_REST_FIXTURE_TAG,
  GcpKmsEmulatorRestFixture,
} from "./helpers/gcp-kms-emulator-rest-fixture";
import {
  assertGcpKmsEmulatorTestRuntime,
  GCP_KMS_EMULATOR_RAW_CIPHERTEXT_OVERHEAD,
  GcpKmsEmulatorRestTransport,
  GcpKmsEmulatorTestError,
} from "./helpers/gcp-kms-emulator-transport";

const fixture = new GcpKmsEmulatorRestFixture();

// Idempotent startup: the suite's own before hook may run before this file's.
let startup: Promise<void> | undefined;
const ensureStarted = (): Promise<void> => (startup ??= fixture.start());

before(async () => {
  await ensureStarted();
});

after(async () => {
  await fixture.dispose();
});

runGcpKmsEmulatorAcceptanceSuite({
  connect: async () => {
    await ensureStarted();
    return new GcpKmsEmulatorRestTransport({ baseUrl: fixture.baseUrl });
  },
  label: "emulator fixture",
  faults: fixture.faults,
});

function isTestError(error: unknown, code: string): boolean {
  return error instanceof GcpKmsEmulatorTestError && error.code === code;
}

test("fixture tag and raw ciphertext overhead match the pinned emulator contract", () => {
  assert.equal(
    GCP_KMS_EMULATOR_REST_FIXTURE_TAG,
    "gcp-kms-emulator-rest-fixture-v1",
  );
  assert.equal(FIXTURE_CIPHERTEXT_OVERHEAD, 28);
  assert.equal(
    FIXTURE_CIPHERTEXT_OVERHEAD,
    GCP_KMS_EMULATOR_RAW_CIPHERTEXT_OVERHEAD,
  );
});

test("test transport accepts only a loopback HTTP endpoint", () => {
  assert.equal(fixture.baseUrl.startsWith("http://127.0.0.1:"), true);
  const rejected = [
    "https://127.0.0.1:8080",
    "http://example.com:8080",
    "http://10.0.0.5:8080",
    "http://127.0.0.1:8080/v1",
    "http://user:pass@127.0.0.1:8080",
    "ftp://127.0.0.1:8080",
    "not a url",
  ];
  for (const baseUrl of rejected) {
    assert.throws(
      () => new GcpKmsEmulatorRestTransport({ baseUrl }),
      (error: unknown) => isTestError(error, "ENDPOINT_INVALID"),
      `expected ${baseUrl} to be rejected`,
    );
  }
});

test("test runtime guard rejects a missing opt-in and Google credential material", () => {
  const originalOptIn = process.env.PONTE_GCP_KMS_EMULATOR_TEST;
  const originalCredentials = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  try {
    delete process.env.PONTE_GCP_KMS_EMULATOR_TEST;
    assert.throws(
      () => assertGcpKmsEmulatorTestRuntime(),
      (error: unknown) => isTestError(error, "TEST_RUNTIME_REQUIRED"),
    );
    assert.throws(
      () => new GcpKmsEmulatorRestTransport({ baseUrl: fixture.baseUrl }),
      (error: unknown) => isTestError(error, "TEST_RUNTIME_REQUIRED"),
    );

    process.env.PONTE_GCP_KMS_EMULATOR_TEST = "1";
    process.env.GOOGLE_APPLICATION_CREDENTIALS =
      "/nonexistent/ponte-emulator-test-credential.json";
    assert.throws(
      () => assertGcpKmsEmulatorTestRuntime(),
      (error: unknown) => isTestError(error, "TEST_RUNTIME_REQUIRED"),
    );
    assert.throws(
      () => new GcpKmsEmulatorRestTransport({ baseUrl: fixture.baseUrl }),
      (error: unknown) => isTestError(error, "TEST_RUNTIME_REQUIRED"),
    );
  } finally {
    if (originalOptIn === undefined)
      delete process.env.PONTE_GCP_KMS_EMULATOR_TEST;
    else process.env.PONTE_GCP_KMS_EMULATOR_TEST = originalOptIn;
    if (originalCredentials === undefined)
      delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    else process.env.GOOGLE_APPLICATION_CREDENTIALS = originalCredentials;
  }
});

const localRuntimeConfigured =
  process.env.PONTE_LOCAL_EVIDENCE_TEST_PROVIDER === "1" &&
  process.env.PONTE_DEV_AUTH === "1" &&
  process.env.PONTE_LOCAL_EVIDENCE_TEST_REGISTRY_ADDRESS !== undefined;

test(
  "application selector resolves the guarded local provider, not the emulator provider",
  {
    skip: localRuntimeConfigured
      ? false
      : "local runtime guards not configured",
  },
  () => {
    assert.equal(isLocalEvidenceRuntime(), true);
    const resolved = resolveEvidencePreparationDependencies();
    assert.equal(resolved.provider.provider, KMS_PROVIDER.LOCAL_TEST_ONLY);
    assert.notEqual(resolved.provider.provider, "gcp-kms-emulator-test");
    assert.match(resolved.registryAddress, /^0x[0-9a-f]{40}$/);
  },
);

test("fixture dispose clears ephemeral key state and zeroes key material", async () => {
  assert.equal(fixture.isListening, true);
  assert.ok(fixture.cryptoKeyCount > 0);
  assert.ok(fixture.versionCount > 0);
  assert.equal(fixture.keyMaterialIsZeroed(), false);

  await fixture.dispose();

  assert.equal(fixture.isListening, false);
  assert.equal(fixture.keyRingCount, 0);
  assert.equal(fixture.cryptoKeyCount, 0);
  assert.equal(fixture.versionCount, 0);
  assert.equal(fixture.keyMaterialIsZeroed(), true);
  assert.equal(fixture.rejectedRequests.length, 0);
});
