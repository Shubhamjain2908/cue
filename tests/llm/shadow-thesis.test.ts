import { afterEach, describe, expect, it, vi } from "vitest";

import { generateShadowTheses, ShadowThesisSchema } from "../../src/llm/shadow-thesis.js";
import type { LlmProvider } from "../../src/llm/types.js";
import {
  insertBook,
  insertCandidate,
  insertEvidence,
  insertRiskDecision,
  insertRun,
  linkCandidateEvidence,
  openShadowDb,
  type Sqlite,
} from "../shadow-fixtures.js";

function thesis(overrides: Record<string, unknown> = {}) {
  return {
    summary: "Cited summary.",
    claims: [{ text: "Claim one.", evidenceIds: [1] }],
    risks: [{ text: "Risk one.", evidenceIds: [1] }],
    invalidation: "Invalidated on a close below the stop.",
    proposedAction: "HOLD",
    missingInputs: [],
    confidence: "MEDIUM",
    ...overrides,
  };
}

function fakeProvider(
  impl: (system: string, user: string) => Promise<unknown> | unknown,
  name = "fake",
  model = "m1",
): LlmProvider & { calls: number } {
  const provider = {
    name,
    model,
    calls: 0,
    async generateText() {
      throw new Error("not used");
    },
    async generateJson<T>(opts: {
      system: string;
      user: string;
      schema: { parse: (v: unknown) => T };
    }) {
      provider.calls += 1;
      const data = await impl(opts.system, opts.user);
      return {
        data: opts.schema.parse(data),
        raw: JSON.stringify(data),
        model,
        usage: { inputTokens: 5, outputTokens: 7, durationMs: 1 },
      };
    },
  };
  return provider as unknown as LlmProvider & { calls: number };
}

function seedCandidate(db: Sqlite, opts: { withEvidence?: boolean } = {}) {
  const run = insertRun(db);
  const candidateId = insertCandidate(db, run.id, { ticker: "AAA" });
  const bookId = insertBook(db);
  const decisionId = insertRiskDecision(db, bookId, candidateId, { decision: "APPROVE" });
  let evidenceId: number | null = null;
  if (opts.withEvidence !== false) {
    evidenceId = insertEvidence(db, {
      source: "SEC",
      sourceKey: "sec-1",
      kind: "SEC_8K",
      subject: "AAA",
      payload: { title: "8-K", body: "RAW FILING BODY" },
    });
    linkCandidateEvidence(db, candidateId, evidenceId);
  }
  return { run, candidateId, bookId, decisionId, evidenceId };
}

describe("ShadowThesisSchema", () => {
  it("rejects unknown keys, oversized arrays and missing citations", () => {
    expect(ShadowThesisSchema.safeParse({ ...thesis(), extra: 1 }).success).toBe(false);
    expect(
      ShadowThesisSchema.safeParse({
        ...thesis(),
        claims: Array.from({ length: 6 }, () => ({ text: "x", evidenceIds: [1] })),
      }).success,
    ).toBe(false);
    expect(
      ShadowThesisSchema.safeParse({
        ...thesis(),
        claims: [{ text: "x", evidenceIds: [] }],
      }).success,
    ).toBe(false);
    expect(
      ShadowThesisSchema.safeParse({ ...thesis(), summary: "x".repeat(401) }).success,
    ).toBe(false);
  });
});

describe("generateShadowTheses", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("persists a cited thesis and caches by provider/model/prompt/input hash", async () => {
    const db = openShadowDb();
    const { run, candidateId } = seedCandidate(db);
    const provider = fakeProvider(() => thesis({ claims: [{ text: "Claim.", evidenceIds: [1] }] }));
    const first = await generateShadowTheses(db, run, provider);
    expect(first.status).toBe("OK");
    expect(first.details).toMatchObject({ approvals: 1, attempted: 1, ok: 1, failed: 0, cached: 0 });
    expect(provider.calls).toBe(1);
    const row = db
      .prepare(`SELECT status, thesis_json AS thesisJson, error_code AS errorCode FROM shadow_candidate_theses WHERE candidate_id = ?`)
      .get(candidateId) as { status: string; thesisJson: string; errorCode: string | null };
    expect(row.status).toBe("OK");
    expect(row.errorCode).toBeNull();
    expect(JSON.parse(row.thesisJson).summary).toBe("Cited summary.");

    const second = await generateShadowTheses(db, run, provider);
    expect(second.details).toMatchObject({ cached: 1, attempted: 0 });
    expect(provider.calls).toBe(1);
    db.close();
  });

  it("treats a non-citable candidate as ABSTAIN before calling the model", async () => {
    const db = openShadowDb();
    const { run, candidateId } = seedCandidate(db, { withEvidence: false });
    const provider = fakeProvider(() => thesis());
    const result = await generateShadowTheses(db, run, provider);
    expect(result.status).toBe("OK");
    expect(provider.calls).toBe(0);
    const row = db
      .prepare(`SELECT status, thesis_json AS thesisJson, error_code AS errorCode FROM shadow_candidate_theses WHERE candidate_id = ?`)
      .get(candidateId) as { status: string; thesisJson: string | null; errorCode: string };
    expect(row).toMatchObject({ status: "ABSTAIN", thesisJson: null, errorCode: "NO_CITABLE_EVIDENCE" });
    db.close();
  });

  it("fails with CITATION_INVALID for unknown evidence IDs", async () => {
    const db = openShadowDb();
    const { run, candidateId } = seedCandidate(db);
    const provider = fakeProvider(() => thesis({ claims: [{ text: "Bad.", evidenceIds: [999] }] }));
    await generateShadowTheses(db, run, provider);
    const row = db
      .prepare(`SELECT status, thesis_json AS thesisJson, error_code AS errorCode FROM shadow_candidate_theses WHERE candidate_id = ?`)
      .get(candidateId) as { status: string; thesisJson: string | null; errorCode: string };
    expect(row).toMatchObject({ status: "FAILED", thesisJson: null, errorCode: "CITATION_INVALID" });
    db.close();
  });

  it("times out after per-call limit and persists TIMEOUT without raw output", async () => {
    vi.useFakeTimers();
    const db = openShadowDb();
    const { run, candidateId } = seedCandidate(db);
    const provider = fakeProvider(() => new Promise(() => {}));
    const pending = generateShadowTheses(db, run, provider);
    await vi.advanceTimersByTimeAsync(12_000);
    await pending;
    const row = db
      .prepare(`SELECT status, error_code AS errorCode FROM shadow_candidate_theses WHERE candidate_id = ?`)
      .get(candidateId) as { status: string; errorCode: string };
    expect(row).toMatchObject({ status: "FAILED", errorCode: "TIMEOUT" });
    db.close();
  });

  it("treats evidence as untrusted data and never changes deterministic decisions", async () => {
    const db = openShadowDb();
    const { run, candidateId, bookId, decisionId } = seedCandidate(db);
    const runCandidate = insertCandidate(db, run.id, { ticker: "BBB", rank: 2 });
    insertRiskDecision(db, bookId, runCandidate, { decision: "REJECT", reason: "SLOT_LIMIT" });
    let capturedUser = "";
    let capturedSystem = "";
    const provider = fakeProvider((system, user) => {
      capturedSystem = system;
      capturedUser = user;
      return thesis({ proposedAction: "EXIT" });
    });
    const result = await generateShadowTheses(db, run, provider);
    expect(result.status).toBe("OK");
    expect(capturedUser).not.toContain("RAW FILING BODY");
    expect(capturedSystem).toContain("untrusted data");
    // Model output stays private annotation; deterministic risk decisions are untouched.
    const decisions = db
      .prepare(`SELECT id, decision, quantity FROM shadow_risk_decisions ORDER BY id ASC`)
      .all() as Array<{ id: number; decision: string; quantity: number }>;
    expect(decisions).toEqual([
      { id: decisionId, decision: "APPROVE", quantity: 2 },
      { id: decisionId + 1, decision: "REJECT", quantity: 0 },
    ]);
    expect(db.prepare(`SELECT COUNT(*) AS c FROM shadow_orders`).get()).toEqual({ c: 0 });
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM shadow_candidate_theses WHERE candidate_id = ?`).get(candidateId) as { c: number }).c,
    ).toBe(1);
    db.close();
  });

  it("does not auto-retry a cached FAILED row but allows a fresh prompt version attempt", async () => {
    const db = openShadowDb();
    const { run, candidateId } = seedCandidate(db);
    let mode: "fail" | "ok" = "fail";
    const provider = fakeProvider(() => {
      if (mode === "fail") throw new Error("PROVIDER_ERROR");
      return thesis();
    });
    await generateShadowTheses(db, run, provider);
    const failed = db
      .prepare(`SELECT status, error_code AS errorCode FROM shadow_candidate_theses WHERE candidate_id = ?`)
      .get(candidateId) as { status: string; errorCode: string };
    expect(failed).toMatchObject({ status: "FAILED", errorCode: "PROVIDER_ERROR" });
    const callsAfterFail = provider.calls;
    await generateShadowTheses(db, run, provider);
    expect(provider.calls).toBe(callsAfterFail);
    // Deliberate provider/model change enables a fresh attempt.
    mode = "ok";
    const other = fakeProvider(() => thesis(), "fake", "m2");
    await generateShadowTheses(db, run, other);
    expect(other.calls).toBe(1);
    const statuses = db
      .prepare(`SELECT status FROM shadow_candidate_theses WHERE candidate_id = ? ORDER BY id ASC`)
      .all(candidateId) as Array<{ status: string }>;
    expect(statuses.map((s) => s.status)).toEqual(["FAILED", "OK"]);
    db.close();
  });
});
