import { describe, expect, it } from "vitest";

import { scoreShadowOutcomes } from "../../src/analysers/signal-outcomes.js";
import {
  insertBars,
  insertBook,
  insertCandidate,
  insertFill,
  insertLot,
  insertOrder,
  insertRiskDecision,
  insertRun,
  openShadowDb,
} from "../shadow-fixtures.js";
import { addCalendarDays } from "../../src/shared/date-utils.js";

function weekdayDates(start: string, count: number): string[] {
  const out: string[] = [];
  let cursor = start;
  while (out.length < count) {
    const dow = new Date(`${cursor}T12:00:00Z`).getUTCDay();
    if (dow !== 0 && dow !== 6) out.push(cursor);
    cursor = addCalendarDays(cursor, 1);
  }
  return out;
}

function barsFor(dates: string[], startClose: number, extras?: Map<string, Partial<{ high: number; low: number; close: number; missing: boolean }>>) {
  return dates.map((date, i) => {
    const extra = extras?.get(date);
    const close = extra?.close ?? startClose + i;
    return {
      date,
      open: close,
      high: extra?.high ?? close + 1,
      low: extra?.low ?? close - 1,
      close,
    };
  }).filter((b) => !(extras?.get(b.date)?.missing));
}

describe("scoreShadowOutcomes", () => {
  it("scores 5/20 horizons from the first frozen evaluation run and marks missing quotes UNPRICED", () => {
    const db = openShadowDb();
    const dates = weekdayDates("2026-06-01", 26);
    insertBook(db);
    const run0 = insertRun(db, { runKey: "r0", sessionDate: dates[0]! });
    const candA = insertCandidate(db, run0.id, { ticker: "AAA", status: "ELIGIBLE" });
    const candB = insertCandidate(db, run0.id, { ticker: "BBB", status: "WATCH" });
    insertCandidate(db, run0.id, { ticker: "CCC", status: "REJECT" });

    // R5 contains sessions 0..5, with AAA and BBB prices.
    const run5 = insertRun(db, { runKey: "r5", sessionDate: dates[5]! });
    const qqq5 = barsFor(dates.slice(0, 6), 100);
    insertBars(db, run5.id, "QQQ", qqq5);
    const aaa5 = barsFor(dates.slice(0, 6), 100, new Map([[dates[5]!, { close: 110 }]]));
    insertBars(db, run5.id, "AAA", aaa5);
    const bbb5 = barsFor(dates.slice(1, 6), 50, new Map([[dates[5]!, { missing: true }]]));
    insertBars(db, run5.id, "BBB", bbb5);
    insertBars(db, run5.id, "CCC", barsFor(dates.slice(0, 6), 20));

    // R20 contains sessions 0..20, AAA missing the exact target close.
    const run20 = insertRun(db, { runKey: "r20", sessionDate: dates[20]! });
    insertBars(db, run20.id, "QQQ", barsFor(dates.slice(0, 21), 100));
    insertBars(
      db,
      run20.id,
      "AAA",
      barsFor(dates.slice(0, 21), 100).filter((b) => b.date !== dates[20]),
    );
    insertBars(db, run20.id, "BBB", barsFor(dates.slice(0, 21), 50));
    insertBars(db, run20.id, "CCC", barsFor(dates.slice(0, 21), 20));

    // Later revised run has the missing close; it must not be used for horizon 20.
    const run25 = insertRun(db, { runKey: "r25", sessionDate: dates[25]! });
    insertBars(db, run25.id, "QQQ", barsFor(dates.slice(0, 26), 100));
    insertBars(db, run25.id, "AAA", barsFor(dates.slice(0, 26), 100));
    insertBars(db, run25.id, "BBB", barsFor(dates.slice(0, 26), 50));
    insertBars(db, run25.id, "CCC", barsFor(dates.slice(0, 26), 20));

    const result = scoreShadowOutcomes(db, run25);
    expect(result.status).toBe("OK");
    expect(result.details).toMatchObject({ controlComparison: "UNAVAILABLE" });

    const rows = db
      .prepare(
        `SELECT candidate_id AS candidateId, horizon, observed_session AS observedSession,
                status, ticker_return AS tickerReturn, qqq_return AS qqqReturn,
                excess_return AS excessReturn, evaluated_run_id AS evaluatedRunId
         FROM shadow_signal_outcomes ORDER BY candidate_id, horizon`,
      )
      .all() as Array<{
      candidateId: number;
      horizon: number;
      observedSession: string;
      status: string;
      tickerReturn: number | null;
      qqqReturn: number | null;
      excessReturn: number | null;
      evaluatedRunId: number;
    }>;
    const a5 = rows.find((r) => r.candidateId === candA && r.horizon === 5)!;
    expect(a5.status).toBe("SCORED");
    expect(a5.observedSession).toBe(dates[5]);
    expect(a5.evaluatedRunId).toBe(run25.id);
    expect(a5.tickerReturn).toBeCloseTo(110 / 100 - 1, 6);
    expect(a5.qqqReturn).toBeCloseTo(105 / 100 - 1, 6);
    expect(a5.excessReturn).toBeCloseTo(a5.tickerReturn! - a5.qqqReturn!, 6);

    // Horizon 20 comes from R20, which lacks AAA's target close -> UNPRICED.
    const a20 = rows.find((r) => r.candidateId === candA && r.horizon === 20)!;
    expect(a20.status).toBe("UNPRICED");
    expect(a20.tickerReturn).toBeNull();

    // WATCH candidate BBB missing at target -> UNPRICED; horizon 20 from R20 has full prices -> SCORED.
    const b5 = rows.find((r) => r.candidateId === candB && r.horizon === 5)!;
    expect(b5.status).toBe("UNPRICED");
    const b20 = rows.find((r) => r.candidateId === candB && r.horizon === 20)!;
    expect(b20.status).toBe("SCORED");
    // REJECT candidate scored too (valid endpoints exist).
    expect(rows.filter((r) => r.status === "SCORED" && r.horizon === 5)).toHaveLength(2);
    expect(db.prepare(`SELECT COUNT(*) AS c FROM shadow_signal_outcomes WHERE status = 'SCORED'`).get()).toEqual({ c: 4 });

    // Rerun is immutable for this version.
    const before = db
      .prepare(`SELECT COUNT(*) AS c FROM shadow_signal_outcomes`)
      .get() as { c: number };
    const rerun = scoreShadowOutcomes(db, run25);
    expect(rerun.status).toBe("OK");
    expect(db.prepare(`SELECT COUNT(*) AS c FROM shadow_signal_outcomes`).get()).toEqual(before);
    db.close();
  });

  it("scores realized R and MFE/MAE without exit-day lookahead", () => {
    const db = openShadowDb();
    const dates = weekdayDates("2026-06-01", 8);
    const bookId = insertBook(db);
    const run0 = insertRun(db, { runKey: "r0", sessionDate: dates[0]! });
    const cand = insertCandidate(db, run0.id, { ticker: "AAA" });
    const decisionId = insertRiskDecision(db, bookId, cand, { decision: "APPROVE" });
    const orderId = insertOrder(db, { riskDecisionId: decisionId, bookId, ticker: "AAA" });
    const lotId = insertLot(db, {
      orderId,
      bookId,
      ticker: "AAA",
      status: "CLOSED",
      quantity: 2,
      entrySession: dates[0]!,
      entryPrice: 100,
      initialStop: 90,
      exitSession: dates[3]!,
      exitPrice: 105,
      exitReason: "TRAILING_STOP",
    });
    insertFill(db, { lotId, runId: run0.id, sessionDate: dates[0]!, side: "BUY", price: 100, quantity: 2 });
    insertFill(db, { lotId, runId: run0.id, sessionDate: dates[3]!, side: "SELL", price: 105, quantity: 2 });

    const run5 = insertRun(db, { runKey: "r5", sessionDate: dates[5]! });
    insertBars(db, run5.id, "QQQ", barsFor(dates.slice(0, 6), 100));
    insertBars(
      db,
      run5.id,
      "AAA",
      barsFor(dates.slice(0, 6), 100, new Map([
        [dates[0]!, { high: 104, low: 98, close: 100 }],
        [dates[1]!, { high: 110, low: 100, close: 106 }],
        [dates[2]!, { high: 112, low: 101, close: 108 }],
        [dates[3]!, { high: 200, low: 50, close: 105 }],
      ])),
    );

    const result = scoreShadowOutcomes(db, run5);
    expect(result.status).toBe("OK");
    const row = db
      .prepare(
        `SELECT horizon, observed_session AS observedSession, status,
                realized_r AS realizedR, mfe_r AS mfeR, mae_r AS maeR,
                exit_reason AS exitReason, evaluated_run_id AS evaluatedRunId
         FROM shadow_signal_outcomes WHERE horizon = 0`,
      )
      .get() as {
      horizon: number;
      observedSession: string;
      status: string;
      realizedR: number;
      mfeR: number;
      maeR: number;
      exitReason: string;
      evaluatedRunId: number;
    };
    expect(row.horizon).toBe(0);
    expect(row.observedSession).toBe(dates[3]);
    expect(row.status).toBe("SCORED");
    expect(row.exitReason).toBe("TRAILING_STOP");
    expect(row.evaluatedRunId).toBe(run5.id);
    // Net P&L = 21000 - 20000 cents = $10; risk = 2 * (100-90) = $20 -> 0.5R.
    expect(row.realizedR).toBeCloseTo(0.5, 6);
    // MFE excludes exit-day high (200); max is 112 -> 1.2R.
    expect(row.mfeR).toBeCloseTo(1.2, 6);
    // MAE min is entry-day low 98 -> -0.2R.
    expect(row.maeR).toBeCloseTo(-0.2, 6);
    db.close();
  });

  it("leaves excursions null when interim OHLCV is missing but still scores realized R", () => {
    const db = openShadowDb();
    const dates = weekdayDates("2026-06-01", 8);
    const bookId = insertBook(db);
    const run0 = insertRun(db, { runKey: "r0", sessionDate: dates[0]! });
    const cand = insertCandidate(db, run0.id, { ticker: "AAA" });
    const decisionId = insertRiskDecision(db, bookId, cand, { decision: "APPROVE" });
    const orderId = insertOrder(db, { riskDecisionId: decisionId, bookId, ticker: "AAA" });
    const lotId = insertLot(db, {
      orderId,
      bookId,
      ticker: "AAA",
      status: "CLOSED",
      quantity: 2,
      entrySession: dates[0]!,
      entryPrice: 100,
      initialStop: 90,
      exitSession: dates[3]!,
      exitPrice: 105,
    });
    insertFill(db, { lotId, runId: run0.id, sessionDate: dates[0]!, side: "BUY", price: 100, quantity: 2 });
    insertFill(db, { lotId, runId: run0.id, sessionDate: dates[3]!, side: "SELL", price: 105, quantity: 2 });
    const run5 = insertRun(db, { runKey: "r5", sessionDate: dates[5]! });
    insertBars(db, run5.id, "QQQ", barsFor(dates.slice(0, 6), 100));
    // Missing session dates[2] bar between entry and exit.
    insertBars(
      db,
      run5.id,
      "AAA",
      barsFor(dates.slice(0, 6), 100).filter((b) => b.date !== dates[2]),
    );
    scoreShadowOutcomes(db, run5);
    const row = db
      .prepare(`SELECT status, realized_r AS realizedR, mfe_r AS mfeR, mae_r AS maeR FROM shadow_signal_outcomes WHERE horizon = 0`)
      .get() as { status: string; realizedR: number | null; mfeR: number | null; maeR: number | null };
    expect(row.status).toBe("SCORED");
    expect(row.realizedR).toBeCloseTo(0.5, 6);
    expect(row.mfeR).toBeNull();
    expect(row.maeR).toBeNull();
    db.close();
  });

  it("writes nothing before horizon maturity and needs no LLM", () => {
    const db = openShadowDb();
    const dates = weekdayDates("2026-06-01", 4);
    insertBook(db);
    const run0 = insertRun(db, { runKey: "r0", sessionDate: dates[0]! });
    insertCandidate(db, run0.id, { ticker: "AAA" });
    const run3 = insertRun(db, { runKey: "r3", sessionDate: dates[3]! });
    insertBars(db, run3.id, "QQQ", barsFor(dates, 100));
    insertBars(db, run3.id, "AAA", barsFor(dates, 100));
    const result = scoreShadowOutcomes(db, run3);
    expect(result.status).toBe("OK");
    expect(db.prepare(`SELECT COUNT(*) AS c FROM shadow_signal_outcomes`).get()).toEqual({ c: 0 });
    db.close();
  });
});
