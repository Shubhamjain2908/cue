/**
 * Legacy entry for settling pending fills — now backed by explicit paper fill state.
 *
 * New positions are created with `decision_date` set and `entry_fill_date` NULL.
 * They settle at the earliest next ticker-bar open × 1.001 (see `paper-fills.ts`).
 * Legacy positions (decision_date NULL) are left untouched.
 */
import type Database from "better-sqlite3";

import { cueLogger } from "../cli/cue-logger.js";
import { LIVE_POSITION_CAP } from "../shared/constants.js";
import { settlePendingFills } from "./paper-fills.js";

type SqliteConnection = InstanceType<typeof Database>;

export interface RestampOptions {
  readonly asOf?: string;
  readonly maxOpenPositions?: number;
}

/**
 * Settle pending exits first, then pending entries (respecting capacity).
 * Returns the number of entries filled.
 */
export function restampPendingEntryFills(
  db: SqliteConnection,
  opts: RestampOptions = {},
): number {
  return settlePendingFills(db, opts.asOf, opts.maxOpenPositions ?? LIVE_POSITION_CAP).entries;
}

/** CLI entry: settle pending fills. */
export async function runRestampEntryCli(): Promise<void> {
  const config = (await import("../config/index.js")).getConfig();
  const { openCueDb } = await import("../db/provider.js");
  const db = openCueDb(config.DB_PATH);
  try {
    const count = restampPendingEntryFills(db, {
      maxOpenPositions: Math.min(config.MAX_POSITIONS, LIVE_POSITION_CAP),
    });
    cueLogger.info(`restamp: ${count} position(s) restamped`);
  } finally {
    db.close();
  }
}
