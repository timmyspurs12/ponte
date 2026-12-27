// Unit tests for the pinned emulator image identity. No Docker, no network.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EXPECTED_VERSION_LINE,
  GCP_KMS_EMULATOR_IMAGE_DIGEST,
  GCP_KMS_EMULATOR_IMAGE_REF,
  ImageIdentityError,
  parseHostPlatform,
  validateImageInspect,
  validateStartupLog,
} from "../../scripts/emulator/image-identity.mjs";

const HOST = { os: "linux", arch: "amd64" };

function goodImage(overrides = {}) {
  return {
    RepoDigests: [GCP_KMS_EMULATOR_IMAGE_REF],
    Os: "linux",
    Architecture: "amd64",
    Config: {
      Entrypoint: ["/app/server"],
      User: "kmsmock",
      Env: ["PATH=/usr/local/bin:/usr/bin", "GCP_KMS_LOG_LEVEL=info"],
    },
    ...overrides,
  };
}

function expectIdentityError(fn, pattern) {
  assert.throws(fn, (error) => {
    assert.ok(
      error instanceof ImageIdentityError,
      `expected ImageIdentityError, got ${error}`,
    );
    assert.match(error.message, pattern);
    return true;
  });
}

describe("pinned identity", () => {
  it("references the image by immutable digest, never by the mutable tag", () => {
    assert.match(GCP_KMS_EMULATOR_IMAGE_DIGEST, /^sha256:[0-9a-f]{64}$/);
    assert.equal(
      GCP_KMS_EMULATOR_IMAGE_REF,
      "ghcr.io/blackwell-systems/gcp-kms-emulator-rest@sha256:699c5931862b5b4f27d46e7b4cea71a832479c409f171589b0fca8c61b2369f0",
    );
    assert.doesNotMatch(GCP_KMS_EMULATOR_IMAGE_REF, /:0\.12\.0/);
  });
});

describe("parseHostPlatform", () => {
  it("reads os and arch from the daemon platform", () => {
    assert.deepEqual(parseHostPlatform("linux/amd64\n"), {
      os: "linux",
      arch: "amd64",
    });
  });

  it("refuses unreadable output", () => {
    expectIdentityError(
      () => parseHostPlatform(""),
      /Cannot read the Docker daemon platform/,
    );
    expectIdentityError(
      () => parseHostPlatform("garbage"),
      /Cannot read the Docker daemon platform/,
    );
  });
});

describe("validateImageInspect", () => {
  it("accepts an image that matches every pinned property", () => {
    const identity = validateImageInspect([goodImage()], HOST);
    assert.equal(identity.digest, GCP_KMS_EMULATOR_IMAGE_DIGEST);
    assert.equal(identity.release, "v0.12.0");
    assert.equal(identity.architecture, "amd64");
    assert.deepEqual(identity.entrypoint, ["/app/server"]);
    assert.equal(identity.user, "kmsmock");
  });

  it("rejects a pull whose digests do not include the pinned one", () => {
    const other =
      "ghcr.io/blackwell-systems/gcp-kms-emulator-rest@sha256:" +
      "0".repeat(64);
    expectIdentityError(
      () => validateImageInspect([goodImage({ RepoDigests: [other] })], HOST),
      /does not carry the pinned digest/,
    );
    expectIdentityError(
      () => validateImageInspect([goodImage({ RepoDigests: [] })], HOST),
      /does not carry the pinned digest/,
    );
  });

  it("rejects a missing or ambiguous inspection result", () => {
    expectIdentityError(
      () => validateImageInspect([], HOST),
      /exactly one image/,
    );
    expectIdentityError(
      () => validateImageInspect(undefined, HOST),
      /exactly one image/,
    );
    expectIdentityError(
      () => validateImageInspect([goodImage(), goodImage()], HOST),
      /exactly one image/,
    );
  });

  it("rejects an architecture that differs from the daemon", () => {
    expectIdentityError(
      () => validateImageInspect([goodImage({ Architecture: "arm64" })], HOST),
      /architecture arm64 does not match/,
    );
  });

  it("rejects a non-linux image or daemon", () => {
    expectIdentityError(
      () => validateImageInspect([goodImage({ Os: "windows" })], HOST),
      /Unsupported platform/,
    );
    expectIdentityError(
      () =>
        validateImageInspect([goodImage()], { os: "darwin", arch: "amd64" }),
      /Unsupported platform/,
    );
  });

  it("rejects an unexpected entrypoint", () => {
    const image = goodImage();
    image.Config.Entrypoint = ["/bin/sh", "-c"];
    expectIdentityError(
      () => validateImageInspect([image], HOST),
      /Unexpected entrypoint/,
    );
    image.Config.Entrypoint = null;
    expectIdentityError(
      () => validateImageInspect([image], HOST),
      /Unexpected entrypoint/,
    );
  });

  it("rejects a root or unknown user", () => {
    expectIdentityError(
      () =>
        validateImageInspect(
          [
            goodImage({
              Config: { Entrypoint: ["/app/server"], User: "root", Env: [] },
            }),
          ],
          HOST,
        ),
      /Unexpected image user/,
    );
    expectIdentityError(
      () =>
        validateImageInspect(
          [goodImage({ Config: { Entrypoint: ["/app/server"], Env: [] } })],
          HOST,
        ),
      /Unexpected image user/,
    );
  });

  it("rejects an image that sets GCP_KMS_DATA_DIR (would persist key material)", () => {
    const image = goodImage();
    image.Config.Env.push("GCP_KMS_DATA_DIR=/data");
    expectIdentityError(
      () => validateImageInspect([image], HOST),
      /would persist key material/,
    );
  });
});

describe("validateStartupLog", () => {
  it("accepts the pinned release line", () => {
    assert.equal(
      validateStartupLog(`2026/12/27 07:00:00 ${EXPECTED_VERSION_LINE}\n`),
      "v0.12.0",
    );
  });

  it("rejects logs without the release line, including empty logs", () => {
    expectIdentityError(
      () => validateStartupLog("GCP KMS Emulator v0.11.0 (REST API)"),
      /not the pinned release/,
    );
    expectIdentityError(() => validateStartupLog(""), /not the pinned release/);
    expectIdentityError(
      () => validateStartupLog(undefined),
      /not the pinned release/,
    );
  });
});
