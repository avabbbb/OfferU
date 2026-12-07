import { describe, expect, it } from "vitest";

import {
  PLATFORMS,
  canonicalJobKey,
  formatAcquisitionSummary,
  isAnonymousCompany,
  jobUrlKey,
  listAcquisitionSources,
  validateAcquisitionInput,
} from "@offeru/core";

describe("acquisition source registry", () => {
  it("lists all 14 sources with labels and safe defaults", () => {
    const sources = listAcquisitionSources();
    const byId = new Map<string, (typeof sources)[number]>(sources.map((source) => [source.id, source]));

    expect(sources).toHaveLength(14);
    expect(byId.get("shixiseng")).toMatchObject({
      label: "实习僧",
      enabled: true,
      default_enabled: true,
      requires_login: false,
      session_kind: "http",
    });
    expect(byId.get("beisen")).toMatchObject({ label: "北森", default_enabled: true });
    expect(byId.get("feishu")).toMatchObject({ label: "飞书招聘", default_enabled: true });
    expect(byId.get("moka")).toMatchObject({ label: "Moka", default_enabled: true });
    for (const id of ["ats_greenhouse", "ats_lever", "ats_ashby", "ats_workable", "ats_smartrecruiters", "ats_workday"]) {
      expect(byId.get(id)).toMatchObject({ default_enabled: true, requires_login: false });
    }

    for (const id of ["boss", "zhilian", "job51", "liepin"]) {
      expect(byId.get(id)).toMatchObject({
        default_enabled: false,
        enabled: false,
        requires_login: true,
      });
    }
    expect(byId.get("boss")).toMatchObject({ label: "BOSS 直聘", session_kind: "cli" });
    expect(byId.get("zhilian")).toMatchObject({ label: "智联招聘" });
    expect(byId.get("job51")).toMatchObject({ label: "前程无忧 51job" });
    expect(byId.get("liepin")).toMatchObject({ label: "猎聘" });
  });

  it("does not mutate the registry copy", () => {
    const first = listAcquisitionSources();
    first[0].label = "changed";
    expect(listAcquisitionSources()[0].label).toBe("实习僧");
  });
});

describe("validateAcquisitionInput", () => {
  it("accepts multiple sources in order, deduplicating repeats", () => {
    const input = validateAcquisitionInput({
      source_ids: ["shixiseng", "beisen", "feishu", "beisen"],
      query: "AI 产品经理",
      location: "上海",
      max_results: 30,
      hire_type: "intern",
    });

    expect(input.source_ids).toEqual(["shixiseng", "beisen", "feishu"]);
    expect(input.keywords).toEqual(["AI 产品经理"]);
    expect(input.location).toBe("上海");
    expect(input.max_results).toBe(30);
    expect(input.hire_type).toBe("intern");
  });

  it("rejects unknown sources", () => {
    expect(() => validateAcquisitionInput({
      source_ids: ["shixiseng", "nope"],
      query: "AI 产品经理",
    })).toThrow(/未知来源|nope/);
  });

  it("allows omitted source_ids for auto routing but rejects bad queries and too many sources", () => {
    expect(validateAcquisitionInput({ query: "AI" }).source_ids).toEqual([]);
    expect(() => validateAcquisitionInput({ source_ids: ["boss"], query: "" })).toThrow(/query/);
    expect(() => validateAcquisitionInput({
      source_ids: ["shixiseng", "beisen", "feishu", "moka", "boss", "zhilian", "job51", "liepin",
        "ats_greenhouse", "ats_lever", "ats_ashby", "ats_workable", "ats_smartrecruiters", "ats_workday", "x"],
      query: "AI",
    })).toThrow(/14|最多/);
  });

  it("keeps the include_boss alias and include_login_sources hint", () => {
    const viaAlias = validateAcquisitionInput({
      source_ids: ["shixiseng"],
      query: "算法",
      include_boss: true,
    });
    expect(viaAlias.include_login_sources).toBe(true);
    expect(viaAlias.include_boss).toBe(true);

    const explicit = validateAcquisitionInput({
      source_ids: ["boss"],
      query: "算法",
      include_login_sources: true,
    });
    expect(explicit.include_login_sources).toBe(true);
    expect(explicit.include_boss).toBe(false);
  });

  it("formats a multi-source summary without hardcoding Shixiseng", () => {
    const input = validateAcquisitionInput({
      source_ids: ["beisen", "boss"],
      query: "后端,Java",
      location: "北京",
      max_results: 20,
    });
    const summary = formatAcquisitionSummary(input);
    expect(summary).toContain("北森");
    expect(summary).toContain("BOSS 直聘");
    expect(summary).toContain("后端、Java");
    expect(summary).not.toContain("实习僧");
  });
});

describe("cross-source canonical keys", () => {
  it("normalizes company suffixes and whitespace", () => {
    const a = canonicalJobKey({ title: "AI 产品经理", company: "字节跳动有限公司", location: "上海" });
    const b = canonicalJobKey({ title: "ai 产品经理", company: "字节跳动", location: "上海市" });
    expect(a).toBe(b);
    expect(a).toContain("字节跳动");

    const us = canonicalJobKey({ title: "Backend Engineer", company: "Acme, Inc.", location: "Remote" });
    const usShort = canonicalJobKey({ title: "backend engineer", company: "Acme", location: "remote" });
    expect(us).toBe(usShort);
  });

  it("returns an empty key for anonymous headhunter companies", () => {
    for (const company of ["某大型互联网公司", "某知名AI企业", "某头部大厂", "某某集团"]) {
      expect(isAnonymousCompany(company)).toBe(true);
      expect(canonicalJobKey({ title: "高级算法工程师", company, location: "北京" })).toBe("");
    }
    expect(isAnonymousCompany("字节跳动")).toBe(false);
    expect(isAnonymousCompany("某科技有限公司")).toBe(true);
  });

  it("never builds a key from placeholder company/title fallbacks", () => {
    expect(canonicalJobKey({ title: "后端开发", company: "未知公司", location: "上海" })).toBe("");
    expect(canonicalJobKey({ title: "未命名岗位", company: "字节跳动", location: "上海" })).toBe("");
  });

  it("does not merge different roles at the same company", () => {
    const pm = canonicalJobKey({ title: "产品经理", company: "腾讯", location: "深圳" });
    const dev = canonicalJobKey({ title: "后端开发", company: "腾讯", location: "深圳" });
    expect(pm).not.toBe(dev);
  });
});

describe("jobUrlKey site-specific normalization", () => {
  it("keeps the existing BOSS and Xiaohongshu behavior", () => {
    expect(jobUrlKey("https://www.zhipin.com/job_detail/abc123.html?lid=1&securityId=2")).toBe("boss:abc123");
    expect(jobUrlKey("https://www.xiaohongshu.com/explore/64f0abc?xsec_token=1")).toBe("xhs:64f0abc");
  });

  it("normalizes Zhilian detail URLs and ignores search/tracking URLs", () => {
    expect(jobUrlKey("https://jobs.zhaopin.com/CC123456789J40000000000.htm?refcode=1")).toBe("zhilian:cc123456789j40000000000");
    expect(jobUrlKey("https://www.zhaopin.com/jobdetail/CC987654321J00000000000.htm")).toBe("zhilian:cc987654321j00000000000");
    expect(jobUrlKey("https://sou.zhaopin.com/?kw=Java&jl=530")).not.toContain("zhilian:");
    expect(jobUrlKey("https://www.zhaopin.com/company/abc.htm")).not.toContain("zhilian:");
    expect(jobUrlKey("https://sou.zhaopin.com/jobs/list.htm")).not.toContain("zhilian:");
  });

  it("normalizes 51job detail URLs only", () => {
    expect(jobUrlKey("https://jobs.51job.com/shanghai/12345678.html?s=01&t=0")).toBe("job51:12345678");
    expect(jobUrlKey("https://www.51job.com/shanghai/12345678.html")).toBe("job51:12345678");
    expect(jobUrlKey("https://we.51job.com/pc/search?keyword=Java&jobArea=020000")).not.toContain("job51:");
    expect(jobUrlKey("https://www.51job.com/company/12345678.html")).not.toContain("job51:");
    expect(jobUrlKey("https://jobs.51job.com/company/12345678.html")).not.toContain("job51:");
  });

  it("normalizes Liepin direct and headhunter detail URLs", () => {
    expect(jobUrlKey("https://www.liepin.com/job/1961234567.shtml?d_sfrom=search")).toBe("liepin:1961234567");
    expect(jobUrlKey("https://www.liepin.com/a/1961234567.shtml")).toBe("liepin:1961234567");
  });
});

describe("job evaluation platform labels", () => {
  it("knows every acquisition source id", () => {
    for (const source of listAcquisitionSources()) {
      expect(PLATFORMS[source.id]).toBe(source.label);
    }
  });
});
