// Isolated, credential-free Blackwell GCP KMS emulator CI runner.
//
// Starts ONE ephemeral container with in-memory state (GCP_KMS_DATA_DIR is
// deliberately never set, so no plaintext key state file exists), waits for
// its REST health endpoint, runs the live acceptance suite, and destroys the
// container on every exit path: success, test failure, startup failure,
// health failure, and SIGINT/SIGTERM.
//
// Every failure is thrown and handled by one `finally` cleanup. Calling
// process.exit() inside the lifecycle would skip `finally` and leak the
// container, so the only process.exit() is at the very end of main().
// The runner never reads production credentials and never uploads artifacts.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import process from "node:process";
import {
  GCP_KMS_EMULATOR_IMAGE_REF,
  ImageIdentityError,
  parseHostPlatform,
  validateImageInspect,
  validateStartupLog,
} from "./image-identity.mjs";

/**
 * Exact pinned artifact reference: the immutable digest of the published
 * v0.12.0 image. See image-identity.mjs for the pin's provenance and limits.
 */
export const GCP_KMS_EMULATOR_REST_IMAGE = GCP_KMS_EMULATOR_IMAGE_REF;

const DOCKER = process.env.PONTE_EMULATOR_DOCKER_BIN || "docker";
const CONTAINER_NAME = `ponte-gcp-kms-emulator-${process.pid}`;
const START_TIMEOUT_MS = 60_000;
const HEALTH_TIMEOUT_MS = 30_000;
const GOOGLE_CREDENTIAL_VARIABLES = [
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_API_KEY",
  "GOOGLE_OAUTH_ACCESS_TOKEN",
  "GOOGLE_CLOUD_ACCESS_TOKEN",
  "GCLOUD_PROJECT",
  "GOOGLE_CLOUD_PROJECT",
];

class EmulatorRunnerError extends Error {}

/** The live `node --test` child, tracked so signals and cleanup can stop it. */
let liveTestChild;
/** Set only once `docker run` has been spawned; cleanup is a no-op before that. */
let containerStarted = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Removes the container. Returns false if removal itself failed. */
function destroyContainer() {
  // Preflight failures (no Docker, bad credentials) happen before any
  // container exists. There is nothing to remove, so do not report a failure.
  if (!containerStarted) return true;
  const removal = spawnSync(DOCKER, ["rm", "-f", CONTAINER_NAME], {
    stdio: "ignore",
  });
  if (removal.error || removal.status !== 0) {
    console.error(
      `::error::Failed to destroy emulator container ${CONTAINER_NAME}. Remove it manually.`,
    );
    return false;
  }
  console.log(`Emulator container ${CONTAINER_NAME} destroyed.`);
  return true;
}

function assertNoGoogleCredentials() {
  for (const name of GOOGLE_CREDENTIAL_VARIABLES) {
    if (process.env[name]) {
      throw new EmulatorRunnerError(
        `${name} must not be set. The isolated emulator job never carries Google Cloud credential material.`,
      );
    }
  }
}

function assertDockerAvailable() {
  const version = spawnSync(
    DOCKER,
    ["version", "--format", "{{.Server.Version}}"],
    {
      encoding: "utf8",
    },
  );
  if (version.error || version.status !== 0) {
    throw new EmulatorRunnerError(
      "A running Docker daemon is required for the isolated emulator job. Install or start Docker and retry.",
    );
  }
}

/**
 * Pulls the pinned digest and verifies the local image before any container
 * starts. Every failure throws, so the container is never started.
 */
function verifyPinnedImage() {
  const pull = spawnSync(DOCKER, ["pull", GCP_KMS_EMULATOR_REST_IMAGE], {
    encoding: "utf8",
  });
  if (pull.error || pull.status !== 0) {
    throw new EmulatorRunnerError(
      `Failed to pull the pinned emulator image ${GCP_KMS_EMULATOR_REST_IMAGE}. Refusing to start.`,
    );
  }

  const platform = spawnSync(
    DOCKER,
    ["version", "--format", "{{.Server.Os}}/{{.Server.Arch}}"],
    { encoding: "utf8" },
  );
  if (platform.error || platform.status !== 0) {
    throw new EmulatorRunnerError(
      "Cannot read the Docker daemon platform. Refusing to start.",
    );
  }

  const inspect = spawnSync(
    DOCKER,
    ["image", "inspect", GCP_KMS_EMULATOR_REST_IMAGE],
    { encoding: "utf8" },
  );
  if (inspect.error || inspect.status !== 0) {
    throw new EmulatorRunnerError(
      "Cannot inspect the pinned emulator image. Refusing to start.",
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(inspect.stdout);
  } catch {
    throw new EmulatorRunnerError(
      "Image inspection returned unreadable output. Refusing to start.",
    );
  }

  try {
    const identity = validateImageInspect(
      parsed,
      parseHostPlatform(platform.stdout),
    );
    console.log(`Emulator image: ${identity.reference}`);
    console.log(`Emulator image digest (verified): ${identity.digest}`);
    console.log(
      `Emulator image: ${identity.release}, ${identity.os}/${identity.architecture}, entrypoint ${JSON.stringify(identity.entrypoint)}, user ${identity.user}`,
    );
    return identity;
  } catch (error) {
    if (error instanceof ImageIdentityError) {
      throw new EmulatorRunnerError(error.message);
    }
    throw error;
  }
}

/** Starts the container detached from the test process; output is kept for diagnostics. */
function startContainer(logChunks) {
  containerStarted = true;
  const container = spawn(
    DOCKER,
    [
      "run",
      "--rm",
      "--pull",
      "never",
      "--name",
      CONTAINER_NAME,
      // Loopback-only, ephemeral host port; container port is the REST default.
      "-p",
      "127.0.0.1::8080",
      GCP_KMS_EMULATOR_REST_IMAGE,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  for (const stream of [container.stdout, container.stderr]) {
    stream?.on("data", (chunk) => {
      if (logChunks.length < 200) logChunks.push(Buffer.from(chunk));
    });
  }
  container.on("error", () => {
    // Surfaced by the port/health waits below; cleanup still runs in finally.
  });
  return container;
}

async function waitForPublishedPort(container) {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const lookup = spawnSync(DOCKER, ["port", CONTAINER_NAME, "8080/tcp"], {
      encoding: "utf8",
    });
    const lastLine = (lookup.stdout ?? "").trim().split("\n").pop() ?? "";
    const match = /:(\d+)$/.exec(lastLine);
    if (lookup.status === 0 && match) return match[1];
    if (container.exitCode !== null) break;
    await sleep(500);
  }
  throw new EmulatorRunnerError(
    "The emulator container never published its REST port.",
  );
}

async function waitForHealthy(container, baseUrl) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/healthz`, {
        signal: AbortSignal.timeout(2_000),
      });
      const ok = response.ok;
      await response.arrayBuffer();
      if (ok) return;
    } catch {
      // Keep polling until the deadline.
    }
    if (container.exitCode !== null) break;
    await sleep(500);
  }
  throw new EmulatorRunnerError(
    `The emulator never became healthy at ${baseUrl}.`,
  );
}

/** Confirms the running container printed the pinned release line. */
function verifyRunningRelease() {
  const logs = spawnSync(DOCKER, ["logs", CONTAINER_NAME], {
    encoding: "utf8",
  });
  if (logs.error || logs.status !== 0) {
    throw new EmulatorRunnerError(
      "Cannot read the emulator container logs to confirm its release. Refusing to continue.",
    );
  }
  try {
    validateStartupLog(`${logs.stdout ?? ""}${logs.stderr ?? ""}`);
  } catch (error) {
    if (error instanceof ImageIdentityError) {
      throw new EmulatorRunnerError(error.message);
    }
    throw error;
  }
}

async function runLiveSuite(baseUrl) {
  const env = {
    ...process.env,
    NODE_ENV: "test",
    PONTE_GCP_KMS_EMULATOR_TEST: "1",
    PONTE_GCP_KMS_EMULATOR_BASE_URL: baseUrl,
  };
  const test = (liveTestChild = spawn(
    process.execPath,
    [
      "--import",
      "./scripts/test-server-only-stub.mjs",
      "--import",
      "tsx",
      "--test",
      "tests/emulator/gcp-kms-emulator-live.test.ts",
    ],
    { stdio: "inherit", env },
  ));
  const [code, signal] = await once(test, "exit");
  if (signal) return 1;
  return typeof code === "number" ? code : 1;
}

async function main() {
  let exitCode = 1;
  let container;
  // Signals run the same cleanup, then exit. Only the signal handler exits
  // early, and it cleans up first.
  const onSignal = (signal) => {
    console.error(
      `Received ${signal}; stopping suite and destroying emulator container.`,
    );
    if (liveTestChild && liveTestChild.exitCode === null)
      liveTestChild.kill("SIGTERM");
    destroyContainer();
    process.exit(128 + (signal === "SIGINT" ? 2 : 15));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    assertNoGoogleCredentials();
    assertDockerAvailable();
    verifyPinnedImage();
    const logChunks = [];
    container = startContainer(logChunks);
    const port = await waitForPublishedPort(container);
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealthy(container, baseUrl);
    verifyRunningRelease();
    console.log(`Emulator REST endpoint: ${baseUrl}`);
    console.log(
      "Emulator key state: in-memory only (GCP_KMS_DATA_DIR is unset).",
    );
    exitCode = await runLiveSuite(baseUrl);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`::error::${message}`);
    exitCode = 1;
  } finally {
    const destroyed = destroyContainer();
    // The `docker run` client stays attached if removal failed; kill it so
    // the runner cannot hang until the CI job timeout.
    if (container && container.exitCode === null) container.kill("SIGTERM");
    if (liveTestChild && liveTestChild.exitCode === null)
      liveTestChild.kill("SIGTERM");
    if (!destroyed) exitCode = 1;
  }
  return exitCode;
}

const code = await main();
process.exit(code);
