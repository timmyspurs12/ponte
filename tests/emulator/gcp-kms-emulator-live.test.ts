// Phase 1 emulator acceptance tests against the pinned Blackwell container.
//
// Runs ONLY inside the isolated CI job. `scripts/emulator/run-gcp-kms-emulator-container-tests.mjs`
// starts one ephemeral, in-memory, credential-free container and points
// `PONTE_GCP_KMS_EMULATOR_BASE_URL` at it. The same acceptance suite as the
// deterministic fixture proves the real emulator's observable REST contract.
// Emulator encryption is never genuine Google Cloud KMS encryption.
import assert from "node:assert/strict";
import test from "node:test";
import { runGcpKmsEmulatorAcceptanceSuite } from "./helpers/gcp-kms-emulator-acceptance";
import { GcpKmsEmulatorRestTransport } from "./helpers/gcp-kms-emulator-transport";

const baseUrl = process.env.PONTE_GCP_KMS_EMULATOR_BASE_URL;
if (!baseUrl) {
  throw new Error(
    "PONTE_GCP_KMS_EMULATOR_BASE_URL is required for the live emulator suite",
  );
}

test("pinned emulator endpoint is loopback and healthy", async () => {
  const url = new URL(baseUrl);
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.protocol, "http:");
  const response = await fetch(`${url.origin}/healthz`, {
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.ok, true);
  await response.arrayBuffer();
});

runGcpKmsEmulatorAcceptanceSuite({
  connect: async () => new GcpKmsEmulatorRestTransport({ baseUrl }),
  label: "blackwell gcp-kms-emulator v0.12.0 REST endpoint",
});
