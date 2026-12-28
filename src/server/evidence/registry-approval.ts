/**
 * The P1 registry approval gate (remediation of review finding M-3).
 *
 * ## What this module decides
 *
 * Production reader authority is an *operator* capability. Before this gate existed,
 * `resolveTrustedReaderConfig()` produced it from the committed deployment manifest
 * and build identity alone, with no independent review recorded anywhere in the
 * configuration path. This module adds a second, independent condition: a committed
 * approval record must bind the exact reviewed repository commit, the SHA-256 of the
 * deployment manifest, and the SHA-256 of the build identity, and must carry a
 * decision that an authenticated, independent reviewer made.
 *
 * `resolveTrustedReaderConfig()` calls `committedRegistryApprovalGate()` after manifest
 * validation and refuses on any result other than success. The gate is in code, on the
 * production issuance path. It is not a comment, a configuration flag, an environment
 * variable, a request parameter or a test switch, and nothing in this module reads any
 * of those.
 *
 * ## Fail-closed by construction
 *
 * - A missing record, a malformed record, a `pending` or `rejected` decision, and a
 *   fingerprint that no longer matches the committed artifacts all refuse.
 * - An `approved` record refuses unless it carries an authentication block whose method
 *   is in `SUPPORTED_AUTHENTICATION_METHODS`. That list is empty in this implementation,
 *   so every approved record refuses with `CONFIG_APPROVAL_UNAUTHENTICATED`. See
 *   `docs/PHASE2C2A_TRUSTED_ARBITRUM_READER.md` (section "P1 approval gate") for the
 *   trust model that must be satisfied before a method can be added.
 * - Reviewer identity, organisation, independence declaration and approval reference
 *   are **self-asserted** data. They are validated for shape only and are never treated
 *   as authentication.
 *
 * ## Fingerprints
 *
 * The fingerprint is SHA-256 over a canonical JSON serialization of the artifact:
 * object keys sorted recursively, no insignificant whitespace, UTF-8. The committed JSON
 * files are imported as objects, so their original bytes are not available at runtime,
 * and canonical JSON is the stable representation both sides can compute. The
 * `canonicalization` field of the record names this rule so it can be checked.
 *
 * This module imports no operator or reader code and issues no configuration. Its only
 * output is a refusal or a result value.
 */
import "server-only";

import { createHash } from "node:crypto";
import registryApprovalRecord from "../../../contracts/ponte-registry-p1-approval.json";
import registryBuildIdentity from "../../../contracts/ponte-registry-build-identity.json";
import registryDeploymentManifest from "../../../contracts/ponte-registry-deployment-manifest.json";

export const APPROVAL_RECORD_VERSION = 1;
export const FINGERPRINT_ALGORITHM = "sha256";
export const FINGERPRINT_CANONICALIZATION = "sorted-keys-json-v1";

/**
 * Authentication methods the gate can verify. Empty by design: no method has a
 * verifier, so no approval can succeed. Adding a method requires the trust model in the
 * architecture documentation and a verifier with its own tests.
 */
export const SUPPORTED_AUTHENTICATION_METHODS: readonly string[] =
  Object.freeze([]);

export type RegistryApprovalFailure =
  | "CONFIG_APPROVAL_MISSING"
  | "CONFIG_APPROVAL_MALFORMED"
  | "CONFIG_APPROVAL_FINGERPRINT_MISMATCH"
  | "CONFIG_APPROVAL_PENDING"
  | "CONFIG_APPROVAL_REJECTED"
  | "CONFIG_APPROVAL_UNAUTHENTICATED";

/**
 * The gate's result. The success variant exists so the type describes the design; no
 * code path in this implementation produces it, because no authentication method is
 * supported.
 */
export type RegistryApprovalResult =
  | { readonly ok: true; readonly authentication: string }
  | { readonly ok: false; readonly failure: RegistryApprovalFailure };

export interface RegistryArtifacts {
  readonly manifest: unknown;
  readonly buildIdentity: unknown;
}

interface ParsedReviewer {
  readonly displayName: string;
  readonly organisation: string;
  readonly independenceDeclaration: string;
}

interface ParsedAuthentication {
  readonly method: string;
  readonly keyId: string;
  readonly signature: string;
}

interface ParsedApproval {
  readonly fingerprints: {
    readonly deploymentManifest: string;
    readonly buildIdentity: string;
  };
  readonly decision: "pending" | "rejected" | "approved";
  readonly reviewer: ParsedReviewer | null;
  readonly authentication: ParsedAuthentication | null;
}

const REVIEWED_COMMIT = /^[0-9a-f]{40}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const MAX_TEXT = 500;

function fail(failure: RegistryApprovalFailure): RegistryApprovalResult {
  return { ok: false, failure };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Exact-key assertion: missing and extra keys both refuse. */
function exactKeys(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  const actual = Object.keys(value);
  return (
    actual.length === keys.length && keys.every((key) => actual.includes(key))
  );
}

function boundedText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= MAX_TEXT
  );
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function isUtcTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    UTC_TIMESTAMP.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

function parseReviewer(value: unknown): ParsedReviewer | null {
  if (
    !exactKeys(value, [
      "displayName",
      "organisation",
      "independenceDeclaration",
    ])
  )
    return null;
  if (
    !boundedText(value.displayName) ||
    !boundedText(value.organisation) ||
    !boundedText(value.independenceDeclaration)
  )
    return null;
  return {
    displayName: value.displayName,
    organisation: value.organisation,
    independenceDeclaration: value.independenceDeclaration,
  };
}

function parseAuthentication(value: unknown): ParsedAuthentication | null {
  if (!exactKeys(value, ["method", "keyId", "signature"])) return null;
  if (
    !boundedText(value.method) ||
    !boundedText(value.keyId) ||
    !boundedText(value.signature)
  )
    return null;
  return {
    method: value.method,
    keyId: value.keyId,
    signature: value.signature,
  };
}

/**
 * Strict shape validation. A record that does not match the documented shape exactly
 * is malformed, whatever its decision. Null fields are required to be null for a
 * pending record, so a pending record cannot carry reviewer metadata.
 */
function parseApproval(value: unknown): ParsedApproval | null {
  if (
    !exactKeys(value, [
      "recordVersion",
      "reviewedCommit",
      "fingerprints",
      "review",
    ])
  )
    return null;
  if (value.recordVersion !== APPROVAL_RECORD_VERSION) return null;
  if (
    typeof value.reviewedCommit !== "string" ||
    !REVIEWED_COMMIT.test(value.reviewedCommit)
  )
    return null;

  const fingerprints = value.fingerprints;
  if (
    !exactKeys(fingerprints, [
      "algorithm",
      "canonicalization",
      "deploymentManifest",
      "buildIdentity",
    ])
  )
    return null;
  if (
    fingerprints.algorithm !== FINGERPRINT_ALGORITHM ||
    fingerprints.canonicalization !== FINGERPRINT_CANONICALIZATION
  )
    return null;
  if (
    typeof fingerprints.deploymentManifest !== "string" ||
    typeof fingerprints.buildIdentity !== "string" ||
    !SHA256_HEX.test(fingerprints.deploymentManifest) ||
    !SHA256_HEX.test(fingerprints.buildIdentity)
  )
    return null;

  const review = value.review;
  if (
    !exactKeys(review, [
      "decision",
      "reviewer",
      "decidedAt",
      "approvalReference",
      "authentication",
    ])
  )
    return null;

  const base = {
    fingerprints: {
      deploymentManifest: fingerprints.deploymentManifest,
      buildIdentity: fingerprints.buildIdentity,
    },
  };

  if (review.decision === "pending") {
    if (
      review.reviewer !== null ||
      review.decidedAt !== null ||
      review.approvalReference !== null ||
      review.authentication !== null
    )
      return null;
    return {
      ...base,
      decision: "pending",
      reviewer: null,
      authentication: null,
    };
  }

  if (review.decision !== "rejected" && review.decision !== "approved")
    return null;

  const reviewer = parseReviewer(review.reviewer);
  if (!reviewer) return null;
  if (!isUtcTimestamp(review.decidedAt)) return null;
  if (!isHttpsUrl(review.approvalReference)) return null;

  let authentication: ParsedAuthentication | null = null;
  if (review.decision === "approved") {
    authentication = parseAuthentication(review.authentication);
    if (!authentication) return null;
  } else if (review.authentication !== null) {
    authentication = parseAuthentication(review.authentication);
    if (!authentication) return null;
  }

  return { ...base, decision: review.decision, reviewer, authentication };
}

/**
 * Canonical JSON: object keys sorted recursively, no insignificant whitespace.
 * Throws on values that JSON cannot represent, so a fingerprint is never computed over
 * a silently altered artifact.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new Error("non-finite number in canonical JSON");
    return JSON.stringify(value);
  }
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  throw new Error("value is not representable as canonical JSON");
}

/** SHA-256 hex of an artifact's canonical JSON. */
export function sha256Canonical(value: unknown): string {
  return createHash("sha256")
    .update(canonicalJson(value), "utf8")
    .digest("hex");
}

/**
 * Pure evaluation of an approval record against the artifacts it claims to approve.
 *
 * Takes its inputs explicitly so tests can evaluate synthetic records. It never returns
 * configuration and never issues a reader; its only outputs are a refusal or a result.
 */
export function evaluateRegistryApproval(
  record: unknown,
  artifacts: RegistryArtifacts,
): RegistryApprovalResult {
  if (record === undefined || record === null)
    return fail("CONFIG_APPROVAL_MISSING");

  const parsed = parseApproval(record);
  if (!parsed) return fail("CONFIG_APPROVAL_MALFORMED");

  const deploymentManifest = sha256Canonical(artifacts.manifest);
  const buildIdentity = sha256Canonical(artifacts.buildIdentity);
  if (
    parsed.fingerprints.deploymentManifest !== deploymentManifest ||
    parsed.fingerprints.buildIdentity !== buildIdentity
  )
    return fail("CONFIG_APPROVAL_FINGERPRINT_MISMATCH");

  if (parsed.decision === "pending") return fail("CONFIG_APPROVAL_PENDING");
  if (parsed.decision === "rejected") return fail("CONFIG_APPROVAL_REJECTED");
  return authenticateApproval(parsed);
}

/**
 * Authentication of an `approved` decision.
 *
 * A reviewer name, an organisation and a link are not authentication. This function
 * accepts an approval only when its method is supported *and* a verifier for that
 * method has accepted the signature. No method is supported, so it refuses every
 * approval. The refusal is the designed state, not a missing feature to be stubbed.
 */
function authenticateApproval(parsed: ParsedApproval): RegistryApprovalResult {
  const auth = parsed.authentication;
  if (auth === null) return fail("CONFIG_APPROVAL_UNAUTHENTICATED");
  if (!SUPPORTED_AUTHENTICATION_METHODS.includes(auth.method))
    return fail("CONFIG_APPROVAL_UNAUTHENTICATED");
  // Reachable only if a method were added to SUPPORTED_AUTHENTICATION_METHODS without a
  // verifier. Refusing here keeps that case fail-closed as well.
  return fail("CONFIG_APPROVAL_UNAUTHENTICATED");
}

/**
 * The production gate: the committed approval record evaluated against the committed
 * deployment manifest and build identity. Takes no input.
 */
export function committedRegistryApprovalGate(): RegistryApprovalResult {
  return evaluateRegistryApproval(registryApprovalRecord, {
    manifest: registryDeploymentManifest,
    buildIdentity: registryBuildIdentity,
  });
}
