/**
 * The narrowly defined external signer interface (PR-B).
 *
 * Signing capability lives behind this interface and nowhere else: the
 * orchestrator passes only the Registry address, the frozen calldata and the
 * chain id, and receives only raw signed transaction bytes. The private key
 * never enters this process, the repository, command-line arguments or logs.
 *
 * The result is fully re-derived from the raw bytes by the orchestrator
 * (`ethers.Transaction.from`): transaction hash, nonce, `to`, `data` and
 * `chainId` are checked against what was requested, so a signer — however
 * misbehaving — cannot redirect the transaction to another contract, another
 * chain, another calldata, or return a hash that disagrees with the bytes.
 */

/** What the signer may see: the destination, the calldata and the chain. */
export type AnchorSignRequest = {
  /** Canonical lowercase Registry address the call targets. */
  readonly to: string;
  /** Exact ABI-encoded calldata from `buildAnchorCalldata`. */
  readonly data: string;
  /** Decimal chain id, e.g. "421614". */
  readonly chainId: string;
};

/** The only thing the signer may return: the raw signed transaction. */
export type AnchorSignedTransaction = {
  /** RLP-encoded signed transaction, `0x`-prefixed hex. */
  readonly rawTransaction: string;
};

/**
 * A signing capability. Production has **no approved signer** yet, so the
 * production wiring passes `null` and the CLI fails closed before claiming;
 * tests inject deterministic doubles through this interface.
 */
export interface AnchorSigner {
  signTransaction(request: AnchorSignRequest): Promise<AnchorSignedTransaction>;
}

/** Signer-side failures, mapped to the `signing_failed` lifecycle class. */
export class AnchorSignerError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "AnchorSignerError";
  }
}
