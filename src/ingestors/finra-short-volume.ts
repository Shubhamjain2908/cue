/**
 * FINRA daily consolidated short-sale volume collector (Phase 2 PR 12).
 * Provider scope is reported off-exchange short-sale activity, not short interest.
 */
import { getShadowConfig } from "../config/index.js";
import {
  putEvidence,
  putFeedReceipt,
  type RunContext,
} from "../db/shadow-queries.js";
import type { CueDatabase } from "../db/provider.js";
import { isValidIsoDate } from "../shared/date-utils.js";
import type { FeedDeps } from "./shadow-http.js";

export interface FinraStageResult {
  status: "OK" | "NOOP" | "STALE" | "DEGRADED" | "SKIPPED" | "FAILED";
  reason?: string;
  details?: Record<string, unknown>;
}

export interface FinraRow {
  sessionDate: string;
  ticker: string;
  shortVolume: number;
  shortExemptVolume: number;
  totalVolume: number;
  market: string;
}

const FINRA_BASE = "https://cdn.finra.org/equity/regsho/daily";
const FINRA_TIMEOUT_MS = 10_000;
const FINRA_MAX_BYTES = 3 * 1024 * 1024;
const EXPECTED_HEADER = "Date|Symbol|ShortVolume|ShortExemptVolume|TotalVolume|Market";

export function finraDailyUrl(sessionDate: string): string {
  const compact = sessionDate.replace(/-/g, "");
  return `${FINRA_BASE}/CNMSshvol${compact}.txt`;
}

function parseCompactDate(raw: string): string {
  const m = raw.trim().match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m === null) {
    throw new Error(`FINRA: invalid compact date ${JSON.stringify(raw)}`);
  }
  const iso = `${m[1]!}-${m[2]!}-${m[3]!}`;
  if (!isValidIsoDate(iso)) {
    throw new Error(`FINRA: invalid calendar date ${JSON.stringify(raw)}`);
  }
  return iso;
}

function parseVolume(raw: string, field: string): number {
  const trimmed = raw.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error(`FINRA: invalid numeric ${field} ${JSON.stringify(raw)}`);
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`FINRA: invalid numeric ${field} ${JSON.stringify(raw)}`);
  }
  return n;
}

/**
 * Parse one consolidated FINRA short-volume file.
 * Fails on bad header, malformed rows, conflicting duplicates or a bad trailer count.
 */
export function parseFinraDaily(body: string, expectedDate: string): FinraRow[] {
  if (!isValidIsoDate(expectedDate)) {
    throw new Error("FINRA: invalid expectedDate");
  }
  const text = body.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (/^\s*</.test(text)) {
    throw new Error("FINRA: HTML response, not text");
  }
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    throw new Error("FINRA: empty body");
  }
  if (lines[0] !== EXPECTED_HEADER) {
    throw new Error(`FINRA: unexpected header ${JSON.stringify(lines[0])}`);
  }

  let dataLines = lines.slice(1);
  let trailerCount: number | null = null;
  if (dataLines.length > 0) {
    const last = dataLines[dataLines.length - 1]!;
    if (!last.includes("|") && /^\d+$/.test(last)) {
      trailerCount = Number(last);
      dataLines = dataLines.slice(0, -1);
    }
  }

  const bySymbol = new Map<string, FinraRow>();
  for (const line of dataLines) {
    const cols = line.split("|");
    if (cols.length !== 6) {
      throw new Error(`FINRA: row has ${String(cols.length)} columns, expected 6`);
    }
    const rowDate = parseCompactDate(cols[0]!);
    if (rowDate !== expectedDate) {
      throw new Error(`FINRA: row date ${rowDate} does not match ${expectedDate}`);
    }
    const ticker = cols[1]!.trim().toUpperCase();
    if (ticker.length === 0) {
      throw new Error("FINRA: empty symbol");
    }
    const shortVolume = parseVolume(cols[2]!, "ShortVolume");
    const shortExemptVolume = parseVolume(cols[3]!, "ShortExemptVolume");
    const totalVolume = parseVolume(cols[4]!, "TotalVolume");
    const market = cols[5]!.trim();
    if (!(totalVolume > 0)) {
      throw new Error(`FINRA: total volume must be positive for ${ticker}`);
    }
    if (shortVolume > totalVolume || shortExemptVolume > totalVolume) {
      throw new Error(`FINRA: short volume exceeds total for ${ticker}`);
    }
    const row: FinraRow = {
      sessionDate: rowDate,
      ticker,
      shortVolume,
      shortExemptVolume,
      totalVolume,
      market,
    };
    const existing = bySymbol.get(ticker);
    if (existing !== undefined) {
      const same =
        existing.shortVolume === shortVolume &&
        existing.shortExemptVolume === shortExemptVolume &&
        existing.totalVolume === totalVolume &&
        existing.market === market;
      if (!same) {
        throw new Error(`FINRA: conflicting duplicate symbol row ${ticker}`);
      }
      continue;
    }
    bySymbol.set(ticker, row);
  }

  const rows = [...bySymbol.values()].sort((a, b) => a.ticker.localeCompare(b.ticker));
  if (trailerCount !== null && trailerCount !== rows.length) {
    throw new Error(
      `FINRA: trailer count ${String(trailerCount)} does not match ${String(rows.length)} records`,
    );
  }
  return rows;
}

function isFinraSessionFetched(db: CueDatabase, sessionDate: string): boolean {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS c FROM shadow_evidence
       WHERE kind = 'FINRA_SHORT' AND session_date = ?`,
    )
    .get(sessionDate) as { c: number };
  return row.c > 0;
}

function finraNotPublished(db: CueDatabase, sessionDate: string): boolean {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS c FROM shadow_feed_receipts
       WHERE source = 'FINRA' AND request_key = ? AND status = 'NOT_PUBLISHED'`,
    )
    .get(finraDailyUrl(sessionDate)) as { c: number };
  return row.c > 0;
}

export async function collectFinra(
  db: CueDatabase,
  run: RunContext,
  deps: FeedDeps,
): Promise<FinraStageResult> {
  const config = getShadowConfig();
  const observedAt = deps.now().toISOString();
  if (!config.finra) {
    return { status: "SKIPPED", reason: "DISABLED" };
  }
  if (run.universeSnapshotId === null) {
    return { status: "FAILED", reason: "NO_UNIVERSE_SNAPSHOT" };
  }
  const memberRows = db
    .prepare(
      `SELECT ticker FROM shadow_universe_membership
       WHERE snapshot_id = ? ORDER BY ticker ASC`,
    )
    .all(run.universeSnapshotId) as Array<{ ticker: string }>;
  const allowedTickers = new Set(memberRows.map((m) => m.ticker.toUpperCase()));
  allowedTickers.add("QQQ");
  if (allowedTickers.size === 0) {
    return { status: "SKIPPED", reason: "EMPTY_UNIVERSE" };
  }
  const qqqSessions = (
    db
      .prepare(
        `SELECT session_date FROM shadow_run_bars
         WHERE run_id = ? AND ticker = 'QQQ' AND session_date <= ?
         ORDER BY session_date DESC`,
      )
      .all(run.id, run.sessionDate) as Array<{ session_date: string }>
  ).map((r) => r.session_date);
  if (qqqSessions.length === 0) {
    return { status: "SKIPPED", reason: "NO_QQQ_SESSIONS" };
  }

  // Newest QQQ session plus up to two older dates that have no stored evidence yet.
  const targets: string[] = [];
  const newest = qqqSessions[0]!;
  // Newest session is always considered; cached evidence makes the fetch a no-op.
  targets.push(newest);
  for (const session of qqqSessions.slice(1)) {
    if (targets.length >= 3) {
      break;
    }
    if (!isFinraSessionFetched(db, session)) {
      targets.push(session);
    }
  }

  let fetchedCount = 0;
  let cachedCount = 0;
  let notPublishedCount = 0;
  let failures = 0;
  const failureReasons: string[] = [];

  for (const sessionDate of targets) {
    const url = finraDailyUrl(sessionDate);
    if (isFinraSessionFetched(db, sessionDate)) {
      cachedCount += 1;
      putFeedReceipt(db, {
        runId: run.id,
        source: "FINRA",
        requestKey: url,
        status: "CACHED",
        observedAt,
        details: { sessionDate },
      });
      continue;
    }
    if (finraNotPublished(db, sessionDate)) {
      notPublishedCount += 1;
      putFeedReceipt(db, {
        runId: run.id,
        source: "FINRA",
        requestKey: url,
        status: "NOT_PUBLISHED",
        observedAt,
        reason: "HTTP_404_CACHED",
        details: { sessionDate },
      });
      continue;
    }
    let res: { status: number; body: string; headers: Record<string, string> };
    try {
      res = await deps.get(url, {
        headers: { Accept: "text/plain" },
        timeoutMs: FINRA_TIMEOUT_MS,
        maxBytes: FINRA_MAX_BYTES,
      });
    } catch {
      failures += 1;
      failureReasons.push(`${sessionDate}:NETWORK`);
      putFeedReceipt(db, {
        runId: run.id,
        source: "FINRA",
        requestKey: url,
        status: "FAILED",
        observedAt,
        reason: "NETWORK",
        details: { sessionDate },
      });
      continue;
    }
    if (res.status === 404) {
      notPublishedCount += 1;
      putFeedReceipt(db, {
        runId: run.id,
        source: "FINRA",
        requestKey: url,
        status: "NOT_PUBLISHED",
        observedAt,
        httpStatus: 404,
        reason: "HTTP_404",
        details: { sessionDate },
      });
      continue;
    }
    if (res.status !== 200) {
      failures += 1;
      failureReasons.push(`${sessionDate}:HTTP_${String(res.status)}`);
      putFeedReceipt(db, {
        runId: run.id,
        source: "FINRA",
        requestKey: url,
        status: "FAILED",
        observedAt,
        httpStatus: res.status,
        reason: `HTTP_${String(res.status)}`,
        details: { sessionDate },
      });
      continue;
    }
    if (Buffer.byteLength(res.body, "utf8") > FINRA_MAX_BYTES) {
      failures += 1;
      failureReasons.push(`${sessionDate}:BODY_TOO_LARGE`);
      putFeedReceipt(db, {
        runId: run.id,
        source: "FINRA",
        requestKey: url,
        status: "FAILED",
        observedAt,
        httpStatus: 200,
        reason: "BODY_TOO_LARGE",
        details: { sessionDate },
      });
      continue;
    }
    let rows: FinraRow[];
    try {
      rows = parseFinraDaily(res.body, sessionDate);
    } catch {
      failures += 1;
      failureReasons.push(`${sessionDate}:PARSE_ERROR`);
      putFeedReceipt(db, {
        runId: run.id,
        source: "FINRA",
        requestKey: url,
        status: "FAILED",
        observedAt,
        httpStatus: 200,
        reason: "PARSE_ERROR",
        details: { sessionDate },
      });
      continue;
    }
    const selected = rows.filter((row) => allowedTickers.has(row.ticker));
    for (const row of selected) {
      putEvidence(db, {
        source: "FINRA",
        sourceKey: `${sessionDate}:${row.ticker}`,
        kind: "FINRA_SHORT",
        subject: row.ticker,
        sessionDate,
        availableAt: observedAt,
        observedAt,
        sourceUrl: url,
        payload: {
          sessionDate,
          ticker: row.ticker,
          shortVolume: row.shortVolume,
          shortExemptVolume: row.shortExemptVolume,
          totalVolume: row.totalVolume,
          market: row.market,
        },
      });
    }
    fetchedCount += 1;
    putFeedReceipt(db, {
      runId: run.id,
      source: "FINRA",
      requestKey: url,
      status: "OK",
      observedAt,
      httpStatus: 200,
      details: { sessionDate, rows: selected.length },
    });
  }

  const details = {
    targets,
    fetched: fetchedCount,
    cached: cachedCount,
    notPublished: notPublishedCount,
    failures,
  };
  if (failures > 0 && fetchedCount === 0 && cachedCount === 0 && notPublishedCount === 0) {
    return { status: "FAILED", reason: failureReasons.join(","), details };
  }
  if (failures > 0) {
    return { status: "DEGRADED", reason: failureReasons.join(","), details };
  }
  return { status: "OK", details };
}
