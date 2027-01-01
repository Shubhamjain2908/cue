/**
 * SEC EDGAR collectors (Phase 2 PR 12 + 13).
 * Ticker mapping, submissions, Form 4 XML and optional company facts.
 * All requests are sequential, budgeted and only run when CUE_SHADOW_SEC=1.
 */
import { XMLParser } from "fast-xml-parser";
import { z } from "zod";

import { formatEtYmd } from "../config/cue-timezone.js";
import { getShadowConfig } from "../config/index.js";
import { getPipelineState, setPipelineState } from "../db/queries.js";
import {
  putEvidence,
  putFeedReceipt,
  type RunContext,
} from "../db/shadow-queries.js";
import type { CueDatabase } from "../db/provider.js";
import {
  addCalendarDays,
  isoCalendarDaysBetween,
  isValidIsoDate,
} from "../shared/date-utils.js";
import type { FeedDeps } from "./shadow-http.js";

export interface SecStageResult {
  status: "OK" | "NOOP" | "STALE" | "DEGRADED" | "SKIPPED" | "FAILED";
  reason?: string;
  details?: Record<string, unknown>;
}

export interface SecFiling {
  cik: string;
  accession: string;
  form: string;
  filingDate: string;
  acceptedAt: string | null;
  primaryDocument: string;
  items: string[];
  sourceUrl: string;
}

export interface Form4Purchase {
  issuerCik: string;
  accession: string;
  tradeDate: string;
  ownerCiks: string[];
  shares: number;
  price: number;
  transactionKey: string;
}

export const SEC_TICKER_MAP_URL = "https://www.sec.gov/files/company_tickers.json";
export const SEC_FACTS_TAGS = [
  "RevenueFromContractWithCustomerExcludingAssessedTax",
  "Revenues",
  "SalesRevenueNet",
  "NetIncomeLoss",
  "NetCashProvidedByUsedInOperatingActivities",
  "PaymentsToAcquirePropertyPlantAndEquipment",
  "Assets",
  "Liabilities",
] as const;

const SEC_MAX_REQUESTS = 150;
const SEC_TIMEOUT_MS = 10_000;
const SEC_MAX_BYTES = 8 * 1024 * 1024;
const SEC_DEFAULT_PACE_MS = 250;
const SEC_WINDOW_DAYS = 13;
const TICKER_MAP_CACHE_KEY = "shadow:sec_ticker_map";
const TICKER_MAP_TTL_DAYS = 7;
const ACCESSION_RE = /^\d{10}-\d{2}-\d{6}$/;
const SAFE_BASENAME_RE = /^[A-Za-z0-9_.-]+$/;
const HIGH_RISK_ITEMS = new Set(["1.03", "2.06", "4.02"]);

const recentSchema = z
  .object({
    form: z.array(z.string()),
    filingDate: z.array(z.string()),
    reportDate: z.array(z.string()),
    acceptanceDateTime: z.array(z.string()),
    accessionNumber: z.array(z.string()),
    primaryDocument: z.array(z.string()),
    items: z.array(z.string()).optional(),
  })
  .passthrough();

export const SecSubmissionsSchema = z
  .object({
    cik: z.union([z.string(), z.number()]),
    filings: z.object({ recent: recentSchema }).passthrough(),
  })
  .passthrough();

export function padCik(raw: string | number): string | null {
  const digits = String(raw).trim();
  if (!/^\d{1,10}$/.test(digits)) {
    return null;
  }
  return digits.padStart(10, "0");
}

function unpaddedCik(cik: string): string {
  return cik.replace(/^0+/, "") || "0";
}

/** Parse a zone-qualified SEC acceptance timestamp; zone-less values return null. */
export function parseAcceptanceDateTime(raw: string): string | null {
  const value = raw.trim();
  if (value.length === 0) {
    return null;
  }
  if (!/(Z|[+-]\d{2}:?\d{2})$/.test(value)) {
    return null;
  }
  const normalized = value.replace(" ", "T");
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) {
    return null;
  }
  const iso = new Date(ms).toISOString();
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(iso) ? iso : null;
}

function splitItems(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function archiveBase(cik: string, accession: string): string {
  const accNoDashes = accession.replace(/-/g, "");
  return `https://www.sec.gov/Archives/edgar/data/${unpaddedCik(cik)}/${accNoDashes}/`;
}

function primaryDocPath(document: string): string {
  const trimmed = document.trim().replace(/^\/+/, "");
  if (trimmed.length === 0 || trimmed.includes("..") || /^[a-z]+:/i.test(trimmed)) {
    return "";
  }
  return trimmed;
}

function filingSourceUrl(cik: string, accession: string, document: string): string {
  return `${archiveBase(cik, accession)}${primaryDocPath(document)}`;
}

/** Parse submissions JSON into normalized filings. Throws when columns are misaligned. */
export function parseSecSubmissions(body: unknown): SecFiling[] {
  const parsed = SecSubmissionsSchema.parse(body);
  const cik = padCik(parsed.cik);
  if (cik === null) {
    throw new Error("SEC submissions: invalid cik");
  }
  const recent = parsed.filings.recent;
  const columnLengths = [
    recent.form.length,
    recent.filingDate.length,
    recent.reportDate.length,
    recent.acceptanceDateTime.length,
    recent.accessionNumber.length,
    recent.primaryDocument.length,
    recent.items?.length ?? recent.form.length,
  ];
  if (new Set(columnLengths).size !== 1) {
    throw new Error("SEC submissions: recent columns are not aligned");
  }
  const out: SecFiling[] = [];
  for (let i = 0; i < recent.form.length; i++) {
    const filingDate = recent.filingDate[i]!.trim();
    const accession = recent.accessionNumber[i]!.trim();
    if (!isValidIsoDate(filingDate) || !ACCESSION_RE.test(accession)) {
      continue;
    }
    const form = recent.form[i]!.trim();
    const primaryDocument = recent.primaryDocument[i]!.trim();
    out.push({
      cik,
      accession,
      form,
      filingDate,
      acceptedAt: parseAcceptanceDateTime(recent.acceptanceDateTime[i]!),
      primaryDocument,
      items: splitItems(recent.items?.[i] ?? ""),
      sourceUrl: filingSourceUrl(cik, accession, primaryDocument),
    });
  }
  return out;
}

function toArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined || value === null) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function xmlText(value: unknown): string {
  if (typeof value === "string") {
    return value.trim();
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value).trim();
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    if (record["#text"] !== undefined) {
      return xmlText(record["#text"]);
    }
  }
  return "";
}

function xmlNumber(value: unknown): number | null {
  const text = xmlText(value);
  if (text.length === 0) {
    return null;
  }
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

function isTruthyFlag(value: unknown): boolean {
  const text = xmlText(value).toLowerCase();
  return text === "1" || text === "true" || text === "yes";
}

/**
 * Parse Form 4 ownership XML into code-P acquired purchases.
 * Rejects DOCTYPE/ENTITY declarations and issuerCik mismatches.
 */
export function parseForm4(xml: string, filing: SecFiling): Form4Purchase[] {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
    throw new Error("Form 4 XML: DOCTYPE/ENTITY rejected");
  }
  const parser = new XMLParser({
    ignoreAttributes: true,
    processEntities: false,
    parseTagValue: false,
    trimValues: true,
  });
  const parsed = parser.parse(xml) as Record<string, unknown>;
  const doc = parsed.ownershipDocument as Record<string, unknown> | undefined;
  if (doc === undefined || doc === null) {
    throw new Error("Form 4 XML: missing ownershipDocument root");
  }
  const issuer = (doc.issuer ?? {}) as Record<string, unknown>;
  const issuerCik = padCik(xmlText(issuer.issuerCik));
  if (issuerCik === null || issuerCik !== padCik(filing.cik)) {
    throw new Error("Form 4 XML: issuerCik mismatch");
  }

  const owners = toArray(doc.reportingOwner as Record<string, unknown> | Record<string, unknown>[] | undefined);
  const ownerCiks = new Set<string>();
  for (const owner of owners) {
    const ownerId = (owner.reportingOwnerId ?? {}) as Record<string, unknown>;
    const ownerCik = padCik(xmlText(ownerId.rptOwnerCik));
    if (ownerCik === null) {
      continue;
    }
    const rel = (owner.reportingOwnerRelationship ?? {}) as Record<string, unknown>;
    const eligible =
      isTruthyFlag(rel.isDirector) ||
      isTruthyFlag(rel.isOfficer) ||
      xmlText(rel.officerTitle).length > 0;
    if (eligible) {
      ownerCiks.add(ownerCik);
    }
  }
  if (ownerCiks.size === 0) {
    return [];
  }
  const sortedOwners = [...ownerCiks].sort();

  const table = (doc.nonDerivativeTable ?? {}) as Record<string, unknown>;
  const transactions = toArray(
    table.nonDerivativeTransaction as
      | Record<string, unknown>
      | Record<string, unknown>[]
      | undefined,
  );
  const out: Form4Purchase[] = [];
  const signatureCounts = new Map<string, number>();
  for (const tx of transactions) {
    const coding = (tx.transactionCoding ?? {}) as Record<string, unknown>;
    const code = xmlText(coding.transactionCode);
    const amounts = (tx.transactionAmounts ?? {}) as Record<string, unknown>;
    const acquiredDisposed = xmlText(
      (amounts.transactionAcquiredDisposedCode as Record<string, unknown> | undefined)?.value,
    );
    const tradeDate = xmlText(
      (tx.transactionDate as Record<string, unknown> | undefined)?.value,
    );
    const shares = xmlNumber(
      (amounts.transactionShares as Record<string, unknown> | undefined)?.value,
    );
    const price = xmlNumber(
      (amounts.transactionPricePerShare as Record<string, unknown> | undefined)?.value,
    );
    if (code !== "P" || acquiredDisposed !== "A") {
      continue;
    }
    if (!isValidIsoDate(tradeDate) || shares === null || price === null) {
      continue;
    }
    if (!(shares > 0) || !(price > 0)) {
      continue;
    }
    const signature = `${tradeDate}|${String(shares)}|${String(price)}`;
    const ordinal = (signatureCounts.get(signature) ?? 0) + 1;
    signatureCounts.set(signature, ordinal);
    out.push({
      issuerCik,
      accession: filing.accession,
      tradeDate,
      ownerCiks: sortedOwners,
      shares,
      price,
      transactionKey: `${signature}|${String(ordinal)}`,
    });
  }
  return out;
}

/** Validate an operator-supplied SEC User-Agent. Missing or placeholder returns null. */
export function getSecUserAgent(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.CUE_SEC_USER_AGENT?.trim();
  if (raw === undefined || raw.length === 0) {
    return null;
  }
  if (/example\.(com|org|net)|your[-_.]?email|changeme|placeholder|sample company|<|>/i.test(raw)) {
    return null;
  }
  if (!/[^\s/]+\/[^\s]+/.test(raw)) {
    return null;
  }
  if (!/[^\s@]+@[^\s@]+\.[^\s@]+/.test(raw)) {
    return null;
  }
  return raw;
}

interface SecRequestState {
  requests: number;
  aborted: boolean;
  abortReason: string | null;
}

interface SecFetchResult {
  ok: boolean;
  status?: number;
  body?: string;
  reason?: string;
}

let lastRequestAt = 0;

async function secFetch(input: {
  url: string;
  accept: string;
  userAgent: string;
  deps: FeedDeps;
  state: SecRequestState;
  runId: number;
  db: CueDatabase;
  source: "SEC";
}): Promise<SecFetchResult> {
  const { url, accept, userAgent, deps, state, runId, db } = input;
  const nowIso = deps.now().toISOString();
  if (state.aborted) {
    return { ok: false, reason: state.abortReason ?? "ABORTED" };
  }
  if (state.requests >= SEC_MAX_REQUESTS) {
    state.aborted = true;
    state.abortReason = "BUDGET_EXHAUSTED";
    putFeedReceipt(db, {
      runId,
      source: "SEC",
      requestKey: url,
      status: "FAILED",
      observedAt: nowIso,
      reason: "BUDGET_EXHAUSTED",
    });
    return { ok: false, reason: "BUDGET_EXHAUSTED" };
  }
  const paceMs = deps.paceMs ?? SEC_DEFAULT_PACE_MS;
  if (paceMs > 0 && lastRequestAt > 0) {
    const elapsed = Date.now() - lastRequestAt;
    if (elapsed < paceMs) {
      await new Promise((resolve) => setTimeout(resolve, paceMs - elapsed));
    }
  }
  lastRequestAt = Date.now();
  state.requests += 1;

  let res: { status: number; body: string; headers: Record<string, string> };
  try {
    res = await deps.get(url, {
      headers: { Accept: accept, "User-Agent": userAgent },
      timeoutMs: SEC_TIMEOUT_MS,
      maxBytes: SEC_MAX_BYTES,
    });
  } catch {
    putFeedReceipt(db, {
      runId,
      source: "SEC",
      requestKey: url,
      status: "FAILED",
      observedAt: nowIso,
      reason: "NETWORK",
    });
    return { ok: false, reason: "NETWORK" };
  }
  if (res.status === 200 && Buffer.byteLength(res.body, "utf8") > SEC_MAX_BYTES) {
    putFeedReceipt(db, {
      runId,
      source: "SEC",
      requestKey: url,
      status: "FAILED",
      observedAt: nowIso,
      httpStatus: 200,
      reason: "BODY_TOO_LARGE",
    });
    return { ok: false, status: 200, reason: "BODY_TOO_LARGE" };
  }
  if (res.status === 403 || res.status === 429) {
    state.aborted = true;
    state.abortReason = `HTTP_${String(res.status)}`;
    putFeedReceipt(db, {
      runId,
      source: "SEC",
      requestKey: url,
      status: "FAILED",
      observedAt: nowIso,
      httpStatus: res.status,
      reason: state.abortReason,
    });
    return { ok: false, status: res.status, reason: state.abortReason };
  }
  if (res.status === 404) {
    putFeedReceipt(db, {
      runId,
      source: "SEC",
      requestKey: url,
      status: "NOT_PUBLISHED",
      observedAt: nowIso,
      httpStatus: 404,
      reason: "HTTP_404",
    });
    return { ok: false, status: 404, reason: "HTTP_404" };
  }
  if (res.status !== 200) {
    putFeedReceipt(db, {
      runId,
      source: "SEC",
      requestKey: url,
      status: "FAILED",
      observedAt: nowIso,
      httpStatus: res.status,
      reason: `HTTP_${String(res.status)}`,
    });
    return { ok: false, status: res.status, reason: `HTTP_${String(res.status)}` };
  }
  putFeedReceipt(db, {
    runId,
    source: "SEC",
    requestKey: url,
    status: "OK",
    observedAt: nowIso,
    httpStatus: 200,
  });
  return { ok: true, status: 200, body: res.body };
}

interface TickerMapEntry {
  cik: string;
  ticker: string;
  title: string;
}

function parseTickerMap(body: unknown): TickerMapEntry[] {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error("SEC ticker map: expected object");
  }
  const out: TickerMapEntry[] = [];
  for (const value of Object.values(body as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) {
      continue;
    }
    const row = value as Record<string, unknown>;
    const cik = padCik(typeof row.cik_str === "number" ? row.cik_str : String(row.cik_str ?? ""));
    const ticker = typeof row.ticker === "string" ? row.ticker.trim().toUpperCase() : "";
    const title = typeof row.title === "string" ? row.title : "";
    if (cik === null || ticker.length === 0) {
      continue;
    }
    out.push({ cik, ticker, title });
  }
  return out.sort((a, b) => a.ticker.localeCompare(b.ticker) || a.cik.localeCompare(b.cik));
}

async function loadTickerMap(input: {
  db: CueDatabase;
  run: RunContext;
  deps: FeedDeps;
  userAgent: string;
  state: SecRequestState;
}): Promise<{ ok: boolean; entries: TickerMapEntry[]; reason?: string }> {
  const { db, run, deps, userAgent, state } = input;
  const todayEt = formatEtYmd(deps.now());
  const cachedRaw = getPipelineState(db, TICKER_MAP_CACHE_KEY);
  if (cachedRaw !== null) {
    try {
      const cached = JSON.parse(cachedRaw) as { etDate?: unknown; entries?: unknown };
      if (typeof cached.etDate === "string" && Array.isArray(cached.entries)) {
        const age = isoCalendarDaysBetween(cached.etDate, todayEt);
        if (age >= 0 && age < TICKER_MAP_TTL_DAYS) {
          return { ok: true, entries: cached.entries as TickerMapEntry[] };
        }
      }
    } catch {
      // fall through to refetch
    }
  }
  const fetched = await secFetch({
    url: SEC_TICKER_MAP_URL,
    accept: "application/json",
    userAgent,
    deps,
    state,
    runId: run.id,
    db,
    source: "SEC",
  });
  if (!fetched.ok || fetched.body === undefined) {
    return { ok: false, entries: [], reason: fetched.reason ?? "FETCH_FAILED" };
  }
  let entries: TickerMapEntry[];
  try {
    entries = parseTickerMap(JSON.parse(fetched.body) as unknown);
  } catch {
    return { ok: false, entries: [], reason: "PARSE_ERROR" };
  }
  try {
    setPipelineState(
      db,
      TICKER_MAP_CACHE_KEY,
      JSON.stringify({ etDate: todayEt, entries }),
    );
  } catch {
    // cache write failure is not fatal
  }
  return { ok: true, entries };
}

function maxIso(a: string, b: string): string {
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

function parseCompanyFactsPayload(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("companyfacts: expected object");
  }
  const facts = (raw as Record<string, unknown>).facts;
  if (typeof facts !== "object" || facts === null) {
    throw new Error("companyfacts: missing facts");
  }
  const usGaap = (facts as Record<string, unknown>)["us-gaap"];
  if (typeof usGaap !== "object" || usGaap === null) {
    throw new Error("companyfacts: missing us-gaap");
  }
  return usGaap as Record<string, unknown>;
}

interface FactEntry {
  tag: string;
  start: string | null;
  end: string;
  val: number;
  accn: string;
  form: string | null;
  filed: string | null;
  fy: number | null;
  fp: string | null;
  frame: string | null;
}

const BOUNDSHEET_TAGS = new Set(["Assets", "Liabilities"]);

function extractFacts(usGaap: Record<string, unknown>, sessionDate: string): FactEntry[] {
  const out: FactEntry[] = [];
  for (const tag of SEC_FACTS_TAGS) {
    const entry = usGaap[tag];
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const units = (entry as Record<string, unknown>).units as Record<string, unknown> | undefined;
    const usd = units?.USD;
    if (!Array.isArray(usd)) {
      continue;
    }
    for (const item of usd) {
      if (typeof item !== "object" || item === null) {
        continue;
      }
      const row = item as Record<string, unknown>;
      const end = typeof row.end === "string" ? row.end : "";
      const start = typeof row.start === "string" && row.start.length > 0 ? row.start : null;
      const val = typeof row.val === "number" ? row.val : Number(row.val);
      const accn = typeof row.accn === "string" ? row.accn.trim() : "";
      if (!isValidIsoDate(end) || end > sessionDate || !Number.isFinite(val) || accn.length === 0) {
        continue;
      }
      if (start !== null && (!isValidIsoDate(start) || start >= end)) {
        continue;
      }
      const boundsheet = BOUNDSHEET_TAGS.has(tag);
      if (boundsheet && start !== null) {
        continue;
      }
      if (!boundsheet && start === null) {
        continue;
      }
      out.push({
        tag,
        start,
        end,
        val,
        accn,
        form: typeof row.form === "string" ? row.form : null,
        filed: typeof row.filed === "string" ? row.filed : null,
        fy: typeof row.fy === "number" ? row.fy : null,
        fp: typeof row.fp === "string" ? row.fp : null,
        frame: typeof row.frame === "string" ? row.frame : null,
      });
    }
  }
  return out;
}

function selectFactsForStorage(entries: FactEntry[]): FactEntry[] {
  const byTag = new Map<string, FactEntry[]>();
  for (const entry of entries) {
    const list = byTag.get(entry.tag) ?? [];
    list.push(entry);
    byTag.set(entry.tag, list);
  }
  const selected: FactEntry[] = [];
  for (const [tag, list] of byTag) {
    const boundsheet = BOUNDSHEET_TAGS.has(tag);
    const buckets = new Map<string, FactEntry[]>();
    for (const entry of list) {
      if (!boundsheet) {
        const duration =
          entry.start === null ? 0 : isoCalendarDaysBetween(entry.start, entry.end);
        if (!((duration >= 70 && duration <= 110) || (duration >= 330 && duration <= 400))) {
          continue;
        }
      }
      const listForEnd = buckets.get(entry.end) ?? [];
      listForEnd.push(entry);
      buckets.set(entry.end, listForEnd);
    }
    const ends = [...buckets.keys()].sort().reverse();
    const quarterEnds: string[] = [];
    const annualEnds: string[] = [];
    const instantEnds: string[] = [];
    for (const end of ends) {
      if (boundsheet) {
        if (instantEnds.length < 2) {
          instantEnds.push(end);
        }
        continue;
      }
      const rows = buckets.get(end)!;
      const isAnnual = rows.some((r) => {
        const duration =
          r.start === null ? 0 : isoCalendarDaysBetween(r.start, r.end);
        return duration >= 330 && duration <= 400;
      });
      if (isAnnual) {
        if (annualEnds.length < 2) {
          annualEnds.push(end);
        }
      } else if (quarterEnds.length < 8) {
        quarterEnds.push(end);
      }
    }
    for (const end of [...quarterEnds, ...annualEnds, ...instantEnds]) {
      selected.push(...buckets.get(end)!);
    }
  }
  return selected;
}

function collectKnownFactAccns(db: CueDatabase, ticker: string): Set<string> {
  const rows = db
    .prepare(
      `SELECT payload_json FROM shadow_evidence
       WHERE kind = 'SEC_FACT' AND subject = ?
       ORDER BY id DESC LIMIT 400`,
    )
    .all(ticker) as Array<{ payload_json: string }>;
  const out = new Set<string>();
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payload_json) as { accn?: unknown };
      if (typeof payload.accn === "string") {
        out.add(payload.accn);
      }
    } catch {
      // ignore malformed historical payload
    }
  }
  return out;
}

function hasAnyFact(db: CueDatabase, ticker: string): boolean {
  const row = db
    .prepare(`SELECT COUNT(*) AS c FROM shadow_evidence WHERE kind = 'SEC_FACT' AND subject = ?`)
    .get(ticker) as { c: number };
  return row.c > 0;
}

async function collectCompanyFacts(input: {
  db: CueDatabase;
  run: RunContext;
  deps: FeedDeps;
  userAgent: string;
  state: SecRequestState;
  ticker: string;
  cik: string;
  filings: SecFiling[];
  observedAt: string;
}): Promise<{ fetched: boolean; stored: number; reason?: string }> {
  const { db, run, deps, userAgent, state, ticker, cik, filings, observedAt } = input;
  const periodic = filings.filter(
    (f) => /^10-(Q|K)/i.test(f.form) && f.filingDate <= run.sessionDate,
  );
  const known = collectKnownFactAccns(db, ticker);
  const hasFacts = hasAnyFact(db, ticker);
  const hasNewPeriodic = periodic.some((f) => !known.has(f.accession));
  if (hasFacts && !hasNewPeriodic) {
    return { fetched: false, stored: 0 };
  }
  const url = `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`;
  const fetched = await secFetch({
    url,
    accept: "application/json",
    userAgent,
    deps,
    state,
    runId: run.id,
    db,
    source: "SEC",
  });
  if (!fetched.ok || fetched.body === undefined) {
    return { fetched: false, stored: 0, reason: fetched.reason ?? "FETCH_FAILED" };
  }
  let usGaap: Record<string, unknown>;
  try {
    usGaap = parseCompanyFactsPayload(JSON.parse(fetched.body) as unknown);
  } catch {
    return { fetched: false, stored: 0, reason: "PARSE_ERROR" };
  }
  const acceptedByAccn = new Map<string, string | null>();
  for (const filing of filings) {
    acceptedByAccn.set(filing.accession, filing.acceptedAt);
  }
  const entries = selectFactsForStorage(extractFacts(usGaap, run.sessionDate));
  let stored = 0;
  for (const entry of entries) {
    const accepted = acceptedByAccn.get(entry.accn) ?? null;
    const availableAt = maxIso(accepted ?? observedAt, observedAt);
    const period = entry.start === null ? entry.end : `${entry.start}:${entry.end}`;
    putEvidence(db, {
      source: "SEC",
      sourceKey: `${cik}:${entry.tag}:${period}:${entry.accn}`,
      kind: "SEC_FACT",
      subject: ticker,
      sessionDate: entry.end,
      availableAt,
      observedAt,
      sourceUrl: url,
      payload: {
        cik,
        ticker,
        tag: entry.tag,
        unit: "USD",
        start: entry.start,
        end: entry.end,
        val: entry.val,
        accn: entry.accn,
        form: entry.form,
        filed: entry.filed,
        fy: entry.fy,
        fp: entry.fp,
        frame: entry.frame,
      },
    });
    stored += 1;
  }
  return { fetched: true, stored };
}

function scanEvidenceInput(input: {
  db: CueDatabase;
  run: RunContext;
  ticker: string;
  cik: string | null;
  sourceKeyCik: string;
  observedAt: string;
  complete: boolean;
  submissionsOk: boolean;
  reasons: string[];
  windowStart: string;
  windowEnd: string;
  filingsInWindow: number;
  queued8K: number;
  queuedForm4: number;
  queuedFailed: number;
  sourceUrl: string;
}): void {
  const { db, run, ticker, cik, sourceKeyCik, observedAt } = input;
  putEvidence(db, {
    source: "SEC",
    sourceKey: `${sourceKeyCik}:${run.sessionDate}`,
    kind: "SEC_SCAN",
    subject: ticker,
    sessionDate: run.sessionDate,
    availableAt: observedAt,
    observedAt,
    sourceUrl: input.sourceUrl,
    payload: {
      cik,
      ticker,
      sessionDate: run.sessionDate,
      complete: input.complete,
      submissionsOk: input.submissionsOk,
      windowStart: input.windowStart,
      windowEnd: input.windowEnd,
      filingsInWindow: input.filingsInWindow,
      queued8K: input.queued8K,
      queuedForm4: input.queuedForm4,
      queuedFailed: input.queuedFailed,
      reasons: input.reasons,
    },
  });
}

function classify8KItems(items: string[]): {
  highRiskItems: string[];
  eventItems: string[];
  reviewItems: string[];
  contextItems: string[];
} {
  const highRiskItems = items.filter((i) => HIGH_RISK_ITEMS.has(i));
  const eventItems = items.filter((i) => i === "2.02");
  const reviewItems = items.filter((i) => i === "5.02");
  const contextItems = items.filter((i) => i === "1.01");
  return { highRiskItems, eventItems, reviewItems, contextItems };
}

function form4DocumentName(primaryDocument: string): string | null {
  const path = primaryDocPath(primaryDocument);
  if (path.length === 0) {
    return null;
  }
  const base = path.split("/").pop() ?? "";
  if (!SAFE_BASENAME_RE.test(base) || base === "." || base === "..") {
    return null;
  }
  return base;
}

async function resolveForm4Xml(input: {
  db: CueDatabase;
  run: RunContext;
  deps: FeedDeps;
  userAgent: string;
  state: SecRequestState;
  cik: string;
  filing: SecFiling;
}): Promise<{ ok: boolean; xml?: string; reason?: string }> {
  const { db, run, deps, userAgent, state, cik, filing } = input;
  if (!ACCESSION_RE.test(filing.accession)) {
    return { ok: false, reason: "INVALID_ACCESSION" };
  }
  const base = archiveBase(cik, filing.accession);
  const docName = form4DocumentName(filing.primaryDocument);
  const accept = "application/xml,text/xml";
  if (docName !== null) {
    const first = await secFetch({
      url: `${base}${docName}`,
      accept,
      userAgent,
      deps,
      state,
      runId: run.id,
      db,
      source: "SEC",
    });
    if (first.ok && first.body !== undefined) {
      if (!/<html/i.test(first.body) && first.body.trimStart().startsWith("<")) {
        return { ok: true, xml: first.body };
      }
      if (/<html/i.test(first.body)) {
        return { ok: false, reason: "HTML_RESPONSE" };
      }
    }
    if (state.aborted) {
      return { ok: false, reason: state.abortReason ?? "ABORTED" };
    }
  }
  // Fallback: look for an unambiguous ownership XML in the accession index.
  const index = await secFetch({
    url: `${base}index.json`,
    accept: "application/json",
    userAgent,
    deps,
    state,
    runId: run.id,
    db,
    source: "SEC",
  });
  if (!index.ok || index.body === undefined) {
    return { ok: false, reason: index.reason ?? "NO_INDEX" };
  }
  let names: string[] = [];
  try {
    const parsed = JSON.parse(index.body) as {
      directory?: { item?: Array<{ name?: unknown }> };
    };
    const items = parsed.directory?.item;
    if (Array.isArray(items)) {
      names = items
        .map((it) => (typeof it.name === "string" ? it.name : ""))
        .filter((name) => /\.xml$/i.test(name) && SAFE_BASENAME_RE.test(name));
    }
  } catch {
    return { ok: false, reason: "INDEX_PARSE_ERROR" };
  }
  const uniqueNames = [...new Set(names)];
  if (uniqueNames.length !== 1) {
    return { ok: false, reason: "AMBIGUOUS_OWNERSHIP_XML" };
  }
  const chosen = uniqueNames[0]!;
  const second = await secFetch({
    url: `${base}${chosen}`,
    accept,
    userAgent,
    deps,
    state,
    runId: run.id,
    db,
    source: "SEC",
  });
  if (!second.ok || second.body === undefined) {
    return { ok: false, reason: second.reason ?? "FETCH_FAILED" };
  }
  if (/<html/i.test(second.body) || !second.body.trimStart().startsWith("<")) {
    return { ok: false, reason: "HTML_RESPONSE" };
  }
  return { ok: true, xml: second.body };
}

export async function collectSecEvents(
  db: CueDatabase,
  run: RunContext,
  deps: FeedDeps,
): Promise<SecStageResult> {
  const config = getShadowConfig();
  const observedAt = deps.now().toISOString();
  if (!config.sec) {
    return { status: "SKIPPED", reason: "DISABLED" };
  }
  const userAgent = getSecUserAgent();
  if (userAgent === null) {
    putFeedReceipt(db, {
      runId: run.id,
      source: "SEC",
      requestKey: "config:user-agent",
      status: "DISABLED",
      observedAt,
      reason: "SEC_USER_AGENT_INVALID",
    });
    return { status: "SKIPPED", reason: "SEC_USER_AGENT_INVALID" };
  }
  if (run.universeSnapshotId === null) {
    return { status: "FAILED", reason: "NO_UNIVERSE_SNAPSHOT" };
  }
  const members = db
    .prepare(
      `SELECT ticker, sector FROM shadow_universe_membership
       WHERE snapshot_id = ? ORDER BY ticker ASC`,
    )
    .all(run.universeSnapshotId) as Array<{ ticker: string; sector: string | null }>;
  if (members.length === 0) {
    return { status: "SKIPPED", reason: "EMPTY_UNIVERSE" };
  }

  const state: SecRequestState = { requests: 0, aborted: false, abortReason: null };
  const windowStart = addCalendarDays(run.sessionDate, -SEC_WINDOW_DAYS);
  const windowEnd = run.sessionDate;

  const tickerMap = await loadTickerMap({ db, run, deps, userAgent, state });
  const byTicker = new Map<string, string[]>();
  for (const entry of tickerMap.entries) {
    const list = byTicker.get(entry.ticker) ?? [];
    if (!list.includes(entry.cik)) {
      list.push(entry.cik);
    }
    byTicker.set(entry.ticker, list);
  }

  let mapped = 0;
  let abstained = 0;
  let successes = 0;
  let failures = 0;
  let queued8K = 0;
  let queuedForm4 = 0;
  let form4Purchases = 0;
  let factsStored = 0;
  const abortReasonBase = tickerMap.ok ? null : (tickerMap.reason ?? "TICKER_MAP_FAILED");

  for (const member of members) {
    const ticker = member.ticker;
    if (abortReasonBase !== null) {
      abstained += 1;
      scanEvidenceInput({
        db,
        run,
        ticker,
        cik: null,
        sourceKeyCik: `unmapped-${ticker}`,
        observedAt,
        complete: false,
        submissionsOk: false,
        reasons: [`TICKER_MAP_${abortReasonBase}`],
        windowStart,
        windowEnd,
        filingsInWindow: 0,
        queued8K: 0,
        queuedForm4: 0,
        queuedFailed: 0,
        sourceUrl: SEC_TICKER_MAP_URL,
      });
      continue;
    }
    const ciks = byTicker.get(ticker) ?? [];
    if (ciks.length === 0) {
      abstained += 1;
      scanEvidenceInput({
        db,
        run,
        ticker,
        cik: null,
        sourceKeyCik: `unmapped-${ticker}`,
        observedAt,
        complete: false,
        submissionsOk: false,
        reasons: ["NO_EXACT_TICKER_MAP"],
        windowStart,
        windowEnd,
        filingsInWindow: 0,
        queued8K: 0,
        queuedForm4: 0,
        queuedFailed: 0,
        sourceUrl: SEC_TICKER_MAP_URL,
      });
      continue;
    }
    if (ciks.length > 1) {
      abstained += 1;
      scanEvidenceInput({
        db,
        run,
        ticker,
        cik: null,
        sourceKeyCik: `ambiguous-${ticker}`,
        observedAt,
        complete: false,
        submissionsOk: false,
        reasons: ["AMBIGUOUS_TICKER_MAP"],
        windowStart,
        windowEnd,
        filingsInWindow: 0,
        queued8K: 0,
        queuedForm4: 0,
        queuedFailed: 0,
        sourceUrl: SEC_TICKER_MAP_URL,
      });
      continue;
    }
    const cik = ciks[0]!;
    mapped += 1;

    const submissionsUrl = `https://data.sec.gov/submissions/CIK${cik}.json`;
    if (state.aborted) {
      failures += 1;
      scanEvidenceInput({
        db,
        run,
        ticker,
        cik,
        sourceKeyCik: cik,
        observedAt,
        complete: false,
        submissionsOk: false,
        reasons: [`ABORTED_${state.abortReason ?? "UNKNOWN"}`],
        windowStart,
        windowEnd,
        filingsInWindow: 0,
        queued8K: 0,
        queuedForm4: 0,
        queuedFailed: 0,
        sourceUrl: submissionsUrl,
      });
      continue;
    }

    const fetched = await secFetch({
      url: submissionsUrl,
      accept: "application/json",
      userAgent,
      deps,
      state,
      runId: run.id,
      db,
      source: "SEC",
    });
    if (!fetched.ok || fetched.body === undefined) {
      failures += 1;
      scanEvidenceInput({
        db,
        run,
        ticker,
        cik,
        sourceKeyCik: cik,
        observedAt,
        complete: false,
        submissionsOk: false,
        reasons: [`SUBMISSIONS_${fetched.reason ?? "FAILED"}`],
        windowStart,
        windowEnd,
        filingsInWindow: 0,
        queued8K: 0,
        queuedForm4: 0,
        queuedFailed: 0,
        sourceUrl: submissionsUrl,
      });
      continue;
    }
    let filings: SecFiling[];
    try {
      filings = parseSecSubmissions(JSON.parse(fetched.body) as unknown);
    } catch {
      failures += 1;
      scanEvidenceInput({
        db,
        run,
        ticker,
        cik,
        sourceKeyCik: cik,
        observedAt,
        complete: false,
        submissionsOk: false,
        reasons: ["SUBMISSIONS_PARSE_ERROR"],
        windowStart,
        windowEnd,
        filingsInWindow: 0,
        queued8K: 0,
        queuedForm4: 0,
        queuedFailed: 0,
        sourceUrl: submissionsUrl,
      });
      continue;
    }

    const inWindow = filings.filter(
      (f) => f.filingDate >= windowStart && f.filingDate <= windowEnd,
    );
    const reasons: string[] = [];
    let issuerQueuedFailed = 0;
    let issuerQueuedForm4 = 0;

    for (const filing of inWindow) {
      if (filing.form === "8-K" || filing.form === "8-K/A") {
        const classified = classify8KItems(filing.items);
        const availableAt = maxIso(filing.acceptedAt ?? observedAt, observedAt);
        putEvidence(db, {
          source: "SEC",
          sourceKey: filing.accession,
          kind: "SEC_8K",
          subject: ticker,
          sessionDate: filing.filingDate,
          availableAt,
          observedAt,
          sourceUrl: filing.sourceUrl,
          payload: {
            cik,
            ticker,
            accession: filing.accession,
            form: filing.form,
            filingDate: filing.filingDate,
            acceptedAt: filing.acceptedAt,
            items: filing.items,
            highRiskItems: classified.highRiskItems,
            eventItems: classified.eventItems,
            reviewItems: classified.reviewItems,
            contextItems: classified.contextItems,
            primaryDocument: filing.primaryDocument,
          },
        });
        queued8K += 1;
      }
    }

    for (const filing of inWindow) {
      if (filing.form !== "4" && filing.form !== "4/A") {
        continue;
      }
      issuerQueuedForm4 += 1;
      queuedForm4 += 1;
      const resolved = await resolveForm4Xml({
        db,
        run,
        deps,
        userAgent,
        state,
        cik,
        filing,
      });
      if (!resolved.ok || resolved.xml === undefined) {
        issuerQueuedFailed += 1;
        reasons.push(`FORM4_${filing.accession}:${resolved.reason ?? "FAILED"}`);
        continue;
      }
      let purchases: Form4Purchase[];
      try {
        purchases = parseForm4(resolved.xml, filing);
      } catch {
        issuerQueuedFailed += 1;
        reasons.push(`FORM4_${filing.accession}:PARSE_ERROR`);
        continue;
      }
      for (const purchase of purchases) {
        if (purchase.tradeDate > run.sessionDate) {
          continue;
        }
        const availableAt = maxIso(filing.acceptedAt ?? observedAt, observedAt);
        putEvidence(db, {
          source: "SEC",
          sourceKey: `${filing.accession}:${purchase.transactionKey}`,
          kind: "SEC_FORM4",
          subject: ticker,
          sessionDate: purchase.tradeDate,
          availableAt,
          observedAt,
          sourceUrl: filing.sourceUrl,
          payload: {
            cik,
            ticker,
            issuerCik: purchase.issuerCik,
            accession: filing.accession,
            form: filing.form,
            filingDate: filing.filingDate,
            acceptedAt: filing.acceptedAt,
            tradeDate: purchase.tradeDate,
            ownerCiks: purchase.ownerCiks,
            shares: purchase.shares,
            price: purchase.price,
            transactionKey: purchase.transactionKey,
          },
        });
        form4Purchases += 1;
      }
    }

    if (config.secFacts) {
      const facts = await collectCompanyFacts({
        db,
        run,
        deps,
        userAgent,
        state,
        ticker,
        cik,
        filings,
        observedAt,
      });
      if (facts.fetched) {
        factsStored += facts.stored;
      } else if (facts.reason !== undefined) {
        issuerQueuedFailed += 1;
        reasons.push(`FACTS:${facts.reason}`);
      }
    }

    const complete = issuerQueuedFailed === 0;
    if (complete) {
      successes += 1;
    } else {
      failures += 1;
    }
    scanEvidenceInput({
      db,
      run,
      ticker,
      cik,
      sourceKeyCik: cik,
      observedAt,
      complete,
      submissionsOk: true,
      reasons,
      windowStart,
      windowEnd,
      filingsInWindow: inWindow.length,
      queued8K: inWindow.filter((f) => f.form === "8-K" || f.form === "8-K/A").length,
      queuedForm4: issuerQueuedForm4,
      queuedFailed: issuerQueuedFailed,
      sourceUrl: submissionsUrl,
    });
  }

  const details = {
    issuers: members.length,
    mapped,
    abstained,
    successes,
    failures,
    queued8K,
    queuedForm4,
    form4Purchases,
    factsFetched: factsStored,
    requests: state.requests,
    aborted: state.abortReason,
  };
  if (mapped === 0) {
    return { status: "DEGRADED", reason: "NO_MAPPED_ISSUERS", details };
  }
  if (failures > 0 && successes === 0) {
    return { status: "FAILED", reason: "SEC_ALL_ISSUERS_FAILED", details };
  }
  if (failures > 0 || state.abortReason !== null) {
    return {
      status: "DEGRADED",
      reason: state.abortReason !== null ? `ABORTED_${state.abortReason}` : "SEC_PARTIAL",
      details,
    };
  }
  return { status: "OK", details };
}
