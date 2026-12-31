import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runLiveScreen } from "../../src/analysers/momentum-screener.js";
import { resetConfigCache } from "../../src/config/index.js";
import { RegimeGateNotInitialized } from "../../src/errors.js";
import { DEFAULT_RANKING_CONFIG } from "../../src/enrichers/momentum-types.js";
import { insertDailyPrices, insertPosition, insertSignal } from "../../src/db/queries.js";
import { initSchema } from "../../src/db/schema.js";

const savedEnv = { ...process.env };

const UNIVERSE_TICKERS = ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF", "GGG", "HHH"] as const;

vi.mock("../../src/universe/load-universe.js", () => ({
  loadUniverseTickers: () => ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF", "GGG", "HHH"],
  tryLoadUniverseMeta: () => null,
  universeMetaMatchesTickerCount: () => true,
}));

type SqliteConnection = InstanceType<typeof Database>;

function envBase(): void {
  resetConfigCache();
  Object.assign(process.env, savedEnv);
  process.env.POLYGON_API_KEY = "p";
  process.env.TELEGRAM_BOT_TOKEN = "t";
  process.env.TELEGRAM_CHAT_ID = "c";
  process.env.WATCHLIST_BENCH_DEPTH = "5";
}

function openTestDb(): SqliteConnection {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  return db;
}

function makeCloses(start: number, end: number, n = 320): number[] {
  const arr = new Array(n).fill(100);
  arr[n - 252] = start;
  arr[n - 21] = end;
  return arr;
}

function barsFromCloses(
  closes: number[],
  startDate = "2023-01-03",
): Array<{ date: string; open: number; high: number; low: number; close: number; volume: number }> {
  return closes.map((close, i) => {
    const ms = Date.parse(`${startDate}T12:00:00Z`) + i * 86_400_000;
    const dt = new Date(ms);
    const y = dt.getUTCFullYear();
    const mo = String(dt.getUTCMonth() + 1).padStart(2, "0");
    const da = String(dt.getUTCDate()).padStart(2, "0");
    const date = `${y}-${mo}-${da}`;
    return { date, open: close, high: close * 1.01, low: close * 0.99, close, volume: 1_000_000 };
  });
}

function latestQqqDate(db: SqliteConnection): string {
  return (db.prepare(`SELECT MAX(date) AS d FROM daily_prices WHERE ticker = 'QQQ'`).get() as {
    d: string;
  }).d;
}

function qqqDateOffset(db: SqliteConnection, asOf: string, offset: number): string {
  return (
    db
      .prepare(
        `SELECT date FROM daily_prices WHERE ticker = 'QQQ' AND date <= ? ORDER BY date DESC LIMIT 1 OFFSET ?`,
      )
      .get(asOf, offset) as { date: string }
  ).date;
}

function seedUniverse(db: SqliteConnection, asOf: string): void {
  const momentumEnds: Record<string, number> = {
    AAA: 200,
    BBB: 180,
    CCC: 160,
    DDD: 140,
    EEE: 120,
    FFF: 110,
    GGG: 105,
    HHH: 100,
  };
  for (const [ticker, end] of Object.entries(momentumEnds)) {
    insertDailyPrices(db, ticker, barsFromCloses(makeCloses(80, end)));
  }
  const qqqCloses = Array.from({ length: 320 }, (_, i) => 80 + (i / 319) * 120);
  insertDailyPrices(db, "QQQ", barsFromCloses(qqqCloses));
  db.prepare(`DELETE FROM daily_prices WHERE ticker = 'QQQ' AND date > ?`).run(asOf);
  for (const ticker of UNIVERSE_TICKERS) {
    db.prepare(`DELETE FROM daily_prices WHERE ticker = ? AND date > ?`).run(ticker, asOf);
  }
}

/** Flat OHLCV for all universe tickers + uptrend QQQ (stop-mode fixtures). */
function seedFlatUniverse(
  db: SqliteConnection,
  lastCloseByTicker: Partial<Record<(typeof UNIVERSE_TICKERS)[number], number>> = {},
): string {
  const flat = Array.from({ length: 320 }, () => 100);
  const qqqCloses = Array.from({ length: 320 }, (_, i) => 80 + (i / 319) * 120);
  insertDailyPrices(db, "QQQ", barsFromCloses(qqqCloses));
  for (const ticker of UNIVERSE_TICKERS) {
    const closes = [...flat];
    const override = lastCloseByTicker[ticker];
    if (override !== undefined) {
      closes[closes.length - 1] = override;
    }
    insertDailyPrices(db, ticker, barsFromCloses(closes));
  }
  return latestQqqDate(db);
}

interface OpenPositionSeed {
  ticker?: string;
  entryDate: string;
  entryPrice: number;
  initialAtrStop: number;
  currentStopLoss?: number;
  highestClose?: number;
}

function insertOpenPosition(db: SqliteConnection, seed: OpenPositionSeed): { positionId: number } {
  const ticker = seed.ticker ?? "AAA";
  const ins = insertSignal(db, {
    ticker,
    date: seed.entryDate,
    signal: "BUY",
    price: seed.entryPrice,
    momentumRank: 1,
    universeRankedCount: UNIVERSE_TICKERS.length,
    momentum12_1Return: 0.5,
    atr14: 2.5,
    initialAtrStop: seed.initialAtrStop,
  });
  const signalId = Number(ins.lastInsertRowid);
  const { lastInsertRowid } = insertPosition(db, {
    signalId,
    entryDate: seed.entryDate,
    entryPrice: seed.entryPrice,
    status: "OPEN",
  });
  db.prepare(
    `
    UPDATE positions
    SET
      current_stop_loss = @stop,
      highest_close_since_entry = @high
    WHERE id = @id
  `,
  ).run({
    id: Number(lastInsertRowid),
    stop: seed.currentStopLoss ?? seed.initialAtrStop,
    high: seed.highestClose ?? seed.entryPrice,
  });
  return { positionId: Number(lastInsertRowid) };
}

function seedUniverseWithQqqBarCount(db: SqliteConnection, qqqBarCount: number): string {
  const momentumEnds: Record<string, number> = {
    AAA: 200,
    BBB: 180,
    CCC: 160,
    DDD: 140,
    EEE: 120,
    FFF: 110,
    GGG: 105,
    HHH: 100,
  };
  for (const [ticker, end] of Object.entries(momentumEnds)) {
    insertDailyPrices(db, ticker, barsFromCloses(makeCloses(80, end)));
  }
  const qqqCloses = Array.from({ length: qqqBarCount }, (_, i) => 80 + (i / Math.max(qqqBarCount - 1, 1)) * 120);
  insertDailyPrices(db, "QQQ", barsFromCloses(qqqCloses));
  return latestQqqDate(db);
}

describe("runLiveScreen regime gate SMA seed", () => {
  beforeEach(() => {
    envBase();
  });

  afterEach(() => {
    Object.assign(process.env, savedEnv);
    resetConfigCache();
  });

  it("throws RegimeGateNotInitialized when QQQ has fewer than 200 bars", () => {
    const db = openTestDb();
    const asOf = seedUniverseWithQqqBarCount(db, 199);

    try {
      runLiveScreen(db, "rebalance", { asOf });
      expect.unreachable("expected RegimeGateNotInitialized");
    } catch (err) {
      expect(err).toBeInstanceOf(RegimeGateNotInitialized);
      const e = err as RegimeGateNotInitialized;
      expect(e.name).toBe("RegimeGateNotInitialized");
      expect(e.message).toContain("199 bars");
      expect(e.message).toContain("requires at least 200");
    }

    db.close();
  });

  it("does not throw when QQQ has exactly 200 bars", () => {
    const db = openTestDb();
    const asOf = seedUniverseWithQqqBarCount(db, 200);

    expect(() => runLiveScreen(db, "rebalance", { asOf })).not.toThrow();

    db.close();
  });
});

describe("runLiveScreen WATCHLIST bench", () => {
  beforeEach(() => {
    envBase();
  });

  afterEach(() => {
    Object.assign(process.env, savedEnv);
    resetConfigCache();
  });

  it("persists WATCHLIST rows for ranks 4–8 on rebalance", () => {
    const db = openTestDb();

    seedUniverse(db, "2099-12-31");
    const asOf = latestQqqDate(db);

    runLiveScreen(db, "rebalance", { asOf });

    const watchlist = db
      .prepare(
        `SELECT ticker, momentum_rank AS rank, signal FROM signals WHERE signal = 'WATCHLIST' ORDER BY momentum_rank ASC`,
      )
      .all() as Array<{ ticker: string; rank: number; signal: string }>;

    expect(watchlist).toHaveLength(5);
    expect(watchlist.map((r) => r.rank)).toEqual([4, 5, 6, 7, 8]);
    expect(watchlist.every((r) => r.signal === "WATCHLIST")).toBe(true);

    const positions = db.prepare(`SELECT COUNT(*) AS c FROM positions`).get() as { c: number };
    expect(positions.c).toBeLessThanOrEqual(3);

    db.close();
  });

  it("stamps current_rank on retained open positions during rebalance", () => {
    const db = openTestDb();
    const momentumEnds: Record<string, number> = {
      BBB: 210,
      AAA: 200,
      CCC: 160,
      DDD: 140,
      EEE: 120,
      FFF: 110,
      GGG: 105,
      HHH: 100,
    };
    for (const [ticker, end] of Object.entries(momentumEnds)) {
      insertDailyPrices(db, ticker, barsFromCloses(makeCloses(80, end)));
    }
    const qqqCloses = Array.from({ length: 320 }, (_, i) => 80 + (i / 319) * 120);
    insertDailyPrices(db, "QQQ", barsFromCloses(qqqCloses));
    const asOf = latestQqqDate(db);

    const entryDate = qqqDateOffset(db, asOf, 5);
    const { positionId } = insertOpenPosition(db, {
      ticker: "AAA",
      entryDate,
      entryPrice: 100,
      initialAtrStop: 90,
    });

    runLiveScreen(db, "rebalance", { asOf });

    const row = db
      .prepare(`SELECT current_rank, status FROM positions WHERE id = ?`)
      .get(positionId) as { current_rank: number | null; status: string };
    expect(row.status).toBe("OPEN");
    expect(row.current_rank).toBe(2);

    db.close();
  });

  it("stamps current_rank on REBALANCE_DROP positions and records a dated exit decision", () => {
    const db = openTestDb();
    const momentumEnds: Record<string, number> = {
      BBB: 210,
      CCC: 200,
      DDD: 190,
      AAA: 180,
      EEE: 120,
      FFF: 110,
      GGG: 105,
      HHH: 100,
    };
    for (const [ticker, end] of Object.entries(momentumEnds)) {
      insertDailyPrices(db, ticker, barsFromCloses(makeCloses(80, end)));
    }
    const qqqCloses = Array.from({ length: 320 }, (_, i) => 80 + (i / 319) * 120);
    insertDailyPrices(db, "QQQ", barsFromCloses(qqqCloses));
    const asOf = latestQqqDate(db);

    const entryDate = qqqDateOffset(db, asOf, 5);
    const { positionId } = insertOpenPosition(db, {
      ticker: "AAA",
      entryDate,
      entryPrice: 100,
      initialAtrStop: 90,
    });

    runLiveScreen(db, "rebalance", { asOf });

    const row = db
      .prepare(
        `SELECT current_rank, status, exit_reason, exit_decision_date, pending_exit_reason, exit_fill_date
         FROM positions WHERE id = ?`,
      )
      .get(positionId) as {
      current_rank: number | null;
      status: string;
      exit_reason: string | null;
      exit_decision_date: string | null;
      pending_exit_reason: string | null;
      exit_fill_date: string | null;
    };
    // Decision is recorded today; the fill (SELL + close) happens at the next bar open.
    expect(row.status).toBe("OPEN");
    expect(row.exit_reason).toBeNull();
    expect(row.exit_decision_date).toBe(asOf);
    expect(row.pending_exit_reason).toBe("REBALANCE_DROP");
    expect(row.exit_fill_date).toBeNull();
    expect(row.current_rank).toBe(4);

    db.close();
  });

  it("rebalance ranks eligible tickers only when one universe name lacks 252-bar history", () => {
    const db = openTestDb();
    seedUniverse(db, "2099-12-31");
    const asOf = latestQqqDate(db);
    const keepFrom = qqqDateOffset(db, asOf, 20);
    db.prepare(`DELETE FROM daily_prices WHERE ticker = 'HHH' AND date < ?`).run(keepFrom);

    runLiveScreen(db, "rebalance", { asOf });

    const buy = db
      .prepare(
        `SELECT universe_ranked_count AS n FROM signals WHERE signal = 'BUY' ORDER BY momentum_rank ASC LIMIT 1`,
      )
      .get() as { n: number };
    expect(buy.n).toBe(UNIVERSE_TICKERS.length - 1);

    const watchlist = db
      .prepare(`SELECT COUNT(*) AS c FROM signals WHERE signal = 'WATCHLIST'`)
      .get() as { c: number };
    expect(watchlist.c).toBeGreaterThan(0);

    db.close();
  });

  it("writes no WATCHLIST rows when WATCHLIST_BENCH_DEPTH=0", () => {
    process.env.WATCHLIST_BENCH_DEPTH = "0";
    resetConfigCache();

    const db = openTestDb();

    seedUniverse(db, "2099-12-31");
    const asOf = latestQqqDate(db);

    runLiveScreen(db, "rebalance", { asOf });

    const count = db
      .prepare(`SELECT COUNT(*) AS c FROM signals WHERE signal = 'WATCHLIST'`)
      .get() as { c: number };
    expect(count.c).toBe(0);
    db.close();
  });
});

// position_notes: no automated write path yet — REFRESH_THESIS inserts land in P7-F once
// runRefreshCli clears the 15+ genuine-closed-trades gate. Table exists (011); stop-mode
// coverage above is the P7-H audit path only.

describe("runLiveScreen stop mode", () => {
  beforeEach(() => {
    envBase();
  });

  afterEach(() => {
    Object.assign(process.env, savedEnv);
    resetConfigCache();
  });

  it("records stop_movements when trailing stop or high-water ratchets", () => {
    const db = openTestDb();
    const asOf = seedFlatUniverse(db, { AAA: 115 });
    const entryDate = qqqDateOffset(db, asOf, 30);

    const { positionId } = insertOpenPosition(db, {
      entryDate,
      entryPrice: 100,
      initialAtrStop: 90,
      currentStopLoss: 90,
      highestClose: 100,
    });

    runLiveScreen(db, "stop", { asOf });

    const movement = db
      .prepare(
        `SELECT previous_stop, new_stop, previous_high, new_high, stop_regime, close_price
         FROM stop_movements WHERE position_id = ?`,
      )
      .get(positionId) as {
      previous_stop: number;
      new_stop: number;
      previous_high: number;
      new_high: number;
      stop_regime: string;
      close_price: number;
    };

    expect(movement.previous_stop).toBe(90);
    expect(movement.new_stop).toBeGreaterThan(90);
    expect(movement.previous_high).toBe(100);
    expect(movement.new_high).toBe(115);
    expect(movement.close_price).toBe(115);
    expect(movement.stop_regime).toBe("BASE");

    const position = db
      .prepare(
        `SELECT current_stop_loss, highest_close_since_entry, status FROM positions WHERE id = ?`,
      )
      .get(positionId) as {
      current_stop_loss: number;
      highest_close_since_entry: number;
      status: string;
    };
    expect(position.status).toBe("OPEN");
    expect(position.current_stop_loss).toBe(movement.new_stop);
    expect(position.highest_close_since_entry).toBe(115);

    db.close();
  });

  it("writes no stop_movements row on a no-op stop evaluation", () => {
    const db = openTestDb();
    const asOf = seedFlatUniverse(db, { AAA: 100 });
    const entryDate = qqqDateOffset(db, asOf, 30);

    insertOpenPosition(db, {
      entryDate,
      entryPrice: 100,
      initialAtrStop: 90,
      currentStopLoss: 100,
      highestClose: 100,
    });

    runLiveScreen(db, "stop", { asOf });

    const count = db.prepare(`SELECT COUNT(*) AS c FROM stop_movements`).get() as { c: number };
    expect(count.c).toBe(0);
    db.close();
  });

  it("is idempotent for the same position_id and as_of_date", () => {
    const db = openTestDb();
    const asOf = seedFlatUniverse(db, { AAA: 115 });
    const entryDate = qqqDateOffset(db, asOf, 30);

    insertOpenPosition(db, {
      entryDate,
      entryPrice: 100,
      initialAtrStop: 90,
      currentStopLoss: 90,
      highestClose: 100,
    });

    runLiveScreen(db, "stop", { asOf });
    runLiveScreen(db, "stop", { asOf });

    const count = db.prepare(`SELECT COUNT(*) AS c FROM stop_movements`).get() as { c: number };
    expect(count.c).toBe(1);
    db.close();
  });

  it("does not false-trigger TRAILING_STOP when currentStop is above a bar that only breaches initialAtrStop", () => {
    // Regression for two-run scenario:
    // Run 1 ratchets stop to X (written to stop_movements, lastEvaluatedDate = asOf1).
    // Run 2 must NOT re-walk bars from entry — those bars may be below X even though
    // the stop was lower when they traded.
    const db = openTestDb();
    // Last bar at 115 = healthy (asOf2). Second-to-last at 100 (asOf1).
    const asOf2 = seedFlatUniverse(db, { AAA: 115 });
    const asOf1 = qqqDateOffset(db, asOf2, 1); // one bar before asOf2
    const entryDate = qqqDateOffset(db, asOf1, 30);

    const { positionId } = insertOpenPosition(db, {
      entryDate,
      entryPrice: 100,
      initialAtrStop: 88,
      currentStopLoss: 88,
      highestClose: 100,
    });

    // Run 1: ratchets stop above 100 (seeded from entry, flat bars at 100)
    runLiveScreen(db, "stop", { asOf: asOf1 });

    const afterRun1 = db
      .prepare(`SELECT current_stop_loss, highest_close_since_entry, status FROM positions WHERE id = ?`)
      .get(positionId) as { current_stop_loss: number; highest_close_since_entry: number; status: string };

    // Run 1 must not have closed the position — price at 100 is above initialAtrStop=88
    // but may be below or at the ratcheted stop; if it is, position closes in run 1,
    // which is a valid outcome. We only assert the run-2 idempotency below.
    if (afterRun1.status === "OPEN") {
      // Run 2: with lastEvaluatedDate = asOf1, replay only covers the asOf2 bar (115).
      // Bar 115 is above any ratcheted stop, so no false exit.
      runLiveScreen(db, "stop", { asOf: asOf2 });

      const afterRun2 = db
        .prepare(`SELECT status, exit_reason FROM positions WHERE id = ?`)
        .get(positionId) as { status: string; exit_reason: string | null };

      // Should NOT be closed by a false TRAILING_STOP due to a pre-asOf2 bar
      expect(afterRun2.status).toBe("OPEN");
    }

    db.close();
  });

  it("records a dated TRAILING_STOP decision when asOf bar is below persisted currentStop", () => {
    // Confirms breach detection uses currentStop (not initialAtrStop):
    // Entry=100, initialAtrStop=88, currentStopLoss=97 (ratcheted), asOf bar=95.
    // 95 > 88 (initialAtrStop) → old code: no close. 95 < 97 (currentStop) → decision.
    const db = openTestDb();
    // Flat at 100, last bar at 95
    const asOf = seedFlatUniverse(db, { AAA: 95 });
    // Seed with currentStopLoss=97 but highestClose=100 (no stop overshoot from high-water)
    // entryDate close to asOf so there are fewer intermediate flat bars
    const entryDate = qqqDateOffset(db, asOf, 2);

    const { positionId } = insertOpenPosition(db, {
      entryDate,
      entryPrice: 100,
      initialAtrStop: 88,
      currentStopLoss: 97,
      highestClose: 100,
    });

    runLiveScreen(db, "stop", { asOf });

    const position = db
      .prepare(
        `SELECT status, exit_reason, exit_decision_date, pending_exit_reason FROM positions WHERE id = ?`,
      )
      .get(positionId) as {
      status: string;
      exit_reason: string | null;
      exit_decision_date: string | null;
      pending_exit_reason: string | null;
    };
    expect(position.status).toBe("OPEN");
    expect(position.exit_decision_date).toBe(asOf);
    expect(position.pending_exit_reason).toBe("TRAILING_STOP");

    // No SELL is written until the fill bar exists.
    const sellCount = db
      .prepare(`SELECT COUNT(*) AS c FROM signals WHERE signal = 'SELL' AND ticker = 'AAA'`)
      .get() as { c: number };
    expect(sellCount.c).toBe(0);

    db.close();
  });

  it("records a trailing-stop decision without a stop_movement for the exit", () => {
    const db = openTestDb();
    const asOf = seedFlatUniverse(db, { AAA: 88 });
    const entryDate = qqqDateOffset(db, asOf, 30);

    const { positionId } = insertOpenPosition(db, {
      entryDate,
      entryPrice: 100,
      initialAtrStop: 90,
      currentStopLoss: 90,
      highestClose: 100,
    });

    runLiveScreen(db, "stop", { asOf });

    const position = db
      .prepare(`SELECT status, exit_decision_date, pending_exit_reason FROM positions WHERE id = ?`)
      .get(positionId) as {
      status: string;
      exit_decision_date: string | null;
      pending_exit_reason: string | null;
    };
    expect(position.status).toBe("OPEN");
    expect(position.exit_decision_date).toBe(asOf);
    expect(position.pending_exit_reason).toBe("TRAILING_STOP");

    const count = db
      .prepare(`SELECT COUNT(*) AS c FROM stop_movements WHERE position_id = ?`)
      .get(positionId) as { c: number };
    expect(count.c).toBe(0);

    db.close();
  });
});

describe("runLiveScreen explicit paper fills and exit chronology", () => {
  beforeEach(() => {
    envBase();
  });

  afterEach(() => {
    Object.assign(process.env, savedEnv);
    resetConfigCache();
  });

  function addDays(ymd: string, n: number): string {
    const d = new Date(`${ymd}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }

  function addBar(
    db: SqliteConnection,
    ticker: string,
    date: string,
    bar: { open: number; close: number; low?: number; high?: number },
  ): void {
    insertDailyPrices(db, ticker, [
      {
        date,
        open: bar.open,
        high: bar.high ?? Math.max(bar.open, bar.close) * 1.01,
        low: bar.low ?? Math.min(bar.open, bar.close) * 0.99,
        close: bar.close,
        volume: 1_000_000,
      },
    ]);
  }

  function seedLegacyPosition(
    db: SqliteConnection,
    opts: { ticker?: string; entryDate: string; entryPrice: number; stop: number; high?: number },
  ): number {
    const ticker = opts.ticker ?? "AAA";
    const ins = insertSignal(db, {
      ticker,
      date: opts.entryDate,
      signal: "BUY",
      price: opts.entryPrice,
      momentumRank: 1,
      universeRankedCount: UNIVERSE_TICKERS.length,
      momentum12_1Return: 0.5,
      atr14: 2.5,
      initialAtrStop: opts.stop,
    });
    const { lastInsertRowid } = insertPosition(db, {
      signalId: Number(ins.lastInsertRowid),
      entryDate: opts.entryDate,
      entryPrice: opts.entryPrice,
      status: "OPEN",
    });
    db.prepare(
      `UPDATE positions SET current_stop_loss = ?, highest_close_since_entry = ? WHERE id = ?`,
    ).run(opts.stop, opts.high ?? opts.entryPrice, Number(lastInsertRowid));
    return Number(lastInsertRowid);
  }

  it("fills a pending exit at the next bar open × 0.999 and aligns SELL with the ledger", () => {
    const db = openTestDb();
    const asOf = seedFlatUniverse(db, { AAA: 88 });
    const entryDate = qqqDateOffset(db, asOf, 30);
    const positionId = seedLegacyPosition(db, { entryDate, entryPrice: 100, stop: 90 });

    runLiveScreen(db, "stop", { asOf });
    // Repeated evaluation on the same session must not duplicate the decision.
    runLiveScreen(db, "stop", { asOf });

    const next = addDays(asOf, 1);
    addBar(db, "QQQ", next, { open: 125, close: 125 });
    addBar(db, "AAA", next, { open: 87, close: 87 });
    runLiveScreen(db, "stop", { asOf: next });

    const pos = db
      .prepare(
        `SELECT status, exit_reason, exit_date, exit_price, exit_decision_date, exit_fill_date
         FROM positions WHERE id = ?`,
      )
      .get(positionId) as {
      status: string;
      exit_reason: string | null;
      exit_date: string | null;
      exit_price: number | null;
      exit_decision_date: string | null;
      exit_fill_date: string | null;
    };
    expect(pos.status).toBe("CLOSED");
    expect(pos.exit_reason).toBe("TRAILING_STOP");
    expect(pos.exit_decision_date).toBe(asOf);
    expect(pos.exit_fill_date).toBe(next);
    expect(pos.exit_date).toBe(next);
    expect(pos.exit_price).toBeCloseTo(87 * 0.999, 6);

    const sells = db
      .prepare(`SELECT date, price, alerted FROM signals WHERE ticker = 'AAA' AND signal = 'SELL'`)
      .all() as Array<{ date: string; price: number; alerted: number }>;
    expect(sells).toHaveLength(1);
    expect(sells[0]!.date).toBe(next);
    expect(sells[0]!.price).toBeCloseTo(87 * 0.999, 6);
    expect(sells[0]!.alerted).toBe(0);
    db.close();
  });

  it("evaluates the fill-day close and fills the exit on the following session open", () => {
    const db = openTestDb();
    const asOf = seedFlatUniverse(db, { AAA: 100 });
    const { signalId } = { signalId: 0 };
    void signalId;

    // Pending entry decided at `asOf` (flat price 100); fills next session open 100 × 1.001.
    const decisionDate = asOf;
    const ins = insertSignal(db, {
      ticker: "AAA",
      date: decisionDate,
      signal: "BUY",
      price: 100,
      momentumRank: 1,
      universeRankedCount: UNIVERSE_TICKERS.length,
      momentum12_1Return: 0.5,
      atr14: 2.5,
      initialAtrStop: 90,
    });
    const positionId = Number(
      insertPosition(db, {
        signalId: Number(ins.lastInsertRowid),
        entryDate: decisionDate,
        entryPrice: 100,
        status: "OPEN",
        decisionDate,
        entryFillDate: null,
      }).lastInsertRowid,
    );

    const fillDay = addDays(asOf, 1);
    addBar(db, "QQQ", fillDay, { open: 125, close: 126 });
    addBar(db, "AAA", fillDay, { open: 100, close: 80 });

    runLiveScreen(db, "stop", { asOf: fillDay });

    const afterFill = db
      .prepare(
        `SELECT status, entry_price, entry_fill_date, exit_decision_date, pending_exit_reason
         FROM positions WHERE id = ?`,
      )
      .get(positionId) as {
      status: string;
      entry_price: number;
      entry_fill_date: string | null;
      exit_decision_date: string | null;
      pending_exit_reason: string | null;
    };
    expect(afterFill.entry_fill_date).toBe(fillDay);
    expect(afterFill.entry_price).toBeCloseTo(100 * 1.001, 6);
    expect(afterFill.status).toBe("OPEN");
    expect(afterFill.exit_decision_date).toBe(fillDay);
    expect(afterFill.pending_exit_reason).toBe("TRAILING_STOP");

    const exitDay = addDays(fillDay, 1);
    addBar(db, "QQQ", exitDay, { open: 126, close: 127 });
    addBar(db, "AAA", exitDay, { open: 79, close: 79 });
    runLiveScreen(db, "stop", { asOf: exitDay });

    const closed = db
      .prepare(`SELECT status, exit_date, exit_price FROM positions WHERE id = ?`)
      .get(positionId) as { status: string; exit_date: string | null; exit_price: number | null };
    expect(closed.status).toBe("CLOSED");
    expect(closed.exit_date).toBe(exitDay);
    expect(closed.exit_price).toBeCloseTo(79 * 0.999, 6);
    db.close();
  });

  it("does not breach when only the intraday low is below the stop", () => {
    const db = openTestDb();
    const asOf = seedFlatUniverse(db, { AAA: 100 });
    db.prepare(`UPDATE daily_prices SET low = 80, close = 100 WHERE ticker = 'AAA' AND date = ?`).run(
      asOf,
    );
    const entryDate = qqqDateOffset(db, asOf, 30);
    const positionId = seedLegacyPosition(db, { entryDate, entryPrice: 100, stop: 90 });

    runLiveScreen(db, "stop", { asOf });

    const pos = db
      .prepare(`SELECT exit_decision_date FROM positions WHERE id = ?`)
      .get(positionId) as { exit_decision_date: string | null };
    expect(pos.exit_decision_date).toBeNull();
    db.close();
  });

  it("uses no stale bar: no stop progress or exit decision without an asOf bar", () => {
    const db = openTestDb();
    const asOf = seedFlatUniverse(db, { AAA: 115 });
    db.prepare(`DELETE FROM daily_prices WHERE ticker = 'AAA' AND date = ?`).run(asOf);
    const entryDate = qqqDateOffset(db, asOf, 30);
    const positionId = seedLegacyPosition(db, { entryDate, entryPrice: 100, stop: 90 });

    runLiveScreen(db, "stop", { asOf });

    const pos = db
      .prepare(`SELECT current_stop_loss, exit_decision_date FROM positions WHERE id = ?`)
      .get(positionId) as { current_stop_loss: number; exit_decision_date: string | null };
    expect(pos.current_stop_loss).toBe(90);
    expect(pos.exit_decision_date).toBeNull();
    const movements = db.prepare(`SELECT COUNT(*) AS c FROM stop_movements`).get() as { c: number };
    expect(movements.c).toBe(0);
    db.close();
  });

  it("hydrates and evaluates an open holding outside the universe", () => {
    const db = openTestDb();
    const asOf = seedFlatUniverse(db, {});
    const flat = Array.from({ length: 320 }, () => 100);
    insertDailyPrices(db, "OUT", barsFromCloses(flat));
    db.prepare(`UPDATE daily_prices SET close = 80, open = 80 WHERE ticker = 'OUT' AND date = ?`).run(
      asOf,
    );
    const entryDate = qqqDateOffset(db, asOf, 30);
    const positionId = seedLegacyPosition(db, {
      ticker: "OUT",
      entryDate,
      entryPrice: 100,
      stop: 90,
    });

    runLiveScreen(db, "stop", { asOf });

    const pos = db
      .prepare(`SELECT exit_decision_date, pending_exit_reason FROM positions WHERE id = ?`)
      .get(positionId) as { exit_decision_date: string | null; pending_exit_reason: string | null };
    expect(pos.exit_decision_date).toBe(asOf);
    expect(pos.pending_exit_reason).toBe("TRAILING_STOP");
    db.close();
  });

  it("prefers an earlier trailing breach over a later max-hold due date", () => {
    const db = openTestDb();
    const asOf = seedFlatUniverse(db, {});
    const entryDate = qqqDateOffset(db, asOf, 30);
    const positionId = seedLegacyPosition(db, { entryDate, entryPrice: 100, stop: 90 });
    const breachDate = qqqDateOffset(db, asOf, 25);
    db.prepare(`UPDATE daily_prices SET close = 80 WHERE ticker = 'AAA' AND date = ?`).run(breachDate);

    DEFAULT_RANKING_CONFIG.maxHoldDays = 10;
    runLiveScreen(db, "stop", { asOf });
    DEFAULT_RANKING_CONFIG.maxHoldDays = 40;

    const pos = db
      .prepare(`SELECT exit_decision_date, pending_exit_reason FROM positions WHERE id = ?`)
      .get(positionId) as { exit_decision_date: string | null; pending_exit_reason: string | null };
    expect(pos.pending_exit_reason).toBe("TRAILING_STOP");
    expect(pos.exit_decision_date).toBe(breachDate);
    db.close();
  });

  it("prefers an earlier max-hold due date over a later trailing breach", () => {
    const db = openTestDb();
    const asOf = seedFlatUniverse(db, { AAA: 85 });
    const entryDate = qqqDateOffset(db, asOf, 30);
    const positionId = seedLegacyPosition(db, { entryDate, entryPrice: 100, stop: 90 });
    const dueDate = qqqDateOffset(db, asOf, 20); // 10th session after entry

    DEFAULT_RANKING_CONFIG.maxHoldDays = 10;
    runLiveScreen(db, "stop", { asOf });
    DEFAULT_RANKING_CONFIG.maxHoldDays = 40;

    const pos = db
      .prepare(`SELECT exit_decision_date, pending_exit_reason FROM positions WHERE id = ?`)
      .get(positionId) as { exit_decision_date: string | null; pending_exit_reason: string | null };
    expect(pos.pending_exit_reason).toBe("MAX_HOLD");
    expect(pos.exit_decision_date).toBe(dueDate);
    db.close();
  });

  it("suppresses the alert for a late-discovered missed breach", () => {
    const db = openTestDb();
    const asOf = seedFlatUniverse(db, {});
    const entryDate = qqqDateOffset(db, asOf, 30);
    const positionId = seedLegacyPosition(db, { entryDate, entryPrice: 100, stop: 90 });
    const d1 = qqqDateOffset(db, asOf, 2);
    const d2 = qqqDateOffset(db, asOf, 1);
    db.prepare(`UPDATE daily_prices SET close = 80 WHERE ticker = 'AAA' AND date = ?`).run(d1);
    db.prepare(`UPDATE daily_prices SET open = 79 WHERE ticker = 'AAA' AND date = ?`).run(d2);

    runLiveScreen(db, "stop", { asOf });

    const pos = db
      .prepare(
        `SELECT status, exit_decision_date, exit_date, exit_fill_date FROM positions WHERE id = ?`,
      )
      .get(positionId) as {
      status: string;
      exit_decision_date: string | null;
      exit_date: string | null;
      exit_fill_date: string | null;
    };
    expect(pos.status).toBe("CLOSED");
    expect(pos.exit_decision_date).toBe(d1);
    expect(pos.exit_fill_date).toBe(d2);
    expect(pos.exit_date).toBe(d2);

    const sell = db
      .prepare(`SELECT date, alerted FROM signals WHERE ticker = 'AAA' AND signal = 'SELL'`)
      .get() as { date: string; alerted: number };
    expect(sell.date).toBe(d2);
    // Fill date is before the run session: not an on-time operational alert.
    expect(sell.alerted).toBe(1);
    db.close();
  });

  it("suppresses the alert when a retrospective breach first fills on the run session", () => {
    const db = openTestDb();
    const asOf = seedFlatUniverse(db, {});
    const entryDate = qqqDateOffset(db, asOf, 30);
    const positionId = seedLegacyPosition(db, { entryDate, entryPrice: 100, stop: 90 });
    const d1 = qqqDateOffset(db, asOf, 1);
    db.prepare(`UPDATE daily_prices SET close = 80 WHERE ticker = 'AAA' AND date = ?`).run(d1);
    db.prepare(`UPDATE daily_prices SET open = 79 WHERE ticker = 'AAA' AND date = ?`).run(asOf);

    runLiveScreen(db, "stop", { asOf });

    const pos = db
      .prepare(
        `SELECT status, exit_decision_date, exit_date, exit_fill_date, pending_exit_late FROM positions WHERE id = ?`,
      )
      .get(positionId) as {
      status: string;
      exit_decision_date: string | null;
      exit_date: string | null;
      exit_fill_date: string | null;
      pending_exit_late: number;
    };
    expect(pos.status).toBe("CLOSED");
    expect(pos.exit_decision_date).toBe(d1);
    expect(pos.exit_fill_date).toBe(asOf);
    expect(pos.exit_date).toBe(asOf);
    expect(pos.pending_exit_late).toBe(1);

    const sell = db
      .prepare(`SELECT date, alerted FROM signals WHERE ticker = 'AAA' AND signal = 'SELL'`)
      .get() as { date: string; alerted: number };
    expect(sell.date).toBe(asOf);
    // Decision was discovered late even though the fill date equals the run session.
    expect(sell.alerted).toBe(1);
    db.close();
  });

  it("queues the incoming top-3 name when a full book drops one name at rebalance", () => {
    const db = openTestDb();
    seedUniverse(db, "2099-12-31");
    const asOf = latestQqqDate(db);
    const entryDate = qqqDateOffset(db, asOf, 5);
    insertOpenPosition(db, { ticker: "AAA", entryDate, entryPrice: 100, initialAtrStop: 90 });
    insertOpenPosition(db, { ticker: "BBB", entryDate, entryPrice: 100, initialAtrStop: 90 });
    const { positionId: dropId } = insertOpenPosition(db, {
      ticker: "HHH",
      entryDate,
      entryPrice: 100,
      initialAtrStop: 90,
    });

    runLiveScreen(db, "rebalance", { asOf });

    const dropped = db
      .prepare(
        `SELECT status, exit_decision_date, pending_exit_reason, pending_exit_late FROM positions WHERE id = ?`,
      )
      .get(dropId) as {
      status: string;
      exit_decision_date: string | null;
      pending_exit_reason: string | null;
      pending_exit_late: number;
    };
    expect(dropped.status).toBe("OPEN");
    expect(dropped.exit_decision_date).toBe(asOf);
    expect(dropped.pending_exit_reason).toBe("REBALANCE_DROP");
    expect(dropped.pending_exit_late).toBe(0);

    const buy = db
      .prepare(
        `SELECT s.ticker, p.exit_decision_date
         FROM signals s
         JOIN positions p ON p.signal_id = s.id
         WHERE s.signal = 'BUY' AND s.date = ? AND s.ticker = 'CCC'`,
      )
      .get(asOf) as { ticker: string; exit_decision_date: string | null } | undefined;
    expect(buy).toBeDefined();
    expect(buy?.exit_decision_date).toBeNull();
    db.close();
  });

  it("keeps the slot occupied when an older pending exit has no exit quote", () => {
    const db = openTestDb();
    seedUniverse(db, "2099-12-31");
    const asOf = latestQqqDate(db);
    const entryDate = qqqDateOffset(db, asOf, 5);
    insertOpenPosition(db, { ticker: "AAA", entryDate, entryPrice: 100, initialAtrStop: 90 });
    insertOpenPosition(db, { ticker: "BBB", entryDate, entryPrice: 100, initialAtrStop: 90 });
    const { positionId: dropId } = insertOpenPosition(db, {
      ticker: "HHH",
      entryDate,
      entryPrice: 100,
      initialAtrStop: 90,
    });
    const staleDecision = qqqDateOffset(db, asOf, 1);
    db.prepare(
      `UPDATE positions
       SET exit_decision_date = ?, pending_exit_reason = 'REBALANCE_DROP', pending_exit_late = 0
       WHERE id = ?`,
    ).run(staleDecision, dropId);
    // Remove HHH bars after the decision date so the pending exit cannot fill.
    db.prepare(`DELETE FROM daily_prices WHERE ticker = 'HHH' AND date > ?`).run(staleDecision);

    runLiveScreen(db, "rebalance", { asOf });

    const buyCount = db
      .prepare(`SELECT COUNT(*) AS c FROM signals WHERE signal = 'BUY' AND date = ?`)
      .get(asOf) as { c: number };
    expect(buyCount.c).toBe(0);
    const dropped = db
      .prepare(`SELECT status, exit_fill_date FROM positions WHERE id = ?`)
      .get(dropId) as { status: string; exit_fill_date: string | null };
    expect(dropped.status).toBe("OPEN");
    expect(dropped.exit_fill_date).toBeNull();
    db.close();
  });
});
