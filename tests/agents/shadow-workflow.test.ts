import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runShadowWorkflow } from "../../src/agents/shadow-workflow.js";
import { insertDailyPrices, setPipelineState } from "../../src/db/queries.js";
import { listRunEvidence, getRunContextByKey } from "../../src/db/shadow-queries.js";
import { initSchema } from "../../src/db/schema.js";
import type { FeedDeps } from "../../src/ingestors/shadow-http.js";
import { addCalendarDays } from "../../src/shared/date-utils.js";

vi.mock("../../src/briefing/dashboard.js", () => ({
  runBriefDashboardCli: vi.fn(() => {
    throw new Error("dashboard refresh failed");
  }),
}));

const savedEnv = { ...process.env };

type SqliteConnection = InstanceType<typeof Database>;

function openDb(): SqliteConnection {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  return db;
}

function seedQqq(db: SqliteConnection, sessionDate = "2026-06-18", bars = 1): void {
  const rows = [];
  for (let i = bars - 1; i >= 0; i--) {
    rows.push({
      date: addCalendarDays(sessionDate, -i),
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 1_000_000,
    });
  }
  insertDailyPrices(db, "QQQ", rows);
}

function setReceipt(
  db: SqliteConnection,
  overrides: Partial<{
    invocationId: string;
    sessionDate: string;
    completedAt: string;
    source: "FETCHED" | "CURRENT";
    fallback: boolean;
    legacyStale: boolean;
  }> = {},
): void {
  setPipelineState(
    db,
    "shadow:ingest_receipt",
    JSON.stringify({
      invocationId: "inv-1",
      sessionDate: "2026-06-18",
      completedAt: "2026-06-18T20:00:00.000Z",
      source: "FETCHED",
      fallback: false,
      legacyStale: false,
      ...overrides,
    }),
  );
}

const NOW = () => new Date("2026-06-18T20:05:00.000Z");

beforeEach(() => {
  Object.assign(process.env, savedEnv);
  process.env.POLYGON_API_KEY = "p";
  process.env.TELEGRAM_BOT_TOKEN = "t";
  process.env.TELEGRAM_CHAT_ID = "c";
  process.env.LLM_PROVIDER = "mock";
  delete process.env.UNIVERSE;
  delete process.env.CUE_SHADOW_ENABLED;
  delete process.env.CUE_SHADOW_MACRO;
  delete process.env.CUE_SHADOW_VOL_DIAGNOSTICS;
  delete process.env.CUE_SHADOW_SEC;
  delete process.env.CUE_SHADOW_SEC_FACTS;
  delete process.env.CUE_SHADOW_FINRA;
  delete process.env.CUE_SHADOW_CANDIDATES;
  delete process.env.CUE_SHADOW_SECTORS;
  delete process.env.CUE_SHADOW_PAPER;
  delete process.env.CUE_SHADOW_INITIAL_CASH_USD;
  delete process.env.CUE_SHADOW_LLM;
  delete process.env.CUE_SHADOW_PUBLIC_DASHBOARD;
  delete process.env.CUE_SHADOW_TELEGRAM_DIGEST;
  delete process.env.CUE_SHADOW_TELEGRAM_CHAT_ID;
  delete process.env.CUE_SEC_USER_AGENT;
  delete process.env.CUE_SHADOW_INVOCATION_ID;
});

afterEach(() => {
  Object.assign(process.env, savedEnv);
});

function stageRows(db: SqliteConnection, runId: number): Array<{ stage: string; attempt: number; status: string; reason: string | null }> {
  return db
    .prepare(
      `SELECT stage, attempt, status, reason FROM shadow_stage_attempts
       WHERE run_id = ? ORDER BY rowid ASC`,
    )
    .all(runId) as Array<{ stage: string; attempt: number; status: string; reason: string | null }>;
}

describe("runShadowWorkflow", () => {
  it("logs DISABLED and writes nothing when the shadow flag is off", async () => {
    const db = openDb();
    seedQqq(db);
    const code = await runShadowWorkflow(db, { mode: "rebalance", invocationId: "inv-1", now: NOW });
    expect(code).toBe(0);
    expect(db.prepare(`SELECT COUNT(*) AS c FROM shadow_pipeline_runs`).get()).toEqual({ c: 0 });
    db.close();
  });

  it("creates an eligible run from a matching fresh receipt and seals inputs", async () => {
    process.env.CUE_SHADOW_ENABLED = "1";
    const db = openDb();
    seedQqq(db);
    setReceipt(db);

    const code = await runShadowWorkflow(db, {
      mode: "rebalance",
      invocationId: "inv-1",
      now: NOW,
    });
    expect(code).toBe(0);

    const run = getRunContextByKey(db, "inv-1");
    expect(run).not.toBeNull();
    expect(run?.entryEligible).toBe(true);
    expect(run?.decisionAt).toBe("2026-06-18T20:05:00.000Z");
    const row = db
      .prepare(`SELECT entry_eligible, input_hash, universe_snapshot_id FROM shadow_pipeline_runs WHERE id = ?`)
      .get(run!.id) as { entry_eligible: number; input_hash: string; universe_snapshot_id: number };
    expect(row.entry_eligible).toBe(1);
    expect(row.input_hash).toHaveLength(64);
    expect(row.universe_snapshot_id).toBeGreaterThan(0);

    const stages = stageRows(db, run!.id);
    expect(stages.map((s) => [s.stage, s.status, s.reason])).toEqual([
      ["capture", "OK", null],
      ["macro", "SKIPPED", "DISABLED"],
      ["sec", "SKIPPED", "DISABLED"],
      ["finra", "SKIPPED", "DISABLED"],
      ["seal", "OK", null],
      ["paper-mark", "SKIPPED", "DISABLED"],
      ["regime", "OK", null],
      ["candidates", "SKIPPED", "DISABLED"],
      ["paper-allocate", "SKIPPED", "DISABLED"],
      ["theses", "SKIPPED", "DISABLED"],
      ["review", "SKIPPED", "DISABLED"],
      ["outcomes", "SKIPPED", "DISABLED"],
      ["publish", "SKIPPED", "DISABLED"],
    ]);
    const regime = db
      .prepare(`SELECT state, score, breadth_coverage FROM shadow_regime_daily WHERE run_id = ?`)
      .get(run!.id) as { state: string; score: number | null; breadth_coverage: number };
    expect(regime.state).toBe("UNKNOWN");
    expect(regime.score).toBeNull();
    const bars = db
      .prepare(`SELECT COUNT(*) AS c FROM shadow_run_bars WHERE run_id = ? AND ticker = 'QQQ'`)
      .get(run!.id) as { c: number };
    expect(bars.c).toBe(1);
    db.close();
  });

  it("sets entry_eligible false for a manual run without a receipt", async () => {
    process.env.CUE_SHADOW_ENABLED = "1";
    const db = openDb();
    seedQqq(db);
    const code = await runShadowWorkflow(db, {
      mode: "rebalance",
      invocationId: "manual-1",
      now: NOW,
    });
    expect(code).toBe(0);
    const run = getRunContextByKey(db, "manual-1");
    expect(run?.entryEligible).toBe(false);
    expect(run?.decisionAt).not.toBeNull();
    db.close();
  });

  it("rejects stale and malformed receipts for entry eligibility", async () => {
    process.env.CUE_SHADOW_ENABLED = "1";
    const db = openDb();
    seedQqq(db);
    setReceipt(db, { legacyStale: true });
    await runShadowWorkflow(db, { mode: "rebalance", invocationId: "inv-1", now: NOW });
    expect(getRunContextByKey(db, "inv-1")?.entryEligible).toBe(false);

    setPipelineState(db, "shadow:ingest_receipt", "{not-json");
    await runShadowWorkflow(db, { mode: "rebalance", invocationId: "inv-2", now: NOW });
    const run2 = getRunContextByKey(db, "inv-2");
    expect(run2?.entryEligible).toBe(false);
    expect(run2?.decisionAt).not.toBeNull();
    db.close();
  });

  it("allows a fresh prior session on a weekend within mode age limits", async () => {
    process.env.CUE_SHADOW_ENABLED = "1";
    const db = openDb();
    seedQqq(db, "2026-06-19");
    const sundayNow = () => new Date("2026-06-21T20:05:00.000Z");
    setReceipt(db, { sessionDate: "2026-06-19", completedAt: "2026-06-21T20:00:00.000Z" });
    await runShadowWorkflow(db, { mode: "rebalance", invocationId: "inv-1", now: sundayNow });
    expect(getRunContextByKey(db, "inv-1")?.entryEligible).toBe(true);

    await runShadowWorkflow(db, { mode: "stop", invocationId: "inv-2", now: sundayNow });
    expect(getRunContextByKey(db, "inv-2")?.entryEligible).toBe(false);
    db.close();
  });

  it("stops before seal for --through capture and rejects unknown stage names", async () => {
    process.env.CUE_SHADOW_ENABLED = "1";
    const db = openDb();
    seedQqq(db);
    setReceipt(db);
    const code = await runShadowWorkflow(db, {
      mode: "rebalance",
      invocationId: "inv-1",
      through: "capture",
      now: NOW,
    });
    expect(code).toBe(0);
    const run = getRunContextByKey(db, "inv-1");
    expect(run?.entryEligible).toBe(false);
    expect(run?.decisionAt).toBeNull();
    expect(stageRows(db, run!.id).map((s) => s.stage)).toEqual(["capture"]);

    await expect(
      runShadowWorkflow(db, {
        mode: "rebalance",
        invocationId: "inv-2",
        through: "unknown-stage",
        now: NOW,
      }),
    ).rejects.toThrow("invalid --through");
    db.close();
  });

  it("persists macro failure but still seals and marks regime UNKNOWN", async () => {
    process.env.CUE_SHADOW_ENABLED = "1";
    process.env.CUE_SHADOW_MACRO = "1";
    const db = openDb();
    seedQqq(db);
    setReceipt(db);
    const failingDeps: FeedDeps = {
      now: NOW,
      get: vi.fn(async () => {
        throw new Error("offline");
      }),
    };
    const code = await runShadowWorkflow(db, {
      mode: "rebalance",
      invocationId: "inv-1",
      now: NOW,
      feedDeps: failingDeps,
    });
    expect(code).toBe(1);
    const run = getRunContextByKey(db, "inv-1")!;
    const stages = stageRows(db, run.id);
    expect(stages.find((s) => s.stage === "macro")?.status).toBe("FAILED");
    expect(stages.find((s) => s.stage === "seal")?.status).toBe("OK");
    expect(stages.find((s) => s.stage === "regime")?.status).toBe("OK");
    expect(run.decisionAt).not.toBeNull();
    expect(
      (db.prepare(`SELECT state FROM shadow_regime_daily WHERE run_id = ?`).get(run.id) as { state: string }).state,
    ).toBe("UNKNOWN");
    db.close();
  });

  it("links macro evidence on a successful macro stage", async () => {
    process.env.CUE_SHADOW_ENABLED = "1";
    process.env.CUE_SHADOW_MACRO = "1";
    const db = openDb();
    seedQqq(db);
    setReceipt(db);
    const dates: string[] = [];
    for (let i = 20; i >= 0; i--) {
      const d = addCalendarDays("2026-06-18", -i);
      dates.push(`${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`);
    }
    const ustCsv = ["Date,2 Yr,10 Yr", ...dates.map((d) => `${d},4.0,4.5`)].join("\n");
    const deps: FeedDeps = {
      now: NOW,
      get: vi.fn(async (url: string) => {
        if (url.includes("VIX_History.csv")) {
          return { status: 200, body: "DATE,OPEN,HIGH,LOW,CLOSE\n06/18/2026,1,1,1,15", headers: {} };
        }
        if (url.includes("VIX3M_History.csv")) {
          return { status: 200, body: "DATE,OPEN,HIGH,LOW,CLOSE\n06/18/2026,1,1,1,20", headers: {} };
        }
        return { status: 200, body: ustCsv, headers: {} };
      }),
    };
    const code = await runShadowWorkflow(db, {
      mode: "rebalance",
      invocationId: "inv-1",
      now: NOW,
      feedDeps: deps,
    });
    expect(code).toBe(0);
    const run = getRunContextByKey(db, "inv-1")!;
    expect(stageRows(db, run.id).find((s) => s.stage === "macro")?.status).toBe("OK");
    expect(listRunEvidence(db, run.id, "MACRO_POINT").length).toBeGreaterThanOrEqual(23);
    db.close();
  });

  it("marks interrupted RUNNING attempts on resume and does not recapture sealed inputs", async () => {
    process.env.CUE_SHADOW_ENABLED = "1";
    const db = openDb();
    seedQqq(db);
    setReceipt(db);
    await runShadowWorkflow(db, { mode: "rebalance", invocationId: "inv-1", now: NOW });
    const run = getRunContextByKey(db, "inv-1")!;
    const hashBefore = (
      db.prepare(`SELECT input_hash FROM shadow_pipeline_runs WHERE id = ?`).get(run.id) as {
        input_hash: string;
      }
    ).input_hash;
    db.prepare(
      `INSERT INTO shadow_stage_attempts
         (run_id, stage, attempt, status, started_at, finished_at, reason, details_json)
       VALUES (?, 'regime', 2, 'RUNNING', '2026-06-18T20:06:00.000Z', NULL, NULL, '{}')`,
    ).run(run.id);

    const code = await runShadowWorkflow(db, {
      mode: "rebalance",
      resumeKey: "inv-1",
      now: NOW,
    });
    expect(code).toBe(0);
    const stages = stageRows(db, run.id);
    const interrupted = stages.find((s) => s.stage === "regime" && s.attempt === 2);
    expect(interrupted?.status).toBe("FAILED");
    expect(interrupted?.reason).toBe("INTERRUPTED");
    const retried = stages.find((s) => s.stage === "regime" && s.attempt === 3);
    expect(retried?.status).toBe("OK");
    expect(stages.filter((s) => s.stage === "capture")).toHaveLength(1);
    const hashAfter = (
      db.prepare(`SELECT input_hash FROM shadow_pipeline_runs WHERE id = ?`).get(run.id) as {
        input_hash: string;
      }
    ).input_hash;
    expect(hashAfter).toBe(hashBefore);

    await expect(
      runShadowWorkflow(db, { mode: "stop", resumeKey: "inv-1", now: NOW }),
    ).rejects.toThrow("mode mismatch");
    db.close();
  });

  it("gates sec, finra and candidates by their own flags", async () => {
    process.env.CUE_SHADOW_ENABLED = "1";
    process.env.CUE_SHADOW_SEC = "1";
    process.env.CUE_SHADOW_FINRA = "1";
    process.env.CUE_SHADOW_CANDIDATES = "1";
    delete process.env.CUE_SEC_USER_AGENT;
    const db = openDb();
    seedQqq(db);
    setReceipt(db);
    const deps: FeedDeps = {
      now: NOW,
      get: vi.fn(async () => ({ status: 404, body: "", headers: {} })),
    };
    const code = await runShadowWorkflow(db, {
      mode: "rebalance",
      invocationId: "inv-1",
      now: NOW,
      feedDeps: deps,
    });
    expect(code).toBe(0);
    const run = getRunContextByKey(db, "inv-1")!;
    const stages = stageRows(db, run.id);
    expect(stages.find((s) => s.stage === "sec")).toMatchObject({
      status: "SKIPPED",
      reason: "SEC_USER_AGENT_INVALID",
    });
    expect(stages.find((s) => s.stage === "finra")?.status).toBe("OK");
    expect(stages.find((s) => s.stage === "candidates")?.status).toBe("OK");
    const candidates = db
      .prepare(`SELECT COUNT(*) AS c FROM shadow_candidates WHERE run_id = ?`)
      .get(run.id) as { c: number };
    expect(candidates.c).toBe(303);
    const allAbstain = db
      .prepare(`SELECT COUNT(*) AS c FROM shadow_candidates WHERE run_id = ? AND status = 'ABSTAIN' AND reason = 'NO_SECTOR'`)
      .get(run.id) as { c: number };
    expect(allAbstain.c).toBe(303);
    db.close();
  });

  it("--through seal records pre-seal producers but skips post-seal stages", async () => {
    process.env.CUE_SHADOW_ENABLED = "1";
    process.env.CUE_SHADOW_CANDIDATES = "1";
    const db = openDb();
    seedQqq(db);
    setReceipt(db);
    const code = await runShadowWorkflow(db, {
      mode: "rebalance",
      invocationId: "inv-1",
      through: "seal",
      now: NOW,
    });
    expect(code).toBe(0);
    const run = getRunContextByKey(db, "inv-1")!;
    expect(stageRows(db, run.id).map((s) => s.stage)).toEqual([
      "capture",
      "macro",
      "sec",
      "finra",
      "seal",
    ]);
    expect(run.entryEligible).toBe(true);
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM shadow_candidates WHERE run_id = ?`).get(run.id) as { c: number }).c,
    ).toBe(0);
    db.close();
  });

  it("runs paper-mark and paper-allocate when CUE_SHADOW_PAPER is on", async () => {
    process.env.CUE_SHADOW_ENABLED = "1";
    process.env.CUE_SHADOW_CANDIDATES = "1";
    process.env.CUE_SHADOW_PAPER = "1";
    const db = openDb();
    seedQqq(db);
    setReceipt(db);
    const code = await runShadowWorkflow(db, {
      mode: "rebalance",
      invocationId: "inv-1",
      now: NOW,
    });
    expect(code).toBe(0);
    const run = getRunContextByKey(db, "inv-1")!;
    const stages = stageRows(db, run.id);
    expect(stages.find((s) => s.stage === "paper-mark")?.status).toBe("OK");
    expect(stages.find((s) => s.stage === "paper-allocate")?.status).toBe("OK");
    const book = db
      .prepare(`SELECT book_key, initial_cash_cents FROM shadow_books WHERE book_key = 'shadow-us-v1'`)
      .get() as { book_key: string; initial_cash_cents: number };
    expect(book.initial_cash_cents).toBe(2_500_000);
    const marks = db
      .prepare(`SELECT status, cash_cents, equity_cents, heat FROM shadow_book_marks`)
      .all() as Array<{ status: string; cash_cents: number; equity_cents: number; heat: number }>;
    expect(marks).toEqual([{ status: "OK", cash_cents: 2_500_000, equity_cents: 2_500_000, heat: 0 }]);
    db.close();
  });

  it("reuses the candidate set on resume without duplicating rows", async () => {
    process.env.CUE_SHADOW_ENABLED = "1";
    process.env.CUE_SHADOW_CANDIDATES = "1";
    const db = openDb();
    seedQqq(db);
    setReceipt(db);
    await runShadowWorkflow(db, { mode: "rebalance", invocationId: "inv-1", now: NOW });
    const run = getRunContextByKey(db, "inv-1")!;
    const before = (
      db.prepare(`SELECT COUNT(*) AS c FROM shadow_candidates WHERE run_id = ?`).get(run.id) as { c: number }
    ).c;
    expect(before).toBe(303);
    await runShadowWorkflow(db, { mode: "rebalance", resumeKey: "inv-1", now: NOW });
    const after = (
      db.prepare(`SELECT COUNT(*) AS c FROM shadow_candidates WHERE run_id = ?`).get(run.id) as { c: number }
    ).c;
    expect(after).toBe(before);
    const retried = stageRows(db, run.id).filter((s) => s.stage === "candidates");
    expect(retried).toHaveLength(2);
    expect(retried.every((s) => s.status === "OK")).toBe(true);
    db.close();
  });

  it("runs review/outcomes and publish digest, isolating dashboard failure", async () => {
    process.env.CUE_SHADOW_ENABLED = "1";
    process.env.CUE_SHADOW_PAPER = "1";
    process.env.CUE_SHADOW_TELEGRAM_DIGEST = "1";
    process.env.CUE_SHADOW_TELEGRAM_CHAT_ID = "shadow-chat-id";
    process.env.CUE_SHADOW_PUBLIC_DASHBOARD = "1";
    const db = openDb();
    seedQqq(db);
    setReceipt(db);
    const sender = vi.fn(async () => ({ messageId: "77" }));
    const code = await runShadowWorkflow(db, {
      mode: "rebalance",
      invocationId: "inv-1",
      through: "publish",
      now: NOW,
      shadowDigestSender: sender,
    });
    expect(code).toBe(0);
    const run = getRunContextByKey(db, "inv-1")!;
    const stages = stageRows(db, run.id);
    expect(stages.find((s) => s.stage === "theses")).toMatchObject({
      status: "SKIPPED",
      reason: "DISABLED",
    });
    expect(stages.find((s) => s.stage === "review")?.status).toBe("OK");
    expect(stages.find((s) => s.stage === "outcomes")?.status).toBe("OK");
    expect(stages.find((s) => s.stage === "publish")).toMatchObject({
      status: "DEGRADED",
      reason: "PUBLISH_PARTIAL_FAILURE",
    });
    expect(sender).toHaveBeenCalledTimes(1);
    const delivery = db
      .prepare(`SELECT status, provider_message_id AS messageId FROM shadow_alert_deliveries`)
      .get() as { status: string; messageId: string };
    expect(delivery).toEqual({ status: "SENT", messageId: "77" });
    const details = JSON.parse(
      (db.prepare(`SELECT details_json AS d FROM shadow_stage_attempts WHERE run_id = ? AND stage = 'publish'`).get(run.id) as { d: string }).d,
    ) as { dashboardOk: boolean; digestOk: boolean };
    expect(details).toMatchObject({ dashboardOk: false, digestOk: true });
    db.close();
  });

  it("supports --through outcomes on stop mode without requiring the LLM flag", async () => {
    process.env.CUE_SHADOW_ENABLED = "1";
    process.env.CUE_SHADOW_PAPER = "1";
    const db = openDb();
    seedQqq(db);
    setReceipt(db);
    const code = await runShadowWorkflow(db, {
      mode: "stop",
      invocationId: "inv-1",
      through: "outcomes",
      now: NOW,
    });
    expect(code).toBe(0);
    const run = getRunContextByKey(db, "inv-1")!;
    const stages = stageRows(db, run.id);
    expect(stages.find((s) => s.stage === "outcomes")?.status).toBe("OK");
    expect(stages.find((s) => s.stage === "publish")).toBeUndefined();
    db.close();
  });

  it("returns 0 and writes no run when the latest QQQ bar is unusable", async () => {
    process.env.CUE_SHADOW_ENABLED = "1";
    const db = openDb();
    insertDailyPrices(db, "QQQ", [
      { date: "2026-06-18", open: 0, high: 1, low: 1, close: 1, volume: 100 },
    ]);
    const code = await runShadowWorkflow(db, { mode: "rebalance", invocationId: "inv-1", now: NOW });
    expect(code).toBe(0);
    expect(db.prepare(`SELECT COUNT(*) AS c FROM shadow_pipeline_runs`).get()).toEqual({ c: 0 });
    db.close();
  });
});
