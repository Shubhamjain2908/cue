/**
 * Deterministic US macro and breadth regime (policy us-regime-v1).
 * Uses only sealed run bars and linked evidence; never wall-clock time.
 */
import { z } from "zod";

import {
  canonicalJson,
  listRunEvidence,
  type EvidenceRow,
  type RunContext,
} from "../db/shadow-queries.js";
import type { CueDatabase } from "../db/provider.js";
import { sma } from "../enrichers/indicators.js";
import { addCalendarDays } from "../shared/date-utils.js";

export const REGIME_POLICY_VERSION = "us-regime-v1";

export const RegimeStateSchema = z.enum(["RISK_ON", "NEUTRAL", "DEFENSIVE", "UNKNOWN"]);
export type RegimeState = z.infer<typeof RegimeStateSchema>;

export type RegimeMetricValue =
  | number
  | string
  | null
  | boolean
  | number[]
  | string[];

export interface RegimeResult {
  state: RegimeState;
  score: number | null;
  breadthCoverage: number;
  metrics: Record<string, RegimeMetricValue>;
  reasons: string[];
}

interface RegimeBar {
  ticker: string;
  sessionDate: string;
  close: number;
}

interface MacroPointRow {
  id: number;
  sessionDate: string;
  close?: number;
  yield2Y?: number;
  yield10Y?: number;
}

function loadRunBars(db: CueDatabase, runId: number): Map<string, RegimeBar[]> {
  const rows = db
    .prepare(
      `SELECT ticker, session_date, close FROM shadow_run_bars
       WHERE run_id = ? ORDER BY ticker ASC, session_date ASC`,
    )
    .all(runId) as Array<{ ticker: string; session_date: string; close: number }>;
  const byTicker = new Map<string, RegimeBar[]>();
  for (const row of rows) {
    const list = byTicker.get(row.ticker) ?? [];
    list.push({ ticker: row.ticker, sessionDate: row.session_date, close: row.close });
    byTicker.set(row.ticker, list);
  }
  return byTicker;
}

function loadMembers(
  db: CueDatabase,
  snapshotId: number,
): Array<{ ticker: string; sector: string | null }> {
  return db
    .prepare(
      `SELECT ticker, sector FROM shadow_universe_membership
       WHERE snapshot_id = ? ORDER BY ticker ASC`,
    )
    .all(snapshotId) as Array<{ ticker: string; sector: string | null }>;
}

function parseMacroRows(rows: EvidenceRow[]): MacroPointRow[] {
  const out: MacroPointRow[] = [];
  for (const row of rows) {
    if (typeof row.payload !== "object" || row.payload === null) {
      continue;
    }
    const payload = row.payload as {
      close?: unknown;
      yield2Y?: unknown;
      yield10Y?: unknown;
    };
    const point: MacroPointRow = { id: row.id, sessionDate: row.sessionDate };
    if (typeof payload.close === "number" && Number.isFinite(payload.close)) {
      point.close = payload.close;
    }
    if (typeof payload.yield2Y === "number" && Number.isFinite(payload.yield2Y)) {
      point.yield2Y = payload.yield2Y;
    }
    if (typeof payload.yield10Y === "number" && Number.isFinite(payload.yield10Y)) {
      point.yield10Y = payload.yield10Y;
    }
    out.push(point);
  }
  return out;
}

function unknownResult(input: {
  breadthCoverage: number;
  metrics: Record<string, RegimeMetricValue>;
  reasons: string[];
}): RegimeResult {
  return {
    state: "UNKNOWN",
    score: null,
    breadthCoverage: input.breadthCoverage,
    metrics: input.metrics,
    reasons: input.reasons,
  };
}

export function computeRegime(db: CueDatabase, run: RunContext): RegimeResult {
  const metrics: Record<string, RegimeMetricValue> = {};
  const reasons: string[] = [];
  const evidenceIds = new Set<number>();

  if (run.decisionAt === null) {
    reasons.push("UNSEALED_RUN");
  }
  if (run.universeSnapshotId === null) {
    reasons.push("MISSING_UNIVERSE_SNAPSHOT");
  }

  const barsByTicker = loadRunBars(db, run.id);
  const qqqBars = barsByTicker.get("QQQ") ?? [];
  const qqqExact = qqqBars.find((b) => b.sessionDate === run.sessionDate);
  if (qqqExact === undefined) {
    reasons.push("MISSING_QQQ_CLOSE");
  }
  const qqqCloses = qqqBars.map((b) => b.close);
  const sma200 = qqqCloses.length >= 200 ? sma(200, qqqCloses) : null;
  if (qqqCloses.length < 200 || sma200 === null) {
    reasons.push("INSUFFICIENT_QQQ_HISTORY");
  }
  const qqqSessions = qqqBars.map((b) => b.sessionDate);

  let breadthCoverage = 0;
  let breadth: number | null = null;
  if (run.universeSnapshotId !== null) {
    const members = loadMembers(db, run.universeSnapshotId);
    const last50 = qqqSessions.slice(-50);
    let eligible = 0;
    let above = 0;
    for (const member of members) {
      const series = barsByTicker.get(member.ticker);
      if (series === undefined || last50.length < 50) {
        continue;
      }
      const byDate = new Map(series.map((b) => [b.sessionDate, b.close]));
      const exact = byDate.get(run.sessionDate);
      if (exact === undefined) {
        continue;
      }
      const closes: number[] = [];
      let complete = true;
      for (const d of last50) {
        const c = byDate.get(d);
        if (c === undefined) {
          complete = false;
          break;
        }
        closes.push(c);
      }
      if (!complete) {
        continue;
      }
      const avg = closes.reduce((a, b) => a + b, 0) / closes.length;
      eligible += 1;
      if (exact > avg) {
        above += 1;
      }
    }
    breadthCoverage = members.length === 0 ? 0 : eligible / members.length;
    breadth = eligible > 0 ? above / eligible : null;
    metrics.breadth_eligible = eligible;
    metrics.breadth_total = members.length;
    if (breadthCoverage < 0.8 || breadth === null) {
      reasons.push("MISSING_BREADTH_COVERAGE");
    }
  } else {
    metrics.breadth_eligible = 0;
    metrics.breadth_total = 0;
    reasons.push("MISSING_BREADTH_COVERAGE");
  }
  metrics.breadth_coverage = breadthCoverage;
  metrics.breadth = breadth;

  // QQQ trend component.
  let trendComponent: number | null = null;
  if (qqqExact !== undefined && sma200 !== null) {
    metrics.qqq_close = qqqExact.close;
    metrics.qqq_sma200 = sma200;
    if (qqqExact.close > sma200) {
      trendComponent = 1;
    } else if (qqqExact.close < sma200) {
      trendComponent = -1;
    } else {
      trendComponent = 0;
    }
    metrics.qqq_trend = trendComponent;
  } else {
    metrics.qqq_close = qqqExact?.close ?? null;
    metrics.qqq_sma200 = sma200;
    metrics.qqq_trend = null;
  }

  // Breadth component.
  let breadthComponent: number | null = null;
  if (breadth !== null) {
    if (breadth >= 0.6) {
      breadthComponent = 1;
    } else if (breadth <= 0.4) {
      breadthComponent = -1;
    } else {
      breadthComponent = 0;
    }
    metrics.breadth_component = breadthComponent;
  } else {
    metrics.breadth_component = null;
  }

  const macroRows = listRunEvidence(db, run.id, "MACRO_POINT");
  const bySeries = new Map<string, MacroPointRow[]>();
  for (const row of macroRows) {
    const list = bySeries.get(row.subject) ?? [];
    list.push(...parseMacroRows([row]));
    bySeries.set(row.subject, list);
  }

  // VIX / VIX3M term ratio.
  let vixComponent: number | null = null;
  let vixRatio: number | null = null;
  const vixPoints = (bySeries.get("VIX") ?? []).filter(
    (p) => p.close !== undefined && p.sessionDate <= run.sessionDate,
  );
  const vix3mPoints = (bySeries.get("VIX3M") ?? []).filter(
    (p) => p.close !== undefined && p.sessionDate <= run.sessionDate,
  );
  const recentQqqDates = new Set(qqqSessions.slice(-2));
  const vixByDate = new Map(vixPoints.map((p) => [p.sessionDate, p]));
  const vix3mByDate = new Map(vix3mPoints.map((p) => [p.sessionDate, p]));
  const commonDates = [...vixByDate.keys()]
    .filter((d) => vix3mByDate.has(d) && recentQqqDates.has(d))
    .sort()
    .reverse();
  const vixDate = commonDates[0];
  if (vixDate !== undefined) {
    const vix = vixByDate.get(vixDate)!;
    const vix3m = vix3mByDate.get(vixDate)!;
    evidenceIds.add(vix.id);
    evidenceIds.add(vix3m.id);
    vixRatio = vix.close! / vix3m.close!;
    if (vixRatio < 0.95) {
      vixComponent = 1;
    } else if (vixRatio > 1.0) {
      vixComponent = -1;
    } else {
      vixComponent = 0;
    }
    metrics.vix_date = vixDate;
    metrics.vix_close = vix.close ?? null;
    metrics.vix3m_close = vix3m.close ?? null;
    metrics.vix_ratio = vixRatio;
    metrics.vix_term_component = vixComponent;
  } else {
    reasons.push("MISSING_VIX_TERM");
    metrics.vix_date = null;
    metrics.vix_close = null;
    metrics.vix3m_close = null;
    metrics.vix_ratio = null;
    metrics.vix_term_component = null;
  }

  // Optional volatility diagnostics.
  const diagDate = vixDate ?? null;
  const diagnostic = (series: string): number | null => {
    if (diagDate === null) {
      return null;
    }
    const point = (bySeries.get(series) ?? []).find(
      (p) => p.sessionDate === diagDate && p.close !== undefined,
    );
    if (point === undefined || point.close === undefined) {
      return null;
    }
    evidenceIds.add(point.id);
    return point.close;
  };
  const vix9d = diagnostic("VIX9D");
  const vvix = diagnostic("VVIX");
  metrics.vix9d_close = vix9d;
  metrics.vvix_close = vvix;
  metrics.vix9d_vix_ratio =
    vix9d !== null && metrics.vix_close !== null && typeof metrics.vix_close === "number"
      ? vix9d / metrics.vix_close
      : null;
  metrics.vix9d_diagnostic =
    metrics.vix9d_vix_ratio !== null && typeof metrics.vix9d_vix_ratio === "number"
      ? metrics.vix9d_vix_ratio > 1.05
      : null;
  metrics.vvix_diagnostic = vvix !== null ? vvix > 110 : null;

  // Treasury curve: latest complete observation within three QQQ sessions older,
  // plus exactly 20 preceding complete observations within 45 calendar days.
  let curveComponent: number | null = null;
  let changeComponent: number | null = null;
  const ustPoints = (bySeries.get("UST") ?? []).filter(
    (p) =>
      p.yield2Y !== undefined &&
      p.yield10Y !== undefined &&
      p.sessionDate <= run.sessionDate,
  );
  const ustSorted = [...ustPoints].sort((a, b) => b.sessionDate.localeCompare(a.sessionDate));
  const latestUst = ustSorted[0];
  const ageSessions =
    latestUst === undefined
      ? Number.POSITIVE_INFINITY
      : qqqSessions.filter(
          (d) => d > latestUst.sessionDate && d <= run.sessionDate,
        ).length;
  const treasuryWindowOk =
    latestUst !== undefined &&
    ageSessions <= 3 &&
    ustSorted.length >= 21 &&
    ustSorted[20]!.sessionDate >= addCalendarDays(latestUst.sessionDate, -45);
  if (treasuryWindowOk) {
    const prior10 = ustSorted[20]!;
    for (const row of ustSorted.slice(0, 21)) {
      evidenceIds.add(row.id);
    }
    const spreadBps = 100 * (latestUst.yield10Y! - latestUst.yield2Y!);
    const changeBps = 100 * (latestUst.yield10Y! - prior10.yield10Y!);
    curveComponent = spreadBps > 0 ? 1 : spreadBps < 0 ? -1 : 0;
    changeComponent = changeBps <= -25 ? 1 : changeBps >= 25 ? -1 : 0;
    metrics.treasury_date = latestUst.sessionDate;
    metrics.treasury_prior_10y_date = prior10.sessionDate;
    metrics.treasury_age_sessions = ageSessions;
    metrics.yield2y = latestUst.yield2Y ?? null;
    metrics.yield10y = latestUst.yield10Y ?? null;
    metrics.spread_bps = spreadBps;
    metrics.change_10y_bps = changeBps;
    metrics.curve_component = curveComponent;
    metrics.change_10y_component = changeComponent;
    metrics.treasury_observations = 21;
  } else {
    reasons.push("MISSING_TREASURY_CURVE");
    metrics.treasury_date = latestUst?.sessionDate ?? null;
    metrics.treasury_age_sessions = Number.isFinite(ageSessions) ? ageSessions : null;
    metrics.yield2y = latestUst?.yield2Y ?? null;
    metrics.yield10y = latestUst?.yield10Y ?? null;
    metrics.spread_bps = null;
    metrics.change_10y_bps = null;
    metrics.curve_component = null;
    metrics.change_10y_component = null;
    metrics.treasury_observations = ustSorted.length;
  }

  metrics.evidence_ids = [...evidenceIds].sort((a, b) => a - b);

  const uniqueReasons = [...new Set(reasons)];
  const components = [
    trendComponent,
    breadthComponent,
    vixComponent,
    curveComponent,
    changeComponent,
  ];
  if (uniqueReasons.length > 0 || components.some((c) => c === null)) {
    if (components.some((c) => c === null) && uniqueReasons.length === 0) {
      uniqueReasons.push("INCOMPLETE_COMPONENTS");
    }
    return unknownResult({
      breadthCoverage,
      metrics,
      reasons: uniqueReasons,
    });
  }

  const score = components.reduce<number>((sum, c) => sum + (c ?? 0), 0);
  metrics.score = score;
  const defensive = (vixRatio !== null && vixRatio > 1.05) || score <= -2;
  const state: RegimeState = defensive ? "DEFENSIVE" : score >= 2 ? "RISK_ON" : "NEUTRAL";
  return {
    state,
    score,
    breadthCoverage,
    metrics,
    reasons: [],
  };
}

export function persistRegime(
  db: CueDatabase,
  runId: number,
  result: RegimeResult,
): void {
  db.prepare(
    `INSERT INTO shadow_regime_daily (
       run_id, policy_version, state, score, breadth_coverage, metrics_json, reasons_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(run_id, policy_version) DO UPDATE SET
       state = excluded.state,
       score = excluded.score,
       breadth_coverage = excluded.breadth_coverage,
       metrics_json = excluded.metrics_json,
       reasons_json = excluded.reasons_json`,
  ).run(
    runId,
    REGIME_POLICY_VERSION,
    result.state,
    result.score,
    result.breadthCoverage,
    canonicalJson(result.metrics),
    canonicalJson(result.reasons),
  );
}

