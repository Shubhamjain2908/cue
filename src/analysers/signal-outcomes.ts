/**
 * Shadow signal outcome scoring (Phase 2 PR 15). Deterministic, LLM-free.
 * First eligible computation is immutable for an outcome version.
 */
import type { CueDatabase } from "../db/provider.js";
import { listRunBars, type RunContext, type ShadowBar } from "../db/shadow-queries.js";
import { DEFAULT_SHADOW_BOOK_KEY } from "../strategies/paper-lifecycle.js";
import type { StageResult } from "../agents/shadow-workflow.js";

export const SHADOW_OUTCOME_VERSION = "shadow-outcome-v1";
const HORIZONS = [5, 20] as const;

interface SealedRun {
  id: number;
  sessionDate: string;
  decisionAt: string;
}

interface CandidateRow {
  id: number;
  runId: number;
  sessionDate: string;
  ticker: string;
}

interface ClosedLotRow {
  id: number;
  candidateId: number;
  ticker: string;
  quantity: number;
  entrySession: string;
  entryPrice: number;
  initialStop: number;
  exitSession: string;
  exitPrice: number;
  exitReason: string | null;
}

class RunBarCache {
  private readonly cache = new Map<
    number,
    { bars: Map<string, ShadowBar[]>; qqqDates: string[]; qqqSet: Set<string> }
  >();

  constructor(private readonly db: CueDatabase) {}

  get(runId: number) {
    const hit = this.cache.get(runId);
    if (hit !== undefined) return hit;
    const bars = listRunBars(this.db, runId);
    const qqqDates = (bars.get("QQQ") ?? []).map((b) => b.sessionDate).sort();
    const value = { bars, qqqDates, qqqSet: new Set(qqqDates) };
    this.cache.set(runId, value);
    return value;
  }

  closeAt(runId: number, ticker: string, session: string): number | null {
    const bar = this.get(runId).bars.get(ticker)?.find((b) => b.sessionDate === session);
    return bar !== undefined && Number.isFinite(bar.close) && bar.close > 0 ? bar.close : null;
  }
}

function barAt(
  bars: Map<string, ShadowBar[]>,
  ticker: string,
  session: string,
): ShadowBar | undefined {
  return bars.get(ticker)?.find((b) => b.sessionDate === session);
}

export function scoreShadowOutcomes(
  db: CueDatabase,
  run: RunContext,
  bookKey: string = DEFAULT_SHADOW_BOOK_KEY,
): StageResult {
  if (run.decisionAt === null) {
    return { status: "FAILED", reason: "UNSEALED_RUN" };
  }
  const book = db
    .prepare(`SELECT id FROM shadow_books WHERE book_key = ?`)
    .get(bookKey) as { id: number } | undefined;
  if (book === undefined) {
    return { status: "OK", details: { written: 0 } };
  }

  const sealedRuns = db
    .prepare(
      `SELECT id, session_date AS sessionDate, decision_at AS decisionAt
       FROM shadow_pipeline_runs
       WHERE decision_at IS NOT NULL AND session_date <= ?
       ORDER BY session_date ASC, decision_at ASC, id ASC`,
    )
    .all(run.sessionDate) as SealedRun[];
  if (sealedRuns.length === 0) {
    return { status: "OK", details: { written: 0 } };
  }
  const barCache = new RunBarCache(db);
  const latestRun = sealedRuns[sealedRuns.length - 1]!;
  const latestQqqDates = barCache.get(latestRun.id).qqqDates;
  const latestIndex = new Map(latestQqqDates.map((d, i) => [d, i]));

  const candidates = db
    .prepare(
      `SELECT c.id AS id, c.run_id AS runId, r.session_date AS sessionDate, c.ticker AS ticker
       FROM shadow_candidates c
       JOIN shadow_pipeline_runs r ON r.id = c.run_id
       WHERE r.decision_at IS NOT NULL AND r.session_date <= ?
       ORDER BY c.id ASC`,
    )
    .all(run.sessionDate) as CandidateRow[];

  const insertOutcome = db.prepare(
    `INSERT OR IGNORE INTO shadow_signal_outcomes
       (candidate_id, book_id, evaluated_run_id, outcome_version, horizon, observed_session,
        status, ticker_return, qqq_return, excess_return, realized_r, mfe_r, mae_r, exit_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const byHorizonStatus: Record<string, Record<string, number>> = {
    "0": {},
    "5": {},
    "20": {},
  };
  let written = 0;

  const tx = db.transaction(() => {
    for (const candidate of candidates) {
      const baseIdx = latestIndex.get(candidate.sessionDate);
      if (baseIdx === undefined) {
        // Candidate session is outside the frozen QQQ calendar: cannot judge maturity.
        continue;
      }
      for (const horizon of HORIZONS) {
        const targetIdx = baseIdx + horizon;
        if (targetIdx >= latestQqqDates.length) {
          // Not mature yet: no row before maturity.
          continue;
        }
        const targetSession = latestQqqDates[targetIdx]!;
        // First sealed run whose frozen bars contain the target session.
        let evalRun: SealedRun | null = null;
        for (const candidateRun of sealedRuns) {
          const cache = barCache.get(candidateRun.id);
          if (cache.qqqSet.has(targetSession) && cache.qqqSet.has(candidate.sessionDate)) {
            evalRun = candidateRun;
            break;
          }
        }
        if (evalRun === null) continue;

        const qqq0 = barCache.closeAt(evalRun.id, "QQQ", candidate.sessionDate);
        const qqq1 = barCache.closeAt(evalRun.id, "QQQ", targetSession);
        const ticker0 = barCache.closeAt(evalRun.id, candidate.ticker, candidate.sessionDate);
        const ticker1 = barCache.closeAt(evalRun.id, candidate.ticker, targetSession);

        let status: "SCORED" | "UNPRICED";
        let tickerReturn: number | null = null;
        let qqqReturn: number | null = null;
        let excessReturn: number | null = null;

        if (qqq0 === null || qqq1 === null || ticker0 === null || ticker1 === null) {
          status = "UNPRICED";
        } else {
          status = "SCORED";
          tickerReturn = ticker1 / ticker0 - 1;
          qqqReturn = qqq1 / qqq0 - 1;
          excessReturn = tickerReturn - qqqReturn;
        }

        const info = insertOutcome.run(
          candidate.id,
          book.id,
          run.id,
          SHADOW_OUTCOME_VERSION,
          horizon,
          targetSession,
          status,
          tickerReturn,
          qqqReturn,
          excessReturn,
          null,
          null,
          null,
          null,
        );
        if (info.changes > 0) written += 1;
        const bucket = byHorizonStatus[String(horizon)]!;
        bucket[status] = (bucket[status] ?? 0) + 1;
      }
    }

    // Horizon 0: realized outcomes for closed shadow lots.
    const closedLots = db
      .prepare(
        `SELECT l.id AS id, d.candidate_id AS candidateId, l.ticker AS ticker,
                l.quantity AS quantity, l.entry_session AS entrySession,
                l.entry_price AS entryPrice, l.initial_stop AS initialStop,
                l.exit_session AS exitSession, l.exit_price AS exitPrice,
                l.exit_reason AS exitReason
         FROM shadow_lots l
         JOIN shadow_orders o ON o.id = l.order_id
         JOIN shadow_risk_decisions d ON d.id = o.risk_decision_id
         WHERE l.book_id = ? AND l.status = 'CLOSED'
         ORDER BY l.id ASC`,
      )
      .all(book.id) as ClosedLotRow[];

    for (const lot of closedLots) {
      const fills = db
        .prepare(`SELECT cash_delta_cents AS delta FROM shadow_fills WHERE lot_id = ?`)
        .all(lot.id) as Array<{ delta: number }>;
      const netPnlCents = fills.reduce((sum, f) => sum + f.delta, 0);
      const riskDollars = lot.quantity * (lot.entryPrice - lot.initialStop);
      let realizedR: number | null = null;
      let status: "SCORED" | "INSUFFICIENT" = "INSUFFICIENT";
      if (fills.length > 0 && Number.isFinite(riskDollars) && riskDollars > 0) {
        realizedR = netPnlCents / 100 / riskDollars;
        status = "SCORED";
      }

      let mfeR: number | null = null;
      let maeR: number | null = null;
      // First sealed run whose frozen bars contain the exit session.
      let evalRun: SealedRun | null = null;
      for (const candidateRun of sealedRuns) {
        if (barCache.get(candidateRun.id).qqqSet.has(lot.exitSession)) {
          evalRun = candidateRun;
          break;
        }
      }
      if (evalRun !== null && Number.isFinite(riskDollars) && riskDollars > 0) {
        const { bars } = barCache.get(evalRun.id);
        const entryDay = barAt(bars, lot.ticker, lot.entrySession);
        if (entryDay !== undefined) {
          const sessions = barCache
            .get(evalRun.id)
            .qqqDates.filter((d) => d >= lot.entrySession && d < lot.exitSession);
          let maxPrice = Math.max(lot.entryPrice, lot.exitPrice, entryDay.high);
          let minPrice = Math.min(lot.entryPrice, lot.exitPrice, entryDay.low);
          let missing = false;
          for (const session of sessions) {
            if (session === lot.entrySession) continue;
            const bar = barAt(bars, lot.ticker, session);
            if (bar === undefined) {
              missing = true;
              break;
            }
            maxPrice = Math.max(maxPrice, bar.high);
            minPrice = Math.min(minPrice, bar.low);
          }
          if (!missing) {
            mfeR = (maxPrice - lot.entryPrice) / (lot.entryPrice - lot.initialStop);
            maeR = (minPrice - lot.entryPrice) / (lot.entryPrice - lot.initialStop);
          }
        }
      }

      const info = insertOutcome.run(
        lot.candidateId,
        book.id,
        run.id,
        SHADOW_OUTCOME_VERSION,
        0,
        lot.exitSession,
        status,
        null,
        null,
        null,
        realizedR,
        mfeR,
        maeR,
        lot.exitReason,
      );
      if (info.changes > 0) written += 1;
      byHorizonStatus["0"]![status] = (byHorizonStatus["0"]![status] ?? 0) + 1;
    }
  });
  tx();

  return {
    status: "OK",
    details: {
      written,
      byHorizonStatus,
      controlComparison: "UNAVAILABLE",
    },
  };
}
