import { describe, expect, it } from "vitest";

import { reviewShadowPortfolio, SHADOW_REVIEW_VERSION } from "../../src/agents/portfolio-review.js";
import {
  insertBook,
  insertCandidate,
  insertLot,
  insertMark,
  insertOrder,
  insertRiskDecision,
  insertRun,
  openShadowDb,
  type Sqlite,
} from "../shadow-fixtures.js";

function makeThesisJson(proposedAction: string | null): string {
  return JSON.stringify({
    summary: "Summary.",
    claims: [{ text: "Claim.", evidenceIds: [1] }],
    risks: [{ text: "Risk.", evidenceIds: [1] }],
    invalidation: "Invalidation.",
    proposedAction,
    missingInputs: [],
    confidence: "LOW",
  });
}

function setup(db: Sqlite) {
  const run = insertRun(db);
  const candidateId = insertCandidate(db, run.id, { ticker: "AAA" });
  const bookId = insertBook(db);
  const decisionId = insertRiskDecision(db, bookId, candidateId, { decision: "APPROVE" });
  const orderId = insertOrder(db, { riskDecisionId: decisionId, bookId, ticker: "AAA" });
  const lotId = insertLot(db, { orderId, bookId, ticker: "AAA" });
  return { run, candidateId, bookId, decisionId, orderId, lotId };
}

describe("reviewShadowPortfolio", () => {
  it("records proposed action from a validated current thesis while effective stays HOLD", () => {
    const db = openShadowDb();
    const { run, candidateId, bookId, orderId, lotId } = setup(db);
    insertMark(db, bookId, run.id, { status: "OK" });
    db.prepare(
      `INSERT INTO shadow_candidate_theses
         (candidate_id, provider, model, prompt_version, input_hash, created_at, status,
          thesis_json, usage_json, error_code)
       VALUES (?, 'fake', 'm1', 'shadow-thesis-v1', 'hash', '2026-06-18T20:05:00.000Z', 'OK', ?, '{}', NULL)`,
    ).run(candidateId, makeThesisJson("EXIT"));

    const result = reviewShadowPortfolio(db, run);
    expect(result.status).toBe("OK");
    expect(result.details).toMatchObject({ lots: 1, written: 1 });
    const row = db
      .prepare(
        `SELECT proposed_action AS proposed, effective_action AS effective, reason,
                review_version AS version, evidence_json AS evidenceJson
         FROM shadow_portfolio_reviews WHERE lot_id = ?`,
      )
      .get(lotId) as {
      proposed: string;
      effective: string;
      reason: string;
      version: string;
      evidenceJson: string;
    };
    expect(row.proposed).toBe("EXIT");
    expect(row.effective).toBe("HOLD");
    expect(row.reason).toBe("HOLD_REVIEW_EXIT");
    expect(row.version).toBe(SHADOW_REVIEW_VERSION);
    const evidence = JSON.parse(row.evidenceJson) as Record<string, unknown>;
    expect(evidence.priceSession).toBe("2026-06-18");
    expect(evidence.lotId).toBe(lotId);
    // No lifecycle writes.
    expect(db.prepare(`SELECT status FROM shadow_lots WHERE id = ?`).get(lotId)).toEqual({ status: "OPEN" });
    expect(db.prepare(`SELECT status FROM shadow_orders WHERE id = ?`).get(orderId)).toEqual({ status: "FILLED" });
    db.close();
  });

  it("marks effective UNPRICED when the current mark is missing and keeps proposal null without a thesis", () => {
    const db = openShadowDb();
    const { run, lotId } = setup(db);
    reviewShadowPortfolio(db, run);
    const row = db
      .prepare(
        `SELECT proposed_action AS proposed, effective_action AS effective, reason
         FROM shadow_portfolio_reviews WHERE lot_id = ?`,
      )
      .get(lotId) as { proposed: string | null; effective: string; reason: string };
    expect(row).toEqual({ proposed: null, effective: "UNPRICED", reason: "MISSING_CURRENT_MARK" });
    db.close();
  });

  it("marks effective EXIT_PENDING when the ledger already has an exit trigger", () => {
    const db = openShadowDb();
    const run = insertRun(db);
    const candidateId = insertCandidate(db, run.id, { ticker: "AAA" });
    const bookId = insertBook(db);
    const decisionId = insertRiskDecision(db, bookId, candidateId, { decision: "APPROVE" });
    const orderId = insertOrder(db, { riskDecisionId: decisionId, bookId, ticker: "AAA" });
    const lotId = insertLot(db, {
      orderId,
      bookId,
      ticker: "AAA",
      exitDecisionSession: "2026-06-18",
      exitKnownAt: "2026-06-18T20:05:00.000Z",
      exitReason: "TRAILING_STOP",
    });
    insertMark(db, bookId, run.id, { status: "OK" });
    reviewShadowPortfolio(db, run);
    const row = db
      .prepare(
        `SELECT effective_action AS effective, reason FROM shadow_portfolio_reviews WHERE lot_id = ?`,
      )
      .get(lotId) as { effective: string; reason: string };
    expect(row).toEqual({ effective: "EXIT_PENDING", reason: "LEDGER_EXIT_TRIGGER" });
    db.close();
  });

  it("ignores an invalid thesis and records no proposal", () => {
    const db = openShadowDb();
    const { run, candidateId, bookId, lotId } = setup(db);
    insertMark(db, bookId, run.id, { status: "OK" });
    db.prepare(
      `INSERT INTO shadow_candidate_theses
         (candidate_id, provider, model, prompt_version, input_hash, created_at, status,
          thesis_json, usage_json, error_code)
       VALUES (?, 'fake', 'm1', 'shadow-thesis-v1', 'hash', '2026-06-18T20:05:00.000Z', 'OK', ?, '{}', NULL)`,
    ).run(candidateId, JSON.stringify({ summary: "missing fields", proposedAction: "EXIT" }));
    reviewShadowPortfolio(db, run);
    const row = db
      .prepare(`SELECT proposed_action AS proposed, effective_action AS effective FROM shadow_portfolio_reviews WHERE lot_id = ?`)
      .get(lotId) as { proposed: string | null; effective: string };
    expect(row).toEqual({ proposed: null, effective: "HOLD" });
    db.close();
  });

  it("is idempotent on rerun and writes nothing when there is no book", () => {
    const db = openShadowDb();
    const { run } = setup(db);
    insertMark(
      db,
      (db.prepare(`SELECT id FROM shadow_books`).get() as { id: number }).id,
      run.id,
      { status: "OK" },
    );
    reviewShadowPortfolio(db, run);
    const second = reviewShadowPortfolio(db, run);
    expect(second.details).toMatchObject({ lots: 1, written: 0 });
    expect(db.prepare(`SELECT COUNT(*) AS c FROM shadow_portfolio_reviews`).get()).toEqual({ c: 1 });

    const run2 = insertRun(db, { runKey: "run-2", sessionDate: "2026-06-19" });
    const db2 = openShadowDb();
    const noBook = insertRun(db2, { runKey: "r" });
    expect(reviewShadowPortfolio(db2, noBook).details).toMatchObject({ lots: 0 });
    expect(reviewShadowPortfolio(db2, run2).status).toBe("OK");
    db.close();
    db2.close();
  });
});
