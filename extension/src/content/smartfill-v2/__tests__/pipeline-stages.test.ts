import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ScannedField } from "../core/types.js";

const scanFieldsMock = vi.hoisted(() => vi.fn());
const expandEditableSectionsMock = vi.hoisted(() => vi.fn());
const addNewEntriesMock = vi.hoisted(() => vi.fn());
const detectSiteMock = vi.hoisted(() => vi.fn());
const matchFieldsWithRulesMock = vi.hoisted(() => vi.fn());
const mergeAiCandidatesMock = vi.hoisted(() => vi.fn());
const writeBatchMock = vi.hoisted(() => vi.fn());
const atsRegistryGetMock = vi.hoisted(() => vi.fn());

vi.mock("../scan/scanner.js", () => ({ scanFields: scanFieldsMock }));
vi.mock("../scan/section-expander.js", () => ({
  expandEditableSections: expandEditableSectionsMock,
  addNewEntries: addNewEntriesMock,
}));
vi.mock("../ats/detector.js", () => ({ detectSite: detectSiteMock }));
vi.mock("../core/match-engine.js", () => ({
  matchFieldsWithRules: matchFieldsWithRulesMock,
  mergeAiCandidates: mergeAiCandidatesMock,
}));
vi.mock("../write/writer.js", () => ({ writeBatch: writeBatchMock }));
vi.mock("../ats/registry.js", () => ({
  atsRegistry: { get: atsRegistryGetMock, register: vi.fn() },
}));
vi.mock("../ats/adapters/feishu.adapter.js", () => ({}));
vi.mock("../ats/adapters/beisen.adapter.js", () => ({}));
vi.mock("../ats/adapters/moka.adapter.js", () => ({}));
vi.mock("../ats/adapters/dayee.adapter.js", () => ({}));
vi.mock("../ats/adapters/self-built.adapter.js", () => ({}));
vi.mock("../ats/adapters/unknown.adapter.js", () => ({}));

describe("smart fill pipeline stages", () => {
  beforeEach(() => {
    document.body.innerHTML = "<input id=\"smartfill-field\" />";
    const element = document.getElementById("smartfill-field") as HTMLInputElement;

    scanFieldsMock.mockReset();
    expandEditableSectionsMock.mockReset();
    addNewEntriesMock.mockReset();
    detectSiteMock.mockReset();
    matchFieldsWithRulesMock.mockReset();
    mergeAiCandidatesMock.mockReset();
    writeBatchMock.mockReset();
    atsRegistryGetMock.mockReset();

    scanFieldsMock
      .mockResolvedValueOnce([makeField(element)])
      .mockResolvedValueOnce([]);
    expandEditableSectionsMock.mockResolvedValue(undefined);
    addNewEntriesMock.mockResolvedValue(undefined);
    detectSiteMock.mockReturnValue({
      adapterId: "generic",
      adapterName: "Generic ATS",
      confidence: 0.99,
      matchedSignals: [],
      capabilities: {
        enableCssPathRecovery: true,
        enableMetadataRefind: true,
        enableEditScopeRecovery: true,
        enableSpecializedControlRetry: true,
        supportedFrameworks: ["native"],
        datePickerInteraction: true,
        cascaderInteraction: true,
        fileUploadAutomation: true,
        enableDynamicSectionExpansion: true,
        sectionExpandSelectors: {},
        forceNativeWrite: false,
        prototypeWritePreferred: false,
        verificationDelayMs: 0,
        useCustomVerifier: false,
      },
    });
    matchFieldsWithRulesMock.mockReturnValue(
      new Map([
        [
          "smartfill-field",
          {
            fieldId: "smartfill-field",
            value: "张三",
            confidence: 0.9,
            intent: "姓名",
            source: "rule",
            occurrenceIndex: 1,
          },
        ],
      ]),
    );
    mergeAiCandidatesMock.mockImplementation((candidates) => candidates);
    writeBatchMock.mockResolvedValue([
      {
        fieldId: "smartfill-field",
        written: true,
        verified: true,
        recovered: false,
        recoveryPath: [],
      },
    ]);

    const chromeMock = {
      runtime: {
        sendMessage: vi.fn(async (message: { type?: string }) => {
          if (message.type === "GET_SMART_FILL_PROFILE") {
            return {
              ok: true,
              profile: {
                basic: { fullName: "张三" },
                resumeArchive: {},
                applicationArchive: {},
                sections: [],
              },
            };
          }
          if (message.type === "GET_SMART_FILL_SETTINGS") {
            return {
              ok: true,
              settings: {
                enabled: false,
              },
            };
          }
          return { ok: false };
        }),
      },
    };
    Object.defineProperty(globalThis, "chrome", {
      value: chromeMock,
      configurable: true,
      writable: true,
    });
    atsRegistryGetMock.mockReturnValue({
      getSelectorOverrides: () => ({}),
      getSectionExpandInstructions: () => [],
      getIntentAliases: () => ({}),
    });
  });

  it("does not emit a fake structure stage", async () => {
    const { runSmartFillPipeline } = await import("../pipeline.js");

    const progressStages: string[] = [];
    await runSmartFillPipeline({
      onProgress: (progress) => {
        progressStages.push(progress.stage);
      },
    });

    expect(progressStages).toContain("profile");
    expect(progressStages).toContain("match");
    expect(progressStages).toContain("write");
    expect(progressStages).toContain("verify");
    expect(progressStages).not.toContain("structure");
  });

  it("builds a critical-field preview without expanding or writing the page", async () => {
    const { prepareCriticalSmartFillPlan } = await import("../pipeline.js");
    const input = document.getElementById("smartfill-field") as HTMLInputElement;

    const plan = await prepareCriticalSmartFillPlan();

    expect(plan.items).toHaveLength(1);
    expect(expandEditableSectionsMock).not.toHaveBeenCalled();
    expect(writeBatchMock).not.toHaveBeenCalled();
    expect(input.value).toBe("");
  });

  it("writes a critical-field plan only after explicit apply", async () => {
    const {
      applyCriticalSmartFillPlan,
      prepareCriticalSmartFillPlan,
    } = await import("../pipeline.js");
    const plan = await prepareCriticalSmartFillPlan();

    await applyCriticalSmartFillPlan(plan);

    expect(writeBatchMock).toHaveBeenCalledTimes(1);
    expect(writeBatchMock.mock.calls[0][2]).toMatchObject({
      preserveExistingValues: true,
    });
  });

  it("prepares and applies a full-mode plan with snapshots and preserves existing values", async () => {
    const pipeline = await import("../pipeline.js");
    const input = document.getElementById("smartfill-field") as HTMLInputElement;
    const plan = await pipeline.prepareFullSmartFillPlan();

    expect(plan.mode).toBe("full");
    expect(plan.items.length).toBeGreaterThanOrEqual(1);
    expect(plan.beforeSnapshots.length).toBeGreaterThanOrEqual(1);
    expect(plan.beforeSnapshots[0].element).toBe(input);
    expect(writeBatchMock).not.toHaveBeenCalled();

    const result = await pipeline.applyFullSmartFillPlan(plan);
    expect(writeBatchMock).toHaveBeenCalledTimes(1);
    expect(writeBatchMock.mock.calls[0][2]).toMatchObject({
      preserveExistingValues: true,
    });
    expect(result.outcome.filledCount).toBe(1);
    expect(result.beforeSnapshots?.length).toBeGreaterThanOrEqual(1);

    input.value = "张三";
    const restored = pipeline.restoreFieldSnapshots(plan.beforeSnapshots);
    expect(restored.restored).toBe(true);
    expect(input.value).toBe("");
  });

  it("keeps plans valid for 15 minutes across query/hash changes and rejects path/expiry drift", async () => {
    const pipeline = await import("../pipeline.js");
    expect(pipeline.SMART_FILL_PLAN_TTL_MS).toBe(15 * 60_000);
    window.history.replaceState({}, "", "/apply");
    const plan = await pipeline.prepareCriticalSmartFillPlan();

    plan.createdAt = Date.now() - 14 * 60_000;
    window.history.replaceState({}, "", "/apply?utm_source=x&step=2#section");
    await expect(pipeline.applyCriticalSmartFillPlan(plan)).resolves.toBeDefined();

    plan.createdAt = Date.now() - 16 * 60_000;
    await expect(pipeline.applyCriticalSmartFillPlan(plan)).rejects.toThrow("过期");

    plan.createdAt = Date.now();
    window.history.replaceState({}, "", "/other-path");
    await expect(pipeline.applyCriticalSmartFillPlan(plan)).rejects.toThrow("页面已变化");
    window.history.replaceState({}, "", "/");
  });

  it("restores captured inputs, textareas, selects, radios and checkboxes back to empty", async () => {
    const recovery = await import("../write/recovery.js");
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const select = document.createElement("select");
    select.append(new Option("请选择", ""), new Option("选项 A", "a"));
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "choice";
    document.body.append(input, textarea, select, checkbox, radio);

    const base = makeField(input);
    const fields: ScannedField[] = [
      base,
      { ...base, fieldId: "f-textarea", element: textarea, controlType: "textarea" },
      { ...base, fieldId: "f-select", element: select, controlType: "select" },
      { ...base, fieldId: "f-checkbox", element: checkbox, controlType: "checkbox" },
      { ...base, fieldId: "f-radio", element: radio, controlType: "radio" },
    ];
    const snapshots = recovery.captureFieldSnapshots(fields);
    input.value = "filled";
    textarea.value = "filled";
    select.value = "a";
    checkbox.checked = true;
    radio.checked = true;

    const restored = recovery.restoreFieldSnapshots(snapshots);
    expect(restored.restored).toBe(true);
    expect(restored.restoredCount).toBe(snapshots.length);
    expect(input.value).toBe("");
    expect(textarea.value).toBe("");
    expect(select.value).toBe("");
    expect(checkbox.checked).toBe(false);
    expect(radio.checked).toBe(false);
  });

  it("never sends password or sensitive fields to writeBatch from the pipeline", async () => {
    const pipeline = await import("../pipeline.js");
    const password = document.createElement("input");
    password.type = "password";
    document.body.appendChild(password);
    const passwordField = {
      ...makeField(password),
      fieldId: "password-field",
      element: password,
      label: "Password",
      semanticLabel: "Password",
    } as ScannedField;

    scanFieldsMock.mockReset();
    scanFieldsMock.mockResolvedValue([passwordField]);
    matchFieldsWithRulesMock.mockReturnValue(new Map([[
      passwordField.fieldId,
      {
        fieldId: passwordField.fieldId,
        value: "secret",
        confidence: 0.99,
        intent: "密码",
        source: "rule",
        occurrenceIndex: 0,
      },
    ]]));
    writeBatchMock.mockResolvedValue([]);

    await pipeline.runSmartFillPipeline();
    expect(writeBatchMock).toHaveBeenCalledTimes(1);
    expect(writeBatchMock.mock.calls[0][0]).toEqual([]);

    const criticalPlan = await pipeline.prepareCriticalSmartFillPlan();
    expect(criticalPlan.items).toHaveLength(0);
    expect(criticalPlan.skipped.some((item) => item.reason === "sensitive")).toBe(true);
  });
});

function makeField(element: HTMLInputElement): ScannedField {
  return {
    fieldId: "smartfill-field",
    element,
    cssPath: "",
    controlType: "input",
    frameworkHint: "native",
    label: "姓名",
    semanticLabel: "姓名",
    moduleName: "基本信息",
    level1Title: "基本信息",
    level2Title: "姓名",
    canonicalKey: "基本信息::姓名::input",
    placeholder: "",
    name: "",
    options: [],
    isRequired: true,
    nearbyText: "",
    groupSignature: "",
    structuralHash: "",
    qualityScore: 100,
    runtime: {
      writable: true,
    },
  };
}
