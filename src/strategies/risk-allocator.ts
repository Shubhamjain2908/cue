/**
 * Deterministic shadow risk allocator (policy shadow-risk-v1).
 * Pure functions over one candidate and a snapshot of the book state.
 */
import type { RegimeResult } from "../analysers/regime.js";
import type { CandidateDraft } from "./candidates.js";

export interface RiskPolicy {
  version: string;
  maxSlots: number;
  maxSectorNames: number;
  nameNotional: number;
  nameRisk: number;
  maxHeat: number;
  maxGross: number;
}

export const SHADOW_RISK_V1: RiskPolicy = {
  version: "shadow-risk-v1",
  maxSlots: 10,
  maxSectorNames: 2,
  nameNotional: 0.05,
  nameRisk: 0.01,
  maxHeat: 0.04,
  maxGross: 0.5,
};

export interface PersistedCandidate extends CandidateDraft {
  id: number;
  runId: number;
  policyVersion: string;
}

export interface RiskInput {
  candidate: PersistedCandidate;
  regime: RegimeResult;
  /** Null when the book mark is UNPRICED (missing mark freezes entry). */
  equityCents: number | null;
  /** Available cash: ledger cash less pending cash reserve. */
  cashCents: number;
  /** Open marked notional plus pending reserve, in cents. */
  grossCents: number;
  /** Open heat plus pending reserve risk, in cents. */
  heatCents: number;
  slotsUsed: number;
  sectorNames: number;
  /** Price estimate p used for sizing (entry_ref * 1.001 at allocation). */
  sizingPrice: number;
  heldOrPending: boolean;
  entryEligible?: boolean;
  duplicateTicker?: boolean;
  duplicateEvent?: boolean;
}

export type RiskDecision = "APPROVE" | "REJECT" | "ABSTAIN";

export interface RiskResult {
  decision: RiskDecision;
  reason: string;
  quantity: number;
  riskCents: number;
  notionalCents: number;
  checks: Record<string, unknown>;
}

function deny(
  decision: "REJECT" | "ABSTAIN",
  reason: string,
  checks: Record<string, unknown>,
): RiskResult {
  return { decision, reason, quantity: 0, riskCents: 0, notionalCents: 0, checks };
}

export interface PositionSizeInput {
  policy: RiskPolicy;
  equityCents: number;
  freeCashCents: number;
  grossCents: number;
  heatCents: number;
  price: number;
  stopRef: number;
  /** Regime scale: 1 for RISK_ON, 0.5 for NEUTRAL. */
  scale: number;
  /** Never size above this quantity (entry fill recheck uses the approved quantity). */
  maxQuantity?: number;
}

export type PositionSizeResult =
  | {
      ok: true;
      quantity: number;
      riskCents: number;
      notionalCents: number;
      unitCostCents: number;
      unitRiskCents: number;
      loss: number;
    }
  | {
      ok: false;
      reason: string;
      unitCostCents: number | null;
      unitRiskCents: number | null;
      loss: number | null;
    };

/** Integer-cent sizing shared by allocation and entry gap rechecks. */
export function sizePosition(input: PositionSizeInput): PositionSizeResult {
  const { policy, price: p, stopRef: s, scale } = input;
  if (
    !Number.isFinite(p) || !(p > 0) ||
    !Number.isFinite(s) || !(s > 0) ||
    !(p > s)
  ) {
    return { ok: false, reason: "INVALID_LEVELS", unitCostCents: null, unitRiskCents: null, loss: null };
  }
  const loss = p - s;
  const unitCostCents = Math.ceil(100 * p);
  const unitRiskCents = Math.ceil(100 * loss);
  const equity = input.equityCents;
  const grossHeadroom = Math.max(0, Math.floor(policy.maxGross * equity) - input.grossCents);
  const heatHeadroom = Math.max(0, Math.floor(policy.maxHeat * equity) - input.heatCents);
  const nameNotionalBudget = Math.floor(scale * policy.nameNotional * equity);
  const nameRiskBudget = Math.floor(scale * policy.nameRisk * equity);
  const freeCash = Math.max(0, input.freeCashCents);

  if (Math.floor(freeCash / unitCostCents) < 1) {
    return { ok: false, reason: "INSUFFICIENT_CASH", unitCostCents, unitRiskCents, loss };
  }
  if (Math.floor(grossHeadroom / unitCostCents) < 1) {
    return { ok: false, reason: "GROSS_LIMIT", unitCostCents, unitRiskCents, loss };
  }
  if (unitRiskCents > 0 && Math.floor(heatHeadroom / unitRiskCents) < 1) {
    return { ok: false, reason: "HEAT_LIMIT", unitCostCents, unitRiskCents, loss };
  }
  if (Math.floor(nameNotionalBudget / unitCostCents) < 1) {
    return { ok: false, reason: "NOTIONAL_LIMIT", unitCostCents, unitRiskCents, loss };
  }
  if (unitRiskCents > 0 && Math.floor(nameRiskBudget / unitRiskCents) < 1) {
    return { ok: false, reason: "RISK_LIMIT", unitCostCents, unitRiskCents, loss };
  }

  let quantity = Math.min(
    Math.floor(freeCash / unitCostCents),
    Math.floor(grossHeadroom / unitCostCents),
    unitRiskCents > 0 ? Math.floor(heatHeadroom / unitRiskCents) : 0,
    Math.floor(nameNotionalBudget / unitCostCents),
    unitRiskCents > 0 ? Math.floor(nameRiskBudget / unitRiskCents) : 0,
  );
  if (input.maxQuantity !== undefined) {
    quantity = Math.min(quantity, input.maxQuantity);
  }
  if (!Number.isInteger(quantity) || quantity < 1) {
    return { ok: false, reason: "SIZE_ZERO", unitCostCents, unitRiskCents, loss };
  }
  return {
    ok: true,
    quantity,
    riskCents: quantity * unitRiskCents,
    notionalCents: quantity * unitCostCents,
    unitCostCents,
    unitRiskCents,
    loss,
  };
}

export function allocateCandidate(input: RiskInput, policy: RiskPolicy): RiskResult {
  const { candidate, regime } = input;
  const checks: Record<string, unknown> = {
    policyVersion: policy.version,
    regime: regime.state,
    candidatePolicy: candidate.policyVersion,
  };

  const equity = input.equityCents;
  if (equity === null || !Number.isFinite(equity) || equity <= 0) {
    return deny("ABSTAIN", "MISSING_MARK", checks);
  }
  if (input.entryEligible === false) {
    return deny("ABSTAIN", "NOT_ENTRY_ELIGIBLE", checks);
  }
  if (regime.state === "UNKNOWN") {
    return deny("ABSTAIN", "REGIME_UNKNOWN", checks);
  }
  if (regime.state === "DEFENSIVE") {
    return deny("REJECT", "REGIME_DEFENSIVE", checks);
  }
  if (candidate.status !== "ELIGIBLE") {
    return deny("ABSTAIN", "CANDIDATE_STATUS", checks);
  }
  if (candidate.rank === null || candidate.rank > 5 || candidate.rank < 1) {
    return deny("REJECT", "RANK_OUTSIDE_TOP5", checks);
  }
  if (input.heldOrPending || input.duplicateTicker) {
    return deny("REJECT", "DUPLICATE_TICKER", checks);
  }
  if (input.duplicateEvent) {
    return deny("REJECT", "DUPLICATE_EVENT", checks);
  }
  if (candidate.sector === null) {
    return deny("ABSTAIN", "NO_SECTOR", checks);
  }
  if (input.sectorNames >= policy.maxSectorNames) {
    return deny("REJECT", "SECTOR_LIMIT", checks);
  }
  if (input.slotsUsed >= policy.maxSlots) {
    return deny("REJECT", "SLOT_LIMIT", checks);
  }

  const p = input.sizingPrice;
  const s = candidate.stopRef;
  if (
    !Number.isFinite(p) || !(p > 0) ||
    s === null || !Number.isFinite(s) || !(s > 0) ||
    !(p > s)
  ) {
    return deny("REJECT", "INVALID_LEVELS", checks);
  }
  const scale = regime.state === "RISK_ON" ? 1 : 0.5;
  const grossHeadroom = Math.max(0, Math.floor(policy.maxGross * equity) - input.grossCents);
  const heatHeadroom = Math.max(0, Math.floor(policy.maxHeat * equity) - input.heatCents);
  Object.assign(checks, {
    scale,
    sizingPrice: p,
    stopRef: s,
    loss: p - s,
    unitCostCents: Math.ceil(100 * p),
    unitRiskCents: Math.ceil(100 * (p - s)),
    equityCents: equity,
    freeCashCents: Math.max(0, input.cashCents),
    grossCents: input.grossCents,
    heatCents: input.heatCents,
    grossHeadroomCents: grossHeadroom,
    heatHeadroomCents: heatHeadroom,
    nameNotionalBudgetCents: Math.floor(scale * policy.nameNotional * equity),
    nameRiskBudgetCents: Math.floor(scale * policy.nameRisk * equity),
    slotsUsed: input.slotsUsed,
    sectorNames: input.sectorNames,
  });

  const sized = sizePosition({
    policy,
    equityCents: equity,
    freeCashCents: input.cashCents,
    grossCents: input.grossCents,
    heatCents: input.heatCents,
    price: p,
    stopRef: s,
    scale,
  });
  if (!sized.ok) {
    return deny("REJECT", sized.reason, checks);
  }
  return {
    decision: "APPROVE",
    reason: "APPROVED",
    quantity: sized.quantity,
    riskCents: sized.riskCents,
    notionalCents: sized.notionalCents,
    checks: {
      ...checks,
      quantity: sized.quantity,
      riskCents: sized.riskCents,
      notionalCents: sized.notionalCents,
    },
  };
}
