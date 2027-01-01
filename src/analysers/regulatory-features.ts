/**
 * Derived regulatory features (Phase 2 PR 12, derived evidence v1).
 * Pure computation over sealed run evidence; diagnostics only, no rank weight.
 */
import type { EvidenceRow } from "../db/shadow-queries.js";
import { addCalendarDays } from "../shared/date-utils.js";

export interface RegulatoryFeatures {
  shortPressure: number | null;
  shortExemptRatio: number | null;
  clusterScore: number | null;
  dollars: number | null;
  distinctInsiders: number | null;
  highRiskItems: string[];
  reactionEventIds: number[];
  coverageReasons: string[];
}

const FINRA_SESSIONS = 25;
const FINRA_RECENT = 5;
const CLUSTER_WINDOW_DAYS = 13;
const CLUSTER_MIN_INSIDERS = 2;
const CLUSTER_MIN_DOLLARS = 100_000;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function mean(values: readonly number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function populationSd(values: readonly number[]): number {
  const avg = mean(values);
  const variance = values.reduce((sum, v) => sum + (v - avg) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, value));
}

function last20SessionWindowStart(
  session: string,
  qqqSessions?: readonly string[],
): string {
  if (qqqSessions !== undefined && qqqSessions.length > 0) {
    const sessions = [...new Set(qqqSessions)]
      .filter((d) => d <= session)
      .sort();
    if (sessions.length >= 20) {
      return sessions[sessions.length - 20]!;
    }
  }
  return addCalendarDays(session, -27);
}

export function computeRegulatoryFeatures(
  evidence: readonly EvidenceRow[],
  session: string,
  ticker: string,
  qqqSessions?: readonly string[],
): RegulatoryFeatures {
  const coverageReasons: string[] = [];
  const forTicker = evidence.filter(
    (row) => row.subject === ticker && row.sessionDate <= session,
  );

  // --- FINRA short-sale ratios ---
  let shortPressure: number | null = null;
  let shortExemptRatio: number | null = null;
  const finraByDate = new Map<
    string,
    { shortVolume: number; shortExemptVolume: number; totalVolume: number }
  >();
  for (const row of forTicker) {
    if (row.kind !== "FINRA_SHORT") {
      continue;
    }
    const payload = asRecord(row.payload);
    if (payload === null) {
      continue;
    }
    const shortVolume = finiteNumber(payload.shortVolume);
    const shortExemptVolume = finiteNumber(payload.shortExemptVolume);
    const totalVolume = finiteNumber(payload.totalVolume);
    if (
      shortVolume === null ||
      shortExemptVolume === null ||
      totalVolume === null ||
      !(totalVolume > 0)
    ) {
      continue;
    }
    finraByDate.set(row.sessionDate, { shortVolume, shortExemptVolume, totalVolume });
  }

  if (!finraByDate.has(session)) {
    coverageReasons.push("INSUFFICIENT_FINRA_LATEST");
  } else {
    const latest = finraByDate.get(session)!;
    shortExemptRatio = latest.shortExemptVolume / latest.totalVolume;
    const requiredDates =
      qqqSessions !== undefined && qqqSessions.length > 0
        ? [...new Set(qqqSessions)]
            .filter((d) => d <= session)
            .sort()
            .slice(-FINRA_SESSIONS)
        : [...finraByDate.keys()].sort().slice(-FINRA_SESSIONS);
    if (
      requiredDates.length < FINRA_SESSIONS ||
      requiredDates[requiredDates.length - 1] !== session ||
      requiredDates.some((d) => !finraByDate.has(d))
    ) {
      coverageReasons.push("INSUFFICIENT_FINRA_HISTORY");
    } else {
      const ratios = requiredDates.map((d) => {
        const row = finraByDate.get(d)!;
        return row.shortVolume / row.totalVolume;
      });
      const recent = ratios.slice(-FINRA_RECENT);
      const prior = ratios.slice(0, ratios.length - FINRA_RECENT);
      const sd = populationSd(prior);
      if (sd < 1e-12) {
        coverageReasons.push("ZERO_FINRA_SD");
      } else {
        const z = (mean(recent) - mean(prior)) / sd;
        shortPressure = clamp(z, -5, 5);
      }
    }
  }

  // --- SEC scan coverage ---
  const scanBySession = new Map<string, boolean>();
  for (const row of forTicker) {
    if (row.kind !== "SEC_SCAN") {
      continue;
    }
    const payload = asRecord(row.payload);
    if (payload === null) {
      continue;
    }
    const complete = payload.complete === true;
    const existing = scanBySession.get(row.sessionDate);
    scanBySession.set(row.sessionDate, (existing ?? false) || complete);
  }
  const scanSessions = [...scanBySession.keys()].sort().reverse();
  let coverageResolved = false;
  if (scanSessions.length === 0) {
    coverageReasons.push("NO_SEC_SCAN");
  } else {
    const newest = scanSessions[0]!;
    const staleCutoff = addCalendarDays(session, -7);
    if (newest < staleCutoff) {
      coverageReasons.push("SEC_SCAN_STALE");
    } else {
      const latestTwo = scanSessions.slice(0, 2);
      coverageResolved = latestTwo.some((d) => scanBySession.get(d) === true);
      if (!coverageResolved) {
        coverageReasons.push("SEC_SCAN_INCOMPLETE");
      }
    }
  }

  // --- Code-P insider cluster ---
  let clusterScore: number | null = null;
  let dollars: number | null = null;
  let distinctInsiders: number | null = null;
  if (coverageResolved) {
    const windowStart = addCalendarDays(session, -CLUSTER_WINDOW_DAYS);
    let totalDollars = 0;
    const uniqueOwners = new Set<string>();
    for (const row of forTicker) {
      if (row.kind !== "SEC_FORM4") {
        continue;
      }
      if (row.sessionDate < windowStart || row.sessionDate > session) {
        continue;
      }
      const payload = asRecord(row.payload);
      if (payload === null) {
        continue;
      }
      const shares = finiteNumber(payload.shares);
      const price = finiteNumber(payload.price);
      const ownerCiks = Array.isArray(payload.ownerCiks)
        ? payload.ownerCiks.filter((v): v is string => typeof v === "string" && v.length > 0)
        : [];
      if (shares === null || price === null || !(shares > 0) || !(price > 0)) {
        continue;
      }
      // Economic value is counted once per deduplicated evidence row.
      totalDollars += shares * price;
      // Joint-owner rows are excluded from distinct-person counting.
      if (ownerCiks.length === 1) {
        uniqueOwners.add(ownerCiks[0]!);
      }
    }
    dollars = totalDollars;
    distinctInsiders = uniqueOwners.size;
    if (distinctInsiders >= CLUSTER_MIN_INSIDERS && totalDollars >= CLUSTER_MIN_DOLLARS) {
      clusterScore =
        0.5 * Math.min(1, distinctInsiders / 4) + 0.5 * Math.min(1, totalDollars / 500_000);
    } else {
      clusterScore = 0;
    }
  }

  // --- 8-K flags and 2.02 reaction events ---
  const highWindowStart = last20SessionWindowStart(session, qqqSessions);
  const highRiskTokens = new Set<string>();
  const reactionEventIds: number[] = [];
  for (const row of forTicker) {
    if (row.kind !== "SEC_8K") {
      continue;
    }
    const payload = asRecord(row.payload);
    if (payload === null) {
      continue;
    }
    const filingDate = row.sessionDate;
    if (filingDate >= highWindowStart && filingDate <= session) {
      if (Array.isArray(payload.highRiskItems)) {
        for (const item of payload.highRiskItems) {
          if (typeof item === "string" && item.length > 0) {
            highRiskTokens.add(item);
          }
        }
      }
    }
    const items = Array.isArray(payload.items)
      ? payload.items.filter((v): v is string => typeof v === "string")
      : [];
    if (items.includes("2.02") && filingDate >= highWindowStart && filingDate <= session) {
      reactionEventIds.push(row.id);
    }
  }

  return {
    shortPressure,
    shortExemptRatio,
    clusterScore,
    dollars,
    distinctInsiders,
    highRiskItems: [...highRiskTokens].sort(),
    reactionEventIds: reactionEventIds.sort((a, b) => a - b),
    coverageReasons,
  };
}
