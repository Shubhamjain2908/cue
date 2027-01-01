/**
 * Candidate contract (Phase 2 PR 13): immutable per-run sleeve decisions.
 * Orchestrates scorers, assigns ranks and persists with cited evidence.
 */
import { z } from "zod";

import {
  canonicalJson,
  listAllRunEvidence,
  listRunBars,
  type EvidenceRow,
  type RunContext,
  type ShadowBar,
} from "../db/shadow-queries.js";
import type { CueDatabase } from "../db/provider.js";
import { SECTOR_ETFS, type SectorEtf } from "../universe/snapshots.js";
import { scoreEarningsCatalyst } from "./earnings-catalyst.js";
import { scoreMomentumMf } from "./momentum-mf.js";
import { scoreQualityGarp } from "./quality-garp.js";
import { CANDIDATE_POLICY_VERSION } from "./shared.js";

export type { ShadowBar };

export const SleeveSchema = z.enum(["MOMENTUM_MF", "QUALITY_GARP", "EARNINGS_CATALYST"]);
export type Sleeve = z.infer<typeof SleeveSchema>;

export const CandidateStatusSchema = z.enum(["ELIGIBLE", "WATCH", "ABSTAIN", "REJECT"]);
export type CandidateStatus = z.infer<typeof CandidateStatusSchema>;

function isCanonicalJson(value: unknown): boolean {
  try {
    canonicalJson(value);
    return true;
  } catch {
    return false;
  }
}

export const CandidateDraftSchema = z
  .object({
    ticker: z.string().min(1),
    sector: z.enum(SECTOR_ETFS).nullable(),
    sleeve: SleeveSchema,
    status: CandidateStatusSchema,
    score: z.number().min(0).max(1).nullable(),
    rank: z.number().int().min(1).nullable(),
    entryRef: z.number().positive().nullable(),
    stopRef: z.number().positive().nullable(),
    targetRef: z.number().positive().nullable(),
    expirySessionCount: z.number().int().min(1),
    reason: z.string().min(1),
    features: z.record(z.unknown()).refine(isCanonicalJson, "features must be finite JSON"),
    evidenceIds: z.array(z.number().int().positive()),
  })
  .strict()
  .refine(
    (value) =>
      value.status !== "ELIGIBLE" ||
      (value.sector !== null &&
        value.score !== null &&
        value.rank !== null &&
        value.entryRef !== null &&
        value.stopRef !== null &&
        value.targetRef !== null &&
        value.stopRef < value.entryRef &&
        value.targetRef > value.entryRef),
    { message: "ELIGIBLE candidates require sector, score, rank, levels and stop<entry<target" },
  );

export type CandidateDraft = z.infer<typeof CandidateDraftSchema>;

export interface CandidateInputs {
  run: RunContext;
  ticker: string;
  sector: SectorEtf | null;
  barsByTicker: ReadonlyMap<string, readonly ShadowBar[]>;
  evidence: readonly EvidenceRow[];
  qqqSessions: readonly string[];
}

interface MemberRow {
  ticker: string;
  sector: SectorEtf | null;
}

function assignRanks(drafts: CandidateDraft[]): void {
  const bySleeve = new Map<Sleeve, CandidateDraft[]>();
  for (const draft of drafts) {
    if (draft.status !== "ELIGIBLE") {
      draft.rank = null;
      continue;
    }
    const list = bySleeve.get(draft.sleeve) ?? [];
    list.push(draft);
    bySleeve.set(draft.sleeve, list);
  }
  for (const list of bySleeve.values()) {
    list.sort((a, b) => {
      const scoreDiff = (b.score ?? 0) - (a.score ?? 0);
      if (scoreDiff !== 0) {
        return scoreDiff;
      }
      if (a.ticker < b.ticker) return -1;
      if (a.ticker > b.ticker) return 1;
      return 0;
    });
    list.forEach((draft, index) => {
      draft.rank = index + 1;
    });
  }
}

/**
 * Build and persist the candidate set for a sealed run. Returns rows written or
 * existing for this policy version. Missing universe snapshot returns 0 (no writes).
 */
export function buildCandidates(db: CueDatabase, run: RunContext): number {
  if (run.universeSnapshotId === null) {
    return 0;
  }
  const existing = db
    .prepare(
      `SELECT COUNT(*) AS c FROM shadow_candidates WHERE run_id = ? AND policy_version = ?`,
    )
    .get(run.id, CANDIDATE_POLICY_VERSION) as { c: number };
  if (existing.c > 0) {
    return existing.c;
  }
  const members = db
    .prepare(
      `SELECT ticker, sector FROM shadow_universe_membership
       WHERE snapshot_id = ? ORDER BY ticker ASC`,
    )
    .all(run.universeSnapshotId) as MemberRow[];
  if (members.length === 0) {
    return 0;
  }
  const barsByTicker = listRunBars(db, run.id);
  const qqqSessions = (barsByTicker.get("QQQ") ?? [])
    .map((b) => b.sessionDate)
    .filter((d) => d <= run.sessionDate)
    .sort();
  const allEvidence = listAllRunEvidence(db, run.id);
  const allowedEvidence = new Set(allEvidence.map((e) => e.id));
  const evidenceBySubject = new Map<string, EvidenceRow[]>();
  for (const row of allEvidence) {
    const list = evidenceBySubject.get(row.subject) ?? [];
    list.push(row);
    evidenceBySubject.set(row.subject, list);
  }

  const sleeves: Sleeve[] =
    run.mode === "stop" ? ["EARNINGS_CATALYST"] : ["MOMENTUM_MF", "QUALITY_GARP", "EARNINGS_CATALYST"];

  const drafts: CandidateDraft[] = [];
  for (const member of members) {
    const evidence = evidenceBySubject.get(member.ticker) ?? [];
    for (const sleeve of sleeves) {
      const input: CandidateInputs = {
        run,
        ticker: member.ticker,
        sector: member.sector,
        barsByTicker,
        evidence,
        qqqSessions,
      };
      const draft =
        sleeve === "MOMENTUM_MF"
          ? scoreMomentumMf(input)
          : sleeve === "QUALITY_GARP"
            ? scoreQualityGarp(input)
            : scoreEarningsCatalyst(input);
      draft.evidenceIds = draft.evidenceIds.filter((id) => allowedEvidence.has(id));
      drafts.push(draft);
    }
  }

  assignRanks(drafts);
  const validated = drafts.map((draft) => CandidateDraftSchema.parse(draft));

  const insertCandidate = db.prepare(
    `INSERT INTO shadow_candidates (
       run_id, policy_version, ticker, sleeve, status, sector, score, rank,
       entry_ref, stop_ref, target_ref, expiry_session_count, reason, features_json
     ) VALUES (
       @runId, @policyVersion, @ticker, @sleeve, @status, @sector, @score, @rank,
       @entryRef, @stopRef, @targetRef, @expirySessionCount, @reason, @featuresJson
     )`,
  );
  const insertEvidence = db.prepare(
    `INSERT OR IGNORE INTO shadow_candidate_evidence (candidate_id, evidence_id) VALUES (?, ?)`,
  );
  const tx = db.transaction(() => {
    for (const draft of validated) {
      const info = insertCandidate.run({
        runId: run.id,
        policyVersion: CANDIDATE_POLICY_VERSION,
        ticker: draft.ticker,
        sleeve: draft.sleeve,
        status: draft.status,
        sector: draft.sector,
        score: draft.score,
        rank: draft.rank,
        entryRef: draft.entryRef,
        stopRef: draft.stopRef,
        targetRef: draft.targetRef,
        expirySessionCount: draft.expirySessionCount,
        reason: draft.reason,
        featuresJson: canonicalJson(draft.features),
      });
      const candidateId = Number(info.lastInsertRowid);
      for (const evidenceId of draft.evidenceIds) {
        insertEvidence.run(candidateId, evidenceId);
      }
    }
  });
  tx();
  return validated.length;
}
