/**
 * The read-only recovery lookup (PR-B).
 *
 * Wraps the existing `ReadOnlyRpcClient` — whose method allowlist already
 * permits `eth_getTransactionByHash` and is deliberately **not** extended
 * by this module. The same client cannot broadcast: broadcasting lives
 * behind the separate `AnchorBroadcaster` interface, and no allowlist
 * weakening happens anywhere in PR-B.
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

const TRANSACTION_HASH_PATTERN = /^0x[0-9a-f]{64}$/;

/** Builds the read-only `eth_getTransactionByHash` lookup. */
export function createRpcTransactionLookup(
  options: RpcTransactionLookupOptions,
): AnchorTransactionLookup {
  const client = new ReadOnlyRpcClient({
    url: options.url,
    timeoutMs: options.timeoutMs ?? 15_000,
    fetchImpl: options.fetchImpl,
  });
  return {
    async getTransaction(transactionHash: string): Promise<"known" | "unknown"> {
      if (!TRANSACTION_HASH_PATTERN.test(transactionHash)) {
        throw new Error("TRANSACTION_HASH_INVALID");
      }
      const result = await client.call("eth_getTransactionByHash", [
        transactionHash,
      ]);
      return result === null || result === undefined ? "unknown" : "known";
    },
  };
}
