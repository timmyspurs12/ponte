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
 *   transaction object — required fields present with valid Ethereum
 *   JSON-RPC formats (addresses, quantities, byte data, type/fee fields,
 *   nullable pending block metadata) — whose `hash` matches the requested
 *   hash case-insensitively;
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

/** Ethereum JSON-RPC formats (RFC-style strictness, no shorthand). */
const HEX_HASH = /^0x[0-9a-fA-F]{64}$/;
const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** Quantities are `0x`-prefixed with no leading zeros (`0x0` is valid). */
const HEX_QUANTITY = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/;
/** Byte data is `0x` plus an even number of hex digits. */
const HEX_DATA = /^0x(?:[0-9a-fA-F]{2})*$/;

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
  return typeof value === "object" && value !== null;
}

function isHexHash(value: unknown): boolean {
  return typeof value === "string" && HEX_HASH.test(value);
}

function isHexAddressOrNull(value: unknown): boolean {
  return value === null || (typeof value === "string" && HEX_ADDRESS.test(value));
}

function isQuantity(value: unknown): boolean {
  return typeof value === "string" && HEX_QUANTITY.test(value);
}

function isQuantityOrNull(value: unknown): boolean {
  return value === null || isQuantity(value);
}

function isHashOrNull(value: unknown): boolean {
  return value === null || (typeof value === "string" && HEX_HASH.test(value));
}

function isByteData(value: unknown): boolean {
  return typeof value === "string" && HEX_DATA.test(value);
}

/**
 * Structural validation of a non-null `eth_getTransactionByHash` result as
 * a well-formed Ethereum transaction object. Returns false for anything
 * missing, mistyped or malformed; callers map that to the fixed
 * `RPC_TRANSACTION_MALFORMED` failure (never a value-bearing error).
 *
 * Nullable block metadata (`blockHash`, `blockNumber`, `transactionIndex`)
 * is accepted as `null` — that is the pending-transaction shape. The fee
 * basis must be coherent: either `gasPrice`, or both EIP-1559 fields.
 */
function isWellFormedTransaction(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  // Identity and core fields.
  if (!isHexHash(value.hash)) return false;
  if (typeof value.from !== "string" || !HEX_ADDRESS.test(value.from)) {
    return false;
  }
  if (!isHexAddressOrNull(value.to)) return false;
  if (!isQuantity(value.nonce)) return false;
  if (!isQuantity(value.gas)) return false;
  if (!isQuantity(value.value)) return false;
  // Input payload: the standard field is `input`; `data` is the legacy
  // alias. At least one must be present and valid.
  const input = value.input !== undefined ? value.input : value.data;
  if (!isByteData(input)) return false;
  // Transaction type: optional in older responses, strict when present.
  if (value.type !== undefined && !isQuantity(value.type)) return false;
  // Fee basis: legacy `gasPrice` or the EIP-1559 pair — at least one
  // coherent basis, each field a valid quantity when present.
  const hasLegacyFee = value.gasPrice !== undefined;
  const has1559 =
    value.maxFeePerGas !== undefined || value.maxPriorityFeePerGas !== undefined;
  if (has1559) {
    if (!isQuantity(value.maxFeePerGas) || !isQuantity(value.maxPriorityFeePerGas)) {
      return false;
    }
  }
  if (!hasLegacyFee && !has1559) return false;
  if (hasLegacyFee && !isQuantity(value.gasPrice)) return false;
  // Pending transactions report null block metadata; included transactions
  // report valid values. The keys must be present either way.
  if (!("blockHash" in value) || !isHashOrNull(value.blockHash)) return false;
  if (!("blockNumber" in value) || !isQuantityOrNull(value.blockNumber)) {
    return false;
  }
  if (!("transactionIndex" in value) || !isQuantityOrNull(value.transactionIndex)) {
    return false;
  }
  return true;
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
