/**
 * Versioned point-in-time universe snapshots.
 * Whole snapshots supersede prior ones; absence before the first snapshot is not a delisting.
 */
import { createHash } from "node:crypto";

import { z } from "zod";

import { canonicalJson } from "../db/shadow-queries.js";
import type { CueDatabase } from "../db/provider.js";
import { isValidIsoDate } from "../shared/date-utils.js";
import { isUtcTimestamp } from "../db/shadow-queries.js";
import { loadUniverseTickers, tryLoadUniverseMeta, universeMetaMatchesTickerCount } from "./load-universe.js";

export const SECTOR_ETFS = [
  "XLK",
  "XLF",
  "XLV",
  "XLY",
  "XLC",
  "XLI",
  "XLP",
  "XLE",
  "XLU",
  "XLRE",
  "XLB",
] as const;

export type SectorEtf = (typeof SECTOR_ETFS)[number];

export interface SnapshotMember {
  ticker: string;
  sector: SectorEtf | null;
}

export const SnapshotMemberSchema = z
  .object({
    ticker: z.string().min(1).refine((t) => t === t.toUpperCase(), "ticker must be uppercase"),
    sector: z.enum(SECTOR_ETFS).nullable(),
  })
  .strict();

export const UniverseSnapshotInputSchema = z
  .object({
    universeKey: z.string().min(1),
    effectiveFrom: z.string().refine(isValidIsoDate, "invalid effectiveFrom"),
    knownAt: z.string().refine(isUtcTimestamp, "invalid knownAt"),
    source: z.string().min(1),
    members: z.array(SnapshotMemberSchema),
  })
  .strict()
  .refine((value) => {
    const seen = new Set<string>();
    for (const member of value.members) {
      if (seen.has(member.ticker)) {
        return false;
      }
      seen.add(member.ticker);
    }
    return value.members.length > 0;
  }, "members must be non-empty with unique tickers");

export type UniverseSnapshotInput = z.infer<typeof UniverseSnapshotInputSchema>;

function snapshotFingerprint(members: readonly SnapshotMember[]): string {
  const sorted = [...members]
    .map((m) => ({ ticker: m.ticker, sector: m.sector }))
    .sort((a, b) => a.ticker.localeCompare(b.ticker));
  return createHash("sha256").update(canonicalJson(sorted), "utf8").digest("hex");
}

export function importUniverseSnapshot(
  db: CueDatabase,
  input: UniverseSnapshotInput,
): number {
  const parsed = UniverseSnapshotInputSchema.parse(input);
  const fingerprint = snapshotFingerprint(parsed.members);

  const existing = db
    .prepare(
      `SELECT id FROM shadow_universe_snapshots
       WHERE universe_key = ? AND effective_from = ? AND fingerprint = ?`,
    )
    .get(parsed.universeKey, parsed.effectiveFrom, fingerprint) as { id: number } | undefined;
  if (existing !== undefined) {
    return existing.id;
  }

  const tx = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO shadow_universe_snapshots
           (universe_key, effective_from, known_at, source, fingerprint)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(parsed.universeKey, parsed.effectiveFrom, parsed.knownAt, parsed.source, fingerprint);
    const snapshotId = Number(info.lastInsertRowid);
    const insertMember = db.prepare(
      `INSERT INTO shadow_universe_membership (snapshot_id, ticker, sector) VALUES (?, ?, ?)`,
    );
    for (const member of [...parsed.members].sort((a, b) => a.ticker.localeCompare(b.ticker))) {
      insertMember.run(snapshotId, member.ticker, member.sector);
    }
    return snapshotId;
  });
  return tx();
}

export function resolveUniverseSnapshot(
  db: CueDatabase,
  universeKey: string,
  session: string,
  cutoff: string,
): { id: number; members: SnapshotMember[] } | null {
  const snapshot = db
    .prepare(
      `SELECT id FROM shadow_universe_snapshots
       WHERE universe_key = ?
         AND effective_from <= ?
         AND known_at <= ?
       ORDER BY effective_from DESC, known_at DESC, id DESC
       LIMIT 1`,
    )
    .get(universeKey, session, cutoff) as { id: number } | undefined;
  if (snapshot === undefined) {
    return null;
  }
  const members = db
    .prepare(
      `SELECT ticker, sector FROM shadow_universe_membership
       WHERE snapshot_id = ? ORDER BY ticker ASC`,
    )
    .all(snapshot.id) as SnapshotMember[];
  return { id: snapshot.id, members };
}

/**
 * Seed the checked-in Nasdaq-100 list once at its original effective date.
 * Returns null when metadata is missing or does not match the ticker file.
 */
export function ensureCheckedInUniverseSnapshot(
  db: CueDatabase,
  universeKey: string,
  knownAt: string,
  projectRoot: string = process.cwd(),
): number | null {
  if (universeKey !== "nasdaq100") {
    return null;
  }
  const tickers = loadUniverseTickers(projectRoot);
  const meta = tryLoadUniverseMeta(projectRoot);
  if (
    meta === null ||
    !universeMetaMatchesTickerCount(meta, tickers.length) ||
    meta.as_of_date !== "2026-05-20"
  ) {
    return null;
  }
  const existing = db
    .prepare(
      `SELECT id FROM shadow_universe_snapshots
       WHERE universe_key = ? AND effective_from = ?
       ORDER BY known_at ASC, id ASC LIMIT 1`,
    )
    .get(universeKey, meta.as_of_date) as { id: number } | undefined;
  if (existing !== undefined) {
    return existing.id;
  }
  return importUniverseSnapshot(db, {
    universeKey,
    effectiveFrom: meta.as_of_date,
    knownAt,
    source: `checked-in:data/universe/${universeKey}.json`,
    members: tickers.map((ticker) => ({ ticker, sector: null })),
  });
}
