import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

import { initSchema } from "../../src/db/schema.js";

function openDb(): InstanceType<typeof Database> {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  return db;
}

const SHADOW_TABLES = [
  "shadow_universe_snapshots",
  "shadow_universe_membership",
  "shadow_pipeline_runs",
  "shadow_stage_attempts",
  "shadow_evidence",
  "shadow_run_evidence",
  "shadow_run_bars",
  "shadow_regime_daily",
];

describe("shadow migrations 020 and 021", () => {
  it("create all tables from fresh and are a no-op on second run", () => {
    const db = openDb();
    const first = initSchema(db);
    expect(first.applied).toEqual(expect.arrayContaining(["020_shadow_run_evidence", "021_shadow_regime"]));
    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
      .all() as Array<{ name: string }>;
    for (const table of SHADOW_TABLES) {
      expect(tables.map((t) => t.name)).toContain(table);
    }
    const migrationsBefore = db.prepare(`SELECT COUNT(*) AS c FROM _migrations`).get() as { c: number };
    const second = initSchema(db);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toContain("020_shadow_run_evidence");
    expect(second.skipped).toContain("021_shadow_regime");
    const migrationsAfter = db.prepare(`SELECT COUNT(*) AS c FROM _migrations`).get() as { c: number };
    expect(migrationsAfter.c).toBe(migrationsBefore.c);
    db.close();
  });

  it("upgrades a 019 database, preserves historical rows, and passes foreign_key_check", () => {
    const db = openDb();
    initSchema(db);
    db.exec(`
      DROP TABLE shadow_regime_daily;
      DROP TABLE shadow_run_bars;
      DROP TABLE shadow_run_evidence;
      DROP TABLE shadow_evidence;
      DROP TABLE shadow_stage_attempts;
      DROP TABLE shadow_pipeline_runs;
      DROP TABLE shadow_universe_membership;
      DROP TABLE shadow_universe_snapshots;
      DELETE FROM _migrations WHERE id IN ('020_shadow_run_evidence', '021_shadow_regime');
    `);
    db.prepare(`INSERT INTO pipeline_state (key, value) VALUES ('legacy_key', 'legacy_value')`).run();
    db.prepare(
      `INSERT INTO daily_prices (ticker, date, open, high, low, close, volume)
       VALUES ('QQQ', '2026-06-18', 100, 101, 99, 100.5, 1000)`,
    ).run();

    const upgraded = initSchema(db);
    expect(upgraded.applied).toEqual(["020_shadow_run_evidence", "021_shadow_regime"]);
    expect(upgraded.skipped).toContain("019_position_fill_state");
    expect((db.prepare(`SELECT value FROM pipeline_state WHERE key = 'legacy_key'`).get() as { value: string }).value).toBe(
      "legacy_value",
    );
    expect(
      (db.prepare(`SELECT close FROM daily_prices WHERE ticker = 'QQQ' AND date = '2026-06-18'`).get() as { close: number })
        .close,
    ).toBe(100.5);
    const fk = db.prepare(`PRAGMA foreign_key_check`).all();
    expect(fk).toEqual([]);
    const indexes = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`)
      .all() as Array<{ name: string }>;
    expect(indexes.map((i) => i.name)).toEqual(
      expect.arrayContaining(["shadow_runs_session", "shadow_evidence_asof"]),
    );
    db.close();
  });

  it("keeps each migration self-contained in a transaction with no ledger insert", () => {
    const dir = path.resolve("src/db/migrations");
    for (const file of ["020_shadow_run_evidence.sql", "021_shadow_regime.sql"]) {
      const sql = fs.readFileSync(path.join(dir, file), "utf8");
      expect(sql).toMatch(/^BEGIN;$/m);
      expect(sql.trimEnd().endsWith("COMMIT;")).toBe(true);
      expect(sql).not.toMatch(/INSERT\s+INTO\s+_migrations/i);
    }
  });
});
