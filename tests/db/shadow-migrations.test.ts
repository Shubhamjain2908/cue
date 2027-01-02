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

const SHADOW_FOUNDATION_TABLES = [
  "shadow_universe_snapshots",
  "shadow_universe_membership",
  "shadow_pipeline_runs",
  "shadow_stage_attempts",
  "shadow_evidence",
  "shadow_run_evidence",
  "shadow_run_bars",
  "shadow_regime_daily",
];

const SHADOW_REGULATORY_TABLES = [
  "shadow_feed_receipts",
  "shadow_candidates",
  "shadow_candidate_evidence",
];

const SHADOW_PAPER_TABLES = [
  "shadow_books",
  "shadow_risk_decisions",
  "shadow_orders",
  "shadow_lots",
  "shadow_fills",
  "shadow_book_marks",
];

const SHADOW_REVIEW_TABLES = [
  "shadow_candidate_theses",
  "shadow_portfolio_reviews",
  "shadow_signal_outcomes",
  "shadow_alert_deliveries",
];

describe("shadow migrations 020, 022, 024 and 025", () => {
  it("creates all tables from fresh and is a no-op on second run", () => {
    const db = openDb();
    const first = initSchema(db);
    expect(first.applied).toEqual(
      expect.arrayContaining([
        "020_shadow_foundation",
        "022_shadow_regulatory_candidates",
        "024_shadow_paper_risk",
        "025_shadow_review",
      ]),
    );
    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
      .all() as Array<{ name: string }>;
    for (const table of [
      ...SHADOW_FOUNDATION_TABLES,
      ...SHADOW_REGULATORY_TABLES,
      ...SHADOW_PAPER_TABLES,
      ...SHADOW_REVIEW_TABLES,
    ]) {
      expect(tables.map((t) => t.name)).toContain(table);
    }
    const migrationsBefore = db.prepare(`SELECT COUNT(*) AS c FROM _migrations`).get() as { c: number };
    const second = initSchema(db);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toContain("020_shadow_foundation");
    expect(second.skipped).toContain("022_shadow_regulatory_candidates");
    expect(second.skipped).toContain("024_shadow_paper_risk");
    expect(second.skipped).toContain("025_shadow_review");
    const migrationsAfter = db.prepare(`SELECT COUNT(*) AS c FROM _migrations`).get() as { c: number };
    expect(migrationsAfter.c).toBe(migrationsBefore.c);
    db.close();
  });

  it("upgrades a 020 database, preserves rows, and passes foreign_key_check", () => {
    const db = openDb();
    initSchema(db);
    db.exec(`
      DROP TABLE shadow_alert_deliveries;
      DROP TABLE shadow_signal_outcomes;
      DROP TABLE shadow_portfolio_reviews;
      DROP TABLE shadow_candidate_theses;
      DROP TABLE shadow_book_marks;
      DROP TABLE shadow_fills;
      DROP TABLE shadow_lots;
      DROP TABLE shadow_orders;
      DROP TABLE shadow_risk_decisions;
      DROP TABLE shadow_books;
      DROP TABLE shadow_candidate_evidence;
      DROP TABLE shadow_candidates;
      DROP TABLE shadow_feed_receipts;
      DELETE FROM _migrations WHERE id IN ('022_shadow_regulatory_candidates', '024_shadow_paper_risk', '025_shadow_review');
    `);
    db.prepare(`INSERT INTO pipeline_state (key, value) VALUES ('legacy_key', 'legacy_value')`).run();
    db.prepare(
      `INSERT INTO shadow_universe_snapshots (universe_key, effective_from, known_at, source, fingerprint)
       VALUES ('nasdaq100', '2026-05-20', '2026-05-20T00:00:00.000Z', 'seed', 'fp-1')`,
    ).run();
    const snapshotId = Number(
      (db.prepare(`SELECT id FROM shadow_universe_snapshots LIMIT 1`).get() as { id: number }).id,
    );
    db.prepare(
      `INSERT INTO shadow_pipeline_runs
         (run_key, mode, session_date, started_at, decision_at, universe_snapshot_id, git_sha, contract_version, entry_eligible, input_hash, notes_json)
       VALUES ('run-1', 'rebalance', '2026-06-18', '2026-06-18T20:00:00.000Z', NULL, ?, 'sha', 'shadow-v1', 0, NULL, '{}')`,
    ).run(snapshotId);

    const upgraded = initSchema(db);
    expect(upgraded.applied).toEqual([
      "022_shadow_regulatory_candidates",
      "024_shadow_paper_risk",
      "025_shadow_review",
    ]);
    expect(upgraded.skipped).toContain("020_shadow_foundation");
    expect(
      (db.prepare(`SELECT value FROM pipeline_state WHERE key = 'legacy_key'`).get() as { value: string }).value,
    ).toBe("legacy_value");
    expect(
      (db.prepare(`SELECT run_key FROM shadow_pipeline_runs WHERE id = 1`).get() as { run_key: string }).run_key,
    ).toBe("run-1");
    expect(db.prepare(`PRAGMA foreign_key_check`).all()).toEqual([]);
    const indexes = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`)
      .all() as Array<{ name: string }>;
    expect(indexes.map((i) => i.name)).toEqual(
      expect.arrayContaining([
        "shadow_runs_session",
        "shadow_evidence_asof",
        "shadow_feed_lookup",
        "shadow_candidates_stage",
        "shadow_pending_ticker",
        "shadow_order_event",
        "shadow_open_ticker",
      ]),
    );
    db.close();
  });

  it("keeps each migration self-contained in a transaction with no ledger insert", () => {
    const dir = path.resolve("src/db/migrations");
    for (const file of [
      "020_shadow_foundation.sql",
      "022_shadow_regulatory_candidates.sql",
      "024_shadow_paper_risk.sql",
      "025_shadow_review.sql",
    ]) {
      const sql = fs.readFileSync(path.join(dir, file), "utf8");
      expect(sql).toMatch(/^BEGIN;$/m);
      expect(sql.trimEnd().endsWith("COMMIT;")).toBe(true);
      expect(sql).not.toMatch(/INSERT\s+INTO\s+_migrations/i);
    }
  });

  it("rejects ELIGIBLE candidates without required levels", () => {
    const db = openDb();
    initSchema(db);
    db.prepare(
      `INSERT INTO shadow_pipeline_runs
         (run_key, mode, session_date, started_at, decision_at, universe_snapshot_id, git_sha, contract_version, entry_eligible, input_hash, notes_json)
       VALUES ('run-1', 'rebalance', '2026-06-18', '2026-06-18T20:00:00.000Z', NULL, NULL, 'sha', 'shadow-v1', 0, NULL, '{}')`,
    ).run();
    const insert = db.prepare(
      `INSERT INTO shadow_candidates
         (run_id, policy_version, ticker, sleeve, status, sector, score, rank, entry_ref, stop_ref, target_ref, reason, features_json)
       VALUES (1, 'candidate-v1', 'AAPL', 'MOMENTUM_MF', 'ELIGIBLE', NULL, 0.9, 1, NULL, NULL, NULL, 'X', '{}')`,
    );
    expect(() => insert.run()).toThrow();
    db.close();
  });
});
