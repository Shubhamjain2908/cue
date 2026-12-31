/**
 * Official US macro feeds (CBOE volatility and Treasury yield curve CSV).
 * Parsers are pure; collection writes timestamped MACRO_POINT / MACRO_RECEIPT evidence.
 */
import { cueLogger } from "../cli/cue-logger.js";
import { getShadowConfig } from "../config/index.js";
import { formatEtYmd } from "../config/cue-timezone.js";
import {
  putEvidence,
  type RunContext,
} from "../db/shadow-queries.js";
import type { CueDatabase } from "../db/provider.js";
import { addCalendarDays, isValidIsoDate } from "../shared/date-utils.js";
import type { FeedDeps, ShadowHttpResponse } from "./shadow-http.js";

export type MacroSeries = "VIX" | "VIX3M" | "VIX9D" | "VVIX" | "UST";

export interface MacroPoint {
  series: MacroSeries;
  sessionDate: string;
  close?: number;
  yield2Y?: number;
  yield10Y?: number;
}

export interface StageResultLike {
  status: "OK" | "NOOP" | "STALE" | "DEGRADED" | "SKIPPED" | "FAILED";
  reason?: string;
  details?: Record<string, unknown>;
}

const CBOE_BASE = "https://cdn.cboe.com/api/global/us_indices/daily_prices";
const TREASURY_BASE =
  "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv";

const MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 8000;
const WINDOW_DAYS = 45;

const SERIES_URL: Record<Exclude<MacroSeries, "UST">, string> = {
  VIX: `${CBOE_BASE}/VIX_History.csv`,
  VIX3M: `${CBOE_BASE}/VIX3M_History.csv`,
  VIX9D: `${CBOE_BASE}/VIX9D_History.csv`,
  VVIX: `${CBOE_BASE}/VVIX_History.csv`,
};

export function treasuryCsvUrl(year: number): string {
  return `${TREASURY_BASE}/${year}/all?type=daily_treasury_yield_curve&field_tdr_date_value=${year}&page&_format=csv`;
}

function parseCsvRows(body: string): string[][] {
  const text = body.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      if (field.length === 0) {
        inQuotes = true;
      } else {
        field += ch;
      }
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim().length > 0));
}

function parseUsDate(raw: string): string {
  const m = raw.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m === null) {
    throw new Error(`invalid US date: ${JSON.stringify(raw)}`);
  }
  const iso = `${m[3]!}-${m[1]!.padStart(2, "0")}-${m[2]!.padStart(2, "0")}`;
  if (!isValidIsoDate(iso)) {
    throw new Error(`invalid calendar date: ${JSON.stringify(raw)}`);
  }
  return iso;
}

function rejectHtml(body: string): void {
  const trimmed = body.trimStart().toLowerCase();
  if (trimmed.startsWith("<") || trimmed.includes("<!doctype html")) {
    throw new Error("HTML response, not CSV");
  }
}

function parseFiniteNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /^n\/?a$/i.test(trimmed) || trimmed === "-") {
    return null;
  }
  const n = Number(trimmed.replace(/,/g, ""));
  if (!Number.isFinite(n)) {
    throw new Error(`invalid numeric CSV value: ${JSON.stringify(raw)}`);
  }
  return n;
}

export function parseMacroCsv(series: MacroSeries, body: string): MacroPoint[] {
  rejectHtml(body);
  const rows = parseCsvRows(body);
  if (rows.length < 2) {
    throw new Error("CSV has no data rows");
  }
  const headers = rows[0]!.map((h) => h.trim().replace(/^\uFEFF/, "").toLowerCase());
  const findCol = (name: string): number => {
    const idx = headers.indexOf(name.toLowerCase());
    if (idx === -1) {
      throw new Error(`CSV missing required header: ${name}`);
    }
    return idx;
  };

  if (series === "UST") {
    const dateCol = findCol("Date");
    const twoYearCol = findCol("2 Yr");
    const tenYearCol = findCol("10 Yr");
    const needed = Math.max(dateCol, twoYearCol, tenYearCol) + 1;
    const byDate = new Map<string, MacroPoint>();
    for (const row of rows.slice(1)) {
      if (row.length < needed) {
        throw new Error("CSV row has fewer columns than headers");
      }
      const sessionDate = parseUsDate(row[dateCol]!);
      const y2 = parseFiniteNumber(row[twoYearCol]!);
      const y10 = parseFiniteNumber(row[tenYearCol]!);
      if (y2 === null && y10 === null) {
        continue;
      }
      const point: MacroPoint = {
        series,
        sessionDate,
        ...(y2 !== null ? { yield2Y: y2 } : {}),
        ...(y10 !== null ? { yield10Y: y10 } : {}),
      };
      const existing = byDate.get(sessionDate);
      if (existing !== undefined) {
        if (existing.yield2Y !== y2 || existing.yield10Y !== y10) {
          throw new Error(`conflicting duplicate CSV date: ${sessionDate}`);
        }
        continue;
      }
      byDate.set(sessionDate, point);
    }
    return [...byDate.values()].sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
  }

  const dateCol = findCol("Date");
  const valueCol = series === "VVIX" ? findCol("VVIX") : findCol("CLOSE");
  if (series !== "VVIX") {
    // Documented CBOE headers: DATE,OPEN,HIGH,LOW,CLOSE.
    findCol("Open");
    findCol("High");
    findCol("Low");
  }
  const needed = Math.max(dateCol, valueCol) + 1;
  const byDate = new Map<string, MacroPoint>();
  for (const row of rows.slice(1)) {
    if (row.length < needed) {
      throw new Error("CSV row has fewer columns than headers");
    }
    const sessionDate = parseUsDate(row[dateCol]!);
    const value = parseFiniteNumber(row[valueCol]!);
    if (value === null || value <= 0) {
      continue;
    }
    const existing = byDate.get(sessionDate);
    if (existing !== undefined) {
      if (existing.close !== value) {
        throw new Error(`conflicting duplicate CSV date: ${sessionDate}`);
      }
      continue;
    }
    byDate.set(sessionDate, { series, sessionDate, close: value });
  }
  return [...byDate.values()].sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
}

interface FetchTextResult {
  ok: boolean;
  status?: number;
  body?: string;
  reason?: string;
}

async function fetchText(url: string, deps: FeedDeps): Promise<FetchTextResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let res: ShadowHttpResponse;
    try {
      res = await deps.get(url, {
        headers: { Accept: "text/csv, text/plain;q=0.9" },
        timeoutMs: TIMEOUT_MS,
        maxBytes: MAX_BYTES,
      });
    } catch {
      return { ok: false, reason: "NETWORK" };
    }
    if (res.status === 200) {
      if (Buffer.byteLength(res.body, "utf8") > MAX_BYTES) {
        return { ok: false, reason: "BODY_TOO_LARGE", status: 200 };
      }
      return { ok: true, status: 200, body: res.body };
    }
    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt === 0) {
      const retryAfterRaw = res.headers["retry-after"] ?? res.headers["Retry-After"];
      if (retryAfterRaw !== undefined) {
        const seconds = Number(retryAfterRaw);
        if (!Number.isFinite(seconds) || seconds < 0 || seconds > 2) {
          return {
            ok: false,
            status: res.status,
            reason: `HTTP_${String(res.status)}_DEFERRED`,
          };
        }
        if (seconds > 0) {
          await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
        }
      }
      continue;
    }
    return { ok: false, status: res.status, reason: `HTTP_${String(res.status)}` };
  }
  return { ok: false, reason: "HTTP_EXHAUSTED" };
}

interface CachedReceipt {
  pointEvidenceIds: number[];
}

function findCachedReceipt(
  db: CueDatabase,
  url: string,
  todayEt: string,
): CachedReceipt | null {
  const rows = db
    .prepare(
      `SELECT id, payload_json FROM shadow_evidence
       WHERE kind = 'MACRO_RECEIPT' AND source_key = ?
       ORDER BY observed_at DESC, id DESC`,
    )
    .all(`receipt:${url}`) as Array<{ id: number; payload_json: string }>;
  for (const row of rows) {
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      continue;
    }
    if (typeof payload !== "object" || payload === null) {
      continue;
    }
    const p = payload as { etDate?: unknown; pointEvidenceIds?: unknown };
    if (p.etDate !== todayEt || !Array.isArray(p.pointEvidenceIds)) {
      continue;
    }
    const ids = p.pointEvidenceIds.filter(
      (v): v is number => typeof v === "number" && Number.isInteger(v) && v > 0,
    );
    if (ids.length !== p.pointEvidenceIds.length) {
      continue;
    }
    if (ids.length === 0) {
      return { pointEvidenceIds: [] };
    }
    const placeholders = ids.map(() => "?").join(", ");
    const found = db
      .prepare(`SELECT COUNT(*) AS c FROM shadow_evidence WHERE id IN (${placeholders})`)
      .get(...ids) as { c: number };
    if (found.c === ids.length) {
      return { pointEvidenceIds: ids };
    }
  }
  return null;
}

function pointEvidencePayload(point: MacroPoint): Record<string, unknown> {
  if (point.series === "UST") {
    return {
      series: point.series,
      sessionDate: point.sessionDate,
      yield2Y: point.yield2Y ?? null,
      yield10Y: point.yield10Y ?? null,
    };
  }
  return { series: point.series, sessionDate: point.sessionDate, close: point.close ?? null };
}

interface LoadSeriesResult {
  ok: boolean;
  cached: boolean;
  points: MacroPoint[];
  reason?: string;
}

async function loadSeries(
  db: CueDatabase,
  run: RunContext,
  series: MacroSeries,
  url: string,
  deps: FeedDeps,
): Promise<LoadSeriesResult> {
  const now = deps.now();
  const todayEt = formatEtYmd(now);
  const cached = findCachedReceipt(db, url, todayEt);
  if (cached !== null) {
    return { ok: true, cached: true, points: [], reason: "CACHED" };
  }

  const fetched = await fetchText(url, deps);
  if (!fetched.ok || fetched.body === undefined) {
    return {
      ok: false,
      cached: false,
      points: [],
      reason: fetched.reason ?? "FETCH_FAILED",
    };
  }
  let parsed: MacroPoint[];
  try {
    parsed = parseMacroCsv(series, fetched.body);
  } catch {
    return { ok: false, cached: false, points: [], reason: "PARSE_ERROR" };
  }

  const from = addCalendarDays(run.sessionDate, -WINDOW_DAYS);
  const points = parsed.filter(
    (p) => p.sessionDate >= from && p.sessionDate <= run.sessionDate,
  );
  const observedAt = now.toISOString();
  const pointEvidenceIds: number[] = [];
  for (const point of points) {
    const id = putEvidence(db, {
      source: series === "UST" ? "USTREASURY" : "CBOE",
      sourceKey: `${series}:${point.sessionDate}`,
      kind: "MACRO_POINT",
      subject: series,
      sessionDate: point.sessionDate,
      availableAt: observedAt,
      observedAt,
      sourceUrl: url,
      payload: pointEvidencePayload(point),
    });
    pointEvidenceIds.push(id);
  }
  putEvidence(db, {
    source: series === "UST" ? "USTREASURY" : "CBOE",
    sourceKey: `receipt:${url}`,
    kind: "MACRO_RECEIPT",
    subject: series,
    sessionDate: todayEt,
    availableAt: observedAt,
    observedAt,
    sourceUrl: url,
    payload: {
      url,
      httpStatus: 200,
      rowCount: points.length,
      fetchedAt: observedAt,
      etDate: todayEt,
      pointEvidenceIds,
    },
  });
  return { ok: true, cached: false, points };
}

async function loadTreasury(
  db: CueDatabase,
  run: RunContext,
  deps: FeedDeps,
): Promise<LoadSeriesResult> {
  const year = Number(run.sessionDate.slice(0, 4));
  const currentUrl = treasuryCsvUrl(year);
  const current = await loadSeries(db, run, "UST", currentUrl, deps);
  if (!current.ok) {
    return current;
  }
  let points = current.points;
  if (current.cached) {
    // Cached path does not hold payloads; check stored UST evidence directly.
    points = loadStoredUstPoints(db, run.sessionDate);
  }
  const completeCount = points.filter(
    (p) => p.yield10Y !== undefined && p.yield2Y !== undefined,
  ).length;
  if (completeCount >= 21) {
    return { ok: true, cached: current.cached, points };
  }
  const priorUrl = treasuryCsvUrl(year - 1);
  const prior = await loadSeries(db, run, "UST", priorUrl, deps);
  if (!prior.ok) {
    return prior;
  }
  const priorPoints = prior.cached ? loadStoredUstPoints(db, run.sessionDate) : prior.points;
  const byDate = new Map<string, MacroPoint>();
  for (const p of [...priorPoints, ...points]) {
    byDate.set(p.sessionDate, p);
  }
  points = [...byDate.values()].sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
  return { ok: true, cached: current.cached && prior.cached, points };
}

function loadStoredUstPoints(db: CueDatabase, sessionDate: string): MacroPoint[] {
  const from = addCalendarDays(sessionDate, -WINDOW_DAYS);
  const rows = db
    .prepare(
      `SELECT payload_json FROM shadow_evidence
       WHERE kind = 'MACRO_POINT' AND subject = 'UST'
         AND session_date >= ? AND session_date <= ?`,
    )
    .all(from, sessionDate) as Array<{ payload_json: string }>;
  const byDate = new Map<string, MacroPoint>();
  for (const row of rows) {
    const p = JSON.parse(row.payload_json) as {
      series?: unknown;
      sessionDate?: unknown;
      yield2Y?: unknown;
      yield10Y?: unknown;
    };
    if (typeof p.sessionDate !== "string") {
      continue;
    }
    byDate.set(p.sessionDate, {
      series: "UST",
      sessionDate: p.sessionDate,
      ...(typeof p.yield2Y === "number" ? { yield2Y: p.yield2Y } : {}),
      ...(typeof p.yield10Y === "number" ? { yield10Y: p.yield10Y } : {}),
    });
  }
  return [...byDate.values()].sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
}

export async function collectUsMacro(
  db: CueDatabase,
  run: RunContext,
  deps: FeedDeps,
): Promise<StageResultLike> {
  const config = getShadowConfig();
  if (!config.macro) {
    return { status: "SKIPPED", reason: "DISABLED" };
  }
  const seriesToFetch: Array<Exclude<MacroSeries, "UST">> = ["VIX", "VIX3M"];
  if (config.volDiagnostics) {
    seriesToFetch.push("VIX9D", "VVIX");
  }

  const failures: string[] = [];
  const cachedSeries: string[] = [];
  let succeeded = 0;
  let total = 0;

  for (const series of seriesToFetch) {
    total += 1;
    const result = await loadSeries(db, run, series, SERIES_URL[series], deps);
    if (!result.ok) {
      failures.push(`${series}:${result.reason ?? "FAILED"}`);
    } else {
      succeeded += 1;
      if (result.cached) {
        cachedSeries.push(series);
      }
    }
  }

  total += 1;
  const ust = await loadTreasury(db, run, deps);
  if (!ust.ok) {
    failures.push(`UST:${ust.reason ?? "FAILED"}`);
  } else {
    succeeded += 1;
    if (ust.cached) {
      cachedSeries.push("UST");
    }
  }

  const details: Record<string, unknown> = {
    failures,
    cachedSeries,
    seriesSucceeded: succeeded,
    seriesTotal: total,
  };
  if (failures.length === 0) {
    return { status: "OK", details };
  }
  const status = succeeded > 0 ? "DEGRADED" : "FAILED";
  cueLogger.warn(`shadow_macro ${status.toLowerCase()} failures=${failures.join(",")}`);
  return { status, reason: failures.join(","), details };
}

