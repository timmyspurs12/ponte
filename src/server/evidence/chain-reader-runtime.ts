import "server-only";

import { TrustedEvidenceChainReader } from "./trusted-reader";
import {
  resolveTrustedReaderConfig,
  type TrustedReaderConfigResult,
} from "./trusted-reader-config";

/**
 * Server-only runtime composition for the trusted, read-only Registry reader.
 *
 * The reader is configured from the committed deployment manifest, matching
 * build identity, and fixed Arbitrum Sepolia HTTPS RPC endpoint.
 *
 * Constructing the reader validates its configuration but does not contact the
 * RPC endpoint. A chain read occurs only when readAnchorObservation() is invoked.
 * An anchor remains unverified until a matching finalized EvidenceAnchored
 * receipt is successfully checked.
 *
 * No caller input, request field, or environment variable can choose or override
 * the Registry address, expected runtime hash, or RPC endpoint.
 */
export function resolveEvidenceChainReader(): TrustedEvidenceChainReader | null {
  return resolveTrustedEvidenceReader();
}

/**
 * Resolves the trusted read-only reader, or `null` if committed configuration
 * fails validation.
 *
 * Takes no parameters. Deployment identity and endpoint values come exclusively
 * from the committed server-controlled records.
 */
export function resolveTrustedEvidenceReader(): TrustedEvidenceChainReader | null {
  const resolved: TrustedReaderConfigResult = resolveTrustedReaderConfig();
  if (!resolved.ok) return null;
  return new TrustedEvidenceChainReader(resolved.config);
}

/**
 * Describes the current reader and evidence-verification state for operational
 * logs and documentation. A configured reader does not itself prove an anchor.
 * Never surfaced to an API client as a verification claim.
 */
export function evidenceChainReaderUnavailableReason(): string {
  const resolved = resolveTrustedReaderConfig();
  const gate = resolved.ok
    ? "the read-only Registry reader is configured from committed Arbitrum Sepolia records"
    : `the read-only Registry reader is refused by committed configuration validation (${resolved.failure}), so no reader is available`;
  return `${gate}; anchoring is not verified until a matching finalized EvidenceAnchored receipt is checked.`;
}
