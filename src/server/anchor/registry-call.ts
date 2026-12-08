/**
 * The frozen Registry `anchor` call for the operator CLI (PR-B).
 *
 * The ABI fragment is derived from the contract source
 * (`contracts/src/PonteRouteDecisionEvidenceRegistry.sol`, `function anchor`)
 * rather than copied from a build artefact, so a source change cannot
 * silently desynchronise the encoder — the same discipline
 * `../evidence/anchor-verification.ts` uses for the event signature. The
 * deployment manifest pins the canonical ABI hash
 * (`contracts/tools/registry-build-identity.mjs`); with no manifest approved
 * yet, this fragment is what the orchestration encodes against and what the
 * tests cross-check against the Solidity declaration.
 *
 * Every value that goes into the calldata comes from the **persisted**
 * `route_decision_evidence` row — never regenerated, never re-derived from
 * mutable application data. The Registry address is the `to` of the
 * transaction and must equal the trusted operator configuration.
 */

import { Interface, keccak256 } from "ethers";

/**
 * Human-readable ABI of the Registry append call, transcribed from the
 * Solidity declaration:
 *
 * ```solidity
 * function anchor(
 *     bytes32 evidenceId,
 *     uint64 sequence,
 *     EvidenceKind kind,
 *     bytes32 previousPayloadHash,
 *     bytes32 payloadHash
 * ) external
 * ```
 *
 * `EvidenceKind` is a `uint8` enum in Solidity; the only accepted value for
 * this call is `SimulatedRouteDecision` (1).
 */
export const REGISTRY_ANCHOR_FUNCTION =
  "function anchor(bytes32 evidenceId, uint64 sequence, uint8 kind, bytes32 previousPayloadHash, bytes32 payloadHash)";

/** Pinned encoding surface. Constructed once; immutable by ethers. */
export const REGISTRY_ANCHOR_INTERFACE = new Interface([
  REGISTRY_ANCHOR_FUNCTION,
]);

/** `chain_id = 421614` is a CHECK constraint on the persisted evidence. */
export const EXPECTED_CHAIN_ID = "421614";

/** `EvidenceKind.SimulatedRouteDecision` in the deployed Registry enum. */
export const EXPECTED_EVIDENCE_KIND = 1;

const UINT64_MAX = (1n << 64n) - 1n;
const ZERO_BYTES32 = Buffer.alloc(32, 0);

export type AnchorCallValidationCode =
  | "EVIDENCE_ID_INVALID"
  | "REGISTRY_ADDRESS_INVALID"
  | "REGISTRY_MISMATCH"
  | "CHAIN_MISMATCH"
  | "SEQUENCE_INVALID"
  | "KIND_MISMATCH"
  | "PREVIOUS_PAYLOAD_HASH_INVALID"
  | "PAYLOAD_HASH_INVALID";

/** Thrown before any signing or broadcast when persisted evidence is wrong. */
export class AnchorCallValidationError extends Error {
  constructor(readonly code: AnchorCallValidationCode) {
    super(code);
    this.name = "AnchorCallValidationError";
  }
}

/**
 * The exact persisted evidence fields the call is built from — the eight
 * columns `ponte_anchor_operator` may SELECT, and nothing else. Private
 * envelope material (ciphertext, DEKs, salts) is never read by this path.
 */
export type PersistedAnchorEvidence = {
  readonly id: string;
  readonly publicEvidenceId: Buffer;
  readonly chainId: string;
  readonly registryAddress: Buffer;
  readonly sequence: string;
  readonly evidenceKind: number;
  readonly previousPayloadHash: Buffer;
  readonly payloadHash: Buffer;
};

function bytes32(value: Buffer, code: AnchorCallValidationCode): Buffer {
  if (value.length !== 32) throw new AnchorCallValidationError(code);
  return value;
}

function isNonZero(value: Buffer): boolean {
  return !value.equals(ZERO_BYTES32);
}

/**
 * Validates the persisted evidence against the trusted configuration.
 *
 * Throws `AnchorCallValidationError` on any inconsistency; returns nothing
 * on success. The Registry address check is a cross-check of the persisted
 * row against operator-trusted configuration — a caller-supplied address is
 * never consulted.
 */
export function validatePersistedEvidence(
  evidence: PersistedAnchorEvidence,
  config: { registryAddress: string; chainId: string },
): void {
  if (
    evidence.publicEvidenceId.length !== 32 ||
    !isNonZero(evidence.publicEvidenceId)
  ) {
    throw new AnchorCallValidationError("EVIDENCE_ID_INVALID");
  }
  if (evidence.registryAddress.length !== 20) {
    throw new AnchorCallValidationError("REGISTRY_ADDRESS_INVALID");
  }
  if (!/^0x[0-9a-f]{40}$/.test(config.registryAddress)) {
    throw new AnchorCallValidationError("REGISTRY_ADDRESS_INVALID");
  }
  const persistedRegistry = `0x${evidence.registryAddress.toString("hex")}`;
  if (persistedRegistry !== config.registryAddress) {
    throw new AnchorCallValidationError("REGISTRY_MISMATCH");
  }
  if (
    evidence.chainId !== EXPECTED_CHAIN_ID ||
    config.chainId !== EXPECTED_CHAIN_ID
  ) {
    throw new AnchorCallValidationError("CHAIN_MISMATCH");
  }
  let sequence: bigint;
  try {
    sequence = BigInt(evidence.sequence);
  } catch {
    throw new AnchorCallValidationError("SEQUENCE_INVALID");
  }
  if (sequence < 1n || sequence > UINT64_MAX) {
    throw new AnchorCallValidationError("SEQUENCE_INVALID");
  }
  if (evidence.evidenceKind !== EXPECTED_EVIDENCE_KIND) {
    throw new AnchorCallValidationError("KIND_MISMATCH");
  }
  bytes32(evidence.previousPayloadHash, "PREVIOUS_PAYLOAD_HASH_INVALID");
  bytes32(evidence.payloadHash, "PAYLOAD_HASH_INVALID");
  if (!isNonZero(evidence.payloadHash)) {
    throw new AnchorCallValidationError("PAYLOAD_HASH_INVALID");
  }
}

/**
 * ABI-encodes the Registry `anchor` call from validated persisted fields.
 *
 * The return value is the exact `data` bytes the signer must embed; the
 * orchestrator hashes these bytes (`calldataHashOf`) for
 * `ponte_record_anchor_signed` and never rebuilds them on retry.
 */
export function buildAnchorCalldata(
  evidence: PersistedAnchorEvidence,
  config: { registryAddress: string; chainId: string },
): string {
  validatePersistedEvidence(evidence, config);
  return REGISTRY_ANCHOR_INTERFACE.encodeFunctionData("anchor", [
    `0x${evidence.publicEvidenceId.toString("hex")}`,
    BigInt(evidence.sequence),
    evidence.evidenceKind,
    `0x${evidence.previousPayloadHash.toString("hex")}`,
    `0x${evidence.payloadHash.toString("hex")}`,
  ]);
}

/** keccak-256 of the exact calldata bytes — the stored `calldata_hash`. */
export function calldataHashOf(calldata: string): string {
  return keccak256(calldata);
}
