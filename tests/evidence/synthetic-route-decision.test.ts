import assert from "node:assert/strict";
import test from "node:test";
import {
  assertSyntheticRouteDecisionFingerprintMatches,
  buildSyntheticRouteDecisionFingerprint,
  canonicalizeSyntheticRouteDecisionPayload,
  deriveSyntheticRouteDecisionEvidenceId,
  SyntheticRouteDecisionValidationError,
  syntheticRouteDecisionPayloadHash,
  validateSyntheticRouteDecisionPayload,
  type SyntheticRouteDecisionPayload,
} from "../../src/lib/evidence/synthetic-route-decision";
import {
  SYNTHETIC_ROUTE_DECISION_V1,
  SYNTHETIC_ROUTE_DECISION_V1_EXPECTED,
} from "./fixtures/synthetic-route-decision-v1";

function copyFixture(): SyntheticRouteDecisionPayload {
  return JSON.parse(
    JSON.stringify(SYNTHETIC_ROUTE_DECISION_V1),
  ) as SyntheticRouteDecisionPayload;
}

function rejectsValidation(action: () => unknown): void {
  assert.throws(action, SyntheticRouteDecisionValidationError);
}

test("canonical JSON recursively sorts object keys and preserves canonical route order", () => {
  const payload = copyFixture();
  const reordered: SyntheticRouteDecisionPayload = {
    synthetic: payload.synthetic,
    schema: payload.schema,
    decision: { selectedRouteId: payload.decision.selectedRouteId },
    quote: {
      routes: payload.quote.routes.map((route) => ({
        minimumOutputMinor: route.minimumOutputMinor,
        outputMinor: route.outputMinor,
        feeMinor: route.feeMinor,
        toleranceBps: route.toleranceBps,
        slippageBps: route.slippageBps,
        feeBps: route.feeBps,
        id: route.id,
      })) as SyntheticRouteDecisionPayload["quote"]["routes"],
      executionCostMinor: payload.quote.executionCostMinor,
      rate: {
        denominator: payload.quote.rate.denominator,
        numerator: payload.quote.rate.numerator,
      },
      assetDecimals: payload.quote.assetDecimals,
      asset: payload.quote.asset,
      expiresAtUnixMs: payload.quote.expiresAtUnixMs,
      simulated: payload.quote.simulated,
      fundingMinor: payload.quote.fundingMinor,
      source: payload.quote.source,
    },
    funding: {
      decimals: payload.funding.decimals,
      amountMinor: payload.funding.amountMinor,
      currency: payload.funding.currency,
    },
    evidenceKind: payload.evidenceKind,
  };

  assert.equal(
    canonicalizeSyntheticRouteDecisionPayload(reordered),
    canonicalizeSyntheticRouteDecisionPayload(payload),
  );
  assert.match(
    canonicalizeSyntheticRouteDecisionPayload(payload),
    /^\{"decision":/,
  );
  assert.deepEqual(
    payload.quote.routes.map((route) => route.id),
    ["direct", "split", "multi"],
  );
});

test("the synthetic fixture reproduces fixed canonical JSON hash and evidence ID", () => {
  const fingerprint = buildSyntheticRouteDecisionFingerprint(
    SYNTHETIC_ROUTE_DECISION_V1,
  );
  assert.equal(fingerprint.payloadHash, SYNTHETIC_ROUTE_DECISION_V1_EXPECTED.payloadHash);
  assert.equal(fingerprint.evidenceId, SYNTHETIC_ROUTE_DECISION_V1_EXPECTED.evidenceId);
  assert.equal(
    syntheticRouteDecisionPayloadHash(SYNTHETIC_ROUTE_DECISION_V1),
    SYNTHETIC_ROUTE_DECISION_V1_EXPECTED.payloadHash,
  );
  assert.equal(
    deriveSyntheticRouteDecisionEvidenceId(SYNTHETIC_ROUTE_DECISION_V1),
    SYNTHETIC_ROUTE_DECISION_V1_EXPECTED.evidenceId,
  );
  assertSyntheticRouteDecisionFingerprintMatches(
    SYNTHETIC_ROUTE_DECISION_V1,
    SYNTHETIC_ROUTE_DECISION_V1_EXPECTED,
  );
});

test("object insertion order does not change payload hash or deterministic evidence ID", () => {
  const normal = copyFixture();
  const changedInsertionOrder = {
    synthetic: normal.synthetic,
    schema: normal.schema,
    evidenceKind: normal.evidenceKind,
    funding: {
      decimals: normal.funding.decimals,
      amountMinor: normal.funding.amountMinor,
      currency: normal.funding.currency,
    },
    quote: {
      routes: normal.quote.routes.map((route) => ({
        minimumOutputMinor: route.minimumOutputMinor,
        outputMinor: route.outputMinor,
        feeMinor: route.feeMinor,
        toleranceBps: route.toleranceBps,
        slippageBps: route.slippageBps,
        feeBps: route.feeBps,
        id: route.id,
      })) as SyntheticRouteDecisionPayload["quote"]["routes"],
      executionCostMinor: normal.quote.executionCostMinor,
      rate: {
        denominator: normal.quote.rate.denominator,
        numerator: normal.quote.rate.numerator,
      },
      assetDecimals: normal.quote.assetDecimals,
      asset: normal.quote.asset,
      expiresAtUnixMs: normal.quote.expiresAtUnixMs,
      simulated: normal.quote.simulated,
      fundingMinor: normal.quote.fundingMinor,
      source: normal.quote.source,
    },
    decision: { selectedRouteId: normal.decision.selectedRouteId },
  };
  assert.equal(
    syntheticRouteDecisionPayloadHash(normal),
    syntheticRouteDecisionPayloadHash(changedInsertionOrder),
  );
  assert.equal(
    deriveSyntheticRouteDecisionEvidenceId(normal),
    deriveSyntheticRouteDecisionEvidenceId(changedInsertionOrder),
  );
});

test("a changed valid field is detected against the expected fingerprint", () => {
  const changed = copyFixture();
  changed.funding.amountMinor = "2500001";
  changed.quote.fundingMinor = "2500001";
  assert.notEqual(
    syntheticRouteDecisionPayloadHash(changed),
    SYNTHETIC_ROUTE_DECISION_V1_EXPECTED.payloadHash,
  );
  rejectsValidation(() =>
    assertSyntheticRouteDecisionFingerprintMatches(
      changed,
      SYNTHETIC_ROUTE_DECISION_V1_EXPECTED,
    ),
  );

  const wrongId = {
    ...SYNTHETIC_ROUTE_DECISION_V1_EXPECTED,
    evidenceId: "0x" + "ff".repeat(32),
  };
  rejectsValidation(() =>
    assertSyntheticRouteDecisionFingerprintMatches(
      SYNTHETIC_ROUTE_DECISION_V1,
      wrongId,
    ),
  );
});

test("money amounts are canonical integer minor-unit strings, never floats", () => {
  const valid = validateSyntheticRouteDecisionPayload(copyFixture());
  assert.equal(typeof valid.funding.amountMinor, "string");
  assert.match(valid.funding.amountMinor, /^(0|[1-9][0-9]*)$/);

  for (const amount of [2500000, "25000.00", "-1", "02500000", "1e6", ""]) {
    const invalid = copyFixture();
    (invalid.funding as unknown as { amountMinor: unknown }).amountMinor = amount;
    rejectsValidation(() => validateSyntheticRouteDecisionPayload(invalid));
  }

  const tooLarge = copyFixture();
  tooLarge.funding.amountMinor = (1n << 256n).toString();
  rejectsValidation(() => validateSyntheticRouteDecisionPayload(tooLarge));
});

test("quote funding, rate and fixed execution cost must match the synthetic profile", () => {
  const fundingMismatch = copyFixture();
  fundingMismatch.quote.fundingMinor = "2500001";
  rejectsValidation(() =>
    validateSyntheticRouteDecisionPayload(fundingMismatch),
  );

  const changedRate = copyFixture();
  changedRate.quote.rate.numerator = "526";
  rejectsValidation(() =>
    validateSyntheticRouteDecisionPayload(changedRate),
  );

  const changedExecutionCost = copyFixture();
  changedExecutionCost.quote.executionCostMinor = "3";
  rejectsValidation(() =>
    validateSyntheticRouteDecisionPayload(changedExecutionCost),
  );
});

test("rejects invalid fee and output amounts", () => {
  const fractionalFee = copyFixture();
  (fractionalFee.quote.routes[0] as unknown as { feeMinor: unknown }).feeMinor =
    "1.5";
  rejectsValidation(() => validateSyntheticRouteDecisionPayload(fractionalFee));

  const minimumAboveOutput = copyFixture();
  minimumAboveOutput.quote.routes[0].minimumOutputMinor = "474524";
  rejectsValidation(() =>
    validateSyntheticRouteDecisionPayload(minimumAboveOutput),
  );

  const invalidBps = copyFixture();
  invalidBps.quote.routes[0].feeBps = 35.5;
  rejectsValidation(() => validateSyntheticRouteDecisionPayload(invalidBps));
});

test("rejects missing, unknown, and wrongly ordered payload fields", () => {
  const missing = copyFixture();
  delete (missing as unknown as Record<string, unknown>).funding;
  rejectsValidation(() => validateSyntheticRouteDecisionPayload(missing));

  const missingNested = copyFixture();
  delete (missingNested.funding as unknown as Record<string, unknown>).amountMinor;
  rejectsValidation(() =>
    validateSyntheticRouteDecisionPayload(missingNested),
  );

  const extra = copyFixture() as SyntheticRouteDecisionPayload & {
    customerEmail?: string;
  };
  extra.customerEmail = "not-allowed@example.invalid";
  rejectsValidation(() => validateSyntheticRouteDecisionPayload(extra));

  const wrongOrder = copyFixture();
  wrongOrder.quote.routes = [
    wrongOrder.quote.routes[1],
    wrongOrder.quote.routes[0],
    wrongOrder.quote.routes[2],
  ] as unknown as typeof wrongOrder.quote.routes;
  rejectsValidation(() => validateSyntheticRouteDecisionPayload(wrongOrder));
});

test("rejects non-synthetic markers and unsupported route selections", () => {
  const realMarker = copyFixture();
  (realMarker as unknown as { synthetic: boolean }).synthetic = false;
  rejectsValidation(() => validateSyntheticRouteDecisionPayload(realMarker));

  const unknownSelection = copyFixture();
  (unknownSelection.decision as unknown as { selectedRouteId: string }).selectedRouteId =
    "unknown";
  rejectsValidation(() => validateSyntheticRouteDecisionPayload(unknownSelection));
});
