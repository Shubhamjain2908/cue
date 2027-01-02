/**
 * Shadow workflow for Phase 2 PR 10 + 11.
 * Stages: capture -> macro -> seal -> regime. Default off; legacy paths unchanged.
 */
import { randomUUID } from "node:crypto";
import { execSync } from "node:child_process";

import { z } from "zod";

import { computeRegime, persistRegime } from "../analysers/regime.js";
import { scoreShadowOutcomes } from "../analysers/signal-outcomes.js";
import { buildCandidates } from "../strategies/candidates.js";
import { generateShadowTheses } from "../llm/shadow-thesis.js";
import { reviewShadowPortfolio } from "./portfolio-review.js";
import {
  createShadowTelegramSender,
  sendShadowDigest,
  type ShadowDigestSender,
} from "../briefing/telegram-dispatcher.js";
import {
  allocateShadowBook,
  DEFAULT_SHADOW_BOOK_KEY,
  settleAndMarkShadowBook,
} from "../strategies/paper-lifecycle.js";
import { cueLogger } from "../cli/cue-logger.js";
import { formatEtYmd } from "../config/cue-timezone.js";
import { getConfig, getShadowConfig } from "../config/index.js";
import { getPipelineState } from "../db/queries.js";
import {
  canonicalJson,
  captureRunBars,
  getRunContextByKey,
  isUtcTimestamp,
  sealRun,
  type RunContext,
  type RunMode,
} from "../db/shadow-queries.js";
import type { CueDatabase } from "../db/provider.js";
import {
  isoCalendarDaysBetween,
  isValidIsoDate,
} from "../shared/date-utils.js";
import { collectUsMacro } from "../ingestors/us-macro.js";
import { collectSecEvents } from "../ingestors/sec-events.js";
import { collectFinra } from "../ingestors/finra-short-volume.js";
import { defaultFeedDeps, type FeedDeps } from "../ingestors/shadow-http.js";
import {
  ensureCheckedInUniverseSnapshot,
  resolveUniverseSnapshot,
  SECTOR_ETFS,
} from "../universe/snapshots.js";

export type StageStatus = "OK" | "NOOP" | "STALE" | "DEGRADED" | "SKIPPED" | "FAILED";

export interface StageResult {
  status: StageStatus;
  reason?: string;
  details?: Record<string, unknown>;
}

export const SHADOW_STAGES = [
  "capture",
  "macro",
  "sec",
  "finra",
  "seal",
  "paper-mark",
  "regime",
  "candidates",
  "paper-allocate",
  "theses",
  "review",
  "outcomes",
  "publish",
] as const;
export type ShadowStage = (typeof SHADOW_STAGES)[number];

export const SHADOW_CONTRACT_VERSION = "shadow-v1";

const RECEIPT_KEY = "shadow:ingest_receipt";
const RECEIPT_MAX_AGE_MS = 15 * 60 * 1000;

const IngestReceiptSchema = z
  .object({
    invocationId: z.string().min(1),
    sessionDate: z.string().refine(isValidIsoDate, "invalid sessionDate"),
    completedAt: z.string().refine(isUtcTimestamp, "invalid completedAt"),
    source: z.enum(["FETCHED", "CURRENT"]),
    fallback: z.boolean(),
    legacyStale: z.boolean(),
  })
  .strict();

type IngestReceipt = z.infer<typeof IngestReceiptSchema>;

function readIngestReceipt(db: CueDatabase): IngestReceipt | null {
  const raw = getPipelineState(db, RECEIPT_KEY);
  if (raw === null) {
    return null;
  }
  try {
    const parsed = IngestReceiptSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function resolveGitSha(): string {
  const fromEnv = process.env.CUE_GIT_SHA;
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return fromEnv;
  }
  try {
    return execSync("git rev-parse HEAD", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || "unknown";
  } catch {
    return "unknown";
  }
}

function latestQqqDate(db: CueDatabase): string | null {
  const row = db
    .prepare(`SELECT MAX(date) AS d FROM daily_prices WHERE ticker = 'QQQ'`)
    .get() as { d: string | null };
  return row.d;
}

function hasUsableQqqBar(db: CueDatabase, date: string): boolean {
  const row = db
    .prepare(
      `SELECT open, high, low, close, volume FROM daily_prices
       WHERE ticker = 'QQQ' AND date = ?`,
    )
    .get(date) as
    | { open: number; high: number; low: number; close: number; volume: number | null }
    | undefined;
  if (row === undefined) {
    return false;
  }
  return (
    Number.isFinite(row.open) && row.open > 0 &&
    Number.isFinite(row.high) && row.high > 0 &&
    Number.isFinite(row.low) && row.low > 0 &&
    Number.isFinite(row.close) && row.close > 0 &&
    row.volume !== null &&
    Number.isFinite(row.volume) &&
    row.volume >= 0 &&
    row.low <= Math.min(row.open, row.close) &&
    row.high >= Math.max(row.open, row.close)
  );
}

function computeEntryEligible(input: {
  receipt: IngestReceipt | null;
  invocationId: string;
  latestQqq: string;
  now: Date;
  mode: RunMode;
  through: string | undefined;
}): boolean {
  const { receipt, invocationId, latestQqq, now, mode, through } = input;
  if (through !== undefined) {
    const throughIndex = SHADOW_STAGES.indexOf(through as ShadowStage);
    const sealIndex = SHADOW_STAGES.indexOf("seal");
    if (throughIndex >= 0 && throughIndex < sealIndex) {
      return false;
    }
  }
  if (receipt === null) {
    return false;
  }
  if (receipt.invocationId !== invocationId) {
    return false;
  }
  if (receipt.sessionDate !== latestQqq) {
    return false;
  }
  if (receipt.legacyStale) {
    return false;
  }
  const completedMs = Date.parse(receipt.completedAt);
  if (!Number.isFinite(completedMs)) {
    return false;
  }
  const ageMs = now.getTime() - completedMs;
  if (ageMs < 0 || ageMs > RECEIPT_MAX_AGE_MS) {
    return false;
  }
  const todayEt = formatEtYmd(now);
  const sessionAge = isoCalendarDaysBetween(receipt.sessionDate, todayEt);
  const maxAge = mode === "stop" ? 1 : 2;
  if (sessionAge < 0 || sessionAge > maxAge) {
    return false;
  }
  return true;
}

function parseThrough(through: string | undefined): number {
  if (through === undefined) {
    return SHADOW_STAGES.length - 1;
  }
  const idx = SHADOW_STAGES.indexOf(through as ShadowStage);
  if (idx === -1) {
    throw new Error(
      `shadow:run: invalid --through ${JSON.stringify(through)} (expected one of ${SHADOW_STAGES.join(", ")})`,
    );
  }
  return idx;
}

function startStage(
  db: CueDatabase,
  runId: number,
  stage: ShadowStage,
  startedAt: string,
): number {
  const row = db
    .prepare(
      `SELECT COALESCE(MAX(attempt), 0) AS n FROM shadow_stage_attempts
       WHERE run_id = ? AND stage = ?`,
    )
    .get(runId, stage) as { n: number };
  const attempt = row.n + 1;
  db.prepare(
    `INSERT INTO shadow_stage_attempts
       (run_id, stage, attempt, status, started_at, finished_at, reason, details_json)
     VALUES (?, ?, ?, 'RUNNING', ?, NULL, NULL, '{}')`,
  ).run(runId, stage, attempt, startedAt);
  return attempt;
}

function finishStage(
  db: CueDatabase,
  runId: number,
  stage: ShadowStage,
  attempt: number,
  status: StageStatus,
  finishedAt: string,
  reason: string | undefined,
  details: Record<string, unknown>,
): void {
  db.prepare(
    `UPDATE shadow_stage_attempts
     SET status = ?, finished_at = ?, reason = ?, details_json = ?
     WHERE run_id = ? AND stage = ? AND attempt = ?`,
  ).run(
    status,
    finishedAt,
    reason ?? null,
    canonicalJson(details),
    runId,
    stage,
    attempt,
  );
}

async function executeStage<
  T extends { status: StageStatus; reason?: string; details?: Record<string, unknown> },
>(
  db: CueDatabase,
  runId: number,
  stage: ShadowStage,
  now: () => Date,
  fn: () => Promise<T> | T,
): Promise<T | StageResult> {
  const attempt = startStage(db, runId, stage, now().toISOString());
  try {
    const result = await fn();
    finishStage(
      db,
      runId,
      stage,
      attempt,
      result.status,
      now().toISOString(),
      result.reason,
      result.details ?? {},
    );
    return result;
  } catch {
    finishStage(db, runId, stage, attempt, "FAILED", now().toISOString(), "STAGE_ERROR", {});
    return { status: "FAILED", reason: "STAGE_ERROR" };
  }
}

function recordSkippedStage(
  db: CueDatabase,
  runId: number,
  stage: ShadowStage,
  now: () => Date,
  reason: string,
): void {
  const startedAt = now().toISOString();
  const attempt = startStage(db, runId, stage, startedAt);
  finishStage(db, runId, stage, attempt, "SKIPPED", now().toISOString(), reason, {});
}

function markInterruptedAttempts(db: CueDatabase, runId: number, nowIso: string): void {
  db.prepare(
    `UPDATE shadow_stage_attempts
     SET status = 'FAILED', finished_at = ?, reason = 'INTERRUPTED', details_json = '{}'
     WHERE run_id = ? AND status = 'RUNNING'`,
  ).run(nowIso, runId);
}

function captureStage(
  db: CueDatabase,
  run: RunContext,
  nowIso: string,
): StageResult {
  const universeKey = process.env.UNIVERSE ?? "nasdaq100";
  let snapshot = resolveUniverseSnapshot(db, universeKey, run.sessionDate, nowIso);
  if (snapshot === null) {
    const seeded = ensureCheckedInUniverseSnapshot(db, universeKey, nowIso);
    if (seeded !== null) {
      snapshot = resolveUniverseSnapshot(db, universeKey, run.sessionDate, nowIso);
    }
  }
  if (snapshot === null) {
    return { status: "FAILED", reason: "NO_UNIVERSE_SNAPSHOT" };
  }
  db.prepare(
    `UPDATE shadow_pipeline_runs SET universe_snapshot_id = ? WHERE id = ?`,
  ).run(snapshot.id, run.id);
  const tickers = [...snapshot.members.map((m) => m.ticker), "QQQ", ...SECTOR_ETFS];
  captureRunBars(db, { ...run, universeSnapshotId: snapshot.id }, tickers);
  return {
    status: "OK",
    details: {
      universeSnapshotId: snapshot.id,
      memberCount: snapshot.members.length,
      tickerCount: new Set(tickers.map((t) => t.toUpperCase())).size,
    },
  };
}

export interface RunShadowWorkflowOptions {
  mode: RunMode;
  invocationId?: string;
  resumeKey?: string;
  through?: string;
  now: () => Date;
  feedDeps?: FeedDeps;
  /** Test seam for the shadow digest transport. */
  shadowDigestSender?: ShadowDigestSender;
}

/**
 * Run shadow stages and return 0 on success/disabled, 1 when any stage failed.
 * Optional stage failures never change legacy criticality.
 */
export async function runShadowWorkflow(
  db: CueDatabase,
  opts: RunShadowWorkflowOptions,
): Promise<number> {
  const now = opts.now;
  const shadowConfig = getShadowConfig();
  if (shadowConfig.malformedKeys.length > 0) {
    cueLogger.warn(
      `shadow_config_invalid keys=${shadowConfig.malformedKeys.join(",")}`,
    );
  }
  if (!shadowConfig.enabled) {
    cueLogger.info("shadow_run DISABLED");
    return 0;
  }
  if (opts.mode !== "rebalance" && opts.mode !== "stop") {
    throw new Error(`shadow:run: invalid mode ${JSON.stringify(opts.mode)}`);
  }
  const maxStageIndex = parseThrough(opts.through);

  const envInvocationId = process.env.CUE_SHADOW_INVOCATION_ID;
  const runKey =
    opts.resumeKey ??
    opts.invocationId ??
    (envInvocationId !== undefined && envInvocationId.length > 0 ? envInvocationId : undefined) ??
    randomUUID();

  let run = getRunContextByKey(db, runKey);
  if (run !== null) {
    if (run.mode !== opts.mode) {
      throw new Error(`shadow:run: run key ${runKey} mode mismatch`);
    }
    markInterruptedAttempts(db, run.id, now().toISOString());
  } else {
    if (opts.resumeKey !== undefined) {
      throw new Error(`shadow:run: resume key not found: ${runKey}`);
    }
    const latestQqq = latestQqqDate(db);
    if (latestQqq === null || !hasUsableQqqBar(db, latestQqq)) {
      cueLogger.info("shadow_capture SKIPPED no_exact_qqq");
      return 0;
    }
    const receipt = readIngestReceipt(db);
    const invocationId =
      opts.invocationId ??
      (envInvocationId !== undefined && envInvocationId.length > 0 ? envInvocationId : runKey);
    const entryEligible = computeEntryEligible({
      receipt,
      invocationId,
      latestQqq,
      now: now(),
      mode: opts.mode,
      through: opts.through,
    });
    const startedAt = now().toISOString();
    const notes = {
      receipt,
      through: opts.through ?? null,
    };
    db.prepare(
      `INSERT INTO shadow_pipeline_runs (
         run_key, mode, session_date, started_at, decision_at,
         universe_snapshot_id, git_sha, contract_version, entry_eligible,
         input_hash, notes_json
       ) VALUES (
         @runKey, @mode, @sessionDate, @startedAt, NULL,
         NULL, @gitSha, @contractVersion, @entryEligible,
         NULL, @notesJson
       )`,
    ).run({
      runKey,
      mode: opts.mode,
      sessionDate: latestQqq,
      startedAt,
      gitSha: resolveGitSha(),
      contractVersion: SHADOW_CONTRACT_VERSION,
      entryEligible: entryEligible ? 1 : 0,
      notesJson: canonicalJson(notes),
    });
    run = getRunContextByKey(db, runKey);
    if (run === null) {
      throw new Error("shadow:run: failed to create run");
    }
  }

  const captureIndex = SHADOW_STAGES.indexOf("capture");
  const sealIndex = SHADOW_STAGES.indexOf("seal");
  const paperMarkIndex = SHADOW_STAGES.indexOf("paper-mark");
  const regimeIndex = SHADOW_STAGES.indexOf("regime");
  const candidatesIndex = SHADOW_STAGES.indexOf("candidates");
  const paperAllocateIndex = SHADOW_STAGES.indexOf("paper-allocate");
  const thesesIndex = SHADOW_STAGES.indexOf("theses");
  const reviewIndex = SHADOW_STAGES.indexOf("review");
  const outcomesIndex = SHADOW_STAGES.indexOf("outcomes");
  const publishIndex = SHADOW_STAGES.indexOf("publish");
  const deps = opts.feedDeps ?? defaultFeedDeps();

  const sealedAtStart = run.decisionAt !== null;
  let captureOk = sealedAtStart;
  let sealOk = sealedAtStart;
  let failed = false;

  if (!sealedAtStart) {
    if (maxStageIndex >= captureIndex) {
      const result = await executeStage(db, run.id, "capture", now, () =>
        captureStage(db, run!, now().toISOString()),
      );
      captureOk = result.status === "OK" || result.status === "NOOP";
      if (result.status === "FAILED") {
        failed = true;
      }
      // Reload so collectors see the universe snapshot id written by capture.
      const refreshed = getRunContextByKey(db, run!.runKey);
      if (refreshed !== null) {
        run = refreshed;
      }
    }
    const collectors: Array<{
      stage: ShadowStage;
      enabled: boolean;
      run: () => Promise<StageResult>;
    }> = [
      {
        stage: "macro",
        enabled: shadowConfig.macro,
        run: () => collectUsMacro(db, run!, deps),
      },
      {
        stage: "sec",
        enabled: shadowConfig.sec,
        run: () => collectSecEvents(db, run!, deps),
      },
      {
        stage: "finra",
        enabled: shadowConfig.finra,
        run: () => collectFinra(db, run!, deps),
      },
    ];
    for (const collector of collectors) {
      const stageIndex = SHADOW_STAGES.indexOf(collector.stage);
      if (maxStageIndex < stageIndex) {
        continue;
      }
      if (!captureOk) {
        recordSkippedStage(db, run.id, collector.stage, now, "CAPTURE_NOT_OK");
      } else if (!collector.enabled) {
        recordSkippedStage(db, run.id, collector.stage, now, "DISABLED");
      } else {
        const result = await executeStage(db, run.id, collector.stage, now, collector.run);
        if (result.status === "FAILED") {
          failed = true;
        }
      }
    }
    if (maxStageIndex >= sealIndex) {
      if (!captureOk) {
        recordSkippedStage(db, run.id, "seal", now, "CAPTURE_NOT_OK");
        sealOk = false;
      } else {
        const result = await executeStage(db, run.id, "seal", now, () => {
          const cutoff = now().toISOString();
          const sealed = sealRun(db, run!.id, cutoff);
          return {
            status: "OK" as StageStatus,
            details: { decisionAt: sealed.decisionAt, inputHashPresent: sealed.decisionAt !== null },
          };
        });
        sealOk = result.status === "OK";
        if (!sealOk) {
          failed = true;
        }
      }
    }
  }

  if (maxStageIndex >= paperMarkIndex) {
    if (!sealOk) {
      recordSkippedStage(db, run.id, "paper-mark", now, "SEAL_NOT_OK");
    } else if (!shadowConfig.paper) {
      recordSkippedStage(db, run.id, "paper-mark", now, "DISABLED");
    } else {
      const latestRun = getRunContextByKey(db, run.runKey);
      if (latestRun !== null) {
        const result = await executeStage(db, run.id, "paper-mark", now, () =>
          settleAndMarkShadowBook(db, latestRun, DEFAULT_SHADOW_BOOK_KEY),
        );
        if (result.status === "FAILED") {
          failed = true;
        }
      }
    }
  }

  let candidatesOk = false;
  if (maxStageIndex >= regimeIndex) {
    if (!sealOk) {
      recordSkippedStage(db, run.id, "regime", now, "SEAL_NOT_OK");
    } else {
      const latestRun = getRunContextByKey(db, run.runKey);
      if (latestRun !== null) {
        const result = await executeStage(db, run.id, "regime", now, () => {
          const computed = computeRegime(db, latestRun);
          persistRegime(db, latestRun.id, computed);
          return {
            status: "OK" as StageStatus,
            details: {
              state: computed.state,
              score: computed.score,
              breadthCoverage: computed.breadthCoverage,
              reasons: computed.reasons,
            },
          };
        });
        if (result.status === "FAILED") {
          failed = true;
        }
      }
    }
  }

  if (maxStageIndex >= candidatesIndex) {
    if (!sealOk) {
      recordSkippedStage(db, run.id, "candidates", now, "SEAL_NOT_OK");
    } else if (!shadowConfig.candidates) {
      recordSkippedStage(db, run.id, "candidates", now, "DISABLED");
    } else {
      const latestRun = getRunContextByKey(db, run.runKey);
      if (latestRun !== null) {
        if (latestRun.universeSnapshotId === null) {
          recordSkippedStage(db, run.id, "candidates", now, "NO_UNIVERSE_SNAPSHOT");
        } else {
          const result = await executeStage(db, run.id, "candidates", now, () => {
            const count = buildCandidates(db, latestRun);
            return {
              status: "OK" as StageStatus,
              details: { candidates: count },
            };
          });
          if (result.status === "OK") {
            candidatesOk = true;
          }
          if (result.status === "FAILED") {
            failed = true;
          }
        }
      }
    }
  }

  if (maxStageIndex >= paperAllocateIndex) {
    if (!sealOk) {
      recordSkippedStage(db, run.id, "paper-allocate", now, "SEAL_NOT_OK");
    } else if (!shadowConfig.paper) {
      recordSkippedStage(db, run.id, "paper-allocate", now, "DISABLED");
    } else if (!candidatesOk) {
      recordSkippedStage(db, run.id, "paper-allocate", now, "CANDIDATES_NOT_OK");
    } else {
      const latestRun = getRunContextByKey(db, run.runKey);
      if (latestRun !== null) {
        const result = await executeStage(db, run.id, "paper-allocate", now, () =>
          allocateShadowBook(db, latestRun, DEFAULT_SHADOW_BOOK_KEY),
        );
        if (result.status === "FAILED") {
          failed = true;
        }
      }
    }
  }

  if (maxStageIndex >= thesesIndex) {
    if (!sealOk) {
      recordSkippedStage(db, run.id, "theses", now, "SEAL_NOT_OK");
    } else if (!shadowConfig.llm) {
      recordSkippedStage(db, run.id, "theses", now, "DISABLED");
    } else if (!candidatesOk) {
      recordSkippedStage(db, run.id, "theses", now, "CANDIDATES_NOT_OK");
    } else {
      const latestRun = getRunContextByKey(db, run.runKey);
      if (latestRun !== null) {
        const result = await executeStage(db, run.id, "theses", now, () =>
          generateShadowTheses(db, latestRun),
        );
        if (result.status === "FAILED") {
          failed = true;
        }
      }
    }
  }

  if (maxStageIndex >= reviewIndex) {
    if (!sealOk) {
      recordSkippedStage(db, run.id, "review", now, "SEAL_NOT_OK");
    } else if (!shadowConfig.paper) {
      recordSkippedStage(db, run.id, "review", now, "DISABLED");
    } else {
      const latestRun = getRunContextByKey(db, run.runKey);
      if (latestRun !== null) {
        const result = await executeStage(db, run.id, "review", now, () =>
          reviewShadowPortfolio(db, latestRun, DEFAULT_SHADOW_BOOK_KEY),
        );
        if (result.status === "FAILED") {
          failed = true;
        }
      }
    }
  }

  if (maxStageIndex >= outcomesIndex) {
    if (!sealOk) {
      recordSkippedStage(db, run.id, "outcomes", now, "SEAL_NOT_OK");
    } else if (!shadowConfig.paper) {
      recordSkippedStage(db, run.id, "outcomes", now, "DISABLED");
    } else {
      const latestRun = getRunContextByKey(db, run.runKey);
      if (latestRun !== null) {
        const result = await executeStage(db, run.id, "outcomes", now, () =>
          scoreShadowOutcomes(db, latestRun, DEFAULT_SHADOW_BOOK_KEY),
        );
        if (result.status === "FAILED") {
          failed = true;
        }
      }
    }
  }

  if (maxStageIndex >= publishIndex) {
    if (!sealOk) {
      recordSkippedStage(db, run.id, "publish", now, "SEAL_NOT_OK");
    } else if (!shadowConfig.publicDashboard && !shadowConfig.telegramDigest) {
      recordSkippedStage(db, run.id, "publish", now, "DISABLED");
    } else {
      const latestRun = getRunContextByKey(db, run.runKey);
      if (latestRun !== null) {
        const result = await executeStage(db, run.id, "publish", now, async () => {
          let dashboardOk: boolean | null = null;
          let digestOk: boolean | null = null;
          let digestReason: string | null = null;
          if (shadowConfig.publicDashboard) {
            try {
              const { runBriefDashboardCli } = await import("../briefing/dashboard.js");
              runBriefDashboardCli();
              dashboardOk = true;
            } catch {
              dashboardOk = false;
            }
          }
          if (shadowConfig.telegramDigest) {
            if (shadowConfig.telegramChatId === null) {
              digestOk = false;
              digestReason = "MISSING_CHAT_ID";
            } else {
              try {
                const sender = opts.shadowDigestSender ?? createShadowTelegramSender();
                await sendShadowDigest(db, latestRun.id, sender, { now });
                digestOk = true;
              } catch {
                digestOk = false;
              }
            }
          }
          const anyFailure = dashboardOk === false || digestOk === false;
          return {
            status: anyFailure ? ("DEGRADED" as StageStatus) : ("OK" as StageStatus),
            reason: digestReason ?? (anyFailure ? "PUBLISH_PARTIAL_FAILURE" : undefined),
            details: { dashboardOk, digestOk, digestReason },
          };
        });
        if (result.status === "FAILED") {
          failed = true;
        }
      }
    }
  }

  return failed ? 1 : 0;
}

export async function runShadowCli(opts: {
  mode: RunMode;
  resume?: string;
  through?: string;
}): Promise<void> {
  const shadowConfig = getShadowConfig();
  if (shadowConfig.malformedKeys.length > 0) {
    cueLogger.warn(`shadow_config_invalid keys=${shadowConfig.malformedKeys.join(",")}`);
  }
  if (!shadowConfig.enabled) {
    cueLogger.info("shadow_run DISABLED");
    return;
  }
  if (opts.mode !== "rebalance" && opts.mode !== "stop") {
    throw new Error(`shadow:run: invalid --mode ${JSON.stringify(opts.mode)}`);
  }
  const config = getConfig();
  const { openCueDb } = await import("../db/provider.js");
  const db = openCueDb(config.DB_PATH);
  try {
    const code = await runShadowWorkflow(db, {
      mode: opts.mode,
      resumeKey: opts.resume,
      through: opts.through,
      now: () => new Date(),
      feedDeps: defaultFeedDeps(),
    });
    if (code !== 0) {
      process.exitCode = 1;
    }
  } finally {
    db.close();
  }
}
