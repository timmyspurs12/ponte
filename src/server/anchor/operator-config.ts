/**
 * Operator-side trusted Registry configuration (PR-B).
 *
 * Same discipline as `../evidence/trusted-reader-config`: this module takes
 * **no input**, and no environment variable, request field or flag can supply
 * a Registry address. A Sepolia deployment manifest is committed, but
 * operator-specific independent review/approval and configuration activation
 * have not been completed. `resolveAnchorOperatorConfig()` therefore reports
 * `CONFIG_MISSING` unconditionally and the production CLI fails closed
 * **before it claims any job**.
 *
 * A valid configuration exists only as an injected dependency of the
 * orchestration (deterministic test doubles), exactly as the task requires
 * until the committed deployment artefacts have been independently reviewed
 * and this operator-specific resolver is deliberately activated. Nothing here
 * invents an address or a bytecode hash, and the synthetic test Registry is
 * never a production fallback.
 */

/** The only failure reachable until operator-specific approval/configuration is activated. */
export type AnchorOperatorConfigFailure = "CONFIG_MISSING";

/**
 * The trusted Registry facts the orchestrator validates persisted evidence
 * against. Issued only by this module's resolver (which currently never
 * succeeds) or by an injected test double.
 */
export type AnchorOperatorTrustConfig = {
  /** Canonical lowercase `0x`-prefixed Registry address. */
  readonly registryAddress: string;
  /** Decimal chain id the Registry is deployed on ("421614"). */
  readonly chainId: string;
  /**
   * The independently approved authorized attestor — the only address whose
   * signature the Registry's `anchor()` accepts. Like the Registry address
   * it must come from the reviewed deployment configuration, never from a
   * CLI argument, an environment variable or a caller; until independent
   * review and operator-specific activation are complete, configuration stays
   * `CONFIG_MISSING`.
   */
  readonly authorizedAttestor: string;
};

export type AnchorOperatorConfigResult =
  | { readonly ok: true; readonly config: AnchorOperatorTrustConfig }
  | { readonly ok: false; readonly failure: AnchorOperatorConfigFailure };

/**
 * The single server-controlled configuration source for the operator CLI.
 *
 * Takes no parameters. It currently returns `CONFIG_MISSING` because the
 * operator-specific review/approval and activation are not complete, even
 * though the Registry deployment artefact exists. There is deliberately no
 * environment variable, file path, command-line argument or request field
 * that can supply the configuration, so the CLI cannot be enabled by
 * configuration accident and a caller-supplied Registry address is never trusted.
 */
export function resolveAnchorOperatorConfig(): AnchorOperatorConfigResult {
  return { ok: false, failure: "CONFIG_MISSING" };
}
