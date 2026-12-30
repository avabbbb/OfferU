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

  it("snapshots only writable planned fields and never undoes password, ID, file or existing values (P1 regression)", async () => {
    const pipeline = await import("../pipeline.js");
    const recovery = await import("../write/recovery.js");
    document.body.innerHTML = `
      <input id="safe-name" />
      <input id="password-field" type="password" />
      <label for="id-field">身份证号</label><input id="id-field" />
      <input id="file-field" type="file" />
      <input id="prefilled" value="keep" />
    `;
    const safe = document.getElementById("safe-name") as HTMLInputElement;
    const password = document.getElementById("password-field") as HTMLInputElement;
    const idCard = document.getElementById("id-field") as HTMLInputElement;
    const file = document.getElementById("file-field") as HTMLInputElement;
    const prefilled = document.getElementById("prefilled") as HTMLInputElement;

    const base = makeField(safe);
    const fields: ScannedField[] = [
      { ...base, fieldId: "safe-name" },
      { ...base, fieldId: "password-field", element: password, label: "密码", semanticLabel: "密码", name: "password" },
      { ...base, fieldId: "id-field", element: idCard, label: "身份证号", semanticLabel: "身份证号", name: "id_number" },
      { ...base, fieldId: "file-field", element: file, controlType: "file-upload", label: "简历", semanticLabel: "简历" },
      { ...base, fieldId: "prefilled", element: prefilled, label: "姓名", semanticLabel: "姓名" },
    ];
    const candidates = new Map(fields.map((field) => [
      field.fieldId,
      { fieldId: field.fieldId, value: "填写值", confidence: 0.95, intent: "姓名", source: "rule", occurrenceIndex: 1 },
    ]));
    scanFieldsMock.mockReset();
    scanFieldsMock.mockResolvedValueOnce(fields).mockResolvedValueOnce([]);
    matchFieldsWithRulesMock.mockReturnValue(candidates);

    const plan = await pipeline.prepareFullSmartFillPlan();
    expect(plan.items.map((item) => item.field.fieldId)).toEqual(["safe-name"]);
    expect(plan.beforeSnapshots.map((snapshot) => snapshot.fieldId)).toEqual(["safe-name"]);

    // User types password/ID and leaves existing value; then undo runs.
    safe.value = "填写值";
    safe.setAttribute("data-offeru-filled", "1");
    password.value = "user-password";
    idCard.value = "user-id-card";
    Object.defineProperty(file, "files", { configurable: true, value: [new File(["x"], "cv.pdf", { type: "application/pdf" })] });
    const filesBefore = file.files;

    const restored = pipeline.restoreFieldSnapshots(plan.beforeSnapshots);
    expect(restored.restored).toBe(true);
    expect(safe.value).toBe("");
    expect(safe.getAttribute("data-offeru-filled")).toBeNull();
    expect(password.value).toBe("user-password");
    expect(idCard.value).toBe("user-id-card");
    expect(file.files).toBe(filesBefore);
    expect(prefilled.value).toBe("keep");

    // Defense-in-depth: even crafted legacy snapshots for blocked fields are skipped, not restored.
    const crafted = recovery.restoreFieldSnapshots([
      { fieldId: "password-field", element: password, tagName: "INPUT", kind: "input", value: "" },
      { fieldId: "id-field", element: idCard, tagName: "INPUT", kind: "input", value: "" },
      { fieldId: "file-field", element: file, tagName: "INPUT", kind: "input", value: "" },
    ] as never);
    expect(crafted.restored).toBe(true);
    expect(crafted.total).toBe(0);
    expect(crafted.skipped).toBe(3);
    expect(password.value).toBe("user-password");
    expect(idCard.value).toBe("user-id-card");
    expect(file.files).toBe(filesBefore);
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
