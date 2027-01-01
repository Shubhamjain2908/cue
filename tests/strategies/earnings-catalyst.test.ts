import { describe, expect, it } from "vitest";

import type { EvidenceRow, ShadowBar } from "../../src/db/shadow-queries.js";
import {
  etSessionOpenUtc,
  scoreEarningsCatalyst,
} from "../../src/strategies/earnings-catalyst.js";
import { bar, makeEvidence, makeRun, weekdaySessions } from "./fixtures.js";

function build(input: {
  acceptedAt: string | null;
  observedAt?: string;
  open?: number;
  close?: number;
  volume?: number;
}): {
  sessions: string[];
  barsByTicker: Map<string, ShadowBar[]>;
  session: string;
  evidence: EvidenceRow[];
} {
  const sessions = weekdaySessions(25, "2026-06-18");
  const session = sessions[sessions.length - 1]!;
  const qqq = sessions.map((d) => bar(d, 100, 100_000_000));
  const aaa: ShadowBar[] = sessions.map((d, i) => {
    if (i === sessions.length - 1) {
      return {
        sessionDate: d,
        open: input.open ?? 52,
        high: 55,
        low: 51,
        close: input.close ?? 54,
        volume: input.volume ?? 3_000_000,
      };
    }
    return bar(d, 50, 1_000_000);
  });
  const evidence: EvidenceRow[] = [
    makeEvidence({
      id: 11,
      kind: "SEC_8K",
      subject: "AAA",
      sessionDate: "2026-06-17",
      observedAt: input.observedAt ?? "2026-06-17T20:06:00.000Z",
      availableAt: input.observedAt ?? "2026-06-17T20:06:00.000Z",
      payload: {
        accession: "0000320193-26-000011",
        items: ["2.02", "9.01"],
        acceptedAt: input.acceptedAt,
      },
    }),
  ];
  return {
    sessions,
    barsByTicker: new Map([
      ["QQQ", qqq],
      ["AAA", aaa],
    ]),
    session,
    evidence,
  };
}

describe("earnings catalyst sleeve", () => {
  it("maps 09:30 ET to UTC across DST", () => {
    expect(etSessionOpenUtc("2026-06-18").toISOString()).toBe("2026-06-18T13:30:00.000Z");
    expect(etSessionOpenUtc("2026-01-15").toISOString()).toBe("2026-01-15T14:30:00.000Z");
  });

  it("scores an after-close 2.02 event on the next session with CLUSTER_UNKNOWN", () => {
    const { sessions, barsByTicker, session, evidence } = build({
      acceptedAt: "2026-06-17T20:05:00.000Z",
    });
    const draft = scoreEarningsCatalyst({
      run: makeRun({ sessionDate: session }),
      ticker: "AAA",
      sector: "XLK",
      barsByTicker,
      evidence,
      qqqSessions: sessions,
    });
    expect(draft.status).toBe("ELIGIBLE");
    expect(draft.reason).toBe("EARNINGS_CATALYST");
    expect(draft.rank).toBeNull();
    expect(draft.evidenceIds).toEqual([11]);
    expect(draft.features.eventAccession).toBe("0000320193-26-000011");
    expect(draft.features.eventSession).toBe(session);
    expect(draft.features.cluster).toBe("CLUSTER_UNKNOWN");
    expect(draft.features.gap).toBeCloseTo(0.04, 6);
    expect(draft.features.retained).toBeCloseTo(54 / 52 - 1, 6);
    expect(draft.features.volumeRatio).toBeCloseTo(3, 6);
    const base =
      0.35 * 0.25 +
      0.25 * ((54 / 52 - 1) / 0.06) +
      0.25 * 1;
    expect(draft.score).toBeCloseTo(base / 0.85, 5);
    expect(draft.entryRef).toBeCloseTo(54, 6);
    expect(draft.stopRef!).toBeGreaterThan(0);
    expect(draft.stopRef!).toBeLessThan(draft.entryRef!);
  });

  it("uses the conservative observed time when acceptance is missing", () => {
    const { sessions, barsByTicker, session, evidence } = build({
      acceptedAt: null,
      observedAt: "2026-06-17T20:00:00.000Z",
    });
    const draft = scoreEarningsCatalyst({
      run: makeRun({ sessionDate: session }),
      ticker: "AAA",
      sector: "XLK",
      barsByTicker,
      evidence,
      qqqSessions: sessions,
    });
    expect(draft.status).toBe("ELIGIBLE");
    expect(draft.features.acceptedAt).toBe("2026-06-17T20:00:00.000Z");
  });

  it("abstains when acceptance lands after the run session open (event not complete)", () => {
    const { sessions, barsByTicker, session, evidence } = build({
      acceptedAt: "2026-06-18T13:31:00.000Z",
    });
    const draft = scoreEarningsCatalyst({
      run: makeRun({ sessionDate: session }),
      ticker: "AAA",
      sector: "XLK",
      barsByTicker,
      evidence,
      qqqSessions: sessions,
    });
    expect(draft.status).toBe("ABSTAIN");
    expect(draft.reason).toBe("EVENT_NOT_COMPLETE");
  });

  it("maps a pre-open acceptance to the same session", () => {
    const { sessions, barsByTicker, session, evidence } = build({
      acceptedAt: "2026-06-18T13:29:00.000Z",
    });
    const draft = scoreEarningsCatalyst({
      run: makeRun({ sessionDate: session }),
      ticker: "AAA",
      sector: "XLK",
      barsByTicker,
      evidence,
      qqqSessions: sessions,
    });
    expect(draft.features.eventSession).toBe(session);
  });

  it("abstains when the event session is older than the last three sessions", () => {
    const { sessions, barsByTicker, session, evidence } = build({
      acceptedAt: "2026-06-09T20:00:00.000Z",
    });
    const draft = scoreEarningsCatalyst({
      run: makeRun({ sessionDate: session }),
      ticker: "AAA",
      sector: "XLK",
      barsByTicker,
      evidence,
      qqqSessions: sessions,
    });
    expect(draft.status).toBe("ABSTAIN");
    expect(draft.reason).toBe("EVENT_TOO_OLD");
  });

  it("abstains with NO_EVENT when there is no 2.02 filing", () => {
    const { sessions, barsByTicker, session } = build({
      acceptedAt: "2026-06-17T20:05:00.000Z",
    });
    const draft = scoreEarningsCatalyst({
      run: makeRun({ sessionDate: session }),
      ticker: "AAA",
      sector: "XLK",
      barsByTicker,
      evidence: [],
      qqqSessions: sessions,
    });
    expect(draft.status).toBe("ABSTAIN");
    expect(draft.reason).toBe("NO_EVENT");
  });

  it("marks a weak event setup as WATCH", () => {
    const { sessions, barsByTicker, session, evidence } = build({
      acceptedAt: "2026-06-17T20:05:00.000Z",
      open: 50.5,
    });
    const draft = scoreEarningsCatalyst({
      run: makeRun({ sessionDate: session }),
      ticker: "AAA",
      sector: "XLK",
      barsByTicker,
      evidence,
      qqqSessions: sessions,
    });
    expect(draft.status).toBe("WATCH");
    expect(draft.reason).toBe("EVENT_SETUP_WEAK");
  });
});
