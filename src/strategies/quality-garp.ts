/**
 * Quality GARP sleeve (candidate-v1), labeled "quality + price discipline
 * (valuation unmeasured)": TTM revenue growth, margins, leverage and extension.
 * Uses only sealed SEC_FACT evidence; never reads current fundamentals_cache.
 */
import type { CandidateDraft, CandidateInputs } from "./candidates.js";
import { asRecord, evaluateSharedSetup, finiteNumber, makeDraft, norm } from "./shared.js";
import {
  addCalendarDays,
  isoCalendarDaysBetween,
  isValidIsoDate,
} from "../shared/date-utils.js";

const REVENUE_TAGS = [
  "RevenueFromContractWithCustomerExcludingAssessedTax",
  "Revenues",
  "SalesRevenueNet",
] as const;
const THRESHOLD = 0.6;
const LABEL = "quality + price discipline (valuation unmeasured)";

interface FactRow {
  evidenceId: number;
  tag: string;
  start: string | null;
  end: string;
  val: number;
  accn: string;
  filed: string | null;
}

interface QuarterEntry {
  start: string;
  end: string;
  val: number;
  derived: boolean;
  filed: string | null;
  evidenceIds: number[];
}

function parseFactRows(input: CandidateInputs): FactRow[] {
  const rows: FactRow[] = [];
  for (const evidence of input.evidence) {
    if (evidence.kind !== "SEC_FACT" || evidence.subject !== input.ticker) {
      continue;
    }
    const payload = asRecord(evidence.payload);
    if (payload === null) {
      continue;
    }
    const tag = typeof payload.tag === "string" ? payload.tag : "";
    const end = typeof payload.end === "string" ? payload.end : "";
    const start =
      typeof payload.start === "string" && payload.start.length > 0 ? payload.start : null;
    const val = finiteNumber(payload.val);
    const accn = typeof payload.accn === "string" ? payload.accn : "";
    const filed = typeof payload.filed === "string" ? payload.filed : null;
    if (tag.length === 0 || !isValidIsoDate(end) || end > input.run.sessionDate) {
      continue;
    }
    if (start !== null && (!isValidIsoDate(start) || start >= end)) {
      continue;
    }
    if (val === null || accn.length === 0) {
      continue;
    }
    rows.push({ evidenceId: evidence.id, tag, start, end, val, accn, filed });
  }
  return rows;
}

function isDurationIn(start: string, end: string, lo: number, hi: number): boolean {
  const days = isoCalendarDaysBetween(start, end);
  return days >= lo && days <= hi;
}

function preferNewer(
  existing: QuarterEntry | undefined,
  candidate: QuarterEntry,
): QuarterEntry {
  if (existing === undefined) {
    return candidate;
  }
  if (existing.derived !== candidate.derived) {
    return existing.derived ? candidate : existing;
  }
  const existingFiled = existing.filed ?? "";
  const candidateFiled = candidate.filed ?? "";
  return candidateFiled > existingFiled ? candidate : existing;
}

/**
 * Build discrete quarters for one tag, deriving Q4 from an annual period minus
 * matched Q1-Q3 on the same chain. Returns entries sorted by end ascending.
 */
function buildQuarters(rows: readonly FactRow[]): QuarterEntry[] {
  const direct = new Map<string, QuarterEntry>(); // start|end
  const annuals: FactRow[] = [];
  for (const row of rows) {
    if (row.start === null) {
      continue;
    }
    if (isDurationIn(row.start, row.end, 70, 110)) {
      const key = `${row.start}|${row.end}`;
      const entry: QuarterEntry = {
        start: row.start,
        end: row.end,
        val: row.val,
        derived: false,
        filed: row.filed,
        evidenceIds: [row.evidenceId],
      };
      direct.set(key, preferNewer(direct.get(key), entry));
    } else if (isDurationIn(row.start, row.end, 330, 400)) {
      annuals.push(row);
    }
  }

  const byEnd = new Map<string, QuarterEntry>();
  for (const entry of direct.values()) {
    byEnd.set(entry.end, preferNewer(byEnd.get(entry.end), entry));
  }

  // Derive Q4 per annual observation when Q1-Q3 chain matches the annual start.
  const annualsByPeriod = new Map<string, FactRow>();
  for (const annual of annuals) {
    const key = `${annual.start}|${annual.end}`;
    const existing = annualsByPeriod.get(key);
    if (
      existing === undefined ||
      (annual.filed ?? "") > (existing.filed ?? "")
    ) {
      annualsByPeriod.set(key, annual);
    }
  }
  for (const annual of annualsByPeriod.values()) {
    const annualStart = annual.start!;
    const annualEnd = annual.end;
    const inside = [...direct.values()]
      .filter((q) => q.start >= annualStart && q.end < annualEnd)
      .sort((a, b) => a.start.localeCompare(b.start));
    const q1 = inside.find((q) => q.start === annualStart);
    if (q1 === undefined) {
      continue;
    }
    const q2 = inside.find((q) => q.start === addCalendarDays(q1.end, 1));
    if (q2 === undefined) {
      continue;
    }
    const q3 = inside.find((q) => q.start === addCalendarDays(q2.end, 1));
    if (q3 === undefined) {
      continue;
    }
    const q4Start = addCalendarDays(q3.end, 1);
    if (!isDurationIn(q4Start, annualEnd, 70, 110)) {
      continue;
    }
    const derived: QuarterEntry = {
      start: q4Start,
      end: annualEnd,
      val: annual.val - (q1.val + q2.val + q3.val),
      derived: true,
      filed: annual.filed,
      evidenceIds: [
        ...new Set([
          annual.evidenceId,
          ...q1.evidenceIds,
          ...q2.evidenceIds,
          ...q3.evidenceIds,
        ]),
      ],
    };
    byEnd.set(annualEnd, preferNewer(byEnd.get(annualEnd), derived));
  }

  return [...byEnd.values()].sort((a, b) => a.end.localeCompare(b.end));
}

interface FlowSeries {
  quartersByEnd: Map<string, QuarterEntry>;
}

function toSeries(quarters: readonly QuarterEntry[]): FlowSeries {
  return { quartersByEnd: new Map(quarters.map((q) => [q.end, q])) };
}

function sumLastFour(
  ends: readonly string[],
  series: FlowSeries,
): { value: number; evidenceIds: number[] } | null {
  let total = 0;
  const ids: number[] = [];
  for (const end of ends) {
    const entry = series.quartersByEnd.get(end);
    if (entry === undefined) {
      return null;
    }
    total += entry.val;
    ids.push(...entry.evidenceIds);
  }
  return { value: total, evidenceIds: ids };
}

function latestBalance(
  rows: readonly FactRow[],
  tag: string,
): FactRow | null {
  let best: FactRow | null = null;
  for (const row of rows) {
    if (row.tag !== tag || row.start !== null) {
      continue;
    }
    if (
      best === null ||
      row.end > best.end ||
      (row.end === best.end && (row.filed ?? "") > (best.filed ?? ""))
    ) {
      best = row;
    }
  }
  return best;
}

export function scoreQualityGarp(input: CandidateInputs): CandidateDraft {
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
      sleeve: "QUALITY_GARP",
      status: setup.status,
      reason: setup.reason,
      features: setup.features,
      evidenceIds: setup.evidenceIds,
    });
  }

  const facts = parseFactRows(input);
  const byTag = new Map<string, FactRow[]>();
  for (const row of facts) {
    const list = byTag.get(row.tag) ?? [];
    list.push(row);
    byTag.set(row.tag, list);
  }

  const netIncomeSeries = toSeries(buildQuarters(byTag.get("NetIncomeLoss") ?? []));
  const ocfSeries = toSeries(
    buildQuarters(byTag.get("NetCashProvidedByUsedInOperatingActivities") ?? []),
  );
  const capexSeries = toSeries(
    buildQuarters(byTag.get("PaymentsToAcquirePropertyPlantAndEquipment") ?? []),
  );

  let revenueTag: string | null = null;
  let revenueSeries: FlowSeries | null = null;
  let commonEnds: string[] = [];
  for (const tag of REVENUE_TAGS) {
    const series = toSeries(buildQuarters(byTag.get(tag) ?? []));
    if (series.quartersByEnd.size === 0) {
      continue;
    }
    const shared = [...series.quartersByEnd.keys()]
      .filter(
        (end) =>
          netIncomeSeries.quartersByEnd.has(end) &&
          ocfSeries.quartersByEnd.has(end) &&
          capexSeries.quartersByEnd.has(end),
      )
      .sort();
    if (shared.length >= 8) {
      revenueTag = tag;
      revenueSeries = series;
      commonEnds = shared;
      break;
    }
  }
  if (revenueTag === null || revenueSeries === null) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "QUALITY_GARP",
      status: "ABSTAIN",
      reason: "INSUFFICIENT_FUNDAMENTALS",
      features: setup.features,
    });
  }

  const ends = commonEnds.slice(-8);
  if (ends.length < 8) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "QUALITY_GARP",
      status: "ABSTAIN",
      reason: "INSUFFICIENT_FUNDAMENTALS",
      features: setup.features,
    });
  }
  for (let i = 1; i < ends.length; i++) {
    const gap = isoCalendarDaysBetween(ends[i - 1]!, ends[i]!);
    if (gap < 70 || gap > 110) {
      return makeDraft({
        ticker,
        sector,
        sleeve: "QUALITY_GARP",
        status: "ABSTAIN",
        reason: "INSUFFICIENT_FUNDAMENTALS",
        features: { ...setup.features, quarterEnds: ends, badGapDays: gap },
      });
    }
  }
  const latestEnd = ends[ends.length - 1]!;
  const latestAge = isoCalendarDaysBetween(latestEnd, run.sessionDate);
  if (latestAge < 0 || latestAge > 180) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "QUALITY_GARP",
      status: "ABSTAIN",
      reason: "STALE_FUNDAMENTALS",
      features: { ...setup.features, latestQuarterEnd: latestEnd, latestAgeDays: latestAge },
    });
  }

  const latestEnds = ends.slice(4);
  const priorEnds = ends.slice(0, 4);
  const ttmRevenue = sumLastFour(latestEnds, revenueSeries);
  const priorRevenue = sumLastFour(priorEnds, revenueSeries);
  const ttmNetIncome = sumLastFour(latestEnds, netIncomeSeries);
  const ttmOcf = sumLastFour(latestEnds, ocfSeries);
  const ttmCapex = sumLastFour(latestEnds, capexSeries);
  if (
    ttmRevenue === null ||
    priorRevenue === null ||
    ttmNetIncome === null ||
    ttmOcf === null ||
    ttmCapex === null
  ) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "QUALITY_GARP",
      status: "ABSTAIN",
      reason: "INSUFFICIENT_FUNDAMENTALS",
      features: setup.features,
    });
  }

  const assetsRow = latestBalance(byTag.get("Assets") ?? [], "Assets");
  const liabilitiesRow = latestBalance(byTag.get("Liabilities") ?? [], "Liabilities");
  if (assetsRow === null || liabilitiesRow === null) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "QUALITY_GARP",
      status: "ABSTAIN",
      reason: "INSUFFICIENT_FUNDAMENTALS",
      features: setup.features,
    });
  }
  const ttmRevValue = ttmRevenue.value;
  const priorRevValue = priorRevenue.value;
  const assets = assetsRow.val;
  const liabilities = liabilitiesRow.val;
  if (!(ttmRevValue > 0) || !(priorRevValue > 0) || !(assets > 0) || !(liabilities >= 0)) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "QUALITY_GARP",
      status: "ABSTAIN",
      reason: "INVALID_FUNDAMENTALS",
      features: setup.features,
    });
  }

  const last50 = setup.sessions.slice(-50);
  if (last50.length < 50) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "QUALITY_GARP",
      status: "ABSTAIN",
      reason: "INSUFFICIENT_HISTORY",
      features: setup.features,
    });
  }
  const closes: number[] = [];
  for (const date of last50) {
    const bar = setup.barByDate.get(date);
    if (bar === undefined) {
      return makeDraft({
        ticker,
        sector,
        sleeve: "QUALITY_GARP",
        status: "ABSTAIN",
        reason: "MISSING_BAR",
        features: setup.features,
      });
    }
    closes.push(bar.close);
  }
  const sma50 = closes.reduce((sum, v) => sum + v, 0) / closes.length;
  if (!(sma50 > 0)) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "QUALITY_GARP",
      status: "ABSTAIN",
      reason: "MISSING_FEATURE",
      features: setup.features,
    });
  }
  const extension = setup.close / sma50 - 1;

  const growth = ttmRevValue / priorRevValue - 1;
  const margin = ttmNetIncome.value / ttmRevValue;
  const fcfMargin = (ttmOcf.value - Math.abs(ttmCapex.value)) / ttmRevValue;
  const leverage = liabilities / assets;

  const gates = {
    positiveRevenue: ttmRevValue > 0 && priorRevValue > 0,
    growth: growth > 0,
    margin: margin > 0,
    fcfMargin: fcfMargin > 0,
    leverage: leverage < 0.85,
    extension: extension <= 0.2,
  };
  const gatesPass = Object.values(gates).every(Boolean);

  const parts = {
    growth: 0.25 * norm(growth, 0, 0.25),
    margin: 0.25 * norm(margin, 0, 0.25),
    fcfMargin: 0.25 * norm(fcfMargin, 0, 0.2),
    leverage: 0.15 * (1 - norm(leverage, 0.2, 0.85)),
    extension: 0.1 * (1 - norm(extension, 0, 0.2)),
  };
  const score = Math.max(
    0,
    Math.min(1, parts.growth + parts.margin + parts.fcfMargin + parts.leverage + parts.extension),
  );
  const eligible = gatesPass && score >= THRESHOLD;

  const cited = new Set<number>([
    ...ttmRevenue.evidenceIds,
    ...priorRevenue.evidenceIds,
    ...ttmNetIncome.evidenceIds,
    ...ttmOcf.evidenceIds,
    ...ttmCapex.evidenceIds,
    assetsRow.evidenceId,
    liabilitiesRow.evidenceId,
  ]);

  return makeDraft({
    ticker,
    sector,
    sleeve: "QUALITY_GARP",
    status: eligible ? "ELIGIBLE" : "WATCH",
    reason: eligible
      ? "QUALITY_PRICE_DISCIPLINE"
      : gatesPass
        ? "SCORE_BELOW_THRESHOLD"
        : "QUALITY_GATES_FAILED",
    score,
    entryRef: setup.entryRef,
    stopRef: setup.stopRef,
    targetRef: setup.targetRef,
    evidenceIds: [...cited],
    features: {
      ...setup.features,
      label: LABEL,
      revenueTag,
      quarterEnds: ends,
      latestQuarterEnd: latestEnd,
      latestAgeDays: latestAge,
      ttmRevenue: ttmRevValue,
      priorTtmRevenue: priorRevValue,
      ttmNetIncome: ttmNetIncome.value,
      ttmOcf: ttmOcf.value,
      ttmCapex: ttmCapex.value,
      assets,
      liabilities,
      assetsEnd: assetsRow.end,
      liabilitiesEnd: liabilitiesRow.end,
      growth,
      margin,
      fcfMargin,
      leverage,
      extension,
      gates,
      scoreComponents: parts,
      threshold: THRESHOLD,
    },
  });
}
