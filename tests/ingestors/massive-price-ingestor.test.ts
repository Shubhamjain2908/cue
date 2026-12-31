import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createCueLogger } from "../../src/cli/cue-logger.js";

import { getPipelineState, insertDailyPrices } from "../../src/db/queries.js";
import { initSchema } from "../../src/db/schema.js";
import {
  fetchGroupedDaily,
  insertGroupedSessionRows,
  previousWeekdayBeforeEtCivil,
  reportUniversePriceCoverage,
  resolveSessionDateAndResults,
  weekdaysBetweenInclusive,
} from "../../src/ingestors/massive-price-ingestor.js";
import type { MassiveGroupedBar } from "../../src/ingestors/types.js";

const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }));

// Minimal axios stand-in: transport (`mockGet`), `validateStatus` check, and the
// response interceptor chain so retry logic can be exercised.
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
      const validateStatus = config.validateStatus as ((status: number) => boolean) | undefined;
      if (validateStatus !== undefined && !validateStatus(response.status)) {
        const err = Object.assign(
          new Error(`Request failed with status code ${String(response.status)}`),
          { config, response },
        );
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

function openMemoryDb(): InstanceType<typeof Database> {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  return db;
}

function silentLogger(): ReturnType<typeof createCueLogger> {
  return createCueLogger("test", { silent: true });
}

function seedDateRow(db: InstanceType<typeof Database>, date: string): void {
  db.prepare(
    `
    INSERT INTO daily_prices (ticker, date, open, high, low, close, volume)
    VALUES ('QQQ', @date, 1, 1, 1, 1, 100)
  `,
  ).run({ date });
}

const sampleBar = (ticker: string): MassiveGroupedBar => ({
  T: ticker,
  o: 1,
  h: 1,
  l: 1,
  c: 1,
  v: 100,
});

describe("previousWeekdayBeforeEtCivil", () => {
  it("maps Monday ET to the prior Friday session", () => {
    const now = new Date("2026-05-25T16:05:00-04:00");
    expect(previousWeekdayBeforeEtCivil(now)).toBe("2026-05-22");
  });

  it("maps Tuesday ET to the prior Monday session", () => {
    const now = new Date("2026-05-26T16:05:00-04:00");
    expect(previousWeekdayBeforeEtCivil(now)).toBe("2026-05-25");
  });

  it("maps Sunday ET civil date to the Thursday before the prior Friday session", () => {
    // T+0 on Sunday = Friday May 22. Trading day before that = Thursday May 21.
    const now = new Date("2026-05-24T12:00:00-04:00");
    expect(previousWeekdayBeforeEtCivil(now)).toBe("2026-05-21");
  });
});

describe("resolveSessionDateAndResults staleness", () => {
  const now = new Date("2026-05-26T20:00:00-04:00");
  const t0 = "2026-05-26";
  const t1 = "2026-05-25";

  it("sets last_ingest_was_stale=1 when T+0 is empty and T-1 date already in daily_prices", async () => {
    const db = openMemoryDb();
    seedDateRow(db, t1);
    const fetchGroupedDailyFn = vi.fn(async ({ dateString }: { dateString: string }) => {
      if (dateString === t0) {
        return [];
      }
      return [sampleBar("QQQ")];
    });

    const resolved = await resolveSessionDateAndResults({
      db,
      apiKey: "key",
      now,
      explicitDate: undefined,
      force: true,
      tickersUpper: ["QQQ"],
      logger: silentLogger(),
      fetchGroupedDailyFn,
    });

    expect(resolved?.sessionDate).toBe(t1);
    expect(resolved).toMatchObject({
      source: "FETCHED",
      fallback: true,
      legacyStale: true,
    });
    expect(getPipelineState(db, "last_ingest_was_stale")).toBe("1");
    db.close();
  });

  it("sets last_ingest_was_stale=0 when T+0 is empty and T-1 is not yet in daily_prices", async () => {
    const db = openMemoryDb();
    const fetchGroupedDailyFn = vi.fn(async ({ dateString }: { dateString: string }) => {
      if (dateString === t0) {
        return [];
      }
      return [sampleBar("QQQ")];
    });

    const resolved = await resolveSessionDateAndResults({
      db,
      apiKey: "key",
      now,
      explicitDate: undefined,
      force: true,
      tickersUpper: ["QQQ"],
      logger: silentLogger(),
      fetchGroupedDailyFn,
    });

    expect(resolved?.sessionDate).toBe(t1);
    expect(resolved).toMatchObject({
      source: "FETCHED",
      fallback: true,
      legacyStale: false,
    });
    expect(getPipelineState(db, "last_ingest_was_stale")).toBe("0");
    db.close();
  });

  it("sets last_ingest_was_stale=0 after successful T+0 ingest", async () => {
    const db = openMemoryDb();
    const fetchGroupedDailyFn = vi.fn(async (_input: { dateString: string }) => [sampleBar("QQQ")]);

    const resolved = await resolveSessionDateAndResults({
      db,
      apiKey: "key",
      now,
      explicitDate: undefined,
      force: true,
      tickersUpper: ["QQQ"],
      logger: silentLogger(),
      fetchGroupedDailyFn,
    });

    expect(resolved?.sessionDate).toBe(t0);
    expect(resolved).toMatchObject({
      source: "FETCHED",
      fallback: false,
      legacyStale: false,
    });
    expect(getPipelineState(db, "last_ingest_was_stale")).toBe("0");
    expect(fetchGroupedDailyFn).toHaveBeenCalledTimes(1);
    expect(fetchGroupedDailyFn.mock.calls[0]![0].dateString).toBe(t0);
    db.close();
  });

  it("falls back to T-1 when T+0 Massive response omits results (holiday)", async () => {
    const db = openMemoryDb();
    mockGet.mockImplementation(async (url: string) => {
      if (url.includes(`/stocks/${t0}`)) {
        return {
          status: 200,
          data: { queryCount: 0, resultsCount: 0, status: "OK" },
        };
      }
      return {
        status: 200,
        data: {
          queryCount: 1,
          resultsCount: 1,
          status: "OK",
          results: [sampleBar("QQQ")],
        },
      };
    });

    const resolved = await resolveSessionDateAndResults({
      db,
      apiKey: "key",
      now,
      explicitDate: undefined,
      force: true,
      tickersUpper: ["QQQ"],
      logger: silentLogger(),
    });

    expect(resolved?.sessionDate).toBe(t1);
    expect(resolved?.results).toHaveLength(1);
    expect(mockGet).toHaveBeenCalledTimes(2);
    db.close();
  });
});

describe("resolveSessionDateAndResults weekday fallback", () => {
  it("falls back to Thursday when Monday and Good Friday return 0 bars", async () => {
    const db = openMemoryDb();
    // Monday 2026-04-06 (after Good Friday 2026-04-03) → candidates Mon, Fri, Thu.
    const now = new Date("2026-04-06T18:00:00-04:00");
    const fetchGroupedDailyFn = vi.fn(async ({ dateString }: { dateString: string }) =>
      dateString === "2026-04-02" ? [sampleBar("QQQ")] : [],
    );

    const resolved = await resolveSessionDateAndResults({
      db,
      apiKey: "key",
      now,
      explicitDate: undefined,
      force: true,
      tickersUpper: ["QQQ"],
      logger: silentLogger(),
      fetchGroupedDailyFn,
    });

    expect(resolved?.sessionDate).toBe("2026-04-02");
    expect(resolved?.results).toHaveLength(1);
    expect(fetchGroupedDailyFn).toHaveBeenCalledTimes(3);
    expect(getPipelineState(db, "last_ingest_was_stale")).toBe("0");
    db.close();
  });

  it("falls back past a Tuesday holiday to Friday and marks stale if that date exists", async () => {
    const db = openMemoryDb();
    // Tuesday 2026-05-26 after Memorial Day 2026-05-25 → Fri 2026-05-22.
    const now = new Date("2026-05-26T08:00:00-04:00");
    seedDateRow(db, "2026-05-22");
    const fetchGroupedDailyFn = vi.fn(async ({ dateString }: { dateString: string }) =>
      dateString === "2026-05-22" ? [sampleBar("QQQ")] : [],
    );

    const resolved = await resolveSessionDateAndResults({
      db,
      apiKey: "key",
      now,
      explicitDate: undefined,
      force: true,
      tickersUpper: ["QQQ"],
      logger: silentLogger(),
      fetchGroupedDailyFn,
    });

    expect(resolved?.sessionDate).toBe("2026-05-22");
    expect(getPipelineState(db, "last_ingest_was_stale")).toBe("1");
    db.close();
  });

  it("returns CURRENT metadata and marks stale when the fallback date is already current (no fallback fetch)", async () => {
    const db = openMemoryDb();
    const now = new Date("2026-05-26T20:00:00-04:00");
    seedDateRow(db, "2026-05-25");
    const fetchGroupedDailyFn = vi.fn(async (_input: { dateString: string }) => [] as MassiveGroupedBar[]);

    const resolved = await resolveSessionDateAndResults({
      db,
      apiKey: "key",
      now,
      explicitDate: undefined,
      force: false,
      tickersUpper: ["QQQ"],
      logger: silentLogger(),
      fetchGroupedDailyFn,
    });

    expect(resolved).toMatchObject({
      sessionDate: "2026-05-25",
      results: [],
      source: "CURRENT",
      fallback: true,
      legacyStale: true,
    });
    expect(fetchGroupedDailyFn).toHaveBeenCalledTimes(1);
    expect(getPipelineState(db, "last_ingest_was_stale")).toBe("1");
    db.close();
  });

  it("fails clearly when all three recent weekdays return 0 bars", async () => {
    const db = openMemoryDb();
    const now = new Date("2026-05-26T20:00:00-04:00");
    const fetchGroupedDailyFn = vi.fn(async (_input: { dateString: string }) => [] as MassiveGroupedBar[]);

    await expect(
      resolveSessionDateAndResults({
        db,
        apiKey: "key",
        now,
        explicitDate: undefined,
        force: true,
        tickersUpper: ["QQQ"],
        logger: silentLogger(),
        fetchGroupedDailyFn,
      }),
    ).rejects.toThrow("no session bars for recent ET weekdays");
    expect(fetchGroupedDailyFn).toHaveBeenCalledTimes(3);
    db.close();
  });

  it("keeps --date as a single attempt with no weekday fallback", async () => {
    const db = openMemoryDb();
    const fetchGroupedDailyFn = vi.fn(async (_input: { dateString: string }) => [] as MassiveGroupedBar[]);

    const resolved = await resolveSessionDateAndResults({
      db,
      apiKey: "key",
      now: new Date("2026-05-26T20:00:00-04:00"),
      explicitDate: "2026-05-22",
      force: true,
      tickersUpper: ["QQQ"],
      logger: silentLogger(),
      fetchGroupedDailyFn,
    });

    expect(resolved?.sessionDate).toBe("2026-05-22");
    expect(resolved?.results).toEqual([]);
    expect(resolved).toMatchObject({
      source: "FETCHED",
      fallback: false,
      legacyStale: false,
    });
    expect(fetchGroupedDailyFn).toHaveBeenCalledTimes(1);
    db.close();
  });
});

describe("insertGroupedSessionRows coverage guards", () => {
  const universe = ["AAA", "BBB", "CCC", "DDD", "EEE", "QQQ"];
  const mask = new Set(universe);

  function run(
    db: InstanceType<typeof Database>,
    rows: MassiveGroupedBar[],
    extra: { held?: string[] } = {},
  ): void {
    const held = extra.held ?? [];
    insertGroupedSessionRows({
      db,
      sessionDate: "2026-06-18",
      tickerMask: new Set([...universe, ...held]),
      expectedMaskCount: universe.length,
      rows,
      logger: silentLogger(),
      quorumTickers: mask,
      requiredTickers: new Set(["QQQ", ...held]),
    });
  }

  it("rejects a session missing QQQ and writes zero rows", () => {
    const db = openMemoryDb();
    expect(() => run(db, ["AAA", "BBB", "CCC", "DDD", "EEE"].map(sampleBar))).toThrow(
      "missing required tickers: QQQ",
    );
    expect((db.prepare(`SELECT COUNT(*) AS c FROM daily_prices`).get() as { c: number }).c).toBe(0);
    db.close();
  });

  it("rejects a session missing an open held name outside the universe, zero writes", () => {
    const db = openMemoryDb();
    expect(() => run(db, universe.map(sampleBar), { held: ["HELD"] })).toThrow(
      "missing required tickers: HELD",
    );
    expect((db.prepare(`SELECT COUNT(*) AS c FROM daily_prices`).get() as { c: number }).c).toBe(0);
    db.close();
  });

  it("duplicate rows do not inflate the 80% quorum", () => {
    const db = openMemoryDb();
    const rows = ["AAA", "BBB", "CCC", "QQQ"].flatMap((t) => [sampleBar(t), sampleBar(t), sampleBar(t)]);
    expect(() => run(db, rows)).toThrow("Ingestion aborted");
    expect((db.prepare(`SELECT COUNT(*) AS c FROM daily_prices`).get() as { c: number }).c).toBe(0);
    db.close();
  });

  it("held-only names outside the universe do not inflate the quorum", () => {
    const db = openMemoryDb();
    const held = ["H1", "H2", "H3", "H4"];
    // 3 universe + QQQ = 4/6 = 67% < 80%; held names must not count toward quorum.
    const rows = ["AAA", "BBB", "CCC", "QQQ", ...held].map(sampleBar);
    expect(() => run(db, rows, { held })).toThrow("Ingestion aborted");
    expect((db.prepare(`SELECT COUNT(*) AS c FROM daily_prices`).get() as { c: number }).c).toBe(0);
    db.close();
  });

  it("writes rows when universe quorum and required tickers are all present", () => {
    const db = openMemoryDb();
    run(db, [...universe, "HELD"].map(sampleBar), { held: ["HELD"] });
    const count = (db.prepare(`SELECT COUNT(*) AS c FROM daily_prices`).get() as { c: number }).c;
    expect(count).toBe(universe.length + 1);
    db.close();
  });

  it("rejects a required held bar with non-positive OHLC and writes zero rows", () => {
    const db = openMemoryDb();
    const badHeld: MassiveGroupedBar = { T: "HELD", o: 0, h: 0, l: 0, c: 0, v: 100 };
    expect(() => run(db, [...universe.map(sampleBar), badHeld], { held: ["HELD"] })).toThrow(
      "missing required tickers: HELD",
    );
    expect((db.prepare(`SELECT COUNT(*) AS c FROM daily_prices`).get() as { c: number }).c).toBe(0);
    db.close();
  });

  it("does not count a zero-open universe bar toward quorum and writes zero rows", () => {
    const db = openMemoryDb();
    const badAaa: MassiveGroupedBar = { T: "AAA", o: 0, h: 1, l: 1, c: 1, v: 100 };
    // 4 usable universe symbols (BBB,CCC,DDD,QQQ) = 4/6 = 67% < 80%; count usable bars only.
    const rows = [badAaa, ...["BBB", "CCC", "DDD", "QQQ"].map(sampleBar)];
    expect(() => run(db, rows)).toThrow("Ingestion aborted");
    expect((db.prepare(`SELECT COUNT(*) AS c FROM daily_prices`).get() as { c: number }).c).toBe(0);
    db.close();
  });
});

describe("fetchGroupedDaily holiday handling", () => {
  afterEach(() => {
    mockGet.mockReset();
  });

  it("returns empty bars when results field is absent (market holiday)", async () => {
    mockGet.mockResolvedValue({
      status: 200,
      data: { queryCount: 0, resultsCount: 0, status: "OK" },
    });

    const bars = await fetchGroupedDaily({ apiKey: "key", dateString: "2026-06-19" });
    expect(bars).toEqual([]);
  });

  it("still throws on schema violation when results are present", async () => {
    mockGet.mockResolvedValue({
      status: 200,
      data: {
        queryCount: 1,
        resultsCount: 1,
        status: "OK",
        results: [{ T: "QQQ" }],
      },
    });

    await expect(fetchGroupedDaily({ apiKey: "key", dateString: "2026-06-18" })).rejects.toThrow(
      "validation failed",
    );
  });

  it("still throws on non-200 HTTP status", async () => {
    mockGet.mockResolvedValue({
      status: 400,
      data: { error: "bad request" },
    });

    await expect(fetchGroupedDaily({ apiKey: "key", dateString: "2026-06-18" })).rejects.toThrow(
      "Massive grouped HTTP 400",
    );
    expect(mockGet).toHaveBeenCalledTimes(1);
  });
});

describe("fetchGroupedDaily retry policy", () => {
  const okBody = {
    status: 200,
    data: {
      queryCount: 1,
      resultsCount: 1,
      status: "OK",
      results: [sampleBar("QQQ")],
    },
  };

  afterEach(() => {
    mockGet.mockReset();
    vi.useRealTimers();
  });

  it("retries a 503 through the interceptor and succeeds on the next attempt", async () => {
    vi.useFakeTimers();
    mockGet
      .mockResolvedValueOnce({ status: 503, data: { error: "unavailable" } })
      .mockResolvedValueOnce(okBody);

    const pending = fetchGroupedDaily({ apiKey: "key", dateString: "2026-06-18" });
    await vi.advanceTimersByTimeAsync(1000);
    const bars = await pending;

    expect(bars).toHaveLength(1);
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  it("retries 429 and 500 as well", async () => {
    vi.useFakeTimers();
    mockGet
      .mockResolvedValueOnce({ status: 429, data: { error: "rate limit" } })
      .mockResolvedValueOnce({ status: 500, data: { error: "server" } })
      .mockResolvedValueOnce(okBody);

    const pending = fetchGroupedDaily({ apiKey: "key", dateString: "2026-06-18" });
    await vi.advanceTimersByTimeAsync(1000 + 2000);
    const bars = await pending;

    expect(bars).toHaveLength(1);
    expect(mockGet).toHaveBeenCalledTimes(3);
  });

  it("gives up after 3 retries and keeps status/body diagnostics", async () => {
    vi.useFakeTimers();
    mockGet.mockResolvedValue({ status: 500, data: { error: "boom" } });

    const settled = fetchGroupedDaily({ apiKey: "key", dateString: "2026-06-18" }).catch(
      (err: Error) => err,
    );
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000);
    const err = await settled;

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("Massive grouped HTTP 500: {\"error\":\"boom\"}");
    expect(mockGet).toHaveBeenCalledTimes(4);
  });

  it("does not retry 403 (single attempt)", async () => {
    mockGet.mockResolvedValue({ status: 403, data: { error: "forbidden" } });

    await expect(fetchGroupedDaily({ apiKey: "key", dateString: "2026-06-18" })).rejects.toThrow(
      "Massive grouped HTTP 403",
    );
    expect(mockGet).toHaveBeenCalledTimes(1);
  });
});

describe("weekdaysBetweenInclusive", () => {
  it("returns Mon–Fri dates across a week boundary", () => {
    expect(weekdaysBetweenInclusive("2026-06-22", "2026-06-26")).toEqual([
      "2026-06-22",
      "2026-06-23",
      "2026-06-24",
      "2026-06-25",
      "2026-06-26",
    ]);
  });
});

describe("reportUniversePriceCoverage", () => {
  it("lists tickers below minBars threshold", () => {
    const db = openMemoryDb();
    insertDailyPrices(db, "AAA", [{ date: "2026-06-01", open: 1, high: 1, low: 1, close: 1, volume: 1 }]);
    insertDailyPrices(db, "BBB", Array.from({ length: 3 }, (_, i) => ({
      date: `2026-06-${String(i + 1).padStart(2, "0")}`,
      open: 1,
      high: 1,
      low: 1,
      close: 1,
      volume: 1,
    })));

    const report = reportUniversePriceCoverage(db, ["AAA", "BBB"], 2);
    expect(report.eligible).toBe(1);
    expect(report.short).toHaveLength(1);
    expect(report.short[0]!.ticker).toBe("AAA");
    db.close();
  });
});
