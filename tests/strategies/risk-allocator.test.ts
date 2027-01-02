import { describe, expect, it } from "vitest";

import type { RegimeResult, RegimeState } from "../../src/analysers/regime.js";
import {
  allocateCandidate,
  SHADOW_RISK_V1,
  sizePosition,
  type PersistedCandidate,
  type RiskInput,
} from "../../src/strategies/risk-allocator.js";

function regime(state: RegimeState = "RISK_ON"): RegimeResult {
  return {
    state,
    score: state === "UNKNOWN" ? null : 3,
    breadthCoverage: 1,
    metrics: {},
    reasons: [],
  };
}

function candidate(overrides: Partial<PersistedCandidate> = {}): PersistedCandidate {
  return {
    id: 1,
    runId: 1,
    policyVersion: "candidate-v1",
    ticker: "AAA",
    sector: "XLK",
    sleeve: "MOMENTUM_MF",
    status: "ELIGIBLE",
    score: 0.8,
    rank: 1,
    entryRef: 100,
    stopRef: 90,
    targetRef: 120,
    expirySessionCount: 3,
    reason: "MOMENTUM",
    features: {},
    evidenceIds: [],
    ...overrides,
  };
}

function input(overrides: Partial<RiskInput> = {}): RiskInput {
  return {
    candidate: candidate(),
    regime: regime(),
    equityCents: 2_500_000,
    cashCents: 2_500_000,
    grossCents: 0,
    heatCents: 0,
    slotsUsed: 0,
    sectorNames: 0,
    sizingPrice: 100 * 1.001,
    heldOrPending: false,
    entryEligible: true,
    ...overrides,
  };
}

describe("allocateCandidate shadow-risk-v1", () => {
  it("approves top-5 eligible candidate with integer cent sizing", () => {
    // p=100.1, stop=90: unitCost=10010, unitRisk=1010.
    // name notional budget .05*2.5M=125000 -> 12 shares; name risk .01*2.5M=25000 -> 24.
    const result = allocateCandidate(input(), SHADOW_RISK_V1);
    expect(result.decision).toBe("APPROVE");
    expect(result.reason).toBe("APPROVED");
    expect(result.quantity).toBe(12);
    expect(result.notionalCents).toBe(120_120);
    expect(result.riskCents).toBe(12 * 1010);
    expect(Number.isInteger(result.quantity)).toBe(true);
  });

  it("rounds unit cost and risk up to whole cents", () => {
    const result = allocateCandidate(
      input({
        sizingPrice: 10.001,
        candidate: candidate({ entryRef: 10, stopRef: 9.501, targetRef: 11 }),
        equityCents: 100_000,
        cashCents: 100_000,
      }),
      SHADOW_RISK_V1,
    );
    expect(result.decision).toBe("APPROVE");
    // unitCost=ceil(1000.1)=1001; unitRisk=ceil(50.0)=50
    expect(result.checks.unitCostCents).toBe(1001);
    expect(result.checks.unitRiskCents).toBe(50);
    // nameNotional .05*100000=5000 -> floor(5000/1001)=4
    // nameRisk .01*100000=1000 -> floor(1000/50)=20; gross .5*100000=50000 -> 49
    expect(result.quantity).toBe(4);
    expect(result.notionalCents).toBe(4 * 1001);
    expect(result.riskCents).toBe(4 * 50);
  });

  it("halves name budgets in NEUTRAL and rejects DEFENSIVE and abstains UNKNOWN", () => {
    const riskOn = allocateCandidate(input(), SHADOW_RISK_V1);
    const neutral = allocateCandidate(input({ regime: regime("NEUTRAL") }), SHADOW_RISK_V1);
    expect(neutral.decision).toBe("APPROVE");
    expect(neutral.quantity).toBeLessThanOrEqual(riskOn.quantity);
    expect(neutral.checks.scale).toBe(0.5);
    // neutral nameNotional budget .025*2.5M=62500 -> 6 shares
    expect(neutral.quantity).toBe(6);

    const defensive = allocateCandidate(input({ regime: regime("DEFENSIVE") }), SHADOW_RISK_V1);
    expect(defensive).toMatchObject({ decision: "REJECT", reason: "REGIME_DEFENSIVE", quantity: 0 });
    const unknown = allocateCandidate(input({ regime: regime("UNKNOWN") }), SHADOW_RISK_V1);
    expect(unknown).toMatchObject({ decision: "ABSTAIN", reason: "REGIME_UNKNOWN", quantity: 0 });
  });

  it("checks evaluation order and returns one reason", () => {
    expect(
      allocateCandidate(input({ equityCents: null }), SHADOW_RISK_V1),
    ).toMatchObject({ decision: "ABSTAIN", reason: "MISSING_MARK" });
    expect(
      allocateCandidate(input({ entryEligible: false }), SHADOW_RISK_V1),
    ).toMatchObject({ decision: "ABSTAIN", reason: "NOT_ENTRY_ELIGIBLE" });
    expect(
      allocateCandidate(
        input({ candidate: candidate({ status: "WATCH" }) }),
        SHADOW_RISK_V1,
      ),
    ).toMatchObject({ decision: "ABSTAIN", reason: "CANDIDATE_STATUS" });
    expect(
      allocateCandidate(
        input({ candidate: candidate({ rank: 6 }) }),
        SHADOW_RISK_V1,
      ),
    ).toMatchObject({ decision: "REJECT", reason: "RANK_OUTSIDE_TOP5" });
    expect(
      allocateCandidate(input({ heldOrPending: true }), SHADOW_RISK_V1),
    ).toMatchObject({ decision: "REJECT", reason: "DUPLICATE_TICKER" });
    expect(
      allocateCandidate(
        input({ duplicateTicker: true }),
        SHADOW_RISK_V1,
      ),
    ).toMatchObject({ decision: "REJECT", reason: "DUPLICATE_TICKER" });
    expect(
      allocateCandidate(input({ duplicateEvent: true }), SHADOW_RISK_V1),
    ).toMatchObject({ decision: "REJECT", reason: "DUPLICATE_EVENT" });
    expect(
      allocateCandidate(
        input({ candidate: candidate({ sector: null }) }),
        SHADOW_RISK_V1,
      ),
    ).toMatchObject({ decision: "ABSTAIN", reason: "NO_SECTOR" });
    expect(
      allocateCandidate(input({ sectorNames: 2 }), SHADOW_RISK_V1),
    ).toMatchObject({ decision: "REJECT", reason: "SECTOR_LIMIT" });
    expect(
      allocateCandidate(input({ slotsUsed: 10 }), SHADOW_RISK_V1),
    ).toMatchObject({ decision: "REJECT", reason: "SLOT_LIMIT" });
    expect(
      allocateCandidate(
        input({ candidate: candidate({ stopRef: 100.1 }) }),
        SHADOW_RISK_V1,
      ),
    ).toMatchObject({ decision: "REJECT", reason: "INVALID_LEVELS" });
  });

  it("rejects on cash, gross, heat, notional and risk headroom in order", () => {
    expect(
      allocateCandidate(input({ cashCents: 5_000 }), SHADOW_RISK_V1),
    ).toMatchObject({ decision: "REJECT", reason: "INSUFFICIENT_CASH" });
    expect(
      allocateCandidate(input({ grossCents: 1_250_000 - 10_000 }), SHADOW_RISK_V1),
    ).toMatchObject({ decision: "REJECT", reason: "GROSS_LIMIT" });
    expect(
      allocateCandidate(input({ heatCents: 100_000 - 1_000 }), SHADOW_RISK_V1),
    ).toMatchObject({ decision: "REJECT", reason: "HEAT_LIMIT" });
    // name notional budget 125000; 13 shares cost 130130 > budget, 12 fits, so force tiny budget
    const small = input({
      equityCents: 1_000_000,
      cashCents: 1_000_000,
      sizingPrice: 100.1,
    });
    // nameNotional .05*1M=50000 -> 4 shares; increase price to make notional fail first
    const pricey = allocateCandidate(
      { ...small, sizingPrice: 1000.1, candidate: candidate({ entryRef: 1000, stopRef: 900 }) },
      SHADOW_RISK_V1,
    );
    // unitCost=100010; nameNotional=50000 -> NOTIONAL_LIMIT before risk
    expect(pricey).toMatchObject({ decision: "REJECT", reason: "NOTIONAL_LIMIT" });

    const tightRisk = allocateCandidate(
      {
        ...input(),
        equityCents: 1_000_000,
        cashCents: 1_000_000,
        sizingPrice: 100.1,
        candidate: candidate({ entryRef: 100, stopRef: 50 }), // loss 50.1 -> unitRisk 5010
      },
      SHADOW_RISK_V1,
    );
    // nameRisk .01*1M=10000 -> floor(10000/5010)=1 fits, so lower equity:
    const lowerRisk = allocateCandidate(
      {
        ...input(),
        equityCents: 900_000,
        cashCents: 900_000,
        sizingPrice: 100.1,
        candidate: candidate({ entryRef: 100, stopRef: 50 }),
      },
      SHADOW_RISK_V1,
    );
    // nameRisk=9000 < 5010? 9000/5010=1 fits; equity 400000 -> 4000<5010 fails risk
    const failingRisk = allocateCandidate(
      {
        ...input(),
        equityCents: 400_000,
        cashCents: 400_000,
        sizingPrice: 100.1,
        candidate: candidate({ entryRef: 100, stopRef: 50 }),
      },
      SHADOW_RISK_V1,
    );
    expect(tightRisk.decision).toBe("APPROVE");
    expect(lowerRisk.decision).toBe("APPROVE");
    expect(failingRisk).toMatchObject({ decision: "REJECT", reason: "RISK_LIMIT" });
  });

  it("sizePosition never increases above maxQuantity and clamps zero headroom", () => {
    const ok = sizePosition({
      policy: SHADOW_RISK_V1,
      equityCents: 2_500_000,
      freeCashCents: 2_500_000,
      grossCents: 0,
      heatCents: 0,
      price: 100.1,
      stopRef: 90,
      scale: 1,
      maxQuantity: 5,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.quantity).toBe(5);
    }
    const zero = sizePosition({
      policy: SHADOW_RISK_V1,
      equityCents: 2_500_000,
      freeCashCents: 2_500_000,
      grossCents: 1_250_000,
      heatCents: 0,
      price: 100.1,
      stopRef: 90,
      scale: 1,
    });
    expect(zero).toMatchObject({ ok: false, reason: "GROSS_LIMIT" });
  });
});
