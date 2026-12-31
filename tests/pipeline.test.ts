import { spawnSync, type SpawnSyncReturns } from "node:child_process";

import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";

import { formatEtYmd, weekdayUtcForNyCalendarDate } from "../src/config/cue-timezone.js";
import {
  PIPELINE_STEPS,
  detectRunMode,
  getEtMinutesSinceMidnight,
  getNyCalendarWeekday,
  isWithinExecutionWindow,
  pnpmRunArgs,
  REBALANCE_DAY_OF_WEEK,
  runPipeline,
  runPipelineWithSteps,
  stepsForMode,
} from "../src/agents/daily-workflow.js";
import { getPipelineState } from "../src/db/queries.js";
import { initSchema } from "../src/db/schema.js";

type SqliteConnection = InstanceType<typeof Database>;

function openPipelineTestDb(): SqliteConnection {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  return db;
}

describe("weekdayUtcForNyCalendarDate", () => {
  it("maps 2026-01-11 (Sun) to Sunday rebalance day (0)", () => {
    expect(weekdayUtcForNyCalendarDate(2026, 1, 11)).toBe(REBALANCE_DAY_OF_WEEK);
  });

  it("maps 2026-01-05 (Mon) to Monday (1)", () => {
    expect(weekdayUtcForNyCalendarDate(2026, 1, 5)).toBe(1);
  });
});

describe("detectRunMode", () => {
  it("returns rebalance on Sunday (ET calendar)", () => {
    const now = new Date("2026-01-11T11:05:00.000Z");
    expect(detectRunMode({ now, argv: ["node", "pipeline"] })).toBe("rebalance");
  });

  it("returns stop on Saturday (ET calendar)", () => {
    const now = new Date("2026-01-10T11:05:00.000Z");
    expect(detectRunMode({ now, argv: ["node", "pipeline"] })).toBe("stop");
  });

  it("returns stop on Tuesday (ET calendar)", () => {
    const now = new Date("2026-01-06T11:05:00.000Z");
    expect(detectRunMode({ now, argv: ["node", "pipeline"] })).toBe("stop");
  });

  it("returns rebalance when --force-rebalance is present", () => {
    const now = new Date("2026-01-06T06:05:00-05:00");
    expect(detectRunMode({ now, argv: ["node", "pipeline", "--force-rebalance"] })).toBe("rebalance");
  });
});

describe("stepsForMode", () => {
  it("excludes enrich for stop mode", () => {
    expect(stepsForMode("stop").map((s) => s.name)).toEqual([
      "ingest",
      "adjust-splits",
      "execute-stops",
      "brief",
    ]);
  });

  it("includes enrich for rebalance mode", () => {
    expect(stepsForMode("rebalance").map((s) => s.name)).toEqual([
      "ingest",
      "adjust-splits",
      "screen",
      "enrich-fundamentals",
      "quality-snapshot",
      "enrich",
      "brief",
    ]);
  });

  it("appends shadow-run last only when shadow is enabled", () => {
    expect(stepsForMode("rebalance", false).map((s) => s.name)).not.toContain("shadow-run");
    expect(stepsForMode("stop", false).map((s) => s.name)).not.toContain("shadow-run");
    expect(stepsForMode("rebalance", true).map((s) => s.name).at(-1)).toBe("shadow-run");
    expect(stepsForMode("stop", true).map((s) => s.name)).toEqual([
      "ingest",
      "adjust-splits",
      "execute-stops",
      "brief",
      "shadow-run",
    ]);
  });
});

describe("isWithinExecutionWindow", () => {
  it("is true for 06:05 ET on a weekday", () => {
    expect(isWithinExecutionWindow(new Date("2026-01-06T11:05:00.000Z"))).toBe(true);
  });

  it("is false at 05:59 ET on a weekday", () => {
    expect(isWithinExecutionWindow(new Date("2026-01-06T10:59:00.000Z"))).toBe(false);
  });

  it("is true for 06:05 ET on Sunday", () => {
    expect(isWithinExecutionWindow(new Date("2026-01-11T11:05:00.000Z"))).toBe(true);
  });
});

describe("formatEtYmd / getEtMinutesSinceMidnight", () => {
  it("formats ET civil date from offset instant", () => {
    expect(formatEtYmd(new Date("2026-01-05T16:10:00-05:00"))).toBe("2026-01-05");
  });

  it("reports minutes since midnight in ET", () => {
    expect(getEtMinutesSinceMidnight(new Date("2026-01-05T16:10:00-05:00"))).toBe(16 * 60 + 10);
  });
});

describe("pnpmRunArgs", () => {
  it("forwards --force-rebalance to screen when pipeline mode is rebalance", () => {
    const screen = PIPELINE_STEPS.find((s) => s.name === "screen")!;
    expect(pnpmRunArgs(screen, "rebalance")).toEqual([
      "run",
      "cue",
      "--",
      "screen",
      "--force-rebalance",
    ]);
  });

  it("does not forward args for screen when pipeline mode is stop", () => {
    const screen = PIPELINE_STEPS.find((s) => s.name === "screen")!;
    expect(pnpmRunArgs(screen, "stop")).toEqual(["run", "cue", "--", "screen"]);
  });

  it("forwards --mode stop to brief via registry forwardArgs expansion", () => {
    const brief = PIPELINE_STEPS.find((s) => s.name === "brief")!;
    expect(pnpmRunArgs(brief, "stop")).toEqual([
      "run",
      "cue",
      "--",
      "brief",
      "--mode",
      "stop",
    ]);
  });

  it("forwards --mode rebalance to brief in rebalance pipeline mode", () => {
    const brief = PIPELINE_STEPS.find((s) => s.name === "brief")!;
    expect(pnpmRunArgs(brief, "rebalance")).toEqual([
      "run",
      "cue",
      "--",
      "brief",
      "--mode",
      "rebalance",
    ]);
  });

  it("forwards --mode to shadow:run", () => {
    const shadow = PIPELINE_STEPS.find((s) => s.name === "shadow-run")!;
    expect(pnpmRunArgs(shadow, "stop")).toEqual([
      "run",
      "cue",
      "--",
      "shadow:run",
      "--mode",
      "stop",
    ]);
  });
});

describe("getNyCalendarWeekday", () => {
  it("agrees with weekdayUtcForNyCalendarDate for ET civil dates", () => {
    const now = new Date("2026-01-09T16:10:00-05:00");
    expect(getNyCalendarWeekday(now)).toBe(
      weekdayUtcForNyCalendarDate(2026, 1, 9),
    );
  });

  it("maps Sunday in ET", () => {
    expect(getNyCalendarWeekday(new Date("2026-01-04T16:10:00-05:00"))).toBe(0);
  });
});

describe("runPipelineWithSteps", () => {
  it("runs scheduler Friday order with rebalance screen flags", () => {
    const db = openPipelineTestDb();
    const schedulerFridayLike = stepsForMode("rebalance");
    const calls: string[][] = [];
    const spawn = vi.fn((_cmd, args?: readonly string[]): SpawnSyncReturns<Buffer> => {
      calls.push(args !== undefined ? [...args] : []);
      return { status: 0 } as SpawnSyncReturns<Buffer>;
    }) as unknown as typeof spawnSync;

    runPipelineWithSteps(schedulerFridayLike, "rebalance", db, { spawn });
    const scripts = calls.map((a) => a[3]).filter((s): s is string => s !== undefined);
    expect(scripts).toEqual([
      "ingest",
      "adjust-splits",
      "screen",
      "enrich-fundamentals",
      "quality-snapshot",
      "enrich",
      "brief",
    ]);
    const screenCall = calls.find((a) => a[3] === "screen");
    expect(screenCall).toEqual(["run", "cue", "--", "screen", "--force-rebalance"]);
    db.close();
  });

  it("passes one invocation UUID only to ingest and shadow-run", () => {
    const db = openPipelineTestDb();
    const saved = process.env.CUE_SHADOW_INVOCATION_ID;
    delete process.env.CUE_SHADOW_INVOCATION_ID;
    const envByScript: Record<string, string | undefined> = {};
    const spawn = vi.fn((_cmd, args?: readonly string[], opts?: { env?: NodeJS.ProcessEnv }): SpawnSyncReturns<Buffer> => {
      const script = args?.[3];
      if (script !== undefined) {
        envByScript[script] = opts?.env?.CUE_SHADOW_INVOCATION_ID;
      }
      return { status: 0 } as SpawnSyncReturns<Buffer>;
    }) as unknown as typeof spawnSync;

    runPipelineWithSteps(stepsForMode("rebalance", true), "rebalance", db, { spawn });
    const ingestId = envByScript.ingest;
    expect(ingestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(envByScript["shadow:run"]).toBe(ingestId);
    expect(envByScript.screen).toBeUndefined();
    expect(envByScript.brief).toBeUndefined();
    if (saved !== undefined) {
      process.env.CUE_SHADOW_INVOCATION_ID = saved;
    }
    db.close();
  });

  it("writes per-step exit codes to pipeline_state", () => {
    const db = openPipelineTestDb();
    const spawn = vi.fn((): SpawnSyncReturns<Buffer> => ({ status: 0 }) as SpawnSyncReturns<Buffer>) as unknown as typeof spawnSync;

    runPipelineWithSteps(stepsForMode("rebalance"), "rebalance", db, { spawn });

    expect(getPipelineState(db, "step:ingest:last_exit_code")).toBe("0");
    expect(getPipelineState(db, "step:screen:last_exit_code")).toBe("0");
    expect(getPipelineState(db, "step:enrich-fundamentals:last_exit_code")).toBe("0");
    expect(getPipelineState(db, "step:brief:last_run_at")).not.toBeNull();
    db.close();
  });
});

describe("runPipeline", () => {
  it("passes --force-rebalance to screen subprocess in rebalance mode", () => {
    const db = openPipelineTestDb();
    const calls: string[][] = [];
    const spawn = vi.fn((_cmd, args?: readonly string[]): SpawnSyncReturns<Buffer> => {
      calls.push(args !== undefined ? [...args] : []);
      return { status: 0 } as SpawnSyncReturns<Buffer>;
    }) as unknown as typeof spawnSync;

    runPipeline("rebalance", db, { spawn });
    const screenCall = calls.find((a) => a[3] === "screen");
    expect(screenCall).toEqual(["run", "cue", "--", "screen", "--force-rebalance"]);
    const briefCall = calls.find((a) => a[3] === "brief");
    expect(briefCall).toEqual(["run", "cue", "--", "brief", "--mode", "rebalance"]);
    db.close();
  });

  it("passes --mode stop to alert subprocess in stop mode", () => {
    const db = openPipelineTestDb();
    const calls: string[][] = [];
    const spawn = vi.fn((_cmd, args?: readonly string[]): SpawnSyncReturns<Buffer> => {
      calls.push(args !== undefined ? [...args] : []);
      return { status: 0 } as SpawnSyncReturns<Buffer>;
    }) as unknown as typeof spawnSync;

    runPipeline("stop", db, { spawn });
    const briefCall = calls.find((a) => a[3] === "brief");
    expect(briefCall).toEqual(["run", "cue", "--", "brief", "--mode", "stop"]);
    db.close();
  });

  it("returns 1 and does not run downstream when ingest fails (critical)", () => {
    const db = openPipelineTestDb();
    const spawn = vi.fn((_cmd, args?: readonly string[]): SpawnSyncReturns<Buffer> => {
      if (args?.[3] === "ingest") {
        return { status: 1 } as SpawnSyncReturns<Buffer>;
      }
      return { status: 0 } as SpawnSyncReturns<Buffer>;
    }) as unknown as typeof spawnSync;

    const code = runPipeline("stop", db, { spawn });
    expect(code).toBe(1);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(getPipelineState(db, "step:ingest:last_exit_code")).toBe("1");
    db.close();
  });

  it("continues after enrich fails and still runs brief", () => {
    const db = openPipelineTestDb();
    const scripts: string[] = [];
    const spawn = vi.fn((_cmd, args?: readonly string[]): SpawnSyncReturns<Buffer> => {
      const script = args !== undefined && args.length > 3 ? args[3] : undefined;
      if (script !== undefined) {
        scripts.push(script);
      }
      if (script === "enrich") {
        return { status: 1 } as SpawnSyncReturns<Buffer>;
      }
      return { status: 0 } as SpawnSyncReturns<Buffer>;
    }) as unknown as typeof spawnSync;

    const code = runPipeline("rebalance", db, { spawn });
    expect(code).toBe(0);
    expect(scripts).toEqual([
      "ingest",
      "adjust-splits",
      "screen",
      "enrich-fundamentals",
      "quality-snapshot",
      "enrich",
      "brief",
    ]);
    expect(getPipelineState(db, "step:enrich:last_exit_code")).toBe("1");
    db.close();
  });

  it("runs execute-stops on stop mode instead of screen", () => {
    const db = openPipelineTestDb();
    const scripts: string[] = [];
    const spawn = vi.fn((_cmd, args?: readonly string[]): SpawnSyncReturns<Buffer> => {
      const script = args !== undefined && args.length > 3 ? args[3] : undefined;
      if (script !== undefined) {
        scripts.push(script);
      }
      return { status: 0 } as SpawnSyncReturns<Buffer>;
    }) as unknown as typeof spawnSync;

    runPipeline("stop", db, { spawn });
    expect(scripts).toEqual(["ingest", "adjust-splits", "execute-stops", "brief"]);
    expect(scripts).not.toContain("screen");
    db.close();
  });
});
