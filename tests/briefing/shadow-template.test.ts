import { describe, expect, it } from "vitest";

import { renderHtml } from "../../src/briefing/template.js";
import type { DashboardPayload } from "../../src/briefing/queries.js";
import type { ShadowBriefingPayload } from "../../src/briefing/shadow-briefing.js";

function legacyPayload(overrides: Partial<DashboardPayload> = {}): DashboardPayload {
  return {
    generated_at: "2026-06-18T20:10:00.000Z",
    regime_active: true,
    open_positions: [],
    recent_signals: [],
    backtest_summary: null,
    sector_allocation: [],
    live_performance_summary: {
      closed_trades: 0,
      avg_pnl_pct: null,
      win_rate_pct: null,
      worst_trade_pct: null,
      best_trade_pct: null,
    },
    live_performance_summary_all: {
      closed_trades: 0,
      avg_pnl_pct: null,
      win_rate_pct: null,
      worst_trade_pct: null,
      best_trade_pct: null,
    },
    live_performance_by_confidence: [],
    live_performance_by_exit_reason: [],
    ...overrides,
  };
}

function shadowPayload(overrides: Partial<ShadowBriefingPayload> = {}): ShadowBriefingPayload {
  return {
    sessionDate: "2026-06-18",
    decisionAt: "2026-06-18T20:05:00.000Z",
    runStatus: "READY",
    regime: { label: "RISK_ON", coverage: 0.82, reasonCodes: ["BREADTH_OK"] },
    candidates: [
      {
        ticker: "AAA",
        sleeve: "MOMENTUM_MF",
        state: "ELIGIBLE",
        rank: 1,
        score: 0.91,
        entryRef: 100,
        stopRef: 90,
        targetRef: 120,
        reasonCode: "MOMENTUM_OK",
        thesis: {
          status: "OK",
          citations: [
            { label: "SEC_SEC_8K", url: "https://www.sec.gov/Archives/edgar/data/1/doc.htm" },
            { label: "EVIL", url: "javascript:alert(1)" },
          ],
        },
      },
    ],
    risk: {
      status: "OK",
      heatRatio: 0.012,
      grossRatio: 0.05,
      decisions: { APPROVE: 1, REJECT: 1, ABSTAIN: 0 },
      reasons: [{ reason: "APPROVED", count: 1 }],
      sectors: [{ sector: "XLK", ratio: 0.04 }],
    },
    outcomes: [
      {
        horizon: 0,
        status: "SCORED",
        n: 1,
        avgTickerReturn: null,
        avgQqqReturn: null,
        avgExcessReturn: null,
        avgRealizedR: 0.5,
        avgMfeR: 1.2,
        avgMaeR: -0.2,
      },
    ],
    health: [{ stage: "capture", status: "OK", ageSeconds: 30 }],
    ...overrides,
  };
}

describe("shadow dashboard panel", () => {
  it("is absent when the flag is off (shadow is undefined)", () => {
    const html = renderHtml(legacyPayload());
    expect(html).not.toContain('id="shadow-panel"');
    expect(html).not.toContain("SHADOW — research, not live trades");
    // Legacy labels updated.
    expect(html).toContain("Recent Signals (latest 20 rows)");
  });

  it("renders empty and populated panels with escaping and safe links", () => {
    const emptyHtml = renderHtml(legacyPayload({ shadow: null }));
    expect(emptyHtml).toContain("No shadow run data is available yet.");
    expect(emptyHtml).toContain("SHADOW — research, not live trades");

    const html = renderHtml(legacyPayload({ shadow: shadowPayload() }));
    expect(html).toContain("SHADOW — research, not live trades");
    expect(html).toContain("Realized (closed lots)");
    expect(html).toContain("Risk summary (ratios, not account values)");
    expect(html).toContain('rel="noreferrer"');
    expect(html).toContain("https://www.sec.gov/Archives/edgar/data/1/doc.htm");
    expect(html).not.toContain("javascript:alert(1)");
    expect(html).toContain("status OK");
  });

  it("escapes malicious dynamic fields in the shadow panel", () => {
    const malicious = shadowPayload({
      candidates: [
        {
          ticker: "<img src=x onerror=alert(1)>",
          sleeve: "MOMENTUM_MF",
          state: "ELIGIBLE",
          rank: 1,
          score: 0.5,
          entryRef: 1,
          stopRef: 0.5,
          targetRef: 2,
          reasonCode: "<script>alert(1)</script>",
          thesis: {
            status: "OK",
            citations: [{ label: "<b>x</b>", url: "https://evil.example/x" }],
          },
        },
      ],
      regime: {
        label: "RISK_ON",
        coverage: 1,
        reasonCodes: ["<svg/onload=alert(1)>"],
      },
    });
    const html = renderHtml(legacyPayload({ shadow: malicious }));
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<svg/onload");
    expect(html).not.toContain("evil.example");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("labels degraded and stale states", () => {
    const degraded = renderHtml(legacyPayload({ shadow: shadowPayload({ runStatus: "DEGRADED" }) }));
    expect(degraded).toContain("DEGRADED");
    expect(degraded).toContain("badge-amber");
    const stale = renderHtml(legacyPayload({ shadow: shadowPayload({ runStatus: "STALE" }) }));
    expect(stale).toContain("STALE");
  });

  it("falls back to the all-exits table as primary when ex-rotation has zero trades", () => {
    const html = renderHtml(
      legacyPayload({
        live_performance_summary: {
          closed_trades: 0,
          avg_pnl_pct: null,
          win_rate_pct: null,
          worst_trade_pct: null,
          best_trade_pct: null,
        },
        live_performance_summary_all: {
          closed_trades: 3,
          avg_pnl_pct: 2.5,
          win_rate_pct: 66.7,
          worst_trade_pct: -1,
          best_trade_pct: 5,
        },
      }),
    );
    expect(html).toContain("mean per-trade paper return");
    expect(html).toContain("fmtPerfTable('Overall (incl. rotation drops) — mean per-trade paper return', lpAll, true)");
  });
});
