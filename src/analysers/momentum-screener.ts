/**
 * Live end-of-day screen: momentum rebalance (Saturday ET) vs stop/max-hold evaluation (Mon–Fri ET).
 * Mirrors `runBacktest` §6.2–6.3 semantics at a single as-of date (last QQQ trading day in DB).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";

import { detectRunMode } from "../agents/daily-workflow.js";
import { cueLogger } from "../cli/cue-logger.js";
import { parseOptionalYmdFromArgv } from "../cli/ymd-arg.js";
import { getConfig } from "../config/index.js";
import { RegimeGateNotInitialized } from "../errors.js";
import {
  insertPosition,
  insertSignal,
  insertStopMovement,
  type SignalInsert,
} from "../db/queries.js";
import { settlePendingFills } from "./paper-fills.js";
import { initSchema } from "../db/schema.js";
import { openCueDbReadonly } from "../db/provider.js";
import { addCalendarDays } from "../shared/date-utils.js";
import { LIVE_POSITION_CAP } from "../shared/constants.js";
import {
  type DailyBar,
  loadQqqTradingDates,
  sliceBarsThrough,
  upperBoundInclusiveByDate,
  indexByTicker,
} from "../shared/market-data-utils.js";
import {
  buildSignalThresholdsFromConfig,
  generateSignal,
} from "../enrichers/momentum-technical.js";
import { atr, sma } from "../enrichers/indicators.js";
import { computeTrailingStop, rankUniverse } from "./ranker.js";
import {
  DEFAULT_RANKING_CONFIG,
  type RankingConfig,
  type RankedTicker,
} from "../enrichers/momentum-types.js";

import {
  loadUniverseTickers,
  tryLoadUniverseMeta,
  universeMetaMatchesTickerCount,
} from "../universe/load-universe.js";

type SqliteConnection = InstanceType<typeof Database>;

/** Live rebalance BUY cap — not overridable via MAX_POSITIONS or RankingConfig.topN. */
const LOCKED_TOP_N = LIVE_POSITION_CAP;

type ExitReason = "TRAILING_STOP" | "MAX_HOLD" | "REBALANCE_DROP";

interface RankingCoverageExcluded {
  ticker: string;
  bars: number;
  firstDate: string | null;
  lastDate: string | null;
  reason: "missing_series" | "insufficient_history";
}

/** Universe tickers excluded from 12-1 ranking (missing bars or < lookbackDays history). */
export function collectRankingExclusions(input: {
  universe: readonly string[];
  byTicker: Map<string, DailyBar[]>;
  asOf: string;
  lookbackDays: number;
}): RankingCoverageExcluded[] {
  const excluded: RankingCoverageExcluded[] = [];
  for (const ticker of input.universe) {
    const series = input.byTicker.get(ticker);
    if (!series) {
      excluded.push({
        ticker,
        bars: 0,
        firstDate: null,
        lastDate: null,
        reason: "missing_series",
      });
      continue;
    }
    const slice = sliceBarsThrough(series, input.asOf);
    if (!slice || slice.length < input.lookbackDays) {
      excluded.push({
        ticker,
        bars: slice?.length ?? 0,
        firstDate: slice?.[0]?.date ?? null,
        lastDate: slice?.at(-1)?.date ?? null,
        reason: "insufficient_history",
      });
    }
  }
  return excluded;
}

function hydrateDailyPrices(
  db: SqliteConnection,
  tickers: readonly string[],
  dateFrom: string,
  dateTo: string,
): DailyBar[] {
  if (tickers.length === 0) {
    return [];
  }
  const placeholders = tickers.map(() => "?").join(", ");
  const stmt = db.prepare(`
    SELECT ticker, date, open, high, low, close, volume
    FROM daily_prices
    WHERE ticker IN (${placeholders})
      AND date >= ?
      AND date <= ?
    ORDER BY date ASC, ticker ASC
  `);
  return stmt.all(...tickers, dateFrom, dateTo) as DailyBar[];
}

function latestQqqDate(db: SqliteConnection): string | null {
  const row = db
    .prepare(`SELECT MAX(date) AS d FROM daily_prices WHERE ticker = 'QQQ'`)
    .get() as { d: string | null };
  return row.d;
}

/**
 * As-of date for screening: latest QQQ session in DB, or an explicit calendar date
 * that has a QQQ bar and is not after the DB's last QQQ date.
 */
function resolveScreenAsOfDate(db: SqliteConnection, explicitYmd?: string): string {
  const maxQ = latestQqqDate(db);
  if (maxQ === null) {
    throw new Error("screen: no QQQ rows in daily_prices — run ingest first");
  }
  if (explicitYmd === undefined || explicitYmd.length === 0) {
    return maxQ;
  }
  if (explicitYmd.localeCompare(maxQ) > 0) {
    throw new Error(
      `screen: --date ${explicitYmd} is after last QQQ date in DB (${maxQ})`,
    );
  }
  const row = db
    .prepare(`SELECT 1 AS x FROM daily_prices WHERE ticker = 'QQQ' AND date = ?`)
    .get(explicitYmd) as { x: number } | undefined;
  if (row === undefined) {
    throw new Error(
      `screen: no QQQ daily bar for --date=${explicitYmd} (ingest that session or pick another date)`,
    );
  }
  return explicitYmd;
}

interface OpenPositionRow {
  positionId: number;
  signalId: number;
  ticker: string;
  entryDate: string;
  entryPrice: number;
  highestCloseSinceEntry: number | null;
  currentStop: number;
  initialAtrStop: number;
  /** Explicit paper fill state (migration 019). NULL for legacy rows. */
  decisionDate: string | null;
  entryFillDate: string | null;
  exitDecisionDate: string | null;
  /**
   * The last date for which stop state was persisted to `stop_movements`.
   * With no movements, replay starts at the fill day (fill-day close is evaluated).
   */
  lastEvaluatedDate: string;
}

function listOpenPositions(db: SqliteConnection): OpenPositionRow[] {
  return db
    .prepare(
      `
    SELECT
      p.id AS positionId,
      p.signal_id AS signalId,
      sig.ticker AS ticker,
      p.entry_date AS entryDate,
      p.entry_price AS entryPrice,
      p.highest_close_since_entry AS highestCloseSinceEntry,
      COALESCE(p.current_stop_loss, sig.initial_atr_stop) AS currentStop,
      sig.initial_atr_stop AS initialAtrStop,
      p.decision_date AS decisionDate,
      p.entry_fill_date AS entryFillDate,
      p.exit_decision_date AS exitDecisionDate,
      COALESCE(
        (SELECT MAX(sm.as_of_date) FROM stop_movements sm WHERE sm.position_id = p.id),
        date(COALESCE(p.entry_fill_date, p.decision_date, p.entry_date), '-1 day')
      ) AS lastEvaluatedDate
    FROM positions p
    INNER JOIN signals sig ON sig.id = p.signal_id
    WHERE p.status = 'OPEN'
    ORDER BY sig.ticker ASC
  `,
    )
    .all() as OpenPositionRow[];
}

/** Explicit pending entry: decided, not yet filled. */
function isPendingEntry(pos: OpenPositionRow): boolean {
  return pos.decisionDate !== null && pos.entryFillDate === null;
}

interface ExitDecision {
  reason: ExitReason;
  decisionDate: string;
}

/**
 * Close-based exit trigger for one position, keyed by position ID.
 * Returns the first trailing breach date or first max-hold due date (whichever is earlier).
 * Uses only real ticker bars (no stale/high-water/entry-price fallbacks).
 */
function computeExitTrigger(input: {
  byTicker: Map<string, DailyBar[]>;
  sortedTradingDates: readonly string[];
  pos: OpenPositionRow;
  asOf: string;
  cfg: RankingConfig;
}): ExitDecision | null {
  const { byTicker, sortedTradingDates, pos, asOf, cfg } = input;
  const fillDate = pos.entryFillDate ?? pos.entryDate;

  // Max-hold due date: first session where held trading days (after fill) reach maxHoldDays.
  let maxHoldDue: string | null = null;
  let held = 0;
  for (const d of sortedTradingDates) {
    if (d <= fillDate) {
      continue;
    }
    if (d > asOf) {
      break;
    }
    held += 1;
    if (held >= cfg.maxHoldDays) {
      maxHoldDue = d;
      break;
    }
  }

  // First trailing breach on real ticker bars after the last evaluated date.
  let breachDate: string | null = null;
  const series = byTicker.get(pos.ticker);
  if (series) {
    const asOfUb = upperBoundInclusiveByDate(series, asOf);
    const lastEvalUb = upperBoundInclusiveByDate(series, pos.lastEvaluatedDate);
    const loopStart = lastEvalUb + 1;
    let currentStop = pos.currentStop;
    let highestClose = pos.highestCloseSinceEntry ?? pos.entryPrice;
    for (let i = loopStart; i <= asOfUb; i++) {
      const bar = series[i]!;
      if (bar.close <= currentStop) {
        breachDate = bar.date;
        break;
      }
      const slice = series.slice(0, i + 1);
      const highs = slice.map((b) => b.high);
      const lows = slice.map((b) => b.low);
      const closes = slice.map((b) => b.close);
      const atrToday = atr(highs, lows, closes, cfg.atrPeriod);
      if (atrToday === null) {
        continue;
      }
      highestClose = Math.max(highestClose, bar.close);
      currentStop = computeTrailingStop(
        currentStop,
        highestClose,
        pos.entryPrice,
        atrToday,
        cfg.atrMultiplierBase,
        cfg.atrMultiplierTight,
        cfg.atrTightenThresholdPct,
      );
    }
  }

  if (breachDate !== null && maxHoldDue !== null) {
    return breachDate <= maxHoldDue
      ? { reason: "TRAILING_STOP", decisionDate: breachDate }
      : { reason: "MAX_HOLD", decisionDate: maxHoldDue };
  }
  if (breachDate !== null) {
    return { reason: "TRAILING_STOP", decisionDate: breachDate };
  }
  if (maxHoldDue !== null) {
    return { reason: "MAX_HOLD", decisionDate: maxHoldDue };
  }
  return null;
}

/**
 * Run one screening pass for an as-of date (latest QQQ date in DB, or `options.asOf`).
 */
export interface RunLiveScreenOptions {
  /** Calendar session `YYYY-MM-DD` (must exist for QQQ in `daily_prices`). */
  readonly asOf?: string;
  /** Evaluate and log proposed changes only; perform no DB writes. */
  readonly dryRun?: boolean;
}

export function runLiveScreen(
  db: SqliteConnection,
  mode: "rebalance" | "stop",
  options?: RunLiveScreenOptions,
): void {
  const cfg: RankingConfig = { ...DEFAULT_RANKING_CONFIG };
  const appCfg = getConfig();
  const effectiveTopN = LOCKED_TOP_N;
  const openCap = Math.min(appCfg.MAX_POSITIONS, effectiveTopN);
  const dryRun = options?.dryRun === true;

  const asOf = resolveScreenAsOfDate(db, options?.asOf);
  const universe = loadUniverseTickers();
  const meta = tryLoadUniverseMeta();
  if (meta !== null && !universeMetaMatchesTickerCount(meta, universe.length)) {
    console.warn(
      `screen: universe _meta.json total_ticker_count (${String(meta.total_ticker_count)}) !== universe file length (${String(universe.length)})`,
    );
  }
  // 1) Settle pending fills at eligible next-bar opens (no writes in dry-run).
  if (!dryRun) {
    const settled = settlePendingFills(db, asOf, openCap);
    if (settled.entries > 0 || settled.exits > 0) {
      cueLogger.info(
        `screen: settled pending fills asOf=${asOf} entries=${String(settled.entries)} exits=${String(settled.exits)}`,
      );
    }
  }

  // 2) Hydrate universe + QQQ + open holdings (held names outside the universe included).
  const holdingsTickers = listOpenPositions(db).map((p) => p.ticker);
  const allTickers = [...new Set([...universe, "QQQ", ...holdingsTickers])].sort((a, b) =>
    a.localeCompare(b),
  );
  const dataFrom = addCalendarDays(asOf, -600);
  const rows = hydrateDailyPrices(db, allTickers, dataFrom, asOf);
  const byTicker = indexByTicker(rows);
  const sortedTradingDates = loadQqqTradingDates(db, dataFrom, asOf);

  const qqqSeries = byTicker.get("QQQ");
  if (!qqqSeries) {
    throw new Error("screen: QQQ series missing after hydrate");
  }
  const qqqBar = sliceBarsThrough(qqqSeries, asOf)?.at(-1);
  if (!qqqBar) {
    throw new Error(`screen: no QQQ bar on or before asOf=${asOf}`);
  }

  // Exact-date bars for `asOf` only — a stale bar must never stand in for the session.
  const dayMap = new Map<string, DailyBar>();
  for (const t of allTickers) {
    const s = byTicker.get(t);
    if (!s) {
      continue;
    }
    const ub = upperBoundInclusiveByDate(s, asOf);
    if (ub >= 0 && s[ub]!.date === asOf) {
      dayMap.set(t, s[ub]!);
    }
  }

  // Exit decisions keyed by position ID (never by ticker).
  const decisionByPosition = new Map<number, ExitDecision>();
  const openRows = listOpenPositions(db);
  const evaluableRows = openRows.filter(
    (pos) => !isPendingEntry(pos) && pos.exitDecisionDate === null,
  );

  for (const pos of evaluableRows) {
    const trigger = computeExitTrigger({ byTicker, sortedTradingDates, pos, asOf, cfg });
    if (trigger !== null) {
      decisionByPosition.set(pos.positionId, trigger);
    }
  }

  const qqqSlice = sliceBarsThrough(qqqSeries, asOf);
  const qqqCloses = qqqSlice?.map((b) => b.close) ?? [];
  const REGIME_SMA_PERIOD = 200;
  if (qqqCloses.length < REGIME_SMA_PERIOD) {
    throw new RegimeGateNotInitialized(qqqCloses.length, REGIME_SMA_PERIOD);
  }
  const smaRegime = sma(REGIME_SMA_PERIOD, qqqCloses);
  const regimeOk = smaRegime !== null && qqqBar.close > smaRegime;

  let fullRanked: RankedTicker[] = [];

  if (mode === "rebalance" && regimeOk) {
    if (appCfg.MAX_POSITIONS > LOCKED_TOP_N) {
      cueLogger.warn(
        `MAX_POSITIONS=${String(appCfg.MAX_POSITIONS)} exceeds LOCKED_TOP_N=${String(LOCKED_TOP_N)}. ` +
          `Clamping to ${String(LOCKED_TOP_N)}. Update MAX_POSITIONS in .env to suppress this warning.`,
      );
    }

    const rankingExclusions = collectRankingExclusions({
      universe,
      byTicker,
      asOf,
      lookbackDays: cfg.lookbackDays,
    });
    const priceMap = new Map<string, number[]>();
    for (const t of universe) {
      const series = byTicker.get(t);
      if (!series) {
        continue;
      }
      const slice = sliceBarsThrough(series, asOf);
      if (!slice || slice.length < cfg.lookbackDays) {
        continue;
      }
      priceMap.set(t, slice.map((b) => b.close));
    }

    fullRanked = rankUniverse(priceMap, {
      lookbackDays: cfg.lookbackDays,
      skipDays: cfg.skipDays,
      topN: cfg.topN,
    });
    const eligibleCount = fullRanked.length;
    const universeTotal = universe.length;
    if (rankingExclusions.length > 0) {
      cueLogger.warn(
        `screen: ranking coverage ${String(eligibleCount)}/${String(universeTotal)} eligible — ` +
          `${String(rankingExclusions.length)} excluded (<${String(cfg.lookbackDays)} bars)`,
        {
          excluded: rankingExclusions.map((e) => ({
            ticker: e.ticker,
            bars: e.bars,
            firstDate: e.firstDate,
            lastDate: e.lastDate,
            reason: e.reason,
          })),
        },
      );
    }
    const quorum = universe.length * 0.8;
    if (eligibleCount < quorum) {
      console.warn(
        `screen: partial cross-section — ranked ${String(eligibleCount)} of ${String(universeTotal)} universe tickers (12-1 needs full history; quorum ~${String(Math.ceil(quorum))})`,
      );
    }
    const topSet = new Set(fullRanked.slice(0, effectiveTopN).map((r) => r.ticker));

    // Same-day decision priority: trailing stop → rotation → time.
    for (const pos of evaluableRows) {
      if (topSet.has(pos.ticker)) {
        continue;
      }
      const existing = decisionByPosition.get(pos.positionId);
      if (existing === undefined) {
        decisionByPosition.set(pos.positionId, {
          reason: "REBALANCE_DROP",
          decisionDate: asOf,
        });
      } else if (existing.reason === "MAX_HOLD" && existing.decisionDate >= asOf) {
        // Max-hold due today loses to rotation; an earlier max-hold keeps its date.
        decisionByPosition.set(pos.positionId, {
          reason: "REBALANCE_DROP",
          decisionDate: asOf,
        });
      }
      // TRAILING_STOP always wins.
    }
  }

  const updateStopStmt = db.prepare(`
    UPDATE positions
    SET current_stop_loss = @newStop, highest_close_since_entry = @nextHigh
    WHERE id = @positionId AND status = 'OPEN'
  `);
  const recordExitDecisionStmt = db.prepare(`
    UPDATE positions
    SET exit_decision_date = @decisionDate,
        pending_exit_reason = @reason,
        pending_exit_late = @pendingExitLate
    WHERE id = @positionId
      AND status = 'OPEN'
      AND exit_decision_date IS NULL
      AND exit_fill_date IS NULL
  `);

  const txBody = (): void => {
    if (mode === "stop") {
      for (const pos of evaluableRows) {
        if (decisionByPosition.has(pos.positionId)) {
          continue;
        }
        // Only advance stop progress through the ticker bar actually evaluated for `asOf`.
        const bar = dayMap.get(pos.ticker);
        if (bar === undefined) {
          continue;
        }
        const series = byTicker.get(pos.ticker);
        const slice = series ? sliceBarsThrough(series, asOf) : null;
        if (!slice || slice.length === 0) {
          continue;
        }
        const prevHigh = pos.highestCloseSinceEntry ?? pos.entryPrice;
        // Compute nextHigh over ALL unevaluated bars (date > lastEvaluatedDate through asOf),
        // not just today's close. This recovers missed peaks when execute-stops has a gap
        // (e.g. first catch-up run after the bug fix, or a weekend/holiday skip).
        const nextHigh = slice
          .filter((b) => b.date > pos.lastEvaluatedDate)
          .reduce((m, b) => Math.max(m, b.close), prevHigh);
        const highs = slice.map((b) => b.high);
        const lows = slice.map((b) => b.low);
        const closes = slice.map((b) => b.close);
        const atrToday = atr(highs, lows, closes, cfg.atrPeriod);
        if (atrToday === null) {
          continue;
        }
        const newStop = computeTrailingStop(
          pos.currentStop,
          nextHigh,
          pos.entryPrice,
          atrToday,
          cfg.atrMultiplierBase,
          cfg.atrMultiplierTight,
          cfg.atrTightenThresholdPct,
        );
        if (newStop !== pos.currentStop || nextHigh !== prevHigh) {
          if (dryRun) {
            cueLogger.info(
              `screen[dry-run]: would update stop ${pos.ticker} #${String(pos.positionId)} ` +
                `stop=${String(pos.currentStop)}->${String(newStop)} high=${String(prevHigh)}->${String(nextHigh)}`,
            );
            continue;
          }
          updateStopStmt.run({
            positionId: pos.positionId,
            newStop,
            nextHigh,
          });
          const unrealizedPct = ((nextHigh - pos.entryPrice) / pos.entryPrice) * 100;
          insertStopMovement(db, {
            position_id: pos.positionId,
            as_of_date: asOf,
            previous_stop: pos.currentStop,
            new_stop: newStop,
            previous_high: prevHigh,
            new_high: nextHigh,
            stop_regime: unrealizedPct >= cfg.atrTightenThresholdPct ? "TIGHT" : "BASE",
            close_price: bar.close,
            atr14: atrToday,
          });
        }
      }
    }

    // Stamp current_rank on all open positions at rebalance time.
    // Runs after exits are determined (REBALANCE_DROP positions will close shortly).
    if (mode === "rebalance" && !dryRun) {
      const stampRankStmt = db.prepare(
        `UPDATE positions SET current_rank = @rank
         WHERE status = 'OPEN'
           AND signal_id = (
             SELECT id FROM signals
             WHERE ticker = @ticker AND signal = 'BUY'
             ORDER BY id DESC LIMIT 1
           )`,
      );
      for (const rankEntry of fullRanked) {
        stampRankStmt.run({ ticker: rankEntry.ticker, rank: rankEntry.rank });
      }
    }

    // Record dated exit decisions keyed by position ID. Fills (SELL + close) happen
    // at the next eligible bar open via `settlePendingExits`.
    for (const [positionId, decision] of decisionByPosition) {
      const pos = openRows.find((p) => p.positionId === positionId);
      if (pos === undefined) {
        continue;
      }
      if (dryRun) {
        cueLogger.info(
          `screen[dry-run]: would record exit decision ${pos.ticker} #${String(positionId)} ` +
            `reason=${decision.reason} decisionDate=${decision.decisionDate}`,
        );
        continue;
      }
      recordExitDecisionStmt.run({
        positionId,
        decisionDate: decision.decisionDate,
        reason: decision.reason,
        // Decision dated before the run session is retrospective (catch-up).
        pendingExitLate: decision.decisionDate < asOf ? 1 : 0,
      });
      cueLogger.info(
        `screen: exit decision ${pos.ticker} #${String(positionId)} reason=${decision.reason} decisionDate=${decision.decisionDate}`,
      );
    }

    // Catch-up fills: a decision dated before `asOf` settles at the first known bar
    // after its decision date (late discovery — alert suppressed by settlePendingExits).
    if (!dryRun && decisionByPosition.size > 0) {
      settlePendingFills(db, asOf, openCap);
    }

    if (mode !== "rebalance" || !regimeOk) {
      return;
    }

    // A same-session pending exit frees its slot for a replacement entry: both fill at
    // the next bar open. Older unfilled pending exits (missing exit quote) keep their
    // slot so exposure cannot exceed the cap.
    let openSlots: number;
    if (dryRun) {
      const freshExitIds = new Set(
        [...decisionByPosition.entries()]
          .filter(([, decision]) => decision.decisionDate === asOf)
          .map(([positionId]) => positionId),
      );
      openSlots = openRows.filter(
        (pos) => pos.exitDecisionDate !== asOf && !freshExitIds.has(pos.positionId),
      ).length;
    } else {
      openSlots = listOpenPositions(db).filter((pos) => pos.exitDecisionDate !== asOf).length;
    }
    const proposedBuys = new Set<string>();
    const rankedLen = fullRanked.length;
    for (const rankEntry of fullRanked.slice(0, effectiveTopN)) {
      if (openSlots >= openCap) {
        break;
      }
      const t = rankEntry.ticker;
      const alreadyOpen = db
        .prepare(
          `
        SELECT 1 AS x FROM positions p
        INNER JOIN signals s ON s.id = p.signal_id
        WHERE p.status = 'OPEN' AND s.ticker = @ticker LIMIT 1
      `,
        )
        .get({ ticker: t }) as { x: number } | undefined;
      if (alreadyOpen !== undefined || proposedBuys.has(t)) {
        continue;
      }

      const series = byTicker.get(t);
      if (!series) {
        continue;
      }
      const slice = sliceBarsThrough(series, asOf);
      if (!slice || slice.length < cfg.lookbackDays) {
        continue;
      }
      const highs = slice.map((b) => b.high);
      const lows = slice.map((b) => b.low);
      const closes = slice.map((b) => b.close);
      const entryAtrVal = atr(highs, lows, closes, cfg.atrPeriod);
      if (entryAtrVal === null) {
        continue;
      }

      const bar = dayMap.get(t);
      if (!bar) {
        continue;
      }
      const closePx = bar.close;
      const initialStop = closePx - cfg.atrMultiplierBase * entryAtrVal;

      const buy: SignalInsert = {
        ticker: t,
        date: asOf,
        signal: "BUY",
        price: closePx,
        momentumRank: rankEntry.rank,
        universeRankedCount: rankedLen,
        momentum12_1Return: rankEntry.momentumReturn,
        atr14: entryAtrVal,
        initialAtrStop: initialStop,
      };
      if (dryRun) {
        cueLogger.info(
          `screen[dry-run]: would open BUY ${t} rank=${String(rankEntry.rank)} price=${String(closePx)} stop=${String(initialStop)}`,
        );
        proposedBuys.add(t);
        openSlots += 1;
        continue;
      }
      const ins = insertSignal(db, buy);
      if (ins.changes === 0) {
        continue;
      }
      insertPosition(db, {
        signalId: Number(ins.lastInsertRowid),
        entryDate: asOf,
        entryPrice: closePx,
        status: "OPEN",
        // Explicit pending entry: fills at the next eligible bar open.
        decisionDate: asOf,
        entryFillDate: null,
      });
      openSlots += 1;
    }

    const benchDepth = appCfg.WATCHLIST_BENCH_DEPTH;
    if (benchDepth > 0 && !dryRun) {
      const benchSlice = fullRanked.slice(effectiveTopN, effectiveTopN + benchDepth);
      for (const rankEntry of benchSlice) {
        const t = rankEntry.ticker;
        const series = byTicker.get(t);
        if (!series) {
          continue;
        }
        const slice = sliceBarsThrough(series, asOf);
        if (!slice || slice.length < cfg.lookbackDays) {
          continue;
        }
        const highs = slice.map((b) => b.high);
        const lows = slice.map((b) => b.low);
        const closes = slice.map((b) => b.close);
        const entryAtrVal = atr(highs, lows, closes, cfg.atrPeriod);
        if (entryAtrVal === null) {
          continue;
        }
        const bar = dayMap.get(t);
        if (!bar) {
          continue;
        }
        const closePx = bar.close;
        const watch: SignalInsert = {
          ticker: t,
          date: asOf,
          signal: "WATCHLIST",
          price: closePx,
          momentumRank: rankEntry.rank,
          universeRankedCount: rankedLen,
          momentum12_1Return: rankEntry.momentumReturn,
          atr14: entryAtrVal,
        };
        const ins = insertSignal(db, watch);
        if (ins.changes > 0) {
          cueLogger.debug(`[screener] watchlist rank #${String(rankEntry.rank)} ${t}`);
        }
      }
    }
  };

  if (dryRun) {
    txBody();
  } else {
    db.transaction(txBody)();
  }

  const sells = decisionByPosition.size;
  const baseSummary = `screen: asOf=${asOf} mode=${mode} regimeOk=${regimeOk ? "1" : "0"} sells=${sells}`;
  if (mode === "stop") {
    cueLogger.debug(
      `${baseSummary} rankedUniverse=skipped (intentional stop-mode execution; cross-sectional ranking not run)`,
    );
    cueLogger.info(baseSummary);
  } else if (mode === "rebalance") {
    cueLogger.info(
      `${baseSummary} rankedEligible=${String(fullRanked.length)}/${String(universe.length)} universe`,
    );
  } else {
    cueLogger.info(`${baseSummary} rankedUniverse=${fullRanked.length}`);
  }
}

/**
 * CLI entry: `--ticker X` prints BUY/HOLD signal; otherwise runs live momentum screen.
 * @param argv Flags only (e.g. `["--ticker","AAPL"]` or `["--force-rebalance"]`); defaults to `process.argv.slice(2)`.
 */
export function runScreenCli(argv: readonly string[] = process.argv.slice(2)): void {
  let explicitAsOf: string | undefined;
  try {
    explicitAsOf = parseOptionalYmdFromArgv(argv, "--date");
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(msg);
    process.exitCode = 1;
    return;
  }

  const tIdx = argv.indexOf("--ticker");
  const raw = tIdx >= 0 ? argv[tIdx + 1] : undefined;
  if (raw !== undefined && raw.length > 0) {
    const ticker = raw.toUpperCase();
    const config = getConfig();
    const db = new Database(config.DB_PATH);
    try {
      initSchema(db);
      const rows = db
        .prepare(
          `SELECT date, close, volume FROM daily_prices WHERE ticker = ? ORDER BY date ASC`,
        )
        .all(ticker) as Array<{ date: string; close: number; volume: number }>;
      if (rows.length === 0) {
        console.log("HOLD");
        return;
      }

      let rowsThrough = rows;
      let qqqAsOf: string;
      if (explicitAsOf !== undefined) {
        qqqAsOf = resolveScreenAsOfDate(db, explicitAsOf);
        rowsThrough = rows.filter((r) => r.date <= qqqAsOf);
        if (rowsThrough.length === 0) {
          console.error(`screen: no ${ticker} bars on or before --date=${qqqAsOf}`);
          process.exitCode = 1;
          return;
        }
      } else {
        qqqAsOf = rows[rows.length - 1]!.date;
      }

      const qqqRows = db
        .prepare(
          `SELECT close FROM daily_prices WHERE ticker = 'QQQ' AND date <= ? ORDER BY date ASC`,
        )
        .all(qqqAsOf) as Array<{ close: number }>;
      if (qqqRows.length === 0) {
        console.error("QQQ not found in daily_prices — required for regime filter");
        process.exitCode = 1;
        return;
      }
      const { signal } = generateSignal({
        close: rowsThrough.map((r) => r.close),
        volume: rowsThrough.map((r) => r.volume),
        qqqCloses: qqqRows.map((r) => r.close),
        thresholds: buildSignalThresholdsFromConfig(),
        positionOpen: false,
      });
      console.log(signal === "BUY" ? "BUY" : "HOLD");
    } finally {
      db.close();
    }
  } else {
    const config = getConfig();
    const db = new Database(config.DB_PATH);
    try {
      initSchema(db);
      const mode = detectRunMode({ argv });
      runLiveScreen(db, mode, { asOf: explicitAsOf });
    } finally {
      db.close();
    }
  }
}

/** Stop-day path only: trailing stops, high-water replay, max-hold / stop-out → SELL + close (no rebalance BUYs). */
export function runExecuteStopsCli(argv: readonly string[] = process.argv.slice(2)): void {
  let explicitAsOf: string | undefined;
  try {
    explicitAsOf = parseOptionalYmdFromArgv(argv, "--date");
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(msg);
    process.exitCode = 1;
    return;
  }

  const dryRun = argv.includes("--dry-run");
  const config = getConfig();
  if (dryRun) {
    const dbPath = path.isAbsolute(config.DB_PATH)
      ? config.DB_PATH
      : path.resolve(process.cwd(), config.DB_PATH);
    if (!fs.existsSync(dbPath)) {
      console.error(`execute-stops: --dry-run needs an existing DB, not found: ${dbPath}`);
      process.exitCode = 1;
      return;
    }
    const db = openCueDbReadonly(config.DB_PATH);
    try {
      runLiveScreen(db, "stop", { asOf: explicitAsOf, dryRun: true });
    } finally {
      db.close();
    }
    return;
  }

  const db = new Database(config.DB_PATH);
  try {
    initSchema(db);
    runLiveScreen(db, "stop", { asOf: explicitAsOf });
  } finally {
    db.close();
  }
}

const isMain =
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1] ?? "");

if (isMain) {
  runScreenCli();
}
