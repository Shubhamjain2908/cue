/**
 * Momentum MF sleeve (candidate-v1): 12-1 momentum, relative strength vs QQQ and
 * sector ETF, 55-day breakout and volume ratio. Does not use earnings or FINRA.
 */
import type { CandidateDraft, CandidateInputs } from "./candidates.js";
import {
  evaluateSharedSetup,
  makeDraft,
  median,
  norm,
} from "./shared.js";
import type { SectorEtf } from "../universe/snapshots.js";

const NEEDED_SESSIONS = 252;
const THRESHOLD = 0.6;

function relativeStrength(
  pNow: number,
  pThen: number,
  bNow: number,
  bThen: number,
): number | null {
  if (!(pThen > 0) || !(bThen > 0) || !(bNow > 0)) {
    return null;
  }
  return (pNow / pThen) / (bNow / bThen) - 1;
}

export function scoreMomentumMf(input: CandidateInputs): CandidateDraft {
  const { run, ticker, sector, barsByTicker, evidence, qqqSessions } = input;
  const setup = evaluateSharedSetup({
    run,
    ticker,
    sector,
    barsByTicker,
    evidence,
    qqqSessions,
  });
  if (!setup.ok) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "MOMENTUM_MF",
      status: setup.status,
      reason: setup.reason,
      features: setup.features,
      evidenceIds: setup.evidenceIds,
    });
  }

  const aligned = setup.sessions.slice(-NEEDED_SESSIONS);
  if (aligned.length < NEEDED_SESSIONS) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "MOMENTUM_MF",
      status: "ABSTAIN",
      reason: "INSUFFICIENT_HISTORY",
      features: { ...setup.features, requiredSessions: NEEDED_SESSIONS },
    });
  }
  const closes: number[] = [];
  const highs: number[] = [];
  const volumes: number[] = [];
  const qqqCloses: number[] = [];
  for (const date of aligned) {
    const bar = setup.barByDate.get(date);
    const qqq = setup.qqqByDate.get(date);
    if (bar === undefined || qqq === undefined) {
      return makeDraft({
        ticker,
        sector,
        sleeve: "MOMENTUM_MF",
        status: "ABSTAIN",
        reason: "MISSING_BAR",
        features: { ...setup.features, missingSession: date },
      });
    }
    closes.push(bar.close);
    highs.push(bar.high);
    volumes.push(bar.volume);
    qqqCloses.push(qqq.close);
  }

  const sectorEtf = sector as SectorEtf;
  const sectorBars = barsByTicker.get(sectorEtf) ?? [];
  const sectorByDate = new Map(sectorBars.map((b) => [b.sessionDate, b.close]));
  const t = NEEDED_SESSIONS - 1;
  const sectorNow = sectorByDate.get(aligned[t]!);
  const sector20 = sectorByDate.get(aligned[t - 20]!);
  const sector60 = sectorByDate.get(aligned[t - 60]!);
  if (sectorNow === undefined || sector20 === undefined || sector60 === undefined) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "MOMENTUM_MF",
      status: "ABSTAIN",
      reason: "MISSING_SECTOR_BAR",
      features: setup.features,
    });
  }

  const pStart = closes[t - 251]!;
  if (!(pStart > 0)) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "MOMENTUM_MF",
      status: "ABSTAIN",
      reason: "MISSING_BAR",
      features: setup.features,
    });
  }
  const m12_1 = closes[t - 20]! / pStart - 1;

  const rs20Qqq = relativeStrength(closes[t]!, closes[t - 20]!, qqqCloses[t]!, qqqCloses[t - 20]!);
  const rs60Qqq = relativeStrength(closes[t]!, closes[t - 60]!, qqqCloses[t]!, qqqCloses[t - 60]!);
  const rs20Sector = relativeStrength(closes[t]!, closes[t - 20]!, sectorNow, sector20);
  const rs60Sector = relativeStrength(closes[t]!, closes[t - 60]!, sectorNow, sector60);
  if (
    rs20Qqq === null ||
    rs60Qqq === null ||
    rs20Sector === null ||
    rs60Sector === null
  ) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "MOMENTUM_MF",
      status: "ABSTAIN",
      reason: "MISSING_BAR",
      features: setup.features,
    });
  }
  const rel = 0.25 * (rs20Qqq + rs60Qqq + rs20Sector + rs60Sector);

  let priorHigh = 0;
  for (let i = t - 55; i <= t - 1; i++) {
    if (highs[i]! > priorHigh) {
      priorHigh = highs[i]!;
    }
  }
  if (!(priorHigh > 0)) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "MOMENTUM_MF",
      status: "ABSTAIN",
      reason: "MISSING_BAR",
      features: setup.features,
    });
  }
  const breakout = closes[t]! / priorHigh - 1;

  const priorVolumes = volumes.slice(t - 20, t);
  const volumeMedian = median(priorVolumes);
  if (volumeMedian === null || !(volumeMedian > 0)) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "MOMENTUM_MF",
      status: "ABSTAIN",
      reason: "MISSING_VOLUME",
      features: setup.features,
    });
  }
  const volumeRatio = volumes[t]! / volumeMedian;

  const parts = {
    momentum_12_1: 0.5 * norm(m12_1, -0.1, 0.6),
    relative_strength: 0.3 * norm(rel, -0.1, 0.2),
    breakout: 0.1 * norm(breakout, -0.15, 0.02),
    volume_ratio: 0.1 * norm(volumeRatio, 0.5, 2.0),
  };
  const score = Math.max(
    0,
    Math.min(1, parts.momentum_12_1 + parts.relative_strength + parts.breakout + parts.volume_ratio),
  );
  const eligible = score >= THRESHOLD;
  return makeDraft({
    ticker,
    sector,
    sleeve: "MOMENTUM_MF",
    status: eligible ? "ELIGIBLE" : "WATCH",
    reason: eligible ? "MOMENTUM_SETUP" : "SCORE_BELOW_THRESHOLD",
    score,
    entryRef: setup.entryRef,
    stopRef: setup.stopRef,
    targetRef: setup.targetRef,
    features: {
      ...setup.features,
      m12_1,
      relativeStrength: rel,
      rs20Qqq,
      rs60Qqq,
      rs20Sector,
      rs60Sector,
      breakout,
      volumeRatio,
      priorHigh,
      scoreComponents: parts,
      threshold: THRESHOLD,
    },
  });
}
