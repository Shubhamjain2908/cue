import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { initSchema } from "../../src/db/schema.js";
import {
  ensureCheckedInUniverseSnapshot,
  importUniverseSnapshot,
  resolveUniverseSnapshot,
} from "../../src/universe/snapshots.js";

type SqliteConnection = InstanceType<typeof Database>;
const tempDirs: string[] = [];

function openDb(): SqliteConnection {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  return db;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("universe snapshots", () => {
  it("imports idempotently and resolves by effective date and knowledge time", () => {
    const db = openDb();
    const id1 = importUniverseSnapshot(db, {
      universeKey: "test",
      effectiveFrom: "2026-01-01",
      knownAt: "2026-01-02T00:00:00.000Z",
      source: "fixture-a",
      members: [
        { ticker: "AAA", sector: "XLK" },
        { ticker: "BBB", sector: null },
      ],
    });
    const id2 = importUniverseSnapshot(db, {
      universeKey: "test",
      effectiveFrom: "2026-01-01",
      knownAt: "2026-01-03T00:00:00.000Z",
      source: "fixture-a",
      members: [
        { ticker: "BBB", sector: null },
        { ticker: "AAA", sector: "XLK" },
      ],
    });
    expect(id2).toBe(id1);

    const later = importUniverseSnapshot(db, {
      universeKey: "test",
      effectiveFrom: "2026-02-01",
      knownAt: "2026-02-02T00:00:00.000Z",
      source: "fixture-b",
      members: [{ ticker: "CCC", sector: "XLF" }],
    });

    expect(resolveUniverseSnapshot(db, "test", "2025-12-31", "2026-03-01T00:00:00.000Z")).toBeNull();
    expect(
      resolveUniverseSnapshot(db, "test", "2026-01-15", "2026-01-02T12:00:00.000Z")?.id,
    ).toBe(id1);
    expect(
      resolveUniverseSnapshot(db, "test", "2026-03-01", "2026-02-02T00:00:00.000Z")?.members,
    ).toEqual([{ ticker: "CCC", sector: "XLF" }]);
    expect(later).not.toBe(id1);
    db.close();
  });

  it("seeds the checked-in Nasdaq-100 snapshot once when metadata matches", () => {
    const db = openDb();
    const first = ensureCheckedInUniverseSnapshot(db, "nasdaq100", "2026-06-18T20:00:00.000Z");
    expect(first).not.toBeNull();
    const second = ensureCheckedInUniverseSnapshot(db, "nasdaq100", "2026-06-19T20:00:00.000Z");
    expect(second).toBe(first);
    const snapshot = resolveUniverseSnapshot(db, "nasdaq100", "2026-06-18", "2026-06-18T20:00:00.000Z");
    expect(snapshot?.members).toHaveLength(101);
    expect(snapshot?.members.every((m) => m.sector === null)).toBe(true);
    db.close();
  });

  it("does not seed when metadata is missing or mismatched", () => {
    const db = openDb();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cue-universe-"));
    tempDirs.push(root);
    fs.mkdirSync(path.join(root, "data", "universe"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "data", "universe", "nasdaq100.json"),
      JSON.stringify({ tickers: ["AAA", "BBB"] }),
    );
    fs.writeFileSync(
      path.join(root, "data", "universe", "_meta.json"),
      JSON.stringify({
        universe_name: "Nasdaq 100",
        as_of_date: "2026-05-20",
        total_ticker_count: 3,
        system_additions: ["QQQ"],
      }),
    );
    const seeded = ensureCheckedInUniverseSnapshot(
      db,
      "nasdaq100",
      "2026-06-18T20:00:00.000Z",
      root,
    );
    expect(seeded).toBeNull();
    const count = db.prepare(`SELECT COUNT(*) AS c FROM shadow_universe_snapshots`).get() as {
      c: number;
    };
    expect(count.c).toBe(0);
    db.close();
  });
});
