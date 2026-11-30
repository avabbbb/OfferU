import { afterEach, describe, expect, it } from "vitest";

import { applyUiPrefs, collectUiPrefs } from "./dataExport";

describe("导出全部数据: interface preferences", () => {
  afterEach(() => window.localStorage.clear());

  it("carries preferences but never this browser's pairing with a local companion", () => {
    window.localStorage.setItem("offeru.jobs.mode", "board");
    window.localStorage.setItem("offeru_onboarding", "done");
    window.localStorage.setItem("offeru.ui_token", "lite-token");
    window.localStorage.setItem("offeru.local_bridge_token", "pairing-token");
    window.localStorage.setItem("offeru.local_bridge_auth", "auth-token");
    window.localStorage.setItem("other.app", "x");
    expect(collectUiPrefs()).toEqual({ "offeru.jobs.mode": "board", offeru_onboarding: "done" });

    window.localStorage.clear();
    expect(applyUiPrefs({ "offeru.jobs.mode": "list", "offeru.local_bridge_token": "stale", "offeru.local_bridge_auth": "stale" })).toBe(1);
    expect(window.localStorage.getItem("offeru.local_bridge_token")).toBeNull();
    expect(window.localStorage.getItem("offeru.jobs.mode")).toBe("list");
  });
});
