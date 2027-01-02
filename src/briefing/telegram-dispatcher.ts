import path from "node:path";
import { fileURLToPath } from "node:url";

import axios from "axios";
import { z } from "zod";

import { createCueLogger, cueLogger } from "../cli/cue-logger.js";
import { getConfig, getShadowConfig } from "../config/index.js";
import { DEFAULT_RANKING_CONFIG } from "../enrichers/momentum-types.js";
import { formatMomentumRankLabel } from "../shared/momentum-rank-label.js";
import { loadUniverseTickers } from "../universe/load-universe.js";
import { getExchangeDateString } from "../config/cue-timezone.js";
import { markSignalAlerted, markWatchlistSignalsAlerted } from "../db/queries.js";
import { openCueDb, type CueDatabase } from "../db/provider.js";
import {
  computeNextRebalanceFriday,
  getOpenPositionsWithLastClose,
  getRegimeLabel,
  getSectorConcentrationRows,
  listBuySignalsReadyToAlert,
  listSellSignalsReadyToAlert,
  listWatchlistSignalsForBriefing,
  resolvePulseAsOfDate,
  type BuyAlertPendingRow,
  type SectorConcentrationRow,
  type SellAlertPendingRow,
} from "./queries.js";
import { TG_MAX, TG_TRUNCATE_RESERVE } from "../shared/constants.js";
import { formatWatchlistBench } from "./template.js";
import { extractShadowBriefing, formatShadowDigest } from "./shadow-briefing.js";

const isMain =
  path.resolve(fileURLToPath(import.meta.url)) ===
  path.resolve(process.argv[1] ?? "");

export type AlertRunMode = "rebalance" | "stop";

const alertRunModeSchema = z.enum(["rebalance", "stop"]);
const RULE = "──────────────────────────────";
const STOP_PROXIMITY_ATR_THRESHOLD = 0.5;

/** Telegram bot API: ~1 msg/sec per chat; fixed pacing between sends. */
const TELEGRAM_MIN_INTERVAL_MS = 1100;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function sendAndMark(
  message: string,
  markAlertedFn: (() => void) | null,
): Promise<void> {
  await sendTelegramMessage(message);
  if (markAlertedFn) {
    markAlertedFn();
  }
  await sleep(TELEGRAM_MIN_INTERVAL_MS);
}

const round2 = (n: number): string => n.toFixed(2);
const round1 = (n: number): string => n.toFixed(1);

let portfolioFallbackWarned = false;

export function deriveBuyAlertShares(
  row: BuyAlertPendingRow,
  config: ReturnType<typeof getConfig>,
): { shares: number; positionUsd: number } {
  const entryMid = row.price;

  let shares: number;
  if (config.PORTFOLIO_VALUE_USD !== undefined) {
    const portfolio = config.PORTFOLIO_VALUE_USD;
    const riskPerShare = row.atr14 * DEFAULT_RANKING_CONFIG.atrMultiplierBase;
    const rawShares = Math.floor((portfolio * 0.01) / riskPerShare);
    const capShares = Math.floor((portfolio * 0.05) / entryMid);
    shares = Math.min(rawShares, capShares);
  } else {
    if (!portfolioFallbackWarned) {
      logger.warn("PORTFOLIO_VALUE_USD not set, using fixed POSITION_SIZE_USD");
      portfolioFallbackWarned = true;
    }
    const impliedBookSize = config.POSITION_SIZE_USD * config.MAX_POSITIONS;
    const capShares = Math.floor((impliedBookSize * 0.05) / entryMid);
    const rawShares = Math.floor(config.POSITION_SIZE_USD / entryMid);
    shares = Math.min(rawShares, capShares);
    if (shares < rawShares) {
      cueLogger.debug(
        `sizer fallback: capped shares from ${String(rawShares)} to ${String(shares)} ` +
          `(5% cap on implied book ${String(impliedBookSize)})`,
      );
    }
  }

  if (shares === 0) {
    logger.warn(`BUY alert ${row.ticker}: shares resolved to 0 — 1 share exceeds 5% cap`);
  }

  const positionUsd = Math.round(shares * entryMid);
  return { shares, positionUsd };
}

const logger = createCueLogger("alert");

/**
 * Reads `--mode rebalance|stop` from argv (same values as pipeline `detectRunMode`).
 * Throws if `--mode` is missing, has no value, or the value is not in the schema.
 */
export function parseAlertModeFromArgv(argv: readonly string[]): AlertRunMode {
  const idx = argv.indexOf("--mode");
  const next = idx !== -1 ? argv[idx + 1] : undefined;
  if (idx === -1 || next === undefined || next.trim() === "") {
    throw new Error("missing or empty --mode <rebalance|stop>");
  }
  const parsed = alertRunModeSchema.safeParse(next.trim().toLowerCase());
  if (!parsed.success) {
    throw new Error(`invalid --mode: ${JSON.stringify(next)} (expected rebalance or stop)`);
  }
  return parsed.data;
}

/** First two sentences, capped at 280 characters. */
function trimRationale(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) {
    return "";
  }
  const sentences = trimmed.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [trimmed];
  let out = sentences
    .slice(0, 2)
    .join(" ")
    .trim();
  if (out.length > 280) {
    out = out.slice(0, 280).trim();
  }
  return out;
}

export function formatTelegramSellAlert(row: SellAlertPendingRow): string {
  const pnlPct = ((row.exitPrice - row.entryPrice) / row.entryPrice) * 100;
  const pnlSign = pnlPct >= 0 ? "+" : "";
  const pnlStr = `${pnlSign}${pnlPct.toFixed(2)}%`;

  const reasonLabels: Record<string, string> = {
    TRAILING_STOP: "🔴 TRAILING_STOP",
    TIME_EXIT: "⏱ TIME_EXIT",
    REBALANCE_DROP: "🔄 REBALANCE_DROP",
    MANUAL: "✋ MANUAL",
  };
  const reasonLabel = row.exitReason !== null
    ? (reasonLabels[row.exitReason] ?? row.exitReason)
    : "EXIT";

  const lines = [
    `🔴 SELL ${row.ticker}  |  ${reasonLabel}`,
    RULE,
    `Entry : $${round2(row.entryPrice)}  (${row.entryDate})`,
    `Exit  : $${round2(row.exitPrice)}  (${row.exitDate})`,
    `P&L   : ${pnlStr}`,
  ];

  let text = lines.join("\n");
  if (text.length > TG_MAX) {
        text = `${text.slice(0, TG_MAX - TG_TRUNCATE_RESERVE)}\n…(truncated)`;
  }
  return text;
}

export async function sendSellAlerts(db: CueDatabase): Promise<number> {
  const pending = listSellSignalsReadyToAlert(db);
  let sent = 0;
  for (const row of pending) {
    const text = formatTelegramSellAlert(row);
    await sendAndMark(text, () => {
      markSignalAlerted(db, row.id);
    });
    logger.info(`SELL alert sent for ${row.ticker} (signal_id=${row.id}, reason=${row.exitReason ?? "n/a"})`);
    sent++;
  }
  return sent;
}

export function formatTelegramAlert(
  row: BuyAlertPendingRow,
  sectorConcentration?: readonly SectorConcentrationRow[],
): string {
  const config = getConfig();
  const entryMid = row.price;
  const { shares, positionUsd } = deriveBuyAlertShares(row, config);
  const entryLo = round2(entryMid * 0.99);
  const entryHi = round2(entryMid * 1.01);
  const stop = round2(row.initialAtrStop);
  const stopPct = round1(((entryMid - row.initialAtrStop) / entryMid) * 100);
  const multiplierLabel = "4.0× ATR";
  const riskPerShare = entryMid - row.initialAtrStop;
  const target = round2(entryMid + riskPerShare);

  const sentiment = row.sentiment?.toUpperCase() ?? "";
  const confidence = row.confidence?.toUpperCase() ?? "";

  const universeTotal = loadUniverseTickers().length;
  const rankLabel = formatMomentumRankLabel(row.momentumRank, row.universeRankedCount, universeTotal);

  let header = `🟢 BUY ${row.ticker}  |  Rank ${rankLabel}`;
  if (sentiment || confidence) {
    const sc = [sentiment, confidence].filter((s) => s.length > 0).join(" ");
    header += `  |  ${sc}`;
  }
  if (row.enrichmentStatus && row.enrichmentStatus !== "OK") {
    header += `  |  ⚠ ENRICHMENT_${row.enrichmentStatus}`;
  }

  const lines = [
    header,
    RULE,
  ];

  if (shares === 0) {
    // Calculate 5% cap for the skip message (reuse outer `config`)
    let capUsd: number;
    if (config.PORTFOLIO_VALUE_USD !== undefined) {
      capUsd = config.PORTFOLIO_VALUE_USD * 0.05;
    } else {
      const impliedBook = config.POSITION_SIZE_USD * config.MAX_POSITIONS;
      capUsd = impliedBook * 0.05;
    }
    lines.push(
      `Position    : SKIP — 1 share ($${round2(entryMid)}) exceeds 5% cap ($${round2(capUsd)})`,
    );
    lines.push(RULE);
    lines.push(`Sector: ${row.sector ?? "N/A"}  |  Earnings: ${row.earningsDate ?? "N/A"}`);
  } else {
    lines.push(
      `Entry range : $${entryLo} – $${entryHi}   (±1% last close)`,
      `Stop loss   : $${stop}  (${stopPct}% | ${multiplierLabel})`,
      `1R target   : $${target}  (1:1 R-multiple above entry mid)`,
      `Position    : $${positionUsd} → ~${shares} shares @ $${round2(entryMid)}`,
      RULE,
      `Sector: ${row.sector ?? "N/A"}  |  Earnings: ${row.earningsDate ?? "N/A"}`,
    );
  }

  // Phase 1: Financial Health Score advisory line
  if (row.qualityScore !== null) {
    let qualityLine = `Quality: ${row.qualityScore.toFixed(1)}/10`;
    if (row.qualityScore < 4) {
      qualityLine = `Quality: ${row.qualityScore.toFixed(1)}/10  ⚠️ LOW`;
    }
    lines.push(qualityLine);
  }

  // Phase 2: Sector concentration warning
  if (sectorConcentration && sectorConcentration.length > 0) {
    const warnings = sectorConcentration.map(
      (sc) => `${sc.sector} (${sc.count})`,
    );
    lines.push(`⚠️ Sector concentration: ${warnings.join(", ")}`);
  }

  if (row.enrichmentStatus !== "OK") {
    lines.push(`⚠️ enrichment unavailable (${row.enrichmentStatus})`);
  }

  const rationale = row.rationale ? trimRationale(row.rationale) : "";
  if (rationale) {
    lines.push(rationale);
  }

  let text = lines.join("\n");
  if (text.length > TG_MAX) {
        text = `${text.slice(0, TG_MAX - TG_TRUNCATE_RESERVE)}\n…(truncated)`;
  }
  return text;
}

export interface DailyPulsePositionLine {
  ticker: string;
  unrealizedPct: number;
  stop: number;
  stopLabel: "BASE" | "TIGHT";
  nearStop: boolean;
}

export function formatDailyPulseMessage(opts: {
  asOf: string;
  regimeLabel: "BULLISH" | "BEARISH";
  nextFriday: string;
  maxPositions: number;
  openCount: number;
  positions: DailyPulsePositionLine[];
  /** Phase 2: sectors with 3+ positions (advisory warning). */
  sectorConcentration?: readonly SectorConcentrationRow[];
}): string {
  const header = `📊 Cue Daily  |  ${opts.asOf}  |  ${opts.regimeLabel}`;
  const lines = [header];

  // Phase 2: Sector concentration warning between header and RULE
  if (opts.sectorConcentration && opts.sectorConcentration.length > 0) {
    const warnings = opts.sectorConcentration.map(
      (sc) => `${sc.sector} (${sc.count})`,
    );
    lines.push(`⚠️ Sector concentration: ${warnings.join(", ")}`);
  }

  lines.push(RULE);

  if (opts.openCount === 0) {
    lines.push("No open positions.");
    lines.push(RULE);
    lines.push(`Next rebalance: ${opts.nextFriday}`);
  } else {
    for (const p of opts.positions) {
      const pctStr = round1(p.unrealizedPct);
      const sign = p.unrealizedPct >= 0 ? "+" : "";
      const nearStopSuffix = p.nearStop ? "  ⚠️ NEAR STOP" : "";
      lines.push(
        `${p.ticker}  ${sign}${pctStr}%  stop $${round2(p.stop)}  [${p.stopLabel}]${nearStopSuffix}`,
      );
    }
    lines.push(RULE);
    lines.push(`Open: ${opts.openCount}/${opts.maxPositions}  |  Next rebalance: ${opts.nextFriday}`);
  }

  let text = lines.join("\n");
  if (text.length > TG_MAX) {
        text = `${text.slice(0, TG_MAX - TG_TRUNCATE_RESERVE)}\n…(truncated)`;
  }
  return text;
}

export async function sendWatchlistBenchAlerts(
  db: CueDatabase,
  asOf: string,
): Promise<void> {
  const { WATCHLIST_BENCH_DEPTH } = getConfig();
  if (WATCHLIST_BENCH_DEPTH <= 0) {
    return;
  }
  const rows = listWatchlistSignalsForBriefing(db, asOf, WATCHLIST_BENCH_DEPTH);
  if (rows.length === 0) {
    logger.info("No WATCHLIST signals pending bench alert.");
    return;
  }
  const text = formatWatchlistBench(rows, asOf);
  const signalIds = rows.map((r) => r.id);
  await sendAndMark(text, () => {
    markWatchlistSignalsAlerted(db, signalIds);
  });
  logger.info(`Watchlist bench sent (asOf=${asOf}, count=${rows.length})`);
}

export async function sendDailyPulse(db: CueDatabase, sellCount: number): Promise<void> {
  const asOf = resolvePulseAsOfDate(db);
  if (asOf === null) {
    throw new Error("daily pulse: no QQQ rows in daily_prices — run ingest first");
  }

  const raw = getOpenPositionsWithLastClose(db, asOf);
  if (raw.length === 0 && sellCount === 0) {
    cueLogger.info("Daily Pulse suppressed — no open positions and no sells fired.");
    return;
  }

  const regimeLabel = getRegimeLabel(db);
  const etToday = getExchangeDateString();
  const nextFriday = computeNextRebalanceFriday(etToday);
  const { MAX_POSITIONS } = getConfig();
  const positions: DailyPulsePositionLine[] = [];

  for (const row of raw) {
    if (row.last_close === null) {
      logger.warn(`daily pulse: skip ${row.ticker} — no daily_prices row for asOf=${asOf}`);
      continue;
    }
    const unrealizedPct = ((row.last_close - row.entry_price) / row.entry_price) * 100;
    const cushion = row.last_close - row.current_stop_loss;
    const nearStop =
      row.atr14 !== null &&
      cushion < row.atr14 * STOP_PROXIMITY_ATR_THRESHOLD;
    positions.push({
      ticker: row.ticker,
      unrealizedPct,
      stop: row.current_stop_loss,
      stopLabel: unrealizedPct >= 25.0 ? "TIGHT" : "BASE",
      nearStop,
    });
  }

  const sectorConcentration = getSectorConcentrationRows(db);
  const text = formatDailyPulseMessage({
    asOf,
    regimeLabel,
    nextFriday,
    maxPositions: MAX_POSITIONS,
    openCount: raw.length,
    positions,
    sectorConcentration,
  });

  await sendAndMark(text, null);
  logger.info(`Daily pulse sent (asOf=${asOf}, open=${raw.length}, lines=${positions.length})`);
}

async function sendTelegramMessage(text: string): Promise<void> {
  const { TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID } = getConfig();
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  const res = await axios.post(
    url,
    {
      chat_id: TELEGRAM_CHAT_ID,
      text,
      disable_web_page_preview: true,
    },
    {
      headers: { "content-type": "application/json" },
      timeout: 60_000,
      validateStatus: () => true,
    },
  );
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Telegram sendMessage failed: HTTP ${res.status} ${JSON.stringify(res.data)}`);
  }
}

export async function runBriefAlertCli(argv: readonly string[] = process.argv): Promise<void> {
  let mode: AlertRunMode;
  try {
    mode = parseAlertModeFromArgv(argv);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logger.error(msg);
    process.exitCode = 1;
    return;
  }

  if (mode === "stop") {
    logger.info("mode=stop — BUY alerts suppressed");
    const config = getConfig();
    const db = openCueDb(config.DB_PATH);
    try {
      const sellCount = await sendSellAlerts(db);
      if (sellCount === 0) {
        logger.info("No SELL signals pending alert.");
      }
      await sendDailyPulse(db, sellCount);
    } catch (e) {
      logger.error(`Daily pulse failed: ${String(e)}`);
      process.exitCode = 1;
    } finally {
      db.close();
    }
    return;
  }

  const config = getConfig();
  const db = openCueDb(config.DB_PATH);
  try {
    // SELL exits first (rebalance drops + any carry-over stop exits)
    const sellCount = await sendSellAlerts(db);
    if (sellCount === 0) {
      logger.info("No SELL signals pending alert.");
    }

    // BUY alerts
    const pending = listBuySignalsReadyToAlert(db);
    if (pending.length === 0) {
      logger.info("No BUY signals pending alert (enriched + not alerted).");
    } else {
      const sectorConcentration = getSectorConcentrationRows(db);
      for (const row of pending) {
        const text = formatTelegramAlert(row, sectorConcentration);
        await sendAndMark(text, () => {
          markSignalAlerted(db, row.id);
        });
        logger.info(`Alert sent for ${row.ticker} (${row.id})`);
      }
    }

    const asOf = resolvePulseAsOfDate(db);
    if (asOf === null) {
      logger.warn("Watchlist bench skipped — no QQQ as-of date in daily_prices");
    } else if (config.WATCHLIST_BENCH_DEPTH > 0) {
      await sendWatchlistBenchAlerts(db, asOf);
    }
  } finally {
    db.close();
  }
}

export type ShadowDigestSender = (text: string) => Promise<{ messageId: string }>;

export const SHADOW_DIGEST_COOLDOWN_SECONDS = 60;
const SHADOW_DIGEST_ORPHAN_MS = 5 * 60 * 1000;
const SHADOW_DIGEST_MAX_ATTEMPTS = 3;

/** Definite no-send transport error (for example explicit HTTP 429). */
export class ShadowDigestHttpError extends Error {
  constructor(
    public readonly httpStatus: number,
    public readonly retryAfterSeconds: number | null,
    public readonly definiteNoSend: boolean,
  ) {
    super(`shadow_digest_http_${String(httpStatus)}`);
    this.name = "ShadowDigestHttpError";
  }
}

function shadowDigestNow(opts: { now?: () => Date } | undefined): Date {
  return (opts?.now ?? (() => new Date()))();
}

function parseRetryAfter(errorCode: string | null): number | null {
  if (errorCode === null) return null;
  const match = /^HTTP_429:(\d+)$/.exec(errorCode);
  if (match === null) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Send one shadow research digest per ET market session and mode.
 * Claims IN_FLIGHT before HTTP; definite no-send can retry up to three times.
 * Ambiguous results (timeout, lost response, 5xx, orphaned IN_FLIGHT) are never resent.
 */
export async function sendShadowDigest(
  db: CueDatabase,
  runId: number,
  send: ShadowDigestSender,
  opts?: { now?: () => Date },
): Promise<void> {
  const shadowConfig = getShadowConfig();
  if (!shadowConfig.telegramDigest) return;
  if (shadowConfig.telegramChatId === null) return;

  const run = db
    .prepare(
      `SELECT id, mode, session_date AS sessionDate, decision_at AS decisionAt
       FROM shadow_pipeline_runs WHERE id = ?`,
    )
    .get(runId) as
    | { id: number; mode: string; sessionDate: string; decisionAt: string | null }
    | undefined;
  if (run === undefined || run.decisionAt === null) return;

  const payload = extractShadowBriefing(db, run.sessionDate);
  if (payload === null) return;
  const text = formatShadowDigest(payload);
  const eventKey = `shadow-digest-v1:${run.sessionDate}:${run.mode}`;

  type Claim = { claimed: boolean; attempts: number };
  const claimTx = db.transaction((): Claim => {
    const nowIso = shadowDigestNow(opts).toISOString();
    const nowMs = shadowDigestNow(opts).getTime();
    const existing = db
      .prepare(
        `SELECT status, attempts, updated_at AS updatedAt, error_code AS errorCode
         FROM shadow_alert_deliveries
         WHERE channel = 'TELEGRAM' AND event_key = ?`,
      )
      .get(eventKey) as
      | { status: string; attempts: number; updatedAt: string; errorCode: string | null }
      | undefined;
    if (existing === undefined) {
      db.prepare(
        `INSERT INTO shadow_alert_deliveries
           (run_id, channel, event_key, status, attempts, updated_at, sent_at,
            provider_message_id, error_code)
         VALUES (?, 'TELEGRAM', ?, 'IN_FLIGHT', 1, ?, NULL, NULL, NULL)`,
      ).run(run.id, eventKey, nowIso);
      return { claimed: true, attempts: 1 };
    }
    if (existing.status === "SENT" || existing.status === "AMBIGUOUS") {
      return { claimed: false, attempts: existing.attempts };
    }
    if (existing.status === "IN_FLIGHT") {
      const updatedMs = Date.parse(existing.updatedAt);
      if (Number.isFinite(updatedMs) && nowMs - updatedMs > SHADOW_DIGEST_ORPHAN_MS) {
        db.prepare(
          `UPDATE shadow_alert_deliveries
           SET status = 'AMBIGUOUS', updated_at = ?, error_code = 'ORPHANED_IN_FLIGHT'
           WHERE channel = 'TELEGRAM' AND event_key = ? AND status = 'IN_FLIGHT'`,
        ).run(nowIso, eventKey);
      }
      return { claimed: false, attempts: existing.attempts };
    }
    // FAILED
    if (existing.attempts >= SHADOW_DIGEST_MAX_ATTEMPTS) {
      return { claimed: false, attempts: existing.attempts };
    }
    const retryAfter = parseRetryAfter(existing.errorCode);
    const cooldownMs = Math.max(SHADOW_DIGEST_COOLDOWN_SECONDS, retryAfter ?? 0) * 1000;
    const updatedMs = Date.parse(existing.updatedAt);
    if (Number.isFinite(updatedMs) && nowMs - updatedMs < cooldownMs) {
      return { claimed: false, attempts: existing.attempts };
    }
    const nextAttempts = existing.attempts + 1;
    db.prepare(
      `UPDATE shadow_alert_deliveries
       SET status = 'IN_FLIGHT', attempts = ?, updated_at = ?, error_code = NULL
       WHERE channel = 'TELEGRAM' AND event_key = ? AND status = 'FAILED'`,
    ).run(nextAttempts, nowIso, eventKey);
    return { claimed: true, attempts: nextAttempts };
  });
  const claim = claimTx();
  if (!claim.claimed) return;

  try {
    const result = await send(text);
    if (typeof result?.messageId !== "string" || result.messageId.length === 0) {
      throw new ShadowDigestHttpError(0, null, false);
    }
    const sentAt = shadowDigestNow(opts).toISOString();
    db.prepare(
      `UPDATE shadow_alert_deliveries
       SET status = 'SENT', sent_at = ?, provider_message_id = ?, error_code = NULL,
           updated_at = ?
       WHERE channel = 'TELEGRAM' AND event_key = ? AND status = 'IN_FLIGHT'`,
    ).run(sentAt, result.messageId, sentAt, eventKey);
    logger.info(`shadow_digest sent event=${eventKey} attempt=${String(claim.attempts)}`);
  } catch (error) {
    const updatedAt = shadowDigestNow(opts).toISOString();
    let status: "FAILED" | "AMBIGUOUS" = "AMBIGUOUS";
    let errorCode = "TRANSPORT_AMBIGUOUS";
    if (error instanceof ShadowDigestHttpError) {
      if (error.definiteNoSend) {
        status = "FAILED";
        if (error.httpStatus === 429) {
          errorCode =
            error.retryAfterSeconds !== null
              ? `HTTP_429:${String(Math.floor(error.retryAfterSeconds))}`
              : "HTTP_429";
        } else {
          errorCode = `HTTP_${String(error.httpStatus)}`;
        }
      } else {
        status = "AMBIGUOUS";
        errorCode =
          error.httpStatus >= 500 ? `HTTP_${String(error.httpStatus)}` : "TRANSPORT_AMBIGUOUS";
      }
    }
    db.prepare(
      `UPDATE shadow_alert_deliveries
       SET status = ?, updated_at = ?, sent_at = NULL, provider_message_id = NULL,
           error_code = ?
       WHERE channel = 'TELEGRAM' AND event_key = ? AND status = 'IN_FLIGHT'`,
    ).run(status, updatedAt, errorCode, eventKey);
    logger.warn(`shadow_digest ${status.toLowerCase()} event=${eventKey} code=${errorCode}`);
  }
}

/** Telegram transport for the shadow digest, using its own configured chat destination. */
export function createShadowTelegramSender(): ShadowDigestSender {
  return async (text: string): Promise<{ messageId: string }> => {
    const { TELEGRAM_BOT_TOKEN } = getConfig();
    const chatId = getShadowConfig().telegramChatId;
    if (chatId === null) {
      throw new ShadowDigestHttpError(0, null, true);
    }
    const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
    let res;
    try {
      res = await axios.post(
        url,
        { chat_id: chatId, text, disable_web_page_preview: true },
        {
          headers: { "content-type": "application/json" },
          timeout: 60_000,
          validateStatus: () => true,
        },
      );
    } catch {
      throw new ShadowDigestHttpError(0, null, false);
    }
    const data = res.data as {
      ok?: unknown;
      result?: { message_id?: unknown };
      parameters?: { retry_after?: unknown };
    } | null;
    if (res.status === 429) {
      const retryRaw = data?.parameters?.retry_after;
      const retryAfter =
        typeof retryRaw === "number" && Number.isFinite(retryRaw) && retryRaw >= 0
          ? retryRaw
          : null;
      throw new ShadowDigestHttpError(429, retryAfter, true);
    }
    if (res.status >= 400 && res.status < 500) {
      throw new ShadowDigestHttpError(res.status, null, true);
    }
    if (res.status < 200 || res.status >= 300) {
      throw new ShadowDigestHttpError(res.status, null, false);
    }
    const messageId = data?.result?.message_id;
    if (data?.ok !== true || (typeof messageId !== "string" && typeof messageId !== "number")) {
      throw new ShadowDigestHttpError(res.status, null, false);
    }
    return { messageId: String(messageId) };
  };
}

async function main(): Promise<void> {
  await runBriefAlertCli(process.argv);
}

if (isMain) {
  main().catch((e) => {
    logger.error(String(e));
    process.exit(1);
  });
}
