// The web build's in-page backend: backend-ts's Hono app over browser adapters.

import { File as NodeFile } from "node:buffer";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/demo/keyVault", () => ({
  encryptSecret: async (value: string) => ({ v: 1, iv: "test", data: btoa(value) }),
  decryptSecret: async (secret?: { data: string }) => (secret?.data ? atob(secret.data) : ""),
}));

import { prepareAttachmentMessage, saveAttachment, zipEntries, zipRead, zipStore } from "@offeru/core";

import { createLlmFetch, createLocalBackend, forwardToLocalBridge, isLocalApiRequest } from "./backend";
import { connectLocalBridge, disconnectLocalBridge } from "@/lib/bridge";

const KEY = "sk-abcdefghijklmnop1234";
const json = async (res: Response) => res.json() as Promise<Record<string, any>>;

describe("in-page backend", () => {
  it("answers /api/* in the page with the browser runtime and an empty local store", async () => {
    const backend = createLocalBackend(vi.fn(async () => new Response("no network in tests", { status: 599 })) as never);
    const health = await json(await backend.fetch(new Request("http://localhost/api/health")));
    expect(health).toMatchObject({ status: "ok", runtime: "browser", storage: "indexeddb" });

    const saved = await backend.fetch(new Request("http://localhost/api/tools/save", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "memory", data: { title: "网页版记一条" } }),
    }));
    expect(saved.status).toBe(200);
    expect((await json(saved)).record.title).toBe("网页版记一条");
  });

  it("companion-only routes are 501, not fake successes", async () => {
    const backend = createLocalBackend(vi.fn() as never);
    expect((await backend.fetch(new Request("http://localhost/api/agent-board"))).status).toBe(501);
    // 邮箱（IMAP / SMTP）只在桌面伴侣：设置页显示「仅桌面版」，mail 工具回 unsupported。
    const mail = await backend.fetch(new Request("http://localhost/api/mail/status"));
    expect(mail.status).toBe(501);
    expect((await json(mail)).code).toBe("unsupported");
    const tool = await backend.fetch(new Request("http://localhost/api/tools/mail", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "list" }),
    }));
    expect(await json(tool)).toMatchObject({ code: "unsupported" });
  });

  it("model settings: saved in the browser, key masked on the way out", async () => {
    const backend = createLocalBackend(vi.fn() as never);
    const put = await backend.fetch(new Request("http://localhost/api/config/", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ llm_api_configs: [{ id: "c1", service_name: "GW", base_url: "https://api.example.com/v1", model: "m", api_key: KEY }] }),
    }));
    expect(put.status).toBe(200);
    const config = await json(await backend.fetch(new Request("http://localhost/api/config/")));
    expect(config.llm_api_configs[0].api_key).not.toBe(KEY);
    expect(config.active_llm_summary).toMatchObject({ service_name: "GW", model: "m" });
    expect(backend.deps.llm?.()).not.toBeNull();

    // A fresh page load reads the same settings back from IndexedDB.
    const again = createLocalBackend(vi.fn() as never);
    expect((await json(await again.fetch(new Request("http://localhost/api/config/")))).active_llm_config_id).toBe("c1");
  });

  it("「导出全部数据」 in the page: a zip of Markdown + 附件 + config, the key only inside the sealed file", async () => {
    const backend = createLocalBackend(vi.fn() as never);
    const post = (path: string, body: unknown) => backend.fetch(new Request(`http://localhost${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
    await backend.fetch(new Request("http://localhost/api/config/", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ llm_api_configs: [{ id: "c1", service_name: "GW", base_url: "https://api.example.com/v1", model: "m", api_key: KEY }] }),
    }));
    const upload = { name: "a1b2c3d4e5.png" };
    await backend.deps.files!.write(upload.name, new Uint8Array([1, 2, 3]));
    await post("/api/tools/save", { type: "profile", data: { name: "林同学", photo: upload.name } });
    await post("/api/tools/save", { type: "job", data: { company: "飞书", title: "前端实习", status: "saved" } });

    const res = await post("/api/data/export-all", { passphrase: "export passphrase", ui: { "offeru.jobs.mode.v1": "board" } });
    expect(res.status).toBe(200);
    expect(JSON.parse(decodeURIComponent(res.headers.get("X-OfferU-Export")!))).toMatchObject({ secrets: true, secret_items: ["模型 Key"] });
    const zip = new Uint8Array(await res.arrayBuffer());
    const entries = zipEntries(zip);
    const names = entries.map((entry) => entry.name);
    expect(names).toEqual(expect.arrayContaining([
      "OfferU 数据/档案.md", "OfferU 数据/岗位/飞书-前端实习/岗位.md", `OfferU 数据/附件/${upload.name}`,
      "OfferU 数据/.offeru/config/model.json", "OfferU 数据/.offeru/config/ui.json", "OfferU 数据/.offeru/secrets.enc", "OfferU 数据/.offeru/vault.json",
    ]));
    for (const entry of entries) {
      const text = new TextDecoder().decode(await zipRead(zip, entry));
      expect(text.includes(KEY), entry.name).toBe(false);
    }

    // jsdom's FormData does not serialize into a Request body, and its globalThis.File trips Node 26 undici's realm check.
    const restore = async (passphrase: string) => {
      const boundary = "----offeru-test";
      const head = new TextEncoder().encode(`--${boundary}\r\nContent-Disposition: form-data; name="passphrase"\r\n\r\n${passphrase}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="data.zip"\r\nContent-Type: application/zip\r\n\r\n`);
      const tail = new TextEncoder().encode(`\r\n--${boundary}--\r\n`);
      const body = new Uint8Array(head.length + zip.length + tail.length);
      body.set(head);
      body.set(zip, head.length);
      body.set(tail, head.length + zip.length);
      const prevFile = globalThis.File;
      globalThis.File = NodeFile as unknown as typeof File;
      try {
        return await backend.fetch(new Request("http://localhost/api/data/import-all", { method: "POST", headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` }, body }));
      } finally {
        globalThis.File = prevFile;
      }
    };
    const wrong = await restore("not the passphrase");
    expect(wrong.status).toBe(400);
    expect((await json(wrong)).detail).toContain("口令不对");
    const back = await json(await restore("export passphrase"));
    expect(back).toMatchObject({ secrets: "restored", errors: [], ui: { "offeru.jobs.mode.v1": "board" }, restored: { attachments: 1 } });
    expect(back.created).toEqual([]);
  }, 30_000);

  it("extracts PDF and DOCX attachments and uploaded resume files in the browser without poppler", async () => {
    const backend = createLocalBackend(vi.fn() as never);
    expect(typeof backend.deps.pdfText).toBe("function");

    const stream = "BT /F1 12 Tf 72 720 Td (OfferU Browser PDF Resume) Tj ET";
    const pdfBytes = new TextEncoder().encode(
      `%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n2 0 obj << /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n%%EOF\n`,
    );
    const docxBytes = zipStore([
      {
        path: "word/document.xml",
        content: '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>张同学 后端实习简历</w:t></w:r></w:p></w:body></w:document>',
      },
    ]);

    const attDeps = { files: backend.deps.attachmentFiles!, pdfText: backend.deps.pdfText ?? undefined };
    const savedPdf = await saveAttachment(attDeps, "resume.pdf", pdfBytes);
    const savedDocx = await saveAttachment(attDeps, "resume.docx", docxBytes);
    expect(savedPdf.kind).toBe("document");
    expect(savedDocx.kind).toBe("document");
    const prepared = await prepareAttachmentMessage(attDeps, "帮我看看简历", [savedPdf.id, savedDocx.id]);
    expect(prepared.modelMessage).toContain("OfferU Browser PDF Resume");
    expect(prepared.modelMessage).toContain("张同学 后端实习简历");

    await backend.deps.files!.write("resume.pdf", pdfBytes);
    await backend.deps.files!.write("resume.docx", docxBytes);
    const post = (path: string, body: unknown) => backend.fetch(new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }));
    const readPdf = await json(await post("/api/tools/read_file", { path: "resume.pdf" }));
    expect(readPdf.text).toContain("OfferU Browser PDF Resume");
    const readDocx = await json(await post("/api/tools/read_file", { path: "resume.docx" }));
    expect(readDocx.text).toContain("张同学 后端实习简历");

    const diskPath = await json(await post("/api/tools/read_file", { path: "/etc/hosts" }));
    expect(diskPath.code).toBe("unsupported");
    const winPath = await json(await post("/api/tools/read_file", { path: "C:\\Windows\\win.ini" }));
    expect(winPath.code).toBe("unsupported");
    const findRes = await json(await post("/api/tools/find_files", { dir: "/tmp", query: "简历" }));
    expect(findRes.code).toBe("unsupported");
  });

  it("only same-origin /api/* is intercepted", () => {
    expect(isLocalApiRequest(new URL("http://localhost/api/health"), "http://localhost")).toBe(true);
    expect(isLocalApiRequest(new URL("http://localhost/llm-proxy"), "http://localhost")).toBe(false);
    expect(isLocalApiRequest(new URL("https://api.deepseek.com/api/x"), "http://localhost")).toBe(false);
  });

  it("forwards /api/* to the paired local companion with X-OfferU-Pairing", async () => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as never;
    try {
      await connectLocalBridge("pair-token-abcdefghijklmnopqrstuvwxyz", { persist: false });
      const original = vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 }));
      await forwardToLocalBridge(
        original as never,
        new URL("https://offeru.avabbbb.com/api/tools/list?x=1"),
        "/api/tools/list?x=1",
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
      );
      expect(original).toHaveBeenCalledTimes(1);
      const [target, init] = original.mock.calls[0] as unknown as [string, RequestInit];
      expect(target).toBe("http://127.0.0.1:8766/api/tools/list?x=1");
      const headers = new Headers(init.headers);
      expect(headers.get("x-offeru-pairing")).toBe("pair-token-abcdefghijklmnopqrstuvwxyz");
      expect(headers.get("content-type")).toBe("application/json");
    } finally {
      disconnectLocalBridge();
      globalThis.fetch = prevFetch;
    }
  });
});

describe("model fetch from the page", () => {
  it("goes direct when the provider allows CORS", async () => {
    const base = vi.fn(async () => new Response("ok"));
    await createLlmFetch(base as never)("https://api.example.com/v1/chat/completions", { method: "POST", body: "{}" });
    expect(base).toHaveBeenCalledWith("https://api.example.com/v1/chat/completions", expect.anything());
  });

  it("switches a host to the Worker relay after a CORS failure", async () => {
    const base = vi.fn(async (input: string) => {
      if (input.startsWith("https://")) throw new TypeError("Failed to fetch");
      return new Response("relayed");
    });
    const llmFetch = createLlmFetch(base as never);
    const res = await llmFetch("https://api.deepseek.com/chat/completions", { method: "POST", body: "{}", headers: { Authorization: "Bearer k" } });
    expect(await res.text()).toBe("relayed");
    const [path, init] = base.mock.calls[1] as unknown as [string, RequestInit];
    expect(path).toBe("/llm-proxy");
    expect(new Headers(init.headers).get("x-offeru-llm-url")).toBe("https://api.deepseek.com/chat/completions");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer k");
    await llmFetch("https://api.deepseek.com/chat/completions", { method: "POST", body: "{}" });
    expect(base).toHaveBeenCalledTimes(3); // second call skips the direct attempt
  });

  it("local models are always direct", async () => {
    const base = vi.fn(async () => { throw new TypeError("refused"); });
    await expect(createLlmFetch(base as never)("http://localhost:11434/v1/chat/completions")).rejects.toThrow("refused");
    expect(base).toHaveBeenCalledTimes(1);
  });
});
