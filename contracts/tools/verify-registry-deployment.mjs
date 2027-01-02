import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import sha3 from "js-sha3";

import {
  ARBITRUM_SEPOLIA_CHAIN_ID,
  DEPLOYMENT_VERIFICATION_RESULT_VERSION,
  DEPLOYMENT_VERIFIER_NAME,
} from "./registry-deployment-constants.mjs";
import {
  DEFAULT_REGISTRY_ARTIFACT_PATH,
  keccak256Hex,
  readRegistryBuildIdentity,
} from "./registry-build-identity.mjs";
import {
  DeploymentManifestValidationError,
  assertManifestMatchesBuildIdentity,
  validateDeploymentManifest,
} from "./registry-deployment-manifest.mjs";

const { keccak256 } = sha3;
const ZERO_ADDRESS = "0x" + "0".repeat(40);
const ZERO_BYTES32 = "0x" + "0".repeat(64);
const MAX_UINT64 = (1n << 64n) - 1n;
const DEFAULT_LOG_CHUNK_SIZE = 5000n;
const MAX_LOG_QUERY_ATTEMPTS = 5000;
const MAX_LOG_RANGE_RETRIES = 16;

export const REGISTRY_INTERFACE_SELECTORS = Object.freeze({
  admin: "0x" + keccak256("admin()").slice(0, 8),
  pendingAdmin: "0x" + keccak256("pendingAdmin()").slice(0, 8),
  isAttestor: "0x" + keccak256("isAttestor(address)").slice(0, 8),
  evidenceHead: "0x" + keccak256("evidenceHead(bytes32)").slice(0, 8),
});

export const REGISTRY_EVENT_TOPICS = Object.freeze({
  evidenceAnchored:
    "0x" + keccak256("EvidenceAnchored(bytes32,bytes32,address,uint64,uint8,bytes32)"),
  attestorSet: "0x" + keccak256("AttestorSet(address,bool)"),
  adminTransferProposed:
    "0x" + keccak256("AdminTransferProposed(address,address)"),
  adminTransferred: "0x" + keccak256("AdminTransferred(address,address)"),
});

export class RegistryRpcError extends Error {
  constructor(code, providerDiagnostic = null) {
    super(code);
    this.name = "RegistryRpcError";
    this.code = code;
    this.providerDiagnostic = providerDiagnostic;
  }
}

class RegistryVerificationError extends Error {
  constructor(code) {
    super(code);
    this.name = "RegistryVerificationError";
    this.code = code;
  }
}

function rpcFail(code, providerDiagnostic = null) {
  throw new RegistryRpcError(code, providerDiagnostic);
}

// Throughput/quota wording must never be mistaken for a log-query range limit.
const RATE_LIMIT_PROVIDER_MESSAGE =
  /\b(?:rate[ -]?limit(?:ing|ed)?|throughput|compute[ -]?units?|quota|too many requests|requests? (?:limit|per|rate)|concurrent requests?|throttl(?:e|ed|ing)|usage limit|capacity limit|bandwidth)\b/i;
const RANGE_OR_SIZE_RESTRICTION =
  /\b(?:limit(?:ed|ing)?|exceed(?:s|ed|ing)?|max(?:imum)?|too (?:large|wide|big|many)|less than|no more than|at most|returned more than)\b/i;
const LOG_BLOCK_RANGE_SUBJECT =
  /\b(?:block|blocks)[ -]?(?:range|window)\b|\b\d[\d,]*\s*blocks?\s+range\b|\bblocks?\s+(?:per|of)\s+(?:query|request|filter)\b/i;
const LOG_RESPONSE_SIZE_SUBJECT =
  /\b(?:response[ -]?size|result[ -]?size|log[ -]?(?:response[ -]?)?size|log[ -]?results?|logs?|result[ -]?count)\b|\b(?:query returned|returned)\s+(?:more than\s+)?\d[\d,]*\s*(?:logs?|results?|entries?)\b/i;
const MAX_SUBJECT_RESTRICTION_GAP = 80;

function matchSpans(pattern, message) {
  return [...message.matchAll(new RegExp(pattern.source, "gi"))].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
}

// Independently require an explicit subject and an explicit restriction near
// each other in either order, so subject wording alone can never match.
function hasNearbyRestriction(message, subject) {
  const restrictions = matchSpans(RANGE_OR_SIZE_RESTRICTION, message);
  const subjects = matchSpans(subject, message);
  return restrictions.some((restriction) =>
    subjects.some((candidate) => {
      const gap = Math.max(
        0,
        candidate.start - restriction.end,
        restriction.start - candidate.end,
      );
      return gap <= MAX_SUBJECT_RESTRICTION_GAP;
    }),
  );
}

function mentionsLogRangeOrResponseSizeLimit(message) {
  if (RATE_LIMIT_PROVIDER_MESSAGE.test(message)) return false;
  return (
    hasNearbyRestriction(message, LOG_BLOCK_RANGE_SUBJECT) ||
    hasNearbyRestriction(message, LOG_RESPONSE_SIZE_SUBJECT)
  );
}

function sanitizeProviderError(error) {
  const providerCode = Number.isSafeInteger(error?.code) ? error.code : null;
  const message =
    typeof error?.message === "string" ? error.message.slice(0, 1000) : "";
  const archiveUnavailable =
    /historical state.{0,120}(?:not available|unavailable|pruned|missing)|(?:archive|historical) state.{0,80}(?:required|unavailable|not supported)|archive requests?.{0,100}(?:require|need|needs).{0,80}(?:personal )?token|missing trie node|state is not available at block/i.test(
      message,
    );

  if (archiveUnavailable) {
    return {
      category: "archive_state_unavailable",
      providerCode,
      message:
        "The RPC provider cannot serve historical state at the requested block. Use an archive-capable endpoint.",
    };
  }
  // Require an explicit block-range or response-size restriction; method name,
  // JSON-RPC code, and generic/throughput limit wording are not sufficient.
  const logRangeLimit = mentionsLogRangeOrResponseSizeLimit(message);
  if (logRangeLimit) {
    return {
      category: "query_range_limit",
      providerCode,
      message:
        "The RPC provider rejected the requested log-query range or response size.",
    };
  }
  return {
    category: "provider_rejected_request",
    providerCode,
    message:
      "The RPC provider rejected a read request. Raw provider details were omitted.",
  };
}

function parseRetryAfterMs(value, nowMs = Date.now()) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(seconds * 1000, 60000);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isFinite(dateMs)) return null;
  return Math.min(Math.max(0, dateMs - nowMs), 60000);
}

function retryDelayMs(attempt, retryAfterMs = null, random = Math.random) {
  if (retryAfterMs !== null) return Math.min(Math.max(0, retryAfterMs), 60000);
  const base = Math.min(1000 * 2 ** Math.max(0, attempt - 1), 16000);
  return Math.min(base + Math.floor(random() * 1000), 17000);
}

async function sleep(ms) {
  await new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function sanitizeHttpFailure(status, method) {
  const safeStatus =
    Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
  const safeMethod =
    typeof method === "string" && /^eth_[A-Za-z0-9]+$/.test(method)
      ? method
      : "unknown";

  if (safeStatus === 401) {
    return {
      category: "authentication_rejected",
      httpStatus: safeStatus,
      method: safeMethod,
      message:
        "The RPC provider rejected the configured credentials. Check the endpoint credential configuration.",
    };
  }
  if (safeStatus === 403) {
    return {
      category: "access_denied",
      httpStatus: safeStatus,
      method: safeMethod,
      message:
        "The RPC provider denied access to this endpoint or method. Check endpoint permissions.",
    };
  }
  if (safeStatus === 429) {
    return {
      category: "rate_limited",
      httpStatus: safeStatus,
      method: safeMethod,
      message:
        "The RPC provider rate-limited the request. Check the provider quota and retry guidance.",
    };
  }
  if (safeStatus !== null && safeStatus >= 500) {
    return {
      category: "provider_unavailable",
      httpStatus: safeStatus,
      method: safeMethod,
      message:
        "The RPC provider returned a server error. Check provider status and retry guidance.",
    };
  }
  return {
    category: "http_error",
    httpStatus: safeStatus,
    method: safeMethod,
    message: "The RPC provider returned a non-success HTTP status.",
  };
}

export function appendNotCheckedUnique(scope, item) {
  if (!scope.notChecked.includes(item)) {
    scope.notChecked.push(item);
  }
}

export function applyEndpointComparisonResult(result, comparison, secondary = {}) {
  result.scope.endpointCount = 2;
  result.scope.endpointComparison = {
    ...comparison,
    secondaryStatus: secondary.status ?? null,
    secondaryErrorCode: secondary.errorCode ?? null,
    secondaryDiagnostic: secondary.providerDiagnostic ?? null,
  };

  if (!comparison.matched) {
    result.status = "failed";
    result.errorCode = comparison.reason;
    appendNotCheckedUnique(result.scope, "two_endpoint_corroboration");
  } else {
    result.scope.notChecked = result.scope.notChecked.filter(
      (item) => item !== "second_rpc_endpoint_corroboration",
    );
    appendNotCheckedUnique(result.scope, "rpc_provider_independence");
  }

  return result;
}

function verifyFail(code) {
  throw new RegistryVerificationError(code);
}

function expect(condition, code) {
  if (!condition) verifyFail(code);
}

function normalizeRpcHex(value, expectedBytes) {
  if (
    typeof value !== "string" ||
    !/^0x[0-9a-fA-F]*$/.test(value) ||
    value.length % 2 !== 0
  ) {
    rpcFail("RPC_INVALID_HEX");
  }
  const normalized = value.toLowerCase();
  if (
    expectedBytes !== undefined &&
    normalized.length !== 2 + expectedBytes * 2
  ) {
    rpcFail("RPC_INVALID_HEX_LENGTH");
  }
  return normalized;
}

function parseRpcQuantity(value) {
  if (typeof value !== "string" || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value)) {
    rpcFail("RPC_INVALID_QUANTITY");
  }
  return BigInt(value).toString();
}

function decimalQuantity(value) {
  return "0x" + BigInt(value).toString(16);
}

function receiptBytes32(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    return null;
  }
  const normalized = value.toLowerCase();
  return normalized === ZERO_BYTES32 ? null : normalized;
}

function receiptAddress(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    return null;
  }
  const normalized = value.toLowerCase();
  return normalized === ZERO_ADDRESS ? null : normalized;
}

function receiptQuantity(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) {
    return null;
  }
  return BigInt(value).toString();
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function encodeAddressWord(address) {
  return "0".repeat(24) + address.slice(2).toLowerCase();
}

function encodeAddressArgument(address) {
  return REGISTRY_INTERFACE_SELECTORS.isAttestor + encodeAddressWord(address);
}

function decodeAbiAddress(value, errorCode) {
  const word = normalizeRpcHex(value, 32);
  if (word.slice(2, 26) !== "0".repeat(24)) verifyFail(errorCode);
  return "0x" + word.slice(-40);
}

function decodeAbiBoolean(value) {
  const word = normalizeRpcHex(value, 32);
  if (word === "0x" + "0".repeat(64)) return false;
  if (word === "0x" + "0".repeat(63) + "1") return true;
  verifyFail("RPC_BOOLEAN_RESPONSE_INVALID");
}

function decodeWordUint(value, bits, code) {
  if (!/^0x[0-9a-f]{64}$/.test(value)) verifyFail(code);
  const parsed = BigInt(value);
  if (parsed >= (1n << BigInt(bits))) verifyFail(code);
  return parsed;
}

function decodeTopicAddress(topic, code) {
  const word = normalizeRpcHex(topic, 32);
  if (word.slice(2, 26) !== "0".repeat(24)) verifyFail(code);
  return "0x" + word.slice(-40);
}

function encodeConstructorArgs(administrator, initialAttestor) {
  return encodeAddressWord(administrator) + encodeAddressWord(initialAttestor);
}

function check(expected, actual) {
  return { expected, actual, ok: expected === actual };
}

function normalizeLog(log, expectedAddress, fromBlock, toBlock) {
  if (!isRecord(log)) verifyFail("HISTORY_LOG_INVALID");
  const address = receiptAddress(log.address);
  if (address !== expectedAddress) verifyFail("HISTORY_LOG_WRONG_EMITTER");
  if (log.removed === true) verifyFail("HISTORY_LOG_REMOVED");
  if (!Array.isArray(log.topics) || log.topics.length === 0) {
    verifyFail("HISTORY_LOG_TOPICS_INVALID");
  }
  const topics = log.topics.map((topic) => normalizeRpcHex(topic, 32));
  const data = normalizeRpcHex(log.data);
  if (data.length % 64 !== 2) verifyFail("HISTORY_LOG_DATA_INVALID");
  const blockNumber = receiptQuantity(log.blockNumber);
  const transactionIndex = receiptQuantity(log.transactionIndex);
  const logIndex = receiptQuantity(log.logIndex);
  const blockHash = receiptBytes32(log.blockHash);
  const transactionHash = receiptBytes32(log.transactionHash);
  if (
    blockNumber === null ||
    transactionIndex === null ||
    logIndex === null ||
    blockHash === null ||
    transactionHash === null
  ) {
    verifyFail("HISTORY_LOG_METADATA_INVALID");
  }
  const block = BigInt(blockNumber);
  if (block < fromBlock || block > toBlock) {
    verifyFail("HISTORY_LOG_OUT_OF_RANGE");
  }
  return {
    address,
    topics,
    data,
    blockNumber,
    transactionIndex,
    logIndex,
    blockHash,
    transactionHash,
  };
}

function logIdentity(log) {
  return [
    log.blockHash,
    log.transactionHash,
    log.logIndex,
    log.address,
    log.topics.join(","),
    log.data,
  ].join(":");
}

function compareLogs(left, right) {
  for (const key of ["blockNumber", "transactionIndex", "logIndex"]) {
    const a = BigInt(left[key]);
    const b = BigInt(right[key]);
    if (a < b) return -1;
    if (a > b) return 1;
  }
  return 0;
}

function decodeConstructorReceiptLogs(logs, manifest, deploymentBlock) {
  expect(Array.isArray(logs), "DEPLOYMENT_RECEIPT_LOGS_INVALID");
  expect(logs.length === 2, "DEPLOYMENT_CONSTRUCTOR_LOG_COUNT_MISMATCH");
  const normalized = logs.map((log) =>
    normalizeLog(
      log,
      manifest.deployment.registryAddress,
      deploymentBlock,
      deploymentBlock,
    ),
  );
  normalized.sort(compareLogs);

  const adminLog = normalized[0];
  expect(
    adminLog.topics.length === 3 &&
      adminLog.topics[0] === REGISTRY_EVENT_TOPICS.adminTransferred &&
      adminLog.data === "0x",
    "DEPLOYMENT_ADMIN_CONSTRUCTOR_EVENT_INVALID",
  );
  const previousAdmin = decodeTopicAddress(
    adminLog.topics[1],
    "DEPLOYMENT_ADMIN_CONSTRUCTOR_EVENT_INVALID",
  );
  const newAdmin = decodeTopicAddress(
    adminLog.topics[2],
    "DEPLOYMENT_ADMIN_CONSTRUCTOR_EVENT_INVALID",
  );
  expect(previousAdmin === ZERO_ADDRESS, "DEPLOYMENT_ADMIN_CONSTRUCTOR_EVENT_INVALID");
  expect(
    newAdmin === manifest.roles.administrator,
    "DEPLOYMENT_ADMIN_CONSTRUCTOR_EVENT_MISMATCH",
  );

  const attestorLog = normalized[1];
  expect(
    attestorLog.topics.length === 2 &&
      attestorLog.topics[0] === REGISTRY_EVENT_TOPICS.attestorSet,
    "DEPLOYMENT_ATTESTOR_CONSTRUCTOR_EVENT_INVALID",
  );
  const attestor = decodeTopicAddress(
    attestorLog.topics[1],
    "DEPLOYMENT_ATTESTOR_CONSTRUCTOR_EVENT_INVALID",
  );
  const allowed = decodeWordUint(
    attestorLog.data,
    8,
    "DEPLOYMENT_ATTESTOR_CONSTRUCTOR_EVENT_INVALID",
  );
  expect(
    attestor === manifest.roles.initialAttestor && allowed === 1n,
    "DEPLOYMENT_ATTESTOR_CONSTRUCTOR_EVENT_MISMATCH",
  );
  for (const log of normalized) {
    expect(
      log.transactionHash === manifest.deployment.transactionHash &&
        log.blockNumber === manifest.deployment.blockNumber,
      "DEPLOYMENT_CONSTRUCTOR_EVENT_LOCATION_MISMATCH",
    );
  }
  return normalized;
}

async function fetchCompleteHistory(
  rpcCall,
  manifest,
  finalizedBlockNumber,
  chunkSize = DEFAULT_LOG_CHUNK_SIZE,
  maxRangeRetries = MAX_LOG_RANGE_RETRIES,
) {
  const from = BigInt(manifest.deployment.blockNumber);
  const to = BigInt(finalizedBlockNumber);
  expect(to >= from, "FINALIZED_BLOCK_BEFORE_DEPLOYMENT");
  expect(chunkSize > 0n && chunkSize <= DEFAULT_LOG_CHUNK_SIZE, "LOG_CHUNK_SIZE_INVALID");
  expect(
    Number.isSafeInteger(maxRangeRetries) &&
      maxRangeRetries >= 0 &&
      maxRangeRetries <= MAX_LOG_RANGE_RETRIES,
    "LOG_RANGE_RETRY_BUDGET_INVALID",
  );

  const allLogs = [];
  let cursor = from;
  let effectiveChunkSize = chunkSize;
  let rangeRetries = 0;
  while (cursor <= to) {
    const end =
      cursor + effectiveChunkSize - 1n > to
        ? to
        : cursor + effectiveChunkSize - 1n;
    let response;
    try {
      response = await rpcCall("eth_getLogs", [
        {
          address: manifest.deployment.registryAddress,
          fromBlock: decimalQuantity(cursor),
          toBlock: decimalQuantity(end),
        },
      ]);
    } catch (error) {
      // Only retry when the provider explicitly reported a log-query range or
      // response-size limit via a sanitised JSON-RPC error diagnostic. HTTP 400
      // and 413 statuses alone do not confirm a range limitation because the
      // HTTP response body is deliberately never read; they must fail closed
      // with their sanitised HTTP diagnostic rather than consuming adaptive
      // range retries. All other HTTP statuses, authentication, archive-state,
      // and transport failures fail closed as well.
      const diagnostic = error?.providerDiagnostic;
      const rangeLimited =
        error instanceof RegistryRpcError &&
        error.code === "RPC_ERROR_RESPONSE" &&
        diagnostic?.category === "query_range_limit";

      if (!rangeLimited || effectiveChunkSize <= 1n) throw error;
      if (rangeRetries >= maxRangeRetries) {
        verifyFail("HISTORY_LOG_RANGE_RETRY_BUDGET_EXCEEDED");
      }
      rangeRetries += 1;

      effectiveChunkSize =
        effectiveChunkSize > 1000n
          ? effectiveChunkSize / 2n
          : effectiveChunkSize - 1n;
      if (effectiveChunkSize < 1n) effectiveChunkSize = 1n;
      continue;
    }

    if (!Array.isArray(response)) verifyFail("HISTORY_LOGS_RESPONSE_INVALID");
    for (const log of response) {
      allLogs.push(
        normalizeLog(
          log,
          manifest.deployment.registryAddress,
          cursor,
          end,
        ),
      );
    }
    cursor = end + 1n;
  }
  allLogs.sort(compareLogs);
  const seen = new Set();
  const seenBlockIndices = new Set();
  for (const log of allLogs) {
    const identity = logIdentity(log);
    const blockIndex = log.blockHash + ":" + log.logIndex;
    if (seen.has(identity) || seenBlockIndices.has(blockIndex)) {
      verifyFail("HISTORY_DUPLICATE_LOG");
    }
    seen.add(identity);
    seenBlockIndices.add(blockIndex);
  }
  return allLogs;
}

function replayRegistryHistory(logs, manifest) {
  const state = {
    admin: null,
    pendingAdmin: ZERO_ADDRESS,
    attestors: new Map(),
    evidenceHeads: new Map(),
    roleAccounts: new Set([
      manifest.roles.administrator,
      manifest.roles.initialAttestor,
    ]),
    counts: {
      AdminTransferred: 0,
      AdminTransferProposed: 0,
      AttestorSet: 0,
      EvidenceAnchored: 0,
    },
  };
  const deploymentTx = manifest.deployment.transactionHash;
  let sawConstructorAdmin = false;
  let sawConstructorAttestor = false;

  for (const log of logs) {
    const topic = log.topics[0];
    if (topic === REGISTRY_EVENT_TOPICS.adminTransferred) {
      expect(
        log.topics.length === 3 && log.data === "0x",
        "HISTORY_ADMIN_TRANSFERRED_EVENT_INVALID",
      );
      const previousAdmin = decodeTopicAddress(
        log.topics[1],
        "HISTORY_ADMIN_TRANSFERRED_EVENT_INVALID",
      );
      const nextAdmin = decodeTopicAddress(
        log.topics[2],
        "HISTORY_ADMIN_TRANSFERRED_EVENT_INVALID",
      );
      state.roleAccounts.add(previousAdmin);
      state.roleAccounts.add(nextAdmin);
      expect(nextAdmin !== ZERO_ADDRESS, "HISTORY_ADMIN_TRANSFERRED_ZERO_ADMIN");
      if (state.admin === null) {
        expect(
          log.transactionHash === deploymentTx &&
            log.blockNumber === manifest.deployment.blockNumber &&
            previousAdmin === ZERO_ADDRESS &&
            nextAdmin === manifest.roles.administrator &&
            !sawConstructorAdmin,
          "HISTORY_INITIAL_ADMIN_EVENT_MISMATCH",
        );
        state.admin = nextAdmin;
        sawConstructorAdmin = true;
      } else {
        expect(
          previousAdmin === state.admin &&
            state.pendingAdmin !== ZERO_ADDRESS &&
            nextAdmin === state.pendingAdmin &&
            state.attestors.get(nextAdmin) !== true,
          "HISTORY_ADMIN_HANDOVER_INVALID",
        );
        state.admin = nextAdmin;
        state.pendingAdmin = ZERO_ADDRESS;
      }
      state.counts.AdminTransferred += 1;
    } else if (topic === REGISTRY_EVENT_TOPICS.attestorSet) {
      expect(
        log.topics.length === 2,
        "HISTORY_ATTESTOR_SET_EVENT_INVALID",
      );
      const account = decodeTopicAddress(
        log.topics[1],
        "HISTORY_ATTESTOR_SET_EVENT_INVALID",
      );
      state.roleAccounts.add(account);
      const allowedValue = decodeWordUint(
        log.data,
        8,
        "HISTORY_ATTESTOR_SET_EVENT_INVALID",
      );
      expect(
        allowedValue === 0n || allowedValue === 1n,
        "HISTORY_ATTESTOR_SET_EVENT_INVALID",
      );
      expect(account !== ZERO_ADDRESS, "HISTORY_ATTESTOR_ZERO_ADDRESS");
      expect(
        state.admin !== account && state.pendingAdmin !== account,
        "HISTORY_ATTESTOR_ADMIN_OVERLAP",
      );
      if (log.transactionHash === deploymentTx) {
        expect(
          sawConstructorAdmin &&
            !sawConstructorAttestor &&
            account === manifest.roles.initialAttestor &&
            allowedValue === 1n,
          "HISTORY_INITIAL_ATTESTOR_EVENT_MISMATCH",
        );
        sawConstructorAttestor = true;
      }
      state.attestors.set(account, allowedValue === 1n);
      state.counts.AttestorSet += 1;
    } else if (topic === REGISTRY_EVENT_TOPICS.adminTransferProposed) {
      expect(
        log.topics.length === 3 && log.data === "0x",
        "HISTORY_ADMIN_PROPOSAL_EVENT_INVALID",
      );
      const currentAdmin = decodeTopicAddress(
        log.topics[1],
        "HISTORY_ADMIN_PROPOSAL_EVENT_INVALID",
      );
      const candidate = decodeTopicAddress(
        log.topics[2],
        "HISTORY_ADMIN_PROPOSAL_EVENT_INVALID",
      );
      state.roleAccounts.add(currentAdmin);
      state.roleAccounts.add(candidate);
      expect(
        currentAdmin === state.admin &&
          candidate !== ZERO_ADDRESS &&
          candidate !== state.admin &&
          state.attestors.get(candidate) !== true,
        "HISTORY_ADMIN_PROPOSAL_INVALID",
      );
      state.pendingAdmin = candidate;
      state.counts.AdminTransferProposed += 1;
    } else if (topic === REGISTRY_EVENT_TOPICS.evidenceAnchored) {
      expect(
        log.topics.length === 4 && log.data.length === 2 + 64 * 3,
        "HISTORY_EVIDENCE_EVENT_INVALID",
      );
      const evidenceId = log.topics[1];
      const payloadHash = log.topics[2];
      const attestor = decodeTopicAddress(
        log.topics[3],
        "HISTORY_EVIDENCE_EVENT_INVALID",
      );
      state.roleAccounts.add(attestor);
      expect(
        evidenceId !== ZERO_BYTES32 && payloadHash !== ZERO_BYTES32,
        "HISTORY_EVIDENCE_ZERO_COMMITMENT",
      );
      expect(
        state.attestors.get(attestor) === true,
        "HISTORY_EVIDENCE_UNAUTHORIZED_ATTESTOR",
      );
      const sequenceWord = "0x" + log.data.slice(2, 66);
      const kindWord = "0x" + log.data.slice(66, 130);
      const previousPayloadHash = "0x" + log.data.slice(130, 194);
      const sequence = decodeWordUint(
        sequenceWord,
        64,
        "HISTORY_EVIDENCE_SEQUENCE_INVALID",
      );
      const kind = decodeWordUint(
        kindWord,
        8,
        "HISTORY_EVIDENCE_KIND_INVALID",
      );
      const head = state.evidenceHeads.get(evidenceId) ?? {
        sequence: 0n,
        payloadHash: ZERO_BYTES32,
      };
      expect(
        sequence === head.sequence + 1n && sequence <= MAX_UINT64,
        "HISTORY_EVIDENCE_SEQUENCE_INVALID",
      );
      expect(
        kind === 1n,
        "HISTORY_EVIDENCE_KIND_UNSUPPORTED",
      );
      expect(
        previousPayloadHash === head.payloadHash,
        "HISTORY_EVIDENCE_PREVIOUS_HASH_MISMATCH",
      );
      state.evidenceHeads.set(evidenceId, { sequence, payloadHash });
      state.counts.EvidenceAnchored += 1;
    } else {
      verifyFail("HISTORY_UNKNOWN_EVENT_TOPIC");
    }

    expect(
      state.admin !== null &&
        state.admin !== state.pendingAdmin &&
        state.attestors.get(state.admin) !== true &&
        (state.pendingAdmin === ZERO_ADDRESS ||
          state.attestors.get(state.pendingAdmin) !== true),
      "HISTORY_ROLE_INVARIANT_VIOLATION",
    );
  }

  expect(sawConstructorAdmin, "HISTORY_INITIAL_ADMIN_EVENT_MISSING");
  expect(sawConstructorAttestor, "HISTORY_INITIAL_ATTESTOR_EVENT_MISSING");
  return state;
}

function historyFingerprint(logs) {
  const canonical = logs.map((log) =>
    [
      log.blockNumber,
      log.transactionIndex,
      log.logIndex,
      log.blockHash,
      log.transactionHash,
      log.address,
      log.topics.join(","),
      log.data,
    ].join("|"),
  ).join("\n");
  return "0x" + keccak256(canonical);
}

function baseResult(manifest) {
  return {
    schemaVersion: DEPLOYMENT_VERIFICATION_RESULT_VERSION,
    verifier: DEPLOYMENT_VERIFIER_NAME,
    status: "failed",
    errorCode: null,
    manifest: {
      chainId: manifest.chainId,
      registryAddress: manifest.deployment.registryAddress,
      transactionHash: manifest.deployment.transactionHash,
      runtimeBytecodeHash: manifest.deployment.runtimeBytecodeHash,
    },
    providerDiagnostic: null,
    scope: {
      endpointCount: 1,
      endpointComparison: "not_configured",
      finalizedBlock: null,
      logRange: null,
      notChecked: [
        "second_rpc_endpoint_corroboration",
        "rpc_provider_independence",
        "explorer_source_verification_metadata",
        "independent_human_review_and_sign_off",
      ],
    },
    checks: {},
    snapshot: null,
  };
}

function setFailed(result, error, fallbackCode) {
  result.status = error instanceof RegistryVerificationError ? "failed" : "rpc_error";
  result.errorCode =
    error instanceof RegistryVerificationError || error instanceof RegistryRpcError
      ? error.code
      : fallbackCode;
  if (error instanceof RegistryRpcError && error.providerDiagnostic) {
    result.providerDiagnostic = error.providerDiagnostic;
  }
  return result;
}

async function getBlock(rpcCall, tag) {
  const block = await rpcCall("eth_getBlockByNumber", [tag, false]);
  if (!isRecord(block)) verifyFail("BLOCK_RESPONSE_INVALID");
  const number = receiptQuantity(block.number);
  const hash = receiptBytes32(block.hash);
  if (number === null || hash === null) verifyFail("BLOCK_METADATA_INVALID");
  return { number, hash };
}

async function readBoolean(rpcCall, registryAddress, account, blockTag) {
  return decodeAbiBoolean(
    await rpcCall(
      "eth_call",
      [
        {
          to: registryAddress,
          data: encodeAddressArgument(account),
        },
        blockTag,
      ],
    ),
  );
}

async function verifyPinnedState(rpcCall, manifest, replayed, blockTag) {
  const registry = manifest.deployment.registryAddress;
  const actualAdmin = decodeAbiAddress(
    await rpcCall(
      "eth_call",
      [{ to: registry, data: REGISTRY_INTERFACE_SELECTORS.admin }, blockTag],
    ),
    "RPC_ADMIN_RESPONSE_INVALID",
  );
  const actualPendingAdmin = decodeAbiAddress(
    await rpcCall(
      "eth_call",
      [{ to: registry, data: REGISTRY_INTERFACE_SELECTORS.pendingAdmin }, blockTag],
    ),
    "RPC_PENDING_ADMIN_RESPONSE_INVALID",
  );
  expect(actualAdmin === replayed.admin, "STATE_ADMIN_HISTORY_MISMATCH");
  expect(
    actualPendingAdmin === replayed.pendingAdmin,
    "STATE_PENDING_ADMIN_HISTORY_MISMATCH",
  );

  const roleAccounts = new Set([
    ...replayed.roleAccounts,
    ...replayed.attestors.keys(),
    actualAdmin,
    actualPendingAdmin,
  ]);
  const attestors = [];
  for (const account of [...roleAccounts].filter((value) => value !== ZERO_ADDRESS).sort()) {
    const expected = replayed.attestors.get(account) === true;
    const actual = await readBoolean(rpcCall, registry, account, blockTag);
    expect(actual === expected, "STATE_ATTESTOR_HISTORY_MISMATCH");
    if (actual) attestors.push(account);
  }
  expect(!attestors.includes(actualAdmin), "STATE_ADMIN_ATTESTOR_OVERLAP");
  expect(
    actualPendingAdmin === ZERO_ADDRESS || !attestors.includes(actualPendingAdmin),
    "STATE_PENDING_ADMIN_ATTESTOR_OVERLAP",
  );

  const evidenceHeads = [];
  for (const [evidenceId, expectedHead] of [...replayed.evidenceHeads.entries()].sort(
    ([left], [right]) => left.localeCompare(right),
  )) {
    const response = normalizeRpcHex(
      await rpcCall(
        "eth_call",
        [
          {
            to: registry,
            data: REGISTRY_INTERFACE_SELECTORS.evidenceHead + evidenceId.slice(2),
          },
          blockTag,
        ],
      ),
      64,
    );
    const actualSequence = decodeWordUint(
      "0x" + response.slice(2, 66),
      64,
      "RPC_EVIDENCE_HEAD_INVALID",
    );
    const actualPayloadHash = "0x" + response.slice(66, 130);
    expect(
      actualSequence === expectedHead.sequence &&
        actualPayloadHash === expectedHead.payloadHash,
      "STATE_EVIDENCE_HISTORY_MISMATCH",
    );
    evidenceHeads.push({
      evidenceId,
      sequence: actualSequence.toString(),
      payloadHash: actualPayloadHash,
    });
  }

  return {
    admin: actualAdmin,
    pendingAdmin: actualPendingAdmin,
    attestors: attestors.sort(),
    evidenceHeads,
  };
}

/**
 * Performs read-only deployment and state verification at explicit canonical
 * blocks. A single endpoint is deliberately reported as checks_passed, never
 * as an unqualified verified result. Supply a second URL in the CLI for
 * endpoint-to-endpoint corroboration.
 */
export async function verifyRegistryDeployment(
  manifestInput,
  rpcCall,
  options = {},
) {
  const manifest = validateDeploymentManifest(manifestInput);
  if (typeof rpcCall !== "function") {
    throw new TypeError("rpcCall must be a function");
  }
  const result = baseResult(manifest);

  try {
    expect(
      typeof options.creationBytecode === "string",
      "CREATION_BYTECODE_MISSING",
    );
    const creationBytecode = normalizeRpcHex(options.creationBytecode);
    expect(creationBytecode !== "0x", "CREATION_BYTECODE_MISSING");
    const chunkSize = BigInt(options.logChunkSize ?? DEFAULT_LOG_CHUNK_SIZE);
    const maxLogRangeRetries =
      options.maxLogRangeRetries ?? MAX_LOG_RANGE_RETRIES;

    const chainId = parseRpcQuantity(await rpcCall("eth_chainId", []));
    result.checks.chainId = check(ARBITRUM_SEPOLIA_CHAIN_ID, chainId);
    expect(chainId === ARBITRUM_SEPOLIA_CHAIN_ID, "CHAIN_ID_MISMATCH");

    const receipt = await rpcCall("eth_getTransactionReceipt", [
      manifest.deployment.transactionHash,
    ]);
    expect(isRecord(receipt), "DEPLOYMENT_RECEIPT_MISSING");
    const receiptTxHash = receiptBytes32(receipt.transactionHash);
    const receiptStatus = receiptQuantity(receipt.status);
    const receiptAddressValue = receiptAddress(receipt.contractAddress);
    const receiptBlockNumber = receiptQuantity(receipt.blockNumber);
    const receiptBlockHash = receiptBytes32(receipt.blockHash);
    expect(receiptTxHash === manifest.deployment.transactionHash, "DEPLOYMENT_RECEIPT_TRANSACTION_HASH_MISMATCH");
    expect(receiptStatus === "1", "DEPLOYMENT_RECEIPT_FAILED");
    expect(receiptAddressValue === manifest.deployment.registryAddress, "DEPLOYMENT_RECEIPT_CONTRACT_ADDRESS_MISMATCH");
    expect(receiptBlockNumber === manifest.deployment.blockNumber, "DEPLOYMENT_RECEIPT_BLOCK_NUMBER_MISMATCH");
    expect(receiptBlockHash !== null, "DEPLOYMENT_RECEIPT_BLOCK_HASH_INVALID");

    const deploymentBlock = await getBlock(
      rpcCall,
      decimalQuantity(manifest.deployment.blockNumber),
    );
    expect(
      deploymentBlock.number === manifest.deployment.blockNumber &&
        deploymentBlock.hash === receiptBlockHash,
      "DEPLOYMENT_CANONICAL_BLOCK_HASH_MISMATCH",
    );
    result.checks.deploymentReceipt = check(
      receiptBlockHash,
      deploymentBlock.hash,
    );

    const transaction = await rpcCall("eth_getTransactionByHash", [
      manifest.deployment.transactionHash,
    ]);
    expect(isRecord(transaction), "DEPLOYMENT_TRANSACTION_MISSING");
    const transactionHash = receiptBytes32(transaction.hash);
    const transactionBlockNumber = receiptQuantity(transaction.blockNumber);
    const transactionBlockHash = receiptBytes32(transaction.blockHash);
    const transactionInput = normalizeRpcHex(transaction.input);
    const expectedInput =
      creationBytecode +
      encodeConstructorArgs(
        manifest.roles.administrator,
        manifest.roles.initialAttestor,
      );
    expect(transactionHash === manifest.deployment.transactionHash, "DEPLOYMENT_TRANSACTION_HASH_MISMATCH");
    expect(transaction.to === null, "DEPLOYMENT_TRANSACTION_NOT_CONTRACT_CREATION");
    expect(transactionBlockNumber === manifest.deployment.blockNumber, "DEPLOYMENT_TRANSACTION_BLOCK_NUMBER_MISMATCH");
    expect(transactionBlockHash === receiptBlockHash, "DEPLOYMENT_TRANSACTION_BLOCK_HASH_MISMATCH");
    expect(transactionInput === expectedInput, "DEPLOYMENT_CONSTRUCTOR_INPUT_MISMATCH");
    const actualInputHash = keccak256Hex(
      Buffer.from(transactionInput.slice(2), "hex"),
    );
    const expectedInputHash = keccak256Hex(
      Buffer.from(expectedInput.slice(2), "hex"),
    );
    result.checks.deploymentTransaction = check(
      expectedInputHash,
      actualInputHash,
    );

    const constructorLogs = decodeConstructorReceiptLogs(
      receipt.logs,
      manifest,
      BigInt(manifest.deployment.blockNumber),
    );
    result.checks.constructorEvents = check(2, constructorLogs.length);

    const finalizedHead = await getBlock(rpcCall, "finalized");
    const pinnedBlockNumber =
      options.finalizedBlockNumber === undefined
        ? finalizedHead.number
        : String(options.finalizedBlockNumber);
    expect(/^(0|[1-9][0-9]*)$/.test(pinnedBlockNumber), "FINALIZED_BLOCK_NUMBER_INVALID");
    expect(
      BigInt(finalizedHead.number) >= BigInt(pinnedBlockNumber),
      "REQUESTED_BLOCK_NOT_FINALIZED",
    );
    expect(
      BigInt(pinnedBlockNumber) >= BigInt(manifest.deployment.blockNumber),
      "FINALIZED_BLOCK_BEFORE_DEPLOYMENT",
    );
    const pinnedBlock = await getBlock(rpcCall, decimalQuantity(pinnedBlockNumber));
    if (options.expectedFinalizedBlockHash !== undefined) {
      expect(
        pinnedBlock.hash === options.expectedFinalizedBlockHash,
        "FINALIZED_BLOCK_HASH_ENDPOINT_DISAGREEMENT",
      );
    }
    result.scope.finalizedBlock = {
      number: pinnedBlock.number,
      hash: pinnedBlock.hash,
    };
    result.scope.logRange = {
      fromBlock: manifest.deployment.blockNumber,
      toBlock: pinnedBlock.number,
      chunkSize: chunkSize.toString(),
    };

    const deploymentRuntime = normalizeRpcHex(
      await rpcCall("eth_getCode", [
        manifest.deployment.registryAddress,
        decimalQuantity(manifest.deployment.blockNumber),
      ]),
    );
    const finalizedRuntime = normalizeRpcHex(
      await rpcCall("eth_getCode", [
        manifest.deployment.registryAddress,
        decimalQuantity(pinnedBlock.number),
      ]),
    );
    const deploymentRuntimeHash =
      deploymentRuntime === "0x"
        ? null
        : keccak256Hex(Buffer.from(deploymentRuntime.slice(2), "hex"));
    const finalizedRuntimeHash =
      finalizedRuntime === "0x"
        ? null
        : keccak256Hex(Buffer.from(finalizedRuntime.slice(2), "hex"));
    expect(
      deploymentRuntimeHash === manifest.deployment.runtimeBytecodeHash,
      "DEPLOYMENT_BLOCK_RUNTIME_HASH_MISMATCH",
    );
    expect(
      finalizedRuntimeHash === manifest.deployment.runtimeBytecodeHash,
      "FINALIZED_RUNTIME_HASH_MISMATCH",
    );
    result.checks.runtimeBytecode = {
      deploymentBlock: check(
        manifest.deployment.runtimeBytecodeHash,
        deploymentRuntimeHash,
      ),
      finalizedBlock: check(
        manifest.deployment.runtimeBytecodeHash,
        finalizedRuntimeHash,
      ),
    };

    const logs = await fetchCompleteHistory(
      rpcCall,
      manifest,
      pinnedBlock.number,
      chunkSize,
      maxLogRangeRetries,
    );
    const deploymentTransactionLogs = logs.filter(
      (log) => log.transactionHash === manifest.deployment.transactionHash,
    );
    expect(
      deploymentTransactionLogs.length === constructorLogs.length,
      "HISTORY_DEPLOYMENT_RECEIPT_LOG_MISMATCH",
    );
    const receiptLogIdentities = new Set(constructorLogs.map(logIdentity));
    for (const log of deploymentTransactionLogs) {
      expect(receiptLogIdentities.has(logIdentity(log)), "HISTORY_DEPLOYMENT_RECEIPT_LOG_MISMATCH");
    }

    const eventBlocks = new Map();
    for (const log of logs) {
      const previousHash = eventBlocks.get(log.blockNumber);
      expect(
        previousHash === undefined || previousHash === log.blockHash,
        "HISTORY_LOG_BLOCK_HASH_CONFLICT",
      );
      eventBlocks.set(log.blockNumber, log.blockHash);
    }
    for (const [blockNumber, expectedHash] of eventBlocks.entries()) {
      const header =
        blockNumber === manifest.deployment.blockNumber
          ? deploymentBlock
          : await getBlock(rpcCall, decimalQuantity(blockNumber));
      expect(
        header.hash === expectedHash,
        "HISTORY_LOG_BLOCK_HASH_MISMATCH",
      );
    }

    const replayed = replayRegistryHistory(logs, manifest);
    const pinnedState = await verifyPinnedState(
      rpcCall,
      manifest,
      replayed,
      decimalQuantity(pinnedBlock.number),
    );

    const finalizedHeadAgain = await getBlock(rpcCall, "finalized");
    expect(
      BigInt(finalizedHeadAgain.number) >= BigInt(pinnedBlock.number),
      "FINALIZED_HEAD_REGRESSION_DURING_VERIFICATION",
    );
    const pinnedBlockAgain = await getBlock(
      rpcCall,
      decimalQuantity(pinnedBlock.number),
    );
    expect(
      pinnedBlockAgain.hash === pinnedBlock.hash,
      "FINALIZED_BLOCK_CHANGED_DURING_VERIFICATION",
    );

    result.checks.historyReplay = {
      expected: "all Registry events replay to a valid state",
      actual: {
        totalLogs: logs.length,
        counts: replayed.counts,
        fingerprint: historyFingerprint(logs),
      },
      ok: true,
    };
    result.checks.currentState = {
      administrator: check(replayed.admin, pinnedState.admin),
      pendingAdministrator: check(replayed.pendingAdmin, pinnedState.pendingAdmin),
      attestorCount: check(
        [...replayed.attestors.values()].filter(Boolean).length,
        pinnedState.attestors.length,
      ),
      evidenceHeadCount: check(
        replayed.evidenceHeads.size,
        pinnedState.evidenceHeads.length,
      ),
    };
    result.snapshot = {
      deploymentTransaction: {
        hash: transactionHash,
        from: receiptAddress(transaction.from),
        inputHash: actualInputHash,
        blockNumber: transactionBlockNumber,
        blockHash: transactionBlockHash,
      },
      runtimeBytecode: {
        deploymentBlockHash: deploymentRuntimeHash,
        finalizedBlockHash: finalizedRuntimeHash,
      },
      currentState: pinnedState,
      history: {
        totalLogs: logs.length,
        counts: replayed.counts,
        fingerprint: historyFingerprint(logs),
      },
    };
    result.scope.finalizedHead = finalizedHead;
    result.status = "checks_passed";
    return result;
  } catch (error) {
    return setFailed(result, error, "RPC_REQUEST_FAILED");
  }
}

function comparableSnapshot(result) {
  return JSON.stringify({
    finalizedBlock: result.scope.finalizedBlock,
    deploymentTransaction: result.snapshot?.deploymentTransaction,
    runtimeBytecode: result.snapshot?.runtimeBytecode,
    currentState: result.snapshot?.currentState,
    history: result.snapshot?.history,
  });
}

export function compareRegistryVerificationResults(primary, secondary) {
  if (
    primary?.status !== "checks_passed" ||
    secondary?.status !== "checks_passed"
  ) {
    return { matched: false, reason: "ENDPOINT_CHECKS_NOT_PASSED" };
  }
  if (
    primary.scope.finalizedBlock.number !== secondary.scope.finalizedBlock.number ||
    primary.scope.finalizedBlock.hash !== secondary.scope.finalizedBlock.hash
  ) {
    return { matched: false, reason: "FINALIZED_BLOCK_DISAGREEMENT" };
  }
  if (comparableSnapshot(primary) !== comparableSnapshot(secondary)) {
    return { matched: false, reason: "RPC_ENDPOINT_DISAGREEMENT" };
  }
  return {
    matched: true,
    blockNumber: primary.scope.finalizedBlock.number,
    blockHash: primary.scope.finalizedBlock.hash,
  };
}

/**
 * Creates a read-only JSON-RPC client. No request occurs until rpcCall is used.
 */
export function createFetchRpcClient(
  rpcUrl,
  { authorization = null, xToken = null } = {},
) {
  let endpoint;
  try {
    endpoint = new URL(rpcUrl);
  } catch {
    throw new RegistryRpcError("RPC_URL_INVALID");
  }
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new RegistryRpcError("RPC_URL_INVALID");
  }
  if (
    (authorization !== null &&
      (typeof authorization !== "string" ||
        authorization.trim() === "" ||
        /[\r\n]/.test(authorization))) ||
    (xToken !== null &&
      (typeof xToken !== "string" ||
        xToken.trim() === "" ||
        /[\r\n]/.test(xToken))) ||
    (authorization !== null && xToken !== null)
  ) {
    throw new RegistryRpcError("RPC_AUTH_CONFIGURATION_INVALID");
  }

  const headers = { "content-type": "application/json" };
  if (authorization !== null) {
    headers.authorization = "Bearer " + authorization;
  }
  if (xToken !== null) {
    headers["x-token"] = xToken;
  }

  let requestId = 0;
  return async function rpcCall(method, params) {
    const maxRateLimitRetries = 5;
    for (let attempt = 0; ; attempt += 1) {
      requestId += 1;
      let response;
      try {
        response = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }),
        });
      } catch {
        rpcFail("RPC_REQUEST_FAILED");
      }

      if (response.status === 429 && attempt < maxRateLimitRetries) {
        const retryAfterMs = parseRetryAfterMs(
          response.headers?.get?.("retry-after") ?? null,
        );
        await sleep(retryDelayMs(attempt + 1, retryAfterMs));
        continue;
      }
      if (!response.ok) {
        rpcFail("RPC_HTTP_FAILURE", sanitizeHttpFailure(response.status, method));
      }

      let payload;
      try {
        payload = await response.json();
      } catch {
        rpcFail("RPC_INVALID_JSON");
      }
      if (!payload || payload.jsonrpc !== "2.0" || payload.id !== requestId) {
        rpcFail("RPC_INVALID_RESPONSE");
      }
      if (payload.error) {
        const providerDiagnostic = sanitizeProviderError(payload.error);
        rpcFail(
          providerDiagnostic.category === "archive_state_unavailable"
            ? "RPC_ARCHIVE_STATE_UNAVAILABLE"
            : "RPC_ERROR_RESPONSE",
          providerDiagnostic,
        );
      }
      if (!("result" in payload)) rpcFail("RPC_INVALID_RESPONSE");
      return payload.result;
    }
  };
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new DeploymentManifestValidationError("MANIFEST_UNREADABLE");
  }
}

export function parseVerifierArguments(argv, env = process.env) {
  const parsed = {
    manifestPath: null,
    artifactPath: DEFAULT_REGISTRY_ARTIFACT_PATH,
    rpcUrl: env.PONTE_REGISTRY_RPC_URL?.trim() || null,
    rpcUrlSecondary: env.PONTE_REGISTRY_RPC_URL_SECONDARY?.trim() || null,
    rpcAuthorization: env.PONTE_REGISTRY_RPC_AUTHORIZATION?.trim() || null,
    rpcXToken: env.PONTE_REGISTRY_RPC_X_TOKEN?.trim() || null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    const value = argv[index + 1];
    if (
      !["--manifest", "--artifact", "--rpc-url", "--rpc-url-secondary"].includes(option) ||
      value === undefined ||
      value.startsWith("--")
    ) {
      throw new RegistryRpcError(
        "USAGE: --manifest <path> --rpc-url <url> --rpc-url-secondary <url> [--artifact <path>]",
      );
    }
    if (option === "--manifest") parsed.manifestPath = value;
    if (option === "--artifact") parsed.artifactPath = value;
    if (option === "--rpc-url") parsed.rpcUrl = value;
    if (option === "--rpc-url-secondary") parsed.rpcUrlSecondary = value;
    index += 1;
  }
  if (!parsed.manifestPath || !parsed.rpcUrl) {
    throw new RegistryRpcError(
      "USAGE: --manifest <path> [--rpc-url <url>] [--rpc-url-secondary <url>] [--artifact <path>]; alternatively set PONTE_REGISTRY_RPC_URL and PONTE_REGISTRY_RPC_URL_SECONDARY",
    );
  }
  if (parsed.rpcXToken && !parsed.rpcUrlSecondary) {
    throw new RegistryRpcError("RPC_AUTH_CONFIGURATION_INVALID");
  }
  return parsed;
}

function invalidManifestResult() {
  return {
    schemaVersion: DEPLOYMENT_VERIFICATION_RESULT_VERSION,
    verifier: DEPLOYMENT_VERIFIER_NAME,
    status: "invalid_manifest",
    errorCode: "INVALID_MANIFEST",
    manifest: null,
    scope: null,
    checks: null,
  };
}

async function main() {
  try {
    const args = parseVerifierArguments(process.argv.slice(2), process.env);
    const artifactPath = resolve(process.cwd(), args.artifactPath);
    const artifact = readJson(artifactPath);
    const creationBytecode = artifact?.bytecode?.object;
    const manifest = assertManifestMatchesBuildIdentity(
      readJson(resolve(process.cwd(), args.manifestPath)),
      readRegistryBuildIdentity(artifactPath),
    );

    const primaryRpc = createFetchRpcClient(args.rpcUrl, {
      authorization: args.rpcAuthorization,
    });
    const primary = await verifyRegistryDeployment(
      manifest,
      primaryRpc,
      { creationBytecode },
    );
    let result = primary;
    if (args.rpcUrlSecondary) {
      const primaryOrigin = new URL(args.rpcUrl).origin;
      const secondaryOrigin = new URL(args.rpcUrlSecondary).origin;
      if (primaryOrigin === secondaryOrigin) {
        result.status = "failed";
        result.errorCode = "RPC_ENDPOINTS_MUST_BE_DISTINCT";
        result.scope.endpointComparison = "invalid_configuration";
      } else if (primary.status !== "checks_passed") {
        result.scope.endpointComparison = "not_run_primary_failed";
      } else {
        const secondaryRpc = createFetchRpcClient(args.rpcUrlSecondary, {
          xToken: args.rpcXToken,
        });
        const secondary = await verifyRegistryDeployment(
          manifest,
          secondaryRpc,
          {
            creationBytecode,
            finalizedBlockNumber: primary.scope.finalizedBlock.number,
            expectedFinalizedBlockHash: primary.scope.finalizedBlock.hash,
          },
        );
        const comparison = compareRegistryVerificationResults(primary, secondary);
        applyEndpointComparisonResult(result, comparison, secondary);
      }
    } else {
      appendNotCheckedUnique(result.scope, "approval_grade_two_endpoint_comparison");
    }

    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    process.exitCode =
      result.status !== "checks_passed"
        ? 1
        : result.scope.endpointCount < 2 ||
            result.scope.endpointComparison?.matched !== true
          ? 2
          : 0;
  } catch (error) {
    if (error instanceof DeploymentManifestValidationError) {
      process.stdout.write(JSON.stringify(invalidManifestResult(), null, 2) + "\n");
    } else {
      process.stdout.write(
        JSON.stringify(
          {
            schemaVersion: DEPLOYMENT_VERIFICATION_RESULT_VERSION,
            verifier: DEPLOYMENT_VERIFIER_NAME,
            status: "invalid_arguments",
            errorCode:
              error instanceof RegistryRpcError ? error.code : "INVALID_ARGUMENTS",
            manifest: null,
            scope: null,
            checks: null,
          },
          null,
          2,
        ) + "\n",
      );
    }
    process.exitCode = 1;
  }
}

if (import.meta.url === "file://" + process.argv[1]) await main();
