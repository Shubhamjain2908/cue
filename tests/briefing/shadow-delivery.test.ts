import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  sendShadowDigest,
  ShadowDigestHttpError,
} from "../../src/briefing/telegram-dispatcher.js";
import { openShadowDb, seedShadowBriefingFixture } from "../shadow-fixtures.js";

const savedEnv = { ...process.env };

beforeEach(() => {
  Object.assign(process.env, savedEnv);
  process.env.CUE_SHADOW_TELEGRAM_DIGEST = "1";
  process.env.CUE_SHADOW_TELEGRAM_CHAT_ID = "shadow-chat-id";
});

afterEach(() => {
  Object.assign(process.env, savedEnv);
});

function row(db: ReturnType<typeof openShadowDb>) {
  return db
    .prepare(
      `SELECT status, attempts, sent_at AS sentAt, provider_message_id AS messageId,
              error_code AS errorCode, updated_at AS updatedAt
       FROM shadow_alert_deliveries WHERE channel = 'TELEGRAM'`,
    )
    .get() as
    | {
        status: string;
        attempts: number;
        sentAt: string | null;
        messageId: string | null;
        errorCode: string | null;
        updatedAt: string;
      }
    | undefined;
}

const NOW = () => new Date("2026-06-18T20:10:00.000Z");

describe("sendShadowDigest", () => {
  it("sends nothing when the flag is off", async () => {
    delete process.env.CUE_SHADOW_TELEGRAM_DIGEST;
    const db = openShadowDb();
    const { run } = seedShadowBriefingFixture(db);
    const send = vi.fn(async (_text: string) => ({ messageId: "1" }));
    await sendShadowDigest(db, run.id, send, { now: NOW });
    expect(send).not.toHaveBeenCalled();
    expect(row(db)).toBeUndefined();
    db.close();
  });

  it("claims IN_FLIGHT, sends once, persists provider message ID, and dedups duplicates", async () => {
    const db = openShadowDb();
    const { run } = seedShadowBriefingFixture(db);
    const send = vi.fn(async (_text: string) => ({ messageId: "42" }));
    await sendShadowDigest(db, run.id, send, { now: NOW });
    expect(send).toHaveBeenCalledTimes(1);
    const text = send.mock.calls[0]![0];
    expect(text).toContain("SHADOW RESEARCH");
    expect(text).not.toContain("shadow-chat-id");
    expect(row(db)).toMatchObject({
      status: "SENT",
      attempts: 1,
      messageId: "42",
      errorCode: null,
    });
    expect(row(db)!.sentAt).not.toBeNull();
    await sendShadowDigest(db, run.id, send, { now: NOW });
    expect(send).toHaveBeenCalledTimes(1);
    db.close();
  });

  it("handles two concurrent callers with one send", async () => {
    const db = openShadowDb();
    const { run } = seedShadowBriefingFixture(db);
    let resolveSend: ((v: { messageId: string }) => void) | undefined;
    const send = vi.fn(
      (_text: string) =>
        new Promise<{ messageId: string }>((resolve) => {
          resolveSend = resolve;
        }),
    );
    const p1 = sendShadowDigest(db, run.id, send, { now: NOW });
    const p2 = sendShadowDigest(db, run.id, send, { now: NOW });
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
    resolveSend!({ messageId: "7" });
    await Promise.all([p1, p2]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(row(db)).toMatchObject({ status: "SENT", attempts: 1, messageId: "7" });
    db.close();
  });

  it("retries definite no-send 429 up to three attempts and respects cooldown", async () => {
    const db = openShadowDb();
    const { run } = seedShadowBriefingFixture(db);
    let t = NOW().getTime();
    const now = () => new Date(t);
    const failing = vi.fn(async (_text: string) => {
      throw new ShadowDigestHttpError(429, 120, true);
    });
    await sendShadowDigest(db, run.id, failing, { now });
    expect(row(db)).toMatchObject({ status: "FAILED", attempts: 1, errorCode: "HTTP_429:120" });

    // Inside cooldown: no new send.
    t += 60_000;
    const ok = vi.fn(async (_text: string) => ({ messageId: "99" }));
    await sendShadowDigest(db, run.id, ok, { now });
    expect(ok).not.toHaveBeenCalled();

    // Cooldown elapsed: attempt 2.
    t += 61_000;
    await sendShadowDigest(db, run.id, failing, { now });
    expect(row(db)).toMatchObject({ status: "FAILED", attempts: 2 });

    // Attempt 3 fails.
    t += 121_000;
    await sendShadowDigest(db, run.id, failing, { now });
    expect(row(db)).toMatchObject({ status: "FAILED", attempts: 3 });

    // No fourth attempt.
    t += 1_000_000;
    await sendShadowDigest(db, run.id, ok, { now });
    expect(ok).not.toHaveBeenCalled();
    expect(row(db)!.attempts).toBe(3);
    db.close();
  });

  it("marks timeouts and 5xx as AMBIGUOUS and never resends", async () => {
    const db = openShadowDb();
    const { run } = seedShadowBriefingFixture(db);
    const timeoutSend = vi.fn(async (_text: string) => {
      throw new ShadowDigestHttpError(0, null, false);
    });
    await sendShadowDigest(db, run.id, timeoutSend, { now: NOW });
    expect(row(db)).toMatchObject({
      status: "AMBIGUOUS",
      errorCode: "TRANSPORT_AMBIGUOUS",
      messageId: null,
      sentAt: null,
    });
    const again = vi.fn(async (_text: string) => ({ messageId: "1" }));
    await sendShadowDigest(db, run.id, again, { now: () => new Date(NOW().getTime() + 3_600_000) });
    expect(again).not.toHaveBeenCalled();

    const db2 = openShadowDb();
    const fixture2 = seedShadowBriefingFixture(db2);
    const fiveHundred = vi.fn(async (_text: string) => {
      throw new ShadowDigestHttpError(503, null, false);
    });
    await sendShadowDigest(db2, fixture2.run.id, fiveHundred, { now: NOW });
    expect(row(db2)).toMatchObject({ status: "AMBIGUOUS", errorCode: "HTTP_503" });
    db.close();
    db2.close();
  });

  it("marks an orphaned IN_FLIGHT row AMBIGUOUS without sending", async () => {
    const db = openShadowDb();
    const { run } = seedShadowBriefingFixture(db);
    db.prepare(
      `INSERT INTO shadow_alert_deliveries
         (run_id, channel, event_key, status, attempts, updated_at, sent_at,
          provider_message_id, error_code)
       VALUES (?, 'TELEGRAM', 'shadow-digest-v1:2026-06-18:rebalance', 'IN_FLIGHT', 1,
               '2026-06-18T19:00:00.000Z', NULL, NULL, NULL)`,
    ).run(run.id);
    const send = vi.fn(async (_text: string) => ({ messageId: "1" }));
    await sendShadowDigest(db, run.id, send, { now: NOW });
    expect(send).not.toHaveBeenCalled();
    expect(row(db)).toMatchObject({ status: "AMBIGUOUS", errorCode: "ORPHANED_IN_FLIGHT" });
    db.close();
  });
});
