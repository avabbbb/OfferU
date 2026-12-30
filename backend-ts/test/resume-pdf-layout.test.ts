// Module E Wave 1 / Part E-3: PDF layout, CJK fonts, contact links, export naming and measure guards.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  checkStyle,
  FONTS,
  inlineHtml,
  normalizeResume,
  renderResumeHtml,
  resolveStyle,
  resumeFileName,
  resumeToMarkdown,
  stripTargetPrefix,
  templateCss,
  toolSpec,
  validateArgs,
} from "@offeru/core";
import { afterEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app";
import { bundledFontCss, fontDir, waitFontsReady } from "../src/routes/companion/resume";
import { SqliteCoreStore } from "../src/store";
import { callTool } from "../src/tools";

const stores: SqliteCoreStore[] = [];
afterEach(() => {
  for (const store of stores) store.close();
  stores.length = 0;
});

function openStore(): SqliteCoreStore {
  const store = new SqliteCoreStore(":memory:");
  stores.push(store);
  return store;
}

const baseResume = {
  version: 1,
  basics: {
    name: "陈远航",
    target: "求职意向：后端开发",
    contacts: [
      { label: "", value: "https://example.com/a?x=1&y=2" },
      { label: "作品集", value: "[个人主页 ↗](https://example.com/p)" },
      { label: "链接", value: "[https://label.dev](https://target.dev)" },
      { label: "", value: "https://plain.dev/path, 联系" },
    ],
  },
  sections: [
    {
      id: "s1",
      type: "work",
      title: "工作经历",
      hidden: false,
      items: [
        {
          id: "i1",
          title: "示例公司",
          subtitle: "后端开发",
          date: "2025.07 - 至今",
          location: "",
          bullets: ["接口 QPS 提升 30%"],
          text: "",
        },
      ],
    },
  ],
};

describe("Part E-3: target prefix dedupe without breaking normalize", () => {
  it("stripTargetPrefix strips repeated prefixes and render/markdown emit one label", () => {
    expect(stripTargetPrefix("求职意向：后端开发")).toBe("后端开发");
    expect(stripTargetPrefix("意向岗位: 后端开发")).toBe("后端开发");
    expect(stripTargetPrefix("求职意向：求职意向：后端开发")).toBe("后端开发");
    expect(stripTargetPrefix("后端开发")).toBe("后端开发");

    const resume = normalizeResume(baseResume);
    // normalizeResume still does not strip (golden contract).
    expect(resume.basics.target).toBe("求职意向：后端开发");

    const html = renderResumeHtml(resume);
    expect(html).toContain("求职意向：后端开发");
    expect(html).not.toContain("求职意向：求职意向");
    expect((html.match(/求职意向/g) ?? []).length).toBe(1);

    const md = resumeToMarkdown(resume);
    expect(md).toContain("求职意向：后端开发");
    expect((md.match(/求职意向/g) ?? []).length).toBe(1);
  });
});

describe("Part E-3: PDF layout rules", () => {
  it("renders concrete @page margins, print rules, page-break controls and kami paper background", () => {
    const resume = normalizeResume(baseResume);
    const classic = renderResumeHtml(resume, { template: "classic" });
    expect(classic).toContain("@page { size: A4; margin: 7mm 0 7mm 0; background: #fff; }");
    expect(classic).toContain("@media print");
    expect(classic).toContain(".resume h2, .resume h3 { break-after: avoid; page-break-after: avoid; }");
    expect(classic).toContain(".resume .item, .resume li { break-inside: avoid; page-break-inside: avoid; }");
    expect(classic).toContain(".resume { min-height: 0; padding-top: 0; padding-bottom: 0; background: #fff; }");
    expect(classic).toContain("-webkit-print-color-adjust: exact; print-color-adjust: exact;");

    const kami = renderResumeHtml(resume, { template: "kami" });
    expect(kami).toContain("@page { size: A4; margin: 11mm 0 11mm 0; background: #f5f4ed; }");
    expect(kami).toContain("@media print { html, body { background: #f5f4ed;");
    expect(kami).toContain(".resume { min-height: 0; padding-top: 0; padding-bottom: 0; background: #f5f4ed; }");
    expect(kami).toContain("--font: \"Source Han Serif SC\", \"Noto Serif SC\", \"Noto Serif CJK SC\", \"Songti SC\", \"STSong\", \"SimSun\", Georgia, serif");
    expect(kami).not.toContain("OfferU Noto Sans SC");
  });

  it("notion bullets use normal-flow markers with no absolute/relative offsets", () => {
    const css = templateCss("notion");
    expect(css).toContain("content: \"▸\"");
    expect(css).toContain("display: inline-block");
    expect(css).not.toMatch(/\.resume ul > li\s*\{[^}]*position:\s*relative/);
    expect(css).not.toMatch(/\.resume ul > li::before\s*\{[^}]*position:\s*absolute/);
    const html = renderResumeHtml(normalizeResume(baseResume), { template: "notion" });
    const h2 = html.indexOf("<h2");
    const h3 = html.indexOf("<h3");
    const li = html.indexOf("<li");
    expect(h2).toBeGreaterThan(-1);
    expect(h3).toBeGreaterThan(h2);
    expect(li).toBeGreaterThan(h3);
  });
});

describe("Part E-3: contacts linkify + wrap-safe links", () => {
  it("single-pass links bare URLs and Markdown links without nested anchors", () => {
    const html = renderResumeHtml(normalizeResume(baseResume), {});
    expect(html).toContain('<a href="https://example.com/a?x=1&amp;y=2">https://example.com/a?x=1&amp;y=2</a>');
    expect(html).toContain('<a href="https://example.com/p">个人主页 ↗</a>');
    expect(html).toContain('<a href="https://target.dev">https://label.dev</a>');
    expect(html).toContain('<a href="https://plain.dev/path">https://plain.dev/path</a>');
    expect((html.match(/<a href=/g) ?? []).length).toBe(4);
    expect(html).not.toMatch(/<a\b[^>]*>(?:(?!<\/a>)[\s\S])*<a\b/);

    expect(inlineHtml("[https://a.dev](https://b.dev)")).toBe('<a href="https://b.dev">https://a.dev</a>');
    expect(inlineHtml("见 https://a.dev/x。")).toBe('见 <a href="https://a.dev/x">https://a.dev/x</a>。');
    expect(inlineHtml("负责 https://github.com/foo/bar，获 200 star。"))
      .toBe('负责 <a href="https://github.com/foo/bar">https://github.com/foo/bar</a>，获 200 star。');
    expect(inlineHtml("见 https://a.dev/x、文档 https://b.dev/y。"))
      .toBe('见 <a href="https://a.dev/x">https://a.dev/x</a>、文档 <a href="https://b.dev/y">https://b.dev/y</a>。');
    expect(inlineHtml("见 https://a.dev/x，联系我"))
      .toBe('见 <a href="https://a.dev/x">https://a.dev/x</a>，联系我');
    expect(inlineHtml("见 https://en.wikipedia.org/wiki/Go_(programming_language)。"))
      .toBe('见 <a href="https://en.wikipedia.org/wiki/Go_(programming_language)">https://en.wikipedia.org/wiki/Go_(programming_language)</a>。');
    expect(inlineHtml("(见 https://a.dev/x)")).toBe('(见 <a href="https://a.dev/x">https://a.dev/x</a>)');
    expect(inlineHtml("见 https://en.wikipedia.org/wiki/Go_(programming_language))。"))
      .toBe('见 <a href="https://en.wikipedia.org/wiki/Go_(programming_language)">https://en.wikipedia.org/wiki/Go_(programming_language)</a>)。');
  });

  it("links wrap safely in base, notion and linkStyle overlays while classic separators stay intact", () => {
    expect(templateCss("classic")).toContain(".resume h3 .sep::before { content: \"-\"; margin: 0 1.4mm; color: #000; }");
    for (const name of ["classic", "notion"]) {
      const css = templateCss(name);
      expect(css).toContain(".resume a {");
      expect(css).toMatch(/\.resume a \{[^}]*overflow-wrap:\s*anywhere/);
      expect(css).not.toMatch(/\.resume a \{[^}]*white-space:\s*nowrap/);
    }
    const notionCss = templateCss("notion");
    expect(notionCss).toMatch(/\.resume a \{[^}]*display:\s*inline;/);
    expect(notionCss).not.toMatch(/\.resume a \{[^}]*inline-flex/);
    expect(notionCss).toMatch(/\.resume a \{[^}]*box-decoration-break:\s*clone/);
    const longUrl = `https://example.com/portfolio/${"very-long-segment-".repeat(8)}end`;
    const longResume = normalizeResume({
      ...baseResume,
      basics: { ...baseResume.basics, contacts: [{ label: "作品集", value: longUrl }] },
    });
    const pill = renderResumeHtml(longResume, { template: "notion", linkStyle: "pill" });
    expect(pill).toContain(`<a href="${longUrl}">${longUrl}</a>`);
    expect(pill).toMatch(/\.resume\.ou-link-pill a \{[^}]*display:\s*inline;/);
    expect(pill).not.toMatch(/\.resume\.ou-link-pill a \{[^}]*inline-flex/);
    expect(pill).toMatch(/\.resume\.ou-link-pill a \{[^}]*box-decoration-break:\s*clone/);
    expect(pill).toMatch(/\.resume\.ou-link-pill a \{[^}]*overflow-wrap:\s*anywhere/);
    expect(pill).not.toMatch(/\.resume\.ou-link-pill a \{[^}]*white-space:\s*nowrap/);
    const underline = renderResumeHtml(longResume, { linkStyle: "underline" });
    expect(underline).toMatch(/\.resume\.ou-link-underline a \{[^}]*overflow-wrap:\s*anywhere/);
    expect(underline).toMatch(/\.resume\.ou-link-underline a \{[^}]*box-decoration-break:\s*clone/);
    expect(underline).not.toMatch(/\.resume\.ou-link-underline a \{[^}]*white-space:\s*nowrap/);
  });
});

describe("Part E-3: CJK font wiring", () => {
  it("only sans uses OfferU Noto Sans SC; serif/kai stay system fonts", () => {
    expect(FONTS.sans.startsWith('"OfferU Noto Sans SC"')).toBe(true);
    expect(FONTS.serif.startsWith('"Source Han Serif SC"')).toBe(true);
    expect(FONTS.kai.startsWith('"Kaiti SC"')).toBe(true);
    expect(resolveStyle({ template: "kami" }).font).toBe("serif");
    expect(resolveStyle({ template: "classic" }).font).toBe("sans");
  });

  it("waits for document.fonts.ready through a real evaluate function before PDF/PNG/pageCount", async () => {
    let passed: unknown;
    let ready = false;
    const g = globalThis as { document?: unknown };
    const previous = g.document;
    try {
      g.document = { fonts: { ready: new Promise<void>((resolve) => setTimeout(() => { ready = true; resolve(); }, 5)) } };
      await waitFontsReady({
        evaluate: async <R>(fn: () => R | Promise<R>): Promise<R> => {
          passed = fn;
          return await fn();
        },
      });
    } finally {
      if (previous === undefined) delete g.document;
      else g.document = previous;
    }
    expect(typeof passed).toBe("function");
    expect(ready).toBe(true);
  });

  it("bundles Noto Sans SC 400/700 WOFF2 subsets <= 2.5MB with OFL license and injects @font-face", async () => {
    const dir = fontDir();
    expect(dir).toBeTruthy();
    const root = dir!;
    for (const [weight, file] of [[400, "NotoSansSC-Regular.woff2"], [700, "NotoSansSC-Bold.woff2"]] as const) {
      const path = join(root, file);
      expect(existsSync(path)).toBe(true);
      expect(statSync(path).size).toBeGreaterThan(1000);
      expect(statSync(path).size).toBeLessThanOrEqual(2.5 * 1024 * 1024);
      const head = readFileSync(path).subarray(0, 4).toString("latin1");
      expect(head).toBe("wOF2");
      const css = await bundledFontCss();
      expect(css).toContain("font-family:\"OfferU Noto Sans SC\"");
      expect(css).toContain(`font-weight:${weight}`);
      expect(css).toContain("data:font/woff2;base64,");
    }
    const license = readFileSync(join(root, "LICENSE-OFL.txt"), "utf8");
    expect(license).toContain("SIL Open Font License");
    expect(license).toContain("Version 1.1");
    expect(license).toContain("© 2014-2021 Adobe");
    expect(license).toContain("Reserved Font Name 'Source'");
  });
});

describe("Part E-3: file names, export name and template CSS 400", () => {
  it("resumeFileName dedupes the profile name prefix", () => {
    expect(resumeFileName({ title: "陈远航-简历" }, { name: "陈远航" })).toBe("陈远航-简历.pdf");
    expect(resumeFileName({ title: "陈远航 - 后端实习" }, { name: "陈远航" })).toBe("陈远航-后端实习.pdf");
    expect(resumeFileName({ title: "陈远航" }, { name: "陈远航" })).toBe("陈远航-简历.pdf");
    expect(resumeFileName({ title: "求职简历" }, { name: "陈远航" })).toBe("陈远航-求职简历.pdf");
  });

  it("export_resume_pdf accepts optional nullable name and forwards it; unknown template CSS is 400", async () => {
    const spec = toolSpec("export_resume_pdf")!;
    const props = spec.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(props.name.anyOf).toEqual([{ type: "string" }, { type: "null" }]);
    expect("type" in props.name).toBe(false);
    expect(validateArgs(spec.inputSchema, { id: 1 })).toEqual({ id: 1 });
    expect(validateArgs(spec.inputSchema, { id: 1, name: "附件名" })).toMatchObject({ id: 1, name: "附件名" });
    expect(validateArgs(spec.inputSchema, { id: 1, name: null })).toMatchObject({ id: 1, name: null });
    expect(() => validateArgs(spec.inputSchema, { id: 1, name: 7 })).toThrow();

    const store = openStore();
    const saved = (await callTool("save", { type: "doc", data: { kind: "resume", title: "主简历", body: "# 陈远航\n\n## 教育\n" } }, store)) as { record: { id: number } };
    const calls: Array<[number, string]> = [];
    const runtime = {
      store,
      exportResumePdf: async (docId: number, name: string) => {
        calls.push([docId, name]);
        return { path: `/tmp/${name || "default"}.pdf` };
      },
    };
    const first = await callTool("export_resume_pdf", { id: saved.record.id, name: "附件名" }, runtime);
    expect(calls[0]).toEqual([saved.record.id, "附件名"]);
    expect(first).toMatchObject({ doc_id: saved.record.id, path: "/tmp/附件名.pdf" });
    await callTool("export_resume_pdf", { id: saved.record.id, name: null }, runtime);
    expect(calls[1]).toEqual([saved.record.id, ""]);

    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    const bad = await app.request("/api/resume/templates/nope.css");
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { detail: string }).detail).toContain("未知模板");
    for (const inherited of ["toString", "__proto__", "constructor"]) {
      const res = await app.request(`/api/resume/templates/${inherited}.css`);
      expect(res.status, inherited).toBe(400);
      expect(templateCss(inherited)).toBe(templateCss("classic"));
      expect(resolveStyle({ template: inherited }).template).toBe("classic");
      expect(() => checkStyle({ template: inherited }), inherited).toThrow();
    }
    const ok = await app.request("/api/resume/templates/kami.css");
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe(templateCss("kami"));
    expect(templateCss("nope")).toBe(templateCss("classic"));
  });
});

describe("Part E-3: measure_resume_page guards NaN", () => {
  it("falls back to heuristic when the measurer returns NaN or throws and never reports NaN%", async () => {
    const store = openStore();
    const saved = (await callTool("save", {
      type: "doc",
      data: { kind: "resume", title: "主简历", body: "# 陈远航\n\n## 教育\n### 某大学\n- 本科\n" },
    }, store)) as { record: { id: number } };

    const nan = (await callTool("measure_resume_page", { doc_id: saved.record.id }, {
      store,
      measure: async () => Number.NaN,
    })) as Record<string, unknown>;
    expect(nan.measured_by).toBe("heuristic");
    expect(Number.isFinite(nan.pages as number)).toBe(true);
    expect(Number.isFinite(nan.fill_ratio as number)).toBe(true);
    expect(JSON.stringify(nan)).not.toContain("NaN");
    expect((nan.suggestions as string[]).join(" ")).not.toContain("NaN%");

    const thrown = (await callTool("measure_resume_page", { doc_id: saved.record.id }, {
      store,
      measure: async () => { throw new Error("measure failed"); },
    })) as Record<string, unknown>;
    expect(thrown.measured_by).toBe("heuristic");
    expect(JSON.stringify(thrown)).not.toContain("NaN");

    const exact = (await callTool("measure_resume_page", { doc_id: saved.record.id }, {
      store,
      measure: async () => 0.68,
    })) as Record<string, unknown>;
    expect(exact).toMatchObject({ measured_by: "playwright", pages: 0.68, fill_ratio: 0.68 });
    expect((exact.suggestions as string[])[0]).toContain("68%");
  });
});
