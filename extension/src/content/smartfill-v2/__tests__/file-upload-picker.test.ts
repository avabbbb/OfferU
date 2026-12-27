// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { pickResumeUploadField, type UploadFieldLike } from "../write/file-upload-picker.js";

function fileInput(id: string): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "file";
  input.id = id;
  document.body.appendChild(input);
  return input;
}

describe("pickResumeUploadField", () => {
  it("prefers a Resume/CV-labeled input even when a cover letter comes first", () => {
    const cover = fileInput("cover-upload");
    const resume = fileInput("resume-upload");
    const fields: UploadFieldLike[] = [
      { label: "Cover Letter", name: "cover_letter", element: cover },
      { label: "Resume/CV", name: "resume", element: resume },
    ];
    expect(pickResumeUploadField(fields)).toBe(fields[1]);
  });

  it("uses section or nearby text hints and Chinese labels", () => {
    const transcript = fileInput("transcript-upload");
    const resume = fileInput("resume-upload");
    const fields: UploadFieldLike[] = [
      { label: "上传文件", level1Title: "成绩单", nearbyText: "transcript", element: transcript },
      { label: "上传文件", moduleName: "简历附件", element: resume },
    ];
    expect(pickResumeUploadField(fields)).toBe(fields[1]);
  });

  it("skips obvious non-resume uploads before falling back to the first input", () => {
    const cover = fileInput("cover-first");
    const portrait = fileInput("photo");
    const other = fileInput("generic");
    const fields: UploadFieldLike[] = [
      { label: "Cover Letter", name: "cover", element: cover },
      { label: "Photo", name: "photo", element: portrait },
      { name: "attachment", element: other },
    ];
    expect(pickResumeUploadField(fields)).toBe(fields[2]);
    expect(pickResumeUploadField(fields.slice(0, 2))).toBe(fields[0]);
    expect(pickResumeUploadField([])).toBeNull();
  });
});
