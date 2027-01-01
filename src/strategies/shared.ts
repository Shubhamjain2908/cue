/**
 * Shared candidate-v1 setup checks used by all three shadow sleeves.
 * Never lets missing inputs turn into zero; hard gates abstain or reject explicitly.
 */
import {
  computeRegulatoryFeatures,
  type RegulatoryFeatures,
} from "../analysers/regulatory-features.js";
import type { EvidenceRow, RunContext, ShadowBar } from "../db/shadow-queries.js";
import { atr } from "../enrichers/indicators.js";
import type { SectorEtf } from "../universe/snapshots.js";
import type { CandidateDraft, Sleeve } from "./candidates.js";

export const CANDIDATE_POLICY_VERSION = "candidate-v1";
export const MIN_LIQUIDITY_MEDIAN = 10_000_000;
export const EXPIRY_SESSION_COUNT = 3;

export function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/** N(x;lo,hi) = clamp((x - lo) / (hi - lo)) */
export function norm(value: number, lo: number, hi: number): number {
  return clamp01((value - lo) / (hi - lo));
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return (sorted[mid - 1]! + sorted[mid]!) / 2;
  }
  return sorted[mid]!;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function makeDraft(args: {
  ticker: string;
  sector: SectorEtf | null;
  sleeve: Sleeve;
  status: "ELIGIBLE" | "WATCH" | "ABSTAIN" | "REJECT";
  reason: string;
  score?: number | null;
  entryRef?: number | null;
  stopRef?: number | null;
  targetRef?: number | null;
  features: Record<string, unknown>;
  evidenceIds?: readonly number[];
  expirySessionCount?: number;
}): CandidateDraft {
  const ids = [...new Set(args.evidenceIds ?? [])]
    .filter((id) => Number.isInteger(id) && id > 0)
    .sort((a, b) => a - b);
  return {
    ticker: args.ticker,
    sector: args.sector,
    sleeve: args.sleeve,
    status: args.status,
    score: args.score ?? null,
    rank: null,
    entryRef: args.entryRef ?? null,
    stopRef: args.stopRef ?? null,
    targetRef: args.targetRef ?? null,
    expirySessionCount: args.expirySessionCount ?? EXPIRY_SESSION_COUNT,
    reason: args.reason,
    features: args.features,
    evidenceIds: ids,
  };
}

export interface SharedSetupOk {
  ok: true;
  features: Record<string, unknown>;
  sector: SectorEtf;
  sessions: string[];
  barByDate: Map<string, ShadowBar>;
  qqqByDate: Map<string, ShadowBar>;
  close: number;
  atr14: number;
  entryRef: number;
  stopRef: number;
  targetRef: number;
  liquidityMedian: number;
  regulatory: RegulatoryFeatures;
  evidenceIds: number[];
}

export interface SharedSetupFail {
  ok: false;
  status: "ABSTAIN" | "REJECT";
  reason: string;
  features: Record<string, unknown>;
  regulatory: RegulatoryFeatures | null;
  evidenceIds: number[];
}

export type SharedSetupResult = SharedSetupOk | SharedSetupFail;

function highRiskEvidenceIds(
  evidence: readonly EvidenceRow[],
  ticker: string,
  session: string,
  sessions: readonly string[],
): number[] {
  const fromCalendar = sessions.length >= 20 ? sessions[sessions.length - 20]! : null;
  const cutoff = fromCalendar ?? session;
  const ids: number[] = [];
  for (const row of evidence) {
    if (row.kind !== "SEC_8K" || row.subject !== ticker) {
      continue;
    }
    if (row.sessionDate < cutoff || row.sessionDate > session) {
      continue;
    }
    const payload = asRecord(row.payload);
    const highRisk = payload?.highRiskItems;
    if (Array.isArray(highRisk) && highRisk.length > 0) {
      ids.push(row.id);
    }
  }
  return ids.sort((a, b) => a - b);
}

/**
 * Validate shared candidate-v1 rules and compute setup levels from frozen bars.
 * Caller must have already verified `input.sector` (handled here as NO_SECTOR).
 */
export function evaluateSharedSetup(input: {
  run: RunContext;
  ticker: string;
  sector: SectorEtf | null;
  barsByTicker: ReadonlyMap<string, readonly ShadowBar[]>;
  evidence: readonly EvidenceRow[];
  qqqSessions: readonly string[];
}): SharedSetupResult {
  const { run, ticker, sector, barsByTicker, evidence, qqqSessions } = input;
  const sessions = [...new Set(qqqSessions)]
    .filter((d) => d <= run.sessionDate)
    .sort();
  const baseFeatures: Record<string, unknown> = { policy: CANDIDATE_POLICY_VERSION };

  if (sector === null) {
    return { ok: false, status: "ABSTAIN", reason: "NO_SECTOR", features: baseFeatures, regulatory: null, evidenceIds: [] };
  }
  if (sessions.length === 0 || sessions[sessions.length - 1] !== run.sessionDate) {
    return { ok: false, status: "ABSTAIN", reason: "NO_RUN_SESSION", features: baseFeatures, regulatory: null, evidenceIds: [] };
  }

  const tickerBars = barsByTicker.get(ticker) ?? [];
  const qqqBars = barsByTicker.get("QQQ") ?? [];
  const barByDate = new Map(tickerBars.map((b) => [b.sessionDate, b]));
  const qqqByDate = new Map(qqqBars.map((b) => [b.sessionDate, b]));

  const exactBar = barByDate.get(run.sessionDate);
  if (exactBar === undefined || qqqByDate.get(run.sessionDate) === undefined) {
    return { ok: false, status: "ABSTAIN", reason: "MISSING_RUN_BAR", features: baseFeatures, regulatory: null, evidenceIds: [] };
  }

  const last20 = sessions.slice(-20);
  if (last20.length < 20) {
    return { ok: false, status: "ABSTAIN", reason: "INSUFFICIENT_HISTORY", features: baseFeatures, regulatory: null, evidenceIds: [] };
  }
  const dollarVolumes: number[] = [];
  for (const date of last20) {
    const bar = barByDate.get(date);
    if (bar === undefined) {
      return { ok: false, status: "ABSTAIN", reason: "MISSING_LIQUIDITY_BAR", features: baseFeatures, regulatory: null, evidenceIds: [] };
    }
    dollarVolumes.push(bar.close * bar.volume);
  }
  const liquidityMedian = median(dollarVolumes);
  if (liquidityMedian === null) {
    return { ok: false, status: "ABSTAIN", reason: "MISSING_LIQUIDITY", features: baseFeatures, regulatory: null, evidenceIds: [] };
  }
  const baseWithLiquidity: Record<string, unknown> = {
    ...baseFeatures,
    close: exactBar.close,
    liquidityMedian,
  };
  if (liquidityMedian < MIN_LIQUIDITY_MEDIAN) {
    return {
      ok: false,
      status: "REJECT",
      reason: "ILLIQUID",
      features: baseWithLiquidity,
      regulatory: null,
      evidenceIds: [],
    };
  }

  const last15 = sessions.slice(-15);
  if (last15.length < 15) {
    return { ok: false, status: "ABSTAIN", reason: "MISSING_ATR", features: baseWithLiquidity, regulatory: null, evidenceIds: [] };
  }
  const highs: number[] = [];
  const lows: number[] = [];
  const closes: number[] = [];
  for (const date of last15) {
    const bar = barByDate.get(date);
    if (bar === undefined) {
      return { ok: false, status: "ABSTAIN", reason: "MISSING_ATR_BAR", features: baseWithLiquidity, regulatory: null, evidenceIds: [] };
    }
    highs.push(bar.high);
    lows.push(bar.low);
    closes.push(bar.close);
  }
  const atr14 = atr(highs, lows, closes, 14);
  if (atr14 === null || !Number.isFinite(atr14) || !(atr14 > 0)) {
    return { ok: false, status: "ABSTAIN", reason: "MISSING_ATR", features: baseWithLiquidity, regulatory: null, evidenceIds: [] };
  }

  const regulatory = computeRegulatoryFeatures(evidence, run.sessionDate, ticker, sessions);
  const highRiskIds = highRiskEvidenceIds(evidence, ticker, run.sessionDate, sessions);

  const close = exactBar.close;
  const stopRef = close - 2.5 * atr14;
  const targetRef = close + 2 * (close - stopRef);
  const setupFeatures: Record<string, unknown> = {
    ...baseWithLiquidity,
    atr14,
    entryRef: close,
    stopRef,
    targetRef,
    regulatory: {
      shortPressure: regulatory.shortPressure,
      shortExemptRatio: regulatory.shortExemptRatio,
      clusterScore: regulatory.clusterScore,
      dollars: regulatory.dollars,
      distinctInsiders: regulatory.distinctInsiders,
      highRiskItems: regulatory.highRiskItems,
      reactionEventIds: regulatory.reactionEventIds,
      coverageReasons: regulatory.coverageReasons,
    },
  };

  if (regulatory.highRiskItems.length > 0) {
    return {
      ok: false,
      status: "REJECT",
      reason: "FILING_RISK",
      features: setupFeatures,
      regulatory,
      evidenceIds: highRiskIds,
    };
  }

  const stopDistance = (close - stopRef) / close;
  if (
    !(stopRef > 0) ||
    !(stopRef < close) ||
    stopDistance < 0.01 ||
    stopDistance > 0.15
  ) {
    return {
      ok: false,
      status: "REJECT",
      reason: "INVALID_LEVELS",
      features: setupFeatures,
      regulatory,
      evidenceIds: [],
    };
  }

  return {
    ok: true,
    features: setupFeatures,
    sector,
    sessions,
    barByDate,
    qqqByDate,
    close,
    atr14,
    entryRef: close,
    stopRef,
    targetRef,
    liquidityMedian,
    regulatory,
    evidenceIds: [],
  };
}
