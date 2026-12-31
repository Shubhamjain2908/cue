import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

import { restampPendingEntryFills } from "../../src/analysers/restamp-entry-fills.js";
import {
  insertDailyPrices,
  insertPosition,
  insertSignal,
  insertStopMovement,
} from "../../src/db/queries.js";
import { initSchema } from "../../src/db/schema.js";

type SqliteConnection = InstanceType<typeof Database>;

function openMemoryDb(): SqliteConnection {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  return db;
}

/** Signal with Friday close. `entry_price` will match `price` until restamped. */
const FRIDAY_CLOSE = 100;
const FRI_SIGNAL = {
  ticker: "AAPL",
  date: "2026-01-09", // Friday
  signal: "BUY" as const,
  price: FRIDAY_CLOSE,
  momentumRank: 1,
  universeRankedCount: 50,
  momentum12_1Return: 0.1,
  atr14: 2,
  initialAtrStop: 92, // 100 - 4 * 2
};

/** Monday open: the next trading day bar. */
const MONDAY_OPEN = 101;
const MONDAY_FILL = MONDAY_OPEN * 1.001;
const MONDAY_BAR = {
  date: "2026-01-12", // Monday
  open: MONDAY_OPEN,
  high: 103,
  low: 100,
  close: 102,
  volume: 100,
};

function seedPositionWithNextBar(
  db: SqliteConnection,
  overrides?: {
    entryPrice?: number;
    entryDate?: string;
    atr14?: number;
  },
): { signalId: number; positionId: number } {
  const ins = insertSignal(db, {
    ...FRI_SIGNAL,
    atr14: overrides?.atr14 ?? FRI_SIGNAL.atr14,
  });
  const signalId = Number(ins.lastInsertRowid);

  insertDailyPrices(db, "AAPL", [
    { date: FRI_SIGNAL.date, open: 99, high: 101, low: 98, close: FRIDAY_CLOSE, volume: 100 },
    MONDAY_BAR,
  ]);

  const pos = insertPosition(db, {
    signalId,
    entryDate: overrides?.entryDate ?? FRI_SIGNAL.date,
    entryPrice: overrides?.entryPrice ?? FRI_SIGNAL.price,
    status: "OPEN",
    decisionDate: FRI_SIGNAL.date,
    entryFillDate: null,
  });
  const positionId = Number(pos.lastInsertRowid);

  return { signalId, positionId };
}

function seedPositionWithoutNextBar(db: SqliteConnection): { signalId: number; positionId: number } {
  const ins = insertSignal(db, FRI_SIGNAL);
  const signalId = Number(ins.lastInsertRowid);

  // Only Friday bar — no Monday bar
  insertDailyPrices(db, "AAPL", [
    { date: FRI_SIGNAL.date, open: 99, high: 101, low: 98, close: FRIDAY_CLOSE, volume: 100 },
  ]);

  const pos = insertPosition(db, {
    signalId,
    entryDate: FRI_SIGNAL.date,
    entryPrice: FRI_SIGNAL.price,
    status: "OPEN",
    decisionDate: FRI_SIGNAL.date,
    entryFillDate: null,
  });
  const positionId = Number(pos.lastInsertRowid);

  return { signalId, positionId };
}

function seedPositionWithStopMovement(
  db: SqliteConnection,
): { signalId: number; positionId: number } {
  const { signalId, positionId } = seedPositionWithNextBar(db, { atr14: 3 });

  // Insert a stop_movements row to simulate an already-ratcheted stop.
  // The stop movement sets new_stop = 93. With atr14=3, re-seed would be
  // 101 - 4*3 = 89, so we can distinguish "entry-only" from "full restamp".
  insertStopMovement(db, {
    position_id: positionId,
    as_of_date: "2026-01-12",
    previous_stop: 88, // 100 - 4*3 = 88
    new_stop: 93,
    previous_high: 100,
    new_high: 102,
    stop_regime: "BASE",
    close_price: 102,
    atr14: 3,
  });

  // Simulate screener having already updated positions.current_stop_loss
  // (live system uses COALESCE(p.current_stop_loss, sig.initial_atr_stop)).
  db.prepare(
    `UPDATE positions SET entry_price = ?, current_stop_loss = ? WHERE id = ?`,
  ).run(FRI_SIGNAL.price, 93, positionId);

  return { signalId, positionId };
}

describe("restampPendingEntryFills", () => {
  it("restamps entry_price and stop when next bar exists and stop hasn't moved", () => {
    const db = openMemoryDb();
    const { positionId } = seedPositionWithNextBar(db);

    const count = restampPendingEntryFills(db);

    expect(count).toBe(1);

    const pos = db
      .prepare(`SELECT entry_price, current_stop_loss FROM positions WHERE id = ?`)
      .get(positionId) as { entry_price: number; current_stop_loss: number | null };

    // entry_price is Monday open × 1.001 (buy slippage, matches backtest)
    expect(pos.entry_price).toBeCloseTo(MONDAY_FILL, 6);
    // stop is 101.101 - 4 * 2 = 93.101
    expect(pos.current_stop_loss).toBeCloseTo(MONDAY_FILL - 8, 6);
    db.close();
  });

  it("skips position when no next bar exists (freshly opened)", () => {
    const db = openMemoryDb();
    seedPositionWithoutNextBar(db);

    const count = restampPendingEntryFills(db);

    expect(count).toBe(0);
    db.close();
  });

  it("only restamps entry_price when stop has already moved", () => {
    const db = openMemoryDb();
    const { positionId } = seedPositionWithStopMovement(db);

    const count = restampPendingEntryFills(db);

    expect(count).toBe(1);

    const pos = db
      .prepare(`SELECT entry_price, current_stop_loss FROM positions WHERE id = ?`)
      .get(positionId) as { entry_price: number; current_stop_loss: number | null };

    // entry_price is Monday open × 1.001
    expect(pos.entry_price).toBeCloseTo(MONDAY_FILL, 6);
    // current_stop_loss should remain 93 (from stop_movements), NOT re-seeded
    expect(pos.current_stop_loss).toBe(93);
    db.close();
  });

  it("is idempotent — second call is a no-op", () => {
    const db = openMemoryDb();
    seedPositionWithNextBar(db);

    const first = restampPendingEntryFills(db);
    const second = restampPendingEntryFills(db);

    expect(first).toBe(1);
    expect(second).toBe(0);
    db.close();
  });

  it("leaves legacy rows without explicit pending state untouched", () => {
    const db = openMemoryDb();
    const ins = insertSignal(db, FRI_SIGNAL);
    insertDailyPrices(db, "AAPL", [
      { date: FRI_SIGNAL.date, open: 99, high: 101, low: 98, close: FRIDAY_CLOSE, volume: 100 },
      MONDAY_BAR,
    ]);
    insertPosition(db, {
      signalId: Number(ins.lastInsertRowid),
      entryDate: FRI_SIGNAL.date,
      entryPrice: FRI_SIGNAL.price,
      status: "OPEN",
    });

    const count = restampPendingEntryFills(db);
    expect(count).toBe(0);
    db.close();
  });

  it("is idempotent even when the fill price equals the decision price", () => {
    const db = openMemoryDb();
    const { positionId } = seedPositionWithNextBar(db);
    db.prepare(`UPDATE daily_prices SET open = ? WHERE ticker = 'AAPL' AND date = ?`).run(
      FRIDAY_CLOSE,
      MONDAY_BAR.date,
    );

    const first = restampPendingEntryFills(db);
    const second = restampPendingEntryFills(db);

    expect(first).toBe(1);
    expect(second).toBe(0);
    const pos = db
      .prepare(`SELECT entry_fill_date, entry_price FROM positions WHERE id = ?`)
      .get(positionId) as { entry_fill_date: string | null; entry_price: number };
    expect(pos.entry_fill_date).toBe(MONDAY_BAR.date);
    expect(pos.entry_price).toBeCloseTo(FRIDAY_CLOSE * 1.001, 6);
    db.close();
  });

  it("handles atr14 = null gracefully (entry-only restamp)", () => {
    const db = openMemoryDb();
    const { positionId } = seedPositionWithNextBar(db, { atr14: null as unknown as number });

    const count = restampPendingEntryFills(db);

    expect(count).toBe(1);

    const pos = db
      .prepare(`SELECT entry_price FROM positions WHERE id = ?`)
      .get(positionId) as { entry_price: number };

    // entry_price is still filled even without ATR; stop is not re-seeded
    expect(pos.entry_price).toBeCloseTo(MONDAY_FILL, 6);
    db.close();
  });
});

describe("restampPendingEntryFills capacity and settle order", () => {
  it("waits for the outgoing quote, then settles exit before the replacement entry", () => {
    const db = openMemoryDb();

    const seedOpen = (
      ticker: string,
      opts: { decisionDate: string | null; entryFillDate: string | null },
    ): number => {
      const ins = insertSignal(db, { ...FRI_SIGNAL, ticker, date: opts.decisionDate ?? FRI_SIGNAL.date });
      const pos = insertPosition(db, {
        signalId: Number(ins.lastInsertRowid),
        entryDate: "2026-01-05",
        entryPrice: 100,
        status: "OPEN",
        decisionDate: opts.decisionDate ?? undefined,
        entryFillDate: opts.entryFillDate,
      });
      return Number(pos.lastInsertRowid);
    };

    seedOpen("AAA", { decisionDate: "2025-12-29", entryFillDate: "2025-12-30" });
    seedOpen("BBB", { decisionDate: "2025-12-29", entryFillDate: "2025-12-30" });
    const outgoingId = seedOpen("OUT", {
      decisionDate: "2025-12-29",
      entryFillDate: "2025-12-30",
    });
    const replacementId = seedOpen("NEW", {
      decisionDate: "2026-01-09",
      entryFillDate: null,
    });
    db.prepare(
      `UPDATE positions
       SET exit_decision_date = '2026-01-09', pending_exit_reason = 'REBALANCE_DROP'
       WHERE id = ?`,
    ).run(outgoingId);

    insertDailyPrices(db, "OUT", [
      { date: "2026-01-05", open: 99, high: 101, low: 98, close: 100, volume: 100 },
    ]);
    insertDailyPrices(db, "NEW", [
      { date: "2026-01-12", open: 50, high: 52, low: 49, close: 51, volume: 100 },
    ]);

    // Session 1: outgoing quote is withheld, so its pending exit cannot close.
    // The replacement entry must not fill past the 3-name cap.
    const firstCount = restampPendingEntryFills(db, { asOf: "2026-01-12" });
    expect(firstCount).toBe(0);
    const outgoingAfterFirst = db
      .prepare(`SELECT status, exit_fill_date FROM positions WHERE id = ?`)
      .get(outgoingId) as { status: string; exit_fill_date: string | null };
    expect(outgoingAfterFirst.status).toBe("OPEN");
    expect(outgoingAfterFirst.exit_fill_date).toBeNull();
    const replacementAfterFirst = db
      .prepare(`SELECT entry_fill_date FROM positions WHERE id = ?`)
      .get(replacementId) as { entry_fill_date: string | null };
    expect(replacementAfterFirst.entry_fill_date).toBeNull();
    const filledOpenFirst = db
      .prepare(`SELECT COUNT(*) AS c FROM positions WHERE status = 'OPEN' AND entry_fill_date IS NOT NULL`)
      .get() as { c: number };
    expect(filledOpenFirst.c).toBe(3);

    // Session 2: restore the outgoing quote. Exit closes first, freeing the slot.
    insertDailyPrices(db, "OUT", [
      { date: "2026-01-13", open: 90, high: 91, low: 89, close: 90, volume: 100 },
    ]);
    const secondCount = restampPendingEntryFills(db, { asOf: "2026-01-13" });
    expect(secondCount).toBe(1);

    const outgoingAfterSecond = db
      .prepare(`SELECT status, exit_date, exit_fill_date, exit_price FROM positions WHERE id = ?`)
      .get(outgoingId) as {
      status: string;
      exit_date: string | null;
      exit_fill_date: string | null;
      exit_price: number | null;
    };
    expect(outgoingAfterSecond.status).toBe("CLOSED");
    expect(outgoingAfterSecond.exit_fill_date).toBe("2026-01-13");
    expect(outgoingAfterSecond.exit_price).toBeCloseTo(90 * 0.999, 6);

    const replacementAfterSecond = db
      .prepare(`SELECT entry_fill_date, entry_price FROM positions WHERE id = ?`)
      .get(replacementId) as { entry_fill_date: string | null; entry_price: number };
    expect(replacementAfterSecond.entry_fill_date).toBe("2026-01-12");
    expect(replacementAfterSecond.entry_price).toBeCloseTo(50 * 1.001, 6);
    const filledOpenSecond = db
      .prepare(`SELECT COUNT(*) AS c FROM positions WHERE status = 'OPEN' AND entry_fill_date IS NOT NULL`)
      .get() as { c: number };
    expect(filledOpenSecond.c).toBe(3);
    db.close();
  });
});


