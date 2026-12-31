/**
 * Legacy entry for settling pending entries — now backed by explicit paper fill state.
 *
 * New positions are created with `decision_date` set and `entry_fill_date` NULL.
 * They settle at the earliest next ticker-bar open × 1.001 (see `paper-fills.ts`).
 * Legacy positions (decision_date NULL) are left untouched.
 */
import type Database from "better-sqlite3";

import { cueLogger } from "../cli/cue-logger.js";
import { settlePendingEntries } from "./paper-fills.js";

type SqliteConnection = InstanceType<typeof Database>;

/** Settle explicit pending entries. Returns the number of entries filled. */
export function restampPendingEntryFills(db: SqliteConnection): number {
  return settlePendingEntries(db);
}

/** CLI entry: settle pending entry fills. */
export async function runRestampEntryCli(): Promise<void> {
  const config = (await import("../config/index.js")).getConfig();
  const { openCueDb } = await import("../db/provider.js");
  const db = openCueDb(config.DB_PATH);
  try {
    const count = restampPendingEntryFills(db);
    cueLogger.info(`restamp: ${count} position(s) restamped`);
  } finally {
    db.close();
  }
}
