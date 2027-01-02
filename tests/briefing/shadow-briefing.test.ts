import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

import { extractShadowBriefing, formatShadowDigest } from "../../src/briefing/shadow-briefing.js";
import { insertDailyPrices, setPipelineState } from "../../src/db/queries.js";
import { insertStage, openShadowDb, seedShadowBriefingFixture } from "../shadow-fixtures.js";

const AS_OF = "2026-06-18T20:10:00.000Z";

describe("extractShadowBriefing", () => {
  it("returns null when shadow review tables are missing", () => {
    const db = new Database(":memory:");
    expect(extractShadowBriefing(db, AS_OF)).toBeNull();
    db.close();
  });

  it("returns null when there is no sealed run", () => {
    const db = openShadowDb();
    insertDailyPrices(db, "QQQ", [
      { date: "2026-06-18", open: 100, high: 101, low: 99, close: 100, volume: 1_000_000 },
    ]);
    expect(extractShadowBriefing(db, AS_OF)).toBeNull();
    db.close();
  });

  it("projects only public fields and allowlisted citations", () => {
    const db = openShadowDb();
    seedShadowBriefingFixture(db);
    const payload = extractShadowBriefing(db, AS_OF);
    expect(payload).not.toBeNull();
    expect(payload!.runStatus).toBe("READY");
    expect(payload!.sessionDate).toBe("2026-06-18");
    expect(payload!.decisionAt).toBe("2026-06-18T20:05:00.000Z");
    expect(payload!.regime).toEqual({
      label: "RISK_ON",
      coverage: 0.82,
      reasonCodes: ["BREADTH_OK", "IMG_SRC_X_ONERROR_ALERT_1"],
    });
    // ELIGIBLE and WATCH only; ABSTAIN excluded.
    expect(payload!.candidates.map((c) => c.ticker)).toEqual(["AAA", "BBB"]);
    const aaa = payload!.candidates[0]!;
    expect(aaa.reasonCode).toBe("MOMENTUM_SVG_ONLOAD_ALERT_1");
    expect(aaa.thesis.status).toBe("OK");
    expect(aaa.thesis.citations).toEqual([
      { label: "SEC_SEC_8K", url: "https://www.sec.gov/Archives/edgar/data/1/doc.htm" },
    ]);
    expect(payload!.risk).toMatchObject({
      status: "OK",
      heatRatio: 0.012,
      grossRatio: 0.05,
      decisions: { APPROVE: 1, REJECT: 1, ABSTAIN: 0 },
    });
    expect(payload!.risk!.sectors).toEqual([{ sector: "XLK", ratio: 0.04 }]);
    expect(payload!.risk!.reasons).toEqual([
      { reason: "APPROVED", count: 1 },
      { reason: "OUT_OF_SCOPE_TAG", count: 1 },
    ]);
    expect(payload!.outcomes).toEqual([
      {
        horizon: 5,
        status: "SCORED",
        n: 1,
        avgTickerReturn: 0.1,
        avgQqqReturn: 0.05,
        avgExcessReturn: 0.05,
        avgRealizedR: null,
        avgMfeR: null,
        avgMaeR: null,
      },
    ]);
    expect(payload!.health).toEqual([
      { stage: "capture", status: "OK", ageSeconds: 599 },
      { stage: "seal", status: "OK", ageSeconds: 539 },
    ]);

    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("PRIVATE MODEL THESIS");
    expect(serialized).not.toContain("PRIVATE CLAIM");
    expect(serialized).not.toContain("javascript:");
    expect(serialized).not.toContain("cdn.finra.org");
    expect(serialized).not.toContain("cashCents");
    expect(serialized).not.toContain("equityCents");
    expect(serialized).not.toContain("quantity");
    db.close();
  });

  it("tags STALE when the run session is older than latest QQQ or receipt is stale", () => {
    const db = openShadowDb();
    const { run, bookId } = seedShadowBriefingFixture(db);
    insertDailyPrices(db, "QQQ", [
      { date: "2026-06-19", open: 100, high: 101, low: 99, close: 100, volume: 1_000_000 },
    ]);
    setPipelineState(
      db,
      "shadow:ingest_receipt",
      JSON.stringify({
        invocationId: "inv-1",
        sessionDate: "2026-06-18",
        completedAt: "2026-06-18T20:04:00.000Z",
        source: "FETCHED",
        fallback: false,
        legacyStale: false,
      }),
    );
    expect(extractShadowBriefing(db, AS_OF)!.runStatus).toBe("STALE");

    // Fresh QQQ date but stale receipt.
    const db2 = openShadowDb();
    seedShadowBriefingFixture(db2);
    setPipelineState(
      db2,
      "shadow:ingest_receipt",
      JSON.stringify({
        invocationId: "inv-1",
        sessionDate: "2026-06-18",
        completedAt: "2026-06-18T19:00:00.000Z",
        source: "FETCHED",
        fallback: false,
        legacyStale: false,
      }),
    );
    expect(extractShadowBriefing(db2, AS_OF)!.runStatus).toBe("STALE");
    expect(run.id).toBeGreaterThan(0);
    expect(bookId).toBeGreaterThan(0);
    db.close();
    db2.close();
  });

  it("tags DEGRADED when a stage failed and accepts a partial view", () => {
    const db = openShadowDb();
    const { run } = seedShadowBriefingFixture(db);
    insertStage(db, run.id, "candidates", "FAILED", "2026-06-18T20:02:00.000Z", "2026-06-18T20:02:01.000Z");
    const payload = extractShadowBriefing(db, AS_OF)!;
    expect(payload.runStatus).toBe("DEGRADED");
    expect(payload.health.find((h) => h.stage === "candidates")?.status).toBe("FAILED");
    db.close();
  });
});

describe("formatShadowDigest", () => {
  it("stays within 3500 characters and avoids recommendation verbs", () => {
    const db = openShadowDb();
    seedShadowBriefingFixture(db);
    const payload = extractShadowBriefing(db, AS_OF)!;
    const text = formatShadowDigest(payload);
    expect(text.length).toBeLessThanOrEqual(3500);
    expect(text).toContain("SHADOW RESEARCH");
    expect(text).toContain("Session 2026-06-18");
    expect(text).not.toMatch(/\b(buy|sell|hold|add|trim|exit|recommend)\b/i);
    expect(text).not.toContain("PRIVATE MODEL");
    db.close();
  });
});
