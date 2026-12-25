import { describe, expect, it } from "vitest";

import { ATS_PLATFORMS, ATS_TENANTS, loadAtsTenants } from "../src/routes/companion/acquisition/catalogs/ats";
import { BEISEN_TENANTS, loadBeisenTenants } from "../src/routes/companion/acquisition/catalogs/beisen";
import { FEISHU_TENANTS, loadFeishuTenants } from "../src/routes/companion/acquisition/catalogs/feishu";
import {
  INDUSTRIES,
  INDUSTRY_DIRECTORY,
  INDUSTRY_IDS,
  directoryBySource,
  listIndustryDirectory,
  directoryEntryId,
} from "../src/routes/companion/acquisition/catalogs/industry-directory";
import { loadMokaTenants, MOKA_TENANTS } from "../src/routes/companion/acquisition/catalogs/moka";
import { parseCareerPortalUrl } from "../src/routes/companion/acquisition/catalogs/url-parser";

const EXPECTED_INDUSTRIES = [
  "ai_llm",
  "internet",
  "semiconductor_hardware",
  "ev_robotics",
  "gaming_media",
  "fintech",
  "advanced_manufacturing",
  "consumer_retail",
  "enterprise_saas",
] as const;

describe("curated industry directory", () => {
  it("contains 40-60 live-probed entries across all 9 industries", () => {
    expect(INDUSTRY_DIRECTORY.length).toBeGreaterThanOrEqual(40);
    expect(INDUSTRY_DIRECTORY.length).toBeLessThanOrEqual(60);
    expect(INDUSTRY_IDS).toEqual([...EXPECTED_INDUSTRIES]);
    expect(INDUSTRIES.map((industry) => industry.id)).toEqual([...EXPECTED_INDUSTRIES]);
    for (const industry of INDUSTRIES) {
      expect(industry.label.length).toBeGreaterThan(0);
      const count = INDUSTRY_DIRECTORY.filter((entry) => entry.industry === industry.id).length;
      expect(count, `industry ${industry.id}`).toBeGreaterThanOrEqual(4);
    }
  });

  it("marks every entry verified with a valid probe date and provenance", () => {
    const ids = new Set<string>();
    for (const entry of INDUSTRY_DIRECTORY) {
      expect(entry.verified).toBe(true);
      expect(EXPECTED_INDUSTRIES).toContain(entry.industry);
      expect(entry.last_verified_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isFinite(Date.parse(entry.last_verified_at))).toBe(true);
      expect(entry.provenance).toContain("public careers page live probe");
      expect(entry.name.length).toBeGreaterThan(0);
      expect(entry.key.length).toBeGreaterThan(0);
      expect(entry.url.startsWith("https://")).toBe(true);
      const id = directoryEntryId(entry);
      expect(ids.has(id), `duplicate entry id ${id}`).toBe(false);
      ids.add(id);
    }
  });

  it("covers every public multi-tenant source and keeps legacy seeds", () => {
    const sources = new Set(INDUSTRY_DIRECTORY.map((entry) => entry.source_id));
    for (const source of ["beisen", "feishu", "moka", ...ATS_PLATFORMS]) {
      expect(sources.has(source as never), `source ${source}`).toBe(true);
    }
    const keys = new Set(INDUSTRY_DIRECTORY.map((entry) => directoryEntryId(entry)));
    for (const expected of [
      "beisen:haige",
      "beisen:cnnc",
      "beisen:dreame",
      "beisen:cafedecoral",
      "feishu:xiaopeng",
      "feishu:nio",
      "feishu:lilithgames",
      "feishu:agirobot",
      "moka:high-flyer/140576",
      "moka:moonshot/148506",
      "moka:zphz/148983",
      "moka:cambricon/1113",
      "moka:trinasolar/126157",
      "ats_greenhouse:stripe",
      "ats_ashby:openai",
      "ats_smartrecruiters:Ubisoft2",
      "ats_workday:nvidia:NVIDIAExternalCareerSite",
      "ats_workable:huggingface",
      "ats_lever:15five",
    ]) {
      expect(keys.has(expected), `missing ${expected}`).toBe(true);
    }
  });

  it("returns fresh copies and filters by source/industry", () => {
    const all = listIndustryDirectory();
    expect(all).toHaveLength(INDUSTRY_DIRECTORY.length);
    const beisen = directoryBySource("beisen");
    expect(beisen).toHaveLength(9);
    beisen[0].name = "mutated";
    expect(directoryBySource("beisen")[0].name).not.toBe("mutated");
    expect(listIndustryDirectory({ industry: "fintech" }).every((entry) => entry.industry === "fintech")).toBe(true);
  });

  it("derives catalog defaults from the directory", () => {
    const countBySource = (source: string) => INDUSTRY_DIRECTORY.filter((entry) => entry.source_id === source).length;
    expect(BEISEN_TENANTS).toHaveLength(countBySource("beisen"));
    expect(loadBeisenTenants("")).toHaveLength(countBySource("beisen"));
    expect(FEISHU_TENANTS).toHaveLength(countBySource("feishu"));
    expect(loadFeishuTenants("")).toHaveLength(countBySource("feishu"));
    expect(MOKA_TENANTS).toHaveLength(countBySource("moka"));
    expect(loadMokaTenants(" ")).toHaveLength(countBySource("moka"));
    for (const platform of ATS_PLATFORMS) {
      expect(ATS_TENANTS[platform]).toHaveLength(countBySource(platform));
      expect(loadAtsTenants(platform, {})).toHaveLength(countBySource(platform));
    }
    expect(ATS_TENANTS.ats_greenhouse).toHaveLength(23);
    expect(ATS_TENANTS.ats_ashby).toHaveLength(6);
    expect(ATS_TENANTS.ats_smartrecruiters).toHaveLength(6);
    expect(ATS_TENANTS.ats_workday).toHaveLength(3);
    expect(ATS_TENANTS.ats_workable).toHaveLength(2);
    expect(ATS_TENANTS.ats_lever).toHaveLength(2);
    // Existing default-seed assumptions in older tests remain valid.
    expect(ATS_TENANTS.ats_greenhouse[0].slug).toBe("stripe");
    expect(ATS_TENANTS.ats_smartrecruiters[0].slug).toBe("Ubisoft2");
    expect(ATS_TENANTS.ats_ashby[0].slug).toBe("openai");
    expect(ATS_TENANTS.ats_workday[0].slug).toBe("nvidia");
    expect(ATS_TENANTS.ats_workday[0]).toMatchObject({
      host: "nvidia.wd5.myworkdayjobs.com",
      site: "NVIDIAExternalCareerSite",
    });
    expect(ATS_TENANTS.ats_lever.map((tenant) => tenant.region)).toEqual(["us", "us"]);
    expect(MOKA_TENANTS.some((tenant) => tenant.site === "campus")).toBe(true);
  });
});

describe("parseCareerPortalUrl", () => {
  it("parses all nine supported ATS platforms", () => {
    expect(parseCareerPortalUrl("https://boards.greenhouse.io/figma")).toEqual({
      source_id: "ats_greenhouse",
      key: "figma",
      name: "figma",
      slug: "figma",
      tenant: { slug: "figma" },
    });
    expect(parseCareerPortalUrl("https://job-boards.greenhouse.io/anthropic/jobs/123?utm=1#top")).toMatchObject({
      source_id: "ats_greenhouse",
      key: "anthropic",
      tenant: { slug: "anthropic" },
    });

    expect(parseCareerPortalUrl("https://jobs.lever.co/15five")).toMatchObject({
      source_id: "ats_lever",
      key: "15five",
      tenant: { slug: "15five", region: "us" },
    });
    expect(parseCareerPortalUrl("https://jobs.eu.lever.co/15five/abc-123/apply")).toMatchObject({
      source_id: "ats_lever",
      key: "15five",
      tenant: { slug: "15five", region: "eu" },
    });

    expect(parseCareerPortalUrl("https://jobs.ashbyhq.com/openai")).toMatchObject({
      source_id: "ats_ashby",
      key: "openai",
      name: "openai",
      tenant: { slug: "openai" },
    });

    expect(parseCareerPortalUrl("https://apply.workable.com/huggingface/")).toMatchObject({
      source_id: "ats_workable",
      key: "huggingface",
      tenant: { slug: "huggingface" },
    });
    expect(parseCareerPortalUrl("https://apply.workable.com/joom/j/ABC123/")).toMatchObject({
      source_id: "ats_workable",
      key: "joom",
    });

    expect(parseCareerPortalUrl("https://jobs.smartrecruiters.com/Ubisoft2")).toMatchObject({
      source_id: "ats_smartrecruiters",
      key: "Ubisoft2",
      tenant: { slug: "Ubisoft2" },
    });
    expect(parseCareerPortalUrl("https://careers.smartrecruiters.com/BoschGroup/123-engineer")).toMatchObject({
      source_id: "ats_smartrecruiters",
      key: "BoschGroup",
    });

    expect(parseCareerPortalUrl("https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite")).toMatchObject({
      source_id: "ats_workday",
      key: "nvidia:NVIDIAExternalCareerSite",
      name: "nvidia",
      tenant: {
        slug: "nvidia",
        host: "nvidia.wd5.myworkdayjobs.com",
        site: "NVIDIAExternalCareerSite",
      },
    });
    expect(parseCareerPortalUrl("https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite/job/123")).toMatchObject({
      source_id: "ats_workday",
      key: "nvidia:NVIDIAExternalCareerSite",
      tenant: {
        slug: "nvidia",
        host: "nvidia.wd5.myworkdayjobs.com",
        site: "NVIDIAExternalCareerSite",
      },
    });

    expect(parseCareerPortalUrl("https://haige.zhiye.com/")).toMatchObject({
      source_id: "beisen",
      key: "haige",
      name: "haige",
      tenant: { slug: "haige" },
    });

    expect(parseCareerPortalUrl("https://xiaopeng.jobs.feishu.cn/index/")).toMatchObject({
      source_id: "feishu",
      key: "xiaopeng",
      name: "xiaopeng",
      tenant: { slug: "xiaopeng" },
    });

    expect(parseCareerPortalUrl("https://app.mokahr.com/social-recruitment/high-flyer/140576")).toMatchObject({
      source_id: "moka",
      key: "high-flyer/140576",
      name: "high-flyer",
      tenant: { org: "high-flyer", siteId: "140576", site: "social" },
    });
    expect(parseCareerPortalUrl("https://app.mokahr.com/campus-recruitment/trinasolar/126157/")).toMatchObject({
      source_id: "moka",
      key: "trinasolar/126157",
      tenant: { org: "trinasolar", siteId: "126157", site: "campus" },
    });
  });

  it("parses every directory URL back to its own source, key and identifiers", () => {
    for (const entry of INDUSTRY_DIRECTORY) {
      const parsed = parseCareerPortalUrl(entry.url);
      expect(parsed, entry.url).not.toBeNull();
      expect(parsed!.source_id).toBe(entry.source_id);
      expect(parsed!.key).toBe(entry.key);
      if (entry.slug !== undefined) expect(parsed!.tenant.slug).toBe(entry.slug);
      if (entry.org !== undefined) expect(parsed!.tenant.org).toBe(entry.org);
      if (entry.siteId !== undefined) expect(parsed!.tenant.siteId).toBe(entry.siteId);
      if (entry.site !== undefined && entry.source_id === "moka") expect(parsed!.tenant.site).toBe(entry.site);
      if (entry.site !== undefined && entry.source_id === "ats_workday") expect(parsed!.tenant.site).toBe(entry.site);
      if (entry.host !== undefined) expect(parsed!.tenant.host).toBe(entry.host);
      if (entry.region !== undefined) expect(parsed!.tenant.region).toBe(entry.region);
    }
  });

  it("rejects non-HTTPS, credentialed, private-IP and malformed URLs", () => {
    const rejected = [
      "http://boards.greenhouse.io/figma",
      "ftp://boards.greenhouse.io/figma",
      "javascript:alert(1)",
      "not a url",
      "",
      "   ",
      "https://user:pass@boards.greenhouse.io/figma",
      "https://user@boards.greenhouse.io/figma",
      "https://boards.greenhouse.io:8443/figma",
      "https://boards.greenhouse.io/",
      "https://boards.greenhouse.io/embed/job_board?for=figma",
      "https://127.0.0.1/figma",
      "https://10.0.0.1/figma",
      "https://192.168.1.10/figma",
      "https://169.254.169.254/latest/meta-data",
      "https://172.16.0.5/figma",
      "https://0.0.0.0/figma",
      "https://[::1]/figma",
      "https://localhost/figma",
      "https://metadata.google.internal/figma",
      "https://boards.greenhouse.io.evil.example/figma",
      "https://example.com/careers/figma",
      "https://www.zhiye.com/",
      "https://api.zhiye.com/",
      "https://zhiye.com/haige",
      "https://www.jobs.feishu.cn/index/",
      "https://api.jobs.feishu.cn/index/",
      "https://xiaopeng.jobs.feishu.cn.evil.example/index/",
      "https://nvidia.wd5.myworkdayjobs.com/",
      "https://nvidia.wd5.myworkdayjobs.com.evil.example/NVIDIAExternalCareerSite",
      "https://nvidia.myworkdayjobs.com/NVIDIAExternalCareerSite",
      "https://app.mokahr.com/social-recruitment/high-flyer/not-a-number",
      "https://app.mokahr.com/apply/high-flyer/140576",
      "https://app.mokahr.com/social-recruitment/high-flyer",
      "https://jobs.smartrecruiters.com/744000168968638",
      "https://apply.workable.com/j/ABC123/",
    ];
    for (const url of rejected) {
      expect(parseCareerPortalUrl(url), url).toBeNull();
    }
    expect(parseCareerPortalUrl(undefined as unknown as string)).toBeNull();
    expect(parseCareerPortalUrl(null as unknown as string)).toBeNull();
  });

  it("normalizes uppercase hosts and ignores query/hash", () => {
    expect(parseCareerPortalUrl("  https://BOARDS.Greenhouse.IO/figma/?gh_src=abc#apply  ")).toMatchObject({
      source_id: "ats_greenhouse",
      key: "figma",
      tenant: { slug: "figma" },
    });
    expect(parseCareerPortalUrl("https://NVIDIA.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite?x=1")).toMatchObject({
      source_id: "ats_workday",
      key: "nvidia:NVIDIAExternalCareerSite",
      tenant: { slug: "nvidia", host: "nvidia.wd5.myworkdayjobs.com", site: "NVIDIAExternalCareerSite" },
    });
  });
});
