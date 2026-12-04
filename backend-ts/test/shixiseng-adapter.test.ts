import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  parseShixisengDetail,
  parseShixisengSearch,
  stripShixisengFontEncrypt,
} from "../src/routes/companion/shixiseng";

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/shixiseng/${name}`, import.meta.url), "utf8");

describe("Shixiseng parser", () => {
  it("parses search cards, strips PUA glyphs and normalizes URLs", () => {
    const items = parseShixisengSearch(fixture("search.html"));
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      title: "产品实习生",
      company: "示例公司",
      location: "上海",
      url: "https://www.shixiseng.com/intern/inn_abc123",
      salary: "200/天",
      employment_type: "实习",
    });
    expect(items[0].tags).toEqual(["周末双休", "可转正"]);
    expect(items[0].url).not.toContain("?");
    expect(items[1]).toMatchObject({
      title: "运营实习生",
      company: "另一家公司",
      location: "北京",
      url: "https://www.shixiseng.com/intern/inn_def456",
    });
  });

  it("parses detail title, JD and salary", () => {
    const detail = parseShixisengDetail(fixture("detail.html"));
    expect(detail.title).toBe("产品实习生");
    expect(detail.salary).toBe("250/天");
    expect(detail.jd).toContain("负责产品需求整理");
    expect(detail.jd).toContain("每周到岗 4 天");
  });

  it("decodes entity text and drops private-use glyphs", () => {
    expect(stripShixisengFontEncrypt("产品&#xe5d8;实习生\ue5d8")).toBe("产品实习生");
    expect(stripShixisengFontEncrypt("  正常   文本  ")).toBe("正常 文本");
  });
});
