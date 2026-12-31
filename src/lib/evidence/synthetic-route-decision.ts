import { keccak256, toUtf8Bytes } from "ethers";

/**
 * Public, synthetic-only route-decision fixture schema.
 * Its JSON fingerprint is distinct from the Registry's ABI-encoded commitment.
 */
export const SYNTHETIC_ROUTE_DECISION_SCHEMA =
  "ponte-synthetic-route-decision/v1" as const;
export const SYNTHETIC_ROUTE_DECISION_KIND = "SIMULATED_ROUTE_DECISION" as const;
export const SYNTHETIC_ROUTE_IDS = ["direct", "split", "multi"] as const;

export type SyntheticRouteId = (typeof SYNTHETIC_ROUTE_IDS)[number];
export type SyntheticMinorUnits = string;

export interface SyntheticRouteDecisionRoute {
  id: SyntheticRouteId;
  feeBps: number;
  slippageBps: number;
  toleranceBps: number;
  feeMinor: SyntheticMinorUnits;
  outputMinor: SyntheticMinorUnits;
  minimumOutputMinor: SyntheticMinorUnits;
}

export interface SyntheticRouteDecisionPayload {
  schema: typeof SYNTHETIC_ROUTE_DECISION_SCHEMA;
  evidenceKind: typeof SYNTHETIC_ROUTE_DECISION_KIND;
  synthetic: true;
  funding: {
    currency: "BRL";
    amountMinor: SyntheticMinorUnits;
    decimals: 2;
  };
  quote: {
    source: "simulation-fixed-525";
    simulated: true;
    fundingMinor: SyntheticMinorUnits;
    expiresAtUnixMs: SyntheticMinorUnits;
    asset: "USDG";
    assetDecimals: 2;
    rate: {
      numerator: SyntheticMinorUnits;
      denominator: SyntheticMinorUnits;
    };
    executionCostMinor: SyntheticMinorUnits;
    routes: [
      SyntheticRouteDecisionRoute & { id: "direct" },
      SyntheticRouteDecisionRoute & { id: "split" },
      SyntheticRouteDecisionRoute & { id: "multi" },
    ];
  };
  decision: {
    selectedRouteId: SyntheticRouteId;
  };
}

export interface SyntheticRouteDecisionFingerprint {
  canonicalPayload: string;
  payloadHash: `0x${string}`;
  evidenceId: `0x${string}`;
}

export interface ExpectedSyntheticRouteDecisionFingerprint {
  payloadHash: string;
  evidenceId: string;
}

export class SyntheticRouteDecisionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyntheticRouteDecisionValidationError";
  }
}

const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_UINT64 = (1n << 64n) - 1n;
const PAYLOAD_HASH_DOMAIN = "PONTE_SYNTHETIC_ROUTE_DECISION_JSON_V1";
const EVIDENCE_ID_DOMAIN = "PONTE_SYNTHETIC_ROUTE_DECISION_ID_V1";

function fail(message: string): never {
  throw new SyntheticRouteDecisionValidationError(message);
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return fail(field + " must be a plain object");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return fail(field + " must be a plain object");
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  field: string,
): void {
  const actual = Object.getOwnPropertyNames(value).sort();
  const allowed = [...expected].sort();
  if (
    Object.getOwnPropertySymbols(value).length > 0 ||
    actual.length !== allowed.length ||
    actual.some((key, index) => key !== allowed[index])
  ) {
    return fail(field + " must contain exactly: " + allowed.join(", "));
  }
  for (const key of actual) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
      fail(field + "." + key + " must be an enumerable data property");
    }
  }
}

function unsignedIntegerString(
  value: unknown,
  field: string,
  allowZero: boolean,
  max = MAX_UINT256,
): string {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    return fail(field + " must be a canonical unsigned integer string in minor units");
  }
  const parsed = BigInt(value);
  if (parsed > max || (!allowZero && parsed === 0n)) {
    return fail(field + " is outside its permitted unsigned integer range");
  }
  return value;
}

function boundedBasisPoints(value: unknown, field: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > 10_000
  ) {
    return fail(field + " must be an integer between 0 and 10000 basis points");
  }
  return value;
}

function validateRoute(value: unknown, expectedId: SyntheticRouteId): void {
  const route = record(value, "quote.routes." + expectedId);
  exactKeys(
    route,
    [
      "id",
      "feeBps",
      "slippageBps",
      "toleranceBps",
      "feeMinor",
      "outputMinor",
      "minimumOutputMinor",
    ],
    "quote.routes." + expectedId,
  );
  if (route.id !== expectedId) {
    fail("quote.routes must be ordered exactly direct, split, multi");
  }
  boundedBasisPoints(route.feeBps, expectedId + ".feeBps");
  boundedBasisPoints(route.slippageBps, expectedId + ".slippageBps");
  boundedBasisPoints(route.toleranceBps, expectedId + ".toleranceBps");
  unsignedIntegerString(route.feeMinor, expectedId + ".feeMinor", true);
  const output = BigInt(
    unsignedIntegerString(route.outputMinor, expectedId + ".outputMinor", false),
  );
  const minimum = BigInt(
    unsignedIntegerString(
      route.minimumOutputMinor,
      expectedId + ".minimumOutputMinor",
      false,
    ),
  );
  if (minimum > output) {
    fail(expectedId + ".minimumOutputMinor must not exceed outputMinor");
  }
}

/**
 * Validates the V1 synthetic schema. Money is represented only as canonical
 * unsigned base-10 integer strings in minor units; floating-point money is
 * never accepted.
 */
export function validateSyntheticRouteDecisionPayload(
  value: unknown,
): SyntheticRouteDecisionPayload {
  const payload = record(value, "payload");
  exactKeys(
    payload,
    ["schema", "evidenceKind", "synthetic", "funding", "quote", "decision"],
    "payload",
  );
  if (payload.schema !== SYNTHETIC_ROUTE_DECISION_SCHEMA) {
    fail("payload.schema is unsupported");
  }
  if (payload.evidenceKind !== SYNTHETIC_ROUTE_DECISION_KIND) {
    fail("payload.evidenceKind must be SIMULATED_ROUTE_DECISION");
  }
  if (payload.synthetic !== true) {
    fail("payload.synthetic must be true");
  }

  const funding = record(payload.funding, "funding");
  exactKeys(funding, ["currency", "amountMinor", "decimals"], "funding");
  if (funding.currency !== "BRL" || funding.decimals !== 2) {
    fail("funding must use BRL with two minor-unit decimals");
  }
  unsignedIntegerString(funding.amountMinor, "funding.amountMinor", false);

  const quote = record(payload.quote, "quote");
  exactKeys(
    quote,
    [
      "source",
      "simulated",
      "fundingMinor",
      "expiresAtUnixMs",
      "asset",
      "assetDecimals",
      "rate",
      "executionCostMinor",
      "routes",
    ],
    "quote",
  );
  if (
    quote.source !== "simulation-fixed-525" ||
    quote.simulated !== true ||
    quote.asset !== "USDG" ||
    quote.assetDecimals !== 2
  ) {
    fail("quote must use the fixed synthetic BRL-to-USDG simulation profile");
  }
  const quoteFundingMinor = unsignedIntegerString(
    quote.fundingMinor,
    "quote.fundingMinor",
    false,
  );
  if (quoteFundingMinor !== funding.amountMinor) {
    fail("quote.fundingMinor must match funding.amountMinor");
  }
  unsignedIntegerString(
    quote.expiresAtUnixMs,
    "quote.expiresAtUnixMs",
    false,
    MAX_UINT64,
  );
  unsignedIntegerString(
    quote.executionCostMinor,
    "quote.executionCostMinor",
    true,
  );

  const rate = record(quote.rate, "quote.rate");
  exactKeys(rate, ["numerator", "denominator"], "quote.rate");
  unsignedIntegerString(rate.numerator, "quote.rate.numerator", false);
  unsignedIntegerString(rate.denominator, "quote.rate.denominator", false);
  if (rate.numerator !== "525" || rate.denominator !== "100") {
    fail("quote.rate must equal the fixed synthetic 525/100 rate");
  }
  if (quote.executionCostMinor !== "2") {
    fail("quote.executionCostMinor must equal the fixed synthetic value 2");
  }

  if (!Array.isArray(quote.routes) || quote.routes.length !== 3) {
    fail("quote.routes must contain exactly direct, split, multi");
  }
  for (const [index, routeId] of SYNTHETIC_ROUTE_IDS.entries()) {
    validateRoute(quote.routes[index], routeId);
  }

  const decision = record(payload.decision, "decision");
  exactKeys(decision, ["selectedRouteId"], "decision");
  if (
    typeof decision.selectedRouteId !== "string" ||
    !(SYNTHETIC_ROUTE_IDS as readonly string[]).includes(
      decision.selectedRouteId,
    )
  ) {
    fail("decision.selectedRouteId must be direct, split, or multi");
  }

  return payload as unknown as SyntheticRouteDecisionPayload;
}

function canonicalJson(value: unknown, field = "payload"): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value) as string;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      return fail(field + " contains a non-integer or unsafe number");
    }
    return JSON.stringify(value) as string;
  }
  if (Array.isArray(value)) {
    if (Object.keys(value).length !== value.length) {
      return fail(field + " must not contain sparse arrays or extra array properties");
    }
    return "[" + value.map((item, index) => canonicalJson(item, field + "[" + index + "]")).join(",") + "]";
  }
  if (typeof value === "object") {
    const object = record(value, field);
    const keys = Object.keys(object).sort();
    if (Object.getOwnPropertySymbols(object).length > 0) {
      return fail(field + " must not contain symbol properties");
    }
    if (Object.getOwnPropertyNames(object).length !== keys.length) {
      return fail(field + " must not contain non-enumerable properties");
    }
    const members = keys.map((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      if (!descriptor || !("value" in descriptor)) {
        return fail(field + "." + key + " must not be an accessor");
      }
      return (JSON.stringify(key) as string) + ":" + canonicalJson(descriptor.value, field + "." + key);
    });
    return "{" + members.join(",") + "}";
  }
  return fail(field + " contains a value that JSON cannot represent");
}

/** Canonical JSON V1: object keys sort recursively; array order is preserved. */
export function canonicalizeSyntheticRouteDecisionPayload(
  value: unknown,
): string {
  const payload = validateSyntheticRouteDecisionPayload(value);
  return canonicalJson(payload);
}

/**
 * Fixture-only Keccak fingerprint of canonical JSON. This is distinct from the
 * Registry ABI commitment payloadHash in src/server/evidence/commitment.ts.
 */
export function syntheticRouteDecisionPayloadHash(
  value: unknown,
): `0x${string}` {
  const canonical = canonicalizeSyntheticRouteDecisionPayload(value);
  return keccak256(
    toUtf8Bytes(PAYLOAD_HASH_DOMAIN + "\n" + canonical),
  ).toLowerCase() as `0x${string}`;
}

/**
 * Deterministic content-derived identifier for synthetic fixtures only. Never
 * use it as a production evidence ID or replace a fresh random publicEvidenceId.
 */
export function deriveSyntheticRouteDecisionEvidenceId(
  value: unknown,
): `0x${string}` {
  const payloadHash = syntheticRouteDecisionPayloadHash(value);
  return keccak256(
    toUtf8Bytes(EVIDENCE_ID_DOMAIN + "\n" + payloadHash),
  ).toLowerCase() as `0x${string}`;
}

export function buildSyntheticRouteDecisionFingerprint(
  value: unknown,
): SyntheticRouteDecisionFingerprint {
  const canonicalPayload = canonicalizeSyntheticRouteDecisionPayload(value);
  const payloadHash = syntheticRouteDecisionPayloadHash(value);
  const evidenceId = deriveSyntheticRouteDecisionEvidenceId(value);
  return { canonicalPayload, payloadHash, evidenceId };
}

/** Throws on either changed-content or changed-identity mismatch. */
export function assertSyntheticRouteDecisionFingerprintMatches(
  value: unknown,
  expected: ExpectedSyntheticRouteDecisionFingerprint,
): SyntheticRouteDecisionFingerprint {
  const actual = buildSyntheticRouteDecisionFingerprint(value);
  if (
    typeof expected.payloadHash !== "string" ||
    !/^0x[0-9a-fA-F]{64}$/.test(expected.payloadHash) ||
    actual.payloadHash !== expected.payloadHash.toLowerCase()
  ) {
    fail("synthetic route-decision payloadHash mismatch");
  }
  if (
    typeof expected.evidenceId !== "string" ||
    !/^0x[0-9a-fA-F]{64}$/.test(expected.evidenceId) ||
    actual.evidenceId !== expected.evidenceId.toLowerCase()
  ) {
    fail("synthetic route-decision evidenceId mismatch");
  }
  return actual;
}
