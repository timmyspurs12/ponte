// Pinned identity of the published GCP KMS emulator image, and the checks that
// fail closed when a pulled image does not match it. Pure functions only: no
// Docker calls here, so every rule can be tested without a daemon.
//
// The digest is the value reported for the published v0.12.0 image. It was
// NOT independently re-pulled or verified in the authoring sandbox (no Docker
// daemon, ghcr.io unreachable). The runner pulls by this digest and fails
// closed on any mismatch, so a wrong value cannot silently select other content.
// Nothing here verifies a publisher signature; the upstream tag is unsigned and
// no signature or provenance attestation was checked.

export const GCP_KMS_EMULATOR_IMAGE_REPOSITORY =
  "ghcr.io/blackwell-systems/gcp-kms-emulator-rest";
export const GCP_KMS_EMULATOR_IMAGE_DIGEST =
  "sha256:699c5931862b5b4f27d46e7b4cea71a832479c409f171589b0fca8c61b2369f0";
export const GCP_KMS_EMULATOR_IMAGE_REF = `${GCP_KMS_EMULATOR_IMAGE_REPOSITORY}@${GCP_KMS_EMULATOR_IMAGE_DIGEST}`;

// From the upstream Dockerfile at tag v0.12.0: ENTRYPOINT ["/app/server"], USER kmsmock.
export const EXPECTED_ENTRYPOINT = ["/app/server"];
export const EXPECTED_USER = "kmsmock";
export const EXPECTED_RELEASE = "v0.12.0";
// Server startup log line for tag v0.12.0 (buildinfo prefixes "v" to the tag).
export const EXPECTED_VERSION_LINE = "GCP KMS Emulator v0.12.0 (REST API)";
// Persistence is enabled only when this variable is set. Setting it writes key
// material to disk, so the runner must refuse it.
export const FORBIDDEN_ENVIRONMENT = ["GCP_KMS_DATA_DIR"];

export class ImageIdentityError extends Error {}

/** Parses `docker version --format {{.Server.Os}}/{{.Server.Arch}}`. */
export function parseHostPlatform(text) {
  const match = /^([a-z0-9]+)\/([a-z0-9_]+)$/.exec(String(text ?? "").trim());
  if (!match) {
    throw new ImageIdentityError(
      `Cannot read the Docker daemon platform (got ${JSON.stringify(String(text ?? "").trim())}). Refusing to start.`,
    );
  }
  return { os: match[1], arch: match[2] };
}

/**
 * Validates the parsed output of `docker image inspect <ref>` (a one-element
 * array) against the pinned identity and the Docker daemon platform.
 * Returns a metadata summary, or throws ImageIdentityError.
 */
export function validateImageInspect(inspect, host) {
  if (!Array.isArray(inspect) || inspect.length !== 1 || !inspect[0]) {
    throw new ImageIdentityError(
      "Image inspection did not return exactly one image. Refusing to start.",
    );
  }
  const image = inspect[0];

  const repoDigests = Array.isArray(image.RepoDigests) ? image.RepoDigests : [];
  if (!repoDigests.includes(GCP_KMS_EMULATOR_IMAGE_REF)) {
    throw new ImageIdentityError(
      `Pulled image does not carry the pinned digest ${GCP_KMS_EMULATOR_IMAGE_DIGEST}. ` +
        `RepoDigests: ${repoDigests.join(", ") || "none"}. Refusing to start.`,
    );
  }

  if (image.Os !== "linux" || host.os !== "linux") {
    throw new ImageIdentityError(
      `Unsupported platform: image ${image.Os}, daemon ${host.os}. Refusing to start.`,
    );
  }
  if (image.Architecture !== host.arch) {
    throw new ImageIdentityError(
      `Image architecture ${image.Architecture} does not match the Docker daemon architecture ${host.arch}. Refusing to start.`,
    );
  }

  const config = image.Config ?? {};
  const entrypoint = Array.isArray(config.Entrypoint)
    ? config.Entrypoint
    : null;
  if (JSON.stringify(entrypoint) !== JSON.stringify(EXPECTED_ENTRYPOINT)) {
    throw new ImageIdentityError(
      `Unexpected entrypoint ${JSON.stringify(entrypoint)}; expected ${JSON.stringify(EXPECTED_ENTRYPOINT)}. Refusing to start.`,
    );
  }

  if (config.User !== EXPECTED_USER) {
    throw new ImageIdentityError(
      `Unexpected image user ${JSON.stringify(config.User ?? "")}; expected ${EXPECTED_USER} (non-root). Refusing to start.`,
    );
  }

  const env = Array.isArray(config.Env) ? config.Env : [];
  for (const name of FORBIDDEN_ENVIRONMENT) {
    if (env.some((entry) => entry.startsWith(`${name}=`))) {
      throw new ImageIdentityError(
        `The image sets ${name}, which would persist key material. Refusing to start.`,
      );
    }
  }

  return {
    reference: GCP_KMS_EMULATOR_IMAGE_REF,
    digest: GCP_KMS_EMULATOR_IMAGE_DIGEST,
    release: EXPECTED_RELEASE,
    os: image.Os,
    architecture: image.Architecture,
    entrypoint,
    user: config.User,
  };
}

/** Checks the container's startup log for the expected release line. */
export function validateStartupLog(logText) {
  if (!String(logText ?? "").includes(EXPECTED_VERSION_LINE)) {
    throw new ImageIdentityError(
      `Emulator startup log does not contain "${EXPECTED_VERSION_LINE}". The running image is not the pinned release. Refusing to continue.`,
    );
  }
  return EXPECTED_RELEASE;
}
