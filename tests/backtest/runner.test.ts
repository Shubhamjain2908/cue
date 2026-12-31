import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runBacktest } from "../../src/backtest/runner.js";
import { resetConfigCache } from "../../src/config/index.js";
import { insertDailyPrices } from "../../src/db/queries.js";
import { initSchema } from "../../src/db/schema.js";

vi.mock("../../src/universe/load-universe.js", () => ({
  loadUniverseTickers: () => ["AAA", "BBB", "CCC", "DDD", "EEE"],
  tryLoadUniverseMeta: () => null,
  universeMetaMatchesTickerCount: () => true,
}));

type SqliteConnection = InstanceType<typeof Database>;

const savedEnv = { ...process.env };

function businessDays(start: string, end: string): string[] {
  const out: string[] = [];
  let cursor = start;
  while (cursor <= end) {
    const dow = new Date(`${cursor}T12:00:00Z`).getUTCDay();
    if (dow !== 0 && dow !== 6) {
      out.push(cursor);
    }
    const d = new Date(`${cursor}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 1);
    cursor = d.toISOString().slice(0, 10);
  }
  return out;
}

function openDb(): SqliteConnection {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  return db;
}

/** Steady uptrends so the QQQ regime gate passes and momentum ranks are stable. */
function seedMarket(db: SqliteConnection, throughDate = "2026-01-16"): void {
  const dates = businessDays("2023-01-02", throughDate);
  const growth: Record<string, number> = {
    QQQ: 0.0006,
    AAA: 0.0020,
    BBB: 0.0016,
    CCC: 0.0012,
    DDD: 0.0008,
    EEE: 0.0004,
  };
  for (const [ticker, g] of Object.entries(growth)) {
    const bars = dates.map((date, i) => {
      const close = Number((100 * (1 + g) ** i).toFixed(4));
      return {
        date,
        open: close,
        high: Number((close * 1.01).toFixed(4)),
        low: Number((close * 0.99).toFixed(4)),
        close,
        volume: 1_000_000,
      };
    });
    insertDailyPrices(db, ticker, bars);
  }
}

describe("runBacktest evaluation window", () => {
  beforeEach(() => {
    Object.assign(process.env, savedEnv);
    process.env.POLYGON_API_KEY = "p";
    process.env.TELEGRAM_BOT_TOKEN = "t";
    process.env.TELEGRAM_CHAT_ID = "c";
    process.env.LLM_PROVIDER = "mock";
    resetConfigCache();
  });

  afterEach(() => {
    Object.assign(process.env, savedEnv);
    resetConfigCache();
  });

  it("does not fill a pending BUY from the final session on the next Monday", () => {
    const db = openDb();
    seedMarket(db);

    // Single-day window on Friday 2025-12-19; DB has bars through 2026-01-16.
    const result = runBacktest(db, "2025-12-19", "2025-12-19");

    expect(result.equityPoints.map((p) => p.date)).toEqual(["2025-12-19"]);
    expect(result.closedTrades).toEqual([]);
    expect(result.metrics.totalTrades).toBe(0);
    db.close();
  });

  it("keeps all closed trades inside the evaluation window", () => {
    const db = openDb();
    seedMarket(db);
    const from = "2025-10-03";
    const to = "2025-12-19";

    const result = runBacktest(db, from, to);

    expect(result.closedTrades.length).toBeGreaterThan(0);
    for (const t of result.closedTrades) {
      expect(t.entryDate >= from).toBe(true);
      expect(t.exitDate <= to).toBe(true);
      expect(t.entryDate <= t.exitDate).toBe(true);
    }
    for (const p of result.equityPoints) {
      expect(p.date >= from && p.date <= to).toBe(true);
    }
    expect(result.metrics.totalTrades).toBe(result.closedTrades.length);
    db.close();
  });

  it("does not invent a fill when the final session has no quote for held names", () => {
    const db = openDb();
    seedMarket(db);
    const from = "2025-10-03";
    const to = "2025-12-19";
    db.prepare(`DELETE FROM daily_prices WHERE ticker != 'QQQ' AND date = ?`).run(to);

    const result = runBacktest(db, from, to);

    for (const t of result.closedTrades) {
      expect(t.exitDate <= to).toBe(true);
      // FORCED_CLOSE maps to "standardTakeProfit" in closed trades.
      expect(t.exitReason === "standardTakeProfit" && t.exitDate === to).toBe(false);
    }
    db.close();
  });
});
