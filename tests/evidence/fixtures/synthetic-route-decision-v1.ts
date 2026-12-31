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
    fundingMinor: "2500000",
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
    "0xa49a03e951fdc504c758b658b798c0d3e8364988076e7b290f02e58523b6fab3",
  evidenceId:
    "0x094253c459d531c710a547a91e858844acc5a14abc53ed1a24ab6760ef7cf84e",
} as const;
