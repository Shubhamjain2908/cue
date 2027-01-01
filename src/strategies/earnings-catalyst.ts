/**
 * Earnings catalyst sleeve (candidate-v1): reaction to an observed SEC 8-K item
 * 2.02 results event. No earnings-calendar or consensus claims.
 */
import type { CandidateDraft, CandidateInputs } from "./candidates.js";
import { asRecord, evaluateSharedSetup, makeDraft, median, norm } from "./shared.js";

const THRESHOLD = 0.55;
const SESSION_OPEN_HOUR = 9;
const SESSION_OPEN_MINUTE = 30;

/** Convert a US equity session's 09:30 ET open to the exact UTC instant (DST-aware). */
export function etSessionOpenUtc(sessionDate: string): Date {
  const [year, month, day] = sessionDate.split("-").map(Number) as [number, number, number];
  const targetWallUtc = Date.UTC(year, month - 1, day, SESSION_OPEN_HOUR, SESSION_OPEN_MINUTE);
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  let guess = Date.UTC(year, month - 1, day, 14, SESSION_OPEN_MINUTE);
  for (let i = 0; i < 3; i++) {
    const parts = dtf.formatToParts(new Date(guess));
    let y = 0;
    let mo = 0;
    let d = 0;
    let h = 0;
    let mi = 0;
    for (const part of parts) {
      if (part.type === "year") y = Number(part.value);
      if (part.type === "month") mo = Number(part.value);
      if (part.type === "day") d = Number(part.value);
      if (part.type === "hour") h = Number(part.value) % 24;
      if (part.type === "minute") mi = Number(part.value);
    }
    const wallAsUtc = Date.UTC(y, mo - 1, d, h, mi);
    const diff = targetWallUtc - wallAsUtc;
    if (diff === 0) {
      break;
    }
    guess += diff;
  }
  return new Date(guess);
}

interface CatalystEvent {
  evidenceId: number;
  accession: string;
  acceptedAt: string;
  eventSession: string | null;
  pending: boolean;
}

export function scoreEarningsCatalyst(input: CandidateInputs): CandidateDraft {
  const { run, ticker, sector, barsByTicker, evidence, qqqSessions } = input;
  const setup = evaluateSharedSetup({
    run,
    ticker,
    sector,
    barsByTicker,
    evidence,
    qqqSessions,
  });
  if (!setup.ok) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "EARNINGS_CATALYST",
      status: setup.status,
      reason: setup.reason,
      features: setup.features,
      evidenceIds: setup.evidenceIds,
    });
  }

  const sessions = setup.sessions;
  const events: CatalystEvent[] = [];
  for (const row of evidence) {
    if (row.kind !== "SEC_8K" || row.subject !== ticker) {
      continue;
    }
    const payload = asRecord(row.payload);
    if (payload === null) {
      continue;
    }
    const items = Array.isArray(payload.items)
      ? payload.items.filter((v): v is string => typeof v === "string")
      : [];
    if (!items.includes("2.02")) {
      continue;
    }
    const accession =
      typeof payload.accession === "string" ? payload.accession : row.sourceKey;
    const acceptedRaw =
      typeof payload.acceptedAt === "string" && Number.isFinite(Date.parse(payload.acceptedAt))
        ? payload.acceptedAt
        : null;
    // Missing acceptance uses the conservative observed time.
    const effectiveIso = acceptedRaw ?? row.observedAt;
    const acceptedMs = Date.parse(effectiveIso);
    if (!Number.isFinite(acceptedMs)) {
      continue;
    }
    let eventSession: string | null = null;
    for (const session of sessions) {
      if (etSessionOpenUtc(session).getTime() > acceptedMs) {
        eventSession = session;
        break;
      }
    }
    events.push({
      evidenceId: row.id,
      accession,
      acceptedAt: effectiveIso,
      eventSession,
      pending: eventSession === null,
    });
  }

  if (events.length === 0) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "EARNINGS_CATALYST",
      status: "ABSTAIN",
      reason: "NO_EVENT",
      features: setup.features,
    });
  }
  const recentThree = sessions.slice(-3);
  const eligibleEvents = events.filter(
    (event) => event.eventSession !== null && recentThree.includes(event.eventSession),
  );
  eligibleEvents.sort((a, b) => {
    if (a.eventSession! !== b.eventSession!) {
      return a.eventSession! < b.eventSession! ? 1 : -1;
    }
    const timeDiff = Date.parse(b.acceptedAt) - Date.parse(a.acceptedAt);
    if (timeDiff !== 0) {
      return timeDiff;
    }
    return b.evidenceId - a.evidenceId;
  });
  if (eligibleEvents.length === 0) {
    const anyPending = events.some((event) => event.pending);
    return makeDraft({
      ticker,
      sector,
      sleeve: "EARNINGS_CATALYST",
      status: "ABSTAIN",
      reason: anyPending ? "EVENT_NOT_COMPLETE" : "EVENT_TOO_OLD",
      features: setup.features,
    });
  }
  const event = eligibleEvents[0]!;
  const eventSession = event.eventSession!;
  const eventIndex = sessions.indexOf(eventSession);
  if (eventIndex < 1) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "EARNINGS_CATALYST",
      status: "ABSTAIN",
      reason: "INSUFFICIENT_HISTORY",
      features: setup.features,
    });
  }
  const priorSession = sessions[eventIndex - 1]!;
  const preEventSessions = sessions.slice(Math.max(0, eventIndex - 20), eventIndex);
  if (preEventSessions.length < 20) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "EARNINGS_CATALYST",
      status: "ABSTAIN",
      reason: "INSUFFICIENT_HISTORY",
      features: setup.features,
    });
  }
  const eventBar = setup.barByDate.get(eventSession);
  const qqqBar = setup.qqqByDate.get(eventSession);
  const priorBar = setup.barByDate.get(priorSession);
  if (eventBar === undefined || qqqBar === undefined || priorBar === undefined) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "EARNINGS_CATALYST",
      status: "ABSTAIN",
      reason: "MISSING_BAR",
      features: setup.features,
    });
  }
  const preEventVolumes: number[] = [];
  for (const date of preEventSessions) {
    const bar = setup.barByDate.get(date);
    if (bar === undefined) {
      return makeDraft({
        ticker,
        sector,
        sleeve: "EARNINGS_CATALYST",
        status: "ABSTAIN",
        reason: "MISSING_BAR",
        features: setup.features,
      });
    }
    preEventVolumes.push(bar.volume);
  }
  const medianPre = median(preEventVolumes);
  if (medianPre === null || !(medianPre > 0)) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "EARNINGS_CATALYST",
      status: "ABSTAIN",
      reason: "MISSING_VOLUME",
      features: setup.features,
    });
  }
  if (
    !(priorBar.close > 0) ||
    !(eventBar.open > 0) ||
    !(eventBar.close > 0) ||
    !(qqqBar.open > 0) ||
    !(qqqBar.close > 0)
  ) {
    return makeDraft({
      ticker,
      sector,
      sleeve: "EARNINGS_CATALYST",
      status: "ABSTAIN",
      reason: "MISSING_BAR",
      features: setup.features,
    });
  }
  const gap = eventBar.open / priorBar.close - 1;
  const retained = eventBar.close / eventBar.open - 1;
  const qqqReturn = qqqBar.close / qqqBar.open;
  const eventRS = eventBar.close / eventBar.open / qqqReturn - 1;
  const volumeRatio = eventBar.volume / medianPre;

  const clusterScore = setup.regulatory.clusterScore;
  const base =
    0.35 * norm(gap, 0.02, 0.1) +
    0.25 * norm(eventRS, 0, 0.06) +
    0.25 * norm(volumeRatio, 1.5, 3);
  let score: number;
  let clusterTag: string;
  if (clusterScore === null) {
    score = base / 0.85;
    clusterTag = "CLUSTER_UNKNOWN";
  } else {
    score = base + 0.15 * clusterScore;
    clusterTag = "CLUSTER_KNOWN";
  }
  score = Math.max(0, Math.min(1, score));
  const gatesPass = gap >= 0.02 && retained >= 0 && volumeRatio >= 1.5;
  const eligible = gatesPass && score >= THRESHOLD;

  return makeDraft({
    ticker,
    sector,
    sleeve: "EARNINGS_CATALYST",
    status: eligible ? "ELIGIBLE" : "WATCH",
    reason: eligible
      ? "EARNINGS_CATALYST"
      : gatesPass
        ? "SCORE_BELOW_THRESHOLD"
        : "EVENT_SETUP_WEAK",
    score,
    entryRef: setup.entryRef,
    stopRef: setup.stopRef,
    targetRef: setup.targetRef,
    evidenceIds: [event.evidenceId],
    features: {
      ...setup.features,
      eventAccession: event.accession,
      eventSession,
      acceptedAt: event.acceptedAt,
      priorSession,
      priorClose: priorBar.close,
      eventOpen: eventBar.open,
      eventClose: eventBar.close,
      qqqOpen: qqqBar.open,
      qqqClose: qqqBar.close,
      gap,
      retained,
      eventRS,
      volumeRatio,
      medianPreEventVolume: medianPre,
      clusterScore,
      cluster: clusterTag,
      baseScore: base,
      score,
      gates: {
        gap: gap >= 0.02,
        retained: retained >= 0,
        volumeRatio: volumeRatio >= 1.5,
      },
      threshold: THRESHOLD,
    },
  });
}
