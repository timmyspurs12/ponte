/**
 * The separately bounded broadcaster interface (PR-B).
 *
 * The broadcaster receives **only** the exact raw signed transaction bytes
 * that `ponte_record_anchor_signed` already persisted — never calldata to
 * re-sign, never a nonce to choose, never credentials. This interface is
 * distinct from the read-only RPC transport
 * (`../evidence/rpc-read-only-transport.ts`), whose method allowlist stays
 * unchanged: broadcasting never goes through the read-only client, and the
 * read-only client can never broadcast.
 *
 * The three-way outcome exists so an acknowledgement the network may or may
 * not have accepted is never collapsed into a definite failure:
 *
 * - `accepted` — the network returned a transaction hash (checked against
 *   the persisted hash before submission is recorded);
 * - `ambiguous` — the outcome is unknown (timeout, dropped acknowledgement);
 *   it must not be treated as a definite failure and must never trigger a
 *   rebuild of a different transaction;
 * - `rejected` — a definite refusal (the node will not accept these bytes).
 *
 * Production has **no approved broadcaster**, so the production wiring
 * passes `null` and the CLI fails closed before claiming; tests inject
 * deterministic doubles through this interface.
 */

/** The raw signed bytes to broadcast — exactly as persisted. */
export type AnchorBroadcastRequest = {
  readonly rawTransaction: string;
};

export type AnchorBroadcastOutcome =
  | { readonly status: "accepted"; readonly transactionHash: string }
  | { readonly status: "ambiguous" }
  | { readonly status: "rejected" };

export interface AnchorBroadcaster {
  broadcast(
    request: AnchorBroadcastRequest,
  ): Promise<AnchorBroadcastOutcome>;
}

/** Broadcaster-side failures; surfaced as `broadcast_rejected`. */
export class AnchorBroadcasterError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "AnchorBroadcasterError";
  }
}
