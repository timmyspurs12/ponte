/**
 * Test-only bridge to the production-pinned Registry reader.
 *
 * The reader is constructed from the same committed manifest/build identity and fixed
 * HTTPS endpoint as production. Production resolution also requires the committed P1
 * approval record, which is pending, so this bridge currently fails closed with the
 * refusal above rather than producing operator authority. This harness changes no production configuration and
 * adds no reader constructor hook: it intercepts global fetch in this test process and
 * redirects only the exact fixed HTTPS endpoint to a numeric-loopback mock server. Any
 * other requested URL is rejected before network access.
 *
 * The bytecode fixture is built by the pinned Foundry toolchain. Its Keccak hash is
 * compared with the committed deployment manifest before the test can issue a seal.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { keccak256 } from "ethers";
import { resolveEvidenceChainReader } from "../../../src/server/evidence/chain-reader-runtime";
import { ARBITRUM_SEPOLIA_RPC_URL } from "../../../src/server/evidence/trusted-reader-config";
import type { TrustedEvidenceChainReader } from "../../../src/server/evidence/trusted-reader";
import type { MockRpcServer } from "./mock-rpc-server";

const manifest = JSON.parse(
  readFileSync(
    resolve(process.cwd(), "contracts/ponte-registry-deployment-manifest.json"),
    "utf8",
  ),
) as {
  chainId: string;
  deployment: { registryAddress: string; runtimeBytecodeHash: string };
  roles: { administrator: string; initialAttestor: string };
};

export const REGISTRY_FIXTURE = Object.freeze({
  chainId: manifest.chainId,
  registryAddress: manifest.deployment.registryAddress,
  runtimeBytecodeHash: manifest.deployment.runtimeBytecodeHash,
  administrator: manifest.roles.administrator,
  initialAttestor: manifest.roles.initialAttestor,
});

const ARTIFACT_PATH = resolve(
  process.cwd(),
  "contracts/out/PonteRouteDecisionEvidenceRegistry.sol/PonteRouteDecisionEvidenceRegistry.json",
);

let cachedRuntimeCode: string | null = null;

export function loadRegistryRuntimeCode(): string {
  if (cachedRuntimeCode) return cachedRuntimeCode;

  let artifact: { deployedBytecode?: { object?: unknown } };
  try {
    artifact = JSON.parse(readFileSync(ARTIFACT_PATH, "utf8"));
  } catch (error) {
    throw new Error(
      "Registry bytecode fixture is missing. Run npm ci --prefix contracts and npm run build --prefix contracts before the trusted-reader tests.",
      { cause: error },
    );
  }

  const raw = artifact.deployedBytecode?.object;
  if (
    typeof raw !== "string" ||
    !/^0x[0-9a-f]+$/i.test(raw) ||
    raw.length <= 2 ||
    (raw.length - 2) % 2 !== 0
  ) {
    throw new Error("Registry artifact does not contain concrete deployed bytecode");
  }

  // Foundry's artifact stores deployedBytecode.object as a 0x-prefixed string.
  // Match contracts/tools/registry-build-identity.mjs: hash the bytes as-is.
  const code = raw;
  const actualHash = keccak256(code).toLowerCase();
  if (actualHash !== REGISTRY_FIXTURE.runtimeBytecodeHash.toLowerCase()) {
    throw new Error(
      "Registry artifact hash does not match the committed manifest: " + actualHash,
    );
  }

  cachedRuntimeCode = code;
  return code;
}

let redirectActive = false;

export async function withOperatorPinnedReader<T>(
  server: MockRpcServer,
  run: (reader: TrustedEvidenceChainReader) => Promise<T>,
): Promise<T> {
  if (redirectActive)
    throw new Error("operator reader transport redirect cannot be nested");

  const loopback = new URL(server.url);
  if (loopback.protocol !== "http:" || loopback.hostname !== "127.0.0.1") {
    throw new Error("operator reader mock must use numeric IPv4 loopback HTTP");
  }

  const originalFetch = globalThis.fetch;
  if (typeof originalFetch !== "function")
    throw new Error("global fetch is unavailable in the trusted-reader test runtime");

  redirectActive = true;
  let interceptedCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestedUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (requestedUrl !== ARBITRUM_SEPOLIA_RPC_URL) {
      throw new Error("trusted-reader test blocked a non-pinned network request");
    }
    interceptedCalls += 1;
    return originalFetch(server.url, init);
  }) as typeof fetch;

  try {
    const reader = resolveEvidenceChainReader();
    if (!reader)
      throw new Error(
        "production Registry reader refused: committed configuration or the P1 registry approval gate did not pass",
      );
    const result = await run(reader);
    if (interceptedCalls === 0)
      throw new Error("trusted-reader callback completed without an RPC observation");
    return result;
  } finally {
    globalThis.fetch = originalFetch;
    redirectActive = false;
  }
}
