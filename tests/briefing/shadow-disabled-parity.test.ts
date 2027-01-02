import { afterEach, describe, expect, it } from "vitest";

import { extractDashboardPayloadFromDb } from "../../src/briefing/queries.js";
import { renderHtml } from "../../src/briefing/template.js";
import { getShadowConfig } from "../../src/config/index.js";
import { openShadowDb, seedShadowBriefingFixture } from "../shadow-fixtures.js";

const savedEnv = { ...process.env };
const AS_OF = "2026-06-18T20:10:00.000Z";

afterEach(() => {
  Object.assign(process.env, savedEnv);
});

function clearShadowEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("CUE_SHADOW_")) delete process.env[key];
  }
}

describe("shadow disabled-flag parity", () => {
  it("emits no shadow namespace and the same legacy snapshot for unset, 0, and malformed flags", () => {
    const db = openShadowDb();
    seedShadowBriefingFixture(db);
    const snapshots: Array<Record<string, unknown>> = [];
    for (const value of [undefined, "0", "maybe"]) {
      clearShadowEnv();
      if (value !== undefined) process.env.CUE_SHADOW_PUBLIC_DASHBOARD = value;
      const payload = extractDashboardPayloadFromDb(db, AS_OF);
      expect("shadow" in payload).toBe(false);
      const { generated_at: _generatedAt, ...legacy } = payload;
      snapshots.push(legacy);
      const html = renderHtml(payload);
      expect(html).not.toContain('id="shadow-panel"');
      expect(html).not.toContain("SHADOW — research, not live trades");
    }
    expect(snapshots[1]).toEqual(snapshots[0]);
    expect(snapshots[2]).toEqual(snapshots[0]);
    db.close();
  });

  it("parses new shadow flags strictly and never throws on malformed values", () => {
    clearShadowEnv();
    const defaults = getShadowConfig();
    expect(defaults).toMatchObject({
      enabled: false,
      paper: false,
      llm: false,
      publicDashboard: false,
      telegramDigest: false,
      telegramChatId: null,
      malformedKeys: [],
    });

    const malformed = getShadowConfig({
      CUE_SHADOW_LLM: "true",
      CUE_SHADOW_PUBLIC_DASHBOARD: "yes",
      CUE_SHADOW_TELEGRAM_DIGEST: "2",
    });
    expect(malformed).toMatchObject({
      llm: false,
      publicDashboard: false,
      telegramDigest: false,
      telegramChatId: null,
    });
    expect(malformed.malformedKeys).toEqual(
      expect.arrayContaining([
        "CUE_SHADOW_LLM",
        "CUE_SHADOW_PUBLIC_DASHBOARD",
        "CUE_SHADOW_TELEGRAM_DIGEST",
      ]),
    );

    const enabled = getShadowConfig({
      CUE_SHADOW_LLM: "1",
      CUE_SHADOW_PUBLIC_DASHBOARD: "1",
      CUE_SHADOW_TELEGRAM_DIGEST: "1",
      CUE_SHADOW_TELEGRAM_CHAT_ID: "  shadow-chat  ",
    });
    expect(enabled).toMatchObject({
      llm: true,
      publicDashboard: true,
      telegramDigest: true,
      telegramChatId: "shadow-chat",
      malformedKeys: [],
    });
  });

  it("documents a disabled digest destination separately from the legacy chat", () => {
    clearShadowEnv();
    process.env.TELEGRAM_CHAT_ID = "legacy-chat";
    const config = getShadowConfig();
    expect(config.telegramDigest).toBe(false);
    expect(config.telegramChatId).toBeNull();
  });
});
