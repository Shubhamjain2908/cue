/**
 * Explicit paper fill state — pending entry/exit decisions settle at the next eligible
 * ticker bar open (buy × 1.001, sell × 0.999), matching the backtest engine.
 *
 * Pending entry: `decision_date IS NOT NULL AND entry_fill_date IS NULL` (status OPEN).
 * Pending exit:  `exit_decision_date IS NOT NULL AND exit_fill_date IS NULL` (status OPEN).
 * Legacy rows (all new columns NULL) are never treated as pending.
 */
import type Database from "better-sqlite3";

import { cueLogger } from "../cli/cue-logger.js";
import { mapLiveExitReason, markSignalAlerted } from "../db/queries.js";
import { insertSignal } from "../db/queries.js";
import { DEFAULT_RANKING_CONFIG } from "../enrichers/momentum-types.js";
import { compareIsoDate } from "../shared/date-utils.js";
import { LIVE_POSITION_CAP } from "../shared/constants.js";

const BUY_SLIPPAGE = 1.001;
const SELL_SLIPPAGE = 0.999;

type SqliteConnection = InstanceType<typeof Database>;

export interface SettleResult {
  entries: number;
  exits: number;
}

interface PendingEntryRow {
  positionId: number;
  ticker: string;
  decisionDate: string;
  atr14: number | null;
  stopMovements: number;
}

interface PendingExitRow {
  positionId: number;
  ticker: string;
  decisionDate: string;
  reason: string;
  entryPrice: number;
  pendingExitLate: number;
}

interface NextBar {
  date: string;
  open: number;
  close: number;
}

function nextBarAfter(
  db: SqliteConnection,
  ticker: string,
  afterDate: string,
  asOf?: string,
): NextBar | undefined {
  const stmt = asOf
    ? db.prepare(
        `SELECT date, open, close FROM daily_prices
         WHERE ticker = ? AND date > ? AND date <= ?
         ORDER BY date ASC LIMIT 1`,
      )
    : db.prepare(
        `SELECT date, open, close FROM daily_prices
         WHERE ticker = ? AND date > ?
         ORDER BY date ASC LIMIT 1`,
      );
  return (asOf ? stmt.get(ticker, afterDate, asOf) : stmt.get(ticker, afterDate)) as
    | NextBar
    | undefined;
}

/**
 * Settle pending entries at the earliest ticker bar open after the decision date.
 * Idempotent by explicit `entry_fill_date IS NULL` state, even when prices are equal.
 */
export function settlePendingEntries(
  db: SqliteConnection,
  asOf?: string,
  maxOpenPositions: number = LIVE_POSITION_CAP,
): number {
  const otherOpenStmt = db.prepare(
    `SELECT COUNT(*) AS c FROM positions WHERE status = 'OPEN' AND id != ?`,
  );
  const pending = db
    .prepare(
      `SELECT
         p.id AS positionId,
         s.ticker AS ticker,
         COALESCE(p.decision_date, p.entry_date) AS decisionDate,
         s.atr14 AS atr14,
         (SELECT COUNT(*) FROM stop_movements sm WHERE sm.position_id = p.id) AS stopMovements
       FROM positions p
       JOIN signals s ON s.id = p.signal_id
       WHERE p.status = 'OPEN'
         AND p.decision_date IS NOT NULL
         AND p.entry_fill_date IS NULL
       ORDER BY p.id ASC`,
    )
    .all() as PendingEntryRow[];

  let settled = 0;
  for (const row of pending) {
    const bar = nextBarAfter(db, row.ticker, row.decisionDate, asOf);
    if (bar === undefined || !Number.isFinite(bar.open) || bar.open <= 0) {
      continue;
    }
    // Capacity guard: exits already settled, so other OPEN rows count real exposure.
    // A replacement entry cannot fill while its outgoing pending exit is still open.
    const otherOpen = (otherOpenStmt.get(row.positionId) as { c: number }).c;
    if (otherOpen >= maxOpenPositions) {
      cueLogger.warn(
        `paper-fills: skip entry ${row.ticker} #${String(row.positionId)} — ` +
          `capacity ${String(otherOpen)}/${String(maxOpenPositions)} open`,
      );
      continue;
    }
    const fillPrice = bar.open * BUY_SLIPPAGE;
    const reseedStop =
      row.stopMovements === 0 && row.atr14 !== null && Number.isFinite(row.atr14)
        ? fillPrice - DEFAULT_RANKING_CONFIG.atrMultiplierBase * row.atr14
        : null;
    const high = Math.max(bar.close, fillPrice);

    const info = db
      .prepare(
        `UPDATE positions
         SET entry_price = @fillPrice,
             entry_fill_date = @fillDate,
             current_stop_loss = COALESCE(@reseedStop, current_stop_loss),
             highest_close_since_entry = @high
         WHERE id = @id AND status = 'OPEN' AND entry_fill_date IS NULL`,
      )
      .run({
        id: row.positionId,
        fillPrice,
        fillDate: bar.date,
        reseedStop,
        high,
      });
    if (info.changes > 0) {
      settled += 1;
      cueLogger.info(
        `paper-fills: entry ${row.ticker} #${String(row.positionId)} decision=${row.decisionDate} fill=${bar.date} price=${String(fillPrice)}`,
      );
    }
  }
  return settled;
}

/**
 * Settle pending exits at the earliest ticker bar open after the decision date.
 * Writes the SELL signal and the closed ledger row on the same fill date.
 * A fill date older than `asOf` is a late discovery: its SELL alert is suppressed.
 */
export function settlePendingExits(db: SqliteConnection, asOf?: string): number {
  const pending = db
    .prepare(
      `SELECT
         p.id AS positionId,
         s.ticker AS ticker,
         p.exit_decision_date AS decisionDate,
         p.pending_exit_reason AS reason,
         p.entry_price AS entryPrice,
         p.pending_exit_late AS pendingExitLate
       FROM positions p
       JOIN signals s ON s.id = p.signal_id
       WHERE p.status = 'OPEN'
         AND p.exit_decision_date IS NOT NULL
         AND p.exit_fill_date IS NULL
       ORDER BY p.id ASC`,
    )
    .all() as PendingExitRow[];

  let settled = 0;
  for (const row of pending) {
    const bar = nextBarAfter(db, row.ticker, row.decisionDate, asOf);
    if (
      bar === undefined ||
      !Number.isFinite(bar.open) ||
      bar.open <= 0 ||
      !Number.isFinite(bar.close) ||
      bar.close <= 0
    ) {
      continue;
    }
    const fillPrice = bar.open * SELL_SLIPPAGE;
    const exitReason = mapLiveExitReason(row.reason as Parameters<typeof mapLiveExitReason>[0]);

    const info = db
      .prepare(
        `UPDATE positions
         SET status = 'CLOSED',
             exit_date = @fillDate,
             exit_price = @fillPrice,
             exit_reason = @exitReason,
             exit_fill_date = @fillDate,
             pnl_pct = ROUND((@fillPrice - entry_price) / entry_price * 100, 4)
         WHERE id = @id AND status = 'OPEN' AND exit_fill_date IS NULL`,
      )
      .run({
        id: row.positionId,
        fillDate: bar.date,
        fillPrice,
        exitReason,
      });
    if (info.changes === 0) {
      continue;
    }
    settled += 1;

    const ins = insertSignal(db, {
      ticker: row.ticker,
      date: bar.date,
      signal: "SELL",
      signalType: "MOMENTUM",
      price: fillPrice,
    });
    // Suppress when the decision was discovered retrospectively (catch-up) or the
    // fill predates the run session. Do not infer catch-up from fillDate alone.
    const late =
      row.pendingExitLate === 1 ||
      (asOf !== undefined && compareIsoDate(bar.date, asOf) < 0);
    if (ins.changes > 0 && late) {
      markSignalAlerted(db, Number(ins.lastInsertRowid));
      cueLogger.warn(
        `paper-fills: late-discovered exit ${row.ticker} #${String(row.positionId)} ` +
          `decision=${row.decisionDate} fill=${bar.date} — alert suppressed`,
      );
    }
    cueLogger.info(
      `paper-fills: exit ${row.ticker} #${String(row.positionId)} reason=${row.reason} ` +
        `decision=${row.decisionDate} fill=${bar.date} price=${String(fillPrice)}`,
    );
  }
  return settled;
}

/** Settle exits first, then entries, as of the session being processed. */
export function settlePendingFills(
  db: SqliteConnection,
  asOf?: string,
  maxOpenPositions: number = LIVE_POSITION_CAP,
): SettleResult {
  const exits = settlePendingExits(db, asOf);
  const entries = settlePendingEntries(db, asOf, maxOpenPositions);
  return { entries, exits };
}
