import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/core", () => ({
  apiUrl: (path: string) => "http://api" + path,
  tool: vi.fn(async (_name: string, args: { type?: string } = {}) => ({
    record: args.type === "profile"
      ? { id: 1, name: "张三" }
      : { id: 7, kind: "resume", title: "主简历", body: "# 张三\n", template: "photo", style: { accent: "var(--ou-action-primary)" } },
  })),
}));

import { tool } from "@/lib/core";
import { dispositionName, exportResume } from "@/lib/resumeExport";

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  URL.createObjectURL = vi.fn(() => "blob:x");
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => vi.unstubAllGlobals());

describe("resumeExport", () => {
  it("reads the UTF-8 file name from Content-Disposition", () => {
    expect(dispositionName(`attachment; filename="resume.pdf"; filename*=UTF-8''${encodeURIComponent("张三-主简历.pdf")}`, "x")).toBe("张三-主简历.pdf");
    expect(dispositionName('attachment; filename="resume.png"', "x")).toBe("resume.png");
    expect(dispositionName(null, "x")).toBe("x");
  });

  it("downloads what the companion printed", async () => {
    fetchMock.mockResolvedValueOnce(new Response("%PDF", {
      status: 200, headers: { "Content-Disposition": `attachment; filename="resume.pdf"; filename*=UTF-8''${encodeURIComponent("张三.pdf")}` },
    }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    expect(await exportResume(7, "pdf")).toBe("downloaded");
    expect(fetchMock.mock.calls[0][0]).toBe("http://api/api/resume/7/pdf");
    expect(click).toHaveBeenCalled();
    click.mockRestore();
  });

  it("web page without a printer (501): PDF prints the rendered page with window.print", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: "no printer", code: "unsupported" }), { status: 501 }))
      .mockResolvedValueOnce(new Response("<!doctype html><title>简历</title>", { status: 200 }));
    const print = vi.fn();
    const append = document.body.appendChild.bind(document.body);
    const frameWindow = { document: { title: "" }, addEventListener: vi.fn(), focus: vi.fn(), print };
    const spy = vi.spyOn(document.body, "appendChild").mockImplementation((node) => {
      const out = append(node);
      if (node instanceof HTMLIFrameElement) {
        Object.defineProperty(node, "contentWindow", { value: frameWindow });
      }
      return out;
    });
    expect(await exportResume(7, "pdf")).toBe("printed");
    expect(tool).toHaveBeenCalledWith("get", { type: "doc", id: 7 });
    expect(tool).toHaveBeenCalledWith("get", { type: "profile" });
    expect(frameWindow.document.title).toBe("张三-主简历");
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe("http://api/api/resume/render");
    const body = JSON.parse(init.body);
    expect(body.body).toBe("# 张三\n");
    expect(body.style).toMatchObject({ template: "clear", photo: true, accent: "var(--ou-action-primary)" });
    expect(print).toHaveBeenCalledOnce();
    spy.mockRestore();
  });

  it("web print falls back to resume.basics.name when the file name is generic", async () => {
    vi.mocked(tool).mockImplementation(async (_name: string, args: { type?: string } = {}) => ({
      record: args.type === "profile"
        ? null
        : { id: 8, kind: "resume", title: "", body: "", resume: { basics: { name: "李四" }, sections: [] } },
    }));
    fetchMock
      .mockResolvedValueOnce(new Response("{}", { status: 501 }))
      .mockResolvedValueOnce(new Response("<!doctype html>", { status: 200 }));
    const print = vi.fn();
    const append = document.body.appendChild.bind(document.body);
    const frameWindow = { document: { title: "" }, addEventListener: vi.fn(), focus: vi.fn(), print };
    const spy = vi.spyOn(document.body, "appendChild").mockImplementation((node) => {
      const out = append(node);
      if (node instanceof HTMLIFrameElement) Object.defineProperty(node, "contentWindow", { value: frameWindow });
      return out;
    });
    expect(await exportResume(8, "pdf")).toBe("printed");
    expect(frameWindow.document.title).toBe("李四");
    spy.mockRestore();
  });

  it("PNG on the web says to use PDF; other errors carry the detail", async () => {
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 501 }));
    await expect(exportResume(7, "png")).rejects.toThrow("网页版导不了 PNG");
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ detail: "简历不存在" }), { status: 404 }));
    await expect(exportResume(7, "pdf")).rejects.toThrow("简历不存在");
  });
});
