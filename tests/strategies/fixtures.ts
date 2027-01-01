import type { EvidenceRow, RunContext, ShadowBar } from "../../src/db/shadow-queries.js";
import { addCalendarDays } from "../../src/shared/date-utils.js";

export function weekdaySessions(count: number, end = "2026-06-18"): string[] {
  const out: string[] = [];
  let cursor = end;
  while (out.length < count) {
    const dow = new Date(`${cursor}T12:00:00Z`).getUTCDay();
    if (dow !== 0 && dow !== 6) {
      out.push(cursor);
    }
    cursor = addCalendarDays(cursor, -1);
  }
  return out.reverse();
}

export function makeRun(overrides: Partial<RunContext> = {}): RunContext {
  return {
    id: 1,
    runKey: "run-1",
    mode: "rebalance",
    sessionDate: "2026-06-18",
    startedAt: "2026-06-18T20:00:00.000Z",
    decisionAt: "2026-06-18T20:05:00.000Z",
    universeSnapshotId: 1,
    entryEligible: true,
    ...overrides,
  };
}

export function bar(
  sessionDate: string,
  close: number,
  volume: number,
  spread = 1,
): ShadowBar {
  return {
    sessionDate,
    open: close,
    high: close + spread,
    low: close - spread,
    close,
    volume,
  };
}

export function makeEvidence(overrides: Partial<EvidenceRow> & { id: number }): EvidenceRow {
  return {
    source: "SEC",
    sourceKey: `key-${String(overrides.id)}`,
    revision: "rev-1",
    kind: "SEC_SCAN",
    subject: "AAA",
    sessionDate: "2026-06-18",
    availableAt: "2026-06-18T20:00:00.000Z",
    observedAt: "2026-06-18T20:00:00.000Z",
    sourceUrl: "https://www.sec.gov/Archives/edgar/data/320193/000032019326000001/doc.htm",
    payload: {},
    ...overrides,
  };
}

export const ETF_SECTOR = "XLK" as const;
