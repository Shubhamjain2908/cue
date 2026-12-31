import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

import { computeRegime, persistRegime } from "../../src/analysers/regime.js";
import {
  putEvidence,
  sealRun,
  type RunContext,
} from "../../src/db/shadow-queries.js";
import { initSchema } from "../../src/db/schema.js";
import { addCalendarDays } from "../../src/shared/date-utils.js";
import { importUniverseSnapshot } from "../../src/universe/snapshots.js";

type SqliteConnection = InstanceType<typeof Database>;

const SESSION = "2026-06-18";
const CUTOFF = "2026-06-18T21:00:00.000Z";
const EVIDENCE_AT = "2026-06-18T20:00:00.000Z";

interface ScenarioOptions {
  vixClose?: number;
  vix3mClose?: number;
  yield2Y?: number;
  yield10Y?: number;
  prior10Y?: number;
  includeMemberB?: boolean;
  includeMacro?: boolean;
}

function seedScenario(opts: ScenarioOptions = {}): { db: SqliteConnection; run: RunContext; runId: number } {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  const snapshotId = importUniverseSnapshot(db, {
    universeKey: "test",
    effectiveFrom: "2026-01-01",
    knownAt: "2026-01-01T00:00:00.000Z",
    source: "fixture",
    members: [
      { ticker: "AAA", sector: "XLK" },
      { ticker: "BBB", sector: "XLF" },
    ],
  });
  const info = db
    .prepare(
      `INSERT INTO shadow_pipeline_runs (
         run_key, mode, session_date, started_at, universe_snapshot_id,
         git_sha, contract_version, entry_eligible, notes_json
       ) VALUES ('regime-run', 'rebalance', ?, '2026-06-18T20:00:00.000Z', ?, 'abc', 'shadow-v1', 1, '{}')`,
    )
    .run(SESSION, snapshotId);
  const runId = Number(info.lastInsertRowid);

  const insertBar = db.prepare(
    `INSERT INTO shadow_run_bars
       (run_id, ticker, session_date, open, high, low, close, volume)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1000000)`,
  );
  const start = addCalendarDays(SESSION, -199);
  for (let i = 0; i < 200; i++) {
    const date = addCalendarDays(start, i);
    const last = i === 199;
    const qqqClose = last ? 110 : 100;
    insertBar.run(runId, "QQQ", date, qqqClose, qqqClose * 1.01, qqqClose * 0.99, qqqClose);
    for (const ticker of ["AAA", "BBB"]) {
      if (ticker === "BBB" && opts.includeMemberB === false) {
        continue;
      }
      const close = last ? 120 : 100;
      insertBar.run(runId, ticker, date, close, close * 1.01, close * 0.99, close);
    }
  }

  if (opts.includeMacro !== false) {
    const vixClose = opts.vixClose ?? 15;
    const vix3mClose = opts.vix3mClose ?? 20;
    putEvidence(db, {
      source: "CBOE",
      sourceKey: `VIX:${SESSION}`,
      kind: "MACRO_POINT",
      subject: "VIX",
      sessionDate: SESSION,
      availableAt: EVIDENCE_AT,
      observedAt: EVIDENCE_AT,
      sourceUrl: "https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv",
      payload: { series: "VIX", sessionDate: SESSION, close: vixClose },
    });
    putEvidence(db, {
      source: "CBOE",
      sourceKey: `VIX3M:${SESSION}`,
      kind: "MACRO_POINT",
      subject: "VIX3M",
      sessionDate: SESSION,
      availableAt: EVIDENCE_AT,
      observedAt: EVIDENCE_AT,
      sourceUrl: "https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX3M_History.csv",
      payload: { series: "VIX3M", sessionDate: SESSION, close: vix3mClose },
    });
    const y2 = opts.yield2Y ?? 4.0;
    const y10 = opts.yield10Y ?? 4.5;
    const prior = opts.prior10Y ?? 5.0;
    for (let i = 20; i >= 0; i--) {
      const date = addCalendarDays(SESSION, -i);
      putEvidence(db, {
        source: "USTREASURY",
        sourceKey: `UST:${date}`,
        kind: "MACRO_POINT",
        subject: "UST",
        sessionDate: date,
        availableAt: EVIDENCE_AT,
        observedAt: EVIDENCE_AT,
        sourceUrl: "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/2026/all",
        payload: {
          series: "UST",
          sessionDate: date,
          yield2Y: y2,
          yield10Y: i === 20 ? prior : y10,
        },
      });
    }
  }

  const run = sealRun(db, runId, CUTOFF);
  return { db, run, runId };
}

describe("computeRegime", () => {
  it("returns RISK_ON with full coverage and all positive components", () => {
    const { db, run } = seedScenario();
    const result = computeRegime(db, run);
    expect(result.state).toBe("RISK_ON");
    expect(result.score).toBe(5);
    expect(result.breadthCoverage).toBe(1);
    expect(result.metrics.qqq_trend).toBe(1);
    expect(result.metrics.breadth_component).toBe(1);
    expect(result.metrics.vix_term_component).toBe(1);
    expect(result.metrics.curve_component).toBe(1);
    expect(result.metrics.change_10y_component).toBe(1);
    expect(result.metrics.spread_bps).toBe(50);
    expect(result.metrics.change_10y_bps).toBe(-50);
    expect(Array.isArray(result.metrics.evidence_ids)).toBe(true);
    expect(result.reasons).toEqual([]);
    db.close();
  });

  it("returns UNKNOWN when breadth coverage falls below 80%", () => {
    const { db, run } = seedScenario({ includeMemberB: false });
    const result = computeRegime(db, run);
    expect(result.state).toBe("UNKNOWN");
    expect(result.score).toBeNull();
    expect(result.breadthCoverage).toBe(0.5);
    expect(result.reasons).toContain("MISSING_BREADTH_COVERAGE");
    db.close();
  });

  it("returns UNKNOWN when sealed macro evidence is missing", () => {
    const { db, run } = seedScenario({ includeMacro: false });
    const result = computeRegime(db, run);
    expect(result.state).toBe("UNKNOWN");
    expect(result.score).toBeNull();
    expect(result.reasons).toContain("MISSING_VIX_TERM");
    expect(result.reasons).toContain("MISSING_TREASURY_CURVE");
    db.close();
  });

  it("uses DEFENSIVE when VIX/VIX3M is above 1.05 even with a high score", () => {
    const { db, run } = seedScenario({ vixClose: 30, vix3mClose: 20 });
    const result = computeRegime(db, run);
    expect(result.state).toBe("DEFENSIVE");
    expect(result.score).toBe(3);
    expect(result.metrics.vix_term_component).toBe(-1);
    db.close();
  });

  it("applies threshold ties as zero components", () => {
    const { db, run } = seedScenario({
      vixClose: 19,
      vix3mClose: 20,
      yield2Y: 4.5,
      yield10Y: 4.5,
      prior10Y: 4.5,
    });
    const result = computeRegime(db, run);
    expect(result.metrics.vix_term_component).toBe(0);
    expect(result.metrics.curve_component).toBe(0);
    expect(result.metrics.change_10y_component).toBe(0);
    expect(result.score).toBe(2);
    expect(result.state).toBe("RISK_ON");
    db.close();
  });

  it("persists UNKNOWN with null score and upserts on retry", () => {
    const { db, run, runId } = seedScenario({ includeMemberB: false });
    const result = computeRegime(db, run);
    persistRegime(db, runId, result);
    persistRegime(db, runId, { ...result, reasons: ["RETRY"] });
    const row = db
      .prepare(`SELECT state, score, breadth_coverage, reasons_json FROM shadow_regime_daily WHERE run_id = ?`)
      .get(runId) as { state: string; score: number | null; breadth_coverage: number; reasons_json: string };
    expect(row.state).toBe("UNKNOWN");
    expect(row.score).toBeNull();
    expect(row.breadth_coverage).toBe(0.5);
    expect(row.reasons_json).toContain("RETRY");
    db.close();
  });
});
