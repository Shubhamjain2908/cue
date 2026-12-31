import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { initSchema } from "../../src/db/schema.js";
import {
  collectUsMacro,
  parseMacroCsv,
  treasuryCsvUrl,
} from "../../src/ingestors/us-macro.js";
import type { FeedDeps, ShadowHttpResponse } from "../../src/ingestors/shadow-http.js";
import type { RunContext } from "../../src/db/shadow-queries.js";

type SqliteConnection = InstanceType<typeof Database>;

const savedEnv = { ...process.env };

function openDb(): SqliteConnection {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  return db;
}

function insertRun(db: SqliteConnection, sessionDate = "2026-06-18"): RunContext {
  const info = db
    .prepare(
      `INSERT INTO shadow_pipeline_runs (
         run_key, mode, session_date, started_at, git_sha, contract_version, entry_eligible, notes_json
       ) VALUES ('macro-run', 'rebalance', ?, '2026-06-18T20:00:00.000Z', 'abc', 'shadow-v1', 0, '{}')`,
    )
    .run(sessionDate);
  return {
    id: Number(info.lastInsertRowid),
    runKey: "macro-run",
    mode: "rebalance",
    sessionDate,
    startedAt: "2026-06-18T20:00:00.000Z",
    decisionAt: null,
    universeSnapshotId: null,
    entryEligible: false,
  };
}

const VIX_CSV = [
  "DATE,OPEN,HIGH,LOW,CLOSE",
  "6/17/2026,14,16,13,15.5",
  "6/18/2026,15,17,14,16.25",
  "6/19/2026,16,18,15,99",
].join("\r\n");

const VIX3M_CSV = ["DATE,OPEN,HIGH,LOW,CLOSE", "06/17/2026,20,21,19,20.5", "06/18/2026,20,22,19,21.0"].join("\n");

const VVIX_CSV = ["DATE,VVIX", "06/18/2026,95.5"].join("\n");
const VIX9D_CSV = ["DATE,OPEN,HIGH,LOW,CLOSE", "06/18/2026,18,19,17,18.5"].join("\n");

function treasuryCsv(dates: string[], yield2 = 4.0, yield10 = 4.5): string {
  const rows = ["Date,1 Mo,2 Yr,10 Yr"];
  for (const d of dates) {
    rows.push(`${d},3.9,${yield2},${yield10}`);
  }
  return rows.join("\n");
}

function makeDates(start: string, count: number): string[] {
  const out: string[] = [];
  const base = new Date(`${start}T12:00:00Z`);
  for (let i = 0; i < count; i++) {
    const dt = new Date(base.getTime() + i * 86_400_000);
    out.push(
      `${String(dt.getUTCMonth() + 1).padStart(2, "0")}/${String(dt.getUTCDate()).padStart(2, "0")}/${String(dt.getUTCFullYear())}`,
    );
  }
  return out;
}

type HandlerResult = { status: number; body: string; headers?: Record<string, string> } | string;

function fixtureGet(handlers: Record<string, HandlerResult | (() => HandlerResult)>): {
  deps: FeedDeps;
  get: (url: string) => Promise<ShadowHttpResponse>;
  calls: string[];
} {
  const calls: string[] = [];
  const get = async (url: string): Promise<ShadowHttpResponse> => {
    calls.push(url);
    const key = Object.keys(handlers)
      .sort((a, b) => b.length - a.length)
      .find((k) => url.includes(k));
    if (key === undefined) {
      return { status: 404, body: "", headers: {} };
    }
    const h = handlers[key]!;
    const value = typeof h === "function" ? h() : h;
    if (typeof value === "string") {
      return { status: 200, body: value, headers: {} };
    }
    return { status: value.status, body: value.body, headers: value.headers ?? {} };
  };
  const deps: FeedDeps = {
    now: () => new Date("2026-06-18T20:05:00.000Z"),
    get,
  };
  return { deps, get, calls };
}

beforeEach(() => {
  Object.assign(process.env, savedEnv);
  process.env.CUE_SHADOW_MACRO = "1";
  delete process.env.CUE_SHADOW_VOL_DIAGNOSTICS;
});

afterEach(() => {
  Object.assign(process.env, savedEnv);
});

describe("parseMacroCsv", () => {
  it("parses BOM/CRLF CBOE CSV, skips non-positive close, and rejects HTML/conflicts", () => {
    const body = `\uFEFF${VIX_CSV}\r\n`;
    const points = parseMacroCsv("VIX", body);
    expect(points).toEqual([
      { series: "VIX", sessionDate: "2026-06-17", close: 15.5 },
      { series: "VIX", sessionDate: "2026-06-18", close: 16.25 },
      { series: "VIX", sessionDate: "2026-06-19", close: 99 },
    ]);
    const zero = parseMacroCsv("VIX", "DATE,OPEN,HIGH,LOW,CLOSE\n1/2/2026,0,1,0,0");
    expect(zero).toEqual([]);
    expect(() => parseMacroCsv("VIX", "<html><body>no</body></html>")).toThrow();
    expect(() => parseMacroCsv("VIX", "DATE,CLOSE\n1/2/2026,10")).toThrow();
    expect(() =>
      parseMacroCsv("VIX", "DATE,OPEN,HIGH,LOW,CLOSE\n1/2/2026,1,1,1,10\n1/2/2026,1,1,1,11"),
    ).toThrow("conflicting duplicate");
  });

  it("parses VVIX and Treasury files, with missing tenor values not treated as zero", () => {
    expect(parseMacroCsv("VVIX", VVIX_CSV)).toEqual([
      { series: "VVIX", sessionDate: "2026-06-18", close: 95.5 },
    ]);
    const ust = [
      "Date,1 Mo,2 Yr,10 Yr",
      "06/17/2026,3.9,4.1,4.3",
      "06/18/2026,3.9,,4.4",
      "06/19/2026,3.9,N/A,4.5",
      "06/20/2026,3.9,4.2,4.6",
    ].join("\n");
    const points = parseMacroCsv("UST", ust);
    expect(points).toEqual([
      { series: "UST", sessionDate: "2026-06-17", yield2Y: 4.1, yield10Y: 4.3 },
      { series: "UST", sessionDate: "2026-06-18", yield10Y: 4.4 },
      { series: "UST", sessionDate: "2026-06-19", yield10Y: 4.5 },
      { series: "UST", sessionDate: "2026-06-20", yield2Y: 4.2, yield10Y: 4.6 },
    ]);
    const negative = parseMacroCsv("UST", "Date,2 Yr,10 Yr\n02/01/2021,-0.5,1.0");
    expect(negative[0]).toEqual({ series: "UST", sessionDate: "2021-02-01", yield2Y: -0.5, yield10Y: 1.0 });
  });
});

describe("collectUsMacro", () => {
  it("fetches required series, ignores future rows, and uses cached receipts same day", async () => {
    const db = openDb();
    const run = insertRun(db);
    const dates = makeDates("2026-05-15", 35);
    const { deps, calls } = fixtureGet({
      "VIX_History.csv": VIX_CSV,
      "VIX3M_History.csv": VIX3M_CSV,
      "daily-treasury-rates.csv/2026": treasuryCsv(dates),
    });

    const first = await collectUsMacro(db, run, deps);
    expect(first.status).toBe("OK");
    expect(calls).toHaveLength(3);
    const kinds = db
      .prepare(`SELECT kind, COUNT(*) AS c FROM shadow_evidence GROUP BY kind ORDER BY kind`)
      .all() as Array<{ kind: string; c: number }>;
    expect(kinds).toEqual([
      { kind: "MACRO_POINT", c: 2 + 2 + 35 },
      { kind: "MACRO_RECEIPT", c: 3 },
    ]);
    const future = db
      .prepare(`SELECT COUNT(*) AS c FROM shadow_evidence WHERE session_date = '2026-06-19'`)
      .get() as { c: number };
    expect(future.c).toBe(0);

    const second = await collectUsMacro(db, run, deps);
    expect(second.status).toBe("OK");
    expect(calls).toHaveLength(3);
    const countAfter = db
      .prepare(`SELECT COUNT(*) AS c FROM shadow_evidence`)
      .get() as { c: number };
    expect(countAfter.c).toBe(2 + 2 + 35 + 3);
    db.close();
  });

  it("retries 500 once and defers when Retry-After is longer than two seconds", async () => {
    const db = openDb();
    const run = insertRun(db);
    const dates = makeDates("2026-05-15", 35);
    let vixAttempts = 0;
    const { deps, calls } = fixtureGet({
      "VIX_History.csv": () => {
        vixAttempts += 1;
        if (vixAttempts === 1) {
          return { status: 500, body: "boom" };
        }
        return { status: 200, body: VIX_CSV };
      },
      "VIX3M_History.csv": VIX3M_CSV,
      "daily-treasury-rates.csv/2026": treasuryCsv(dates),
    });
    const result = await collectUsMacro(db, run, deps);
    expect(result.status).toBe("OK");
    expect(vixAttempts).toBe(2);
    expect(calls).toHaveLength(4);
    db.close();

    const db2 = openDb();
    const run2 = insertRun(db2);
    let deferredAttempts = 0;
    const deferred = fixtureGet({
      "VIX_History.csv": () => {
        deferredAttempts += 1;
        return { status: 503, body: "", headers: { "retry-after": "10" } };
      },
      "VIX3M_History.csv": VIX3M_CSV,
      "daily-treasury-rates.csv/2026": treasuryCsv(dates),
    });
    const result2 = await collectUsMacro(db2, run2, deferred.deps);
    expect(result2.status).toBe("DEGRADED");
    expect(deferredAttempts).toBe(1);
    db2.close();
  });

  it("fetch diagnostics only when enabled and fetches prior Treasury year when needed", async () => {
    const db = openDb();
    const run = insertRun(db, "2026-01-15");
    process.env.CUE_SHADOW_VOL_DIAGNOSTICS = "1";
    const dates2026 = makeDates("2026-01-05", 5);
    const dates2025 = makeDates("2025-12-15", 15);
    const { deps, calls } = fixtureGet({
      "VIX_History.csv": "DATE,OPEN,HIGH,LOW,CLOSE\n01/14/2026,1,1,1,15\n01/15/2026,1,1,1,16",
      "VIX3M_History.csv": "DATE,OPEN,HIGH,LOW,CLOSE\n01/14/2026,1,1,1,20\n01/15/2026,1,1,1,21",
      "VIX9D_History.csv": VIX9D_CSV,
      "VVIX_History.csv": VVIX_CSV,
      "daily-treasury-rates.csv/2026": treasuryCsv(dates2026),
      "daily-treasury-rates.csv/2025": treasuryCsv(dates2025),
    });
    const trace = async (url: string): Promise<ShadowHttpResponse> => deps.get(url, {
      headers: {},
      timeoutMs: 1000,
      maxBytes: 100000,
    });
    const result = await collectUsMacro(db, run, { now: deps.now, get: trace });
    expect(result.status).toBe("OK");
    const urls = calls;
    expect(urls).toContain(treasuryCsvUrl(2026));
    expect(urls).toContain(treasuryCsvUrl(2025));
    expect(urls.some((u) => u.includes("VIX9D_History.csv"))).toBe(true);
    expect(urls.some((u) => u.includes("VVIX_History.csv"))).toBe(true);
    db.close();
  });
});
