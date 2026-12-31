import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createCueLogger } from "../../src/cli/cue-logger.js";

import { getPipelineState, insertDailyPrices } from "../../src/db/queries.js";
import { initSchema } from "../../src/db/schema.js";
import {
  fetchGroupedDaily,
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
