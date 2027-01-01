import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetConfigCache } from "../../src/config/index.js";
import { runFetcher } from "../../src/ingestors/massive-price-ingestor.js";
import { SECTOR_ETFS } from "../../src/universe/snapshots.js";

const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }));

vi.mock("axios", () => {
  type Handler = (value: unknown) => unknown;
  const create = (): unknown => {
    const handlers: { fulfilled?: Handler; rejected?: Handler } = {};
    const run = async (config: Record<string, unknown>): Promise<unknown> => {
      let response: { status: number; data: unknown };
      try {
        response = (await mockGet(config.url, config)) as { status: number; data: unknown };
      } catch (err) {
        if (handlers.rejected !== undefined) {
          return handlers.rejected(err);
        }
        throw err;
      }
      return handlers.fulfilled !== undefined ? handlers.fulfilled(response) : response;
    };
    return Object.assign(
      (config: Record<string, unknown>) => run(config),
      {
        get: (url: string, config: Record<string, unknown> = {}) => run({ ...config, url }),
        interceptors: {
          response: {
            use: (fulfilled: Handler, rejected: Handler) => {
              handlers.fulfilled = fulfilled;
              handlers.rejected = rejected;
            },
          },
        },
      },
    );
  };
  return { default: { create } };
});

const savedEnv = { ...process.env };
const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cue-etf-"));
  tempDirs.push(dir);
  return path.join(dir, "cue.db");
}

function universeTickers(): string[] {
  const raw = JSON.parse(
    fs.readFileSync(path.resolve("data/universe/nasdaq100.json"), "utf8"),
  ) as { tickers: string[] };
  return raw.tickers;
}

function groupedPayload(): {
  results: Array<Record<string, unknown>>;
  resultsCount: number;
  queryCount: number;
  count: number;
} {
  const bars: Array<Record<string, unknown>> = [];
  for (const ticker of [...universeTickers(), "QQQ"]) {
    bars.push({ T: ticker, o: 100, h: 101, l: 99, c: 100, v: 1000 });
  }
  for (const etf of SECTOR_ETFS) {
    bars.push({ T: etf, o: 250, h: 251, l: 249, c: 250, v: 5000 });
  }
  return { results: bars, resultsCount: bars.length, queryCount: 1, count: bars.length };
}

afterEach(() => {
  Object.assign(process.env, savedEnv);
  resetConfigCache();
  mockGet.mockReset();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("shadow ETF persistence during grouped ingest", () => {
  it("does not write sector ETFs when shadow flags are off", async () => {
    process.env.POLYGON_API_KEY = "p";
    process.env.TELEGRAM_BOT_TOKEN = "t";
    process.env.TELEGRAM_CHAT_ID = "c";
    process.env.LLM_PROVIDER = "mock";
    delete process.env.UNIVERSE;
    delete process.env.CUE_SHADOW_ENABLED;
    delete process.env.CUE_SHADOW_SECTORS;
    const dbPath = makeTempDb();
    process.env.DB_PATH = dbPath;
    resetConfigCache();
    mockGet.mockResolvedValue({ status: 200, data: groupedPayload() });

    await runFetcher(["node", "tsx", "ingest", "--date", "2026-06-18", "--force"]);

    const db = new Database(dbPath, { readonly: true });
    const etfRows = db
      .prepare(`SELECT COUNT(*) AS c FROM daily_prices WHERE ticker IN (${SECTOR_ETFS.map(() => "?").join(",")})`)
      .get(...SECTOR_ETFS) as { c: number };
    expect(etfRows.c).toBe(0);
    const legacy = db
      .prepare(`SELECT COUNT(*) AS c FROM daily_prices WHERE ticker = 'QQQ' AND date = '2026-06-18'`)
      .get() as { c: number };
    expect(legacy.c).toBe(1);
    db.close();
  });

  it("writes sector ETFs without changing legacy rows when both flags are on", async () => {
    process.env.POLYGON_API_KEY = "p";
    process.env.TELEGRAM_BOT_TOKEN = "t";
    process.env.TELEGRAM_CHAT_ID = "c";
    process.env.LLM_PROVIDER = "mock";
    delete process.env.UNIVERSE;
    process.env.CUE_SHADOW_ENABLED = "1";
    process.env.CUE_SHADOW_SECTORS = "1";
    const dbPath = makeTempDb();
    process.env.DB_PATH = dbPath;
    resetConfigCache();
    mockGet.mockResolvedValue({ status: 200, data: groupedPayload() });

    await runFetcher(["node", "tsx", "ingest", "--date", "2026-06-18", "--force"]);

    const db = new Database(dbPath, { readonly: true });
    const etfRows = db
      .prepare(`SELECT COUNT(*) AS c FROM daily_prices WHERE ticker IN (${SECTOR_ETFS.map(() => "?").join(",")}) AND date = '2026-06-18'`)
      .get(...SECTOR_ETFS) as { c: number };
    expect(etfRows.c).toBe(SECTOR_ETFS.length);
    const xlk = db
      .prepare(`SELECT close FROM daily_prices WHERE ticker = 'XLK' AND date = '2026-06-18'`)
      .get() as { close: number };
    expect(xlk.close).toBe(250);
    const qqq = db
      .prepare(`SELECT close FROM daily_prices WHERE ticker = 'QQQ' AND date = '2026-06-18'`)
      .get() as { close: number };
    expect(qqq.close).toBe(100);
    const universeCount = db
      .prepare(
        `SELECT COUNT(*) AS c FROM daily_prices WHERE date = '2026-06-18'
         AND ticker NOT IN (${SECTOR_ETFS.map(() => "?").join(",")})`,
      )
      .get(...SECTOR_ETFS) as { c: number };
    expect(universeCount.c).toBe(universeTickers().length + 1);
    db.close();
  });
});
