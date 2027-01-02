import Database from "better-sqlite3";

import { insertDailyPrices, setPipelineState } from "../src/db/queries.js";
import { initSchema } from "../src/db/schema.js";
import type { RunContext } from "../src/db/shadow-queries.js";

export type Sqlite = InstanceType<typeof Database>;

export function openShadowDb(): Sqlite {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  return db;
}

export function insertRun(
  db: Sqlite,
  opts: {
    runKey?: string;
    sessionDate?: string;
    decisionAt?: string | null;
    mode?: "rebalance" | "stop";
    entryEligible?: boolean;
  } = {},
): RunContext {
  const runKey = opts.runKey ?? "run-1";
  const sessionDate = opts.sessionDate ?? "2026-06-18";
  const decisionAt = opts.decisionAt === undefined ? "2026-06-18T20:05:00.000Z" : opts.decisionAt;
  const mode = opts.mode ?? "rebalance";
  const entryEligible = opts.entryEligible ?? true;
  db.prepare(
    `INSERT INTO shadow_pipeline_runs
       (run_key, mode, session_date, started_at, decision_at, universe_snapshot_id,
        git_sha, contract_version, entry_eligible, input_hash, notes_json)
     VALUES (?, ?, ?, ?, ?, NULL, 'sha', 'shadow-v1', ?, ?, '{}')`,
  ).run(
    runKey,
    mode,
    sessionDate,
    `${sessionDate}T20:00:00.000Z`,
    decisionAt,
    entryEligible ? 1 : 0,
    decisionAt === null ? null : "hash",
  );
  const row = db
    .prepare(`SELECT id FROM shadow_pipeline_runs WHERE run_key = ?`)
    .get(runKey) as { id: number };
  return {
    id: row.id,
    runKey,
    mode,
    sessionDate,
    startedAt: `${sessionDate}T20:00:00.000Z`,
    decisionAt,
    universeSnapshotId: null,
    entryEligible,
  };
}

export function insertCandidate(
  db: Sqlite,
  runId: number,
  opts: {
    ticker?: string;
    sleeve?: "MOMENTUM_MF" | "QUALITY_GARP" | "EARNINGS_CATALYST";
    status?: "ELIGIBLE" | "WATCH" | "ABSTAIN" | "REJECT";
    sector?: string | null;
    score?: number | null;
    rank?: number | null;
    entry?: number | null;
    stop?: number | null;
    target?: number | null;
    reason?: string;
    features?: Record<string, unknown>;
  } = {},
): number {
  const status = opts.status ?? "ELIGIBLE";
  const ticker = opts.ticker ?? "AAA";
  const sleeve = opts.sleeve ?? "MOMENTUM_MF";
  const sector = opts.sector === undefined ? "XLK" : opts.sector;
  const rank = opts.rank === undefined ? (status === "ELIGIBLE" ? 1 : null) : opts.rank;
  const entry = opts.entry === undefined ? (status === "ELIGIBLE" ? 100 : null) : opts.entry;
  const stop = opts.stop === undefined ? (status === "ELIGIBLE" ? 90 : null) : opts.stop;
  const target = opts.target === undefined ? (status === "ELIGIBLE" ? 120 : null) : opts.target;
  const info = db
    .prepare(
      `INSERT INTO shadow_candidates
         (run_id, policy_version, ticker, sleeve, status, sector, score, rank,
          entry_ref, stop_ref, target_ref, expiry_session_count, reason, features_json)
       VALUES (?, 'candidate-v1', ?, ?, ?, ?, ?, ?, ?, ?, ?, 3, ?, ?)`,
    )
    .run(
      runId,
      ticker,
      sleeve,
      status,
      sector,
      opts.score === undefined ? (status === "ELIGIBLE" ? 0.9 : null) : opts.score,
      rank,
      entry,
      stop,
      target,
      opts.reason ?? "TEST",
      JSON.stringify(opts.features ?? {}),
    );
  return Number(info.lastInsertRowid);
}

export function insertEvidence(
  db: Sqlite,
  opts: {
    source?: string;
    sourceKey?: string;
    kind?: string;
    subject?: string;
    sessionDate?: string;
    sourceUrl?: string;
    payload?: Record<string, unknown>;
    availableAt?: string;
    observedAt?: string;
  } = {},
): number {
  const sourceKey = opts.sourceKey ?? `key-${Math.random().toString(36).slice(2)}`;
  const info = db
    .prepare(
      `INSERT INTO shadow_evidence
         (source, source_key, revision, kind, subject, session_date, available_at,
          observed_at, source_url, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.source ?? "SEC",
      sourceKey,
      `rev-${sourceKey}`,
      opts.kind ?? "SEC_8K",
      opts.subject ?? "AAA",
      opts.sessionDate ?? "2026-06-18",
      opts.availableAt ?? "2026-06-18T12:00:00.000Z",
      opts.observedAt ?? "2026-06-18T12:00:00.000Z",
      opts.sourceUrl ?? "https://www.sec.gov/Archives/edgar/data/1/0001-26-000001.htm",
      JSON.stringify(opts.payload ?? { title: "8-K", accession: "0001-26-000001" }),
    );
  return Number(info.lastInsertRowid);
}

export function linkCandidateEvidence(db: Sqlite, candidateId: number, evidenceId: number): void {
  db.prepare(
    `INSERT OR IGNORE INTO shadow_candidate_evidence (candidate_id, evidence_id) VALUES (?, ?)`,
  ).run(candidateId, evidenceId);
}

export function insertBook(db: Sqlite, bookKey = "shadow-us-v1", initialCashCents = 2_500_000): number {
  const info = db
    .prepare(
      `INSERT INTO shadow_books (book_key, policy_version, initial_cash_cents, last_run_id)
       VALUES (?, 'shadow-risk-v1', ?, NULL)`,
    )
    .run(bookKey, initialCashCents);
  return Number(info.lastInsertRowid);
}

export function insertRiskDecision(
  db: Sqlite,
  bookId: number,
  candidateId: number,
  opts: {
    decision?: "APPROVE" | "REJECT" | "ABSTAIN";
    reason?: string;
    quantity?: number;
    riskCents?: number;
    notionalCents?: number;
    checks?: Record<string, unknown>;
  } = {},
): number {
  const decision = opts.decision ?? "APPROVE";
  const approved = decision === "APPROVE";
  const info = db
    .prepare(
      `INSERT INTO shadow_risk_decisions
         (book_id, candidate_id, policy_version, decision, reason, quantity,
          risk_cents, notional_cents, checks_json)
       VALUES (?, ?, 'shadow-risk-v1', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      bookId,
      candidateId,
      decision,
      opts.reason ?? (approved ? "APPROVED" : "TEST"),
      approved ? (opts.quantity ?? 2) : 0,
      approved ? (opts.riskCents ?? 2_000) : 0,
      approved ? (opts.notionalCents ?? 20_000) : 0,
      JSON.stringify(opts.checks ?? { scale: 1 }),
    );
  return Number(info.lastInsertRowid);
}

export function insertOrder(
  db: Sqlite,
  args: {
    riskDecisionId: number;
    bookId: number;
    ticker: string;
    sector?: string;
    quantity?: number;
    status?: "PENDING" | "FILLED" | "CANCELLED" | "EXPIRED";
  },
): number {
  const status = args.status ?? "FILLED";
  const info = db
    .prepare(
      `INSERT INTO shadow_orders
         (risk_decision_id, book_id, ticker, sector, eligible_after, event_key, status,
          quantity, stop_ref, reserved_cash_cents, reserved_risk_cents, reason)
       VALUES (?, ?, ?, ?, '2026-06-18T20:05:00.000Z', NULL, ?, ?, 90, ?, ?, NULL)`,
    )
    .run(
      args.riskDecisionId,
      args.bookId,
      args.ticker,
      args.sector ?? "XLK",
      status,
      args.quantity ?? 2,
      status === "PENDING" ? 20_000 : 0,
      status === "PENDING" ? 2_000 : 0,
    );
  return Number(info.lastInsertRowid);
}

export function insertLot(
  db: Sqlite,
  args: {
    orderId: number;
    bookId: number;
    ticker: string;
    sector?: string;
    status?: "OPEN" | "CLOSED";
    quantity?: number;
    entrySession?: string;
    entryPrice?: number;
    initialStop?: number;
    trailingStop?: number;
    peakClose?: number;
    exitDecisionSession?: string | null;
    exitKnownAt?: string | null;
    exitReason?: "TRAILING_STOP" | "MAX_HOLD" | null;
    exitSession?: string | null;
    exitPrice?: number | null;
  },
): number {
  const status = args.status ?? "OPEN";
  const entryPrice = args.entryPrice ?? 100;
  const initialStop = args.initialStop ?? 90;
  const exitSession = status === "CLOSED" ? (args.exitSession ?? "2026-06-25") : null;
  const exitKnownAt =
    status === "CLOSED" ? (args.exitKnownAt ?? "2026-06-25T20:05:00.000Z") : (args.exitKnownAt ?? null);
  const exitReason =
    status === "CLOSED" ? (args.exitReason ?? "TRAILING_STOP") : (args.exitReason ?? null);
  const exitPrice = status === "CLOSED" ? (args.exitPrice ?? 105) : null;
  const info = db
    .prepare(
      `INSERT INTO shadow_lots
         (order_id, book_id, ticker, sector, status, quantity, entry_session, entry_price,
          initial_stop, trailing_stop, peak_close, last_evaluated_session,
          exit_decision_session, exit_known_at, exit_reason, exit_session, exit_price)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      args.orderId,
      args.bookId,
      args.ticker,
      args.sector ?? "XLK",
      status,
      args.quantity ?? 2,
      args.entrySession ?? "2026-06-18",
      entryPrice,
      initialStop,
      args.trailingStop ?? initialStop,
      args.peakClose ?? entryPrice,
      args.entrySession ?? "2026-06-18",
      args.exitDecisionSession ?? (exitKnownAt === null ? null : (exitSession ?? null)),
      exitKnownAt,
      exitReason,
      exitSession,
      exitPrice,
    );
  return Number(info.lastInsertRowid);
}

export function insertFill(
  db: Sqlite,
  args: {
    lotId: number;
    runId: number;
    sessionDate: string;
    side: "BUY" | "SELL";
    price: number;
    quantity: number;
  },
): void {
  const notional = Math.round(args.price * args.quantity * 100);
  db.prepare(
    `INSERT INTO shadow_fills
       (lot_id, applied_run_id, session_date, side, price, quantity, cash_delta_cents)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    args.lotId,
    args.runId,
    args.sessionDate,
    args.side,
    args.price,
    args.quantity,
    args.side === "BUY" ? -notional : notional,
  );
}

export function insertBars(
  db: Sqlite,
  runId: number,
  ticker: string,
  bars: Array<{ date: string; open: number; high: number; low: number; close: number }>,
): void {
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO shadow_run_bars
       (run_id, ticker, session_date, open, high, low, close, volume)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1000000)`,
  );
  for (const b of bars) {
    stmt.run(runId, ticker, b.date, b.open, b.high, b.low, b.close);
  }
}

export function insertMark(
  db: Sqlite,
  bookId: number,
  runId: number,
  opts: {
    status?: "OK" | "UNPRICED";
    cashCents?: number;
    equityCents?: number;
    heat?: number;
    grossCents?: number;
    unpricedTickers?: string[];
  } = {},
): void {
  const status = opts.status ?? "OK";
  const equity = status === "OK" ? (opts.equityCents ?? 2_500_000) : null;
  db.prepare(
    `INSERT INTO shadow_book_marks
       (book_id, run_id, cash_cents, equity_cents, heat, status, details_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    bookId,
    runId,
    opts.cashCents ?? 2_450_000,
    equity,
    status === "OK" ? (opts.heat ?? 0) : null,
    status,
    JSON.stringify({
      grossCents: opts.grossCents ?? 0,
      unpricedTickers: opts.unpricedTickers ?? [],
    }),
  );
}

export function insertStage(
  db: Sqlite,
  runId: number,
  stage: string,
  status: string,
  startedAt: string,
  finishedAt: string | null = startedAt,
): void {
  db.prepare(
    `INSERT INTO shadow_stage_attempts
       (run_id, stage, attempt, status, started_at, finished_at, reason, details_json)
     VALUES (?, ?, 1, ?, ?, ?, NULL, '{}')`,
  ).run(runId, stage, status, startedAt, finishedAt);
}

export interface BriefingFixture {
  run: RunContext;
  candidateId: number;
  bookId: number;
  run5: RunContext;
}

/** Seed one sealed shadow run with a complete public briefing projection. */
export function seedShadowBriefingFixture(
  db: Sqlite,
  opts: { sessionDate?: string; latestQqq?: string; decisionAt?: string } = {},
): BriefingFixture {
  const sessionDate = opts.sessionDate ?? "2026-06-18";
  const decisionAt = opts.decisionAt ?? "2026-06-18T20:05:00.000Z";
  insertDailyPrices(db, "QQQ", [
    {
      date: opts.latestQqq ?? sessionDate,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 1_000_000,
    },
  ]);
  const run = insertRun(db, { runKey: "run-brief", sessionDate, decisionAt });
  insertStage(db, run.id, "capture", "OK", "2026-06-18T20:00:00.000Z", "2026-06-18T20:00:01.000Z");
  insertStage(db, run.id, "seal", "OK", "2026-06-18T20:01:00.000Z", "2026-06-18T20:01:01.000Z");
  setPipelineState(
    db,
    "shadow:ingest_receipt",
    JSON.stringify({
      invocationId: "inv-1",
      sessionDate,
      completedAt: "2026-06-18T20:04:00.000Z",
      source: "FETCHED",
      fallback: false,
      legacyStale: false,
    }),
  );
  db.prepare(
    `INSERT INTO shadow_regime_daily
       (run_id, policy_version, state, score, breadth_coverage, metrics_json, reasons_json)
     VALUES (?, 'us-regime-v1', 'RISK_ON', 2, 0.82, '{}', ?)`,
  ).run(run.id, JSON.stringify(["BREADTH_OK", "<img src=x onerror=alert(1)>"]));

  const candidateId = insertCandidate(db, run.id, {
    ticker: "AAA",
    status: "ELIGIBLE",
    rank: 1,
    score: 0.91,
    reason: "MOMENTUM<svg/onload=alert(1)>",
  });
  insertCandidate(db, run.id, { ticker: "BBB", status: "WATCH", rank: null, score: 0.4 });
  insertCandidate(db, run.id, { ticker: "CCC", status: "ABSTAIN", rank: null, score: null });
  const secEvidence = insertEvidence(db, {
    source: "SEC",
    sourceKey: "sec-pub",
    kind: "SEC_8K",
    subject: "AAA",
    sourceUrl: "https://www.sec.gov/Archives/edgar/data/1/doc.htm",
  });
  linkCandidateEvidence(db, candidateId, secEvidence);
  const badEvidence = insertEvidence(db, {
    source: "SEC",
    sourceKey: "sec-bad",
    kind: "SEC_8K",
    subject: "AAA",
    sourceUrl: "javascript:alert(1)",
  });
  linkCandidateEvidence(db, candidateId, badEvidence);
  const finraEvidence = insertEvidence(db, {
    source: "FINRA",
    sourceKey: "finra-pub",
    kind: "FINRA_SHORT",
    subject: "AAA",
    sourceUrl: "https://cdn.finra.org/equity/regsho/daily/x.txt",
  });
  linkCandidateEvidence(db, candidateId, finraEvidence);

  db.prepare(
    `INSERT INTO shadow_candidate_theses
       (candidate_id, provider, model, prompt_version, input_hash, created_at, status,
        thesis_json, usage_json, error_code)
     VALUES (?, 'fake', 'm1', 'shadow-thesis-v1', 'hash', '2026-06-18T20:05:00.000Z', 'OK', ?, '{}', NULL)`,
  ).run(
    candidateId,
    JSON.stringify({
      summary: "PRIVATE MODEL THESIS TEXT MUST NOT BE PUBLIC",
      claims: [{ text: "PRIVATE CLAIM", evidenceIds: [secEvidence] }],
      risks: [{ text: "PRIVATE RISK", evidenceIds: [secEvidence] }],
      invalidation: "PRIVATE INVALIDATION",
      proposedAction: "ADD",
      missingInputs: [],
      confidence: "HIGH",
    }),
  );

  const bookId = insertBook(db);
  insertMark(db, bookId, run.id, {
    status: "OK",
    cashCents: 2_450_000,
    equityCents: 2_500_000,
    heat: 0.012,
    grossCents: 125_000,
  });
  insertRiskDecision(db, bookId, candidateId, {
    decision: "APPROVE",
    notionalCents: 100_000,
  });
  insertRiskDecision(db, bookId, candidateId + 1, {
    decision: "REJECT",
    reason: "OUT_OF_SCOPE<tag>",
  });
  db.prepare(
    `INSERT INTO shadow_signal_outcomes
       (candidate_id, book_id, evaluated_run_id, outcome_version, horizon, observed_session,
        status, ticker_return, qqq_return, excess_return, realized_r, mfe_r, mae_r, exit_reason)
     VALUES (?, ?, ?, 'shadow-outcome-v1', 5, '2026-06-25', 'SCORED', 0.1, 0.05, 0.05, NULL, NULL, NULL, NULL)`,
  ).run(candidateId, bookId, run.id);
  const run5 = insertRun(db, { runKey: "run-brief-5", sessionDate: "2026-06-25" });
  return { run, candidateId, bookId, run5 };
}
