import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  collectSecEvents,
  getSecUserAgent,
  parseForm4,
  parseSecSubmissions,
  type SecFiling,
} from "../../src/ingestors/sec-events.js";
import type { RunContext } from "../../src/db/shadow-queries.js";
import { initSchema } from "../../src/db/schema.js";
import { importUniverseSnapshot } from "../../src/universe/snapshots.js";

const savedEnv = { ...process.env };
type SqliteConnection = InstanceType<typeof Database>;

const CIK = "0000320193";
const MAP_URL = "https://www.sec.gov/files/company_tickers.json";
const SUB_URL = `https://data.sec.gov/submissions/CIK${CIK}.json`;
const FACTS_URL = `https://data.sec.gov/api/xbrl/companyfacts/CIK${CIK}.json`;
const FORM4_URL =
  "https://www.sec.gov/Archives/edgar/data/320193/000032019326000002/form4.xml";

const TICKER_MAP_BODY = JSON.stringify({
  0: { cik_str: 320193, ticker: "AAA", title: "Apple Inc." },
});

const SUBMISSIONS_BODY = JSON.stringify({
  cik: "320193",
  filings: {
    recent: {
      form: ["8-K", "4", "10-Q"],
      filingDate: ["2026-06-17", "2026-06-16", "2026-05-01"],
      reportDate: ["", "", ""],
      acceptanceDateTime: [
        "2026-06-17T16:00:00.000Z",
        "2026-06-16T16:00:00.000Z",
        "2026-05-01T16:00:00.000Z",
      ],
      accessionNumber: [
        "0000320193-26-000001",
        "0000320193-26-000002",
        "0000320193-26-000007",
      ],
      primaryDocument: ["doc8k.htm", "xslF345X05/form4.xml", "q.htm"],
      items: ["2.02,9.01", "", ""],
    },
  },
});

const FORM4_XML = `<?xml version="1.0"?>
<ownershipDocument>
  <issuer><issuerCik>0000320193</issuerCik><issuerName>Apple Inc.</issuerName></issuer>
  <reportingOwner>
    <reportingOwnerId><rptOwnerCik>0000123456</rptOwnerCik><rptOwnerName>Jane Doe</rptOwnerName></reportingOwnerId>
    <reportingOwnerRelationship><isDirector>0</isDirector><isOfficer>1</isOfficer><officerTitle>CEO</officerTitle></reportingOwnerRelationship>
  </reportingOwner>
  <nonDerivativeTable>
    <nonDerivativeTransaction>
      <transactionDate><value>2026-06-16</value></transactionDate>
      <transactionCoding><transactionCode>P</transactionCode></transactionCoding>
      <transactionAmounts>
        <transactionShares><value>100</value></transactionShares>
        <transactionPricePerShare><value>50</value></transactionPricePerShare>
        <transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode>
      </transactionAmounts>
    </nonDerivativeTransaction>
  </nonDerivativeTable>
</ownershipDocument>`;

const FACTS_BODY = JSON.stringify({
  facts: {
    "us-gaap": {
      Revenues: {
        units: {
          USD: [
            {
              start: "2026-01-01",
              end: "2026-03-31",
              val: 1000,
              accn: "0000320193-26-000007",
              form: "10-Q",
              filed: "2026-05-01",
              fy: 2026,
              fp: "Q1",
            },
          ],
        },
      },
      Assets: {
        units: {
          USD: [
            {
              end: "2026-03-31",
              val: 5000,
              accn: "0000320193-26-000007",
              form: "10-Q",
              filed: "2026-05-01",
              fy: 2026,
              fp: "Q1",
            },
          ],
        },
      },
    },
  },
});

function openDb(): SqliteConnection {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  return db;
}

function setupRun(db: SqliteConnection, runKey = "run-1"): RunContext {
  const snapshotId = importUniverseSnapshot(db, {
    universeKey: "nasdaq100",
    effectiveFrom: "2026-05-20",
    knownAt: "2026-05-20T00:00:00.000Z",
    source: "test",
    members: [{ ticker: "AAA", sector: "XLK" }],
  });
  db.prepare(
    `INSERT INTO shadow_pipeline_runs
       (run_key, mode, session_date, started_at, decision_at, universe_snapshot_id, git_sha, contract_version, entry_eligible, input_hash, notes_json)
     VALUES (?, 'rebalance', '2026-06-18', '2026-06-18T20:00:00.000Z', '2026-06-18T20:05:00.000Z', ?, 'sha', 'shadow-v1', 1, 'hash', '{}')`,
  ).run(runKey, snapshotId);
  const runId = Number(
    (db.prepare(`SELECT id FROM shadow_pipeline_runs WHERE run_key = ?`).get(runKey) as { id: number }).id,
  );
  return {
    id: runId,
    runKey,
    mode: "rebalance",
    sessionDate: "2026-06-18",
    startedAt: "2026-06-18T20:00:00.000Z",
    decisionAt: "2026-06-18T20:05:00.000Z",
    universeSnapshotId: snapshotId,
    entryEligible: true,
  };
}

function standardGet(overrides: Record<string, () => { status: number; body: string; headers: Record<string, string> }> = {}) {
  return vi.fn(async (url: string) => {
    for (const [key, handler] of Object.entries(overrides)) {
      if (url.includes(key)) {
        return handler();
      }
    }
    if (url === MAP_URL) return { status: 200, body: TICKER_MAP_BODY, headers: {} };
    if (url === SUB_URL) return { status: 200, body: SUBMISSIONS_BODY, headers: {} };
    if (url === FORM4_URL) return { status: 200, body: FORM4_XML, headers: {} };
    if (url === FACTS_URL) return { status: 200, body: FACTS_BODY, headers: {} };
    return { status: 404, body: "", headers: {} };
  });
}

const NOW = () => new Date("2026-06-18T20:05:00.000Z");

beforeEach(() => {
  Object.assign(process.env, savedEnv);
  process.env.POLYGON_API_KEY = "p";
  process.env.TELEGRAM_BOT_TOKEN = "t";
  process.env.TELEGRAM_CHAT_ID = "c";
  process.env.LLM_PROVIDER = "mock";
  process.env.CUE_SHADOW_SEC = "1";
  delete process.env.CUE_SHADOW_SEC_FACTS;
  process.env.CUE_SEC_USER_AGENT = "CueResearch/1.0 ops@cueapp.io";
});

afterEach(() => {
  Object.assign(process.env, savedEnv);
});

describe("SEC parsers", () => {
  const filing: SecFiling = {
    cik: CIK,
    accession: "0000320193-26-000002",
    form: "4",
    filingDate: "2026-06-16",
    acceptedAt: "2026-06-16T16:00:00.000Z",
    primaryDocument: "xslF345X05/form4.xml",
    items: [],
    sourceUrl: FORM4_URL,
  };

  it("parses submissions with exact items tokens and archive URLs", () => {
    const filings = parseSecSubmissions(JSON.parse(SUBMISSIONS_BODY));
    expect(filings).toHaveLength(3);
    expect(filings[0]).toMatchObject({
      cik: CIK,
      form: "8-K",
      filingDate: "2026-06-17",
      items: ["2.02", "9.01"],
    });
    expect(filings[0]!.acceptedAt).toBe("2026-06-17T16:00:00.000Z");
    expect(filings[0]!.sourceUrl).toBe(
      "https://www.sec.gov/Archives/edgar/data/320193/000032019326000001/doc8k.htm",
    );
  });

  it("rejects misaligned submissions columns", () => {
    const body = JSON.parse(SUBMISSIONS_BODY) as {
      filings: { recent: Record<string, string[]> };
    };
    body.filings.recent.form = ["8-K"];
    expect(() => parseSecSubmissions(body)).toThrow(/not aligned/);
  });

  it("parses Form 4 code-P acquired purchases", () => {
    const purchases = parseForm4(FORM4_XML, filing);
    expect(purchases).toHaveLength(1);
    expect(purchases[0]).toMatchObject({
      issuerCik: CIK,
      accession: filing.accession,
      tradeDate: "2026-06-16",
      ownerCiks: ["0000123456"],
      shares: 100,
      price: 50,
    });
    expect(purchases[0]!.transactionKey).toBe("2026-06-16|100|50|1");
  });

  it("rejects DOCTYPE/ENTITY XML and issuerCik mismatches", () => {
    const doctype = `<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>${FORM4_XML}`;
    expect(() => parseForm4(doctype, filing)).toThrow(/DOCTYPE/);
    const mismatch = FORM4_XML.replace("0000320193", "0000999999");
    expect(() => parseForm4(mismatch, filing)).toThrow(/issuerCik/);
  });

  it("ignores sales and grants", () => {
    const saleXml = FORM4_XML.replace("<transactionCode>P</transactionCode>", "<transactionCode>S</transactionCode>");
    expect(parseForm4(saleXml, filing)).toEqual([]);
    const wrongCode = FORM4_XML.replace(
      "<transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode>",
      "<transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode>",
    );
    expect(parseForm4(wrongCode, filing)).toEqual([]);
  });

  it("validates the operator User-Agent", () => {
    expect(getSecUserAgent({ CUE_SEC_USER_AGENT: "CueResearch/1.0 ops@cueapp.io" })).toBe(
      "CueResearch/1.0 ops@cueapp.io",
    );
    expect(getSecUserAgent({})).toBeNull();
    expect(getSecUserAgent({ CUE_SEC_USER_AGENT: "you@example.com" })).toBeNull();
    expect(getSecUserAgent({ CUE_SEC_USER_AGENT: "Ops contact@cueapp.io" })).toBeNull();
  });
});

describe("collectSecEvents", () => {
  it("skips with no request when the User-Agent is missing", async () => {
    delete process.env.CUE_SEC_USER_AGENT;
    const db = openDb();
    const run = setupRun(db);
    const get = vi.fn();
    const result = await collectSecEvents(db, run, { now: NOW, get, paceMs: 0 });
    expect(result.status).toBe("SKIPPED");
    expect(result.reason).toBe("SEC_USER_AGENT_INVALID");
    expect(get).not.toHaveBeenCalled();
    const receipts = db
      .prepare(`SELECT status FROM shadow_feed_receipts WHERE source = 'SEC'`)
      .all() as Array<{ status: string }>;
    expect(receipts.map((r) => r.status)).toEqual(["DISABLED"]);
    db.close();
  });

  it("stores scan, 8-K, Form 4 and company-fact evidence", async () => {
    process.env.CUE_SHADOW_SEC_FACTS = "1";
    const db = openDb();
    const run = setupRun(db);
    const get = standardGet();
    const result = await collectSecEvents(db, run, { now: NOW, get, paceMs: 0 });
    expect(result.status).toBe("OK");
    const rows = db
      .prepare(`SELECT id, kind, subject, payload_json FROM shadow_evidence WHERE source = 'SEC' ORDER BY id`)
      .all() as Array<{ id: number; kind: string; subject: string; payload_json: string }>;
    const kinds = rows.map((r) => r.kind);
    expect(kinds).toEqual(
      expect.arrayContaining(["SEC_SCAN", "SEC_8K", "SEC_FORM4", "SEC_FACT"]),
    );
    const scan = rows.find((r) => r.kind === "SEC_SCAN")!;
    const scanPayload = JSON.parse(scan.payload_json) as Record<string, unknown>;
    expect(scanPayload.complete).toBe(true);
    expect(scan).toMatchObject({ subject: "AAA" });

    const eightK = rows.find((r) => r.kind === "SEC_8K")!;
    const eightKPayload = JSON.parse(eightK.payload_json) as Record<string, unknown>;
    expect(eightKPayload.highRiskItems).toEqual([]);
    expect(eightKPayload.eventItems).toEqual(["2.02"]);

    const form4 = rows.find((r) => r.kind === "SEC_FORM4")!;
    const form4Payload = JSON.parse(form4.payload_json) as Record<string, unknown>;
    expect(form4Payload).toMatchObject({
      shares: 100,
      price: 50,
      ownerCiks: ["0000123456"],
      accession: "0000320193-26-000002",
    });

    const facts = rows.filter((r) => r.kind === "SEC_FACT");
    expect(facts.length).toBeGreaterThanOrEqual(2);
    const factKinds = facts.map((f) => JSON.parse(f.payload_json) as Record<string, unknown>);
    expect(factKinds.some((p) => p.tag === "Revenues" && p.accn === "0000320193-26-000007")).toBe(true);
    expect(factKinds.some((p) => p.tag === "Assets" && p.start === null)).toBe(true);

    const receipts = db
      .prepare(`SELECT status, http_status FROM shadow_feed_receipts WHERE source = 'SEC'`)
      .all() as Array<{ status: string; http_status: number | null }>;
    expect(receipts.filter((r) => r.status === "OK").length).toBeGreaterThanOrEqual(4);
    expect(receipts.every((r) => r.http_status === 200)).toBe(true);
    db.close();
  });

  it("caches the ticker map by ET date across runs", async () => {
    const db = openDb();
    const run1 = setupRun(db, "run-1");
    const get = standardGet();
    await collectSecEvents(db, run1, { now: NOW, get, paceMs: 0 });
    expect(get.mock.calls.some((c) => String(c[0]) === MAP_URL)).toBe(true);

    get.mockClear();
    const run2 = setupRun(db, "run-2");
    const result = await collectSecEvents(db, run2, {
      now: () => new Date("2026-06-18T20:06:00.000Z"),
      get,
      paceMs: 0,
    });
    expect(result.status).toBe("OK");
    expect(get.mock.calls.some((c) => String(c[0]) === MAP_URL)).toBe(false);
    db.close();
  });

  it("falls back to index.json when the viewer XML document is unavailable", async () => {
    const db = openDb();
    const run = setupRun(db);
    const get = standardGet({
      "000032019326000002/form4.xml": () => ({ status: 404, body: "", headers: {} }),
      "000032019326000002/index.json": () => ({
        status: 200,
        body: JSON.stringify({ directory: { item: [{ name: "ownership.xml" }] } }),
        headers: {},
      }),
      "000032019326000002/ownership.xml": () => ({ status: 200, body: FORM4_XML, headers: {} }),
    });
    const result = await collectSecEvents(db, run, { now: NOW, get, paceMs: 0 });
    expect(result.status).toBe("OK");
    const form4 = db
      .prepare(`SELECT payload_json FROM shadow_evidence WHERE kind = 'SEC_FORM4'`)
      .get() as { payload_json: string };
    expect((JSON.parse(form4.payload_json) as Record<string, unknown>).shares).toBe(100);
    db.close();
  });

  it("marks an issuer scan incomplete when ownership XML is ambiguous", async () => {
    const db = openDb();
    const run = setupRun(db);
    const get = standardGet({
      "000032019326000002/form4.xml": () => ({ status: 404, body: "", headers: {} }),
      "000032019326000002/index.json": () => ({
        status: 200,
        body: JSON.stringify({
          directory: { item: [{ name: "a.xml" }, { name: "b.xml" }] },
        }),
        headers: {},
      }),
    });
    const result = await collectSecEvents(db, run, { now: NOW, get, paceMs: 0 });
    expect(result.status).toBe("FAILED");
    const scan = db
      .prepare(`SELECT payload_json FROM shadow_evidence WHERE kind = 'SEC_SCAN'`)
      .get() as { payload_json: string };
    const payload = JSON.parse(scan.payload_json) as Record<string, unknown>;
    expect(payload.complete).toBe(false);
    expect((payload.reasons as string[]).some((r) => r.includes("AMBIGUOUS_OWNERSHIP_XML"))).toBe(true);
    db.close();
  });

  it("stops for the invocation on HTTP 429 and records the failed receipt", async () => {
    const db = openDb();
    const run = setupRun(db);
    const get = standardGet({
      submissions: () => ({ status: 429, body: "", headers: { "retry-after": "30" } }),
    });
    const result = await collectSecEvents(db, run, { now: NOW, get, paceMs: 0 });
    expect(result.status).toBe("FAILED");
    expect(result.reason).toBe("SEC_ALL_ISSUERS_FAILED");
    const aborted = get.mock.calls.map((c) => String(c[0])).filter((u) => u === SUB_URL);
    expect(aborted).toHaveLength(1);
    const receipt = db
      .prepare(`SELECT status, http_status, reason FROM shadow_feed_receipts WHERE source='SEC' AND http_status = 429`)
      .get() as { status: string; http_status: number; reason: string };
    expect(receipt).toMatchObject({ status: "FAILED", http_status: 429, reason: "HTTP_429" });
    db.close();
  });

  it("does not refetch company facts when periodic filings are unchanged", async () => {
    process.env.CUE_SHADOW_SEC_FACTS = "1";
    const db = openDb();
    const run = setupRun(db);
    const get = standardGet({
      // Drop the 10-Q so only the first bootstrap fetches facts.
      submissions: () => ({
        status: 200,
        body: JSON.stringify({
          cik: "320193",
          filings: {
            recent: {
              form: ["8-K"],
              filingDate: ["2026-06-17"],
              reportDate: [""],
              acceptanceDateTime: ["2026-06-17T16:00:00.000Z"],
              accessionNumber: ["0000320193-26-000001"],
              primaryDocument: ["doc8k.htm"],
              items: ["2.02"],
            },
          },
        }),
        headers: {},
      }),
    });
    await collectSecEvents(db, run, { now: NOW, get, paceMs: 0 });
    expect(get.mock.calls.some((c) => String(c[0]) === FACTS_URL)).toBe(true);
    get.mockClear();
    const run2 = setupRun(db, "run-2");
    await collectSecEvents(db, run2, {
      now: () => new Date("2026-06-18T20:06:00.000Z"),
      get,
      paceMs: 0,
    });
    expect(get.mock.calls.some((c) => String(c[0]) === FACTS_URL)).toBe(false);
    db.close();
  });
});
