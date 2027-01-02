import { TG_MAX, TG_TRUNCATE_RESERVE } from "../shared/constants.js";
import { DEFAULT_RANKING_CONFIG } from "../enrichers/momentum-types.js";
import { formatMomentumRankLabel } from "../shared/momentum-rank-label.js";
import { loadUniverseTickers } from "../universe/load-universe.js";
import type { DashboardPayload, WatchlistBriefingRow } from "./queries.js";
import type { ShadowBriefingPayload } from "./shadow-briefing.js";

/** Three substantive sentences for bench context (Telegram readability). */
const WATCHLIST_RATIONALE_MAX = 280;
const TICKER_COL_WIDTH = 5;
const PRICE_COL_WIDTH = 9;

const SECTOR_LABEL: Record<string, string> = {
  "Communication Services": "Comm. Services",
};

const RATIONALE_BOILERPLATE_RE = /^The sentiment for\b/i;

function formatWatchlistSector(sector: string | null): string {
  if (sector === null || sector.length === 0) {
    return "—";
  }
  return SECTOR_LABEL[sector] ?? sector;
}

function formatSentimentWithConfidence(
  sentiment: string | null,
  confidence: string | null,
): string {
  if (sentiment === null || sentiment.length === 0) {
    return "—";
  }
  const s = sentiment.toUpperCase();
  if (confidence === null || confidence.length === 0) {
    return s;
  }
  return `${s} ${confidence.toUpperCase()}`;
}

function formatWatchlistEarnings(earningsFlag: number | null, earningsDate: string | null): string {
  if (earningsFlag === 1 && earningsDate !== null && earningsDate.length > 0) {
    return `Earnings: ${earningsDate}`;
  }
  return "No earnings near";
}

function splitSentences(text: string): string[] {
  return text.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [text];
}

function truncateAtWord(text: string, maxLen: number): string {
  if (text.length <= maxLen) {
    return text;
  }
  const cut = text.slice(0, maxLen);
  const wordEnd = cut.lastIndexOf(" ");
  const base = wordEnd > maxLen * 0.5 ? cut.slice(0, wordEnd) : cut;
  return `${base.trim()}…`;
}

/** First non-boilerplate sentence, word-safe cap (avoids mid-word LLM chops). */
export function formatWatchlistRationale(rationale: string | null): string | null {
  if (rationale === null) {
    return null;
  }
  const trimmed = rationale.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const sentences = splitSentences(trimmed);
  // Take up to 3 non-boilerplate sentences for richer Telegram context.
  const nonBoiler = sentences.map((s) => s.trim()).filter((s) => s.length > 0 && !RATIONALE_BOILERPLATE_RE.test(s));
  const picked = nonBoiler.length > 0 ? nonBoiler.slice(0, 3).join(" ") : (sentences[0]?.trim() ?? "");
  if (picked.length === 0) {
    return null;
  }

  return truncateAtWord(picked, WATCHLIST_RATIONALE_MAX);
}

function formatWatchlistQuality(score: number | null | undefined): string {
  if (score == null) {
    return "";
  }
  const label = score < 4 ? `Health: ${score.toFixed(1)}/10 ⚠️` : `Health: ${score.toFixed(1)}/10`;
  return `  |  ${label}`;
}

function formatWatchlistHeadLine(row: WatchlistBriefingRow): string {
  const ticker = row.ticker.padEnd(TICKER_COL_WIDTH).slice(0, TICKER_COL_WIDTH);
  const price = `$${row.price.toFixed(2)}`.padStart(PRICE_COL_WIDTH);
  const mom = row.momentum12_1Return.toFixed(2);
  const sentiment = formatSentimentWithConfidence(row.sentiment, row.confidence);
  const sector = formatWatchlistSector(row.sector);
  const earnings = formatWatchlistEarnings(row.earningsFlag, row.earningsDate);
  const quality = formatWatchlistQuality(row.qualityScore);
  const rankLabel = formatMomentumRankLabel(
    row.momentumRank,
    row.universeRankedCount ?? loadUniverseTickers().length,
    loadUniverseTickers().length,
  );
  return `${rankLabel}  ${ticker} ${price}  12-1: ${mom}  ${sentiment} | ${sector} | ${earnings}${quality}`;
}

/** Telegram "Next in Rank" bench — read-only context, not an entry signal. */
export function formatWatchlistBench(rows: readonly WatchlistBriefingRow[], asOf: string): string {
  const lines = [`📊 Next in Rank — ${asOf}`, ""];
  for (const row of rows) {
    lines.push(formatWatchlistHeadLine(row));
    const rationale = formatWatchlistRationale(row.rationale);
    if (rationale !== null) {
      lines.push(`  ${rationale}`);
    }
    lines.push("");
  }
  if (lines.length > 2 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  lines.push("", "ⓘ Watch context only — not an entry signal");
  let text = lines.join("\n");
  if (text.length > TG_MAX) {
    text = `${text.slice(0, TG_MAX - TG_TRUNCATE_RESERVE)}\n…(truncated)`;
  }
  return text;
}


function escapeHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const SAFE_PUBLIC_HOSTS = new Set([
  "www.sec.gov",
  "data.sec.gov",
  "cdn.cboe.com",
  "home.treasury.gov",
]);

function safePublicUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || !SAFE_PUBLIC_HOSTS.has(parsed.hostname)) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function fmtShadowNum(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return value.toFixed(digits);
}

function fmtShadowPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(2)}%`;
}

function renderShadowPanelHtml(shadow: ShadowBriefingPayload | null): string {
  if (shadow === null) {
    return `<section id="shadow-panel" style="border-top:2px dashed var(--border);margin-top:28px;padding-top:4px">
  <h2 class="section-title">SHADOW — research, not live trades</h2>
  <div class="card"><p class="meta" style="margin:0">No shadow run data is available yet.</p></div>
</section>`;
  }
  const statusClass =
    shadow.runStatus === "READY"
      ? "badge-green"
      : shadow.runStatus === "STALE"
        ? "badge-red"
        : "badge-amber";
  const parts: string[] = [];
  parts.push(`<section id="shadow-panel" style="border-top:2px dashed var(--border);margin-top:28px;padding-top:4px">
  <h2 class="section-title">SHADOW — research, not live trades</h2>
  <div class="card">
    <p class="meta" style="margin-bottom:12px">Session ${escapeHtml(shadow.sessionDate)} · Decision ${escapeHtml(shadow.decisionAt)} · <span class="badge ${statusClass}">${escapeHtml(shadow.runStatus)}</span></p>`);

  if (shadow.regime !== null) {
    const reasons =
      shadow.regime.reasonCodes.length > 0
        ? ` · reasons: ${escapeHtml(shadow.regime.reasonCodes.join(", "))}`
        : "";
    parts.push(
      `<p><strong>Regime</strong>: ${escapeHtml(shadow.regime.label)} · coverage ${escapeHtml(fmtShadowNum(shadow.regime.coverage))} (0–1, ratio)${reasons}</p>`,
    );
  } else {
    parts.push(`<p><strong>Regime</strong>: not available</p>`);
  }

  parts.push(`<h3 style="font-size:0.9rem;font-weight:600;margin:16px 0 8px">Candidates (simulation)</h3>`);
  if (shadow.candidates.length === 0) {
    parts.push(`<p class="meta" style="margin:0">No shadow candidates for this session.</p>`);
  } else {
    parts.push(`<table><thead><tr><th>Ticker</th><th>Sleeve</th><th>State</th><th>Rank</th><th>Score</th><th>Entry ref</th><th>Stop ref</th><th>Target ref</th><th>Reason</th><th>Thesis</th></tr></thead><tbody>`);
    for (const c of shadow.candidates) {
      const citationLinks = c.thesis.citations
        .map((cit) => {
          const safe = safePublicUrl(cit.url);
          if (safe === null) return "";
          const label = escapeHtml(cit.label);
          return `<a href="${escapeHtml(safe)}" target="_blank" rel="noreferrer">${label}</a>`;
        })
        .filter((x) => x.length > 0)
        .join(" ");
      parts.push(
        `<tr><td class="ticker">${escapeHtml(c.ticker)}</td><td>${escapeHtml(c.sleeve)}</td><td>${escapeHtml(c.state)}</td>` +
          `<td>${c.rank === null ? "—" : escapeHtml(c.rank)}</td><td>${escapeHtml(fmtShadowNum(c.score, 2))}</td>` +
          `<td>${escapeHtml(fmtShadowNum(c.entryRef))}</td><td>${escapeHtml(fmtShadowNum(c.stopRef))}</td><td>${escapeHtml(fmtShadowNum(c.targetRef))}</td>` +
          `<td>${escapeHtml(c.reasonCode)}</td>` +
          `<td>status ${escapeHtml(c.thesis.status)}${citationLinks.length > 0 ? " · " + citationLinks : ""}</td></tr>`,
      );
    }
    parts.push(`</tbody></table>`);
  }

  parts.push(`<h3 style="font-size:0.9rem;font-weight:600;margin:16px 0 8px">Risk summary (ratios, not account values)</h3>`);
  if (shadow.risk === null) {
    parts.push(`<p class="meta" style="margin:0">No shadow book yet.</p>`);
  } else {
    const sectorLines =
      shadow.risk.sectors.length === 0
        ? "—"
        : shadow.risk.sectors
            .map((s) => `${escapeHtml(s.sector)} ${escapeHtml(fmtShadowNum(s.ratio, 4))}`)
            .join(", ");
    const reasonLines =
      shadow.risk.reasons.length === 0
        ? "—"
        : shadow.risk.reasons
            .map((r) => `${escapeHtml(r.reason)} (${escapeHtml(r.count)})`)
            .join(", ");
    parts.push(
      `<p><strong>Status</strong>: ${escapeHtml(shadow.risk.status)} · heat ${escapeHtml(fmtShadowNum(shadow.risk.heatRatio, 4))} (ratio) · gross ${escapeHtml(fmtShadowNum(shadow.risk.grossRatio, 4))} (ratio)</p>` +
        `<p><strong>Decisions</strong>: approve ${escapeHtml(shadow.risk.decisions.APPROVE)} · reject ${escapeHtml(shadow.risk.decisions.REJECT)} · abstain ${escapeHtml(shadow.risk.decisions.ABSTAIN)}</p>` +
        `<p><strong>Reasons</strong>: ${reasonLines}</p>` +
        `<p><strong>Sector allocation ratios</strong>: ${sectorLines}</p>`,
    );
  }

  parts.push(`<h3 style="font-size:0.9rem;font-weight:600;margin:16px 0 8px">Outcomes: realized vs forward benchmark</h3>`);
  if (shadow.outcomes.length === 0) {
    parts.push(`<p class="meta" style="margin:0">No scored outcomes yet.</p>`);
  } else {
    parts.push(`<table><thead><tr><th>Horizon</th><th>Kind</th><th>Status</th><th>N</th><th>Avg ticker return</th><th>Avg QQQ return</th><th>Avg excess return</th><th>Avg realized R</th><th>Avg MFE R</th><th>Avg MAE R</th></tr></thead><tbody>`);
    for (const o of shadow.outcomes) {
      const kind = o.horizon === 0 ? "Realized (closed lots)" : `Forward simulation (${o.horizon} sessions)`;
      parts.push(
        `<tr><td>${escapeHtml(o.horizon)}</td><td>${escapeHtml(kind)}</td><td>${escapeHtml(o.status)}</td><td>${escapeHtml(o.n)}</td>` +
          `<td>${escapeHtml(fmtShadowPct(o.avgTickerReturn))}</td><td>${escapeHtml(fmtShadowPct(o.avgQqqReturn))}</td><td>${escapeHtml(fmtShadowPct(o.avgExcessReturn))}</td>` +
          `<td>${escapeHtml(fmtShadowNum(o.avgRealizedR, 2))} (R)</td><td>${escapeHtml(fmtShadowNum(o.avgMfeR, 2))} (R)</td><td>${escapeHtml(fmtShadowNum(o.avgMaeR, 2))} (R)</td></tr>`,
      );
    }
    parts.push(`</tbody></table>`);
  }

  parts.push(`<h3 style="font-size:0.9rem;font-weight:600;margin:16px 0 8px">Stage health</h3>`);
  if (shadow.health.length === 0) {
    parts.push(`<p class="meta" style="margin:0">No stage records.</p>`);
  } else {
    parts.push(
      `<p class="meta" style="margin:0">${shadow.health
        .map(
          (h) =>
            `${escapeHtml(h.stage)}: ${escapeHtml(h.status)} (${h.ageSeconds === null ? "age n/a" : `${escapeHtml(h.ageSeconds)}s ago`})`,
        )
        .join(" · ")}</p>`,
    );
  }
  parts.push(`<p class="meta" style="margin-top:12px">Research only. Not live trades and not a recommendation. Private model text is not shown.</p>
  </div>
</section>`);
  return parts.join("\n");
}

function sanitizeShadowPayload(shadow: ShadowBriefingPayload | null): ShadowBriefingPayload | null {
  if (shadow === null) return null;
  return {
    ...shadow,
    candidates: shadow.candidates.map((c) => ({
      ...c,
      thesis: {
        ...c.thesis,
        citations: c.thesis.citations
          .map((cit) => {
            const safe = safePublicUrl(cit.url);
            return safe === null ? null : { label: cit.label, url: safe };
          })
          .filter((cit): cit is { label: string; url: string } => cit !== null),
      },
    })),
  };
}

export function renderHtml(payload: DashboardPayload): string {
  const sanitizedShadow = payload.shadow !== undefined ? sanitizeShadowPayload(payload.shadow) : undefined;
  const embedded = payload.shadow !== undefined ? { ...payload, shadow: sanitizedShadow } : payload;
  const json = JSON.stringify(embedded).replace(/</g, "\\u003c");
  const atrTighten = DEFAULT_RANKING_CONFIG.atrTightenThresholdPct;
  const atrMultBase = DEFAULT_RANKING_CONFIG.atrMultiplierBase;
  const atrMultTight = DEFAULT_RANKING_CONFIG.atrMultiplierTight;

  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Cue — Signal Dashboard</title>
  <script src="https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js"></script>
  <style>
    :root {
      --bg: #0d1117; --surface: #161b22; --border: #30363d;
      --text: #e6edf3; --muted: #8b949e;
      --green: #3fb950; --red: #f85149; --amber: #d29922;
      --accent: #58a6ff;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: var(--bg); color: var(--text); font-family: 'Segoe UI', system-ui, sans-serif; font-size: 14px; padding: 24px; }
    h1 { font-size: 1.4rem; font-weight: 600; margin-bottom: 4px; }
    .meta { color: var(--muted); font-size: 12px; margin-bottom: 24px; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 12px; font-size: 11px; font-weight: 600; }
    .badge-green { background: rgba(63,185,80,.15); color: var(--green); border: 1px solid var(--green); }
    .badge-red   { background: rgba(248,81,73,.15);  color: var(--red);   border: 1px solid var(--red); }
    .badge-amber { background: rgba(210,153,34,.15); color: var(--amber); border: 1px solid var(--amber); }
    .grid-4 { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 24px; }
    .card { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 16px; }
    .card-label { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .5px; margin-bottom: 6px; }
    .card-value { font-size: 1.5rem; font-weight: 700; }
    .card-value.green { color: var(--green); }
    .card-value.red   { color: var(--red); }
    .card-value.amber { color: var(--amber); }
    table { width: 100%; border-collapse: collapse; }
    th { text-align: left; color: var(--muted); font-weight: 500; font-size: 11px; text-transform: uppercase; padding: 8px 12px; border-bottom: 1px solid var(--border); }
    td { padding: 10px 12px; border-bottom: 1px solid var(--border); vertical-align: top; }
    .rationale-cell { max-width: 420px; font-size: 12px; color: var(--muted); line-height: 1.5; word-break: break-word; }
    tr:last-child td { border-bottom: none; }
    .section-title { font-size: 1rem; font-weight: 600; margin: 24px 0 12px; }
    .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
    canvas { max-height: 200px; }
    .ticker { font-weight: 700; color: var(--accent); }
    .stop { color: var(--red); }
    tr.regime-tight td { background: rgba(210,153,34,.12); }
  </style>
</head>
<body>
  <script>window.__CUE__ = ${json};</script>

  <h1>Cue — Nasdaq 100 Signal Engine</h1>
  <p class="meta" id="meta"></p>

  <div class="grid-4" id="kpi-row"></div>

  <h2 class="section-title">Open Positions</h2>
  <div class="card">
    <table id="positions-table">
      <thead><tr>
        <th>Ticker</th><th>Entry Date</th><th>Entry Price</th><th>Current Close</th>
        <th>High Since Entry</th>
        <th>Stop (dist %)</th><th>ATR regime</th>
        <th>Days Held (trading)</th><th>Rank (current / entry)</th><th>12-1 Return</th>
      </tr></thead>
      <tbody id="positions-body"></tbody>
    </table>
  </div>

  <h2 class="section-title">Live Performance</h2>
  <div class="card" id="live-perf-section"></div>

  <div class="two-col">
    <div>
      <h2 class="section-title">Recent Signals (latest 20 rows)</h2>
      <div class="card">
        <table>
          <thead><tr>
            <th>Session Date</th><th>Alerted</th><th>Ticker</th><th>Type</th><th>Sector</th><th>Quality</th><th>Sentiment</th><th>Rationale</th>
          </tr></thead>
          <tbody id="signals-body"></tbody>
        </table>
      </div>
    </div>
    <div>
      <h2 class="section-title">Sector Allocation</h2>
      <div class="card"><canvas id="sector-chart"></canvas></div>
    </div>
  </div>

  <h2 class="section-title" id="backtest-section-title">Backtest (Latest Run)</h2>
  <div class="grid-4" id="backtest-row"></div>

  ${sanitizedShadow !== undefined ? renderShadowPanelHtml(sanitizedShadow) : ""}

  <script>
    const d = window.__CUE__;
    const ATR_TIGHTEN_PCT = ${atrTighten};
    const ATR_MULT_BASE = ${atrMultBase};
    const ATR_MULT_TIGHT = ${atrMultTight};
    function formatBacktestRef(bt) {
      if (!bt) {
        return '<p class="meta" style="margin-top:12px;margin-bottom:0">No momentum backtest on file.</p>';
      }
      const cagr = (bt.cagr * 100).toFixed(2);
      const sharpe = bt.sharpe.toFixed(2);
      const maxDd = (bt.max_drawdown * 100).toFixed(2);
      const exp = (bt.expectancy * 100).toFixed(2);
      const windowPart = bt.window_label ? ' · ' + bt.window_label : '';
      return '<p class="meta" style="margin-top:12px;margin-bottom:0"><strong>Backtest ref (' + bt.strategy + windowPart + ' · ' + bt.run_date + '):</strong><br>' +
        'CAGR ' + cagr + '% · Sharpe ' + sharpe + ' · MaxDD ' + maxDd + '% · Expectancy +' + exp + '%</p>';
    }

    // Meta
    document.getElementById('meta').innerHTML =
      'Generated: ' + new Date(d.generated_at).toLocaleString() +
      ' &nbsp;|&nbsp; Regime: ' +
      (d.regime_active
        ? '<span class="badge badge-green">BULLISH — QQQ &gt; SMA200</span>'
        : '<span class="badge badge-red">BEARISH — BUY SIGNALS SUPPRESSED</span>');

    // KPI row
    const kpis = [
      { label: 'Open Positions', value: d.open_positions.length, cls: '' },
      { label: 'Recent Signals (20d)', value: d.recent_signals.length, cls: '' },
      { label: 'Regime', value: d.regime_active ? 'BULLISH' : 'BEARISH', cls: d.regime_active ? 'green' : 'red' },
      { label: 'Sectors Held', value: d.sector_allocation.length, cls: '' },
    ];
    document.getElementById('kpi-row').innerHTML = kpis.map(k =>
      '<div class="card"><div class="card-label">' + k.label + '</div>' +
      '<div class="card-value ' + k.cls + '">' + k.value + '</div></div>'
    ).join('');

    // Positions table
    const pBody = document.getElementById('positions-body');
    if (d.open_positions.length === 0) {
      pBody.innerHTML = '<tr><td colspan="10" style="color:var(--muted);text-align:center">No open positions</td></tr>';
    } else {
      pBody.innerHTML = d.open_positions.map(p => {
        const unrealizedPct = ((p.current_close - p.entry_price) / p.entry_price) * 100;
        const distStopPct = ((p.current_stop_loss - p.current_close) / p.current_close) * 100;
        const tight = unrealizedPct >= ATR_TIGHTEN_PCT;
        const rowClass = tight ? 'regime-tight' : 'regime-base';
        const stopLabel = tight
          ? ('Tight (' + ATR_MULT_TIGHT + '× ATR)')
          : ('Base (' + ATR_MULT_BASE + '× ATR)');
        return (
          '<tr class="' + rowClass + '">' +
          '<td class="ticker">' + p.ticker + '</td>' +
          '<td>' + p.entry_date + '</td>' +
          '<td>$' + p.entry_price.toFixed(2) + '</td>' +
          '<td>$' + p.current_close.toFixed(2) + '</td>' +
          '<td>$' + p.highest_close_since_entry.toFixed(2) + '</td>' +
          '<td class="stop">$' + p.current_stop_loss.toFixed(2) +
            ' <span style="color:var(--muted);font-weight:500">(' + distStopPct.toFixed(2) + '%)</span></td>' +
          '<td><span class="badge ' + (tight ? 'badge-amber' : 'badge-green') + '">' + stopLabel + '</span></td>' +
          '<td>' + p.days_held + '</td>' +
          (function() {
            const cur = p.current_rank;
            const entry = p.momentum_rank;
            if (cur != null && entry != null && cur !== entry) {
              return '<td>#' + cur + ' <span style="color:var(--muted);font-size:11px">(was #' + entry + ')</span></td>';
            }
            const display = cur ?? entry;
            return '<td>' + (display == null ? '—' : '#' + display) + '</td>';
          })() +
          '<td>' + (p.momentum_12_1_return == null ? '—' : ((p.momentum_12_1_return * 100).toFixed(1) + '%')) + '</td>' +
          '</tr>'
        );
      }).join('');
    }

    // Live Performance
    const exitReasonLabel = r => ({ TRAILING_STOP: 'Trailing stop', REBALANCE_DROP: 'Rebalance drop', MAX_HOLD: 'Max hold', MANUAL: 'Manual', TIME_EXIT: 'Max hold' })[r] ?? (r ?? '—');
    const lp = d.live_performance_summary;
    const lpAll = d.live_performance_summary_all;
    const lpConf = d.live_performance_by_confidence;
    const lpExit = d.live_performance_by_exit_reason;
    const fmtPct = v => v == null ? '—' : (v > 0 ? '+' : '') + v.toFixed(2) + '%';
    const fmtPctPlain = v => v == null ? '—' : v.toFixed(2) + '%';
    const fmtWinRate = v => v == null ? '—' : v.toFixed(1) + '%';

    const btRef = d.backtest_summary;
    const btExpRef = btRef ? '+' + (btRef.expectancy * 100).toFixed(2) + '%' : '—';
    const btWinRef = btRef ? (btRef.win_rate * 100).toFixed(1) + '%' : '—';

    function fmtPerfTable(label, data, isPrimary) {
      if (data.closed_trades === 0) return '';
      const cls = isPrimary ? '' : ' style="opacity:0.8"';
      return '<h3 style="font-size:0.9rem;font-weight:600;margin:' + (isPrimary ? '0 0 12px' : '20px 0 12px') + '"' + cls + '>' + label + '</h3>' +
        '<table' + cls + '><thead><tr><th>Metric</th><th>Live</th><th>Backtest (ref)</th></tr></thead><tbody>' +
        '<tr><td>Closed trades</td><td>' + data.closed_trades + '</td><td>' + (isPrimary && btRef ? btRef.total_trades : '—') + '</td></tr>' +
        '<tr><td>Expectancy</td><td>' + fmtPct(data.avg_pnl_pct) + '</td><td>' + (isPrimary ? btExpRef : '—') + '</td></tr>' +
        '<tr><td>Win rate</td><td>' + fmtWinRate(data.win_rate_pct) + '</td><td>' + (isPrimary ? btWinRef : '—') + '</td></tr>' +
        '<tr><td>Worst trade</td><td>' + fmtPctPlain(data.worst_trade_pct) + '</td><td>—</td></tr>' +
        '<tr><td>Best trade</td><td>' + fmtPctPlain(data.best_trade_pct) + '</td><td>—</td></tr>' +
        '</tbody></table>';
    }

    let livePerfHtml;
    if (lp.closed_trades === 0 && lpAll.closed_trades === 0) {
      livePerfHtml =
        '<p style="color:var(--muted);margin:0">No trades closed yet.</p>' +
        formatBacktestRef(btRef);
    } else {
      if (lp.closed_trades > 0) {
        livePerfHtml = fmtPerfTable('Overall (excludes rotation drops) — mean per-trade paper return', lp, true);
        livePerfHtml += fmtPerfTable('Overall (incl. rotation drops) — mean per-trade paper return', lpAll, false);
      } else {
        // Ex-rotation cohort is empty: show all-exits as the primary table so the backtest reference stays visible.
        livePerfHtml =
          '<p style="color:var(--muted);margin:0">No trades closed yet (excludes rotation drops).</p>' +
          fmtPerfTable('Overall (incl. rotation drops) — mean per-trade paper return', lpAll, true);
      }

      livePerfHtml += '<h3 style="font-size:0.9rem;font-weight:600;margin:20px 0 12px">P&amp;L by confidence tier</h3>';
      if (lpConf.length === 0) {
        livePerfHtml += '<p style="color:var(--muted)">No closed trades with enrichment confidence yet.</p>';
      } else {
        livePerfHtml += '<table><thead><tr><th>Confidence</th><th>Trades</th><th>Avg P&amp;L %</th></tr></thead><tbody>' +
          lpConf.map(r =>
            '<tr><td>' + r.confidence + '</td><td>' + r.trades + '</td><td>' + fmtPctPlain(r.avg_pnl_pct) + '</td></tr>'
          ).join('') +
          '</tbody></table>';
      }
      livePerfHtml += '<p class="meta" style="margin-top:16px;margin-bottom:0">Confidence tiers meaningful at ≥10 trades each.</p>';
    }

    if (lpExit.length > 0) {
      livePerfHtml += '<h3 style="font-size:0.9rem;font-weight:600;margin:20px 0 12px">Exit reason breakdown</h3>' +
        '<table><thead><tr><th>Exit reason</th><th>Trades</th><th>Avg P&amp;L %</th></tr></thead><tbody>' +
        lpExit.map(r =>
          '<tr><td>' + exitReasonLabel(r.exit_reason) + '</td><td>' + r.trades + '</td><td>' + fmtPctPlain(r.avg_pnl_pct) + '</td></tr>'
        ).join('') +
        '</tbody></table>';
    }
    document.getElementById('live-perf-section').innerHTML = livePerfHtml;

    // Signals table
    const sentimentColor = s => s === 'BULLISH' ? 'var(--green)' : s === 'BEARISH' ? 'var(--red)' : 'var(--amber)';
    const qualityColor = q => q == null ? '' : q >= 7 ? 'var(--green)' : q >= 4 ? 'var(--amber)' : 'var(--red)';
    const qualityBadge = q => q == null ? '—'
      : '<span style="color:' + qualityColor(q) + ';font-weight:600">' + q.toFixed(1) + '</span>';
    function sectorDisplay(s) { return s.sector ?? '—'; }
    function sentimentDisplay(s) {
      if (s.sentiment) {
        return '<span style="color:' + sentimentColor(s.sentiment) + '">' + s.sentiment + '</span>';
      }
      return '—';
    }
    function rationaleDisplay(s) {
      if (s.enrichmentStatus !== 'OK') {
        return '<em style="color:var(--amber)">Enrichment unavailable (' + s.enrichmentStatus + ')</em>';
      }
      const rat = s.rationale ?? '';
      if (rat.length === 0) return '—';
      return '<span title="' + rat.replace(/"/g, '&quot;') + '" style="cursor:help">' + rat + '</span>';
    }
    document.getElementById('signals-body').innerHTML = d.recent_signals.map(s => {
      return (
        '<tr>' +
        '<td>' + s.signal_date + '</td>' +
        '<td style="color:var(--muted);font-size:12px">' + (s.alerted_at ? s.alerted_at.slice(0, 10) : '—') + '</td>' +
        '<td class="ticker">' + s.ticker + '</td>' +
        '<td><span class="badge ' + (s.signal_type === 'BUY' ? 'badge-green' : 'badge-red') + '">' + s.signal_type + '</span></td>' +
        '<td>' + sectorDisplay(s) + '</td>' +
        '<td>' + qualityBadge(s.qualityScore) + '</td>' +
        '<td>' + sentimentDisplay(s) + '</td>' +
        '<td class="rationale-cell">' + rationaleDisplay(s) + '</td>' +
        '</tr>'
      );
    }).join('');

    // Sector doughnut
    if (d.sector_allocation.length > 0) {
      new Chart(document.getElementById('sector-chart'), {
        type: 'doughnut',
        data: {
          labels: d.sector_allocation.map(x => x.sector),
          datasets: [{ data: d.sector_allocation.map(x => x.count),
            backgroundColor: ['#58a6ff','#3fb950','#d29922','#f85149','#bc8cff','#79c0ff','#56d364'] }]
        },
        options: { plugins: { legend: { labels: { color: '#e6edf3', font: { size: 11 } } } } }
      });
    } else {
      document.getElementById('sector-chart').parentElement.innerHTML =
        '<p style="color:var(--muted);text-align:center;padding:40px 0">No sector data for open positions</p>';
    }

    // Backtest KPIs
    const bt = d.backtest_summary;
    if (bt) {
      document.getElementById('backtest-section-title').textContent =
        'Backtest (' + bt.strategy + ' · ' + bt.run_date + ')';
    }
    const btKpis = bt ? [
      { label: 'CAGR',         value: (bt.cagr * 100).toFixed(2) + '%',         cls: bt.cagr > 0.12 ? 'green' : 'red' },
      { label: 'Sharpe',       value: bt.sharpe.toFixed(3),                      cls: bt.sharpe > 1.0 ? 'green' : 'red' },
      { label: 'Max Drawdown', value: (bt.max_drawdown * 100).toFixed(2) + '%',  cls: bt.max_drawdown < 0.20 ? 'green' : 'red' },
      { label: 'Expectancy',   value: (bt.expectancy * 100).toFixed(2) + '%',    cls: bt.expectancy > 0 ? 'green' : 'red' },
    ] : [{ label: 'Backtest', value: 'No data', cls: 'amber' }];
    document.getElementById('backtest-row').innerHTML = btKpis.map(k =>
      '<div class="card"><div class="card-label">' + k.label + '</div>' +
      '<div class="card-value ' + k.cls + '">' + k.value + '</div></div>'
    ).join('');
  </script>
</body>
</html>`;
}
