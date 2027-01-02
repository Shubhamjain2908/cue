/**
 * Shadow portfolio review (Phase 2 PR 15): review labels only, no lifecycle writes.
 */
import type { CueDatabase } from "../db/provider.js";
import { canonicalJson, type RunContext } from "../db/shadow-queries.js";
import { ShadowThesisSchema } from "../llm/shadow-thesis.js";
import { DEFAULT_SHADOW_BOOK_KEY } from "../strategies/paper-lifecycle.js";
import type { StageResult } from "./shadow-workflow.js";

export const SHADOW_REVIEW_VERSION = "shadow-review-v1";

type ProposedAction = "HOLD" | "ADD" | "TRIM" | "EXIT";
type EffectiveAction = "HOLD" | "EXIT_PENDING" | "UNPRICED";

interface OpenLotRow {
  id: number;
  ticker: string;
  entry_session: string;
  exit_decision_session: string | null;
  candidate_id: number | null;
}

function parseUnpricedTickers(detailsJson: string): Set<string> {
  try {
    const parsed = JSON.parse(detailsJson) as { unpricedTickers?: unknown };
    if (Array.isArray(parsed.unpricedTickers)) {
      return new Set(parsed.unpricedTickers.filter((t): t is string => typeof t === "string"));
    }
  } catch {
    // fall through to empty set
  }
  return new Set();
}

function currentThesisForTicker(
  db: CueDatabase,
  runId: number,
  ticker: string,
): { thesisId: number; candidateId: number; proposedAction: ProposedAction | null } | null {
  const rows = db
    .prepare(
      `SELECT t.id AS thesisId, t.candidate_id AS candidateId, t.thesis_json AS thesisJson
       FROM shadow_candidate_theses t
       JOIN shadow_candidates c ON c.id = t.candidate_id
       WHERE c.run_id = ? AND c.ticker = ? AND t.status = 'OK'
       ORDER BY t.id DESC`,
    )
    .all(runId, ticker) as Array<{ thesisId: number; candidateId: number; thesisJson: string }>;
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.thesisJson) as unknown;
    } catch {
      continue;
    }
    const validated = ShadowThesisSchema.safeParse(parsed);
    if (!validated.success) continue;
    return {
      thesisId: row.thesisId,
      candidateId: row.candidateId,
      proposedAction: validated.data.proposedAction,
    };
  }
  return null;
}

export function reviewShadowPortfolio(
  db: CueDatabase,
  run: RunContext,
  bookKey: string = DEFAULT_SHADOW_BOOK_KEY,
): StageResult {
  if (run.decisionAt === null) {
    return { status: "FAILED", reason: "UNSEALED_RUN" };
  }
  const book = db
    .prepare(`SELECT id FROM shadow_books WHERE book_key = ?`)
    .get(bookKey) as { id: number } | undefined;
  if (book === undefined) {
    return { status: "OK", details: { lots: 0 } };
  }

  const lots = db
    .prepare(
      `SELECT l.id AS id, l.ticker AS ticker, l.entry_session AS entry_session,
              l.exit_decision_session AS exit_decision_session,
              d.candidate_id AS candidate_id
       FROM shadow_lots l
       JOIN shadow_orders o ON o.id = l.order_id
       JOIN shadow_risk_decisions d ON d.id = o.risk_decision_id
       WHERE l.book_id = ? AND l.status = 'OPEN'
       ORDER BY l.id ASC`,
    )
    .all(book.id) as OpenLotRow[];

  const markRow = db
    .prepare(
      `SELECT run_id AS runId, status, details_json AS detailsJson
       FROM shadow_book_marks WHERE book_id = ? AND run_id = ?`,
    )
    .get(book.id, run.id) as
    | { runId: number; status: string; detailsJson: string }
    | undefined;
  const unpriced = new Set<string>();
  if (markRow === undefined) {
    for (const lot of lots) unpriced.add(lot.ticker);
  } else {
    if (markRow.status === "UNPRICED") {
      for (const lot of lots) unpriced.add(lot.ticker);
    }
    for (const ticker of parseUnpricedTickers(markRow.detailsJson)) {
      unpriced.add(ticker);
    }
  }

  const insert = db.prepare(
    `INSERT OR IGNORE INTO shadow_portfolio_reviews
       (lot_id, run_id, review_version, proposed_action, effective_action, reason, evidence_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );

  const tx = db.transaction(() => {
    let count = 0;
    for (const lot of lots) {
      const effective: EffectiveAction = unpriced.has(lot.ticker)
        ? "UNPRICED"
        : lot.exit_decision_session !== null
          ? "EXIT_PENDING"
          : "HOLD";
      const thesis = currentThesisForTicker(db, run.id, lot.ticker);
      const proposed: ProposedAction | null = thesis?.proposedAction ?? null;
      const reason =
        effective === "UNPRICED"
          ? "MISSING_CURRENT_MARK"
          : effective === "EXIT_PENDING"
            ? "LEDGER_EXIT_TRIGGER"
            : proposed !== null
              ? `HOLD_REVIEW_${proposed}`
              : "HOLD_NO_PROPOSAL";
      const evidence = {
        bookKey,
        bookId: book.id,
        priceSession: run.sessionDate,
        markStatus: markRow?.status ?? "MISSING",
        lotId: lot.id,
        ticker: lot.ticker,
        entrySession: lot.entry_session,
        candidateId: lot.candidate_id,
        thesisId: thesis?.thesisId ?? null,
        thesisCandidateId: thesis?.candidateId ?? null,
      };
      const info = insert.run(
        lot.id,
        run.id,
        SHADOW_REVIEW_VERSION,
        proposed,
        effective,
        reason,
        canonicalJson(evidence),
      );
      if (info.changes > 0) count += 1;
    }
    return count;
  });
  const count = tx();
  return { status: "OK", details: { lots: lots.length, written: count } };
}
