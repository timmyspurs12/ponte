import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  ARBITRUM_SEPOLIA_CHAIN_ID,
  EXPECTED_BUILD_CONFIGURATION,
} from "./registry-deployment-constants.mjs";
import {
  keccak256Hex,
  readRegistryBuildIdentity,
} from "./registry-build-identity.mjs";
import {
  DeploymentManifestValidationError,
  assertManifestMatchesBuildIdentity,
  validateDeploymentManifest,
} from "./registry-deployment-manifest.mjs";
import {
  createFetchRpcClient,
  parseVerifierArguments,
  REGISTRY_EVENT_TOPICS,
  REGISTRY_INTERFACE_SELECTORS,
  RegistryRpcError,
  appendNotCheckedUnique,
  applyEndpointComparisonResult,
  compareRegistryVerificationResults,
  verifyRegistryDeployment,
} from "./verify-registry-deployment.mjs";

const ADMINISTRATOR = "0x1111111111111111111111111111111111111111";
const INITIAL_ATTESTOR = "0x2222222222222222222222222222222222222222";
const REGISTRY_ADDRESS = "0x3333333333333333333333333333333333333333";
const TRANSACTION_HASH = "0x" + "4".repeat(64);
const DEPLOYMENT_BLOCK_HASH = "0x" + "6".repeat(64);
const FINALIZED_BLOCK_HASH = "0x" + "7".repeat(64);
const ABI_HASH = "0x" + "5".repeat(64);
const DEMO_RUNTIME_BYTECODE = "0x6001600055";
const CREATION_BYTECODE = "0x60006000";
const FINALIZED_BLOCK_NUMBER = "13000";
const VERIFY_OPTIONS = { creationBytecode: CREATION_BYTECODE };

function fixtureManifest(
  runtimeBytecodeHash = keccak256Hex(
    Buffer.from(DEMO_RUNTIME_BYTECODE.slice(2), "hex"),
  ),
) {
  return {
    manifestVersion: 1,
    chainId: ARBITRUM_SEPOLIA_CHAIN_ID,
    contract: {
      name: "PonteRouteDecisionEvidenceRegistry",
      version: "1.0.0",
    },
    deployment: {
      registryAddress: REGISTRY_ADDRESS,
      transactionHash: TRANSACTION_HASH,
      blockNumber: "12345",
      runtimeBytecodeHash,
    },
    roles: {
      administrator: ADMINISTRATOR,
      initialAttestor: INITIAL_ATTESTOR,
    },
    build: {
      solidityCompiler: EXPECTED_BUILD_CONFIGURATION.solidityCompiler,
      optimizer: { ...EXPECTED_BUILD_CONFIGURATION.optimizer },
      evmVersion: EXPECTED_BUILD_CONFIGURATION.evmVersion,
      viaIR: EXPECTED_BUILD_CONFIGURATION.viaIR,
      runtimeBytecodeHashAlgorithm:
        EXPECTED_BUILD_CONFIGURATION.runtimeBytecodeHashAlgorithm,
      runtimeBytecodeHash,
    },
    abi: {
      version: 1,
      hashAlgorithm: "sha256",
      hash: ABI_HASH,
    },
    sourceVerification: {
      status: "not_submitted",
      url: null,
    },
  };
}

function abiAddress(address) {
  return "0x" + "0".repeat(24) + address.slice(2).toLowerCase();
}

function abiBoolean(value) {
  return "0x" + "0".repeat(63) + (value ? "1" : "0");
}

function topicAddress(address) {
  return abiAddress(address);
}

function makeConstructorLogs(overrides = {}) {
  const adminLog = {
    address: REGISTRY_ADDRESS,
    topics: [
      REGISTRY_EVENT_TOPICS.adminTransferred,
      topicAddress("0x" + "0".repeat(40)),
      topicAddress(ADMINISTRATOR),
    ],
    data: "0x",
    blockNumber: "0x3039",
    transactionIndex: "0x0",
    logIndex: "0x0",
    blockHash: DEPLOYMENT_BLOCK_HASH,
    transactionHash: TRANSACTION_HASH,
  };
  const attestorLog = {
    address: REGISTRY_ADDRESS,
    topics: [
      REGISTRY_EVENT_TOPICS.attestorSet,
      topicAddress(INITIAL_ATTESTOR),
    ],
    data: abiBoolean(true),
    blockNumber: "0x3039",
    transactionIndex: "0x0",
    logIndex: "0x1",
    blockHash: DEPLOYMENT_BLOCK_HASH,
    transactionHash: TRANSACTION_HASH,
  };
  return overrides.constructorLogs ?? [adminLog, attestorLog];
}

function successfulRpc(overrides = {}) {
  const calls = [];
  const constructorLogs = makeConstructorLogs(overrides);
  const historyLogs = overrides.historyLogs ?? constructorLogs;
  const expectedInput =
    CREATION_BYTECODE +
    abiAddress(ADMINISTRATOR).slice(2) +
    abiAddress(INITIAL_ATTESTOR).slice(2);

  const rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === "eth_chainId") return overrides.chainId ?? "0x66eee";

    if (method === "eth_getTransactionReceipt") {
      if (Object.hasOwn(overrides, "receipt")) return overrides.receipt;
      return {
        transactionHash: overrides.receiptTransactionHash ?? TRANSACTION_HASH,
        status: overrides.receiptStatus ?? "0x1",
        contractAddress: overrides.receiptContractAddress ?? REGISTRY_ADDRESS,
        blockNumber: overrides.receiptBlockNumber ?? "0x3039",
        blockHash: Object.hasOwn(overrides, "receiptBlockHash")
          ? overrides.receiptBlockHash
          : DEPLOYMENT_BLOCK_HASH,
        logs: overrides.receiptLogs ?? constructorLogs,
      };
    }

    if (method === "eth_getTransactionByHash") {
      if (Object.hasOwn(overrides, "transaction")) return overrides.transaction;
      return {
        hash: overrides.transactionHash ?? TRANSACTION_HASH,
        from: "0x" + "8".repeat(40),
        to: Object.hasOwn(overrides, "transactionTo")
          ? overrides.transactionTo
          : null,
        input: overrides.transactionInput ?? expectedInput,
        blockNumber: overrides.transactionBlockNumber ?? "0x3039",
        blockHash: overrides.transactionBlockHash ?? DEPLOYMENT_BLOCK_HASH,
      };
    }

    if (method === "eth_getBlockByNumber") {
      const tag = params[0];
      const finalizedBlock = overrides.finalizedBlock ?? {
        number: "0x32c8",
        hash: FINALIZED_BLOCK_HASH,
      };
      if (tag === "finalized") return finalizedBlock;
      if (tag === "0x3039") {
        if (Object.hasOwn(overrides, "canonicalBlock")) {
          return overrides.canonicalBlock;
        }
        return {
          number: overrides.canonicalBlockNumber ?? "0x3039",
          hash: Object.hasOwn(overrides, "canonicalBlockHash")
            ? overrides.canonicalBlockHash
            : DEPLOYMENT_BLOCK_HASH,
        };
      }
      if (tag === finalizedBlock.number) {
        return {
          number: finalizedBlock.number,
          hash: overrides.pinnedBlockHash ?? finalizedBlock.hash,
        };
      }
      throw new Error("unexpected test block tag: " + tag);
    }

    if (method === "eth_getCode") {
      if (overrides.archiveStateFailure && params[1] === "0x3039") {
        throw new RegistryRpcError("RPC_ARCHIVE_STATE_UNAVAILABLE", {
          category: "archive_state_unavailable",
          providerCode: -32000,
          message:
            "The RPC provider cannot serve historical state at the requested block. Use an archive-capable endpoint.",
        });
      }
      if (params[1] === "0x3039") {
        return overrides.codeAtDeployment ?? overrides.code ?? DEMO_RUNTIME_BYTECODE;
      }
      return overrides.codeAtFinalized ?? overrides.code ?? DEMO_RUNTIME_BYTECODE;
    }

    if (method === "eth_getLogs") {
      return historyLogs;
    }

    if (method === "eth_call") {
      if (params[0].to !== REGISTRY_ADDRESS) {
        throw new Error("eth_call must target the Registry contract");
      }
      const data = params[0].data;
      if (data === REGISTRY_INTERFACE_SELECTORS.admin) {
        return overrides.administrator ?? abiAddress(ADMINISTRATOR);
      }
      if (data === REGISTRY_INTERFACE_SELECTORS.pendingAdmin) {
        return overrides.pendingAdmin ?? abiAddress("0x" + "0".repeat(40));
      }
      if (data.startsWith(REGISTRY_INTERFACE_SELECTORS.isAttestor)) {
        const account = "0x" + data.slice(-40);
        if (account === ADMINISTRATOR) {
          return overrides.administratorAttestor ?? abiBoolean(false);
        }
        if (account === INITIAL_ATTESTOR) {
          return overrides.attestor ?? abiBoolean(true);
        }
        if (account === overrides.extraAttestorAddress) {
          return abiBoolean(overrides.extraAttestorValue ?? false);
        }
        return abiBoolean(false);
      }
      if (data.startsWith(REGISTRY_INTERFACE_SELECTORS.evidenceHead)) {
        return overrides.evidenceHead ?? "0x" + "0".repeat(128);
      }
      throw new Error("unexpected test calldata");
    }
    throw new Error("unexpected test method: " + method);
  };
  return { rpc, calls };
}

test("the published JSON schema pins the V1 chain, contract, and build settings", () => {
  const schema = JSON.parse(
    readFileSync("ponte-registry-deployment-manifest.schema.json", "utf8"),
  );
  assert.equal(schema.properties.manifestVersion.const, 1);
  assert.equal(schema.properties.chainId.const, ARBITRUM_SEPOLIA_CHAIN_ID);
  assert.equal(
    schema.properties.contract.properties.name.const,
    "PonteRouteDecisionEvidenceRegistry",
  );
  assert.equal(
    schema.properties.build.properties.solidityCompiler.const,
    "0.8.28+commit.7893614a",
  );
  assert.equal(
    schema.properties.build.properties.optimizer.properties.runs.const,
    200,
  );
});

test("Foundry configuration explicitly pins the manifest EVM target", () => {
  const foundryToml = readFileSync("foundry.toml", "utf8");
  assert.match(foundryToml, /^evm_version = "prague"$/m);
  assert.equal(EXPECTED_BUILD_CONFIGURATION.evmVersion, "prague");
});

test("reads the pinned Foundry registry build identity", () => {
  const identity = readRegistryBuildIdentity();
  assert.equal(identity.contract.name, "PonteRouteDecisionEvidenceRegistry");
  assert.equal(identity.compiler, "0.8.28+commit.7893614a");
  assert.deepEqual(identity.optimizer, { enabled: true, runs: 200 });
  assert.equal(identity.evmVersion, "prague");
  assert.equal(identity.viaIR, false);
  assert.equal(
    identity.creationBytecodeHash,
    "0x940b3099535852d50430c006678e4d35aafd493e6659bda1250e5f6ea9d56573",
  );
  assert.equal(
    identity.runtimeBytecodeHash,
    "0x4ee5b039c8cc55805c1b22d97eab5f3165693c3baa8bffb11d540c7fc0483345",
  );
  assert.equal(identity.runtimeBytecodeBytes, 2131);
  assert.equal(
    identity.abi.hash,
    "0x57b13e4d181c4ccdd584a71cf26fe8277fb34cc991b5d59b591ba630cc82e88a",
  );
});

test("strict manifest accepts only a complete canonical test fixture", () => {
  const manifest = validateDeploymentManifest(fixtureManifest());
  assert.equal(manifest.chainId, ARBITRUM_SEPOLIA_CHAIN_ID);
  assert.equal(manifest.roles.administrator, ADMINISTRATOR);
  assert.equal(manifest.sourceVerification.url, null);
});

test("manifest matches the local artifact only when every build identity field agrees", () => {
  const identity = readRegistryBuildIdentity();
  const fixture = fixtureManifest(identity.runtimeBytecodeHash);
  fixture.abi = { ...identity.abi };
  fixture.build = {
    solidityCompiler: identity.compiler,
    optimizer: { ...identity.optimizer },
    evmVersion: identity.evmVersion,
    viaIR: identity.viaIR,
    runtimeBytecodeHashAlgorithm: identity.runtimeBytecodeHashAlgorithm,
    runtimeBytecodeHash: identity.runtimeBytecodeHash,
  };
  const manifest = assertManifestMatchesBuildIdentity(fixture, identity);
  assert.equal(
    manifest.deployment.runtimeBytecodeHash,
    identity.runtimeBytecodeHash,
  );

  fixture.abi.hash = ABI_HASH;
  assert.throws(
    () => assertManifestMatchesBuildIdentity(fixture, identity),
    (error) =>
      error instanceof DeploymentManifestValidationError &&
      error.code === "MANIFEST_BUILD_IDENTITY_MISMATCH",
  );
});

test("manifest rejects wrong chain, malformed roles, missing transaction data, and inconsistent hashes", () => {
  const cases = [
    [
      "wrong chain",
      (manifest) => (manifest.chainId = "1"),
      "MANIFEST_CHAIN_ID_MISMATCH",
    ],
    [
      "zero administrator",
      (manifest) => (manifest.roles.administrator = `0x${"0".repeat(40)}`),
      "ROLES_ADMINISTRATOR_ZERO_ADDRESS",
    ],
    [
      "same roles",
      (manifest) => (manifest.roles.initialAttestor = ADMINISTRATOR),
      "ROLES_MUST_BE_SEPARATED",
    ],
    [
      "malformed registry",
      (manifest) => (manifest.deployment.registryAddress = "0x1234"),
      "DEPLOYMENT_REGISTRY_ADDRESS_INVALID_ADDRESS",
    ],
    [
      "missing transaction",
      (manifest) => delete manifest.deployment.transactionHash,
      "DEPLOYMENT_UNEXPECTED_OR_MISSING_FIELDS",
    ],
    [
      "inconsistent runtime hash",
      (manifest) =>
        (manifest.build.runtimeBytecodeHash = `0x${"6".repeat(64)}`),
      "RUNTIME_BYTECODE_HASH_INCONSISTENT",
    ],
  ];

  for (const [, mutate, expectedCode] of cases) {
    const manifest = fixtureManifest();
    mutate(manifest);
    assert.throws(
      () => validateDeploymentManifest(manifest),
      (error) =>
        error instanceof DeploymentManifestValidationError &&
        error.code === expectedCode,
    );
  }
});

test("manifest rejects noncanonical source verification metadata", () => {
  const manifest = fixtureManifest();
  manifest.sourceVerification = {
    status: "verified",
    url: "http://example.test/registry",
  };
  assert.throws(
    () => validateDeploymentManifest(manifest),
    (error) =>
      error instanceof DeploymentManifestValidationError &&
      error.code === "SOURCE_VERIFICATION_URL_INVALID",
  );
});

test("verification uses bounded default log chunks across a wider history interval", async () => {
  const finalizedBlock = { number: "0x59d8", hash: FINALIZED_BLOCK_HASH };
  const { rpc } = successfulRpc({ finalizedBlock });
  const requestedRanges = [];
  const wrapped = async (method, params) => {
    if (method === "eth_getLogs") {
      const range = {
        fromBlock: BigInt(params[0].fromBlock),
        toBlock: BigInt(params[0].toBlock),
      };
      requestedRanges.push(range);
      const response = await rpc(method, params);
      return range.fromBlock === 12345n ? response : [];
    }
    return rpc(method, params);
  };

  const result = await verifyRegistryDeployment(fixtureManifest(), wrapped, VERIFY_OPTIONS);
  assert.equal(result.status, "checks_passed");
  assert.deepEqual(
    requestedRanges.map((range) => range.toBlock - range.fromBlock + 1n),
    [5000n, 5000n, 656n],
  );
  assert.equal(requestedRanges[0].fromBlock, 12345n);
  assert.equal(requestedRanges.at(-1).toBlock, 23000n);
  for (let index = 1; index < requestedRanges.length; index += 1) {
    assert.equal(
      requestedRanges[index].fromBlock,
      requestedRanges[index - 1].toBlock + 1n,
    );
  }
});

test("provider-confirmed log-range failures retry smaller chunks and preserve complete coverage", async () => {
  const finalizedBlock = { number: "0x59d8", hash: FINALIZED_BLOCK_HASH };
  const { rpc } = successfulRpc({ finalizedBlock });
  const requestedRanges = [];
  const acceptedRanges = [];
  let rejectedLargeRange = false;
  const wrapped = async (method, params) => {
    if (method === "eth_getLogs") {
      const range = {
        fromBlock: BigInt(params[0].fromBlock),
        toBlock: BigInt(params[0].toBlock),
      };
      range.size = range.toBlock - range.fromBlock + 1n;
      requestedRanges.push(range);

      if (range.size > 1000n && !rejectedLargeRange) {
        rejectedLargeRange = true;
        throw new RegistryRpcError("RPC_ERROR_RESPONSE", {
          category: "query_range_limit",
          providerCode: -32602,
          message:
            "The RPC provider rejected the requested log-query range or response size.",
        });
      }

      acceptedRanges.push(range);
      const response = await rpc(method, params);
      return range.fromBlock === 12345n ? response : [];
    }
    return rpc(method, params);
  };

  const result = await verifyRegistryDeployment(fixtureManifest(), wrapped, {
    ...VERIFY_OPTIONS,
    logChunkSize: 5000,
  });
  assert.equal(result.status, "checks_passed");
  assert.equal(rejectedLargeRange, true);
  assert.equal(requestedRanges[0].size, 5000n);
  assert.equal(requestedRanges[1].size, 2500n);
  assert.deepEqual(
    acceptedRanges.map((range) => range.size),
    [2500n, 2500n, 2500n, 2500n, 656n],
  );
  assert.equal(acceptedRanges[0].fromBlock, 12345n);
  assert.equal(acceptedRanges.at(-1).toBlock, 23000n);
  for (let index = 1; index < acceptedRanges.length; index += 1) {
    assert.equal(
      acceptedRanges[index].fromBlock,
      acceptedRanges[index - 1].toBlock + 1n,
    );
  }
});

test("history retries do not swallow generic HTTP failures", async () => {
  const { rpc } = successfulRpc();
  let calls = 0;
  const wrapped = async (method, params) => {
    if (method === "eth_getLogs") {
      calls += 1;
      throw new RegistryRpcError("RPC_HTTP_FAILURE", {
        category: "provider_unavailable",
        httpStatus: 503,
        method: "eth_getLogs",
        message: "The RPC provider returned a server error.",
      });
    }
    return rpc(method, params);
  };

  const result = await verifyRegistryDeployment(fixtureManifest(), wrapped, {
    ...VERIFY_OPTIONS,
    logChunkSize: 5000,
  });
  assert.equal(result.status, "rpc_error");
  assert.equal(result.errorCode, "RPC_HTTP_FAILURE");
  assert.equal(calls, 1);
});

test("unrelated HTTP 400 and 413 log responses fail closed without range retries", async () => {
  for (const httpStatus of [400, 413]) {
    const { rpc } = successfulRpc();
    let calls = 0;
    const wrapped = async (method, params) => {
      if (method === "eth_getLogs") {
        calls += 1;
        throw new RegistryRpcError("RPC_HTTP_FAILURE", {
          category: "http_error",
          httpStatus,
          method: "eth_getLogs",
          message: "The RPC provider returned a non-success HTTP status.",
        });
      }
      return rpc(method, params);
    };

    const result = await verifyRegistryDeployment(fixtureManifest(), wrapped, {
      ...VERIFY_OPTIONS,
      logChunkSize: 5000,
      maxLogRangeRetries: 3,
    });
    assert.equal(result.status, "rpc_error");
    assert.equal(result.errorCode, "RPC_HTTP_FAILURE");
    assert.deepEqual(result.providerDiagnostic, {
      category: "http_error",
      httpStatus,
      method: "eth_getLogs",
      message: "The RPC provider returned a non-success HTTP status.",
    });
    assert.equal(calls, 1);
  }
});

test("HTTP 400 with a range-limit body fails closed without reading the body", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "eth_getLogs is limited to a 10,000 blocks range; key=provider-secret";
  let getLogsCalls = 0;
  let bodyRead = false;
  globalThis.fetch = async (_url, init) => {
    const request = JSON.parse(init.body);
    if (request.method === "eth_getLogs") {
      getLogsCalls += 1;
      return {
        ok: false,
        status: 400,
        headers: { get: () => null },
        text: async () => {
          bodyRead = true;
          return secret;
        },
        json: async () => {
          bodyRead = true;
          return { error: { code: -32602, message: secret } };
        },
      };
    }
    throw new Error("unexpected fetch method: " + request.method);
  };

  try {
    const { rpc } = successfulRpc();
    const fetchRpc = createFetchRpcClient("https://rpc.example/v1");
    const wrapped = async (method, params) =>
      method === "eth_getLogs" ? fetchRpc(method, params) : rpc(method, params);

    const result = await verifyRegistryDeployment(fixtureManifest(), wrapped, {
      ...VERIFY_OPTIONS,
      maxLogRangeRetries: 3,
    });
    assert.equal(result.status, "rpc_error");
    assert.equal(result.errorCode, "RPC_HTTP_FAILURE");
    assert.deepEqual(result.providerDiagnostic, {
      category: "http_error",
      httpStatus: 400,
      method: "eth_getLogs",
      message: "The RPC provider returned a non-success HTTP status.",
    });
    assert.equal(getLogsCalls, 1);
    assert.equal(bodyRead, false);
    assert.equal(JSON.stringify(result).includes(secret), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("verification reports a fixed successful result from controlled RPC responses", async () => {
  const { rpc, calls } = successfulRpc();
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "checks_passed");
  assert.equal(result.errorCode, null);
  assert.equal(result.checks.chainId.ok, true);
  assert.equal(result.checks.deploymentReceipt.ok, true);
  assert.equal(result.checks.runtimeBytecode.deploymentBlock.ok, true);
  assert.equal(result.checks.runtimeBytecode.finalizedBlock.ok, true);
  assert.equal(result.checks.currentState.administrator.ok, true);
  assert.equal(result.checks.currentState.pendingAdministrator.ok, true);
  assert.equal(result.checks.constructorEvents.ok, true);
  assert.equal(result.checks.historyReplay.ok, true);
  assert.equal(result.snapshot.history.totalLogs, 2);
  assert.equal(result.snapshot.currentState.pendingAdmin, "0x" + "0".repeat(40));
  assert.equal(result.scope.finalizedBlock.number, FINALIZED_BLOCK_NUMBER);
  assert.ok(result.scope.notChecked.includes("second_rpc_endpoint_corroboration"));
  const methods = calls.map((call) => call.method);
  assert.ok(methods.includes("eth_getTransactionByHash"));
  assert.ok(methods.includes("eth_getLogs"));
  assert.ok(methods.includes("eth_chainId"));
  assert.equal(
    calls.filter((call) =>
      call.method === "eth_getCode" ||
      call.method === "eth_call"
    ).some((call) => call.params.at(-1) === "latest"),
    false,
  );
  assert.deepEqual(calls[1].params, [TRANSACTION_HASH]);
  assert.ok(calls.some((call) =>
    call.method === "eth_getBlockByNumber" &&
    call.params[0] === "finalized"
  ));
});

test("verification stops before bytecode access on the wrong chain", async () => {
  const { rpc, calls } = successfulRpc({ chainId: "0x1" });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "CHAIN_ID_MISMATCH");
  assert.equal(result.checks.chainId.ok, false);
  assert.equal(result.checks.deploymentReceipt, undefined);
  assert.equal(result.checks.runtimeBytecode, undefined);
  assert.deepEqual(
    calls.map((call) => call.method),
    ["eth_chainId"],
  );
});

test("verification rejects a missing deployment receipt before block or code access", async () => {
  const { rpc, calls } = successfulRpc({ receipt: null });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "DEPLOYMENT_RECEIPT_MISSING");
  assert.equal(result.checks.deploymentReceipt, undefined);
  assert.deepEqual(
    calls.map((call) => call.method),
    ["eth_chainId", "eth_getTransactionReceipt"],
  );
});

test("verification rejects a failed deployment receipt", async () => {
  const { rpc, calls } = successfulRpc({ receiptStatus: "0x0" });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "DEPLOYMENT_RECEIPT_FAILED");
  assert.equal(result.checks.deploymentReceipt, undefined);
  assert.deepEqual(
    calls.map((call) => call.method),
    ["eth_chainId", "eth_getTransactionReceipt"],
  );
});

test("verification rejects a receipt for a different transaction", async () => {
  const { rpc } = successfulRpc({
    receiptTransactionHash: `0x${"7".repeat(64)}`,
  });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(
    result.errorCode,
    "DEPLOYMENT_RECEIPT_TRANSACTION_HASH_MISMATCH",
  );
  assert.equal(result.checks.deploymentReceipt, undefined);
});

test("verification rejects a receipt with another contract address", async () => {
  const { rpc } = successfulRpc({
    receiptContractAddress: "0x4444444444444444444444444444444444444444",
  });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(
    result.errorCode,
    "DEPLOYMENT_RECEIPT_CONTRACT_ADDRESS_MISMATCH",
  );
  assert.equal(result.checks.deploymentReceipt, undefined);
});

test("verification rejects a receipt from another deployment block", async () => {
  const { rpc } = successfulRpc({ receiptBlockNumber: "0x303a" });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "DEPLOYMENT_RECEIPT_BLOCK_NUMBER_MISMATCH");
  assert.equal(result.checks.deploymentReceipt, undefined);
});

test("verification rejects a missing or invalid receipt block hash", async () => {
  for (const receiptBlockHash of [null, "0x"]) {
    const { rpc } = successfulRpc({ receiptBlockHash });
    const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
    assert.equal(result.status, "failed");
    assert.equal(result.errorCode, "DEPLOYMENT_RECEIPT_BLOCK_HASH_INVALID");
    assert.equal(result.checks.deploymentReceipt, undefined);
  }
});

test("verification rejects a missing or invalid canonical block hash", async () => {
  for (const canonicalBlockHash of [null, "0x"]) {
    const { rpc } = successfulRpc({ canonicalBlockHash });
    const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
    assert.equal(result.status, "failed");
    assert.equal(result.errorCode, "BLOCK_METADATA_INVALID");
    assert.equal(result.checks.deploymentReceipt, undefined);
  }
});

test("verification rejects a canonical block hash mismatch", async () => {
  const { rpc } = successfulRpc({
    canonicalBlockHash: `0x${"8".repeat(64)}`,
  });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "DEPLOYMENT_CANONICAL_BLOCK_HASH_MISMATCH");
  assert.equal(result.checks.deploymentReceipt, undefined);
});

test("verification rejects a runtime bytecode hash mismatch before role calls", async () => {
  const { rpc, calls } = successfulRpc({ code: "0x6002600055" });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "DEPLOYMENT_BLOCK_RUNTIME_HASH_MISMATCH");
  assert.equal(result.checks.deploymentReceipt.ok, true);
  assert.equal(result.checks.runtimeBytecode, undefined);
  assert.ok(calls.some((call) => call.method === "eth_getTransactionByHash"));
  assert.equal(calls.filter((call) => call.method === "eth_getCode").length, 2);
});

test("verification reports role mismatch while retaining interface inspection", async () => {
  const { rpc } = successfulRpc({
    administrator: abiAddress(INITIAL_ATTESTOR),
  });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "STATE_ADMIN_HISTORY_MISMATCH");
});

test("verification rejects an administrator that is also an attestor", async () => {
  const { rpc } = successfulRpc({ administratorAttestor: abiBoolean(true) });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "STATE_ATTESTOR_HISTORY_MISMATCH");
});

test("verification returns a sanitized machine-readable RPC failure", async () => {
  const result = await verifyRegistryDeployment(fixtureManifest(), async () => {
    throw new Error("controlled transport details must not escape");
  }, VERIFY_OPTIONS);
  assert.equal(result.status, "rpc_error");
  assert.equal(result.errorCode, "RPC_REQUEST_FAILED");
  assert.equal(result.checks.chainId, undefined);
});


test("RPC client rejects non-HTTPS URLs and embedded credentials", () => {
  const invalidUrls = [
    "http://rpc.example",
    "ws://rpc.example",
    "ftp://rpc.example",
    "https://user:password@rpc.example",
  ];

  for (const rpcUrl of invalidUrls) {
    assert.throws(
      () => createFetchRpcClient(rpcUrl),
      (error) =>
        error instanceof RegistryRpcError &&
        error.code === "RPC_URL_INVALID",
    );
  }
});

test("RPC client accepts HTTPS without making a network request at construction", () => {
  const rpcCall = createFetchRpcClient("https://rpc.example/v1");

  assert.equal(typeof rpcCall, "function");
});


test("verification rejects deployment input that does not match rebuilt creation bytecode and constructor args", async () => {
  const { rpc } = successfulRpc({ transactionInput: "0x60006000" });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "DEPLOYMENT_CONSTRUCTOR_INPUT_MISMATCH");
});

test("verification rejects a pending administrator not represented by replayed events", async () => {
  const pending = "0x4444444444444444444444444444444444444444";
  const { rpc } = successfulRpc({ pendingAdmin: abiAddress(pending) });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "STATE_PENDING_ADMIN_HISTORY_MISMATCH");
});

test("history replay detects a role granted in logs but absent from getter state", async () => {
  const extra = "0x5555555555555555555555555555555555555555";
  const grant = {
    address: REGISTRY_ADDRESS,
    topics: [
      REGISTRY_EVENT_TOPICS.attestorSet,
      topicAddress(extra),
    ],
    data: abiBoolean(true),
    blockNumber: "0x3039",
    transactionIndex: "0x1",
    logIndex: "0x2",
    blockHash: DEPLOYMENT_BLOCK_HASH,
    transactionHash: "0x" + "9".repeat(64),
  };
  const { rpc } = successfulRpc({
    historyLogs: [...makeConstructorLogs(), grant],
    extraAttestorAddress: extra,
    extraAttestorValue: false,
  });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "STATE_ATTESTOR_HISTORY_MISMATCH");
});

test("history replay rejects logs returned outside the requested block chunk", async () => {
  const badLog = {
    ...makeConstructorLogs()[0],
    blockNumber: "0x3038",
  };
  const { rpc } = successfulRpc({ historyLogs: [badLog, makeConstructorLogs()[1]] });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, {
    ...VERIFY_OPTIONS,
    logChunkSize: 1000,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "HISTORY_LOG_OUT_OF_RANGE");
});

test("history range retry budget prevents unbounded adaptive reductions", async () => {
  const finalizedBlock = { number: "0x59d8", hash: FINALIZED_BLOCK_HASH };
  const { rpc } = successfulRpc({ finalizedBlock });
  let calls = 0;
  const wrapped = async (method, params) => {
    if (method === "eth_getLogs") {
      calls += 1;
      throw new RegistryRpcError("RPC_ERROR_RESPONSE", {
        category: "query_range_limit",
        providerCode: -32602,
        message:
          "The RPC provider rejected the requested log-query range or response size.",
      });
    }
    return rpc(method, params);
  };

  const result = await verifyRegistryDeployment(fixtureManifest(), wrapped, {
    ...VERIFY_OPTIONS,
    logChunkSize: 5000,
    maxLogRangeRetries: 3,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "HISTORY_LOG_RANGE_RETRY_BUDGET_EXCEEDED");
  assert.equal(calls, 4);
});

test("genuine JSON-RPC range-limit responses exhaust the adaptive retry budget without leaking provider text", async () => {
  const originalFetch = globalThis.fetch;
  const secret =
    "eth_getLogs block range limit exceeded - max 10,000 blocks; secret=provider-token";
  let getLogsCalls = 0;
  globalThis.fetch = async (_url, init) => {
    const request = JSON.parse(init.body);
    if (request.method === "eth_getLogs") {
      getLogsCalls += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32602, message: secret },
        }),
      };
    }
    throw new Error("unexpected fetch method: " + request.method);
  };

  try {
    const { rpc } = successfulRpc();
    const fetchRpc = createFetchRpcClient("https://rpc.example/v1");
    const wrapped = async (method, params) =>
      method === "eth_getLogs" ? fetchRpc(method, params) : rpc(method, params);

    const result = await verifyRegistryDeployment(fixtureManifest(), wrapped, {
      ...VERIFY_OPTIONS,
      logChunkSize: 5000,
      maxLogRangeRetries: 2,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.errorCode, "HISTORY_LOG_RANGE_RETRY_BUDGET_EXCEEDED");
    assert.equal(getLogsCalls, 3);
    assert.equal(JSON.stringify(result).includes(secret), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("provider rate-limit errors fail closed without reducing chunks or consuming range retries", async () => {
  const originalFetch = globalThis.fetch;
  const finalizedBlock = { number: "0x59d8", hash: FINALIZED_BLOCK_HASH };
  const { rpc } = successfulRpc({ finalizedBlock });
  const secret = "eth_getLogs rate limit exceeded; api-key=provider-secret";
  let getLogsCalls = 0;
  let requestedRangeSize = null;
  globalThis.fetch = async (_url, init) => {
    const request = JSON.parse(init.body);
    if (request.method === "eth_getLogs") {
      getLogsCalls += 1;
      requestedRangeSize =
        BigInt(request.params[0].toBlock) - BigInt(request.params[0].fromBlock) + 1n;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32602, message: secret },
        }),
      };
    }
    throw new Error("unexpected fetch method: " + request.method);
  };

  try {
    const fetchRpc = createFetchRpcClient("https://rpc.example/v1");
    const wrapped = async (method, params) =>
      method === "eth_getLogs" ? fetchRpc(method, params) : rpc(method, params);

    const result = await verifyRegistryDeployment(fixtureManifest(), wrapped, {
      ...VERIFY_OPTIONS,
      logChunkSize: 5000,
      maxLogRangeRetries: 3,
    });
    assert.equal(result.status, "rpc_error");
    assert.equal(result.errorCode, "RPC_ERROR_RESPONSE");
    assert.deepEqual(result.providerDiagnostic, {
      category: "provider_rejected_request",
      providerCode: -32602,
      message:
        "The RPC provider rejected a read request. Raw provider details were omitted.",
    });
    assert.equal(getLogsCalls, 1);
    assert.equal(requestedRangeSize, 5000n);
    assert.equal(JSON.stringify(result).includes(secret), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("long history does not exhaust the range-retry budget on successful pages", async () => {
  const finalizedBlock = { number: "0xc350", hash: FINALIZED_BLOCK_HASH };
  const { rpc } = successfulRpc({ finalizedBlock });
  const ranges = [];
  const wrapped = async (method, params) => {
    if (method === "eth_getLogs") {
      const fromBlock = BigInt(params[0].fromBlock);
      const toBlock = BigInt(params[0].toBlock);
      ranges.push({ fromBlock, toBlock });
      const response = await rpc(method, params);
      return fromBlock === 12345n ? response : [];
    }
    return rpc(method, params);
  };

  const result = await verifyRegistryDeployment(fixtureManifest(), wrapped, {
    ...VERIFY_OPTIONS,
    maxLogRangeRetries: 1,
  });
  assert.equal(result.status, "checks_passed");
  assert.equal(ranges.length, 8);
  assert.equal(ranges[0].fromBlock, 12345n);
  assert.equal(ranges.at(-1).toBlock, 50000n);
  assert.equal(
    ranges.reduce((total, range) => total + range.toBlock - range.fromBlock + 1n, 0n),
    37656n,
  );
});

test("receipt constructor logs must contain exactly the two expected deployment events", async () => {
  const { rpc } = successfulRpc({ receiptLogs: [makeConstructorLogs()[0]] });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "DEPLOYMENT_CONSTRUCTOR_LOG_COUNT_MISMATCH");
});

test("two endpoint comparison requires the same pinned block and identical snapshots", () => {
  const left = {
    status: "checks_passed",
    scope: { finalizedBlock: { number: "13000", hash: FINALIZED_BLOCK_HASH } },
    snapshot: {
      deploymentTransaction: { hash: TRANSACTION_HASH },
      runtimeBytecode: { finalizedBlockHash: "0xabc" },
      currentState: { admin: ADMINISTRATOR },
      history: { totalLogs: 2, fingerprint: "0xdef" },
    },
  };
  const right = structuredClone(left);
  assert.equal(compareRegistryVerificationResults(left, right).matched, true);

  right.snapshot.history.totalLogs = 3;
  assert.equal(
    compareRegistryVerificationResults(left, right).reason,
    "RPC_ENDPOINT_DISAGREEMENT",
  );

  const otherBlock = structuredClone(left);
  otherBlock.scope.finalizedBlock.number = "13001";
  assert.equal(
    compareRegistryVerificationResults(left, otherBlock).reason,
    "FINALIZED_BLOCK_DISAGREEMENT",
  );
});

test("verification result never calls a one-endpoint success fully verified", async () => {
  const { rpc } = successfulRpc();
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "checks_passed");
  assert.ok(result.scope.notChecked.includes("second_rpc_endpoint_corroboration"));
  assert.ok(result.scope.notChecked.includes("independent_human_review_and_sign_off"));
});


test("history replay reconciles a valid evidence anchor with its public evidence head", async () => {
  const evidenceId = "0x" + "9".repeat(64);
  const payloadHash = "0x" + "a".repeat(64);
  const zeroHash = "0x" + "0".repeat(64);
  const word = (value) => BigInt(value).toString(16).padStart(64, "0");
  const anchor = {
    address: REGISTRY_ADDRESS,
    topics: [
      REGISTRY_EVENT_TOPICS.evidenceAnchored,
      evidenceId,
      payloadHash,
      topicAddress(INITIAL_ATTESTOR),
    ],
    data: "0x" + word(1) + word(1) + zeroHash.slice(2),
    blockNumber: "0x3039",
    transactionIndex: "0x1",
    logIndex: "0x2",
    blockHash: DEPLOYMENT_BLOCK_HASH,
    transactionHash: "0x" + "b".repeat(64),
  };
  const { rpc } = successfulRpc({
    historyLogs: [...makeConstructorLogs(), anchor],
    evidenceHead: "0x" + word(1) + payloadHash.slice(2),
  });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "checks_passed");
  assert.equal(result.snapshot.history.totalLogs, 3);
  assert.equal(result.snapshot.currentState.evidenceHeads.length, 1);
  assert.equal(result.snapshot.currentState.evidenceHeads[0].evidenceId, evidenceId);
  assert.equal(result.snapshot.currentState.evidenceHeads[0].payloadHash, payloadHash);
});

test("history replay rejects noncanonical boolean values in AttestorSet", async () => {
  const malformed = {
    address: REGISTRY_ADDRESS,
    topics: [
      REGISTRY_EVENT_TOPICS.attestorSet,
      topicAddress("0x" + "6".repeat(40)),
    ],
    data: "0x" + "0".repeat(63) + "2",
    blockNumber: "0x3039",
    transactionIndex: "0x1",
    logIndex: "0x2",
    blockHash: DEPLOYMENT_BLOCK_HASH,
    transactionHash: "0x" + "e".repeat(64),
  };
  const { rpc } = successfulRpc({
    historyLogs: [...makeConstructorLogs(), malformed],
  });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "HISTORY_ATTESTOR_SET_EVENT_INVALID");
});

test("history replay rejects logs from a different emitter", async () => {
  const wrongEmitter = {
    ...makeConstructorLogs()[0],
    address: "0x" + "d".repeat(40),
  };
  const { rpc } = successfulRpc({
    historyLogs: [wrongEmitter, makeConstructorLogs()[1]],
  });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "HISTORY_LOG_WRONG_EMITTER");
});

test("verification rejects code that matches only at the finalized block but not deployment", async () => {
  const { rpc } = successfulRpc({
    codeAtDeployment: "0x6002600055",
    codeAtFinalized: DEMO_RUNTIME_BYTECODE,
  });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "DEPLOYMENT_BLOCK_RUNTIME_HASH_MISMATCH");
});

test("verification rejects code that matches at deployment but changes by finalized block", async () => {
  const { rpc } = successfulRpc({
    codeAtDeployment: DEMO_RUNTIME_BYTECODE,
    codeAtFinalized: "0x6002600055",
  });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "FINALIZED_RUNTIME_HASH_MISMATCH");
});

test("verification rejects a receipt whose block hash does not match its canonical block", async () => {
  const { rpc } = successfulRpc({
    receiptBlockHash: "0x" + "8".repeat(64),
    canonicalBlockHash: DEPLOYMENT_BLOCK_HASH,
  });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "DEPLOYMENT_CANONICAL_BLOCK_HASH_MISMATCH");
});

test("verification rejects duplicate log indices within a block", async () => {
  const constructorLogs = makeConstructorLogs();
  const duplicate = {
    ...constructorLogs[1],
    transactionHash: "0x" + "c".repeat(64),
  };
  const { rpc } = successfulRpc({
    historyLogs: [...constructorLogs, duplicate],
  });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "HISTORY_DUPLICATE_LOG");
});

test("verification refuses to call two endpoints with different pinned snapshots equivalent", () => {
  const left = {
    status: "checks_passed",
    scope: { finalizedBlock: { number: "13000", hash: FINALIZED_BLOCK_HASH } },
    snapshot: {
      deploymentTransaction: { hash: TRANSACTION_HASH },
      runtimeBytecode: { finalizedBlockHash: "0xabc" },
      currentState: { admin: ADMINISTRATOR },
      history: { totalLogs: 2, fingerprint: "0xdef" },
    },
  };
  const different = structuredClone(left);
  different.snapshot.currentState.admin = INITIAL_ATTESTOR;
  const compared = compareRegistryVerificationResults(left, different);
  assert.equal(compared.matched, false);
  assert.equal(compared.reason, "RPC_ENDPOINT_DISAGREEMENT");
});


test("verification rejects a zero deployment block hash", async () => {
  const { rpc } = successfulRpc({
    receiptBlockHash: "0x" + "0".repeat(64),
    canonicalBlockHash: "0x" + "0".repeat(64),
  });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "DEPLOYMENT_RECEIPT_BLOCK_HASH_INVALID");
});

test("verification refreshes the finalized head after history replay", async () => {
  const { rpc, calls } = successfulRpc();
  await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(
    calls.filter(
      (call) =>
        call.method === "eth_getBlockByNumber" &&
        call.params[0] === "finalized",
    ).length,
    2,
  );
});


test("archive-state RPC failures are returned with a safe actionable diagnostic", async () => {
  const { rpc } = successfulRpc({ archiveStateFailure: true });
  const result = await verifyRegistryDeployment(fixtureManifest(), rpc, VERIFY_OPTIONS);
  assert.equal(result.status, "rpc_error");
  assert.equal(result.errorCode, "RPC_ARCHIVE_STATE_UNAVAILABLE");
  assert.deepEqual(result.providerDiagnostic, {
    category: "archive_state_unavailable",
    providerCode: -32000,
    message:
      "The RPC provider cannot serve historical state at the requested block. Use an archive-capable endpoint.",
  });
});

test("RPC client reports safe HTTP status and method diagnostics without reading response bodies", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "opaque-provider-response-body";
  const cases = [
    {
      status: 401,
      category: "authentication_rejected",
      message:
        "The RPC provider rejected the configured credentials. Check the endpoint credential configuration.",
    },
    {
      status: 403,
      category: "access_denied",
      message:
        "The RPC provider denied access to this endpoint or method. Check endpoint permissions.",
    },
    {
      status: 429,
      category: "rate_limited",
      message:
        "The RPC provider rate-limited the request. Check the provider quota and retry guidance.",
    },
    {
      status: 503,
      category: "provider_unavailable",
      message:
        "The RPC provider returned a server error. Check provider status and retry guidance.",
    },
    {
      status: 400,
      category: "http_error",
      message: "The RPC provider returned a non-success HTTP status.",
    },
    {
      status: 404,
      category: "http_error",
      message: "The RPC provider returned a non-success HTTP status.",
    },
    {
      status: 413,
      category: "http_error",
      message: "The RPC provider returned a non-success HTTP status.",
    },
  ];

  try {
    for (const item of cases) {
      let responseBodyRead = false;
      globalThis.fetch = async () => ({
        ok: false,
        status: item.status,
        text: async () => {
          responseBodyRead = true;
          return secret;
        },
        json: async () => {
          responseBodyRead = true;
          return { error: { message: secret } };
        },
      });

      const rpc = createFetchRpcClient("https://rpc.example/v1");
      await assert.rejects(
        () => rpc("eth_getLogs", []),
        (error) => {
          assert.equal(error.code, "RPC_HTTP_FAILURE");
          assert.deepEqual(error.providerDiagnostic, {
            category: item.category,
            httpStatus: item.status,
            method: "eth_getLogs",
            message: item.message,
          });
          assert.equal(JSON.stringify(error.providerDiagnostic).includes(secret), false);
          return true;
        },
      );
      assert.equal(responseBodyRead, false);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("RPC client retries HTTP 429 with bounded exponential backoff and honors Retry-After", async () => {
  const originalFetch = globalThis.fetch;
  const originalTimeout = globalThis.setTimeout;
  const delays = [];
  let calls = 0;
  globalThis.setTimeout = (callback, ms) => {
    delays.push(ms);
    queueMicrotask(callback);
    return 0;
  };
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: false,
        status: 429,
        headers: { get: (name) => name === "retry-after" ? "2" : null },
        json: async () => {
          throw new Error("429 response body must not be read");
        },
      };
    }
    if (calls === 2) {
      return {
        ok: false,
        status: 429,
        headers: { get: (name) => name === "retry-after" ? null : null },
        json: async () => {
          throw new Error("429 response body must not be read");
        },
      };
    }
    return {
      ok: true,
      headers: { get: () => null },
      json: async () => ({ jsonrpc: "2.0", id: 3, result: "0x66eee" }),
    };
  };

  try {
    const rpc = createFetchRpcClient("https://rpc.example/v1");
    assert.equal(await rpc("eth_chainId", []), "0x66eee");
    assert.equal(calls, 3);
    assert.equal(delays[0], 2000);
    assert.ok(delays[1] >= 2000 && delays[1] <= 3000);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalTimeout;
  }
});

test("RPC client stops retrying HTTP 429 after the bounded retry budget", async () => {
  const originalFetch = globalThis.fetch;
  const originalTimeout = globalThis.setTimeout;
  let calls = 0;
  globalThis.setTimeout = (callback) => {
    queueMicrotask(callback);
    return 0;
  };
  globalThis.fetch = async () => {
    calls += 1;
    return {
      ok: false,
      status: 429,
      headers: { get: () => null },
      json: async () => {
        throw new Error("429 response body must not be read");
      },
    };
  };

  try {
    const rpc = createFetchRpcClient("https://rpc.example/v1");
    await assert.rejects(
      () => rpc("eth_getLogs", []),
      (error) => {
        assert.equal(error.code, "RPC_HTTP_FAILURE");
        assert.equal(error.providerDiagnostic.category, "rate_limited");
        assert.equal(error.providerDiagnostic.httpStatus, 429);
        assert.equal(error.providerDiagnostic.method, "eth_getLogs");
        return true;
      },
    );
    assert.equal(calls, 6);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalTimeout;
  }
});

test("HTTP 429 Retry-After backoff stays independent of history range retries", async () => {
  const originalFetch = globalThis.fetch;
  const originalTimeout = globalThis.setTimeout;
  const delays = [];
  let getLogsCalls = 0;
  let rateLimitedOnce = false;
  globalThis.setTimeout = (callback, ms) => {
    delays.push(ms);
    queueMicrotask(callback);
    return 0;
  };
  globalThis.fetch = async (_url, init) => {
    const request = JSON.parse(init.body);
    if (request.method === "eth_getLogs") {
      getLogsCalls += 1;
      if (!rateLimitedOnce) {
        rateLimitedOnce = true;
        return {
          ok: false,
          status: 429,
          headers: { get: (name) => name === "retry-after" ? "0" : null },
          json: async () => {
            throw new Error("429 response body must not be read");
          },
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          jsonrpc: "2.0",
          id: request.id,
          error: {
            code: -32602,
            message: "eth_getLogs is limited to a 10,000 blocks range",
          },
        }),
      };
    }
    throw new Error("unexpected fetch method: " + request.method);
  };

  try {
    const { rpc } = successfulRpc();
    const fetchRpc = createFetchRpcClient("https://rpc.example/v1");
    const wrapped = async (method, params) =>
      method === "eth_getLogs" ? fetchRpc(method, params) : rpc(method, params);

    const result = await verifyRegistryDeployment(fixtureManifest(), wrapped, {
      ...VERIFY_OPTIONS,
      maxLogRangeRetries: 1,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.errorCode, "HISTORY_LOG_RANGE_RETRY_BUDGET_EXCEEDED");
    assert.deepEqual(delays, [0]);
    assert.equal(getLogsCalls, 3);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalTimeout;
  }
});

test("RPC client sanitizes archive errors and never returns raw provider messages", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "provider-secret-token";
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      jsonrpc: "2.0",
      id: 1,
      error: {
        code: -32000,
        message:
          "historical state is not available; authorization token " +
          secret +
          " at https://rpc.example/" +
          secret,
      },
    }),
  });
  try {
    const rpc = createFetchRpcClient("https://rpc.example/v1");
    await assert.rejects(
      () => rpc("eth_getCode", [REGISTRY_ADDRESS, "0x123"]),
      (error) => {
        assert.equal(error.code, "RPC_ARCHIVE_STATE_UNAVAILABLE");
        assert.equal(error.providerDiagnostic.category, "archive_state_unavailable");
        assert.equal(error.providerDiagnostic.providerCode, -32000);
        assert.match(error.providerDiagnostic.message, /archive-capable endpoint/);
        assert.equal(JSON.stringify(error.providerDiagnostic).includes(secret), false);
        assert.equal(JSON.stringify(error.providerDiagnostic).includes("https://"), false);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("RPC client classifies block-range rejection without exposing provider text", async () => {
  const originalFetch = globalThis.fetch;
  const privateDetail = "eth_getLogs and eth_newFilter are limited to a 10,000 blocks range";
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32602, message: privateDetail },
    }),
  });
  try {
    const rpc = createFetchRpcClient("https://rpc.example/v1");
    await assert.rejects(
      () => rpc("eth_getLogs", []),
      (error) => {
        assert.equal(error.code, "RPC_ERROR_RESPONSE");
        assert.deepEqual(error.providerDiagnostic, {
          category: "query_range_limit",
          providerCode: -32602,
          message:
            "The RPC provider rejected the requested log-query range or response size.",
        });
        assert.equal(JSON.stringify(error.providerDiagnostic).includes(privateDetail), false);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("RPC client classifies explicit block-range and response-size restrictions as query_range_limit", async () => {
  const originalFetch = globalThis.fetch;
  const messages = [
    "Maximum block range exceeded: the limit is 10,000 blocks",
    "eth_getLogs is limited to a 10,000 blocks range",
    "response size exceeds maximum allowed",
    "query returned more than 10,000 log results",
  ];

  try {
    for (const message of messages) {
      globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32602, message },
        }),
      });
      const rpc = createFetchRpcClient("https://rpc.example/v1");
      await assert.rejects(
        () => rpc("eth_getLogs", []),
        (error) => {
          assert.equal(error.code, "RPC_ERROR_RESPONSE");
          assert.deepEqual(error.providerDiagnostic, {
            category: "query_range_limit",
            providerCode: -32602,
            message:
              "The RPC provider rejected the requested log-query range or response size.",
          });
          assert.equal(JSON.stringify(error.providerDiagnostic).includes(message), false);
          return true;
        },
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("RPC client never classifies rate-limit, throughput, or generic limit errors as query_range_limit", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "provider-private-detail";
  const messages = [
    "eth_getLogs rate limit exceeded",
    "too many requests",
    "request limit exceeded",
    "compute unit rate limit exceeded",
    "provider throughput limit exceeded",
    "rate limit exceeded while scanning block range " + secret,
    "eth_getLogs query limit exceeded " + secret,
    "invalid params",
    "eth_getLogs invalid parameter: topic filter " + secret,
  ];

  try {
    for (const message of messages) {
      globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32602, message },
        }),
      });
      const rpc = createFetchRpcClient("https://rpc.example/v1");
      await assert.rejects(
        () => rpc("eth_getLogs", []),
        (error) => {
          assert.equal(error.code, "RPC_ERROR_RESPONSE");
          assert.deepEqual(error.providerDiagnostic, {
            category: "provider_rejected_request",
            providerCode: -32602,
            message:
              "The RPC provider rejected a read request. Raw provider details were omitted.",
          });
          assert.equal(JSON.stringify(error.providerDiagnostic).includes(secret), false);
          assert.equal(JSON.stringify(error.providerDiagnostic).includes(message), false);
          return true;
        },
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("RPC client never classifies subject-only provider messages as query_range_limit", async () => {
  const originalFetch = globalThis.fetch;
  const messages = [
    "block range",
    "blocks per query",
    "response size",
    "10,000 blocks range",
    "log results",
  ];

  try {
    for (const message of messages) {
      globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32602, message },
        }),
      });
      const rpc = createFetchRpcClient("https://rpc.example/v1");
      await assert.rejects(
        () => rpc("eth_getLogs", []),
        (error) => {
          assert.equal(error.code, "RPC_ERROR_RESPONSE");
          assert.deepEqual(error.providerDiagnostic, {
            category: "provider_rejected_request",
            providerCode: -32602,
            message:
              "The RPC provider rejected a read request. Raw provider details were omitted.",
          });
          assert.equal(JSON.stringify(error.providerDiagnostic).includes(message), false);
          return true;
        },
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("RPC client omits arbitrary provider text for non-archive errors", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "opaque-provider-detail";
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32005, message: "rate limit " + secret },
    }),
  });
  try {
    const rpc = createFetchRpcClient("https://rpc.example/v1");
    await assert.rejects(
      () => rpc("eth_getLogs", []),
      (error) => {
        assert.equal(error.providerDiagnostic.category, "provider_rejected_request");
        assert.equal(error.providerDiagnostic.providerCode, -32005);
        assert.equal(JSON.stringify(error.providerDiagnostic).includes(secret), false);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("notChecked entries are deduplicated when endpoint independence remains unverified", () => {
  const scope = { notChecked: ["rpc_provider_independence"] };
  appendNotCheckedUnique(scope, "rpc_provider_independence");
  assert.deepEqual(scope.notChecked, ["rpc_provider_independence"]);
});


test("two-endpoint success path removes secondary corroboration and keeps provider independence unique", () => {
  const result = {
    status: "checks_passed",
    errorCode: null,
    scope: {
      endpointCount: 1,
      endpointComparison: "not_configured",
      notChecked: [
        "second_rpc_endpoint_corroboration",
        "rpc_provider_independence",
        "independent_human_review_and_sign_off",
      ],
    },
  };
  const secondary = {
    status: "checks_passed",
    errorCode: null,
    providerDiagnostic: null,
  };
  const output = applyEndpointComparisonResult(
    result,
    {
      matched: true,
      blockNumber: FINALIZED_BLOCK_NUMBER,
      blockHash: FINALIZED_BLOCK_HASH,
    },
    secondary,
  );

  assert.equal(output.status, "checks_passed");
  assert.equal(output.scope.endpointCount, 2);
  assert.equal(output.scope.endpointComparison.matched, true);
  assert.equal(
    output.scope.notChecked.filter((item) => item === "rpc_provider_independence").length,
    1,
  );
  assert.equal(
    output.scope.notChecked.includes("second_rpc_endpoint_corroboration"),
    false,
  );
  assert.equal(
    output.scope.notChecked.includes("independent_human_review_and_sign_off"),
    true,
  );
});

test("two-endpoint failure path adds its corroboration warning only once", () => {
  const result = {
    status: "checks_passed",
    errorCode: null,
    scope: {
      endpointCount: 1,
      endpointComparison: "not_configured",
      notChecked: ["two_endpoint_corroboration"],
    },
  };
  const output = applyEndpointComparisonResult(
    result,
    { matched: false, reason: "RPC_ENDPOINT_DISAGREEMENT" },
    { status: "failed", errorCode: "RPC_ERROR_RESPONSE" },
  );

  assert.equal(output.status, "failed");
  assert.equal(output.errorCode, "RPC_ENDPOINT_DISAGREEMENT");
  assert.equal(
    output.scope.notChecked.filter((item) => item === "two_endpoint_corroboration").length,
    1,
  );
  assert.equal(output.scope.endpointComparison.secondaryStatus, "failed");
});


test("RPC client sends Alchemy credentials only in the Authorization header", async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), headers: init.headers, body: init.body };
    return {
      ok: true,
      json: async () => ({
        jsonrpc: "2.0",
        id: 1,
        result: "0x66eee",
      }),
    };
  };
  const apiKey = "alchemy-secret-test-key";
  try {
    const rpc = createFetchRpcClient(
      "https://arb-sepolia.g.alchemy.com/v2",
      { authorization: apiKey },
    );
    const result = await rpc("eth_chainId", []);
    assert.equal(result, "0x66eee");
    assert.equal(captured.headers.authorization, "Bearer " + apiKey);
    assert.equal(captured.url.includes(apiKey), false);
    assert.equal(captured.body.includes(apiKey), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("RPC client sends QuickNode credentials only in the x-token header", async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), headers: init.headers, body: init.body };
    return {
      ok: true,
      json: async () => ({
        jsonrpc: "2.0",
        id: 1,
        result: "0x66eee",
      }),
    };
  };
  const token = "quicknode-secret-test-token";
  try {
    const rpc = createFetchRpcClient(
      "https://example.arbitrum-sepolia.quiknode.pro/",
      { xToken: token },
    );
    const result = await rpc("eth_chainId", []);
    assert.equal(result, "0x66eee");
    assert.equal(captured.headers["x-token"], token);
    assert.equal(captured.url.includes(token), false);
    assert.equal(captured.body.includes(token), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("RPC client rejects newline or combined authentication header configuration", () => {
  assert.throws(
    () => createFetchRpcClient("https://rpc.example", { authorization: "key\nInjected: yes" }),
    (error) => error.code === "RPC_AUTH_CONFIGURATION_INVALID",
  );
  assert.throws(
    () => createFetchRpcClient("https://rpc.example", {
      authorization: "alchemy-key",
      xToken: "quicknode-token",
    }),
    (error) => error.code === "RPC_AUTH_CONFIGURATION_INVALID",
  );
});

test("RPC client rejects query-string and fragment credentials in endpoint URLs", () => {
  assert.throws(
    () => createFetchRpcClient("https://rpc.example/v2?apiKey=secret"),
    (error) => error.code === "RPC_URL_INVALID",
  );
});


test("verifier reads both provider URLs and authentication values from environment variables", () => {
  const args = parseVerifierArguments(
    ["--manifest", "ponte-registry-deployment-manifest.json"],
    {
      PONTE_REGISTRY_RPC_URL: " https://arb-sepolia.g.alchemy.com/v2 ",
      PONTE_REGISTRY_RPC_AUTHORIZATION: " alchemy-key ",
      PONTE_REGISTRY_RPC_URL_SECONDARY:
        " https://example.arbitrum-sepolia.quiknode.pro/ ",
      PONTE_REGISTRY_RPC_X_TOKEN: " quicknode-token ",
    },
  );

  assert.equal(args.rpcUrl, "https://arb-sepolia.g.alchemy.com/v2");
  assert.equal(args.rpcAuthorization, "alchemy-key");
  assert.equal(
    args.rpcUrlSecondary,
    "https://example.arbitrum-sepolia.quiknode.pro/",
  );
  assert.equal(args.rpcXToken, "quicknode-token");
});

test("verifier allows explicit endpoint URL overrides while keeping auth in environment", () => {
  const args = parseVerifierArguments(
    [
      "--manifest",
      "ponte-registry-deployment-manifest.json",
      "--rpc-url",
      "https://arb-sepolia.g.alchemy.com/v2",
      "--rpc-url-secondary",
      "https://example.arbitrum-sepolia.quiknode.pro/",
    ],
    {
      PONTE_REGISTRY_RPC_AUTHORIZATION: "alchemy-key",
      PONTE_REGISTRY_RPC_X_TOKEN: "quicknode-token",
    },
  );

  assert.equal(args.rpcUrl, "https://arb-sepolia.g.alchemy.com/v2");
  assert.equal(args.rpcUrlSecondary, "https://example.arbitrum-sepolia.quiknode.pro/");
  assert.equal(args.rpcAuthorization, "alchemy-key");
  assert.equal(args.rpcXToken, "quicknode-token");
});

test("verifier rejects secondary header credentials without a secondary endpoint", () => {
  assert.throws(
    () =>
      parseVerifierArguments(
        ["--manifest", "manifest.json"],
        {
          PONTE_REGISTRY_RPC_URL: "https://arb-sepolia.g.alchemy.com/v2",
          PONTE_REGISTRY_RPC_X_TOKEN: "orphan-quicknode-token",
        },
      ),
    (error) => error.code === "RPC_AUTH_CONFIGURATION_INVALID",
  );
});
