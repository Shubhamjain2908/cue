import { describe, expect, it } from "vitest";

import type { EvidenceRow, ShadowBar } from "../../src/db/shadow-queries.js";
import { scoreQualityGarp } from "../../src/strategies/quality-garp.js";
import { addCalendarDays } from "../../src/shared/date-utils.js";
import { bar, makeEvidence, makeRun, weekdaySessions } from "./fixtures.js";

const QUARTERS: Array<{ start: string; end: string }> = [
  { start: "2024-01-01", end: "2024-03-31" },
  { start: "2024-04-01", end: "2024-06-30" },
  { start: "2024-07-01", end: "2024-09-30" },
  { start: "2025-01-01", end: "2025-03-31" },
  { start: "2025-04-01", end: "2025-06-30" },
  { start: "2025-07-01", end: "2025-09-30" },
  { start: "2025-10-01", end: "2025-12-31" },
  { start: "2026-01-01", end: "2026-03-31" },
];

function quarterValue(tag: string, start: string): number {
  const is2024 = start.startsWith("2024");
  if (tag.startsWith("Revenue")) return is2024 ? 100 : 125;
  if (tag === "NetIncomeLoss") return is2024 ? 10 : 15;
  if (tag === "NetCashProvidedByUsedInOperatingActivities") return is2024 ? 12 : 18;
  return is2024 ? 2 : 2; // capex
}

function buildFacts(
  offsetDays = 0,
  extra: Array<{ tag: string; start: string; end: string; val: number }> = [],
): EvidenceRow[] {
  const out: EvidenceRow[] = [];
  let id = 1000;
  const shift = (d: string): string => (offsetDays === 0 ? d : addCalendarDays(d, offsetDays));
  const push = (
    tag: string,
    start: string | null,
    end: string,
    val: number,
  ): void => {
    out.push(
      makeEvidence({
        id: id++,
        kind: "SEC_FACT",
        subject: "AAA",
        sessionDate: shift(end),
        payload: {
          tag,
          start: start === null ? null : shift(start),
          end: shift(end),
          val,
          accn: `0000320193-26-${String(id).padStart(6, "0")}`,
          form: "10-Q",
          filed: shift("2026-05-01"),
          fy: 2026,
          fp: "Q1",
        },
      }),
    );
  };

  for (const tag of [
    "RevenueFromContractWithCustomerExcludingAssessedTax",
    "NetIncomeLoss",
    "NetCashProvidedByUsedInOperatingActivities",
    "PaymentsToAcquirePropertyPlantAndEquipment",
  ]) {
    // 2024 Q1..Q3 direct, annual gives derived Q4.
    for (const q of QUARTERS.slice(0, 3)) {
      push(tag, q.start, q.end, quarterValue(tag, q.start));
    }
    const q1 = quarterValue(tag, "2024-01-01");
    const q2 = quarterValue(tag, "2024-04-01");
    const q3 = quarterValue(tag, "2024-07-01");
    const q4 = quarterValue(tag, "2024-10-01");
    push(tag, "2024-01-01", "2024-12-31", q1 + q2 + q3 + q4);
    // 2025 Q1..Q4 direct, 2026 Q1 direct.
    for (const q of QUARTERS.slice(3)) {
      push(tag, q.start, q.end, quarterValue(tag, q.start));
    }
  }
  push("Assets", null, "2026-03-31", 1000);
  push("Liabilities", null, "2026-03-31", 500);
  for (const row of extra) {
    push(row.tag, row.start, row.end, row.val);
  }
  return out;
}

function buildInputs(): {
  sessions: string[];
  barsByTicker: Map<string, ShadowBar[]>;
  session: string;
} {
  const sessions = weekdaySessions(50, "2026-06-18");
  const session = sessions[sessions.length - 1]!;
  const barsByTicker = new Map<string, ShadowBar[]>([
    ["QQQ", sessions.map((d) => bar(d, 100, 100_000_000))],
    ["AAA", sessions.map((d) => bar(d, 100, 2_000_000))],
  ]);
  return { sessions, barsByTicker, session };
}

describe("scoreQualityGarp", () => {
  it("derives Q4 from annual minus Q1-Q3 and scores quality plus price discipline", () => {
    const evidence = buildFacts();
    const { sessions, barsByTicker, session } = buildInputs();
    const draft = scoreQualityGarp({
      run: makeRun({ sessionDate: session }),
      ticker: "AAA",
      sector: "XLK",
      barsByTicker,
      evidence,
      qqqSessions: sessions,
    });
    expect(draft.status).toBe("ELIGIBLE");
    expect(draft.reason).toBe("QUALITY_PRICE_DISCIPLINE");
    expect(draft.features.label).toBe("quality + price discipline (valuation unmeasured)");
    expect(draft.features.revenueTag).toBe("RevenueFromContractWithCustomerExcludingAssessedTax");
    expect(draft.features.growth).toBeCloseTo(500 / 425 - 1, 6);
    expect(draft.features.margin).toBeCloseTo(60 / 500, 6);
    expect(draft.features.fcfMargin).toBeCloseTo(64 / 500, 6);
    expect(draft.features.leverage).toBeCloseTo(0.5, 6);
    expect(draft.features.extension).toBeCloseTo(0, 6);
    expect((draft.features.quarterEnds as string[]).includes("2024-12-31")).toBe(true);
    expect(draft.score).toBeCloseTo(0.637239819, 5);
    expect(draft.evidenceIds.length).toBeGreaterThan(0);
  });

  it("ignores facts that end after the run session", () => {
    const baselineEvidence = buildFacts();
    const extra = [
      {
        tag: "RevenueFromContractWithCustomerExcludingAssessedTax",
        start: "2026-04-01",
        end: "2026-06-30",
        val: 99_999,
      },
    ];
    const futureEvidence = buildFacts(0, extra);
    const inputsA = buildInputs();
    const inputsB = buildInputs();
    const base = scoreQualityGarp({
      run: makeRun({ sessionDate: inputsA.session }),
      ticker: "AAA",
      sector: "XLK",
      barsByTicker: inputsA.barsByTicker,
      evidence: baselineEvidence,
      qqqSessions: inputsA.sessions,
    });
    const withFuture = scoreQualityGarp({
      run: makeRun({ sessionDate: inputsB.session }),
      ticker: "AAA",
      sector: "XLK",
      barsByTicker: inputsB.barsByTicker,
      evidence: futureEvidence,
      qqqSessions: inputsB.sessions,
    });
    expect(withFuture.status).toBe("ELIGIBLE");
    expect(withFuture.score).toBeCloseTo(base.score!, 10);
    expect(withFuture.features.growth).toBeCloseTo(base.features.growth as number, 10);
  });

  it("abstains on stale fundamentals", () => {
    const evidence = buildFacts(-730);
    const { sessions, barsByTicker, session } = buildInputs();
    const draft = scoreQualityGarp({
      run: makeRun({ sessionDate: session }),
      ticker: "AAA",
      sector: "XLK",
      barsByTicker,
      evidence,
      qqqSessions: sessions,
    });
    expect(draft.status).toBe("ABSTAIN");
    expect(draft.reason).toBe("STALE_FUNDAMENTALS");
  });

  it("abstains when fundamental history is incomplete", () => {
    const evidence = buildFacts().slice(0, 5);
    const { sessions, barsByTicker, session } = buildInputs();
    const draft = scoreQualityGarp({
      run: makeRun({ sessionDate: session }),
      ticker: "AAA",
      sector: "XLK",
      barsByTicker,
      evidence,
      qqqSessions: sessions,
    });
    expect(draft.status).toBe("ABSTAIN");
    expect(draft.reason).toBe("INSUFFICIENT_FUNDAMENTALS");
  });

  it("abstains without sector", () => {
    const evidence = buildFacts();
    const { sessions, barsByTicker, session } = buildInputs();
    const draft = scoreQualityGarp({
      run: makeRun({ sessionDate: session }),
      ticker: "AAA",
      sector: null,
      barsByTicker,
      evidence,
      qqqSessions: sessions,
    });
    expect(draft.status).toBe("ABSTAIN");
    expect(draft.reason).toBe("NO_SECTOR");
  });
});
