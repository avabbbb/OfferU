// The web build's in-page backend: backend-ts's Hono app over browser adapters.

import { File as NodeFile } from "node:buffer";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/demo/keyVault", () => ({
  encryptSecret: async (value: string) => ({ v: 1, iv: "test", data: btoa(value) }),
  decryptSecret: async (secret?: { data: string }) => (secret?.data ? atob(secret.data) : ""),
}));

import { createApp } from "@offeru/backend/app";
import { ConfigRuntime } from "@offeru/backend/routes/config";
import {
  AgentConversations,
  prepareAttachmentMessage,
  saveAttachment,
  zipEntries,
  zipRead,
  zipStore,
  type ChatRequest,
  type LlmClient,
  type LlmStreamEvent,
  type ParsedToolCall,
} from "@offeru/core";

import { createLlmFetch, createLocalBackend, forwardToLocalBridge, installLocalBackend, isLocalApiRequest } from "./backend";
import { normalizeLoopbackOrigin, resolveApiBase } from "@/lib/apiBase";
import { connectLocalBridge, disconnectLocalBridge } from "@/lib/bridge";
import { isLiteRuntime } from "@/lib/liteSession";
import { isCompanionServedRuntime, isLocalWebRuntime, probeCompanionServedRuntime, setCompanionServedRuntime } from "@/lib/local/mode";
import { BrowserDemoStore } from "@/lib/demo/store";
import { IndexedDbAgentRunStore } from "./agentRuns";
import { indexedDbConfigStore } from "./config";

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

  it("local-web drafts an email doc, cancels it through save, and keeps mail 501", async () => {
    const backend = createLocalBackend(vi.fn() as never);
    const post = (path: string, body: unknown) => backend.fetch(new Request(`http://localhost/api/tools/${path}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }));
    const job = await json(await post("save", { type: "job", data: { company: "DemoCo", title: "产品经理实习生", jd: "投递至 hr@democo.com，抄送 lead@democo.com" } }));
    const draft = await json(await post("draft_email", { job_id: job.record.id }));
    expect(draft.doc_id).toBeGreaterThan(0);
    const doc = await json(await post("get", { type: "doc", id: draft.doc_id }));
    expect(doc.record).toMatchObject({ kind: "email", job_id: job.record.id, cc: ["lead@democo.com"] });
    const cancelled = await json(await post("save", { type: "doc", id: draft.doc_id, data: { cancelled_at: "2026-12-13T09:00:00+08:00" } }));
    expect(cancelled.record.cancelled_at).toBe("2026-12-13T09:00:00+08:00");
    const mail = await post("mail", { action: "send", doc_id: draft.doc_id });
    expect(await json(mail)).toMatchObject({ code: "unsupported" });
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

  it("forwards /api/* to the active custom loopback bridgeBase()", async () => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as never;
    try {
      await connectLocalBridge("pair-token-custom-port-1234567890", { base: "http://127.0.0.1:18768", persist: false });
      const original = vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 }));
      await forwardToLocalBridge(
        original as never,
        new URL("https://offeru.avabbbb.com/api/tools/list?x=2"),
        "/api/tools/list?x=2",
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
      );
      const [target] = original.mock.calls[0] as unknown as [string, RequestInit];
      expect(target).toBe("http://127.0.0.1:18768/api/tools/list?x=2");
    } finally {
      disconnectLocalBridge();
      globalThis.fetch = prevFetch;
    }
  });
});

describe("companion detection and loopback apiBase continuity", () => {
  it("normalizes loopback origins strictly and protects Vite dev 5173", () => {
    expect(normalizeLoopbackOrigin("http://127.0.0.1:18761")).toBe("http://127.0.0.1:18761");
    expect(normalizeLoopbackOrigin("http://localhost:8766/")).toBe("http://localhost:8766");
    expect(normalizeLoopbackOrigin("http://[::1]:18761")).toBe("http://[::1]:18761");
    expect(normalizeLoopbackOrigin("https://tauri.localhost")).toBe("https://tauri.localhost");
    expect(normalizeLoopbackOrigin("https://evil.example")).toBeNull();
    expect(normalizeLoopbackOrigin("http://user:pass@127.0.0.1:8766")).toBeNull();
    expect(normalizeLoopbackOrigin("ftp://127.0.0.1:8766")).toBeNull();
    expect(normalizeLoopbackOrigin("http://127.0.0.1:0")).toBeNull();
    expect(normalizeLoopbackOrigin("http://127.0.0.1:99999")).toBeNull();
    expect(normalizeLoopbackOrigin("http://127.0.0.1.evil.example:8766")).toBeNull();

    // Reverse regression: without companion probe confirmation, non-local-web dev server (e.g. 127.0.0.1:5173) targets 127.0.0.1:8766.
    setCompanionServedRuntime(false);
    expect(isCompanionServedRuntime()).toBe(false);
    expect(resolveApiBase()).toBe("http://127.0.0.1:8766");
  });

  it("switches to same-origin node/sqlite mode only on strict /api/health confirmation and skips installLocalBackend", async () => {
    const prevFetch = globalThis.fetch;
    try {
      // Strict companion response -> true
      const companionFetch = vi.fn(async () => new Response(JSON.stringify({ runtime: "node", storage: "sqlite", service: "OfferU" }), {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      }));
      expect(await probeCompanionServedRuntime(400, "127.0.0.1", companionFetch as never)).toBe(true);

      // Worker (storage: "none"), SPA HTML, error, non-loopback -> false
      const workerFetch = vi.fn(async () => new Response(JSON.stringify({ runtime: "worker", storage: "none" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }));
      expect(await probeCompanionServedRuntime(400, "127.0.0.1", workerFetch as never)).toBe(false);
      const htmlFetch = vi.fn(async () => new Response("<!doctype html><html></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }));
      expect(await probeCompanionServedRuntime(400, "127.0.0.1", htmlFetch as never)).toBe(false);
      const failFetch = vi.fn(async () => { throw new TypeError("offline"); });
      expect(await probeCompanionServedRuntime(400, "127.0.0.1", failFetch as never)).toBe(false);
      expect(await probeCompanionServedRuntime(400, "offeru.avabbbb.com", companionFetch as never)).toBe(false);

      // Confirmed companion runtime routes apiBase to "", marks lite runtime, disables isLocalWebRuntime(), and short-circuits installLocalBackend().
      setCompanionServedRuntime(true);
      expect(isCompanionServedRuntime()).toBe(true);
      expect(isLocalWebRuntime()).toBe(false);
      expect(resolveApiBase()).toBe("");
      expect(isLiteRuntime()).toBe(true);
      expect(installLocalBackend()).toBeNull();
    } finally {
      setCompanionServedRuntime(false);
      globalThis.fetch = prevFetch;
    }
  });

  it("LOCAL_WEB=false standard builds still route to same-origin SQLite when companion probe succeeds and keep :8766 when probe fails", async () => {
    vi.resetModules();
    vi.stubEnv("VITE_OFFERU_MODE", "");
    try {
      const modeMod = await import("@/lib/local/mode");
      const apiBaseMod = await import("@/lib/apiBase");
      const liteMod = await import("@/lib/liteSession");

      expect(modeMod.LOCAL_WEB).toBe(false);
      modeMod.setCompanionServedRuntime(false);
      expect(apiBaseMod.resolveApiBase()).toBe("http://127.0.0.1:8766");
      expect(liteMod.isLiteRuntime()).toBe(false);

      modeMod.setCompanionServedRuntime(true);
      expect(modeMod.isCompanionServedRuntime()).toBe(true);
      expect(modeMod.isLocalWebRuntime()).toBe(false);
      expect(apiBaseMod.resolveApiBase()).toBe("");
      expect(liteMod.isLiteRuntime()).toBe(true);
      modeMod.setCompanionServedRuntime(false);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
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
describe("IndexedDbAgentRunStore conversation entries", () => {
  it("appends monotonically under concurrency, persists across reload, and deletes with conversation", async () => {
    const dbName = `offeru-test-entries-${Date.now()}-${Math.random()}`;
    const store = new IndexedDbAgentRunStore(dbName);
    const conversations = new AgentConversations(store);
    const conv = await conversations.append(null, { role: "user", content: "第一条" });

    const appended = await Promise.all([
      store.appendConversationEntry(conv.id, { kind: "permission_mode", data: { mode: "edit" } }),
      store.appendConversationEntry(conv.id, { kind: "message", data: { role: "user", content: "第一条" } }),
      store.appendConversationEntry(conv.id, { kind: "message", data: { role: "assistant", content: "收到" } }),
    ]);
    expect(appended.map((item) => item.seq)).toEqual([1, 2, 3]);
    await store.flush();

    const reloaded = new IndexedDbAgentRunStore(dbName);
    const listed = await reloaded.listConversationEntries(conv.id);
    expect(listed.map((item) => [item.seq, item.kind])).toEqual([
      [1, "permission_mode"],
      [2, "message"],
      [3, "message"],
    ]);

    expect(await conversations.delete(conv.id)).toBe(true);
    await store.flush();
    const afterDelete = new IndexedDbAgentRunStore(dbName);
    expect(await afterDelete.listConversationEntries(conv.id)).toEqual([]);
  });
});

interface BrowserScriptTurn {
  text?: string;
  calls?: Array<{ id: string; name: string; args: Record<string, unknown> }>;
  waitGate?: { promise: Promise<void>; markEntered: () => void };
}

function createBrowserScriptedLlm(turns: BrowserScriptTurn[]) {
  const queue = [...turns];
  const seenMessages: unknown[][] = [];
  const llm: LlmClient = {
    provider: "browser-test",
    model: "browser-model",
    async chat() {
      return queue.shift()?.text ?? null;
    },
    async *completeStream(request: ChatRequest): AsyncIterable<LlmStreamEvent> {
      seenMessages.push(JSON.parse(JSON.stringify(request.messages)) as unknown[]);
      const turn = queue.shift() ?? { text: "完成" };
      if (turn.waitGate) {
        turn.waitGate.markEntered();
        if (!request.signal?.aborted) {
          await new Promise<void>((resolve) => {
            const onAbort = () => resolve();
            request.signal?.addEventListener("abort", onAbort, { once: true });
            void turn.waitGate!.promise.then(() => {
              request.signal?.removeEventListener("abort", onAbort);
              resolve();
            });
          });
        }
        if (request.signal?.aborted) {
          yield {
            type: "done",
            result: {
              provider: "browser-test",
              model: "browser-model",
              content: "",
              reasoning: "",
              toolCalls: [],
              finishReason: "aborted",
              usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0, estimated: false },
            },
          };
          return;
        }
      }
      const text = turn.text ?? "";
      if (text) yield { type: "text_delta", text };
      const toolCalls: ParsedToolCall[] = (turn.calls ?? []).map((call) => ({
        id: call.id,
        name: call.name,
        arguments: JSON.stringify(call.args),
        args: call.args,
      }));
      for (let i = 0; i < toolCalls.length; i += 1) {
        const call = toolCalls[i];
        yield { type: "tool_call_delta", index: i, id: call.id, name: call.name, arguments: call.arguments };
      }
      yield {
        type: "done",
        result: {
          provider: "browser-test",
          model: "browser-model",
          content: text,
          reasoning: "",
          toolCalls,
          finishReason: toolCalls.length ? "tool_calls" : "stop",
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, estimated: false },
        },
      };
    },
  };
  return {
    llm,
    seenMessages,
    pushTurns: (...next: BrowserScriptTurn[]) => queue.push(...next),
  };
}

async function createInPageApp(prefix: string, llm: LlmClient) {
  const store = new BrowserDemoStore(
    () => ({ version: 1, nextRecordId: 1, nextChangeId: 1, records: [], changes: [] }),
    `${prefix}-records`,
  );
  await store.ready();
  const agentRuns = new IndexedDbAgentRunStore(`${prefix}-runs`);
  const config = new ConfigRuntime(
    indexedDbConfigStore(`${prefix}-config`),
    vi.fn(async () => new Response("{}", { status: 500 })) as never,
  );
  await config.get();
  const app = createApp({
    store,
    runtime: "browser",
    storage: "indexeddb",
    config,
    llm: () => llm,
    fetch: vi.fn(async () => new Response("{}", { status: 500 })) as never,
    agentRuns,
    renderer: null,
    mail: null,
    superAgent: null,
    autonomyScheduler: null,
  });
  return {
    store,
    agentRuns,
    call: async (method: string, path: string, body?: unknown) => {
      const res = await app.fetch(
        new Request(`http://localhost${path}`, {
          method,
          headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
      );
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) as Record<string, any> : {} };
    },
  };
}

describe("in-page local-web Agent permissions, approval loop, and abort contracts", () => {
  it("persists /api/config/ default permission mode and conversation permission-mode across re-instantiation", async () => {
    const prefix = `offeru-web-perm-${Date.now()}-${Math.random()}`;
    const scripted1 = createBrowserScriptedLlm([{ text: "首次回复" }]);
    const instance1 = await createInPageApp(prefix, scripted1.llm);

    const initialCfg = await instance1.call("GET", "/api/config/");
    expect(initialCfg.status).toBe(200);
    expect(initialCfg.body.agent_default_permission_mode).toBe("edit");

    expect((await instance1.call("PUT", "/api/config/", { agent_default_permission_mode: "invalid" })).status).toBe(400);
    const putCfg = await instance1.call("PUT", "/api/config/", { agent_default_permission_mode: "full" });
    expect(putCfg.status).toBe(200);
    expect(putCfg.body.config.agent_default_permission_mode).toBe("full");

    const started = await instance1.call("POST", "/api/agent/runtime/runs", { message: "用默认 full 开新对话" });
    expect(started.status).toBe(200);
    expect(started.body.run.llm_runtime.permission_mode).toBe("full");
    const convId = started.body.conversation_id as string;

    const switched = await instance1.call("PUT", `/api/agent/conversations/${convId}/permission-mode`, {
      permission_mode: "read_only",
    });
    expect(switched.status).toBe(200);
    expect(switched.body).toMatchObject({ ok: true, permission_mode: "read_only", persisted: true });
    await instance1.agentRuns.flush();
    await instance1.store.flush();

    // Re-instantiate fresh in-page backend over the same IndexedDB namespaces
    const scripted2 = createBrowserScriptedLlm([{ text: "重载后按 read_only 运行" }]);
    const instance2 = await createInPageApp(prefix, scripted2.llm);

    const cfgReloaded = await instance2.call("GET", "/api/config/");
    expect(cfgReloaded.status).toBe(200);
    expect(cfgReloaded.body.agent_default_permission_mode).toBe("full");

    const permReloaded = await instance2.call("GET", `/api/agent/conversations/${convId}/permission-mode`);
    expect(permReloaded.status).toBe(200);
    expect(permReloaded.body).toEqual({
      conversation_id: convId,
      permission_mode: "read_only",
      persisted: true,
    });

    const continued = await instance2.call("POST", "/api/agent/runtime/runs", {
      message: "继续聊",
      conversation_id: convId,
    });
    expect(continued.status).toBe(200);
    expect(continued.body.run.llm_runtime.permission_mode).toBe("read_only");
  });

  it("closes the edit approval card allow/deny loop and supports conversation abort in local-web", async () => {
    const prefix = `offeru-web-loop-${Date.now()}-${Math.random()}`;
    const scripted = createBrowserScriptedLlm([]);
    const backend = await createInPageApp(prefix, scripted.llm);

    // 默认 edit 下仍弹卡的写入：覆盖主简历、删除（权限原则 2026-12-04）。
    const jobRes = await backend.call("POST", "/api/tools/save", {
      type: "doc",
      data: { kind: "resume", title: "米哈游主简历", body: "原版" },
    });
    const memRes = await backend.call("POST", "/api/tools/save", {
      type: "memory",
      data: { kind: "note", title: "保留面经", body: "不要删除" },
    });
    const jobId = jobRes.body.record.id as number;
    const memId = memRes.body.record.id as number;

    scripted.pushTurns(
      {
        calls: [
          { id: "web_allow_job", name: "save", args: { type: "doc", id: jobId, data: { body: "米哈游新版" } } },
          { id: "web_deny_mem", name: "delete", args: { type: "memory", id: memId } },
        ],
      },
      { text: "已更新米哈游为面试并保留了面经。" },
    );

    const first = await backend.call("POST", "/api/agent/runtime/runs", {
      message: "更新岗位并清理面经",
      initial_permission_mode: "edit",
    });
    expect(first.status).toBe(200);
    expect(first.body.input_request).toMatchObject({
      kind: "approval",
      approval: [
        expect.objectContaining({ tool_call_id: "web_allow_job", tool: "save" }),
        expect.objectContaining({ tool_call_id: "web_deny_mem", tool: "delete" }),
      ],
    });
    const runId = first.body.run.id as string;
    const reqId = first.body.input_request.request_id as string;
    const convId = first.body.conversation_id as string;

    const answered = await backend.call("POST", `/api/agent/runtime/runs/${runId}/input-requests/${reqId}/answer`, {
      answer_id: "ans_web_1",
      decisions: { web_allow_job: "allow", web_deny_mem: "deny" },
    });
    expect(answered.status).toBe(200);
    expect(answered.body).toMatchObject({
      ok: true,
      continuation: { ok: true, assistant_message: "已更新米哈游为面试并保留了面经。" },
    });
    expect(String((await backend.store.get("doc", jobId))?.body)).toContain("米哈游新版");
    expect(await backend.store.get("memory", memId)).not.toBeNull();

    // Abort an active turn waiting at LLM gate via POST /api/agent/runtime/conversations/:id/abort
    let openGate!: () => void;
    let markEntered!: () => void;
    const gatePromise = new Promise<void>((resolve) => { openGate = resolve; });
    const enteredPromise = new Promise<void>((resolve) => { markEntered = resolve; });
    scripted.pushTurns(
      { waitGate: { promise: gatePromise, markEntered }, text: "不会返回" },
      { text: "中止后马上开始的新一轮成功。" },
    );

    const inflight = backend.call("POST", "/api/agent/runtime/runs", {
      message: "阻塞一轮",
      conversation_id: convId,
    });
    await enteredPromise;

    const aborted = await backend.call("POST", `/api/agent/runtime/conversations/${convId}/abort`);
    expect(aborted.status).toBe(200);
    expect(aborted.body).toMatchObject({ ok: true, aborted: true, run: { status: "cancelled" } });
    openGate();
    await inflight;

    const restarted = await backend.call("POST", "/api/agent/runtime/runs", {
      message: "立即重试",
      conversation_id: convId,
    });
    expect(restarted.status).toBe(200);
    expect(restarted.body.assistant_message).toBe("中止后马上开始的新一轮成功。");
  });
});
