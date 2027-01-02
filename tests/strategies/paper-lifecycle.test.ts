import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getShadowConfig } from "../../src/config/index.js";
import { initSchema } from "../../src/db/schema.js";
import type { RunContext } from "../../src/db/shadow-queries.js";
import {
  allocateShadowBook,
  DEFAULT_SHADOW_BOOK_KEY,
  settleAndMarkShadowBook,
} from "../../src/strategies/paper-lifecycle.js";
import { weekdaySessions } from "./fixtures.js";

const savedEnv = { ...process.env };

function openDb(): InstanceType<typeof Database> {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  return db;
}

function insertRun(
  db: InstanceType<typeof Database>,
  args: {
    runKey: string;
    sessionDate: string;
    decisionAt: string | null;
    mode?: "rebalance" | "stop";
    entryEligible?: boolean;
  },
): RunContext {
  const startedAt = `${args.sessionDate}T20:00:00.000Z`;
  const mode = args.mode ?? "rebalance";
  const entryEligible = args.entryEligible ?? true;
  db.prepare(
    `INSERT INTO shadow_pipeline_runs
       (run_key, mode, session_date, started_at, decision_at, universe_snapshot_id,
        git_sha, contract_version, entry_eligible, input_hash, notes_json)
     VALUES (?, ?, ?, ?, ?, NULL, 'sha', 'shadow-v1', ?, ?, '{}')`,
  ).run(
    args.runKey,
    mode,
    args.sessionDate,
    startedAt,
    args.decisionAt,
    entryEligible ? 1 : 0,
    args.decisionAt === null ? null : "hash",
  );
  const row = db
    .prepare(`SELECT id FROM shadow_pipeline_runs WHERE run_key = ?`)
    .get(args.runKey) as { id: number };
  return {
    id: row.id,
    runKey: args.runKey,
    mode,
    sessionDate: args.sessionDate,
    startedAt,
    decisionAt: args.decisionAt,
    universeSnapshotId: null,
    entryEligible,
  };
}

interface BarInput {
  date: string;
  open: number;
  close: number;
  high?: number;
  low?: number;
}

function insertBars(
  db: InstanceType<typeof Database>,
  runId: number,
  ticker: string,
  bars: BarInput[],
): void {
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO shadow_run_bars
       (run_id, ticker, session_date, open, high, low, close, volume)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1000000)`,
  );
  for (const bar of bars) {
    const high = bar.high ?? Math.max(bar.open, bar.close) + 1;
    const low = bar.low ?? Math.max(0.01, Math.min(bar.open, bar.close) - 1);
    stmt.run(runId, ticker, bar.date, bar.open, high, low, bar.close);
  }
}

function insertCandidate(
  db: InstanceType<typeof Database>,
  runId: number,
  args: {
    ticker?: string;
    sleeve?: "MOMENTUM_MF" | "QUALITY_GARP" | "EARNINGS_CATALYST";
    status?: "ELIGIBLE" | "WATCH" | "ABSTAIN" | "REJECT";
    sector?: "XLK" | "XLF" | "XLV" | "XLY" | "XLC" | "XLI" | "XLP" | "XLE" | "XLU" | "XLRE" | "XLB" | null;
    rank?: number | null;
    entry?: number | null;
    stop?: number | null;
    target?: number | null;
    features?: Record<string, unknown>;
  } = {},
): number {
  const status = args.status ?? "ELIGIBLE";
  const ticker = args.ticker ?? "AAA";
  const sleeve = args.sleeve ?? "MOMENTUM_MF";
  const sector = args.sector === undefined ? "XLK" : args.sector;
  const rank = args.rank === undefined ? (status === "ELIGIBLE" ? 1 : null) : args.rank;
  const entry = args.entry === undefined ? 100 : args.entry;
  const stop = args.stop === undefined ? 90 : args.stop;
  const target = args.target === undefined ? 120 : args.target;
  const info = db
    .prepare(
      `INSERT INTO shadow_candidates
         (run_id, policy_version, ticker, sleeve, status, sector, score, rank,
          entry_ref, stop_ref, target_ref, expiry_session_count, reason, features_json)
       VALUES (?, 'candidate-v1', ?, ?, ?, ?, ?, ?, ?, ?, ?, 3, 'TEST', ?)`,
    )
    .run(
      runId,
      ticker,
      sleeve,
      status,
      sector,
      status === "ELIGIBLE" ? 0.9 : null,
      rank,
      entry,
      stop,
      target,
      JSON.stringify(args.features ?? {}),
    );
  return Number(info.lastInsertRowid);
}

function insertRegime(
  db: InstanceType<typeof Database>,
  runId: number,
  state: "RISK_ON" | "NEUTRAL" | "DEFENSIVE" | "UNKNOWN" = "RISK_ON",
): void {
  db.prepare(
    `INSERT INTO shadow_regime_daily
       (run_id, policy_version, state, score, breadth_coverage, metrics_json, reasons_json)
     VALUES (?, 'us-regime-v1', ?, ?, 1, '{}', '[]')`,
  ).run(runId, state, state === "UNKNOWN" ? null : 3);
}

function fillBar(date: string, open: number, close: number, high?: number, low?: number): BarInput {
  return { date, open, close, high, low };
}

describe("shadow paper lifecycle", () => {
  beforeEach(() => {
    Object.assign(process.env, savedEnv);
    process.env.POLYGON_API_KEY = "p";
    process.env.TELEGRAM_BOT_TOKEN = "t";
    process.env.TELEGRAM_CHAT_ID = "c";
    process.env.LLM_PROVIDER = "mock";
    delete process.env.CUE_SHADOW_INITIAL_CASH_USD;
  });

  afterEach(() => {
    Object.assign(process.env, savedEnv);
  });

  function seedRun1(db: InstanceType<typeof Database>, overrides: { stop?: number } = {}) {
    const run1 = insertRun(db, {
      runKey: "run-1",
      sessionDate: "2026-06-18",
      decisionAt: "2026-06-18T20:05:00.000Z",
    });
    insertBars(db, run1.id, "QQQ", [fillBar("2026-06-18", 100, 100)]);
    insertBars(db, run1.id, "AAA", [fillBar("2026-06-18", 100, 100)]);
    insertCandidate(db, run1.id, { stop: overrides.stop ?? 90 });
    insertRegime(db, run1.id, "RISK_ON");
    const mark = settleAndMarkShadowBook(db, run1, DEFAULT_SHADOW_BOOK_KEY);
    expect(mark.status).toBe("OK");
    const alloc = allocateShadowBook(db, run1, DEFAULT_SHADOW_BOOK_KEY);
    expect(alloc.status).toBe("OK");
    return run1;
  }

  it("allocates, fills at next open, marks, and exits on a later open", () => {
    const db = openDb();
    const run1 = seedRun1(db);

    const decision = db
      .prepare(`SELECT decision, reason, quantity, risk_cents, notional_cents FROM shadow_risk_decisions`)
      .get() as {
      decision: string;
      reason: string;
      quantity: number;
      risk_cents: number;
      notional_cents: number;
    };
    expect(decision).toEqual({
      decision: "APPROVE",
      reason: "APPROVED",
      quantity: 12,
      risk_cents: 12_120,
      notional_cents: 120_120,
    });
    const order = db
      .prepare(`SELECT status, quantity, stop_ref, reserved_cash_cents, reserved_risk_cents, eligible_after FROM shadow_orders`)
      .get() as {
      status: string;
      quantity: number;
      stop_ref: number;
      reserved_cash_cents: number;
      reserved_risk_cents: number;
      eligible_after: string;
    };
    expect(order).toEqual({
      status: "PENDING",
      quantity: 12,
      stop_ref: 90,
      reserved_cash_cents: 120_120,
      reserved_risk_cents: 12_120,
      eligible_after: "2026-06-18T20:05:00.000Z",
    });

    // Run 2: next session, AAA opens at 101 -> fill 101 * 1.001.
    const run2 = insertRun(db, {
      runKey: "run-2",
      sessionDate: "2026-06-19",
      decisionAt: "2026-06-19T20:05:00.000Z",
    });
    insertBars(db, run2.id, "QQQ", [fillBar("2026-06-19", 101, 102)]);
    insertBars(db, run2.id, "AAA", [fillBar("2026-06-19", 101, 102)]);
    const mark2 = settleAndMarkShadowBook(db, run2, DEFAULT_SHADOW_BOOK_KEY);
    expect(mark2.status).toBe("OK");

    const lot = db
      .prepare(`SELECT * FROM shadow_lots`)
      .get() as {
      id: number;
      status: string;
      quantity: number;
      entry_session: string;
      entry_price: number;
      initial_stop: number;
      trailing_stop: number;
      peak_close: number;
      last_evaluated_session: string;
    };
    expect(lot.status).toBe("OPEN");
    expect(lot.quantity).toBe(12);
    expect(lot.entry_session).toBe("2026-06-19");
    expect(lot.entry_price).toBeCloseTo(101.101, 6);
    expect(lot.initial_stop).toBe(90);
    expect(lot.trailing_stop).toBe(90); // missing ATR leaves the trail unchanged
    expect(lot.peak_close).toBe(102);
    expect(lot.last_evaluated_session).toBe("2026-06-19");

    const buyFill = db
      .prepare(`SELECT side, session_date, price, quantity, cash_delta_cents FROM shadow_fills`)
      .get() as { side: string; session_date: string; price: number; quantity: number; cash_delta_cents: number };
    expect(buyFill.side).toBe("BUY");
    expect(buyFill.session_date).toBe("2026-06-19");
    expect(buyFill.price).toBeCloseTo(101.101, 6);
    expect(buyFill.cash_delta_cents).toBe(-121_322);

    const mark = db
      .prepare(`SELECT cash_cents, equity_cents, heat, status FROM shadow_book_marks WHERE run_id = ?`)
      .get(run2.id) as { cash_cents: number; equity_cents: number; heat: number; status: string };
    expect(mark.status).toBe("OK");
    expect(mark.cash_cents).toBe(2_500_000 - 121_322);
    expect(mark.equity_cents).toBe(2_378_678 + 122_400);
    expect(mark.heat).toBeCloseTo(14_400 / 2_501_078, 10);

    // Run 3: close breaches the prior trail (89 <= 90). No same-run SELL fill.
    const run3 = insertRun(db, {
      runKey: "run-3",
      sessionDate: "2026-06-22",
      decisionAt: "2026-06-22T20:05:00.000Z",
    });
    insertBars(db, run3.id, "QQQ", [fillBar("2026-06-22", 95, 94)]);
    insertBars(db, run3.id, "AAA", [fillBar("2026-06-22", 95, 89)]);
    expect(settleAndMarkShadowBook(db, run3, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    const afterRun3 = db
      .prepare(
        `SELECT status, exit_decision_session, exit_known_at, exit_reason, exit_session FROM shadow_lots`,
      )
      .get() as {
      status: string;
      exit_decision_session: string;
      exit_known_at: string;
      exit_reason: string;
      exit_session: string | null;
    };
    expect(afterRun3.status).toBe("OPEN");
    expect(afterRun3.exit_decision_session).toBe("2026-06-22");
    expect(afterRun3.exit_known_at).toBe("2026-06-22T20:05:00.000Z");
    expect(afterRun3.exit_reason).toBe("TRAILING_STOP");
    expect(afterRun3.exit_session).toBeNull();
    const sellsAfterRun3 = db
      .prepare(`SELECT COUNT(*) AS c FROM shadow_fills WHERE side = 'SELL'`)
      .get() as { c: number };
    expect(sellsAfterRun3.c).toBe(0);

    // Run 4: next real open fills the pending exit at 88 * 0.999.
    const run4 = insertRun(db, {
      runKey: "run-4",
      sessionDate: "2026-06-23",
      decisionAt: "2026-06-23T20:05:00.000Z",
    });
    insertBars(db, run4.id, "QQQ", [fillBar("2026-06-23", 88, 87)]);
    insertBars(db, run4.id, "AAA", [fillBar("2026-06-23", 88, 87)]);
    expect(settleAndMarkShadowBook(db, run4, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    const closed = db
      .prepare(`SELECT status, exit_session, exit_price, exit_reason FROM shadow_lots`)
      .get() as { status: string; exit_session: string; exit_price: number; exit_reason: string };
    expect(closed).toEqual({
      status: "CLOSED",
      exit_session: "2026-06-23",
      exit_price: 88 * 0.999,
      exit_reason: "TRAILING_STOP",
    });
    const sell = db
      .prepare(`SELECT session_date, price, cash_delta_cents FROM shadow_fills WHERE side = 'SELL'`)
      .get() as { session_date: string; price: number; cash_delta_cents: number };
    expect(sell.session_date).toBe("2026-06-23");
    expect(sell.price).toBeCloseTo(88 * 0.999, 6);
    expect(sell.cash_delta_cents).toBe(Math.floor(100 * 88 * 0.999 * 12));
    const mark4 = db
      .prepare(`SELECT status, cash_cents, equity_cents, heat FROM shadow_book_marks WHERE run_id = ?`)
      .get(run4.id) as { status: string; cash_cents: number; equity_cents: number; heat: number };
    expect(mark4.status).toBe("OK");
    expect(mark4.cash_cents).toBe(2_378_678 + 105_494);
    expect(mark4.equity_cents).toBe(2_484_172);
    expect(mark4.heat).toBe(0);

    // No legacy position rows were touched.
    expect((db.prepare(`SELECT COUNT(*) AS c FROM positions`).get() as { c: number }).c).toBe(0);
    db.close();
    void run1;
  });

  it("cancels a pending BUY on gap-through-stop and on risk distance above 15%", () => {
    const db = openDb();
    seedRun1(db);
    const run2 = insertRun(db, {
      runKey: "run-2",
      sessionDate: "2026-06-19",
      decisionAt: "2026-06-19T20:05:00.000Z",
    });
    insertBars(db, run2.id, "QQQ", [fillBar("2026-06-19", 89, 90)]);
    insertBars(db, run2.id, "AAA", [fillBar("2026-06-19", 89, 90)]);
    expect(settleAndMarkShadowBook(db, run2, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    const order = db
      .prepare(`SELECT status, reserved_cash_cents, reserved_risk_cents, reason FROM shadow_orders`)
      .get() as { status: string; reserved_cash_cents: number; reserved_risk_cents: number; reason: string };
    expect(order).toEqual({
      status: "CANCELLED",
      reserved_cash_cents: 0,
      reserved_risk_cents: 0,
      reason: "CANCELLED_GAP_INVALID",
    });
    expect((db.prepare(`SELECT COUNT(*) AS c FROM shadow_lots`).get() as { c: number }).c).toBe(0);
    expect((db.prepare(`SELECT COUNT(*) AS c FROM shadow_fills`).get() as { c: number }).c).toBe(0);
    db.close();

    // Risk distance above 15% at fill cancels too.
    const db2 = openDb();
    seedRun1(db2, { stop: 80 });
    const runB = insertRun(db2, {
      runKey: "run-2",
      sessionDate: "2026-06-19",
      decisionAt: "2026-06-19T20:05:00.000Z",
    });
    insertBars(db2, runB.id, "QQQ", [fillBar("2026-06-19", 100, 100)]);
    insertBars(db2, runB.id, "AAA", [fillBar("2026-06-19", 100, 100)]);
    expect(settleAndMarkShadowBook(db2, runB, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    expect(
      (db2.prepare(`SELECT status, reason FROM shadow_orders`).get() as { status: string; reason: string }),
    ).toEqual({ status: "CANCELLED", reason: "CANCELLED_GAP_INVALID" });
    db2.close();
  });

  it("expires a pending BUY after the third eligible QQQ open without a ticker quote", () => {
    const db = openDb();
    seedRun1(db);
    const run2 = insertRun(db, {
      runKey: "run-2",
      sessionDate: "2026-06-23",
      decisionAt: "2026-06-23T20:05:00.000Z",
    });
    insertBars(db, run2.id, "QQQ", [
      fillBar("2026-06-19", 100, 100),
      fillBar("2026-06-22", 100, 100),
      fillBar("2026-06-23", 100, 100),
    ]);
    expect(settleAndMarkShadowBook(db, run2, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    const order = db
      .prepare(`SELECT status, reserved_cash_cents, reserved_risk_cents, reason FROM shadow_orders`)
      .get() as { status: string; reserved_cash_cents: number; reserved_risk_cents: number; reason: string };
    expect(order).toEqual({
      status: "EXPIRED",
      reserved_cash_cents: 0,
      reserved_risk_cents: 0,
      reason: "EXPIRED_NO_QUOTE",
    });
    const mark = db
      .prepare(`SELECT status, cash_cents, equity_cents, heat FROM shadow_book_marks WHERE run_id = ?`)
      .get(run2.id) as { status: string; cash_cents: number; equity_cents: number; heat: number };
    expect(mark).toEqual({
      status: "OK",
      cash_cents: 2_500_000,
      equity_cents: 2_500_000,
      heat: 0,
    });
    db.close();
  });

  it("cancels an entry when another live name has no same-session open, and freezes entry on UNPRICED marks", () => {
    const db = openDb();
    seedRun1(db);

    // Run 2 fills AAA.
    const run2 = insertRun(db, {
      runKey: "run-2",
      sessionDate: "2026-06-19",
      decisionAt: "2026-06-19T20:05:00.000Z",
    });
    insertBars(db, run2.id, "QQQ", [fillBar("2026-06-19", 101, 102)]);
    insertBars(db, run2.id, "AAA", [fillBar("2026-06-19", 101, 102)]);
    insertCandidate(db, run2.id, { ticker: "BBB", sleeve: "QUALITY_GARP", sector: "XLF", entry: 50, stop: 45, target: 60 });
    insertRegime(db, run2.id, "RISK_ON");
    expect(settleAndMarkShadowBook(db, run2, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    expect(allocateShadowBook(db, run2, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    const bbbOrder = db
      .prepare(`SELECT status, quantity, reserved_cash_cents FROM shadow_orders WHERE ticker = 'BBB'`)
      .get() as { status: string; quantity: number; reserved_cash_cents: number };
    expect(bbbOrder.status).toBe("PENDING");
    expect(bbbOrder.quantity).toBeGreaterThan(0);

    // Run 3: BBB has an open, AAA does not. BBB entry cancels, AAA mark is UNPRICED.
    const run3 = insertRun(db, {
      runKey: "run-3",
      sessionDate: "2026-06-22",
      decisionAt: "2026-06-22T20:05:00.000Z",
    });
    insertBars(db, run3.id, "QQQ", [fillBar("2026-06-22", 102, 103)]);
    insertBars(db, run3.id, "BBB", [fillBar("2026-06-22", 51, 52)]);
    insertCandidate(db, run3.id, { ticker: "CCC", sleeve: "MOMENTUM_MF", sector: "XLV", entry: 20, stop: 18, target: 24 });
    insertRegime(db, run3.id, "RISK_ON");
    expect(settleAndMarkShadowBook(db, run3, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    const cancelled = db
      .prepare(`SELECT status, reserved_cash_cents, reserved_risk_cents, reason FROM shadow_orders WHERE ticker = 'BBB'`)
      .get() as { status: string; reserved_cash_cents: number; reserved_risk_cents: number; reason: string };
    expect(cancelled).toEqual({
      status: "CANCELLED",
      reserved_cash_cents: 0,
      reserved_risk_cents: 0,
      reason: "CANCELLED_GAP_MISSING",
    });
    const mark3 = db
      .prepare(`SELECT status, equity_cents, heat, details_json FROM shadow_book_marks WHERE run_id = ?`)
      .get(run3.id) as { status: string; equity_cents: number | null; heat: number | null; details_json: string };
    expect(mark3.status).toBe("UNPRICED");
    expect(mark3.equity_cents).toBeNull();
    expect(mark3.heat).toBeNull();
    expect(JSON.parse(mark3.details_json).unpricedTickers).toEqual(["AAA"]);

    // Allocation on UNPRICED marks persists an ABSTAIN decision for the candidate.
    expect(allocateShadowBook(db, run3, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    const decision = db
      .prepare(
        `SELECT d.decision, d.reason, d.quantity FROM shadow_risk_decisions d
         JOIN shadow_candidates c ON c.id = d.candidate_id
         WHERE c.run_id = ? AND c.ticker = 'CCC'`,
      )
      .get(run3.id) as { decision: string; reason: string; quantity: number };
    expect(decision).toEqual({ decision: "ABSTAIN", reason: "MISSING_MARK", quantity: 0 });
    db.close();
  });

  it("dedups a ticker across sleeves and an event accession across runs", () => {
    const db = openDb();
    const run1 = insertRun(db, {
      runKey: "run-1",
      sessionDate: "2026-06-18",
      decisionAt: "2026-06-18T20:05:00.000Z",
    });
    insertBars(db, run1.id, "QQQ", [fillBar("2026-06-18", 100, 100)]);
    insertBars(db, run1.id, "AAA", [fillBar("2026-06-18", 100, 100)]);
    insertBars(db, run1.id, "BBB", [fillBar("2026-06-18", 40, 40)]);
    insertCandidate(db, run1.id, { ticker: "AAA", sleeve: "MOMENTUM_MF", rank: 1 });
    insertCandidate(db, run1.id, { ticker: "AAA", sleeve: "QUALITY_GARP", rank: 1 });
    insertCandidate(db, run1.id, {
      ticker: "BBB",
      sleeve: "EARNINGS_CATALYST",
      rank: 1,
      entry: 40,
      stop: 36,
      target: 48,
      features: { eventAccession: "ACC-1" },
    });
    insertRegime(db, run1.id, "RISK_ON");
    expect(settleAndMarkShadowBook(db, run1, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    expect(allocateShadowBook(db, run1, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");

    const decisions = db
      .prepare(
        `SELECT c.ticker, c.sleeve, d.decision, d.reason FROM shadow_risk_decisions d
         JOIN shadow_candidates c ON c.id = d.candidate_id ORDER BY d.id ASC`,
      )
      .all() as Array<{ ticker: string; sleeve: string; decision: string; reason: string }>;
    expect(decisions).toEqual([
      { ticker: "AAA", sleeve: "MOMENTUM_MF", decision: "APPROVE", reason: "APPROVED" },
      { ticker: "AAA", sleeve: "QUALITY_GARP", decision: "REJECT", reason: "DUPLICATE_TICKER" },
      { ticker: "BBB", sleeve: "EARNINGS_CATALYST", decision: "APPROVE", reason: "APPROVED" },
    ]);

    // Cancel the BBB order so only the event accession blocks a new run.
    db.prepare(
      `UPDATE shadow_orders SET status = 'CANCELLED', reserved_cash_cents = 0, reserved_risk_cents = 0, reason = 'TEST' WHERE ticker = 'BBB'`,
    ).run();

    const run2 = insertRun(db, {
      runKey: "run-2",
      sessionDate: "2026-06-19",
      decisionAt: "2026-06-19T20:05:00.000Z",
    });
    insertBars(db, run2.id, "QQQ", [fillBar("2026-06-19", 100, 100)]);
    insertBars(db, run2.id, "AAA", [fillBar("2026-06-19", 100, 100)]);
    insertBars(db, run2.id, "BBB", [fillBar("2026-06-19", 40, 40)]);
    insertCandidate(db, run2.id, {
      ticker: "BBB",
      sleeve: "EARNINGS_CATALYST",
      rank: 1,
      entry: 40,
      stop: 36,
      target: 48,
      features: { eventAccession: "ACC-1" },
    });
    insertRegime(db, run2.id, "RISK_ON");
    expect(settleAndMarkShadowBook(db, run2, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    expect(allocateShadowBook(db, run2, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    const run2Decision = db
      .prepare(
        `SELECT d.decision, d.reason FROM shadow_risk_decisions d
         JOIN shadow_candidates c ON c.id = d.candidate_id WHERE c.run_id = ?`,
      )
      .get(run2.id) as { decision: string; reason: string };
    expect(run2Decision).toEqual({ decision: "REJECT", reason: "DUPLICATE_EVENT" });
    db.close();
  });

  it("serializes multiple eligible fills and accounts pending reserves", () => {
    const db = openDb();
    const run1 = insertRun(db, {
      runKey: "run-1",
      sessionDate: "2026-06-18",
      decisionAt: "2026-06-18T20:05:00.000Z",
    });
    insertBars(db, run1.id, "QQQ", [fillBar("2026-06-18", 100, 100)]);
    insertBars(db, run1.id, "AAA", [fillBar("2026-06-18", 100, 100)]);
    insertBars(db, run1.id, "BBB", [fillBar("2026-06-18", 50, 50)]);
    insertCandidate(db, run1.id, { ticker: "AAA", sleeve: "MOMENTUM_MF", sector: "XLK", rank: 1 });
    insertCandidate(db, run1.id, {
      ticker: "BBB",
      sleeve: "QUALITY_GARP",
      sector: "XLF",
      rank: 1,
      entry: 50,
      stop: 45,
      target: 60,
    });
    insertRegime(db, run1.id, "RISK_ON");
    expect(settleAndMarkShadowBook(db, run1, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    expect(allocateShadowBook(db, run1, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");

    const checksB = db
      .prepare(
        `SELECT d.checks_json FROM shadow_risk_decisions d
         JOIN shadow_candidates c ON c.id = d.candidate_id WHERE c.ticker = 'BBB'`,
      )
      .get() as { checks_json: string };
    const checks = JSON.parse(checksB.checks_json) as {
      grossCents: number;
      heatCents: number;
      freeCashCents: number;
      slotsUsed: number;
      sectorNames: number;
    };
    expect(checks.grossCents).toBe(120_120); // pending AAA reserve
    expect(checks.heatCents).toBe(12_120); // pending AAA risk
    expect(checks.freeCashCents).toBe(2_500_000 - 120_120);
    expect(checks.slotsUsed).toBe(1);
    expect(checks.sectorNames).toBe(1);

    const run2 = insertRun(db, {
      runKey: "run-2",
      sessionDate: "2026-06-19",
      decisionAt: "2026-06-19T20:05:00.000Z",
    });
    insertBars(db, run2.id, "QQQ", [fillBar("2026-06-19", 100, 100)]);
    insertBars(db, run2.id, "AAA", [fillBar("2026-06-19", 100, 100)]);
    insertBars(db, run2.id, "BBB", [fillBar("2026-06-19", 50, 50)]);
    expect(settleAndMarkShadowBook(db, run2, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    const fills = db
      .prepare(
        `SELECT l.ticker, f.side, f.price, f.quantity, f.cash_delta_cents
         FROM shadow_fills f JOIN shadow_lots l ON l.id = f.lot_id ORDER BY f.id ASC`,
      )
      .all() as Array<{ ticker: string; side: string; price: number; quantity: number; cash_delta_cents: number }>;
    expect(fills).toHaveLength(2);
    expect(fills[0]).toMatchObject({ ticker: "AAA", side: "BUY", quantity: 12 });
    expect(fills[1]).toMatchObject({ ticker: "BBB", side: "BUY", quantity: 24 });
    for (const fill of fills) {
      expect(fill.cash_delta_cents).toBe(-120_120);
    }
    const mark = db
      .prepare(`SELECT cash_cents FROM shadow_book_marks WHERE run_id = ?`)
      .get(run2.id) as { cash_cents: number };
    expect(mark.cash_cents).toBe(2_500_000 - 2 * 120_120);
    db.close();
  });

  it("keeps a fill-day stop decision until a later open and leaves a missing exit quote pending", () => {
    const db = openDb();
    seedRun1(db);
    const run2 = insertRun(db, {
      runKey: "run-2",
      sessionDate: "2026-06-19",
      decisionAt: "2026-06-19T20:05:00.000Z",
    });
    insertBars(db, run2.id, "QQQ", [fillBar("2026-06-19", 101, 90)]);
    insertBars(db, run2.id, "AAA", [fillBar("2026-06-19", 101, 89)]);
    expect(settleAndMarkShadowBook(db, run2, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    const lot = db
      .prepare(`SELECT status, entry_session, exit_decision_session, exit_known_at, exit_reason FROM shadow_lots`)
      .get() as {
      status: string;
      entry_session: string;
      exit_decision_session: string;
      exit_known_at: string;
      exit_reason: string;
    };
    expect(lot.status).toBe("OPEN");
    expect(lot.entry_session).toBe("2026-06-19");
    expect(lot.exit_decision_session).toBe("2026-06-19");
    expect(lot.exit_known_at).toBe("2026-06-19T20:05:00.000Z");
    expect(lot.exit_reason).toBe("TRAILING_STOP");
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM shadow_fills WHERE side = 'SELL'`).get() as { c: number }).c,
    ).toBe(0);

    // Run 3: ticker quote missing on the exit session -> pending exit stays, no expiry.
    const run3 = insertRun(db, {
      runKey: "run-3",
      sessionDate: "2026-06-22",
      decisionAt: "2026-06-22T20:05:00.000Z",
    });
    insertBars(db, run3.id, "QQQ", [fillBar("2026-06-22", 90, 90)]);
    expect(settleAndMarkShadowBook(db, run3, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    const pending = db
      .prepare(`SELECT status, exit_decision_session, exit_session, exit_known_at FROM shadow_lots`)
      .get() as { status: string; exit_decision_session: string; exit_session: string | null; exit_known_at: string };
    expect(pending.status).toBe("OPEN");
    expect(pending.exit_decision_session).toBe("2026-06-19");
    expect(pending.exit_known_at).toBe("2026-06-19T20:05:00.000Z");
    expect(pending.exit_session).toBeNull();
    const mark3 = db
      .prepare(`SELECT status, equity_cents, heat FROM shadow_book_marks WHERE run_id = ?`)
      .get(run3.id) as { status: string; equity_cents: number | null; heat: number | null };
    expect(mark3).toEqual({ status: "UNPRICED", equity_cents: null, heat: null });

    // Run 4: quote returns -> SELL fills on the next open > knownAt.
    const run4 = insertRun(db, {
      runKey: "run-4",
      sessionDate: "2026-06-23",
      decisionAt: "2026-06-23T20:05:00.000Z",
    });
    insertBars(db, run4.id, "QQQ", [fillBar("2026-06-23", 89, 89)]);
    insertBars(db, run4.id, "AAA", [fillBar("2026-06-23", 89, 89)]);
    expect(settleAndMarkShadowBook(db, run4, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    const sell = db
      .prepare(`SELECT session_date, price FROM shadow_fills WHERE side = 'SELL'`)
      .get() as { session_date: string; price: number };
    expect(sell.session_date).toBe("2026-06-23");
    expect(sell.price).toBeCloseTo(89 * 0.999, 6);
    db.close();
  });

  it("rejects chronological regressions and makes retries idempotent", () => {
    const db = openDb();
    const run1 = seedRun1(db);
    // Retry allocation for the same run: no duplicate decisions.
    const retryAlloc = allocateShadowBook(db, run1, DEFAULT_SHADOW_BOOK_KEY);
    expect(retryAlloc.status).toBe("OK");
    expect(retryAlloc.details?.retried).toBe(true);
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM shadow_risk_decisions`).get() as { c: number }).c,
    ).toBe(1);

    const run2 = insertRun(db, {
      runKey: "run-2",
      sessionDate: "2026-06-19",
      decisionAt: "2026-06-19T20:05:00.000Z",
    });
    insertBars(db, run2.id, "QQQ", [fillBar("2026-06-19", 101, 102)]);
    insertBars(db, run2.id, "AAA", [fillBar("2026-06-19", 101, 102)]);
    expect(settleAndMarkShadowBook(db, run2, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    const fillsBefore = (
      db.prepare(`SELECT COUNT(*) AS c FROM shadow_fills`).get() as { c: number }
    ).c;
    // Retry mark for run2: idempotent.
    const retryMark = settleAndMarkShadowBook(db, run2, DEFAULT_SHADOW_BOOK_KEY);
    expect(retryMark.status).toBe("OK");
    expect(retryMark.details?.retried).toBe(true);
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM shadow_fills`).get() as { c: number }).c,
    ).toBe(fillsBefore);

    // A new run with an older session is rejected.
    const oldRun = insertRun(db, {
      runKey: "run-old",
      sessionDate: "2026-06-17",
      decisionAt: "2026-06-17T20:05:00.000Z",
    });
    const regression = settleAndMarkShadowBook(db, oldRun, DEFAULT_SHADOW_BOOK_KEY);
    expect(regression).toMatchObject({ status: "FAILED", reason: "CHRONOLOGICAL_REGRESSION" });
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM shadow_book_marks WHERE run_id = ?`).get(oldRun.id) as { c: number }).c,
    ).toBe(0);
    db.close();
  });

  it("decides MAX_HOLD at 40 QQQ sessions after fill", () => {
    const db = openDb();
    const sessions = weekdaySessions(42, "2026-08-28");
    const run1 = insertRun(db, {
      runKey: "run-1",
      sessionDate: sessions[0]!,
      decisionAt: `${sessions[0]!}T20:05:00.000Z`,
    });
    insertBars(db, run1.id, "QQQ", [fillBar(sessions[0]!, 100, 100)]);
    insertBars(db, run1.id, "AAA", [fillBar(sessions[0]!, 100, 100)]);
    insertCandidate(db, run1.id, { ticker: "AAA", rank: 1, entry: 100, stop: 90, target: 120 });
    insertRegime(db, run1.id, "RISK_ON");
    expect(settleAndMarkShadowBook(db, run1, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    expect(allocateShadowBook(db, run1, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");

    const run2 = insertRun(db, {
      runKey: "run-2",
      sessionDate: sessions[41]!,
      decisionAt: `${sessions[41]!}T20:05:00.000Z`,
    });
    const afterFill = sessions.slice(1);
    insertBars(
      db,
      run2.id,
      "QQQ",
      afterFill.map((d) => fillBar(d, 100, 100)),
    );
    insertBars(
      db,
      run2.id,
      "AAA",
      afterFill.map((d) => fillBar(d, 100, 100)),
    );
    expect(settleAndMarkShadowBook(db, run2, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    const lot = db
      .prepare(`SELECT entry_session, exit_decision_session, exit_reason, trailing_stop FROM shadow_lots`)
      .get() as {
      entry_session: string;
      exit_decision_session: string;
      exit_reason: string;
      trailing_stop: number;
    };
    expect(lot.entry_session).toBe(sessions[1]);
    expect(lot.exit_decision_session).toBe(sessions[41]);
    expect(lot.exit_reason).toBe("MAX_HOLD");
    // Ratchet raised the trail above the initial stop but never below it.
    expect(lot.trailing_stop).toBeGreaterThanOrEqual(90);
    db.close();
  });

  it("reads CUE_SHADOW_INITIAL_CASH_USD safely and defaults malformed values", () => {
    process.env.CUE_SHADOW_INITIAL_CASH_USD = "10000";
    expect(getShadowConfig().initialCashUsd).toBe(10_000);
    expect(getShadowConfig().malformedKeys).not.toContain("CUE_SHADOW_INITIAL_CASH_USD");

    process.env.CUE_SHADOW_INITIAL_CASH_USD = "NaN";
    const bad = getShadowConfig();
    expect(bad.initialCashUsd).toBe(25_000);
    expect(bad.malformedKeys).toContain("CUE_SHADOW_INITIAL_CASH_USD");

    process.env.CUE_SHADOW_INITIAL_CASH_USD = "10000";
    const db = openDb();
    const run1 = insertRun(db, {
      runKey: "run-1",
      sessionDate: "2026-06-18",
      decisionAt: "2026-06-18T20:05:00.000Z",
    });
    insertBars(db, run1.id, "QQQ", [fillBar("2026-06-18", 100, 100)]);
    expect(settleAndMarkShadowBook(db, run1, DEFAULT_SHADOW_BOOK_KEY).status).toBe("OK");
    const book = db
      .prepare(`SELECT initial_cash_cents, policy_version FROM shadow_books WHERE book_key = ?`)
      .get(DEFAULT_SHADOW_BOOK_KEY) as { initial_cash_cents: number; policy_version: string };
    expect(book).toEqual({ initial_cash_cents: 1_000_000, policy_version: "shadow-risk-v1" });
    db.close();
  });
});
