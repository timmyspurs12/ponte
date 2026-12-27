// Deterministic emulator acceptance runner. No container, no network egress,
// and no Google Cloud credentials: the suite runs against the in-process REST
// fixture in tests/emulator/helpers.
import { spawnSync } from "node:child_process";

const GOOGLE_CREDENTIAL_VARIABLES = [
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_API_KEY",
  "GOOGLE_OAUTH_ACCESS_TOKEN",
  "GOOGLE_CLOUD_ACCESS_TOKEN",
  "GCLOUD_PROJECT",
  "GOOGLE_CLOUD_PROJECT",
];

for (const name of GOOGLE_CREDENTIAL_VARIABLES) {
  if (process.env[name]) {
    console.error(
      `Refusing to run emulator tests with ${name} set. The emulator test runtime must not carry Google Cloud credential material.`,
    );
    process.exit(1);
  }
}

const env = {
  ...process.env,
  NODE_ENV: "test",
  PONTE_GCP_KMS_EMULATOR_TEST: "1",
  // The application-selector guard test needs the guarded local runtime.
  PONTE_LOCAL_EVIDENCE_TEST_PROVIDER: "1",
  PONTE_LOCAL_EVIDENCE_TEST_REGISTRY_ADDRESS:
    process.env.PONTE_LOCAL_EVIDENCE_TEST_REGISTRY_ADDRESS ??
    "0x1111111111111111111111111111111111111111",
  PONTE_DEV_AUTH: "1",
  DATABASE_URL:
    process.env.DATABASE_URL ?? "postgres://localhost:5432/ponte_test",
};

const result = spawnSync(
  process.execPath,
  [
    "--import",
    "./scripts/test-server-only-stub.mjs",
    "--import",
    "tsx",
    "--test",
    "tests/emulator/gcp-kms-emulator.test.ts",
  ],
  { stdio: "inherit", env },
);
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

// Pinned-image identity rules are pure functions. They need no Docker daemon.
const identity = spawnSync(
  process.execPath,
  ["--test", "tests/emulator/image-identity.test.mjs"],
  { stdio: "inherit", env },
);
process.exit(identity.status ?? 1);
