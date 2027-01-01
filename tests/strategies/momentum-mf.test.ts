import { describe, expect, it } from "vitest";

import type { EvidenceRow, ShadowBar } from "../../src/db/shadow-queries.js";
import { scoreMomentumMf } from "../../src/strategies/momentum-mf.js";
import { bar, makeEvidence, makeRun, weekdaySessions } from "./fixtures.js";

function buildBars(): {
  sessions: string[];
  barsByTicker: Map<string, ShadowBar[]>;
  session: string;
} {
  const sessions = weekdaySessions(252, "2026-06-18");
  const session = sessions[sessions.length - 1]!;
  const qqq: ShadowBar[] = sessions.map((d) => bar(d, 100, 100_000_000));
  const xlk: ShadowBar[] = sessions.map((d) => bar(d, 100, 100_000_000));
  const aaa: ShadowBar[] = sessions.map((d, i) => {
    let close = 100;
    if (i >= 200 && i <= 230) close = 110;
    if (i >= 231 && i <= 250) close = 120;
    if (i === 251) close = 132;
    const volume = i === 251 ? 5_000_000 : 2_000_000;
    return { sessionDate: d, open: close, high: close + 1, low: close - 1, close, volume };
  });
  const barsByTicker = new Map<string, ShadowBar[]>([
    ["QQQ", qqq],
    ["XLK", xlk],
    ["AAA", aaa],
  ]);
  return { sessions, barsByTicker, session };
}

describe("scoreMomentumMf", () => {
  it("computes the documented v1 factors and returns an ELIGIBLE draft with null rank", () => {
    const { sessions, barsByTicker, session } = buildBars();
    const draft = scoreMomentumMf({
      run: makeRun({ sessionDate: session }),
      ticker: "AAA",
      sector: "XLK",
      barsByTicker,
      evidence: [],
      qqqSessions: sessions,
    });
    expect(draft.status).toBe("ELIGIBLE");
    expect(draft.rank).toBeNull();
    expect(draft.sleeve).toBe("MOMENTUM_MF");
    expect(draft.score).toBeCloseTo(0.714286, 5);
    expect(draft.entryRef).toBeCloseTo(132, 6);
    expect(draft.stopRef).toBeCloseTo(125.035714, 4);
    expect(draft.targetRef).toBeCloseTo(145.928571, 4);
    expect(draft.features.m12_1).toBeCloseTo(0.2, 6);
    expect(draft.features.relativeStrength).toBeCloseTo(0.21, 6);
    expect(draft.features.breakout).toBeCloseTo(132 / 121 - 1, 6);
    expect(draft.features.volumeRatio).toBeCloseTo(2.5, 6);
    expect(draft.expirySessionCount).toBe(3);
  });

  it("abstains when sector is unknown", () => {
    const { sessions, barsByTicker, session } = buildBars();
    const draft = scoreMomentumMf({
      run: makeRun({ sessionDate: session }),
      ticker: "AAA",
      sector: null,
      barsByTicker,
      evidence: [],
      qqqSessions: sessions,
    });
    expect(draft.status).toBe("ABSTAIN");
    expect(draft.reason).toBe("NO_SECTOR");
    expect(draft.entryRef).toBeNull();
  });

  it("abstains when the sector ETF has no bar on a required endpoint", () => {
    const { sessions, barsByTicker, session } = buildBars();
    barsByTicker.delete("XLK");
    const draft = scoreMomentumMf({
      run: makeRun({ sessionDate: session }),
      ticker: "AAA",
      sector: "XLK",
      barsByTicker,
      evidence: [],
      qqqSessions: sessions,
    });
    expect(draft.status).toBe("ABSTAIN");
    expect(draft.reason).toBe("MISSING_SECTOR_BAR");
  });

  it("rejects on observed high-risk 8-K flags", () => {
    const { sessions, barsByTicker, session } = buildBars();
    const evidence: EvidenceRow[] = [
      makeEvidence({
        id: 7,
        kind: "SEC_8K",
        subject: "AAA",
        sessionDate: session,
        payload: { accession: "0000320193-26-000001", items: ["4.02"], highRiskItems: ["4.02"] },
      }),
    ];
    const draft = scoreMomentumMf({
      run: makeRun({ sessionDate: session }),
      ticker: "AAA",
      sector: "XLK",
      barsByTicker,
      evidence,
      qqqSessions: sessions,
    });
    expect(draft.status).toBe("REJECT");
    expect(draft.reason).toBe("FILING_RISK");
    expect(draft.evidenceIds).toEqual([7]);
    expect(draft.score).toBeNull();
  });

  it("abstains when history is too short for the 12-1 index", () => {
    const sessions = weekdaySessions(100, "2026-06-18");
    const session = sessions[sessions.length - 1]!;
    const barsByTicker = new Map<string, ShadowBar[]>([
      ["QQQ", sessions.map((d) => bar(d, 100, 100_000_000))],
      ["XLK", sessions.map((d) => bar(d, 100, 100_000_000))],
      ["AAA", sessions.map((d) => bar(d, 100, 2_000_000))],
    ]);
    const draft = scoreMomentumMf({
      run: makeRun({ sessionDate: session }),
      ticker: "AAA",
      sector: "XLK",
      barsByTicker,
      evidence: [],
      qqqSessions: sessions,
    });
    expect(draft.status).toBe("ABSTAIN");
    expect(draft.reason).toBe("INSUFFICIENT_HISTORY");
  });
});
