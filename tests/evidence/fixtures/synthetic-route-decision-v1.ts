import type { SyntheticRouteDecisionPayload } from "../../../src/lib/evidence/synthetic-route-decision";

/** All values are synthetic and contain no customer or production identifiers. */
export const SYNTHETIC_ROUTE_DECISION_V1: SyntheticRouteDecisionPayload = {
  schema: "ponte-synthetic-route-decision/v1",
  evidenceKind: "SIMULATED_ROUTE_DECISION",
  synthetic: true,
  funding: {
    currency: "BRL",
    amountMinor: "2500000",
    decimals: 2,
  },
  quote: {
    source: "simulation-fixed-525",
    simulated: true,
    expiresAtUnixMs: "1803859140000",
    asset: "USDG",
    assetDecimals: 2,
    rate: {
      numerator: "525",
      denominator: "100",
    },
    executionCostMinor: "2",
    routes: [
      {
        id: "direct",
        feeBps: 35,
        slippageBps: 5,
        toleranceBps: 50,
        feeMinor: "1667",
        outputMinor: "474523",
        minimumOutputMinor: "472150",
      },
      {
        id: "split",
        feeBps: 48,
        slippageBps: 8,
        toleranceBps: 50,
        feeMinor: "2286",
        outputMinor: "473904",
        minimumOutputMinor: "471534",
      },
      {
        id: "multi",
        feeBps: 65,
        slippageBps: 12,
        toleranceBps: 50,
        feeMinor: "3095",
        outputMinor: "473095",
        minimumOutputMinor: "470729",
      },
    ],
  },
  decision: {
    selectedRouteId: "direct",
  },
};

export const SYNTHETIC_ROUTE_DECISION_V1_EXPECTED = {
  payloadHash:
    "0xfad514f11b8bcaaf791013ce5c39f7ef2dea7ff346277de2a896bea362e01955",
  evidenceId:
    "0x4f7ad6fc8b89232580feccad1e916d381ef8cfd37443c04b9e38bb9fc4d6968f",
} as const;
