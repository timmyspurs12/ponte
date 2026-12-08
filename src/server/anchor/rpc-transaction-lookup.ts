/**
 * The read-only recovery lookup (PR-B).
 *
 * Wraps the existing `ReadOnlyRpcClient` — whose method allowlist already
 * permits `eth_chainId` and `eth_getTransactionByHash` and is deliberately
 * **not** extended by this module. The same client cannot broadcast:
 * broadcasting lives behind the separate `AnchorBroadcaster` interface, and
 * no allowlist weakening happens anywhere in PR-B.
 *
 * Hardening for existence checks:
 *
 * - every lookup first establishes that the endpoint reports chain ID
 *   `421614` (the persisted evidence's chain) — an endpoint on any other
 *   chain can vouch for nothing here;
 * - a non-null `eth_getTransactionByHash` result must be a well-formed
 *   signed transaction object per the published `ethereum/execution-apis`
 *   `TransactionInfo` schema: a supported transaction type (`0x0`–`0x4`)
 *   with that type's required field set — fee fields, `chainId` pinned to
 *   `421614` where the type requires it, validated `accessList` /
 *   `blobVersionedHashes` / `authorizationList` contents, and the type's
 *   signature fields (`v`/`r`/`s` for legacy, `yParity`/`r`/`s` for typed
 *   transactions), a required `input` payload (no `data` substitute), an
 *   optional destination for types `0x0`–`0x2` (`null` or an address when
 *   present) and a required non-null destination for `0x3`/`0x4` — plus
 *   block metadata matching the result union: all four fields
 *   (`blockHash`, `blockNumber`, `transactionIndex`, `blockTimestamp`)
 *   required and valid for an included transaction (`TransactionInfo`),
 *   and omitted-or-null for a pending one (`PendingTransactionInfo`) —
 *   whose `hash` matches the requested hash case-insensitively;
 * - malformed or mismatched responses throw: a lookup **failure** is never
 *   reported as `known`, and the orchestrator records it as
 *   `rpc_unavailable` — a lookup failure can never mark a job submitted.
 *
 * Scope: this is an **existence check only**. It does not independently
 * verify transaction inclusion, block confirmation or finality — trusted
 * confirmation remains outside PR-B with the verification pipeline.
 *
 * The module imports `server-only` transitively (through the transport),
 * so the CLI entry point loads the standard inert marker shim — the same
 * pattern `scripts/seed-fixtures.ts` uses for server modules.
 */

import { ReadOnlyRpcClient } from "../evidence/rpc-read-only-transport";
import type { AnchorTransactionLookup } from "./ports";

export type RpcTransactionLookupOptions = {
  readonly url: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
};

/** The chain the persisted evidence and the Registry are pinned to. */
export const ANCHOR_LOOKUP_CHAIN_ID = 421614n;

const TRANSACTION_HASH_PATTERN = /^0x[0-9a-f]{64}$/;

/** Ethereum JSON-RPC formats (execution-apis base types, case-tolerant). */
const HEX_HASH = /^0x[0-9a-fA-F]{64}$/;
const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** Quantities are `0x`-prefixed with no leading zeros (`0x0` is valid). */
const HEX_QUANTITY = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/;
/** Byte data is `0x` plus an even number of hex digits. */
const HEX_DATA = /^0x(?:[0-9a-fA-F]{2})*$/;
/** `byte` — one or two hex digits (signature parity values). */
const HEX_BYTE = /^0x[0-9a-fA-F]{1,2}$/;

/**
 * The transaction types this validator supports. Any other `type` value
 * — including a syntactically valid quantity like `0x5` — is rejected
 * rather than accepted as an arbitrary quantity.
 */
const SUPPORTED_TX_TYPES = new Set(["0x0", "0x1", "0x2", "0x3", "0x4"]);

/** Fixed, endpoint-independent failure codes — never carry endpoint data. */
export type RpcLookupFailureCode =
  | "TRANSACTION_HASH_INVALID"
  | "RPC_CHAIN_ID_UNAVAILABLE"
  | "RPC_CHAIN_ID_MISMATCH"
  | "RPC_TRANSACTION_MALFORMED"
  | "RPC_TRANSACTION_HASH_MISMATCH";

export class RpcLookupFailure extends Error {
  constructor(readonly code: RpcLookupFailureCode) {
    super(code);
    this.name = "RpcLookupFailure";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHexHash(value: unknown): boolean {
  return typeof value === "string" && HEX_HASH.test(value);
}

function isAddress(value: unknown): value is string {
  return typeof value === "string" && HEX_ADDRESS.test(value);
}

function isQuantity(value: unknown): value is string {
  return typeof value === "string" && HEX_QUANTITY.test(value);
}

function isByteData(value: unknown): boolean {
  return typeof value === "string" && HEX_DATA.test(value);
}

function isHexByte(value: unknown): boolean {
  return typeof value === "string" && HEX_BYTE.test(value);
}

/** `uint256`: a quantity of at most 64 hex digits. */
function isUint256(value: unknown): boolean {
  return isQuantity(value) && value.length - 2 <= 64;
}

/** `uint64`: a quantity of at most 16 hex digits. */
function isUint64(value: unknown): boolean {
  return isQuantity(value) && value.length - 2 <= 16;
}

/**
 * The transaction's chain ID must pin the evidence chain (`421614`).
 * Types 0x1–0x4 require the field; a legacy response may omit it but may
 * never contradict it.
 */
function isExpectedChainId(value: unknown): boolean {
  return isQuantity(value) && BigInt(value) === ANCHOR_LOOKUP_CHAIN_ID;
}

/**
 * `AccessList`: an array of `{ address, storageKeys }` entries with no
 * other keys (`additionalProperties: false` in the schema), every storage
 * key a valid 32-byte hash — array contents are validated, not just the
 * presence of the property.
 */
function isAccessList(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every((entry) => {
    if (!isPlainObject(entry)) return false;
    const keys = Object.keys(entry);
    if (keys.length !== 2 || !("address" in entry) || !("storageKeys" in entry)) {
      return false;
    }
    if (!isAddress(entry.address)) return false;
    return Array.isArray(entry.storageKeys) && entry.storageKeys.every(isHexHash);
  });
}

/** `blobVersionedHashes`: an array of 32-byte hashes. */
function isBlobVersionedHashes(value: unknown): boolean {
  return Array.isArray(value) && value.every(isHexHash);
}

/**
 * `AuthorizationList` (EIP-7702): every entry carries `chainId`, `nonce`,
 * `address`, `yParity`, `r` and `s` in valid formats. The per-entry
 * `chainId` is format-checked only — EIP-7702 permits `0x0` there for
 * chain-agnostic delegations; the transaction-level chain check still
 * applies to the top-level `chainId`.
 */
function isAuthorizationList(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every(
    (entry) =>
      isPlainObject(entry) &&
      isUint256(entry.chainId) &&
      isUint64(entry.nonce) &&
      isAddress(entry.address) &&
      isHexByte(entry.yParity) &&
      isUint256(entry.r) &&
      isUint256(entry.s),
  );
}

/**
 * Block metadata follows the official `eth_getTransactionByHash` result
 * union (`TransactionInfo` | `PendingTransactionInfo`):
 *
 * - included (`TransactionInfo`): `blockHash`, `blockNumber`,
 *   `transactionIndex` and `blockTimestamp` are all required and must be
 *   valid non-null values (hash, quantity, quantity, quantity);
 * - pending (`PendingTransactionInfo`): only `from` and `hash` are
 *   contextually required — each of the four metadata fields may be
 *   omitted or, when supplied, must be `null`.
 *
 * Any pending response that supplies a non-null value for one of those
 * fields, and any partially populated included shape (a mix of non-null
 * fields with missing or null fields), is rejected. A present but
 * malformed non-null value fails outright in either shape.
 */
function hasCoherentBlockMetadata(value: Record<string, unknown>): boolean {
  const fields: Array<[string, (candidate: unknown) => boolean]> = [
    ["blockHash", isHexHash],
    ["blockNumber", isQuantity],
    ["transactionIndex", isQuantity],
    ["blockTimestamp", isQuantity],
  ];
  let included = true;
  let pending = true;
  for (const [key, isValid] of fields) {
    if (!Object.hasOwn(value, key)) {
      // Absent: pending-eligible, never included.
      included = false;
      continue;
    }
    const raw = value[key];
    if (raw === null) {
      // Null: pending-eligible, never included.
      included = false;
      continue;
    }
    if (!isValid(raw)) {
      // Present, non-null and malformed: neither schema shape.
      return false;
    }
    // Valid non-null: included-eligible, never pending.
    pending = false;
  }
  return included || pending;
}

/** Legacy signature: `v`, `r` and `s` are all quantities. */
function hasLegacySignature(value: Record<string, unknown>): boolean {
  return isQuantity(value.v) && isQuantity(value.r) && isQuantity(value.s);
}

/**
 * Typed-transaction signature: `yParity`, `r` and `s` are required; the
 * deprecated `v` alternative is optional but must be a byte when present.
 */
function hasTypedSignature(value: Record<string, unknown>): boolean {
  if (!isHexByte(value.yParity) || !isQuantity(value.r) || !isQuantity(value.s)) {
    return false;
  }
  return value.v === undefined || isHexByte(value.v);
}

/** EIP-1559/4844/7702 fee pair. */
function hasDynamicFeeFields(value: Record<string, unknown>): boolean {
  return (
    isQuantity(value.maxFeePerGas) && isQuantity(value.maxPriorityFeePerGas)
  );
}

/** `gasPrice` is required for types 0x0–0x2; optional (but valid) for 0x3/0x4. */
function hasGasPrice(value: Record<string, unknown>, required: boolean): boolean {
  if (value.gasPrice === undefined) return !required;
  return isQuantity(value.gasPrice);
}

/**
 * Full structural validation of a non-null `eth_getTransactionByHash`
 * result against the published `ethereum/execution-apis` schemas
 * (`TransactionInfo` / `PendingTransactionInfo`): common identity/payload
 * fields (including the required `input`), a supported transaction type
 * with that type's required field set (fees, chain ID, access list,
 * blob/authorization payloads, signature, destination rules), and block
 * metadata matching `TransactionInfo` (all four fields required and
 * valid) or `PendingTransactionInfo` (each field omitted or null).
 * Returns false for anything missing, mistyped, unsupported or
 * inconsistent; callers map that to the fixed `RPC_TRANSACTION_MALFORMED`
 * failure (never a value-bearing error).
 */
function isWellFormedTransaction(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  // Common identity and payload fields.
  if (!isHexHash(value.hash)) return false;
  if (!isAddress(value.from)) return false;
  if (!isQuantity(value.nonce)) return false;
  if (!isQuantity(value.gas)) return false;
  if (!isQuantity(value.value)) return false;
  // The official `TransactionSigned` schemas require `input`; a `data`
  // substitute is not accepted.
  if (!isByteData(value.input)) return false;
  // The type must be present and supported — an arbitrary quantity such
  // as `0x5` is rejected, not accepted.
  if (typeof value.type !== "string" || !SUPPORTED_TX_TYPES.has(value.type)) {
    return false;
  }
  if (!hasCoherentBlockMetadata(value)) return false;

  switch (value.type) {
    case "0x0": {
      // Legacy: the schema does not require `to` — an omitted
      // destination is valid, and a present one must be `null`
      // (contract creation) or an address; gasPrice and the v/r/s
      // signature are required; chainId is optional but must pin this
      // chain when supplied.
      if (value.to !== undefined && value.to !== null && !isAddress(value.to)) {
        return false;
      }
      if (!hasGasPrice(value, true)) return false;
      if (!hasLegacySignature(value)) return false;
      return value.chainId === undefined || isExpectedChainId(value.chainId);
    }
    case "0x1": {
      // EIP-2930: gasPrice, chainId, accessList and yParity/r/s; `to` is
      // optional as above.
      if (value.to !== undefined && value.to !== null && !isAddress(value.to)) {
        return false;
      }
      if (!hasGasPrice(value, true)) return false;
      if (!isExpectedChainId(value.chainId)) return false;
      if (!isAccessList(value.accessList)) return false;
      return hasTypedSignature(value);
    }
    case "0x2": {
      // EIP-1559: the dynamic-fee pair plus gasPrice (effective), chainId,
      // accessList and yParity/r/s; `to` is optional as above.
      if (value.to !== undefined && value.to !== null && !isAddress(value.to)) {
        return false;
      }
      if (!hasGasPrice(value, true)) return false;
      if (!hasDynamicFeeFields(value)) return false;
      if (!isExpectedChainId(value.chainId)) return false;
      if (!isAccessList(value.accessList)) return false;
      return hasTypedSignature(value);
    }
    case "0x3": {
      // EIP-4844: destination required (non-null), blob fee and versioned
      // hashes, dynamic fees, chainId, accessList and signature.
      if (!isAddress(value.to)) return false;
      if (!hasDynamicFeeFields(value)) return false;
      if (!isQuantity(value.maxFeePerBlobGas)) return false;
      if (!hasGasPrice(value, false)) return false;
      if (!isExpectedChainId(value.chainId)) return false;
      if (!isAccessList(value.accessList)) return false;
      if (!isBlobVersionedHashes(value.blobVersionedHashes)) return false;
      return hasTypedSignature(value);
    }
    case "0x4": {
      // EIP-7702: delegation target required (non-null), authorization
      // list validated entry by entry, dynamic fees, chainId, accessList
      // and signature.
      if (!isAddress(value.to)) return false;
      if (!hasDynamicFeeFields(value)) return false;
      if (!hasGasPrice(value, false)) return false;
      if (!isExpectedChainId(value.chainId)) return false;
      if (!isAccessList(value.accessList)) return false;
      if (!isAuthorizationList(value.authorizationList)) return false;
      return hasTypedSignature(value);
    }
    default:
      // Unreachable — SUPPORTED_TX_TYPES gates the switch — but fail
      // closed rather than ever reporting an unknown type as known.
      return false;
  }
}

/** Builds the read-only chain-id + `eth_getTransactionByHash` lookup. */
export function createRpcTransactionLookup(
  options: RpcTransactionLookupOptions,
): AnchorTransactionLookup {
  const client = new ReadOnlyRpcClient({
    url: options.url,
    timeoutMs: options.timeoutMs ?? 15_000,
    fetchImpl: options.fetchImpl,
  });

  async function assertExpectedChain(): Promise<void> {
    let chainId: unknown;
    try {
      chainId = await client.call("eth_chainId", []);
    } catch {
      throw new RpcLookupFailure("RPC_CHAIN_ID_UNAVAILABLE");
    }
    if (typeof chainId !== "string" || !/^0x[0-9a-fA-F]+$/.test(chainId)) {
      throw new RpcLookupFailure("RPC_CHAIN_ID_UNAVAILABLE");
    }
    let parsed: bigint;
    try {
      parsed = BigInt(chainId);
    } catch {
      throw new RpcLookupFailure("RPC_CHAIN_ID_UNAVAILABLE");
    }
    if (parsed !== ANCHOR_LOOKUP_CHAIN_ID) {
      throw new RpcLookupFailure("RPC_CHAIN_ID_MISMATCH");
    }
  }

  return {
    async getTransaction(transactionHash: string): Promise<"known" | "unknown"> {
      if (!TRANSACTION_HASH_PATTERN.test(transactionHash)) {
        throw new RpcLookupFailure("TRANSACTION_HASH_INVALID");
      }
      // Establish the endpoint's chain before it may vouch for anything.
      await assertExpectedChain();

      const result = await client.call("eth_getTransactionByHash", [
        transactionHash,
      ]);
      if (result === null || result === undefined) return "unknown";
      // Full structural validation first: a malformed object is a lookup
      // failure, never `known` — and only a well-formed transaction may
      // reach the case-insensitive hash comparison.
      if (!isWellFormedTransaction(result)) {
        throw new RpcLookupFailure("RPC_TRANSACTION_MALFORMED");
      }
      const returnedHash = (result as { hash: string }).hash;
      if (returnedHash.toLowerCase() !== transactionHash.toLowerCase()) {
        throw new RpcLookupFailure("RPC_TRANSACTION_HASH_MISMATCH");
      }
      return "known";
    },
  };
}
