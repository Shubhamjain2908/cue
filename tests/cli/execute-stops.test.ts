import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runExecuteStopsCli } from "../../src/analysers/momentum-screener.js";
import { cueLogger } from "../../src/cli/cue-logger.js";
import { resetConfigCache } from "../../src/config/index.js";
import { insertDailyPrices, insertPosition, insertSignal } from "../../src/db/queries.js";
import { initSchema } from "../../src/db/schema.js";

vi.mock("../../src/universe/load-universe.js", () => ({
  loadUniverseTickers: () => ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF", "GGG", "HHH"],
  tryLoadUniverseMeta: () => null,
  universeMetaMatchesTickerCount: () => true,
}));

type SqliteConnection = InstanceType<typeof Database>;

const savedEnv = { ...process.env };
const savedExitCode = process.exitCode;

function barsFromCloses(closes: number[], startDate = "2023-01-03") {
  return closes.map((close, i) => {
    const ms = Date.parse(`${startDate}T12:00:00Z`) + i * 86_400_000;
    const dt = new Date(ms);
    const date = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
    return { date, open: close, high: close * 1.01, low: close * 0.99, close, volume: 1_000_000 };
  });
}

function seedDb(db: SqliteConnection): { asOf: string; positionId: number } {
  const qqqCloses = Array.from({ length: 320 }, (_, i) => 80 + (i / 319) * 120);
  insertDailyPrices(db, "QQQ", barsFromCloses(qqqCloses));
  for (const ticker of ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF", "GGG", "HHH"]) {
    const closes = new Array(320).fill(100);
    if (ticker === "AAA") {
      closes[closes.length - 1] = 115;
    }
    insertDailyPrices(db, ticker, barsFromCloses(closes));
  }
  const asOf = (
    db.prepare(`SELECT MAX(date) AS d FROM daily_prices WHERE ticker = 'QQQ'`).get() as { d: string }
  ).d;
  const entryDate = (
    db
      .prepare(
        `SELECT date FROM daily_prices WHERE ticker = 'QQQ' AND date <= ? ORDER BY date DESC LIMIT 1 OFFSET 30`,
      )
      .get(asOf) as { date: string }
  ).date;
  const ins = insertSignal(db, {
    ticker: "AAA",
    date: entryDate,
    signal: "BUY",
    price: 100,
    momentumRank: 1,
    universeRankedCount: 8,
    momentum12_1Return: 0.5,
    atr14: 2.5,
    initialAtrStop: 90,
  });
  const { lastInsertRowid } = insertPosition(db, {
    signalId: Number(ins.lastInsertRowid),
    entryDate,
    entryPrice: 100,
    status: "OPEN",
  });
  db.prepare(
    `UPDATE positions SET current_stop_loss = 90, highest_close_since_entry = 100 WHERE id = ?`,
  ).run(Number(lastInsertRowid));
  return { asOf, positionId: Number(lastInsertRowid) };
}

function snapshot(db: SqliteConnection): string {
  const tables = ["positions", "signals", "stop_movements"];
  return JSON.stringify(
    tables.map(
      (t) => db.prepare(`SELECT * FROM ${t} ORDER BY id`).all() as unknown[],
    ),
  );
}

describe("execute-stops CLI --dry-run", () => {
  let tmpDir: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cue-dryrun-"));
    dbPath = path.join(tmpDir, "cue.db");
    Object.assign(process.env, savedEnv);
    process.env.POLYGON_API_KEY = "p";
    process.env.TELEGRAM_BOT_TOKEN = "t";
    process.env.TELEGRAM_CHAT_ID = "c";
    process.env.DB_PATH = dbPath;
    resetConfigCache();
    process.exitCode = 0;
  });

  afterEach(() => {
    Object.assign(process.env, savedEnv);
    process.exitCode = savedExitCode;
    resetConfigCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("evaluates and logs proposed changes without any DB writes", () => {
    const db = new Database(dbPath);
    db.pragma("foreign_keys = ON");
    initSchema(db);
    const { asOf } = seedDb(db);
    const before = snapshot(db);
    db.close();

    const infoSpy = vi.spyOn(cueLogger, "info");
    runExecuteStopsCli(["--dry-run"]);

    expect(process.exitCode).toBe(0);
    expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining("screen[dry-run]: would update stop AAA"));
    infoSpy.mockRestore();

    const check = new Database(dbPath, { readonly: true });
    expect(snapshot(check)).toBe(before);
    const movements = check.prepare(`SELECT COUNT(*) AS c FROM stop_movements`).get() as { c: number };
    expect(movements.c).toBe(0);
    check.close();
    expect(asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("still writes when --dry-run is absent", () => {
    const db = new Database(dbPath);
    db.pragma("foreign_keys = ON");
    initSchema(db);
    const { positionId } = seedDb(db);
    db.close();

    runExecuteStopsCli([]);

    const check = new Database(dbPath, { readonly: true });
    const movement = check
      .prepare(`SELECT new_stop FROM stop_movements WHERE position_id = ?`)
      .get(positionId) as { new_stop: number } | undefined;
    expect(movement?.new_stop).toBeGreaterThan(90);
    check.close();
  });

  it("does not create an absent DB in dry-run mode", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    runExecuteStopsCli(["--dry-run"]);

    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(dbPath)).toBe(false);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("--dry-run needs an existing DB"));
    errorSpy.mockRestore();
  });
});
