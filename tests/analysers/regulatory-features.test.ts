import { describe, expect, it } from "vitest";

import { computeRegulatoryFeatures } from "../../src/analysers/regulatory-features.js";
import type { EvidenceRow } from "../../src/db/shadow-queries.js";
import { makeEvidence, weekdaySessions } from "../strategies/fixtures.js";

const SESSION = "2026-06-18";

function finraEvidence(sessions: string[]): EvidenceRow[] {
  const out: EvidenceRow[] = [];
  let id = 100;
  sessions.forEach((date, index) => {
    const short = index < 20 ? (index % 2 === 0 ? 30 : 50) : 50;
    out.push(
      makeEvidence({
        id: id++,
        source: "FINRA",
        sourceKey: `${date}:AAA`,
        kind: "FINRA_SHORT",
        subject: "AAA",
        sessionDate: date,
        payload: {
          sessionDate: date,
          ticker: "AAA",
          shortVolume: short,
          shortExemptVolume: 10,
          totalVolume: 100,
          market: "B,Q,N",
        },
      }),
    );
  });
  return out;
}

describe("computeRegulatoryFeatures", () => {
  it("computes FINRA short pressure over 25 consecutive QQQ sessions", () => {
    const sessions = weekdaySessions(25, SESSION);
    const evidence = finraEvidence(sessions);
    const features = computeRegulatoryFeatures(evidence, SESSION, "AAA", sessions);
    expect(features.shortPressure).toBeCloseTo(1, 6);
    expect(features.shortExemptRatio).toBeCloseTo(0.1, 6);
    expect(features.coverageReasons).not.toContain("INSUFFICIENT_FINRA_HISTORY");
  });

  it("returns null pressure for zero dispersion and reports the reason", () => {
    const sessions = weekdaySessions(25, SESSION);
    const evidence = sessions.map((date, index) =>
      makeEvidence({
        id: 200 + index,
        source: "FINRA",
        kind: "FINRA_SHORT",
        subject: "AAA",
        sessionDate: date,
        payload: { shortVolume: 40, shortExemptVolume: 5, totalVolume: 100 },
      }),
    );
    const features = computeRegulatoryFeatures(evidence, SESSION, "AAA", sessions);
    expect(features.shortPressure).toBeNull();
    expect(features.shortExemptRatio).toBeCloseTo(0.05, 6);
    expect(features.coverageReasons).toContain("ZERO_FINRA_SD");
  });

  it("requires the exact latest session for FINRA ratios", () => {
    const sessions = weekdaySessions(25, SESSION);
    const evidence = finraEvidence(sessions.slice(0, -1));
    const features = computeRegulatoryFeatures(evidence, SESSION, "AAA", sessions);
    expect(features.shortPressure).toBeNull();
    expect(features.shortExemptRatio).toBeNull();
    expect(features.coverageReasons).toContain("INSUFFICIENT_FINRA_LATEST");
  });

  it("aggregates code-P cluster dollars once and excludes joint owners from distinct count", () => {
    const sessions = weekdaySessions(25, SESSION);
    const evidence: EvidenceRow[] = [
      makeEvidence({
        id: 1,
        kind: "SEC_SCAN",
        subject: "AAA",
        sessionDate: SESSION,
        payload: { complete: true, sessionDate: SESSION },
      }),
      makeEvidence({
        id: 2,
        kind: "SEC_FORM4",
        subject: "AAA",
        sessionDate: "2026-06-10",
        payload: { shares: 1000, price: 100, ownerCiks: ["0000000001"], transactionKey: "a" },
      }),
      makeEvidence({
        id: 3,
        kind: "SEC_FORM4",
        subject: "AAA",
        sessionDate: "2026-06-11",
        payload: { shares: 1000, price: 100, ownerCiks: ["0000000002"], transactionKey: "b" },
      }),
      makeEvidence({
        id: 4,
        kind: "SEC_FORM4",
        subject: "AAA",
        sessionDate: "2026-06-12",
        payload: {
          shares: 1000,
          price: 100,
          ownerCiks: ["0000000001", "0000000002"],
          transactionKey: "c",
        },
      }),
      // Outside the 13-day window; must be ignored.
      makeEvidence({
        id: 5,
        kind: "SEC_FORM4",
        subject: "AAA",
        sessionDate: "2026-06-01",
        payload: { shares: 99_999, price: 100, ownerCiks: ["0000000009"], transactionKey: "d" },
      }),
    ];
    const features = computeRegulatoryFeatures(evidence, SESSION, "AAA", sessions);
    expect(features.dollars).toBeCloseTo(300_000, 6);
    expect(features.distinctInsiders).toBe(2);
    expect(features.clusterScore).toBeCloseTo(0.25 + 0.3, 6);
    expect(features.coverageReasons).toContain("INSUFFICIENT_FINRA_LATEST");
  });

  it("returns null cluster when no complete SEC scan covers the latest sessions", () => {
    const sessions = weekdaySessions(25, SESSION);
    const evidence: EvidenceRow[] = [
      makeEvidence({
        id: 1,
        kind: "SEC_SCAN",
        subject: "AAA",
        sessionDate: SESSION,
        payload: { complete: false, sessionDate: SESSION },
      }),
    ];
    const features = computeRegulatoryFeatures(evidence, SESSION, "AAA", sessions);
    expect(features.clusterScore).toBeNull();
    expect(features.dollars).toBeNull();
    expect(features.distinctInsiders).toBeNull();
    expect(features.coverageReasons).toContain("SEC_SCAN_INCOMPLETE");
  });

  it("reports high-risk 8-K items and reaction event ids inside the 20-session window", () => {
    const sessions = weekdaySessions(25, SESSION);
    const window = sessions.slice(-20);
    const evidence: EvidenceRow[] = [
      makeEvidence({
        id: 10,
        kind: "SEC_8K",
        subject: "AAA",
        sessionDate: window[5]!,
        payload: { items: ["4.02", "9.01"], highRiskItems: ["4.02"] },
      }),
      makeEvidence({
        id: 11,
        kind: "SEC_8K",
        subject: "AAA",
        sessionDate: window[10]!,
        payload: { items: ["2.02", "9.01"], highRiskItems: [] },
      }),
      // Older than 20 QQQ sessions: ignored.
      makeEvidence({
        id: 12,
        kind: "SEC_8K",
        subject: "AAA",
        sessionDate: sessions[2]!,
        payload: { items: ["1.03"], highRiskItems: ["1.03"] },
      }),
    ];
    const features = computeRegulatoryFeatures(evidence, SESSION, "AAA", sessions);
    expect(features.highRiskItems).toEqual(["4.02"]);
    expect(features.reactionEventIds).toEqual([11]);
  });

  it("returns explicit coverage reasons for a ticker with no evidence", () => {
    const features = computeRegulatoryFeatures([], SESSION, "AAA");
    expect(features.shortPressure).toBeNull();
    expect(features.shortExemptRatio).toBeNull();
    expect(features.clusterScore).toBeNull();
    expect(features.dollars).toBeNull();
    expect(features.distinctInsiders).toBeNull();
    expect(features.highRiskItems).toEqual([]);
    expect(features.reactionEventIds).toEqual([]);
    expect(features.coverageReasons).toEqual(
      expect.arrayContaining(["INSUFFICIENT_FINRA_LATEST", "NO_SEC_SCAN"]),
    );
  });
});
