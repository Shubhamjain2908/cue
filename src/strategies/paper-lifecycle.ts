/**
 * Deterministic shadow paper book lifecycle (Phase 2 PR 14).
 * paper-mark settles fills/stops and writes book marks; paper-allocate sizes and
 * persists risk decisions and pending orders. One book per policy version.
 */
import { getShadowConfig } from "../config/index.js";
import { REGIME_POLICY_VERSION, type RegimeResult, type RegimeState } from "../analysers/regime.js";
import { computeTrailingStop } from "../analysers/ranker.js";
import type { CueDatabase } from "../db/provider.js";
import {
  canonicalJson,
  listRunBars,
  type RunContext,
  type ShadowBar,
} from "../db/shadow-queries.js";
import { atr } from "../enrichers/indicators.js";
import type { StageResult } from "../agents/shadow-workflow.js";
import { etSessionOpenUtc } from "./earnings-catalyst.js";
import {
  allocateCandidate,
  SHADOW_RISK_V1,
  sizePosition,
  type PersistedCandidate,
} from "./risk-allocator.js";

export const DEFAULT_SHADOW_BOOK_KEY = "shadow-us-v1";
export const BUY_SLIPPAGE = 1.001;
export const SELL_SLIPPAGE = 0.999;
export const MAX_HOLD_QQQ_SESSIONS = 40;
export const MAX_ENTRY_OPEN_TRIES = 3;
export const MAX_ENTRY_RISK_DISTANCE = 0.15;

const SLEEVE_PRIORITY = ["MOMENTUM_MF", "QUALITY_GARP", "EARNINGS_CATALYST"] as const;

interface BookRow {
  id: number;
  book_key: string;
  policy_version: string;
  initial_cash_cents: number;
  last_run_id: number | null;
}

interface LotRow {
  id: number;
  order_id: number;
  book_id: number;
  ticker: string;
  sector: string;
  status: "OPEN" | "CLOSED";
  quantity: number;
  entry_session: string;
  entry_price: number;
  initial_stop: number;
  trailing_stop: number;
  peak_close: number;
  last_evaluated_session: string | null;
  exit_decision_session: string | null;
  exit_known_at: string | null;
  exit_reason: string | null;
  exit_session: string | null;
  exit_price: number | null;
}

interface OrderRow {
  id: number;
  risk_decision_id: number;
  book_id: number;
  ticker: string;
  sector: string;
  eligible_after: string;
  event_key: string | null;
  status: "PENDING" | "FILLED" | "CANCELLED" | "EXPIRED";
  quantity: number;
  stop_ref: number;
  reserved_cash_cents: number;
  reserved_risk_cents: number;
  reason: string | null;
}

interface RunLite {
  id: number;
  sessionDate: string;
  decisionAt: string | null;
}

function loadBook(db: CueDatabase, bookKey: string): BookRow | undefined {
  return db
    .prepare(
      `SELECT id, book_key, policy_version, initial_cash_cents, last_run_id
       FROM shadow_books WHERE book_key = ?`,
    )
    .get(bookKey) as BookRow | undefined;
}

function ensureBook(db: CueDatabase, bookKey: string): BookRow | null {
  const existing = loadBook(db, bookKey);
  if (existing !== undefined) {
    return existing.policy_version === SHADOW_RISK_V1.version ? existing : null;
  }
  const config = getShadowConfig();
  const cents = Math.round(config.initialCashUsd * 100);
  if (!Number.isFinite(cents) || cents <= 0 || cents > 10_000_000_000) {
    return null;
  }
  const info = db
    .prepare(
      `INSERT INTO shadow_books (book_key, policy_version, initial_cash_cents, last_run_id)
       VALUES (?, ?, ?, NULL)`,
    )
    .run(bookKey, SHADOW_RISK_V1.version, cents);
  return {
    id: Number(info.lastInsertRowid),
    book_key: bookKey,
    policy_version: SHADOW_RISK_V1.version,
    initial_cash_cents: cents,
    last_run_id: null,
  };
}

function getRunLite(db: CueDatabase, runId: number): RunLite | null {
  const row = db
    .prepare(`SELECT id, session_date, decision_at FROM shadow_pipeline_runs WHERE id = ?`)
    .get(runId) as { id: number; session_date: string; decision_at: string | null } | undefined;
  if (row === undefined) {
    return null;
  }
  return { id: row.id, sessionDate: row.session_date, decisionAt: row.decision_at };
}

function compareRunChrono(a: RunLite, b: RunLite): number {
  if (a.sessionDate !== b.sessionDate) {
    return a.sessionDate < b.sessionDate ? -1 : 1;
  }
  const ac = a.decisionAt ?? "";
  const bc = b.decisionAt ?? "";
  if (ac !== bc) {
    return ac < bc ? -1 : 1;
  }
  return a.id - b.id;
}

function loadLedgerCash(db: CueDatabase, book: BookRow): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(f.cash_delta_cents), 0) AS delta
       FROM shadow_fills f JOIN shadow_lots l ON l.id = f.lot_id
       WHERE l.book_id = ?`,
    )
    .get(book.id) as { delta: number };
  return book.initial_cash_cents + row.delta;
}

function buildBarLookup(barsByTicker: ReadonlyMap<string, readonly ShadowBar[]>): {
  byTickerDate: Map<string, Map<string, ShadowBar>>;
  qqqDates: string[];
} {
  const byTickerDate = new Map<string, Map<string, ShadowBar>>();
  for (const [ticker, bars] of barsByTicker) {
    const map = new Map<string, ShadowBar>();
    for (const bar of bars) {
      map.set(bar.sessionDate, bar);
    }
    byTickerDate.set(ticker, map);
  }
  const qqqBars = barsByTicker.get("QQQ") ?? [];
  const qqqDates = qqqBars.map((b) => b.sessionDate).sort();
  return { byTickerDate, qqqDates };
}

function barAt(
  lookup: Map<string, Map<string, ShadowBar>>,
  ticker: string,
  sessionDate: string,
): ShadowBar | undefined {
  return lookup.get(ticker)?.get(sessionDate);
}

function cancelOrder(
  db: CueDatabase,
  orderId: number,
  reason: string,
  status: "CANCELLED" | "EXPIRED" = "CANCELLED",
): void {
  db.prepare(
    `UPDATE shadow_orders
     SET status = ?, reserved_cash_cents = 0, reserved_risk_cents = 0, reason = ?
     WHERE id = ? AND status = 'PENDING'`,
  ).run(status, reason, orderId);
}

function decideExit(
  db: CueDatabase,
  lotId: number,
  session: string,
  knownAt: string,
  reason: "TRAILING_STOP" | "MAX_HOLD",
): void {
  db.prepare(
    `UPDATE shadow_lots
     SET exit_decision_session = ?, exit_known_at = ?, exit_reason = ?,
         last_evaluated_session = ?
     WHERE id = ? AND status = 'OPEN' AND exit_decision_session IS NULL`,
  ).run(session, knownAt, reason, session, lotId);
}

/**
 * Settle pending entries/exits on newly captured sessions and write the run's book mark.
 * Returns FAILED on chronological regression or invalid book; retries of the same run
 * return the existing mark without applying fills again.
 */
export function settleAndMarkShadowBook(
  db: CueDatabase,
  run: RunContext,
  bookKey: string = DEFAULT_SHADOW_BOOK_KEY,
): StageResult {
  if (run.decisionAt === null) {
    return { status: "FAILED", reason: "UNSEALED_RUN" };
  }
  const book = ensureBook(db, bookKey);
  if (book === null) {
    return { status: "FAILED", reason: "BOOK_POLICY_MISMATCH" };
  }
  const existingMark = db
    .prepare(`SELECT status FROM shadow_book_marks WHERE book_id = ? AND run_id = ?`)
    .get(book.id, run.id) as { status: string } | undefined;
  if (existingMark !== undefined) {
    return {
      status: "OK",
      details: { retried: true, markStatus: existingMark.status },
    };
  }

  const current: RunLite = {
    id: run.id,
    sessionDate: run.sessionDate,
    decisionAt: run.decisionAt,
  };
  let lastRun: RunLite | null = null;
  if (book.last_run_id !== null) {
    if (book.last_run_id === run.id) {
      return { status: "FAILED", reason: "CHECKPOINT_WITHOUT_MARK" };
    }
    lastRun = getRunLite(db, book.last_run_id);
    if (lastRun === null) {
      return { status: "FAILED", reason: "CHECKPOINT_RUN_MISSING" };
    }
    if (compareRunChrono(current, lastRun) <= 0) {
      return { status: "FAILED", reason: "CHRONOLOGICAL_REGRESSION" };
    }
  }

  const barsByTicker = listRunBars(db, run.id);
  const { byTickerDate, qqqDates } = buildBarLookup(barsByTicker);
  const sessionsToProcess =
    lastRun === null
      ? []
      : qqqDates.filter((d) => d > lastRun.sessionDate && d <= run.sessionDate);

  let outcome: { status: "OK"; details: Record<string, unknown> } | { status: "FAILED"; reason: string };
  try {
    const tx = db.transaction((): { status: "OK"; details: Record<string, unknown> } => {
      let cashCents = loadLedgerCash(db, book);
      let entriesFilled = 0;
      let exitsFilled = 0;
      let ordersExpired = 0;
      let ordersCancelled = 0;
      let exitDecisions = 0;

      for (const session of sessionsToProcess) {
        const sessionOpen = etSessionOpenUtc(session).getTime();

        // 1. Exits first.
        const pendingExits = db
          .prepare(
            `SELECT * FROM shadow_lots
             WHERE book_id = ? AND status = 'OPEN'
               AND exit_decision_session IS NOT NULL AND exit_session IS NULL
             ORDER BY id ASC`,
          )
          .all(book.id) as LotRow[];
        for (const lot of pendingExits) {
          if (lot.exit_known_at === null) {
            continue;
          }
          if (sessionOpen <= Date.parse(lot.exit_known_at)) {
            continue;
          }
          const bar = barAt(byTickerDate, lot.ticker, session);
          if (bar === undefined || !(bar.open > 0)) {
            // Missing exit quote: leave an unpriced pending exit.
            continue;
          }
          const fillPrice = bar.open * SELL_SLIPPAGE;
          const proceeds = Math.floor(100 * fillPrice * lot.quantity);
          if (!(proceeds > 0)) {
            continue;
          }
          db.prepare(
            `INSERT INTO shadow_fills
               (lot_id, applied_run_id, session_date, side, price, quantity, cash_delta_cents)
             VALUES (?, ?, ?, 'SELL', ?, ?, ?)`,
          ).run(lot.id, run.id, session, fillPrice, lot.quantity, proceeds);
          db.prepare(
            `UPDATE shadow_lots
             SET status = 'CLOSED', exit_session = ?, exit_price = ?
             WHERE id = ? AND status = 'OPEN' AND exit_session IS NULL`,
          ).run(session, fillPrice, lot.id);
          cashCents += proceeds;
          exitsFilled += 1;
        }

        // 2. Pending entries.
        const pendingOrders = db
          .prepare(
            `SELECT * FROM shadow_orders WHERE book_id = ? AND status = 'PENDING' ORDER BY id ASC`,
          )
          .all(book.id) as OrderRow[];
        for (const order of pendingOrders) {
          const approvedMs = Date.parse(order.eligible_after);
          if (sessionOpen <= approvedMs) {
            continue;
          }
          const eligibleCount = qqqDates.filter(
            (d) => d <= session && etSessionOpenUtc(d).getTime() > approvedMs,
          ).length;
          const bar = barAt(byTickerDate, order.ticker, session);
          if (bar === undefined || !(bar.open > 0)) {
            if (eligibleCount >= MAX_ENTRY_OPEN_TRIES) {
              cancelOrder(db, order.id, "EXPIRED_NO_QUOTE", "EXPIRED");
              ordersExpired += 1;
            }
            continue;
          }
          const fillPrice = bar.open * BUY_SLIPPAGE;

          const decision = db
            .prepare(`SELECT checks_json FROM shadow_risk_decisions WHERE id = ?`)
            .get(order.risk_decision_id) as { checks_json: string } | undefined;
          let scale: number | null = null;
          if (decision !== undefined) {
            try {
              const checks = JSON.parse(decision.checks_json) as { scale?: unknown };
              if (checks.scale === 0.5 || checks.scale === 1) {
                scale = checks.scale;
              }
            } catch {
              scale = null;
            }
          }
          if (scale === null || !(fillPrice > order.stop_ref)) {
            cancelOrder(db, order.id, "CANCELLED_GAP_INVALID");
            ordersCancelled += 1;
            continue;
          }
          const riskDistance = (fillPrice - order.stop_ref) / fillPrice;
          if (!(riskDistance > 0) || riskDistance > MAX_ENTRY_RISK_DISTANCE) {
            cancelOrder(db, order.id, "CANCELLED_GAP_INVALID");
            ordersCancelled += 1;
            continue;
          }

          // Open-time marks for other live names, plus reservations of other pending orders.
          const openLots = db
            .prepare(`SELECT * FROM shadow_lots WHERE book_id = ? AND status = 'OPEN' ORDER BY id ASC`)
            .all(book.id) as LotRow[];
          let openNotionalCents = 0;
          let openHeatCents = 0;
          let missingOpen = false;
          for (const lot of openLots) {
            const openBar = barAt(byTickerDate, lot.ticker, session);
            if (openBar === undefined || !(openBar.open > 0)) {
              missingOpen = true;
              break;
            }
            openNotionalCents += Math.floor(100 * lot.quantity * openBar.open);
            openHeatCents += Math.ceil(
              100 * lot.quantity * Math.max(openBar.open - lot.trailing_stop, 0),
            );
          }
          if (missingOpen) {
            cancelOrder(db, order.id, "CANCELLED_GAP_MISSING");
            ordersCancelled += 1;
            continue;
          }
          const otherPending = db
            .prepare(
              `SELECT reserved_cash_cents, reserved_risk_cents FROM shadow_orders
               WHERE book_id = ? AND status = 'PENDING' AND id != ?`,
            )
            .all(book.id, order.id) as Array<{
            reserved_cash_cents: number;
            reserved_risk_cents: number;
          }>;
          let otherPendingCash = 0;
          let otherPendingRisk = 0;
          for (const row of otherPending) {
            otherPendingCash += row.reserved_cash_cents;
            otherPendingRisk += row.reserved_risk_cents;
          }
          const equityCents = cashCents + openNotionalCents;
          if (equityCents <= 0) {
            cancelOrder(db, order.id, "CANCELLED_INSUFFICIENT_CASH");
            ordersCancelled += 1;
            continue;
          }
          const freeCash = cashCents - otherPendingCash;
          const sized = sizePosition({
            policy: SHADOW_RISK_V1,
            equityCents,
            freeCashCents: freeCash,
            grossCents: openNotionalCents + otherPendingCash,
            heatCents: openHeatCents + otherPendingRisk,
            price: fillPrice,
            stopRef: order.stop_ref,
            scale,
            maxQuantity: order.quantity,
          });
          if (!sized.ok) {
            cancelOrder(db, order.id, `CANCELLED_${sized.reason}`);
            ordersCancelled += 1;
            continue;
          }
          const quantity = sized.quantity;
          const costCents = Math.ceil(100 * fillPrice * quantity);
          if (costCents > freeCash) {
            cancelOrder(db, order.id, "CANCELLED_INSUFFICIENT_CASH");
            ordersCancelled += 1;
            continue;
          }
          db.prepare(
            `UPDATE shadow_orders
             SET status = 'FILLED', quantity = ?, reserved_cash_cents = 0,
                 reserved_risk_cents = 0, reason = NULL
             WHERE id = ? AND status = 'PENDING'`,
          ).run(quantity, order.id);
          const lotInfo = db
            .prepare(
              `INSERT INTO shadow_lots (
                 order_id, book_id, ticker, sector, status, quantity,
                 entry_session, entry_price, initial_stop, trailing_stop, peak_close,
                 last_evaluated_session, exit_decision_session, exit_known_at, exit_reason
               ) VALUES (?, ?, ?, ?, 'OPEN', ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`,
            )
            .run(
              order.id,
              book.id,
              order.ticker,
              order.sector,
              quantity,
              session,
              fillPrice,
              order.stop_ref,
              order.stop_ref,
              fillPrice,
            );
          const lotId = Number(lotInfo.lastInsertRowid);
          db.prepare(
            `INSERT INTO shadow_fills
               (lot_id, applied_run_id, session_date, side, price, quantity, cash_delta_cents)
             VALUES (?, ?, ?, 'BUY', ?, ?, ?)`,
          ).run(lotId, run.id, session, fillPrice, quantity, -costCents);
          cashCents -= costCents;
          entriesFilled += 1;
        }

        // 3. Evaluate completed closes, including fill day.
        const evaluable = db
          .prepare(
            `SELECT * FROM shadow_lots
             WHERE book_id = ? AND status = 'OPEN' AND exit_decision_session IS NULL
               AND entry_session <= ?
               AND (last_evaluated_session IS NULL OR last_evaluated_session < ?)
             ORDER BY id ASC`,
          )
          .all(book.id, session, session) as LotRow[];
        for (const lot of evaluable) {
          const bar = barAt(byTickerDate, lot.ticker, session);
          if (bar === undefined || !(bar.close > 0)) {
            continue;
          }
          const close = bar.close;
          if (close <= lot.trailing_stop) {
            decideExit(db, lot.id, session, run.decisionAt!, "TRAILING_STOP");
            exitDecisions += 1;
            continue;
          }
          const sessionsAfterFill = qqqDates.filter(
            (d) => d > lot.entry_session && d <= session,
          ).length;
          if (sessionsAfterFill >= MAX_HOLD_QQQ_SESSIONS) {
            decideExit(db, lot.id, session, run.decisionAt!, "MAX_HOLD");
            exitDecisions += 1;
            continue;
          }
          const peakClose = Math.max(lot.peak_close, close);
          let trailingStop = lot.trailing_stop;
          const tickerBars = barsByTicker.get(lot.ticker) ?? [];
          const upto = tickerBars.filter((b) => b.sessionDate <= session).slice(-15);
          if (upto.length >= 15) {
            const atrVal = atr(
              upto.map((b) => b.high),
              upto.map((b) => b.low),
              upto.map((b) => b.close),
              14,
            );
            if (atrVal !== null && Number.isFinite(atrVal) && atrVal > 0) {
              trailingStop = Math.max(
                lot.initial_stop,
                computeTrailingStop(
                  lot.trailing_stop,
                  peakClose,
                  lot.entry_price,
                  atrVal,
                  4,
                  1.5,
                  25,
                ),
              );
            }
          }
          db.prepare(
            `UPDATE shadow_lots
             SET last_evaluated_session = ?, peak_close = ?, trailing_stop = ?
             WHERE id = ?`,
          ).run(session, peakClose, trailingStop, lot.id);
        }
      }

      if (cashCents < 0) {
        throw new Error("paper-lifecycle: negative book cash");
      }

      // Marks for this run.
      const openLots = db
        .prepare(`SELECT * FROM shadow_lots WHERE book_id = ? AND status = 'OPEN' ORDER BY id ASC`)
        .all(book.id) as LotRow[];
      const pendingOrders = db
        .prepare(`SELECT * FROM shadow_orders WHERE book_id = ? AND status = 'PENDING'`)
        .all(book.id) as OrderRow[];
      let pendingCashCents = 0;
      let pendingRiskCents = 0;
      for (const order of pendingOrders) {
        pendingCashCents += order.reserved_cash_cents;
        pendingRiskCents += order.reserved_risk_cents;
      }

      let positionValueCents = 0;
      let heatCents = 0;
      const unpricedTickers: string[] = [];
      for (const lot of openLots) {
        const bar = barAt(byTickerDate, lot.ticker, run.sessionDate);
        if (bar === undefined || !(bar.close > 0)) {
          unpricedTickers.push(lot.ticker);
          continue;
        }
        positionValueCents += Math.floor(100 * lot.quantity * bar.close);
        heatCents += Math.ceil(
          100 * lot.quantity * Math.max(bar.close - lot.trailing_stop, 0),
        );
      }
      const equityCents = cashCents + positionValueCents;
      const grossCents = positionValueCents + pendingCashCents;
      const totalHeatCents = heatCents + pendingRiskCents;
      const priced = unpricedTickers.length === 0 && equityCents > 0;
      const status: "OK" | "UNPRICED" = priced ? "OK" : "UNPRICED";
      const details: Record<string, unknown> = {
        cashCents,
        equityCents: priced ? equityCents : null,
        heatCents: priced ? totalHeatCents : null,
        openHeatCents: priced ? heatCents : null,
        heatRatio: priced ? totalHeatCents / equityCents : null,
        grossCents,
        pendingCashCents,
        pendingRiskCents,
        openLots: openLots.length,
        pendingOrders: pendingOrders.length,
        unpricedTickers,
        settled: {
          sessions: sessionsToProcess.length,
          entriesFilled,
          exitsFilled,
          ordersExpired,
          ordersCancelled,
          exitDecisions,
        },
      };
      db.prepare(
        `INSERT INTO shadow_book_marks
           (book_id, run_id, cash_cents, equity_cents, heat, status, details_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        book.id,
        run.id,
        cashCents,
        priced ? equityCents : null,
        priced ? totalHeatCents / equityCents : null,
        status,
        canonicalJson(details),
      );
      db.prepare(`UPDATE shadow_books SET last_run_id = ? WHERE id = ?`).run(run.id, book.id);
      return { status: "OK", details };
    });
    outcome = tx();
  } catch {
    return { status: "FAILED", reason: "STAGE_ERROR" };
  }
  return outcome;
}

function parseRegime(db: CueDatabase, runId: number): RegimeResult {
  const row = db
    .prepare(
      `SELECT state, score, breadth_coverage, metrics_json, reasons_json
       FROM shadow_regime_daily WHERE run_id = ? AND policy_version = ?`,
    )
    .get(runId, REGIME_POLICY_VERSION) as
    | {
        state: RegimeState;
        score: number | null;
        breadth_coverage: number;
        metrics_json: string;
        reasons_json: string;
      }
    | undefined;
  if (row === undefined) {
    return {
      state: "UNKNOWN",
      score: null,
      breadthCoverage: 0,
      metrics: {},
      reasons: ["MISSING_REGIME"],
    };
  }
  let metrics: RegimeResult["metrics"] = {};
  let reasons: string[] = [];
  try {
    metrics = JSON.parse(row.metrics_json) as RegimeResult["metrics"];
  } catch {
    metrics = {};
  }
  try {
    reasons = JSON.parse(row.reasons_json) as string[];
  } catch {
    reasons = [];
  }
  return {
    state: row.state,
    score: row.score,
    breadthCoverage: row.breadth_coverage,
    metrics,
    reasons,
  };
}

interface CandidateRow {
  id: number;
  run_id: number;
  policy_version: string;
  ticker: string;
  sleeve: string;
  status: "ELIGIBLE" | "WATCH" | "ABSTAIN" | "REJECT";
  sector: "XLK" | "XLF" | "XLV" | "XLY" | "XLC" | "XLI" | "XLP" | "XLE" | "XLU" | "XLRE" | "XLB" | null;
  score: number | null;
  rank: number | null;
  entry_ref: number | null;
  stop_ref: number | null;
  target_ref: number | null;
  expiry_session_count: number;
  reason: string;
  features_json: string;
}

function toPersistedCandidate(row: CandidateRow): PersistedCandidate {
  let features: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.features_json) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      features = parsed as Record<string, unknown>;
    }
  } catch {
    features = {};
  }
  return {
    id: row.id,
    runId: row.run_id,
    policyVersion: row.policy_version,
    ticker: row.ticker,
    sector: row.sector,
    sleeve: row.sleeve as PersistedCandidate["sleeve"],
    status: row.status,
    score: row.score,
    rank: row.rank,
    entryRef: row.entry_ref,
    stopRef: row.stop_ref,
    targetRef: row.target_ref,
    expirySessionCount: row.expiry_session_count,
    reason: row.reason,
    features,
    evidenceIds: [],
  };
}

/**
 * Allocate current-run top-five ELIGIBLE candidates per sleeve in deterministic
 * priority order. Persists one risk decision per evaluated candidate and pending
 * orders for approvals. Retries detect existing decisions for the run.
 */
export function allocateShadowBook(
  db: CueDatabase,
  run: RunContext,
  bookKey: string = DEFAULT_SHADOW_BOOK_KEY,
): StageResult {
  if (run.decisionAt === null) {
    return { status: "FAILED", reason: "UNSEALED_RUN" };
  }
  const book = ensureBook(db, bookKey);
  if (book === null) {
    return { status: "FAILED", reason: "BOOK_POLICY_MISMATCH" };
  }
  if (book.last_run_id !== null && book.last_run_id !== run.id) {
    const lastRun = getRunLite(db, book.last_run_id);
    if (lastRun === null) {
      return { status: "FAILED", reason: "CHECKPOINT_RUN_MISSING" };
    }
    const current: RunLite = {
      id: run.id,
      sessionDate: run.sessionDate,
      decisionAt: run.decisionAt,
    };
    if (compareRunChrono(current, lastRun) < 0) {
      return { status: "FAILED", reason: "CHRONOLOGICAL_REGRESSION" };
    }
  }
  const existing = db
    .prepare(
      `SELECT COUNT(*) AS c
       FROM shadow_risk_decisions d
       JOIN shadow_candidates c ON c.id = d.candidate_id
       WHERE c.run_id = ? AND d.book_id = ? AND d.policy_version = ?`,
    )
    .get(run.id, book.id, SHADOW_RISK_V1.version) as { c: number };
  if (existing.c > 0) {
    return { status: "OK", details: { retried: true, decisions: existing.c } };
  }

  const markRow = db
    .prepare(
      `SELECT cash_cents, equity_cents, heat, status, details_json
       FROM shadow_book_marks WHERE book_id = ? AND run_id = ?`,
    )
    .get(book.id, run.id) as
    | {
        cash_cents: number;
        equity_cents: number | null;
        heat: number | null;
        status: "OK" | "UNPRICED";
        details_json: string;
      }
    | undefined;
  if (markRow === undefined) {
    return { status: "FAILED", reason: "NO_BOOK_MARK" };
  }
  let markDetails: Record<string, unknown> = {};
  try {
    markDetails = JSON.parse(markRow.details_json) as Record<string, unknown>;
  } catch {
    markDetails = {};
  }
  const equityCents =
    markRow.status === "OK" && markRow.equity_cents !== null ? markRow.equity_cents : null;
  let grossCents =
    typeof markDetails.grossCents === "number" ? markDetails.grossCents : 0;
  let heatCents =
    typeof markDetails.heatCents === "number" ? markDetails.heatCents : 0;

  const regime = parseRegime(db, run.id);
  const ledgerCash = loadLedgerCash(db, book);
  const openLots = db
    .prepare(`SELECT ticker, sector FROM shadow_lots WHERE book_id = ? AND status = 'OPEN'`)
    .all(book.id) as Array<{ ticker: string; sector: string }>;
  const pendingOrders = db
    .prepare(
      `SELECT ticker, sector, reserved_cash_cents, reserved_risk_cents
       FROM shadow_orders WHERE book_id = ? AND status = 'PENDING'`,
    )
    .all(book.id) as Array<{
    ticker: string;
    sector: string;
    reserved_cash_cents: number;
    reserved_risk_cents: number;
  }>;
  let pendingCashReserve = 0;
  for (const order of pendingOrders) {
    pendingCashReserve += order.reserved_cash_cents;
  }
  let freeCash = ledgerCash - pendingCashReserve;
  let slotsUsed = openLots.length + pendingOrders.length;
  const sectorSet = new Set<string>();
  const heldTickers = new Set<string>();
  for (const lot of openLots) {
    sectorSet.add(lot.sector);
    heldTickers.add(lot.ticker);
  }
  for (const order of pendingOrders) {
    sectorSet.add(order.sector);
    heldTickers.add(order.ticker);
  }
  const eventKeys = new Set<string>();
  for (const row of db
    .prepare(
      `SELECT ticker, event_key FROM shadow_orders
       WHERE book_id = ? AND event_key IS NOT NULL`,
    )
    .all(book.id) as Array<{ ticker: string; event_key: string }>) {
    eventKeys.add(`${row.ticker}|${row.event_key}`);
  }

  const insertDecision = db.prepare(
    `INSERT INTO shadow_risk_decisions
       (book_id, candidate_id, policy_version, decision, reason, quantity,
        risk_cents, notional_cents, checks_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertOrder = db.prepare(
    `INSERT INTO shadow_orders
       (risk_decision_id, book_id, ticker, sector, eligible_after, event_key,
        status, quantity, stop_ref, reserved_cash_cents, reserved_risk_cents, reason)
     VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, NULL)`,
  );

  let decisions = 0;
  let approved = 0;
  let orders = 0;
  try {
    const tx = db.transaction(() => {
      for (const sleeve of SLEEVE_PRIORITY) {
        const candidates = db
          .prepare(
            `SELECT id, run_id, policy_version, ticker, sleeve, status, sector,
                    score, rank, entry_ref, stop_ref, target_ref,
                    expiry_session_count, reason, features_json
             FROM shadow_candidates
             WHERE run_id = ? AND sleeve = ? AND status = 'ELIGIBLE' AND rank IS NOT NULL
             ORDER BY rank ASC, ticker ASC
             LIMIT 5`,
          )
          .all(run.id, sleeve) as CandidateRow[];
        for (const row of candidates) {
          const candidate = toPersistedCandidate(row);
          const eventAccession =
            candidate.sleeve === "EARNINGS_CATALYST" &&
            typeof candidate.features.eventAccession === "string" &&
            candidate.features.eventAccession.length > 0
              ? candidate.features.eventAccession
              : null;
          const eventKey = eventAccession === null ? null : `${candidate.ticker}|${eventAccession}`;
          const duplicateEvent = eventKey !== null && eventKeys.has(eventKey);
          const heldOrPending = heldTickers.has(candidate.ticker);
          const sizingPrice = (candidate.entryRef ?? 0) * BUY_SLIPPAGE;

          const result = allocateCandidate(
            {
              candidate,
              regime,
              equityCents,
              cashCents: freeCash,
              grossCents,
              heatCents,
              slotsUsed,
              sectorNames: sectorSet.size,
              sizingPrice,
              heldOrPending,
              entryEligible: run.entryEligible,
              duplicateEvent,
            },
            SHADOW_RISK_V1,
          );
          const info = insertDecision.run(
            book.id,
            candidate.id,
            SHADOW_RISK_V1.version,
            result.decision,
            result.reason,
            result.quantity,
            result.riskCents,
            result.notionalCents,
            canonicalJson(result.checks),
          );
          decisions += 1;
          if (result.decision !== "APPROVE") {
            continue;
          }
          const decisionId = Number(info.lastInsertRowid);
          const sector = candidate.sector!;
          insertOrder.run(
            decisionId,
            book.id,
            candidate.ticker,
            sector,
            run.decisionAt,
            eventAccession,
            result.quantity,
            candidate.stopRef!,
            result.notionalCents,
            result.riskCents,
          );
          orders += 1;
          approved += 1;
          slotsUsed += 1;
          sectorSet.add(sector);
          heldTickers.add(candidate.ticker);
          if (eventKey !== null) {
            eventKeys.add(eventKey);
          }
          grossCents += result.notionalCents;
          heatCents += result.riskCents;
          freeCash -= result.notionalCents;
        }
      }
    });
    tx();
  } catch {
    return { status: "FAILED", reason: "STAGE_ERROR" };
  }
  return { status: "OK", details: { decisions, approved, orders } };
}
