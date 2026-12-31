import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

import {
  canonicalJson,
  captureRunBars,
  listRunEvidence,
  putEvidence,
  sealRun,
  type EvidenceInput,
  type RunContext,
} from "../../src/db/shadow-queries.js";
import { insertDailyPrices } from "../../src/db/queries.js";
import { initSchema } from "../../src/db/schema.js";
import { importUniverseSnapshot } from "../../src/universe/snapshots.js";

type SqliteConnection = InstanceType<typeof Database>;

function openDb(): SqliteConnection {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  return db;
}

function insertRun(db: SqliteConnection, overrides?: Partial<RunContext>): RunContext {
  const run: RunContext = {
    id: 0,
    runKey: overrides?.runKey ?? "run-1",
    mode: overrides?.mode ?? "rebalance",
    sessionDate: overrides?.sessionDate ?? "2026-06-18",
    startedAt: overrides?.startedAt ?? "2026-06-18T20:00:00.000Z",
    decisionAt: overrides?.decisionAt ?? null,
    universeSnapshotId: overrides?.universeSnapshotId ?? null,
    entryEligible: overrides?.entryEligible ?? false,
  };
  const info = db
    .prepare(
      `INSERT INTO shadow_pipeline_runs (
         run_key, mode, session_date, started_at, decision_at,
         universe_snapshot_id, git_sha, contract_version, entry_eligible,
         input_hash, notes_json
       ) VALUES (?, ?, ?, ?, NULL, ?, 'abc', 'shadow-v1', ?, NULL, '{}')`,
    )
    .run(
      run.runKey,
      run.mode,
      run.sessionDate,
      run.startedAt,
      run.universeSnapshotId,
      run.entryEligible ? 1 : 0,
    );
  return { ...run, id: Number(info.lastInsertRowid) };
}

const baseEvidence: EvidenceInput = {
  source: "CBOE",
  sourceKey: "VIX:2026-06-18",
  kind: "MACRO_POINT",
  subject: "VIX",
  sessionDate: "2026-06-18",
  availableAt: "2026-06-18T20:00:00.000Z",
  observedAt: "2026-06-18T20:00:00.000Z",
  sourceUrl: "https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv",
  payload: { close: 15.2 },
};

describe("canonicalJson", () => {
  it("sorts object keys recursively and keeps array order", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 4, c: 3 }, 2] })).toBe('{"a":[{"c":3,"d":4},2],"b":1}');
  });

  it("rejects undefined and non-finite values", () => {
    expect(() => canonicalJson({ a: undefined })).toThrow("undefined");
    expect(() => canonicalJson({ a: Number.NaN })).toThrow("non-finite");
    expect(() => canonicalJson([Number.POSITIVE_INFINITY])).toThrow("non-finite");
  });
});

describe("putEvidence revisions", () => {
  it("preserves the original observation for an identical latest payload", () => {
    const db = openDb();
    const first = putEvidence(db, baseEvidence);
    const second = putEvidence(db, {
      ...baseEvidence,
      observedAt: "2026-06-18T21:00:00.000Z",
      availableAt: "2026-06-18T21:00:00.000Z",
    });
    expect(second).toBe(first);
    const count = db.prepare(`SELECT COUNT(*) AS c FROM shadow_evidence`).get() as { c: number };
    expect(count.c).toBe(1);
    db.close();
  });

  it("appends a revision on change and on later reversion", () => {
    const db = openDb();
    const id1 = putEvidence(db, baseEvidence);
    const id2 = putEvidence(db, {
      ...baseEvidence,
      observedAt: "2026-06-18T21:00:00.000Z",
      availableAt: "2026-06-18T21:00:00.000Z",
      payload: { close: 16.0 },
    });
    const id3 = putEvidence(db, {
      ...baseEvidence,
      observedAt: "2026-06-18T22:00:00.000Z",
      availableAt: "2026-06-18T22:00:00.000Z",
      payload: { close: 15.2 },
    });
    expect(id2).not.toBe(id1);
    expect(id3).not.toBe(id1);
    expect(id3).not.toBe(id2);
    const rows = db
      .prepare(`SELECT revision FROM shadow_evidence ORDER BY id ASC`)
      .all() as Array<{ revision: string }>;
    expect(new Set(rows.map((r) => r.revision)).size).toBe(3);
    db.close();
  });

  it("rejects non-allowlisted URLs and invalid timestamps", () => {
    const db = openDb();
    expect(() =>
      putEvidence(db, { ...baseEvidence, sourceUrl: "http://example.com/x.csv" }),
    ).toThrow();
    expect(() =>
      putEvidence(db, { ...baseEvidence, observedAt: "2026-06-18T20:00:00Z" }),
    ).toThrow();
    db.close();
  });
});

describe("captureRunBars", () => {
  it("captures only valid OHLCV bars within 600 calendar days", () => {
    const db = openDb();
    const run = insertRun(db);
    insertDailyPrices(db, "QQQ", [
      { date: "2026-06-17", open: 10, high: 11, low: 9, close: 10.5, volume: 100 },
      { date: "2026-06-18", open: 10.5, high: 12, low: 10, close: 11.5, volume: 200 },
    ]);
    insertDailyPrices(db, "AAA", [
      { date: "2026-06-18", open: 0, high: 12, low: 10, close: 11.5, volume: 200 },
      { date: "2026-06-18", open: 5, high: 4, low: 6, close: 5, volume: 200 },
    ]);
    // Invalid low > open/close violates the bar CHECK; must be filtered before insert.
    insertDailyPrices(db, "BBB", [
      { date: "2026-06-18", open: 5, high: 4, low: 6, close: 5, volume: 200 },
    ]);
    captureRunBars(db, run, ["QQQ", "AAA", "BBB", "MISSING"]);
    const rows = db
      .prepare(`SELECT ticker, session_date FROM shadow_run_bars WHERE run_id = ? ORDER BY ticker, session_date`)
      .all(run.id) as Array<{ ticker: string; session_date: string }>;
    expect(rows).toEqual([
      { ticker: "QQQ", session_date: "2026-06-17" },
      { ticker: "QQQ", session_date: "2026-06-18" },
    ]);
    db.close();
  });
});

describe("sealRun", () => {
  it("links the latest eligible revisions, hashes inputs, and stays idempotent", () => {
    const db = openDb();
    const snapshotId = importUniverseSnapshot(db, {
      universeKey: "test",
      effectiveFrom: "2026-01-01",
      knownAt: "2026-01-01T00:00:00.000Z",
      source: "fixture",
      members: [
        { ticker: "AAA", sector: "XLK" },
        { ticker: "BBB", sector: null },
      ],
    });
    const run = insertRun(db, { universeSnapshotId: snapshotId });
    insertDailyPrices(db, "QQQ", [
      { date: "2026-06-18", open: 10, high: 11, low: 9, close: 10.5, volume: 100 },
    ]);
    captureRunBars(db, run, ["QQQ"]);

    const old = putEvidence(db, baseEvidence);
    const v1 = putEvidence(db, {
      ...baseEvidence,
      observedAt: "2026-06-18T20:30:00.000Z",
      availableAt: "2026-06-18T20:30:00.000Z",
      payload: { close: 15.3 },
    });
    putEvidence(db, {
      ...baseEvidence,
      observedAt: "2026-06-18T21:00:00.000Z",
      availableAt: "2026-06-18T21:00:00.000Z",
      payload: { close: 99 },
    });
    putEvidence(db, {
      ...baseEvidence,
      sourceKey: "VIX:2026-06-19",
      sessionDate: "2026-06-19",
      observedAt: "2026-06-18T20:10:00.000Z",
      availableAt: "2026-06-18T20:10:00.000Z",
    });

    const cutoff = "2026-06-18T20:45:00.000Z";
    const sealed = sealRun(db, run.id, cutoff);
    expect(sealed.decisionAt).toBe(cutoff);
    const hash = (db.prepare(`SELECT input_hash FROM shadow_pipeline_runs WHERE id = ?`).get(run.id) as { input_hash: string }).input_hash;
    expect(hash).toHaveLength(64);

    const linked = listRunEvidence(db, run.id, "MACRO_POINT");
    expect(linked.map((r) => r.id)).toEqual([v1]);
    expect(linked.map((r) => r.id)).not.toContain(old);

    // Later price upsert and later evidence do not change a sealed run.
    db.prepare(`UPDATE daily_prices SET close = 50 WHERE ticker = 'QQQ'`).run();
    putEvidence(db, {
      ...baseEvidence,
      observedAt: "2026-06-18T22:00:00.000Z",
      availableAt: "2026-06-18T22:00:00.000Z",
      payload: { close: 1 },
    });
    const resealed = sealRun(db, run.id, "2026-06-18T23:00:00.000Z");
    const hash2 = (db.prepare(`SELECT input_hash FROM shadow_pipeline_runs WHERE id = ?`).get(run.id) as { input_hash: string }).input_hash;
    expect(resealed.decisionAt).toBe(cutoff);
    expect(hash2).toBe(hash);
    db.close();
  });

  it("rejects an invalid cutoff timestamp", () => {
    const db = openDb();
    const run = insertRun(db);
    expect(() => sealRun(db, run.id, "2026-06-18T20:00:00Z")).toThrow("invalid cutoff");
    db.close();
  });
});
