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
 *   transaction object whose `hash` matches the requested hash
 *   case-insensitively;
 * - malformed or mismatched responses throw: a lookup **failure** is never
 *   reported as `known`, and the orchestrator records it as
 *   `rpc_unavailable` — a lookup failure can never mark a job submitted.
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
      if (!isPlainObject(result)) {
        throw new RpcLookupFailure("RPC_TRANSACTION_MALFORMED");
      }
      const returnedHash = result.hash;
      if (typeof returnedHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(returnedHash)) {
        throw new RpcLookupFailure("RPC_TRANSACTION_MALFORMED");
      }
      if (returnedHash.toLowerCase() !== transactionHash.toLowerCase()) {
        throw new RpcLookupFailure("RPC_TRANSACTION_HASH_MISMATCH");
      }
      return "known";
    },
  };
}
