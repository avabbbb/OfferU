import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BOARD_ACTIVITY_MAX_HR_NAME,
  BOARD_ACTIVITY_MAX_ITEMS,
  BOARD_ACTIVITY_MAX_LAST_MESSAGE,
  BOARD_ACTIVITY_PLATFORMS,
  BOARD_ACTIVITY_STATUSES,
  detectBoardPlatform,
  readBoardActivities,
  type BoardActivityPlatform,
} from "./board-activity-reader";

const fixture = (name: string) => readFileSync(join(__dirname, "__fixtures__", "board-activity", `${name}.html`), "utf8");
const parseDoc = (html: string) => new DOMParser().parseFromString(html, "text/html");

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("board activity passive DOM reader", () => {
  const cases: Array<{ platform: BoardActivityPlatform; url: string; expectedStatuses: string[] }> = [
    { platform: "boss", url: "https://www.zhipin.com/web/geek/chat", expectedStatuses: ["replied", "delivered", "interview"] },
    { platform: "zhilian", url: "https://i.zhaopin.com/apply", expectedStatuses: ["viewed", "replied", "rejected"] },
    { platform: "liepin", url: "https://www.liepin.com/apply", expectedStatuses: ["viewed", "replied"] },
    { platform: "job51", url: "https://ehire.51job.com/apply", expectedStatuses: ["delivered", "replied", "rejected"] },
  ];

  it.each(cases)("extracts >= 2 structured records from the $platform fixture", ({ platform, url, expectedStatuses }) => {
    const doc = parseDoc(fixture(platform));
    const result = readBoardActivities(doc, { url });
    expect(result.platform).toBe(platform);
    expect(result.records.length).toBeGreaterThanOrEqual(2);
    expect(result.skipped).toBe(0);
    expect(result.truncated).toBe(false);
    for (const record of result.records) {
      expect(record.platform).toBe(platform);
      expect(BOARD_ACTIVITY_PLATFORMS).toContain(record.platform);
      expect(BOARD_ACTIVITY_STATUSES).toContain(record.board_status);
      expect(record.company.length).toBeGreaterThan(0);
      expect(record.company.length).toBeLessThanOrEqual(120);
      expect(record.title.length).toBeGreaterThan(0);
      expect(record.title.length).toBeLessThanOrEqual(160);
      if (record.hr_name !== undefined) expect(record.hr_name.length).toBeLessThanOrEqual(BOARD_ACTIVITY_MAX_HR_NAME);
      if (record.last_message !== undefined) expect(record.last_message.length).toBeLessThanOrEqual(BOARD_ACTIVITY_MAX_LAST_MESSAGE);
      if (record.url !== undefined) expect(record.url).toMatch(/^https?:\/\//);
    }
    expect(new Set(result.records.map((record) => record.board_status))).toEqual(new Set(expectedStatuses));
  });

  it("reads the BOSS interview time and HR message without inventing fields", () => {
    const result = readBoardActivities(parseDoc(fixture("boss")), { platform: "boss" });
    const interview = result.records.find((record) => record.board_status === "interview");
    expect(interview).toMatchObject({
      company: "阿里云",
      title: "服务端研发工程师",
      hr_name: "张工",
      interview_at: "2026-12-29T10:00",
    });
    const replied = result.records.find((record) => record.board_status === "replied");
    expect(replied?.last_message).toContain("简历");
    expect(replied?.url).toBe("https://www.zhipin.com/job_detail/boss001.html");
  });

  it("detects all four board hosts and returns empty for unknown hosts", () => {
    expect(detectBoardPlatform("https://www.zhipin.com/web/geek/chat")).toBe("boss");
    expect(detectBoardPlatform("https://i.zhaopin.com/apply")).toBe("zhilian");
    expect(detectBoardPlatform("https://ehire.51job.com/apply")).toBe("job51");
    expect(detectBoardPlatform("https://www.liepin.com/apply")).toBe("liepin");
    expect(detectBoardPlatform("https://www.google.com/")).toBeNull();
    const unknown = readBoardActivities(parseDoc(fixture("boss")), { url: "https://www.google.com/" });
    expect(unknown).toMatchObject({ platform: null, records: [], truncated: false });
  });

  it("bounds card count and free text fields instead of emitting unbounded payloads", () => {
    const cards = Array.from({ length: BOARD_ACTIVITY_MAX_ITEMS + 10 }, (_, index) => `
      <div data-board-card data-company="公司-${index}" data-title="岗位-${index}" data-status="replied"
           data-hr-name="${"人".repeat(120)}" data-last-message="${"讯".repeat(600)}"></div>`).join("");
    const result = readBoardActivities(parseDoc(`<div>${cards}</div>`), { platform: "boss" });
    expect(result.records).toHaveLength(BOARD_ACTIVITY_MAX_ITEMS);
    expect(result.truncated).toBe(true);
    expect(result.records.every((record) => (record.hr_name ?? "").length <= BOARD_ACTIVITY_MAX_HR_NAME)).toBe(true);
    expect(result.records.every((record) => (record.last_message ?? "").length <= BOARD_ACTIVITY_MAX_LAST_MESSAGE)).toBe(true);
  });

  it("skips unreadable cards and never clicks, submits, navigates or touches the network", () => {
    const clickSpy = vi.spyOn(HTMLElement.prototype, "click").mockImplementation(() => undefined);
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => undefined);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const doc = parseDoc(`${fixture("boss")}<div class="chat-item"><span class="company-name">缺岗位</span></div>`);
    const before = doc.defaultView?.location.href;
    const result = readBoardActivities(doc, { url: "https://www.zhipin.com/web/geek/chat" });
    expect(result.records.length).toBeGreaterThanOrEqual(2);
    expect(result.skipped).toBe(1);
    expect(clickSpy).not.toHaveBeenCalled();
    expect(submitSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(doc.defaultView?.location.href).toBe(before);
  });
});
