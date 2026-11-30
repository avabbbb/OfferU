import { describe, expect, it } from "vitest";
import { shouldMountFloatingDock } from "./dock-guard.js";

describe("shouldMountFloatingDock", () => {
  it("hides floating dock on OfferU production origin", () => {
    expect(shouldMountFloatingDock({ origin: "https://offeru.avabbbb.com" }, { title: "" })).toBe(false);
  });

  it("hides floating dock on localhost OfferU web app", () => {
    expect(
      shouldMountFloatingDock({ origin: "http://127.0.0.1:4174" }, { title: "OfferU | 求职工作台" }),
    ).toBe(false);
    expect(
      shouldMountFloatingDock(
        { origin: "http://localhost:7410" },
        { title: "工作台", querySelector: (sel) => (sel === 'meta[name="offeru-app"]' ? {} : null) },
      ),
    ).toBe(false);
  });

  it("keeps floating dock on local ATS test fixture pages", () => {
    expect(
      shouldMountFloatingDock(
        { origin: "http://127.0.0.1:18765" },
        { title: "飞书招聘 - 在线网申", querySelector: () => null },
      ),
    ).toBe(true);
  });

  it("keeps floating dock on external job portals", () => {
    expect(
      shouldMountFloatingDock({ origin: "https://jobs.bytedance.com" }, { title: "字节跳动招聘" }),
    ).toBe(true);
  });
});
