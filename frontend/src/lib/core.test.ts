import { describe, expect, it } from "vitest";

import { isAppSwrKey } from "@/lib/core";

describe("isAppSwrKey (SWR refreshAll invalidation)", () => {
  it("matches Core tool keys, URL keys, and all Career OS / Proactive string & tuple keys on desktop", () => {
    const desktopBase = "http://127.0.0.1:8766";
    expect(isAppSwrKey(["tool", "overview", "{}"], desktopBase)).toBe(true);
    expect(isAppSwrKey("http://127.0.0.1:8766/api/config/", desktopBase)).toBe(true);
    expect(isAppSwrKey("/api/config/", desktopBase)).toBe(true);
    expect(isAppSwrKey("career-os-goals", desktopBase)).toBe(true);
    expect(isAppSwrKey("career-os-schedules", desktopBase)).toBe(true);
    expect(isAppSwrKey("career-os-inbox-feed", desktopBase)).toBe(true);
    expect(isAppSwrKey("agent-proactive", desktopBase)).toBe(true);
    expect(isAppSwrKey("offeru-byoa-status", desktopBase)).toBe(true);
    expect(isAppSwrKey(["career-os-panels", 1], desktopBase)).toBe(true);
    expect(isAppSwrKey(["career-os-triage", "today"], desktopBase)).toBe(true);
    expect(isAppSwrKey(["agent-memory-layers", 42], desktopBase)).toBe(true);
    expect(isAppSwrKey(["autonomy-status", "default"], desktopBase)).toBe(true);
  });

  it("matches tuple & relative keys in local-web mode without matching unrelated keys", () => {
    expect(isAppSwrKey(["career-os-panels", 1], "")).toBe(true);
    expect(isAppSwrKey("/api/config/", "")).toBe(true);
    expect(isAppSwrKey("unrelated-third-party-key", "")).toBe(false);
    expect(isAppSwrKey(["other", 1], "")).toBe(false);
  });
});
