import { config as loadDotenv } from "dotenv";
import { z } from "zod";

import type { SignalThresholds } from "../enrichers/momentum-types.js";

loadDotenv();

const providerKeySchema = z.enum([
  "anthropic",
  "openai",
  "google-studio",
  "vertex",
  "mock",
  "cursor-agent",
]);

const baseEnvSchema = z.object({
  /** Massive.com REST key (https://massive.com/; rebranded from Polygon.io; same key). */
  POLYGON_API_KEY: z.string().min(1),
  ALPHA_VANTAGE_API_KEY: z.string().optional(),
  TELEGRAM_BOT_TOKEN: z.string().min(1),
  TELEGRAM_CHAT_ID: z.string().min(1),
  DB_PATH: z.string().default("./db/cue.db"),
  /** Cross-process scheduler lock (PID file). Cleared when holder is dead (`process.kill(pid, 0)`). */
  LOCK_PATH: z.string().min(1).default("./db/cue.lock"),
  CACHE_DIR: z.string().default("./data/cache"),
  UNIVERSE: z.string().default("nasdaq100"),
  MAX_POSITIONS: z.coerce.number().int().positive().default(5),
  /** Friday rebalance bench depth (ranks topN+1 … topN+depth); 0 disables WATCHLIST rows and bench alert. */
  WATCHLIST_BENCH_DEPTH: z.coerce.number().int().min(0).max(10).default(5),
  POSITION_SIZE_USD: z.coerce.number().positive().default(400),
  /** Total portfolio notional for ATR-normalized BUY alert sizing (optional). */
  PORTFOLIO_VALUE_USD: z.coerce.number().positive().optional(),
  STOP_LOSS_PCT: z.coerce.number().positive().default(5),
  MAX_HOLD_DAYS: z.coerce.number().int().positive().default(40),
  SMA_PERIOD: z.coerce.number().int().positive().default(50),
  BUY_RSI_MAX: z.coerce.number().default(60),
  BUY_VOLUME_RATIO: z.coerce.number().positive().default(1.2),
  EXIT_RSI_THRESHOLD: z.coerce.number().default(75),
  LLM_PROVIDER: providerKeySchema.default("anthropic"),
  LLM_MAX_TOKENS: z.coerce.number().int().positive().default(600),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default("claude-sonnet-4-20250514"),
  ANTHROPIC_BASE_URL: z.string().url().optional(),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default("gpt-4o-mini"),
  /** OpenAI-compatible API base (e.g. DeepSeek: https://api.deepseek.com/v1). */
  OPENAI_BASE_URL: z.string().url().default("https://api.openai.com/v1"),
  GOOGLE_AI_API_KEY: z.string().optional(),
  GOOGLE_AI_MODEL: z.string().default("gemini-2.0-flash"),
  /** GCP project for Vertex AI Gemini (`LLM_PROVIDER=vertex`). */
  VERTEX_PROJECT_ID: z.string().optional(),
  /** Vertex region (default `us-central1`). */
  VERTEX_LOCATION: z.string().default("us-central1"),
  /** Vertex publisher model id (default `gemini-2.0-flash-001`). */
  VERTEX_MODEL: z.string().default("gemini-2.0-flash-001"),
  VERTEX_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  CURSOR_API_KEY: z.string().optional(),
  CURSOR_AGENT_BIN: z.string().default("cursor-agent"),
  CURSOR_AGENT_MODEL: z.string().default("default"),
  CURSOR_AGENT_TIMEOUT_MS: z.coerce.number().int().positive().default(300_000),
  LOG_LEVEL: z
    .enum(["debug", "info", "warn", "error"])
    .default("info"),
});

/** Shadow flags accept only literal "0"/"1"; unset means false. Malformed keys disable the flag. */
export const shadowEnvSchema = z.object({
  CUE_SHADOW_ENABLED: z.enum(["0", "1"]).optional(),
  CUE_SHADOW_MACRO: z.enum(["0", "1"]).optional(),
  CUE_SHADOW_VOL_DIAGNOSTICS: z.enum(["0", "1"]).optional(),
  CUE_SHADOW_SEC: z.enum(["0", "1"]).optional(),
  CUE_SHADOW_SEC_FACTS: z.enum(["0", "1"]).optional(),
  CUE_SHADOW_FINRA: z.enum(["0", "1"]).optional(),
  CUE_SHADOW_CANDIDATES: z.enum(["0", "1"]).optional(),
  CUE_SHADOW_SECTORS: z.enum(["0", "1"]).optional(),
  CUE_SHADOW_PAPER: z.enum(["0", "1"]).optional(),
  CUE_SHADOW_INITIAL_CASH_USD: z.string().optional(),
  CUE_SHADOW_LLM: z.enum(["0", "1"]).optional(),
  CUE_SHADOW_PUBLIC_DASHBOARD: z.enum(["0", "1"]).optional(),
  CUE_SHADOW_TELEGRAM_DIGEST: z.enum(["0", "1"]).optional(),
  CUE_SHADOW_TELEGRAM_CHAT_ID: z.string().optional(),
});

export type ShadowEnv = z.infer<typeof shadowEnvSchema>;

export interface ShadowConfig {
  readonly enabled: boolean;
  readonly macro: boolean;
  readonly volDiagnostics: boolean;
  readonly sec: boolean;
  readonly secFacts: boolean;
  readonly finra: boolean;
  readonly candidates: boolean;
  readonly sectors: boolean;
  readonly paper: boolean;
  readonly initialCashUsd: number;
  readonly llm: boolean;
  readonly publicDashboard: boolean;
  readonly telegramDigest: boolean;
  readonly telegramChatId: string | null;
  readonly malformedKeys: readonly string[];
}

/** Parse only shadow env keys. Never throws and never calls getConfig(). */
export function getShadowConfig(env: NodeJS.ProcessEnv = process.env): ShadowConfig {
  const malformedKeys: string[] = [];
  const readFlag = (key: keyof ShadowEnv): boolean => {
    const raw = env[key];
    if (raw === undefined || raw === "") {
      return false;
    }
    if (raw === "1") {
      return true;
    }
    if (raw === "0") {
      return false;
    }
    malformedKeys.push(key);
    return false;
  };
  const enabled = readFlag("CUE_SHADOW_ENABLED");
  const macro = readFlag("CUE_SHADOW_MACRO");
  const volDiagnostics = readFlag("CUE_SHADOW_VOL_DIAGNOSTICS");
  const sec = readFlag("CUE_SHADOW_SEC");
  const secFacts = readFlag("CUE_SHADOW_SEC_FACTS");
  const finra = readFlag("CUE_SHADOW_FINRA");
  const candidates = readFlag("CUE_SHADOW_CANDIDATES");
  const sectors = readFlag("CUE_SHADOW_SECTORS");
  const paper = readFlag("CUE_SHADOW_PAPER");
  const llm = readFlag("CUE_SHADOW_LLM");
  const publicDashboard = readFlag("CUE_SHADOW_PUBLIC_DASHBOARD");
  const telegramDigest = readFlag("CUE_SHADOW_TELEGRAM_DIGEST");
  const rawChatId = env.CUE_SHADOW_TELEGRAM_CHAT_ID?.trim() ?? "";
  const telegramChatId = rawChatId.length > 0 ? rawChatId : null;
  let initialCashUsd = 25_000;
  const rawCash = env.CUE_SHADOW_INITIAL_CASH_USD;
  if (rawCash !== undefined && rawCash !== "") {
    const parsed = Number(rawCash);
    const cents = Math.round(parsed * 100);
    if (
      Number.isFinite(parsed) &&
      cents > 0 &&
      cents <= 10_000_000_000 &&
      Math.abs(parsed * 100 - cents) < 1e-6
    ) {
      initialCashUsd = cents / 100;
    } else {
      malformedKeys.push("CUE_SHADOW_INITIAL_CASH_USD");
    }
  }
  return {
    enabled,
    macro,
    volDiagnostics,
    sec,
    secFacts,
    finra,
    candidates,
    sectors,
    paper,
    initialCashUsd,
    llm,
    publicDashboard,
    telegramDigest,
    telegramChatId,
    malformedKeys,
  };
}

export type LlmProviderKey = z.infer<typeof providerKeySchema>;

export type AppConfig = z.infer<typeof baseEnvSchema> & SignalThresholds;

let cached: AppConfig | undefined;

export function getConfig(): AppConfig {
  if (cached) {
    return cached;
  }
  const parsed = baseEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const msg = parsed.error.flatten().fieldErrors;
    throw new Error(`Invalid environment: ${JSON.stringify(msg)}`);
  }
  const d = parsed.data;
  const provider = d.LLM_PROVIDER;
  if (provider === "anthropic" && (!d.ANTHROPIC_API_KEY || d.ANTHROPIC_API_KEY.length === 0)) {
    throw new Error("Invalid environment: ANTHROPIC_API_KEY is required when LLM_PROVIDER=anthropic");
  }
  if (provider === "openai" && (!d.OPENAI_API_KEY || d.OPENAI_API_KEY.length === 0)) {
    throw new Error("Invalid environment: OPENAI_API_KEY is required when LLM_PROVIDER=openai");
  }
  if (provider === "google-studio" && (!d.GOOGLE_AI_API_KEY || d.GOOGLE_AI_API_KEY.length === 0)) {
    throw new Error(
      "Invalid environment: GOOGLE_AI_API_KEY is required when LLM_PROVIDER=google-studio",
    );
  }
  if (provider === "vertex" && (!d.VERTEX_PROJECT_ID || d.VERTEX_PROJECT_ID.length === 0)) {
    throw new Error("Invalid environment: VERTEX_PROJECT_ID is required when LLM_PROVIDER=vertex");
  }
  cached = {
    ...d,
    smaPeriod: d.SMA_PERIOD,
    buyRsiMax: d.BUY_RSI_MAX,
    buyVolumeRatio: d.BUY_VOLUME_RATIO,
    exitRsiThreshold: d.EXIT_RSI_THRESHOLD,
    stopLossPct: d.STOP_LOSS_PCT,
    maxHoldDays: d.MAX_HOLD_DAYS,
  };
  return cached;
}

export function resetConfigCache(): void {
  cached = undefined;
}
