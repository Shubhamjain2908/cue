/**
 * Shadow run provenance, evidence revisions, frozen bars and sealing.
 * All timestamps are ISO UTC strings with milliseconds and literal Z.
 */
import { createHash } from "node:crypto";

import { z } from "zod";

import { getShadowConfig } from "../config/index.js";
import { addCalendarDays, isValidIsoDate } from "../shared/date-utils.js";
import type { CueDatabase } from "./provider.js";

export type RunMode = "rebalance" | "stop";

export interface RunContext {
  id: number;
  runKey: string;
  mode: RunMode;
  sessionDate: string;
  startedAt: string;
  decisionAt: string | null;
  universeSnapshotId: number | null;
  entryEligible: boolean;
}

const UTC_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function isUtcTimestamp(value: string): boolean {
  return UTC_TIMESTAMP_RE.test(value) && Number.isFinite(Date.parse(value));
}

const SHADOW_SOURCE_HOSTS = new Set([
  "cdn.cboe.com",
  "home.treasury.gov",
  "www.sec.gov",
  "data.sec.gov",
  "cdn.finra.org",
]);

export function isAllowedSourceUrl(value: string): boolean {
  if (value.startsWith("cue://")) {
    return /^cue:\/\/\S+$/.test(value);
  }
  try {
    const url = new URL(value);
    return url.protocol === "https:" && SHADOW_SOURCE_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

/** Deterministic JSON: sorted object keys, array order kept, no undefined/non-finite values. */
export function canonicalJson(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("canonicalJson: non-finite number");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value) as unknown;
    if (proto !== Object.prototype && proto !== null) {
      throw new Error("canonicalJson: only plain objects are supported");
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const v = record[key];
      if (v === undefined) {
        throw new Error(`canonicalJson: undefined value for key ${key}`);
      }
      parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new Error(`canonicalJson: unsupported value type ${typeof value}`);
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export const EvidenceInputSchema = z
  .object({
    source: z.string().min(1),
    sourceKey: z.string().min(1),
    kind: z.string().min(1),
    subject: z.string().min(1),
    sessionDate: z.string().refine(isValidIsoDate, "invalid sessionDate"),
    availableAt: z.string().refine(isUtcTimestamp, "invalid availableAt"),
    observedAt: z.string().refine(isUtcTimestamp, "invalid observedAt"),
    sourceUrl: z.string().refine(isAllowedSourceUrl, "sourceUrl is not allowed"),
    payload: z.unknown(),
  })
  .strict()
  .refine(
    (value) => {
      try {
        canonicalJson(value.payload);
        return true;
      } catch {
        return false;
      }
    },
    { message: "payload must be finite JSON" },
  );

export type EvidenceInput = z.infer<typeof EvidenceInputSchema>;

export interface EvidenceRow extends EvidenceInput {
  id: number;
  revision: string;
  payload: unknown;
}

interface EvidenceDbRow {
  id: number;
  source: string;
  source_key: string;
  revision: string;
  kind: string;
  subject: string;
  session_date: string;
  available_at: string;
  observed_at: string;
  source_url: string;
  payload_json: string;
}

function toEvidenceRow(row: EvidenceDbRow): EvidenceRow {
  return {
    id: row.id,
    source: row.source,
    sourceKey: row.source_key,
    revision: row.revision,
    kind: row.kind,
    subject: row.subject,
    sessionDate: row.session_date,
    availableAt: row.available_at,
    observedAt: row.observed_at,
    sourceUrl: row.source_url,
    payload: JSON.parse(row.payload_json) as unknown,
  };
}

/**
 * Insert or reuse an evidence revision. Identical latest payload preserves the original
 * observation; a changed payload appends a revision derived from payload + predecessor.
 */
export function putEvidence(db: CueDatabase, input: EvidenceInput): number {
  const parsed = EvidenceInputSchema.parse(input);
  const payloadCanonical = canonicalJson(parsed.payload);

  const latest = db
    .prepare(
      `SELECT id, revision, payload_json FROM shadow_evidence
       WHERE source = ? AND source_key = ?
       ORDER BY observed_at DESC, id DESC LIMIT 1`,
    )
    .get(parsed.source, parsed.sourceKey) as
    | { id: number; revision: string; payload_json: string }
    | undefined;

  if (latest !== undefined && latest.payload_json === payloadCanonical) {
    return latest.id;
  }

  const revision =
    latest === undefined
      ? sha256Hex(payloadCanonical)
      : sha256Hex(`${latest.revision}:${payloadCanonical}`);

  const info = db
    .prepare(
      `INSERT INTO shadow_evidence (
         source, source_key, revision, kind, subject, session_date,
         available_at, observed_at, source_url, payload_json
       ) VALUES (
         @source, @sourceKey, @revision, @kind, @subject, @sessionDate,
         @availableAt, @observedAt, @sourceUrl, @payloadJson
       )`,
    )
    .run({
      source: parsed.source,
      sourceKey: parsed.sourceKey,
      revision,
      kind: parsed.kind,
      subject: parsed.subject,
      sessionDate: parsed.sessionDate,
      availableAt: parsed.availableAt,
      observedAt: parsed.observedAt,
      sourceUrl: parsed.sourceUrl,
      payloadJson: payloadCanonical,
    });
  return Number(info.lastInsertRowid);
}

export function listRunEvidence(
  db: CueDatabase,
  runId: number,
  kind: string,
  subject?: string,
): EvidenceRow[] {
  const rows = subject === undefined
    ? (db
        .prepare(
          `SELECT e.id, e.source, e.source_key, e.revision, e.kind, e.subject,
                  e.session_date, e.available_at, e.observed_at, e.source_url, e.payload_json
           FROM shadow_run_evidence re
           JOIN shadow_evidence e ON e.id = re.evidence_id
           WHERE re.run_id = ? AND e.kind = ?
           ORDER BY e.id ASC`,
        )
        .all(runId, kind) as EvidenceDbRow[])
    : (db
        .prepare(
          `SELECT e.id, e.source, e.source_key, e.revision, e.kind, e.subject,
                  e.session_date, e.available_at, e.observed_at, e.source_url, e.payload_json
           FROM shadow_run_evidence re
           JOIN shadow_evidence e ON e.id = re.evidence_id
           WHERE re.run_id = ? AND e.kind = ? AND e.subject = ?
           ORDER BY e.id ASC`,
        )
        .all(runId, kind, subject) as EvidenceDbRow[]);
  return rows.map(toEvidenceRow);
}

function loadRunContext(db: CueDatabase, runId: number): RunContext {
  const row = db
    .prepare(
      `SELECT id, run_key, mode, session_date, started_at, decision_at,
              universe_snapshot_id, entry_eligible
       FROM shadow_pipeline_runs WHERE id = ?`,
    )
    .get(runId) as
    | {
        id: number;
        run_key: string;
        mode: RunMode;
        session_date: string;
        started_at: string;
        decision_at: string | null;
        universe_snapshot_id: number | null;
        entry_eligible: number;
      }
    | undefined;
  if (row === undefined) {
    throw new Error(`shadow run not found: ${String(runId)}`);
  }
  return {
    id: row.id,
    runKey: row.run_key,
    mode: row.mode,
    sessionDate: row.session_date,
    startedAt: row.started_at,
    decisionAt: row.decision_at,
    universeSnapshotId: row.universe_snapshot_id,
    entryEligible: row.entry_eligible === 1,
  };
}

/** Copy valid OHLCV bars from session-600 calendar days through the run session. */
export function captureRunBars(
  db: CueDatabase,
  run: RunContext,
  tickers: readonly string[],
): void {
  const unique = [...new Set(tickers.map((t) => t.toUpperCase()).filter((t) => t.length > 0))];
  if (unique.length === 0) {
    return;
  }
  const from = addCalendarDays(run.sessionDate, -600);
  const placeholders = unique.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT ticker, date, open, high, low, close, volume
       FROM daily_prices
       WHERE ticker IN (${placeholders})
         AND date >= ?
         AND date <= ?
         AND open > 0 AND high > 0 AND low > 0 AND close > 0
         AND volume IS NOT NULL AND volume >= 0
         AND typeof(volume) IN ('integer','real')
         AND low <= MIN(open, close) AND high >= MAX(open, close)
       ORDER BY ticker ASC, date ASC`,
    )
    .all(...unique, from, run.sessionDate) as Array<{
    ticker: string;
    date: string;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }>;

  const insert = db.prepare(
    `INSERT OR IGNORE INTO shadow_run_bars
       (run_id, ticker, session_date, open, high, low, close, volume)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const tx = db.transaction((batch: typeof rows) => {
    for (const row of batch) {
      insert.run(
        run.id,
        row.ticker.toUpperCase(),
        row.date,
        row.open,
        row.high,
        row.low,
        row.close,
        row.volume,
      );
    }
  });
  tx(rows);
}

/**
 * Freeze the run's inputs. Idempotent once sealed. Links the latest eligible revision
 * per (source, source_key), then hashes evidence, snapshot, bars and sanitized flags.
 */
export function sealRun(db: CueDatabase, runId: number, cutoff: string): RunContext {
  if (!isUtcTimestamp(cutoff)) {
    throw new Error(`sealRun: invalid cutoff timestamp ${cutoff}`);
  }
  const run = loadRunContext(db, runId);
  if (run.decisionAt !== null) {
    return run;
  }

  const selected = db
    .prepare(
      `SELECT id, source, source_key, revision, kind, subject, session_date,
              available_at, observed_at, source_url, payload_json
       FROM (
         SELECT id, source, source_key, revision, kind, subject, session_date,
                available_at, observed_at, source_url, payload_json,
                ROW_NUMBER() OVER (
                  PARTITION BY source, source_key
                  ORDER BY observed_at DESC, id DESC
                ) AS rn
         FROM shadow_evidence
         WHERE available_at <= @cutoff
           AND observed_at <= @cutoff
           AND session_date <= @sessionDate
       )
       WHERE rn = 1
       ORDER BY source ASC, source_key ASC, id ASC`,
    )
    .all({ cutoff, sessionDate: run.sessionDate }) as EvidenceDbRow[];

  const snapshotMembers =
    run.universeSnapshotId === null
      ? []
      : (db
          .prepare(
            `SELECT ticker, sector FROM shadow_universe_membership
             WHERE snapshot_id = ? ORDER BY ticker ASC`,
          )
          .all(run.universeSnapshotId) as Array<{ ticker: string; sector: string | null }>);

  const barsHash = createHash("sha256");
  let barsCount = 0;
  for (const row of db
    .prepare(
      `SELECT ticker, session_date, open, high, low, close, volume
       FROM shadow_run_bars WHERE run_id = ?
       ORDER BY ticker ASC, session_date ASC`,
    )
    .iterate(runId) as Iterable<{
    ticker: string;
    session_date: string;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }>) {
    barsHash.update(
      canonicalJson([
        row.ticker,
        row.session_date,
        row.open,
        row.high,
        row.low,
        row.close,
        row.volume,
      ]),
    );
    barsHash.update("\n");
    barsCount += 1;
  }

  const shadowConfig = getShadowConfig();
  const manifest = {
    contractVersion: "shadow-v1",
    mode: run.mode,
    sessionDate: run.sessionDate,
    cutoff,
    universeSnapshotId: run.universeSnapshotId,
    universe: snapshotMembers.map((m) => ({ ticker: m.ticker, sector: m.sector })),
    policy: {
      macro: shadowConfig.macro,
      volDiagnostics: shadowConfig.volDiagnostics,
      sec: shadowConfig.sec,
      secFacts: shadowConfig.secFacts,
      finra: shadowConfig.finra,
      candidates: shadowConfig.candidates,
      sectors: shadowConfig.sectors,
      regimePolicyVersion: "us-regime-v1",
      candidatePolicyVersion: "candidate-v1",
    },
    evidence: selected.map((row) => ({
      source: row.source,
      sourceKey: row.source_key,
      revision: row.revision,
      kind: row.kind,
      subject: row.subject,
      sessionDate: row.session_date,
      availableAt: row.available_at,
      observedAt: row.observed_at,
      payloadHash: sha256Hex(row.payload_json),
    })),
    bars: { count: barsCount, sha256: barsHash.digest("hex") },
  };
  const inputHash = sha256Hex(canonicalJson(manifest));

  const tx = db.transaction(() => {
    const link = db.prepare(
      `INSERT OR IGNORE INTO shadow_run_evidence (run_id, evidence_id) VALUES (?, ?)`,
    );
    for (const row of selected) {
      link.run(runId, row.id);
    }
    db.prepare(
      `UPDATE shadow_pipeline_runs
       SET decision_at = @cutoff, input_hash = @inputHash
       WHERE id = @runId AND decision_at IS NULL`,
    ).run({ cutoff, inputHash, runId });
  });
  tx();

  return loadRunContext(db, runId);
}

export function getRunContextByKey(db: CueDatabase, runKey: string): RunContext | null {
  const row = db
    .prepare(`SELECT id FROM shadow_pipeline_runs WHERE run_key = ?`)
    .get(runKey) as { id: number } | undefined;
  return row === undefined ? null : loadRunContext(db, row.id);
}

export interface ShadowBar {
  sessionDate: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** Load frozen run bars grouped by ticker, ordered by session date ascending. */
export function listRunBars(db: CueDatabase, runId: number): Map<string, ShadowBar[]> {
  const rows = db
    .prepare(
      `SELECT ticker, session_date, open, high, low, close, volume
       FROM shadow_run_bars WHERE run_id = ?
       ORDER BY ticker ASC, session_date ASC`,
    )
    .all(runId) as Array<{
    ticker: string;
    session_date: string;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }>;
  const byTicker = new Map<string, ShadowBar[]>();
  for (const row of rows) {
    const list = byTicker.get(row.ticker) ?? [];
    list.push({
      sessionDate: row.session_date,
      open: row.open,
      high: row.high,
      low: row.low,
      close: row.close,
      volume: row.volume,
    });
    byTicker.set(row.ticker, list);
  }
  return byTicker;
}

/** Load every evidence row linked to a run, ordered by id ascending. */
export function listAllRunEvidence(db: CueDatabase, runId: number): EvidenceRow[] {
  const rows = db
    .prepare(
      `SELECT e.id, e.source, e.source_key, e.revision, e.kind, e.subject,
              e.session_date, e.available_at, e.observed_at, e.source_url, e.payload_json
       FROM shadow_run_evidence re
       JOIN shadow_evidence e ON e.id = re.evidence_id
       WHERE re.run_id = ?
       ORDER BY e.id ASC`,
    )
    .all(runId) as EvidenceDbRow[];
  return rows.map(toEvidenceRow);
}

export type FeedReceiptStatus = "OK" | "NOT_PUBLISHED" | "FAILED" | "DISABLED" | "CACHED";

export interface FeedReceiptInput {
  runId: number;
  source: string;
  requestKey: string;
  status: FeedReceiptStatus;
  observedAt: string;
  httpStatus?: number;
  reason?: string;
  details?: Record<string, unknown>;
}

/** Append a feed receipt for a shadow run. No secret values in requestKey or details. */
export function putFeedReceipt(db: CueDatabase, input: FeedReceiptInput): void {
  if (!isUtcTimestamp(input.observedAt)) {
    throw new Error("putFeedReceipt: observedAt must be an ISO UTC timestamp");
  }
  db.prepare(
    `INSERT OR IGNORE INTO shadow_feed_receipts
       (run_id, source, request_key, status, observed_at, http_status, reason, details_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.runId,
    input.source,
    input.requestKey,
    input.status,
    input.observedAt,
    input.httpStatus ?? null,
    input.reason ?? null,
    canonicalJson(input.details ?? {}),
  );
}
