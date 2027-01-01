import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { collectFinra, parseFinraDaily } from "../../src/ingestors/finra-short-volume.js";
import type { FeedDeps } from "../../src/ingestors/shadow-http.js";
import type { RunContext } from "../../src/db/shadow-queries.js";
import { initSchema } from "../../src/db/schema.js";
import { importUniverseSnapshot } from "../../src/universe/snapshots.js";

const savedEnv = { ...process.env };
type SqliteConnection = InstanceType<typeof Database>;

const HEADER = "Date|Symbol|ShortVolume|ShortExemptVolume|TotalVolume|Market";

function openDb(): SqliteConnection {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  return db;
}

function setupRun(db: SqliteConnection): RunContext {
  const snapshotId = importUniverseSnapshot(db, {
    universeKey: "nasdaq100",
    effectiveFrom: "2026-05-20",
    knownAt: "2026-05-20T00:00:00.000Z",
    source: "test",
    members: [{ ticker: "AAA", sector: "XLK" }],
  });
  db.prepare(
    `INSERT INTO shadow_pipeline_runs
       (run_key, mode, session_date, started_at, decision_at, universe_snapshot_id, git_sha, contract_version, entry_eligible, input_hash, notes_json)
     VALUES ('run-1', 'rebalance', '2026-06-18', '2026-06-18T20:00:00.000Z', '2026-06-18T20:05:00.000Z', ?, 'sha', 'shadow-v1', 1, 'hash', '{}')`,
  ).run(snapshotId);
  const runId = Number(
    (db.prepare(`SELECT id FROM shadow_pipeline_runs WHERE run_key = 'run-1'`).get() as { id: number }).id,
  );
  const insertBar = db.prepare(
    `INSERT INTO shadow_run_bars (run_id, ticker, session_date, open, high, low, close, volume)
     VALUES (?, 'QQQ', ?, 100, 101, 99, 100, 1000000)`,
  );
  for (const date of ["2026-06-16", "2026-06-17", "2026-06-18"]) {
    insertBar.run(runId, date);
  }
  return {
    id: runId,
    runKey: "run-1",
    mode: "rebalance",
    sessionDate: "2026-06-18",
    startedAt: "2026-06-18T20:00:00.000Z",
    decisionAt: "2026-06-18T20:05:00.000Z",
    universeSnapshotId: snapshotId,
    entryEligible: true,
  };
}

beforeEach(() => {
  Object.assign(process.env, savedEnv);
  process.env.POLYGON_API_KEY = "p";
  process.env.TELEGRAM_BOT_TOKEN = "t";
  process.env.TELEGRAM_CHAT_ID = "c";
  process.env.LLM_PROVIDER = "mock";
  process.env.CUE_SHADOW_FINRA = "1";
});

afterEach(() => {
  Object.assign(process.env, savedEnv);
});

describe("parseFinraDaily", () => {
  it("parses fractional volumes, dedupes identical rows and validates the trailer", () => {
    const body = [
      `\uFEFF${HEADER}`,
      "20260618|AAA|120.5|10|500.25|B,Q,N",
      "20260618|bbb|200|0|400|Q",
      "20260618|AAA|120.5|10|500.25|B,Q,N",
      "2",
    ].join("\r\n");
    const rows = parseFinraDaily(body, "2026-06-18");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      sessionDate: "2026-06-18",
      ticker: "AAA",
      shortVolume: 120.5,
      shortExemptVolume: 10,
      totalVolume: 500.25,
      market: "B,Q,N",
    });
    expect(rows[1]!.ticker).toBe("BBB");
  });

  it("rejects conflicting duplicate rows", () => {
    const body = [
      HEADER,
      "20260618|AAA|120|10|500|B",
      "20260618|AAA|121|10|500|B",
      "2",
    ].join("\n");
    expect(() => parseFinraDaily(body, "2026-06-18")).toThrow(/conflicting duplicate/);
  });

  it("rejects a mismatched trailer count, zero total and short>total", () => {
    expect(() =>
      parseFinraDaily([HEADER, "20260618|AAA|120|10|500|B", "2"].join("\n"), "2026-06-18"),
    ).toThrow(/trailer/);
    expect(() =>
      parseFinraDaily([HEADER, "20260618|AAA|120|10|0|B"].join("\n"), "2026-06-18"),
    ).toThrow(/total volume must be positive/);
    expect(() =>
      parseFinraDaily([HEADER, "20260618|AAA|600|10|500|B"].join("\n"), "2026-06-18"),
    ).toThrow(/exceeds total/);
  });

  it("rejects HTML, bad headers and row date mismatches", () => {
    expect(() => parseFinraDaily("<html>nope</html>", "2026-06-18")).toThrow(/HTML/);
    expect(() => parseFinraDaily("Date|Symbol\n20260618|AAA", "2026-06-18")).toThrow(/header/);
    expect(() =>
      parseFinraDaily([HEADER, "20260617|AAA|1|0|10|B"].join("\n"), "2026-06-18"),
    ).toThrow(/does not match/);
  });
});

describe("collectFinra", () => {
  const NOW = () => new Date("2026-06-18T20:05:00.000Z");

  it("returns SKIPPED DISABLED when the flag is off", async () => {
    delete process.env.CUE_SHADOW_FINRA;
    const db = openDb();
    const run = setupRun(db);
    const deps: FeedDeps = { now: NOW, get: vi.fn() };
    const result = await collectFinra(db, run, deps);
    expect(result.status).toBe("SKIPPED");
    expect(result.reason).toBe("DISABLED");
    expect(deps.get).not.toHaveBeenCalled();
    db.close();
  });

  it("stores FINRA_SHORT evidence for universe tickers and is cached on the next run", async () => {
    const db = openDb();
    const run = setupRun(db);
    const body = [HEADER, "20260618|AAA|120|10|500|B,Q,N", "20260618|ZZZ|1|0|10|Q"].join("\n");
    const get = vi.fn(async (url: string) => {
      if (url.includes("20260618")) {
        return { status: 200, body, headers: {} };
      }
      return { status: 404, body: "", headers: {} };
    });
    const deps: FeedDeps = { now: NOW, get };
    const result = await collectFinra(db, run, deps);
    expect(result.status).toBe("OK");
    const evidence = db
      .prepare(`SELECT subject, payload_json FROM shadow_evidence WHERE kind = 'FINRA_SHORT'`)
      .all() as Array<{ subject: string; payload_json: string }>;
    expect(evidence.map((e) => e.subject)).toEqual(["AAA"]);
    const payload = JSON.parse(evidence[0]!.payload_json) as Record<string, unknown>;
    expect(payload.shortVolume).toBe(120);
    expect(payload.market).toBe("B,Q,N");

    get.mockClear();
    const second = await collectFinra(db, run, {
      now: () => new Date("2026-06-18T20:06:00.000Z"),
      get,
    });
    expect(second.status).toBe("OK");
    const calledUrls = get.mock.calls.map((c) => String(c[0]));
    expect(calledUrls.some((u) => u.includes("20260618"))).toBe(false);
    const receipts = db
      .prepare(`SELECT status FROM shadow_feed_receipts WHERE source = 'FINRA' AND status = 'CACHED'`)
      .all();
    expect(receipts.length).toBeGreaterThan(0);
    db.close();
  });

  it("records NOT_PUBLISHED on 404 and does not synthesize zero rows", async () => {
    const db = openDb();
    const run = setupRun(db);
    const deps: FeedDeps = {
      now: NOW,
      get: vi.fn(async () => ({ status: 404, body: "", headers: {} })),
    };
    const result = await collectFinra(db, run, deps);
    expect(result.status).toBe("OK");
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM shadow_evidence WHERE kind = 'FINRA_SHORT'`).get() as { c: number }).c,
    ).toBe(0);
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM shadow_feed_receipts WHERE source='FINRA' AND status='NOT_PUBLISHED'`).get() as { c: number }).c,
    ).toBeGreaterThan(0);
    db.close();
  });

  it("degrades on network errors without synthetic rows", async () => {
    const db = openDb();
    const run = setupRun(db);
    const deps: FeedDeps = {
      now: NOW,
      get: vi.fn(async () => {
        throw new Error("offline");
      }),
    };
    const result = await collectFinra(db, run, deps);
    expect(result.status).toBe("FAILED");
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM shadow_evidence WHERE kind = 'FINRA_SHORT'`).get() as { c: number }).c,
    ).toBe(0);
    db.close();
  });
});
