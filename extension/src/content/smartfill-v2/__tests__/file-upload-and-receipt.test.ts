import { afterEach, describe, expect, it, vi } from "vitest";
import { scanFieldsSync } from "../scan/scanner.js";
import { __WriterInternals, writeBatch, writeSingleField } from "../write/writer.js";
import { uploadResumeFile } from "../write/file-upload-writer.js";
import { verifyFileUpload } from "../write/verifier.js";
import {
  buildReceiptIdempotencyKey,
  detectSubmissionCandidate,
  detectSubmissionReceipt,
  markSubmitIntent,
  observeSubmissionReceipts,
  resetSubmissionIntent,
} from "../submit/receipt-detector.js";
import type { ScannedField } from "../core/types.js";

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

function makeVisible(root: ParentNode = document): void {
  let index = 0;
  for (const element of Array.from(root.querySelectorAll("*")) as HTMLElement[]) {
    index += 1;
    element.getBoundingClientRect = () => rect(180, 32, 10 + index * 10, 20);
  }
}

function fieldOf(element: HTMLElement, overrides: Partial<ScannedField> = {}): ScannedField {
  return {
    fieldId: "file-field",
    element,
    cssPath: "",
    controlType: "file-upload",
    frameworkHint: "native",
    label: "Resume/CV",
    semanticLabel: "Resume/CV",
    moduleName: "基本信息",
    canonicalKey: "基本信息::Resume/CV::file-upload",
    placeholder: "",
    name: "resume",
    options: [],
    isRequired: false,
    nearbyText: "",
    groupSignature: "",
    structuralHash: "",
    qualityScore: 50,
    runtime: { writable: true },
    ...overrides,
  };
}

class FakeDataTransfer {
  files: unknown[] = [];
  items = {
    add: (file: unknown) => {
      this.files.push(file);
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  document.title = "";
  resetSubmissionIntent(document);
});

describe("file upload discovery & honest DataTransfer upload", () => {
  it("discovers hidden file inputs triggered by a visible label as file-upload controls", () => {
    document.body.innerHTML = `
      <div class="form-item">
        <label class="upload-trigger" for="resume-file">上传简历</label>
        <input id="resume-file" type="file" name="resume" style="display:none" />
      </div>
    `;
    makeVisible(document);

    const fields = scanFieldsSync(document, { expandSections: false });
    const fileField = fields.find((field) => field.element.id === "resume-file");
    expect(fileField).toBeDefined();
    expect(fileField?.controlType).toBe("file-upload");
    expect(fileField?.label).toContain("上传简历");
  });

  it("discovers hidden file inputs inside a visible dropzone wrapper", () => {
    document.body.innerHTML = `
      <div class="upload-dropzone">
        <p>Drag resume here or click to upload</p>
        <input id="dropzone-file" type="file" name="resume" style="display:none" />
      </div>
    `;
    makeVisible(document);
    const fields = scanFieldsSync(document, { expandSections: false });
    const fileField = fields.find((field) => field.element.id === "dropzone-file");
    expect(fileField?.controlType).toBe("file-upload");
  });

  it("returns false from dispatchWrite/writeBatch and highlights the dropzone", async () => {
    document.body.innerHTML = `
      <div class="form-item upload-dropzone">
        <label for="resume-file">Resume/CV</label>
        <input id="resume-file" type="file" name="resume" style="display:none" />
      </div>
    `;
    makeVisible(document);
    const input = document.getElementById("resume-file") as HTMLInputElement;
    const field = fieldOf(input);

    const direct = await __WriterInternals.dispatchWrite(field, "resume.pdf", "");
    expect(direct).toBe(false);
    expect(document.querySelector("[data-smartfill-hint]")).not.toBeNull();

    document.querySelectorAll("[data-smartfill-hint]").forEach((node) => node.remove());
    const single = await writeSingleField(field, "resume.pdf");
    expect(single.written).toBe(false);
    expect(single.verified).toBe(false);
    expect(document.querySelector("[data-smartfill-hint]")).not.toBeNull();

    document.querySelectorAll("[data-smartfill-hint]").forEach((node) => node.remove());
    const results = await writeBatch([field], new Map([[
      field.fieldId,
      {
        fieldId: field.fieldId,
        value: "resume.pdf",
        confidence: 0.99,
        intent: "Resume/CV",
        source: "rule",
        occurrenceIndex: 0,
      },
    ]]));
    expect(results[0]?.written).toBe(false);
    expect(results[0]?.failureReason).toBe("sensitive");
    expect(document.querySelector("[data-smartfill-hint]")).not.toBeNull();
  });

  it("uploads an explicit PDF via DataTransfer, dispatches input+change and verifies files", async () => {
    document.body.innerHTML = `
      <label class="upload-trigger" for="resume-file">Upload resume</label>
      <input id="resume-file" type="file" name="resume" />
    `;
    makeVisible(document);
    const input = document.getElementById("resume-file") as HTMLInputElement;
    Object.defineProperty(input, "files", {
      configurable: true,
      writable: true,
      value: [],
    });
    vi.stubGlobal("DataTransfer", FakeDataTransfer);

    let inputEvents = 0;
    let changeEvents = 0;
    input.addEventListener("input", () => { inputEvents += 1; });
    input.addEventListener("change", () => { changeEvents += 1; });

    const pdf = new File(["%PDF-1.4 test"], "林若晨-简历.pdf", { type: "application/pdf" });
    const field = fieldOf(input);
    const result = await uploadResumeFile(input, field, pdf);

    expect(result).toMatchObject({ automated: true, verified: true });
    expect(input.files?.length).toBe(1);
    expect(input.files?.[0]?.name).toBe("林若晨-简历.pdf");
    expect(input.files?.[0]?.size).toBeGreaterThan(0);
    expect(verifyFileUpload(input, "林若晨-简历.pdf")).toBe(true);
    expect(verifyFileUpload(input, "other.pdf")).toBe(false);
    expect(inputEvents).toBeGreaterThan(0);
    expect(changeEvents).toBeGreaterThan(0);
  });

  it("reports honest fallback when the page rejects files assignment", async () => {
    document.body.innerHTML = `
      <div class="form-item upload-dropzone">
        <label for="reject-file">Upload resume</label>
        <input id="reject-file" type="file" name="resume" />
      </div>
    `;
    makeVisible(document);
    const input = document.getElementById("reject-file") as HTMLInputElement;
    Object.defineProperty(input, "files", {
      configurable: true,
      get: () => [],
      set: () => { throw new Error("site blocked assignment"); },
    });
    vi.stubGlobal("DataTransfer", FakeDataTransfer);

    const pdf = new File(["%PDF-1.4"], "resume.pdf", { type: "application/pdf" });
    const result = await uploadResumeFile(input, fieldOf(input, { fieldId: "reject-field" }), pdf);

    expect(result.automated).toBe(false);
    expect(result.verified).toBe(false);
    expect(result.fallbackDownloadSuggested).toBe(true);
    expect(document.querySelector("[data-smartfill-hint]")).not.toBeNull();
  });

  it("reports fallback when the page clears files after change", async () => {
    document.body.innerHTML = `<input id="clear-file" type="file" name="resume" />`;
    makeVisible(document);
    const input = document.getElementById("clear-file") as HTMLInputElement;
    Object.defineProperty(input, "files", {
      configurable: true,
      writable: true,
      value: [],
    });
    input.addEventListener("change", () => {
      input.files = [] as unknown as FileList;
    });
    vi.stubGlobal("DataTransfer", FakeDataTransfer);
    const pdf = new File(["%PDF-1.4"], "resume.pdf", { type: "application/pdf" });
    const result = await uploadResumeFile(input, fieldOf(input), pdf);
    expect(result).toMatchObject({
      automated: false,
      verified: false,
      fallbackDownloadSuggested: true,
    });
  });
});

describe("passive submission receipt detector", () => {
  it("detects CN confirmation pages deterministically with zero programmatic clicks/submits", () => {
    document.body.innerHTML = `
      <main data-testid="application-success">
        <h1>申请已提交</h1>
        <p>申请编号：APP-2026-001</p>
        <p>公司：示例科技</p>
        <p>岗位：前端开发工程师</p>
        <p>感谢您的申请，我们会尽快联系您。</p>
      </main>
    `;
    const clickSpy = vi.spyOn(HTMLElement.prototype, "click");
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, "submit");
    const options = { url: "https://jobs.example.com/apply/success", now: 1_760_000_000_000 };

    const first = detectSubmissionReceipt(document, options);
    const second = detectSubmissionCandidate(document, options);

    expect(first).not.toBeNull();
    expect(first?.evidence.applicationId).toBe("APP-2026-001");
    expect(first?.evidence.company).toBe("示例科技");
    expect(first?.evidence.role).toBe("前端开发工程师");
    expect(first?.evidence.sourceUrl).toBe("https://jobs.example.com/apply/success");
    expect(first?.idempotencyKey).toBeTruthy();
    expect(first?.idempotencyKey).toBe(second?.idempotencyKey);
    expect(first?.candidateId).toBe(second?.candidateId);
    expect(first?.evidence.occurredAt).toBe(options.now);
    expect(clickSpy).not.toHaveBeenCalled();
    expect(submitSpy).not.toHaveBeenCalled();
  });

  it("detects EN confirmation pages and ignores ordinary application forms", () => {
    document.body.innerHTML = `
      <main>
        <h1>Application Submitted Successfully</h1>
        <p>Thank you for applying to Acme Corp.</p>
        <p>Application ID: GH-9988</p>
      </main>
    `;
    const candidate = detectSubmissionReceipt(document, {
      url: "https://boards.greenhouse.io/acme/confirmation",
      now: 1_760_000_000_000,
    });
    expect(candidate).not.toBeNull();
    expect(candidate?.evidence.applicationId).toBe("GH-9988");
    expect(candidate?.evidence.role ?? "").not.toBe("Application Submitted Successfully");

    document.body.innerHTML = `
      <form>
        <label for="email">Email</label>
        <input id="email" type="email" />
        <button type="submit">提交申请</button>
        <p>请填写您的申请信息。</p>
      </form>
    `;
    expect(detectSubmissionReceipt(document, {
      url: "https://jobs.example.com/apply",
      now: 1_760_000_000_000,
    })).toBeNull();
  });

  it("marks submit intent passively and emits once from DOM mutations", async () => {
    document.body.innerHTML = `
      <form id="apply-form">
        <label for="name">Name</label>
        <input id="name" />
        <button type="submit">Submit Application</button>
      </form>
    `;
    const callback = vi.fn();
    const handle = observeSubmissionReceipts(document, callback, {
      url: "https://jobs.example.com/apply",
      now: 1_760_000_000_000,
    });
    const clickSpy = vi.spyOn(HTMLElement.prototype, "click");
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, "submit");

    expect(handle.hasSubmitIntent()).toBe(false);
    expect(detectSubmissionReceipt(document, {
      url: "https://jobs.example.com/apply",
      requireSubmitIntent: true,
    })).toBeNull();

    const form = document.getElementById("apply-form") as HTMLFormElement;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(handle.hasSubmitIntent()).toBe(true);

    document.body.innerHTML = `
      <main>
        <h1>申请已提交</h1>
        <p>申请编号：CN-7788</p>
      </main>
    `;
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0][0].evidence.applicationId).toBe("CN-7788");
    expect(handle.scan()?.idempotencyKey).toBe(callback.mock.calls[0][0].idempotencyKey);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(clickSpy).not.toHaveBeenCalled();
    expect(submitSpy).not.toHaveBeenCalled();

    handle.stop();
    expect(handle.hasSubmitIntent()).toBe(false);
  });

  it("supports requireSubmitIntent gating and deterministic idempotency keys", () => {
    document.body.innerHTML = `<main><h1>Application Submitted</h1><p>Application ID: REF-4242</p></main>`;
    const url = "https://jobs.lever.co/acme/confirm";
    expect(detectSubmissionReceipt(document, { url, requireSubmitIntent: true })).toBeNull();
    markSubmitIntent(document, 1_760_000_000_000, "test");
    const candidate = detectSubmissionReceipt(document, { url, requireSubmitIntent: true, now: 1_760_000_000_000 });
    expect(candidate).not.toBeNull();
    expect(candidate?.idempotencyKey).toBe(buildReceiptIdempotencyKey({
      url,
      applicationId: "REF-4242",
      company: candidate?.evidence.company,
      role: candidate?.evidence.role,
      title: document.title,
    }));
  });
});
