/**
 * Public shadow briefing projection (Phase 2 PR 16).
 * Reads persisted rows only; no network, no recomputation, no raw model text.
 */
import type { CueDatabase } from "../db/provider.js";
import { DEFAULT_SHADOW_BOOK_KEY } from "../strategies/paper-lifecycle.js";

export interface PublicShadowRegime {
  label: string;
  coverage: number;
  reasonCodes: string[];
}

export interface PublicShadowCitation {
  label: string;
  url: string;
}

export interface PublicShadowThesisCard {
  status: "OK" | "FAILED" | "ABSTAIN" | "NONE";
  citations: PublicShadowCitation[];
}

export interface PublicShadowCandidate {
  ticker: string;
  sleeve: string;
  state: string;
  rank: number | null;
  score: number | null;
  entryRef: number | null;
  stopRef: number | null;
  targetRef: number | null;
  reasonCode: string;
  thesis: PublicShadowThesisCard;
}

export interface PublicShadowBook {
  status: "OK" | "UNPRICED" | "MISSING";
  heatRatio: number | null;
  grossRatio: number | null;
  decisions: { APPROVE: number; REJECT: number; ABSTAIN: number };
  reasons: Array<{ reason: string; count: number }>;
  sectors: Array<{ sector: string; ratio: number }>;
}

export interface PublicShadowOutcome {
  horizon: 0 | 5 | 20;
  status: string;
  n: number;
  avgTickerReturn: number | null;
  avgQqqReturn: number | null;
  avgExcessReturn: number | null;
  avgRealizedR: number | null;
  avgMfeR: number | null;
  avgMaeR: number | null;
}

export interface PublicShadowStage {
  stage: string;
  status: string;
  ageSeconds: number | null;
}

export interface ShadowBriefingPayload {
  sessionDate: string;
  decisionAt: string;
  runStatus: "READY" | "DEGRADED" | "STALE";
  regime: PublicShadowRegime | null;
  candidates: PublicShadowCandidate[];
  risk: PublicShadowBook | null;
  outcomes: PublicShadowOutcome[];
  health: PublicShadowStage[];
}

const PUBLIC_CITATION_HOSTS = new Set([
  "www.sec.gov",
  "data.sec.gov",
  "cdn.cboe.com",
  "home.treasury.gov",
]);

const RECEIPT_MAX_AGE_MS = 15 * 60 * 1000;

const SHADOW_REVIEW_TABLES = [
  "shadow_candidate_theses",
  "shadow_portfolio_reviews",
  "shadow_signal_outcomes",
  "shadow_alert_deliveries",
];

export function shadowReviewTablesExist(db: CueDatabase): boolean {
  try {
    const rows = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all() as Array<{ name: string }>;
    const names = new Set(rows.map((r) => r.name));
    return SHADOW_REVIEW_TABLES.every((t) => names.has(t));
  } catch {
    return false;
  }
}

function sanitizeCode(value: unknown): string {
  if (typeof value !== "string") return "UNKNOWN";
  const cleaned = value
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return cleaned.length > 0 ? cleaned : "UNKNOWN";
}

function sanitizeReasonCodes(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      const code = sanitizeCode(item);
      if (!seen.has(code)) {
        seen.add(code);
        out.push(code);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function allowedPublicCitation(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && PUBLIC_CITATION_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

function referenceMs(asOf: string): number {
  const direct = Date.parse(asOf);
  if (Number.isFinite(direct) && asOf.includes("T")) {
    return direct;
  }
  const dateOnly = Date.parse(`${asOf}T23:59:59.999Z`);
  return Number.isFinite(dateOnly) ? dateOnly : Date.now();
}

function latestQqqDate(db: CueDatabase): string | null {
  try {
    const row = db
      .prepare(`SELECT MAX(date) AS d FROM daily_prices WHERE ticker = 'QQQ'`)
      .get() as { d: string | null };
    return row.d;
  } catch {
    return null;
  }
}

interface RunRow {
  id: number;
  mode: string;
  sessionDate: string;
  decisionAt: string;
}

interface ReceiptShape {
  sessionDate?: unknown;
  completedAt?: unknown;
  legacyStale?: unknown;
}

function readReceipt(db: CueDatabase): ReceiptShape | null {
  try {
    const row = db
      .prepare(`SELECT value FROM pipeline_state WHERE key = 'shadow:ingest_receipt'`)
      .get() as { value: string } | undefined;
    if (row === undefined) return null;
    const parsed = JSON.parse(row.value) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as ReceiptShape) : null;
  } catch {
    return null;
  }
}

function extractHealth(db: CueDatabase, runId: number, refMs: number): PublicShadowStage[] {
  const rows = db
    .prepare(
      `SELECT stage, status, finished_at AS finishedAt
       FROM shadow_stage_attempts a
       WHERE a.run_id = ?
         AND a.attempt = (
           SELECT MAX(b.attempt) FROM shadow_stage_attempts b
           WHERE b.run_id = a.run_id AND b.stage = a.stage
         )
       ORDER BY a.rowid ASC`,
    )
    .all(runId) as Array<{ stage: string; status: string; finishedAt: string | null }>;
  return rows.map((row) => {
    if (row.finishedAt === null) {
      return { stage: row.stage, status: row.status, ageSeconds: null };
    }
    const ms = Date.parse(row.finishedAt);
    const ageSeconds = Number.isFinite(ms)
      ? Math.max(0, Math.floor((refMs - ms) / 1000))
      : null;
    return { stage: row.stage, status: row.status, ageSeconds };
  });
}

function extractRegime(db: CueDatabase, runId: number): PublicShadowRegime | null {
  const row = db
    .prepare(
      `SELECT state, breadth_coverage AS coverage, reasons_json AS reasonsJson
       FROM shadow_regime_daily WHERE run_id = ?
       ORDER BY policy_version ASC LIMIT 1`,
    )
    .get(runId) as { state: string; coverage: number; reasonsJson: string } | undefined;
  if (row === undefined) return null;
  return {
    label: sanitizeCode(row.state),
    coverage: row.coverage,
    reasonCodes: sanitizeReasonCodes(row.reasonsJson),
  };
}

interface CandidateDbRow {
  id: number;
  ticker: string;
  sleeve: string;
  status: string;
  rank: number | null;
  score: number | null;
  entryRef: number | null;
  stopRef: number | null;
  targetRef: number | null;
  reason: string;
}

function extractCandidates(db: CueDatabase, runId: number): PublicShadowCandidate[] {
  const rows = db
    .prepare(
      `SELECT id, ticker, sleeve, status, rank, score,
              entry_ref AS entryRef, stop_ref AS stopRef, target_ref AS targetRef, reason
       FROM shadow_candidates
       WHERE run_id = ? AND status IN ('ELIGIBLE','WATCH')
       ORDER BY CASE status WHEN 'ELIGIBLE' THEN 0 ELSE 1 END,
                sleeve ASC, rank IS NULL, rank ASC, ticker ASC
       LIMIT 25`,
    )
    .all(runId) as CandidateDbRow[];

  return rows.map((row) => {
    const thesisRow = db
      .prepare(
        `SELECT status FROM shadow_candidate_theses
         WHERE candidate_id = ? AND status = 'OK'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(row.id) as { status: "OK" } | undefined;
    const latestThesis = db
      .prepare(
        `SELECT status FROM shadow_candidate_theses
         WHERE candidate_id = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(row.id) as { status: "OK" | "FAILED" | "ABSTAIN" } | undefined;
    const citations = db
      .prepare(
        `SELECT e.source AS source, e.kind AS kind, e.source_url AS sourceUrl
         FROM shadow_candidate_evidence ce
         JOIN shadow_evidence e ON e.id = ce.evidence_id
         WHERE ce.candidate_id = ?
         ORDER BY e.id ASC`,
      )
      .all(row.id) as Array<{ source: string; kind: string; sourceUrl: string }>;
    const publicCitations: PublicShadowCitation[] = [];
    const seen = new Set<string>();
    for (const c of citations) {
      if (!allowedPublicCitation(c.sourceUrl) || seen.has(c.sourceUrl)) continue;
      seen.add(c.sourceUrl);
      publicCitations.push({
        label: sanitizeCode(`${c.source}_${c.kind}`),
        url: c.sourceUrl,
      });
    }
    return {
      ticker: row.ticker,
      sleeve: row.sleeve,
      state: row.status,
      rank: row.rank,
      score: row.score,
      entryRef: row.entryRef,
      stopRef: row.stopRef,
      targetRef: row.targetRef,
      reasonCode: sanitizeCode(row.reason),
      thesis: {
        status: latestThesis?.status ?? (thesisRow ? "OK" : "NONE"),
        citations: publicCitations,
      },
    };
  });
}

function extractRisk(db: CueDatabase, runId: number): PublicShadowBook | null {
  const book = db
    .prepare(`SELECT id FROM shadow_books WHERE book_key = ?`)
    .get(DEFAULT_SHADOW_BOOK_KEY) as { id: number } | undefined;
  if (book === undefined) return null;

  const mark = db
    .prepare(
      `SELECT m.status AS status, m.equity_cents AS equityCents, m.heat AS heat,
              m.details_json AS detailsJson
       FROM shadow_book_marks m
       JOIN shadow_pipeline_runs r ON r.id = m.run_id
       WHERE m.book_id = ? AND r.session_date <= (
         SELECT session_date FROM shadow_pipeline_runs WHERE id = ?
       )
       ORDER BY r.session_date DESC, r.decision_at DESC, r.id DESC
       LIMIT 1`,
    )
    .get(book.id, runId) as
    | { status: "OK" | "UNPRICED"; equityCents: number | null; heat: number | null; detailsJson: string }
    | undefined;
  if (mark === undefined) {
    return {
      status: "MISSING",
      heatRatio: null,
      grossRatio: null,
      decisions: { APPROVE: 0, REJECT: 0, ABSTAIN: 0 },
      reasons: [],
      sectors: [],
    };
  }

  const decisionRows = db
    .prepare(
      `SELECT d.decision AS decision, d.reason AS reason, d.notional_cents AS notionalCents,
              c.sector AS sector
       FROM shadow_risk_decisions d
       JOIN shadow_candidates c ON c.id = d.candidate_id
       WHERE d.book_id = ? AND c.run_id = ?`,
    )
    .all(book.id, runId) as Array<{
    decision: "APPROVE" | "REJECT" | "ABSTAIN";
    reason: string;
    notionalCents: number;
    sector: string | null;
  }>;

  const decisions = { APPROVE: 0, REJECT: 0, ABSTAIN: 0 };
  const reasonCounts = new Map<string, number>();
  const sectorCents = new Map<string, number>();
  for (const row of decisionRows) {
    decisions[row.decision] = (decisions[row.decision] ?? 0) + 1;
    const reason = sanitizeCode(row.reason);
    reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
    if (row.decision === "APPROVE" && row.sector !== null) {
      sectorCents.set(row.sector, (sectorCents.get(row.sector) ?? 0) + row.notionalCents);
    }
  }

  let grossRatio: number | null = null;
  if (mark.status === "OK" && mark.equityCents !== null && mark.equityCents > 0) {
    try {
      const details = JSON.parse(mark.detailsJson) as { grossCents?: unknown };
      if (typeof details.grossCents === "number") {
        grossRatio = details.grossCents / mark.equityCents;
      }
    } catch {
      grossRatio = null;
    }
  }
  const sectors =
    mark.status === "OK" && mark.equityCents !== null && mark.equityCents > 0
      ? [...sectorCents.entries()]
          .map(([sector, cents]) => ({ sector, ratio: cents / mark.equityCents! }))
          .sort((a, b) => b.ratio - a.ratio)
      : [];

  return {
    status: mark.status,
    heatRatio: mark.status === "OK" ? mark.heat : null,
    grossRatio,
    decisions,
    reasons: [...reasonCounts.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
      .slice(0, 10),
    sectors,
  };
}

function extractOutcomes(db: CueDatabase, bookId: number | null): PublicShadowOutcome[] {
  if (bookId === null) return [];
  const rows = db
    .prepare(
      `SELECT horizon,
              status,
              COUNT(*) AS n,
              AVG(ticker_return) AS avgTickerReturn,
              AVG(qqq_return) AS avgQqqReturn,
              AVG(excess_return) AS avgExcessReturn,
              AVG(realized_r) AS avgRealizedR,
              AVG(mfe_r) AS avgMfeR,
              AVG(mae_r) AS avgMaeR
       FROM shadow_signal_outcomes
       WHERE book_id = ?
       GROUP BY horizon, status
       ORDER BY horizon ASC, status ASC`,
    )
    .all(bookId) as Array<{
    horizon: 0 | 5 | 20;
    status: string;
    n: number;
    avgTickerReturn: number | null;
    avgQqqReturn: number | null;
    avgExcessReturn: number | null;
    avgRealizedR: number | null;
    avgMfeR: number | null;
    avgMaeR: number | null;
  }>;
  return rows.map((row) => ({
    horizon: row.horizon,
    status: sanitizeCode(row.status),
    n: row.n,
    avgTickerReturn: row.avgTickerReturn,
    avgQqqReturn: row.avgQqqReturn,
    avgExcessReturn: row.avgExcessReturn,
    avgRealizedR: row.avgRealizedR,
    avgMfeR: row.avgMfeR,
    avgMaeR: row.avgMaeR,
  }));
}

export function extractShadowBriefing(
  db: CueDatabase,
  asOf: string,
): ShadowBriefingPayload | null {
  if (!shadowReviewTablesExist(db)) return null;
  const latestQqq = latestQqqDate(db);
  if (latestQqq === null) return null;

  const run = db
    .prepare(
      `SELECT id, mode, session_date AS sessionDate, decision_at AS decisionAt
       FROM shadow_pipeline_runs
       WHERE decision_at IS NOT NULL AND session_date <= ?
       ORDER BY session_date DESC, decision_at DESC, id DESC
       LIMIT 1`,
    )
    .get(latestQqq) as RunRow | undefined;
  if (run === undefined) return null;

  const refMs = referenceMs(asOf);
  const health = extractHealth(db, run.id, refMs);
  const hasFailedStage = health.some((s) => s.status === "FAILED");

  let stale = run.sessionDate < latestQqq;
  const receipt = readReceipt(db);
  if (!stale && receipt !== null) {
    if (receipt.sessionDate !== run.sessionDate || receipt.legacyStale === true) {
      stale = true;
    } else if (typeof receipt.completedAt === "string") {
      const completedMs = Date.parse(receipt.completedAt);
      if (
        !Number.isFinite(completedMs) ||
        refMs - completedMs > RECEIPT_MAX_AGE_MS ||
        completedMs > refMs + RECEIPT_MAX_AGE_MS
      ) {
        stale = true;
      }
    }
  }
  const runStatus: ShadowBriefingPayload["runStatus"] = stale
    ? "STALE"
    : hasFailedStage
      ? "DEGRADED"
      : "READY";

  const book = db
    .prepare(`SELECT id FROM shadow_books WHERE book_key = ?`)
    .get(DEFAULT_SHADOW_BOOK_KEY) as { id: number } | undefined;

  return {
    sessionDate: run.sessionDate,
    decisionAt: run.decisionAt,
    runStatus,
    regime: extractRegime(db, run.id),
    candidates: extractCandidates(db, run.id),
    risk: extractRisk(db, run.id),
    outcomes: extractOutcomes(db, book?.id ?? null),
    health,
  };
}

function fmtPct(value: number | null): string {
  return value === null || !Number.isFinite(value) ? "n/a" : `${(value * 100).toFixed(2)}%`;
}

function fmtRatio(value: number | null): string {
  return value === null || !Number.isFinite(value) ? "n/a" : value.toFixed(4);
}

function fmtNum(value: number | null): string {
  return value === null || !Number.isFinite(value) ? "n/a" : value.toFixed(2);
}

/** Concise plaintext research digest (<= 3500 chars, no recommendation verbs). */
export function formatShadowDigest(payload: ShadowBriefingPayload): string {
  const lines: string[] = [
    `SHADOW RESEARCH (paper only, not live trades)`,
    `Session ${payload.sessionDate} | status ${payload.runStatus}`,
  ];
  if (payload.regime !== null) {
    lines.push(
      `Regime ${payload.regime.label} | coverage ${payload.regime.coverage.toFixed(2)}` +
        (payload.regime.reasonCodes.length > 0
          ? ` | ${payload.regime.reasonCodes.slice(0, 5).join(",")}`
          : ""),
    );
  } else {
    lines.push("Regime not available");
  }
  if (payload.candidates.length === 0) {
    lines.push("Candidates: none");
  } else {
    lines.push("Candidates:");
    for (const c of payload.candidates.slice(0, 10)) {
      const rank = c.rank === null ? "-" : String(c.rank);
      const score = c.score === null ? "-" : c.score.toFixed(2);
      lines.push(
        `- ${c.ticker} ${c.sleeve} ${c.state} rank ${rank} score ${score} ` +
          `ref ${fmtNum(c.entryRef)}/${fmtNum(c.stopRef)}/${fmtNum(c.targetRef)}`,
      );
    }
  }
  if (payload.risk !== null) {
    lines.push(
      `Risk book ${payload.risk.status} | heat ${fmtRatio(payload.risk.heatRatio)} ` +
        `| gross ${fmtRatio(payload.risk.grossRatio)} | A=${payload.risk.decisions.APPROVE} ` +
        `R=${payload.risk.decisions.REJECT} B=${payload.risk.decisions.ABSTAIN}`,
    );
    if (payload.risk.sectors.length > 0) {
      lines.push(
        `Sector ratios: ${payload.risk.sectors
          .slice(0, 6)
          .map((s) => `${s.sector} ${fmtRatio(s.ratio)}`)
          .join(", ")}`,
      );
    }
  }
  if (payload.outcomes.length > 0) {
    lines.push("Outcomes:");
    for (const o of payload.outcomes) {
      lines.push(
        `- H${o.horizon} ${o.status} n=${o.n} ticker=${fmtPct(o.avgTickerReturn)} ` +
          `qqq=${fmtPct(o.avgQqqReturn)} excess=${fmtPct(o.avgExcessReturn)} ` +
          `R=${fmtNum(o.avgRealizedR)} MFE=${fmtNum(o.avgMfeR)} MAE=${fmtNum(o.avgMaeR)}`,
      );
    }
  }
  if (payload.health.length > 0) {
    lines.push(
      `Stages: ${payload.health
        .slice(0, 12)
        .map((s) => `${s.stage}=${s.status}${s.ageSeconds === null ? "" : `(${s.ageSeconds}s)`}`)
        .join(" ")}`,
    );
  }
  lines.push("Research data only. Not a recommendation.");
  let text = lines.join("\n");
  if (text.length > 3500) {
    text = text.slice(0, 3490).trimEnd();
  }
  return text;
}
