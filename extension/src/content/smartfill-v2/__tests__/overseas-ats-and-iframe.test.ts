import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { detectSite } from "../ats/detector.js";
import { atsRegistry } from "../ats/registry.js";
import { scanFields, scanFieldsSync } from "../scan/scanner.js";
import { matchFieldsWithRules } from "../core/match-engine.js";
import { normalizeProfile } from "../core/schema.js";
import { writeBatch, writeSingleField } from "../write/writer.js";
import { isHardBlockedField, buildCriticalSmartFillPlan } from "../core/critical-plan.js";
import { BUILTIN_RULE_PACKS } from "../../../rule-packs/builtin.js";
import { validatePack } from "../../../rule-packs/validator.js";
import { SiteRuleRegistry } from "../../../rule-packs/registry.js";
import type { DetectionResult, MatchCandidate, ScannedField } from "../core/types.js";
import { MATCH } from "../shared/constants.js";

function rect(width = 180, height = 32, top = 10, left = 20): DOMRect {
  return {
    width,
    height,
    top,
    left,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function makeVisible(root: ParentNode): void {
  let index = 0;
  for (const element of Array.from(root.querySelectorAll("*")) as HTMLElement[]) {
    index += 1;
    const top = 10 + index * 10;
    const left = 20 + (index % 2) * 20;
    element.getBoundingClientRect = () => rect(180, 32, top, left);
  }
}

function fixtureBody(name: string): string {
  const path = resolve(process.cwd(), `src/rule-packs/fixtures/ats/${name}-form.html`);
  const html = readFileSync(path, "utf8");
  return new DOMParser().parseFromString(html, "text/html").body.innerHTML;
}

function realisticProfile() {
  return normalizeProfile({
    basic: {
      fullName: "林若晨",
      email: "lin.ruochen@example.com",
      phone: "13800001234",
      city: "上海",
      linkedin: "https://www.linkedin.com/in/ruochen-lin",
    },
    resumeArchive: {
      education: [
        {
          schoolName: "复旦大学",
          major: "信息管理与信息系统",
          educationLevel: "本科",
          graduationDate: "2026-06",
        },
      ],
    },
  });
}

const detectionBase: DetectionResult = {
  adapterId: "unknown",
  adapterName: "通用",
  confidence: 0.5,
  matchedSignals: [],
  capabilities: {
    enableCssPathRecovery: false,
    enableMetadataRefind: false,
    enableEditScopeRecovery: false,
    enableSpecializedControlRetry: false,
    supportedFrameworks: [],
    datePickerInteraction: false,
    cascaderInteraction: false,
    fileUploadAutomation: false,
    enableDynamicSectionExpansion: false,
    sectionExpandSelectors: {},
    forceNativeWrite: false,
    prototypeWritePreferred: true,
    verificationDelayMs: 0,
    useCustomVerifier: false,
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  try { window.history.replaceState({}, "", "/"); } catch { /* ignore */ }
});

describe("overseas ATS rule packs & adapters", () => {
  it("validates all six built-in ATS rule packs with zero errors", () => {
    const ids = BUILTIN_RULE_PACKS.map((pack) => pack.id).sort();
    expect(ids).toEqual([
      "ats.beisen",
      "ats.feishu",
      "ats.greenhouse",
      "ats.lever",
      "ats.moka",
      "ats.workday",
    ]);
    for (const pack of BUILTIN_RULE_PACKS) {
      const result = validatePack(pack);
      expect(result.ok, `${pack.id}: ${result.ok ? "" : result.errors.map((e) => `${e.path}:${e.code}`).join(", ")}`).toBe(true);
      expect(pack.hosts.length).toBeGreaterThan(0);
    }
    const workday = BUILTIN_RULE_PACKS.find((pack) => pack.id === "ats.workday");
    expect(workday?.hosts).toContainEqual({ kind: "suffix", value: "myworkdayjobs.com" });

    const registry = new SiteRuleRegistry();
    const summary = registry.loadPacks(BUILTIN_RULE_PACKS.map((pack) => structuredClone(pack)));
    expect(summary.failures).toEqual([]);
    expect(summary.loaded).toHaveLength(6);
  });

  it.each([
    ["greenhouse", "https://boards.greenhouse.io/acme/jobs/12345"],
    ["lever", "https://jobs.lever.co/acme/abc-123"],
    ["workday", "https://acme.wd5.myworkdayjobs.com/en-US/external/job/12345"],
  ] as const)("detects and fills >= 4 realistic fields on the %s fixture", async (id, url) => {
    document.body.innerHTML = fixtureBody(id);
    makeVisible(document);

    const detection = detectSite(document, url);
    expect(detection.adapterId).toBe(id);
    expect(detection.confidence).toBeGreaterThanOrEqual(0.7);

    const adapter = atsRegistry.get(id);
    expect(adapter).toBeDefined();
    const overrides = adapter!.getSelectorOverrides?.() ?? {};
    const fields = scanFieldsSync(document, {
      expandSections: false,
      labelSelector: overrides.labelSelector,
      containerSelector: overrides.containerSelector,
      sectionSelector: overrides.sectionSelector,
      pageStructure: overrides.pageStructure,
    });
    expect(fields.length).toBeGreaterThanOrEqual(4);

    const candidates = matchFieldsWithRules(fields, realisticProfile(), adapter!.getIntentAliases());
    const criticalPlan = buildCriticalSmartFillPlan(fields, candidates, detection, false, url);
    const criticalLabels = criticalPlan.items.map((item) => item.label);
    expect(criticalPlan.items.length).toBeGreaterThanOrEqual(4);
    expect(criticalLabels.some((label) => /^(First Name|Full Name)$/i.test(label))).toBe(true);
    expect(criticalLabels.some((label) => /^Email( Address)?$/i.test(label))).toBe(true);
    for (const generic of ["Award Name", "Certificate Name", "Reference Name", "Contact Name", "Referee Name", "Nickname"]) {
      expect(criticalLabels).not.toContain(generic);
    }

    const results = await writeBatch(fields, candidates, {
      adapterId: id,
      preserveExistingValues: true,
    });
    const verified = results.filter((result) => result.written && result.verified);
    expect(verified.length).toBeGreaterThanOrEqual(4);
  });

  it("runs full-mode preview/apply and restores empty fields cleanly", async () => {
    document.body.innerHTML = fixtureBody("greenhouse");
    makeVisible(document);

    const chromeMock = {
      runtime: {
        sendMessage: vi.fn(async (message: { type?: string }) => {
          if (message.type === "GET_SMART_FILL_PROFILE") {
            return {
              ok: true,
              profile: {
                basic: {
                  fullName: "林若晨",
                  email: "lin.ruochen@example.com",
                  phone: "13800001234",
                  city: "上海",
                  linkedin: "https://www.linkedin.com/in/ruochen-lin",
                },
                resumeArchive: {
                  education: [{
                    schoolName: "复旦大学",
                    major: "信息管理与信息系统",
                    educationLevel: "本科",
                    graduationDate: "2026-06",
                  }],
                },
                applicationArchive: {},
                sections: [],
              },
            };
          }
          if (message.type === "GET_SMART_FILL_SETTINGS") {
            return { ok: true, settings: { enabled: false } };
          }
          return { ok: false };
        }),
      },
    };
    vi.stubGlobal("chrome", chromeMock);

    const pipeline = await import("../pipeline.js");
    pipeline.invalidateProfileCache();
    const plan = await pipeline.prepareFullSmartFillPlan();
    expect(plan.mode).toBe("full");
    expect(plan.items.length).toBeGreaterThanOrEqual(4);
    expect(plan.beforeSnapshots.length).toBeGreaterThanOrEqual(4);

    const result = await pipeline.applyFullSmartFillPlan(plan);
    expect(result.outcome.filledCount).toBeGreaterThanOrEqual(4);
    expect(result.beforeSnapshots?.length).toBeGreaterThanOrEqual(4);

    const restored = pipeline.restoreFieldSnapshots(plan.beforeSnapshots);
    expect(restored.restored).toBe(true);
    const nameInput = document.getElementById("gh-first-name") as HTMLInputElement;
    expect(nameInput.value).toBe("");
  });
});

describe("generic ATS alias guard (P1 regression)", () => {
  it("does not map Award/Certificate/Reference/Contact/Referee Name or Nickname to 姓名", () => {
    const labels = [
      "Award Name",
      "Certificate Name",
      "Reference Name",
      "Contact Name",
      "Referee Name",
      "Nickname",
    ];
    const fields: ScannedField[] = labels.map((label, index) => {
      const element = document.createElement("input");
      element.id = `generic-${index}`;
      element.name = label.toLowerCase().replace(/\s+/g, "_");
      return {
        fieldId: `generic-${index}`,
        element,
        cssPath: "",
        controlType: "input",
        frameworkHint: "native",
        label,
        semanticLabel: label,
        moduleName: "附加信息",
        canonicalKey: `附加信息::${label}::input`,
        placeholder: "",
        name: element.name,
        options: [],
        isRequired: false,
        nearbyText: "",
        groupSignature: "",
        structuralHash: "",
        qualityScore: 50,
        runtime: { writable: true },
      };
    });

    for (const adapterId of ["greenhouse", "lever", "workday"] as const) {
      const adapter = atsRegistry.get(adapterId)!;
      const candidates = matchFieldsWithRules(fields, realisticProfile(), adapter.getIntentAliases());

      for (const field of fields) {
        const candidate = candidates.get(field.fieldId);
        expect(candidate, `${adapterId}: ${field.label} must not match 姓名`).toBeUndefined();
      }

      const criticalPlan = buildCriticalSmartFillPlan(
        fields,
        candidates,
        detectionBase,
        false,
        "https://boards.greenhouse.io/acme/jobs/12345",
      );
      expect(criticalPlan.items).toHaveLength(0);
      expect(criticalPlan.skipped.every((item) => item.reason === "not_critical" || item.reason === "sensitive")).toBe(true);
    }
  });

  it("caps dangerous generic exact aliases below critical confidence", () => {
    for (const label of ["Name", "Title", "Company", "Address", "City", "Location"]) {
      const element = document.createElement("input");
      const field: ScannedField = {
        fieldId: `generic-exact-${label}`,
        element,
        cssPath: "",
        controlType: "input",
        frameworkHint: "native",
        label,
        semanticLabel: label,
        moduleName: "基本信息",
        canonicalKey: `基本信息::${label}::input`,
        placeholder: "",
        name: label.toLowerCase(),
        options: [],
        isRequired: false,
        nearbyText: "",
        groupSignature: "",
        structuralHash: "",
        qualityScore: 50,
        runtime: { writable: true },
      };
      const candidates = matchFieldsWithRules(
        [field],
        realisticProfile(),
        atsRegistry.get("greenhouse")!.getIntentAliases(),
      );
      const candidate = candidates.get(field.fieldId);
      if (candidate) {
        expect(candidate.confidence, label).toBeLessThanOrEqual(0.82);
      }
    }
  });

  it("still maps explicit First/Full Name fields on the Greenhouse fixture", () => {
    document.body.innerHTML = fixtureBody("greenhouse");
    makeVisible(document);
    const adapter = atsRegistry.get("greenhouse")!;
    const fields = scanFieldsSync(document, { expandSections: false });
    const candidates = matchFieldsWithRules(fields, realisticProfile(), adapter.getIntentAliases());
    const firstName = fields.find((field) => field.element.id === "gh-first-name")!;
    const email = fields.find((field) => field.element.id === "gh-email")!;
    expect(candidates.get(firstName.fieldId)?.value).toBe("林若晨");
    expect(candidates.get(firstName.fieldId)?.intent).toBe("姓名");
    expect(candidates.get(email.fieldId)?.value).toBe("lin.ruochen@example.com");
  });

  it("does not map Major/Major Name to a skills entry when the profile has no major", () => {
    const profile = normalizeProfile({
      basic: { fullName: "林若晨", email: "lin.ruochen@example.com" },
      resumeArchive: { skills: ["TypeScript", "React"] },
    });
    const makeField = (label: string, i: number): ScannedField => {
      const element = document.createElement("input");
      return {
        fieldId: `major-${i}`, element, cssPath: "", controlType: "input", frameworkHint: "native",
        label, semanticLabel: label, moduleName: "教育经历", canonicalKey: `教育经历::${label}::${i}`,
        placeholder: "", name: label.toLowerCase(), options: [], isRequired: false, nearbyText: "",
        groupSignature: "", structuralHash: "", qualityScore: 50, runtime: { writable: true },
      };
    };
    const fields = [makeField("Major", 0), makeField("Major Name", 1)];
    for (const adapterId of ["greenhouse", "lever", "workday"] as const) {
      const adapter = atsRegistry.get(adapterId)!;
      const candidates = matchFieldsWithRules(fields, profile, adapter.getIntentAliases());
      for (const field of fields) {
        const candidate = candidates.get(field.fieldId);
        expect(candidate?.value, `${adapterId}: ${field.label}`).not.toBe("TypeScript");
        expect(candidate?.value, `${adapterId}: ${field.label}`).not.toBe("React");
      }
    }
  });

  it("never maps compound reference/family/HR labels to the applicant's own name or email", () => {
    const blockedLabels = [
      "Reference First Name", "Referee Full Name", "Spouse First Name", "Reference Email Address",
      "父亲姓名", "联系人姓名", "HR邮箱",
    ];
    const fields: ScannedField[] = blockedLabels.map((label, i) => {
      const element = document.createElement("input");
      return {
        fieldId: `compound-${i}`, element, cssPath: "", controlType: "input", frameworkHint: "native",
        label, semanticLabel: label, moduleName: "附加信息", canonicalKey: `附加信息::${label}::${i}`,
        placeholder: "", name: label.toLowerCase(), options: [], isRequired: false, nearbyText: "",
        groupSignature: "", structuralHash: "", qualityScore: 50, runtime: { writable: true },
      };
    });
    for (const adapterId of ["greenhouse", "lever", "workday"] as const) {
      const adapter = atsRegistry.get(adapterId)!;
      const candidates = matchFieldsWithRules(fields, realisticProfile(), adapter.getIntentAliases());
      for (const field of fields) {
        const candidate = candidates.get(field.fieldId);
        if (!candidate) continue;
        expect(
          isHardBlockedField(field, candidate) || candidate.confidence < MATCH.minAcceptableConfidence,
          `${adapterId}: ${field.label}`,
        ).toBe(true);
        expect(candidate.confidence, `${adapterId}: ${field.label}`).toBeLessThan(0.82);
      }
      const criticalPlan = buildCriticalSmartFillPlan(fields, candidates, detectionBase, false, "https://boards.greenhouse.io/acme/jobs/12345");
      expect(criticalPlan.items).toHaveLength(0);
    }
  });

  it("blocks plural reference/parent sections and Chinese 父母 fields, but keeps Family Name / 联系人信息 usable", () => {
    const makeField = (label: string, index: number, section = ""): ScannedField => {
      const element = document.createElement("input");
      return {
        fieldId: `sec-${index}`, element, cssPath: "", controlType: "input", frameworkHint: "native",
        label, semanticLabel: label, moduleName: section || "基本信息",
        level1Title: section || "基本信息",
        canonicalKey: `${section || "基本信息"}::${label}::${index}`,
        placeholder: "", name: label.toLowerCase(), options: [], isRequired: false, nearbyText: "",
        groupSignature: "", structuralHash: "", qualityScore: 50, runtime: { writable: true, element } as ScannedField["runtime"],
      };
    };
    const workday = atsRegistry.get("workday")!;
    for (const [section, labels] of [
      ["References", ["First Name", "Email Address"]],
      ["Referees", ["Full Name", "Email"]],
      ["Parents", ["First Name", "Phone Number"]],
      ["父母信息", ["姓名", "邮箱"]],
    ] as const) {
      const fields = labels.map((label, i) => makeField(label, i, section));
      for (const field of fields) expect(isHardBlockedField(field), `${section}/${field.label}`).toBe(true);
      const candidates = matchFieldsWithRules(fields, realisticProfile(), workday.getIntentAliases());
      for (const field of fields) {
        const candidate = candidates.get(field.fieldId);
        if (candidate) expect(isHardBlockedField(field, candidate), `${section}/${field.label}`).toBe(true);
      }
      const plan = buildCriticalSmartFillPlan(fields, candidates, { ...detectionBase, adapterId: "workday" }, false, "https://acme.wd5.myworkdayjobs.com/job/1");
      expect(plan.items, section).toHaveLength(0);
    }

    const familyName = makeField("Family Name", 90, "Basic Information");
    expect(isHardBlockedField(familyName)).toBe(false);

    const contactFields = [makeField("姓名", 91, "联系人信息"), makeField("手机号", 92, "联系人信息"), makeField("邮箱", 93, "联系人信息")];
    for (const field of contactFields) expect(isHardBlockedField(field)).toBe(false);
    const contactCandidates = matchFieldsWithRules(contactFields, realisticProfile(), {});
    const contactPlan = buildCriticalSmartFillPlan(contactFields, contactCandidates, detectionBase, false, "https://example.com/apply");
    expect(contactPlan.items.map((item) => item.label)).toEqual(["姓名", "手机号", "邮箱"]);
  });

  it("does not leak skills into a Chinese 专业 field when the profile has no major; maps major when present", () => {
    const field: ScannedField = {
      fieldId: "cn-major", element: document.createElement("input"), cssPath: "", controlType: "input", frameworkHint: "native",
      label: "专业", semanticLabel: "专业", moduleName: "教育经历", level1Title: "教育经历",
      canonicalKey: "教育经历::专业::0", placeholder: "", name: "major", options: [], isRequired: false,
      nearbyText: "", groupSignature: "", structuralHash: "", qualityScore: 50, runtime: { writable: true },
    };
    const skillsOnly = normalizeProfile({
      basic: { fullName: "林若晨", email: "lin.ruochen@example.com" },
      resumeArchive: { skills: ["TypeScript", "React"] },
    });
    expect(matchFieldsWithRules([field], skillsOnly, {}).get(field.fieldId)).toBeUndefined();

    const withMajor = normalizeProfile({
      basic: { fullName: "林若晨", email: "lin.ruochen@example.com" },
      resumeArchive: { education: [{ schoolName: "复旦大学", major: "信息管理与信息系统", educationLevel: "本科" }], skills: ["TypeScript"] },
    });
    const majorCandidate = matchFieldsWithRules([field], withMajor, {}).get(field.fieldId);
    expect(majorCandidate?.value).toBe("信息管理与信息系统");
  });

  it("keeps common domestic short labels (公司/职位/项目/技能/证书/奖项/电话/网站) working across adapters", () => {
    const profile = normalizeProfile({
      basic: {
        fullName: "林若晨", email: "lin.ruochen@example.com", phone: "13800001234",
        city: "上海", website: "https://ruochen.example.com",
      },
      resumeArchive: {
        workExperiences: [{ companyName: "某公司", jobTitle: "后端开发" }],
        projects: [{ projectName: "离线评测框架" }],
        skills: [{ skillName: "TypeScript" }],
        certificates: [{ certificateName: "CET-6" }],
        awards: [{ awardName: "一等奖学金" }],
        education: [{ schoolName: "复旦大学", major: "信息管理与信息系统", degree: "本科" }],
      },
    });
    const cases: Array<[string, string, string]> = [
      ["公司", "工作经历", "某公司"],
      ["职位", "工作经历", "后端开发"],
      ["项目", "项目经历", "离线评测框架"],
      ["技能", "技能", "TypeScript"],
      ["证书", "证书", "CET-6"],
      ["奖项", "获奖经历", "一等奖学金"],
      ["电话", "基本信息", "13800001234"],
      ["网站", "基本信息", "https://ruochen.example.com"],
    ];
    const fields: ScannedField[] = cases.map(([label, module, _expected], i) => ({
      fieldId: `domestic-${i}`, element: document.createElement("input"), cssPath: "", controlType: "input",
      frameworkHint: "native", label, semanticLabel: label, moduleName: module, level1Title: module,
      canonicalKey: `${module}::${label}::${i}`, placeholder: "", name: label, options: [], isRequired: false,
      nearbyText: "", groupSignature: "", structuralHash: "", qualityScore: 50, runtime: { writable: true },
    }));
    for (const adapterId of ["unknown", "moka", "feishu", "beisen"] as const) {
      const adapter = atsRegistry.get(adapterId)!;
      const candidates = matchFieldsWithRules(fields, profile, adapter.getIntentAliases());
      cases.forEach(([label, _module, expected], i) => {
        expect(candidates.get(`domestic-${i}`)?.value, `${adapterId}: ${label}`).toBe(expected);
      });
    }
  });

  it("keeps declared aliases and section-scoped weak labels matching across adapters", () => {
    const profile = normalizeProfile({
      basic: {
        fullName: "林若晨", email: "lin.ruochen@example.com", phone: "13800001234",
        city: "上海", targetRole: "AI 产品经理", summary: "做过离线评测与增长分析",
      },
      resumeArchive: {
        projects: [{ projectName: "离线评测框架", projectDescription: "构建 80 题评测集" }],
        internshipExperiences: [{ internshipCompany: "某厂", internshipPosition: "实习生", description: "负责数据清洗" }],
      },
    });
    const cases: Array<[string, string, string, string]> = [
      ["所在地区", "基本信息", "上海", "basic.city"],
      ["求职意向", "基本信息", "AI 产品经理", "basic.targetRole"],
      ["简介", "基本信息", "做过离线评测与增长分析", "basic.summary"],
      ["summary", "基本信息", "做过离线评测与增长分析", "basic.summary"],
      ["描述", "项目经历", "构建 80 题评测集", "resumeArchive.projects.0.projectDescription"],
    ];
    const fields: ScannedField[] = cases.map(([label, module], i) => ({
      fieldId: `alias-${i}`, element: document.createElement("input"), cssPath: "", controlType: "input",
      frameworkHint: "native", label, semanticLabel: label, moduleName: module, level1Title: module,
      canonicalKey: `${module}::${label}::${i}`, placeholder: "", name: label.toLowerCase(), options: [],
      isRequired: false, nearbyText: "", groupSignature: "", structuralHash: "", qualityScore: 50,
      runtime: { writable: true },
    }));
    for (const adapterId of ["unknown", "moka", "feishu", "beisen", "greenhouse", "lever", "workday"] as const) {
      const adapter = atsRegistry.get(adapterId)!;
      const candidates = matchFieldsWithRules(fields, profile, adapter.getIntentAliases());
      cases.forEach(([label, _module, expected, expectedPath], i) => {
        const candidate = candidates.get(`alias-${i}`);
        expect(candidate?.value, `${adapterId}: ${label}`).toBe(expected);
        expect(candidate?.profilePath, `${adapterId}: ${label}`).toBe(expectedPath);
      });
    }
  });
});

describe("cross-realm same-origin iframe SmartFill", () => {
  it("scans cross-realm controls with labels, ordering, cross-origin count, writes and blocks passwords", async () => {
    document.body.innerHTML = `
      <label for="top-name">Full Name</label>
      <input id="top-name" name="full_name" />
    `;
    makeVisible(document);

    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const frameDoc = iframe.contentDocument!;
    const frameWin = iframe.contentWindow as Window & typeof globalThis;
    frameDoc.body.innerHTML = `
      <label for="frame-name">Full Name</label>
      <input id="frame-name" name="name" />
      <label for="frame-email">Email</label>
      <input id="frame-email" type="email" name="email" />
      <label for="frame-degree">Degree</label>
      <select id="frame-degree" name="degree">
        <option value="">Select</option>
        <option value="bachelor">Bachelor's 本科</option>
      </select>
      <label for="frame-note">Note</label>
      <textarea id="frame-note" name="note"></textarea>
      <label for="frame-pass">Password</label>
      <input id="frame-pass" type="password" name="password" />
      <input id="frame-secret" type="password" name="pin" />
    `;
    makeVisible(frameDoc);

    const stats = { crossOriginIframeCount: 0 };
    const fields = await scanFields(document, { expandSections: false, stats });
    expect(stats.crossOriginIframeCount).toBe(0);

    const topName = fields.find((field) => field.element.id === "top-name")!;
    const frameName = fields.find((field) => field.element.id === "frame-name")!;
    const frameEmail = fields.find((field) => field.element.id === "frame-email")!;
    const frameDegree = fields.find((field) => field.element.id === "frame-degree")!;
    const frameNote = fields.find((field) => field.element.id === "frame-note")!;

    expect(topName.frameIndex).toBe(0);
    expect(frameName).toBeDefined();
    expect(frameName.frameIndex).toBe(1);
    expect(frameName.element.ownerDocument).toBe(frameDoc);
    expect(frameName.label).toBe("Full Name");
    expect(topName.occurrenceIndex).toBe(1);
    expect(frameName.occurrenceIndex).toBe(2);
    expect(frameEmail.label).toBe("Email");
    expect(frameDegree.controlType).toBe("select");
    expect(frameNote.controlType).toBe("textarea");

    // Write inside the iframe using its own realm's prototypes/events
    let frameInputEvents = 0;
    fieldEvents(frameName.element, "input", () => { frameInputEvents += 1; });
    const nameResult = await writeSingleField(frameName, "张三", "greenhouse", undefined, {
      fieldId: frameName.fieldId,
      value: "张三",
      confidence: 0.99,
      intent: "姓名",
      source: "rule",
      occurrenceIndex: 0,
    });
    expect(nameResult.written).toBe(true);
    expect(nameResult.verified).toBe(true);
    expect((frameName.element as HTMLInputElement).value).toBe("张三");
    expect(frameInputEvents).toBeGreaterThan(0);

    const selectResult = await writeSingleField(frameDegree, "本科", "greenhouse", undefined, {
      fieldId: frameDegree.fieldId,
      value: "本科",
      confidence: 0.99,
      intent: "学历",
      source: "rule",
      occurrenceIndex: 0,
      valueType: "choice",
    });
    expect(selectResult.written).toBe(true);
    expect((frameDegree.element as HTMLSelectElement).value).toBe("bachelor");

    const noteResult = await writeSingleField(frameNote, "hello", "greenhouse", undefined, {
      fieldId: frameNote.fieldId,
      value: "hello",
      confidence: 0.99,
      intent: "备注",
      source: "rule",
      occurrenceIndex: 0,
    });
    expect(noteResult.written).toBe(true);
    expect((frameNote.element as HTMLTextAreaElement).value).toBe("hello");

    // Unlabeled password inside iframe must be strictly blocked cross-realm
    const secretField = fields.find((field) => field.element.id === "frame-secret")!;
    expect(secretField).toBeDefined();
    expect(secretField.element.ownerDocument).toBe(frameDoc);
    const secretCandidate: MatchCandidate = {
      fieldId: secretField.fieldId,
      value: "super-secret",
      confidence: 1,
      intent: "name",
      source: "rule",
      occurrenceIndex: 0,
    };
    expect(isHardBlockedField(secretField, secretCandidate)).toBe(true);
    const secretResult = await writeSingleField(secretField, "super-secret", "greenhouse", undefined, secretCandidate);
    expect(secretResult.written).toBe(false);
    expect(secretResult.verified).toBe(false);
    expect((secretField.element as HTMLInputElement).value).toBe("");

    const criticalPlan = buildCriticalSmartFillPlan(
      [secretField],
      new Map([[secretField.fieldId, secretCandidate]]),
      detectionBase,
      false,
      "https://boards.greenhouse.io/acme/jobs/12345",
    );
    expect(criticalPlan.items).toHaveLength(0);
    expect(criticalPlan.skipped[0]?.reason).toBe("sensitive");

    // Cross-origin iframe is counted, never traversed
    const crossOrigin = document.createElement("iframe");
    document.body.appendChild(crossOrigin);
    Object.defineProperty(crossOrigin, "contentDocument", {
      configurable: true,
      get() { throw new Error("cross-origin"); },
    });
    await scanFields(document, { expandSections: false, stats });
    expect(stats.crossOriginIframeCount).toBe(1);

    // Keep reference used to avoid unused warning
    expect(frameWin.HTMLInputElement).toBeDefined();
  });

  it("discovers nested same-origin iframes up to depth 2", async () => {
    document.body.innerHTML = `<div id="host"></div>`;
    const outer = document.createElement("iframe");
    document.body.appendChild(outer);
    const outerDoc = outer.contentDocument!;
    outerDoc.body.innerHTML = `<iframe id="inner"></iframe>`;
    const inner = outerDoc.getElementById("inner") as HTMLIFrameElement;
    const innerDoc = inner.contentDocument!;
    innerDoc.body.innerHTML = `<label for="deep-name">Name</label><input id="deep-name" />`;
    makeVisible(document);
    makeVisible(outerDoc);
    makeVisible(innerDoc);

    const fields = await scanFields(document, { expandSections: false });
    const deep = fields.find((field) => field.element.id === "deep-name");
    expect(deep).toBeDefined();
    expect(deep?.frameIndex).toBe(2);
  });
});

function fieldEvents(element: HTMLElement, type: string, listener: () => void): void {
  element.addEventListener(type, listener);
}

describe("sensitive hard-block writer defense", () => {
  it("blocks password and sensitive-labeled writes even with strong candidates", async () => {
    document.body.innerHTML = `
      <label for="pw">Password</label><input id="pw" type="password" />
      <label for="id-no">身份证号</label><input id="id-no" />
    `;
    makeVisible(document);
    const fields = scanFieldsSync(document, { expandSections: false });
    const password = fields.find((field) => field.element.id === "pw")!;
    const idField = fields.find((field) => field.element.id === "id-no")!;
    for (const field of [password, idField]) {
      const result = await writeSingleField(field, "secret-value", undefined, undefined, {
        fieldId: field.fieldId,
        value: "secret-value",
        confidence: 1,
        intent: "密码",
        source: "rule",
        occurrenceIndex: 0,
      } as MatchCandidate);
      expect(result.written).toBe(false);
      expect((field.element as HTMLInputElement).value).toBe("");
    }
  });
});
