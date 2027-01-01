import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

import type { RunContext, ShadowBar } from "../../src/db/shadow-queries.js";
import { initSchema } from "../../src/db/schema.js";
import { buildCandidates } from "../../src/strategies/candidates.js";
import {
  importUniverseSnapshot,
  type SnapshotMember,
} from "../../src/universe/snapshots.js";
import { bar, weekdaySessions } from "./fixtures.js";

type SqliteConnection = InstanceType<typeof Database>;

function openDb(): SqliteConnection {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  return db;
}

function insertRun(
  db: SqliteConnection,
  input: {
    runKey: string;
    mode: "rebalance" | "stop";
    sessionDate: string;
    snapshotId: number | null;
    bars?: Map<string, ShadowBar[]>;
  },
): RunContext {
  db.prepare(
    `INSERT INTO shadow_pipeline_runs
       (run_key, mode, session_date, started_at, decision_at, universe_snapshot_id, git_sha, contract_version, entry_eligible, input_hash, notes_json)
     VALUES (?, ?, ?, '2026-06-18T20:00:00.000Z', '2026-06-18T20:05:00.000Z', ?, 'sha', 'shadow-v1', 1, 'hash', '{}')`,
  ).run(input.runKey, input.mode, input.sessionDate, input.snapshotId);
  const id = Number(
    (db.prepare(`SELECT id FROM shadow_pipeline_runs WHERE run_key = ?`).get(input.runKey) as { id: number }).id,
  );
  if (input.bars !== undefined) {
    const insert = db.prepare(
      `INSERT INTO shadow_run_bars (run_id, ticker, session_date, open, high, low, close, volume)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const [ticker, list] of input.bars) {
      for (const b of list) {
        insert.run(id, ticker, b.sessionDate, b.open, b.high, b.low, b.close, b.volume);
      }
    }
  }
  return {
    id,
    runKey: input.runKey,
    mode: input.mode,
    sessionDate: input.sessionDate,
    startedAt: "2026-06-18T20:00:00.000Z",
    decisionAt: "2026-06-18T20:05:00.000Z",
    universeSnapshotId: input.snapshotId,
    entryEligible: true,
  };
}

function snapshotId(db: SqliteConnection, members: SnapshotMember[]): number {
  return importUniverseSnapshot(db, {
    universeKey: "nasdaq100",
    effectiveFrom: "2026-05-20",
    knownAt: "2026-05-20T00:00:00.000Z",
    source: "test",
    members,
  });
}

function momentumBars(sessions: string[]): ShadowBar[] {
  return sessions.map((d, i) => {
    let close = 100;
    if (i >= 200 && i <= 230) close = 110;
    if (i >= 231 && i <= 250) close = 120;
    if (i === 251) close = 132;
    const volume = i === 251 ? 5_000_000 : 2_000_000;
    return { sessionDate: d, open: close, high: close + 1, low: close - 1, close, volume };
  });
}

describe("buildCandidates", () => {
  it("assigns deterministic ranks per sleeve by score desc then ticker ASCII", () => {
    const db = openDb();
    const sessions = weekdaySessions(252, "2026-06-18");
    const session = sessions[sessions.length - 1]!;
    const snap = snapshotId(db, [
      { ticker: "AAA", sector: "XLK" },
      { ticker: "BBB", sector: "XLK" },
    ]);
    const bars = new Map<string, ShadowBar[]>([
      ["QQQ", sessions.map((d) => bar(d, 100, 100_000_000))],
      ["XLK", sessions.map((d) => bar(d, 100, 100_000_000))],
      ["AAA", momentumBars(sessions)],
      ["BBB", momentumBars(sessions)],
    ]);
    const run = insertRun(db, { runKey: "r-reb", mode: "rebalance", sessionDate: session, snapshotId: snap, bars });
    const count = buildCandidates(db, run);
    expect(count).toBe(6);

    const rows = db
      .prepare(
        `SELECT ticker, sleeve, status, score, rank, reason, features_json
         FROM shadow_candidates WHERE run_id = ? ORDER BY sleeve, rank`,
      )
      .all(run.id) as Array<{
      ticker: string;
      sleeve: string;
      status: string;
      score: number | null;
      rank: number | null;
      reason: string;
      features_json: string;
    }>;
    const momentum = rows.filter((r) => r.sleeve === "MOMENTUM_MF");
    expect(momentum).toHaveLength(2);
    expect(momentum[0]).toMatchObject({ ticker: "AAA", status: "ELIGIBLE", rank: 1 });
    expect(momentum[1]).toMatchObject({ ticker: "BBB", status: "ELIGIBLE", rank: 2 });
    expect(momentum[0]!.score).toBeCloseTo(momentum[1]!.score!, 10);
    expect(JSON.parse(momentum[0]!.features_json) as Record<string, unknown>).toHaveProperty(
      "m12_1",
    );

    const quality = rows.filter((r) => r.sleeve === "QUALITY_GARP");
    expect(quality.every((r) => r.status === "ABSTAIN" && r.rank === null)).toBe(true);
    const catalyst = rows.filter((r) => r.sleeve === "EARNINGS_CATALYST");
    expect(catalyst.every((r) => r.reason === "NO_EVENT" && r.rank === null)).toBe(true);

    // Second call is a no-op and returns the same count.
    expect(buildCandidates(db, run)).toBe(6);
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM shadow_candidates WHERE run_id = ?`).get(run.id) as { c: number }).c,
    ).toBe(6);

    // Stop mode evaluates catalyst only.
    const stopRun = insertRun(db, { runKey: "r-stop", mode: "stop", sessionDate: session, snapshotId: snap, bars });
    expect(buildCandidates(db, stopRun)).toBe(2);
    const stopSleeves = db
      .prepare(`SELECT DISTINCT sleeve FROM shadow_candidates WHERE run_id = ?`)
      .all(stopRun.id) as Array<{ sleeve: string }>;
    expect(stopSleeves.map((s) => s.sleeve)).toEqual(["EARNINGS_CATALYST"]);
    db.close();
  });

  it("persists abstentions for all sleeves and no writes for missing universe", () => {
    const db = openDb();
    const snap = snapshotId(db, [{ ticker: "AAA", sector: null }]);
    const bars = new Map<string, ShadowBar[]>([
      ["QQQ", [bar("2026-06-18", 100, 1_000_000)]],
    ]);
    const run = insertRun(db, {
      runKey: "r-null",
      mode: "rebalance",
      sessionDate: "2026-06-18",
      snapshotId: snap,
      bars,
    });
    expect(buildCandidates(db, run)).toBe(3);
    const rows = db
      .prepare(`SELECT status, reason FROM shadow_candidates WHERE run_id = ? ORDER BY sleeve`)
      .all(run.id) as Array<{ status: string; reason: string }>;
    expect(rows).toEqual([
      { status: "ABSTAIN", reason: "NO_SECTOR" },
      { status: "ABSTAIN", reason: "NO_SECTOR" },
      { status: "ABSTAIN", reason: "NO_SECTOR" },
    ]);

    const noSnapRun = insertRun(db, {
      runKey: "r-nosnap",
      mode: "rebalance",
      sessionDate: "2026-06-18",
      snapshotId: null,
      bars,
    });
    expect(buildCandidates(db, noSnapRun)).toBe(0);
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM shadow_candidates WHERE run_id = ?`).get(noSnapRun.id) as { c: number }).c,
    ).toBe(0);
    db.close();
  });
});
