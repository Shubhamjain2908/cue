import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

import {
  extractDashboardPayloadFromDb,
  getLivePerformanceByExitReason,
  getLivePerformanceSummary,
  getMomentumBacktestSummary,
  listBuySignalsReadyToAlert,
} from "../../src/briefing/queries.js";
import {
  insertDailyPrices,
  insertEnrichmentStub,
  insertPosition,
  insertSignal,
} from "../../src/db/queries.js";
import { initSchema } from "../../src/db/schema.js";
import { openShadowDb, seedShadowBriefingFixture } from "../shadow-fixtures.js";

type SqliteConnection = InstanceType<typeof Database>;

function openMemoryDb(): SqliteConnection {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  return db;
}

function insertBacktestRunRow(
  db: SqliteConnection,
  row: {
    runDate: string;
    strategy: string;
    cagr: number;
    sharpeRatio: number;
    maxDrawdown: number;
    expectancy: number;
    winRate: number;
    totalTrades: number;
    windowLabel?: string | null;
    locked?: number;
  },
): void {
  db.prepare(
    `
    INSERT INTO backtest_runs (
      run_date, from_date, to_date, cagr, max_drawdown, win_rate, sharpe_ratio,
      total_trades, benchmark_cagr, expectancy, strategy, window_label, locked
    ) VALUES (
      @runDate, '2020-01-01', '2026-01-01', @cagr, @maxDrawdown, @winRate, @sharpeRatio,
      @totalTrades, 0, @expectancy, @strategy, @windowLabel, @locked
    )
  `,
  ).run({
    runDate: row.runDate,
    strategy: row.strategy,
    cagr: row.cagr,
    maxDrawdown: row.maxDrawdown,
    winRate: row.winRate,
    sharpeRatio: row.sharpeRatio,
    totalTrades: row.totalTrades,
    expectancy: row.expectancy,
    windowLabel: row.windowLabel ?? null,
    locked: row.locked ?? 0,
  });
}

describe("listBuySignalsReadyToAlert", () => {
  it("returns failed enrichment with literal stub rationale and enrichmentStatus", () => {
    const db = openMemoryDb();
    const ins = insertSignal(db, {
      ticker: "FAIL",
      date: "2024-06-10",
      signal: "BUY",
      price: 100,
      momentumRank: 1,
      universeRankedCount: 10,
      momentum12_1Return: 0.5,
      atr14: 2.5,
      initialAtrStop: 90,
    });
    const signalId = Number(ins.lastInsertRowid);
    insertEnrichmentStub(db, { signalId, status: "TIMEOUT" });

    const pending = listBuySignalsReadyToAlert(db);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.id).toBe(signalId);
    expect(pending[0]!.rationale).toBe("[enrichment unavailable]");
    expect(pending[0]!.enrichmentStatus).toBe("TIMEOUT");

    db.close();
  });
});

describe("getMomentumBacktestSummary", () => {
  it("selects latest locked MOMENTUM run, not a newer unlocked extended run", () => {
    const db = openMemoryDb();

    insertBacktestRunRow(db, {
      runDate: "2026-05-19",
      strategy: "MOMENTUM",
      cagr: 21.39,
      sharpeRatio: 1.162,
      maxDrawdown: 11.54,
      expectancy: 4.78,
      winRate: 52.2,
      totalTrades: 103,
      windowLabel: "2023-2025 (bull)",
      locked: 1,
    });
    insertBacktestRunRow(db, {
      runDate: "2026-05-25",
      strategy: "MOMENTUM",
      cagr: 18.0,
      sharpeRatio: 0.956,
      maxDrawdown: 14.0,
      expectancy: 3.5,
      winRate: 50,
      totalTrades: 120,
      windowLabel: "2022-2025 (extended)",
      locked: 0,
    });
    insertBacktestRunRow(db, {
      runDate: "2026-05-26",
      strategy: "GARP_RESEARCH",
      cagr: 1.1,
      sharpeRatio: -0.778,
      maxDrawdown: 6.56,
      expectancy: 0.5,
      winRate: 40,
      totalTrades: 9,
    });

    const summary = getMomentumBacktestSummary(db);

    expect(summary).not.toBeNull();
    expect(summary!.strategy).toBe("MOMENTUM");
    expect(summary!.window_label).toBe("2023-2025 (bull)");
    expect(summary!.run_date).toBe("2026-05-19");
    expect(summary!.cagr).toBeCloseTo(0.2139, 4);
    expect(summary!.sharpe).toBeCloseTo(1.162, 3);
    expect(summary!.max_drawdown).toBeCloseTo(0.1154, 4);
    expect(summary!.expectancy).toBeCloseTo(0.0478, 4);
    expect(summary!.total_trades).toBe(103);

    db.close();
  });

  it("returns null when no locked MOMENTUM runs exist", () => {
    const db = openMemoryDb();

    insertBacktestRunRow(db, {
      runDate: "2026-05-25",
      strategy: "MOMENTUM",
      cagr: 18.0,
      sharpeRatio: 0.956,
      maxDrawdown: 14.0,
      expectancy: 3.5,
      winRate: 50,
      totalTrades: 120,
      windowLabel: "2022-2025 (extended)",
      locked: 0,
    });
    insertBacktestRunRow(db, {
      runDate: "2026-05-20",
      strategy: "GARP_RESEARCH",
      cagr: 1.1,
      sharpeRatio: -0.778,
      maxDrawdown: 6.56,
      expectancy: 0.5,
      winRate: 40,
      totalTrades: 9,
    });

    expect(getMomentumBacktestSummary(db)).toBeNull();
    db.close();
  });
});

function bar(date: string, close: number) {
  return { date, open: close, high: close, low: close, close, volume: 1_000_000 };
}

describe("extractDashboardPayloadFromDb", () => {
  it("counts days_held as trading sessions after entry_date, not calendar days", () => {
    const db = openMemoryDb();
    const entryDate = "2024-06-03";

    const ins = insertSignal(db, {
      ticker: "TEST",
      date: entryDate,
      signal: "BUY",
      price: 100,
      momentumRank: 1,
      universeRankedCount: 10,
      momentum12_1Return: 0.5,
      atr14: 2.5,
      initialAtrStop: 90,
    });
    insertPosition(db, {
      signalId: Number(ins.lastInsertRowid),
      entryDate,
      entryPrice: 100,
      status: "OPEN",
    });

    insertDailyPrices(db, "TEST", [
      bar(entryDate, 100),
      bar("2024-06-04", 101),
      bar("2024-06-05", 102),
      bar("2024-06-06", 103),
    ]);
    insertDailyPrices(db, "QQQ", [bar("2024-06-06", 400)]);

    const payload = extractDashboardPayloadFromDb(db);
    expect(payload.open_positions).toHaveLength(1);
    expect(payload.open_positions[0]!.days_held).toBe(3);

    const calendarDays = db
      .prepare(`SELECT CAST(julianday('now') - julianday(@entryDate) AS INTEGER) AS n`)
      .get({ entryDate }) as { n: number };
    expect(payload.open_positions[0]!.days_held).not.toBe(calendarDays.n);

    db.close();
  });

  it("returns current_rank and momentum_rank independently on open positions", () => {
    const db = openMemoryDb();
    const entryDate = "2024-06-03";

    const ins = insertSignal(db, {
      ticker: "TEST",
      date: entryDate,
      signal: "BUY",
      price: 100,
      momentumRank: 1,
      universeRankedCount: 10,
      momentum12_1Return: 0.5,
      atr14: 2.5,
      initialAtrStop: 90,
    });
    const pos = insertPosition(db, {
      signalId: Number(ins.lastInsertRowid),
      entryDate,
      entryPrice: 100,
      status: "OPEN",
    });
    db.prepare(`UPDATE positions SET current_rank = 3 WHERE id = @id`).run({
      id: Number(pos.lastInsertRowid),
    });

    insertDailyPrices(db, "TEST", [bar(entryDate, 100), bar("2024-06-06", 102)]);
    insertDailyPrices(db, "QQQ", [bar("2024-06-06", 400)]);

    const payload = extractDashboardPayloadFromDb(db);
    expect(payload.open_positions).toHaveLength(1);
    expect(payload.open_positions[0]!.current_rank).toBe(3);
    expect(payload.open_positions[0]!.momentum_rank).toBe(1);

    db.close();
  });

  it("returns alerted_at on recent_signals and null when not yet alerted", () => {
    const db = openMemoryDb();
    const alertedAt = "2026-06-07 09:15:00";

    const alerted = insertSignal(db, {
      ticker: "ALRT",
      date: "2026-06-05",
      signal: "BUY",
      price: 50,
      momentumRank: 2,
      universeRankedCount: 20,
      momentum12_1Return: 0.3,
      atr14: 1.5,
      initialAtrStop: 45,
    });
    db.prepare(`UPDATE signals SET alerted = 1, alerted_at = @alertedAt WHERE id = @id`).run({
      id: Number(alerted.lastInsertRowid),
      alertedAt,
    });

    insertSignal(db, {
      ticker: "PEND",
      date: "2026-06-04",
      signal: "BUY",
      price: 40,
      momentumRank: 5,
      universeRankedCount: 20,
      momentum12_1Return: 0.2,
      atr14: 1.2,
      initialAtrStop: 36,
    });

    insertDailyPrices(db, "QQQ", [bar("2026-06-05", 400)]);

    const payload = extractDashboardPayloadFromDb(db);
    const byTicker = Object.fromEntries(payload.recent_signals.map((s) => [s.ticker, s]));

    expect(byTicker.ALRT!.alerted_at).toBe(alertedAt);
    expect(byTicker.PEND!.alerted_at).toBeNull();

    db.close();
  });
});

describe("live performance queries", () => {
  function insertClosedPosition(
    db: SqliteConnection,
    row: {
      ticker: string;
      entryDate: string;
      exitDate: string;
      entryPrice: number;
      exitPrice: number;
      exitReason: string;
    },
  ): void {
    const ins = insertSignal(db, {
      ticker: row.ticker,
      date: row.entryDate,
      signal: "BUY",
      price: row.entryPrice,
      momentumRank: 1,
      universeRankedCount: 10,
      momentum12_1Return: 0.5,
      atr14: 2,
      initialAtrStop: row.entryPrice * 0.9,
    });
    insertPosition(db, {
      signalId: Number(ins.lastInsertRowid),
      entryDate: row.entryDate,
      entryPrice: row.entryPrice,
      status: "OPEN",
    });
    db.prepare(
      `UPDATE positions SET exit_date = @exitDate, exit_price = @exitPrice, exit_reason = @exitReason, status = 'CLOSED'
       WHERE signal_id = @signalId`,
    ).run({
      exitDate: row.exitDate,
      exitPrice: row.exitPrice,
      exitReason: row.exitReason,
      signalId: Number(ins.lastInsertRowid),
    });
  }

  it("excludes REBALANCE_DROP from aggregate live performance", () => {
    const db = openMemoryDb();
    insertClosedPosition(db, {
      ticker: "STOP",
      entryDate: "2026-01-01",
      exitDate: "2026-02-01",
      entryPrice: 100,
      exitPrice: 120,
      exitReason: "TRAILING_STOP",
    });
    insertClosedPosition(db, {
      ticker: "DROP",
      entryDate: "2026-01-01",
      exitDate: "2026-02-01",
      entryPrice: 100,
      exitPrice: 103,
      exitReason: "REBALANCE_DROP",
    });

    const summary = getLivePerformanceSummary(db);
    expect(summary.closed_trades).toBe(1);
    expect(summary.avg_pnl_pct).toBeCloseTo(20, 5);

    const byExit = getLivePerformanceByExitReason(db);
    expect(byExit).toHaveLength(2);
    const drop = byExit.find((r) => r.exit_reason === "REBALANCE_DROP");
    expect(drop?.trades).toBe(1);

    db.close();
  });
});

describe("shadow optional dashboard namespace", () => {
  const savedEnv = { ...process.env };
  const restore = () => {
    Object.assign(process.env, savedEnv);
  };

  it("emits no shadow key when the flag is off", () => {
    const db = openMemoryDb();
    seedShadowBriefingFixture(db);
    const prev = process.env.CUE_SHADOW_PUBLIC_DASHBOARD;
    delete process.env.CUE_SHADOW_PUBLIC_DASHBOARD;
    try {
      const payload = extractDashboardPayloadFromDb(db, "2026-06-18T20:10:00.000Z");
      expect("shadow" in payload).toBe(false);
      expect(payload.open_positions).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env.CUE_SHADOW_PUBLIC_DASHBOARD;
      else process.env.CUE_SHADOW_PUBLIC_DASHBOARD = prev;
      db.close();
    }
  });

  it("attaches the shadow briefing when enabled and tables exist", () => {
    const db = openMemoryDb();
    seedShadowBriefingFixture(db);
    process.env.CUE_SHADOW_PUBLIC_DASHBOARD = "1";
    try {
      const payload = extractDashboardPayloadFromDb(db, "2026-06-18T20:10:00.000Z");
      expect(payload.shadow?.sessionDate).toBe("2026-06-18");
      expect(payload.shadow?.runStatus).toBe("READY");
      expect(payload.shadow?.candidates).toHaveLength(2);
    } finally {
      restore();
      db.close();
    }
  });

  it("keeps the legacy snapshot unchanged when shadow tables are missing or the view fails", () => {
    const db = openMemoryDb();
    seedShadowBriefingFixture(db);
    db.exec(`DROP TABLE shadow_alert_deliveries;`);
    process.env.CUE_SHADOW_PUBLIC_DASHBOARD = "1";
    try {
      const payload = extractDashboardPayloadFromDb(db, "2026-06-18T20:10:00.000Z");
      expect("shadow" in payload).toBe(false);
      expect(payload.regime_active).toBe(false);
      expect(payload.recent_signals).toEqual([]);
    } finally {
      restore();
      db.close();
    }

    // Optional view failure is isolated: break the shadow tables but keep legacy tables.
    const db2 = openShadowDb();
    seedShadowBriefingFixture(db2);
    db2.exec(`
      DROP TABLE shadow_candidate_theses;
      CREATE VIEW shadow_candidate_theses AS SELECT * FROM missing_table;
    `);
    process.env.CUE_SHADOW_PUBLIC_DASHBOARD = "1";
    try {
      const payload = extractDashboardPayloadFromDb(db2, "2026-06-18T20:10:00.000Z");
      expect("shadow" in payload).toBe(false);
      expect(payload.live_performance_summary.closed_trades).toBe(0);
    } finally {
      restore();
      db2.close();
    }
  });
});
