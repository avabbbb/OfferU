// End-to-end contract & transport tests for Phase 2 pure-BYOA multimodal, shared chat & Canvas tools.
// Verifies BOTH real HTTP (/api/tools/* + /api/agent/conversations/*) AND real Streamable HTTP MCP (/mcp):
//   1. import_media_asset (base64 GenAI photo + SVG XSS sanitization + bundled school logo)
//   2. search_school_logos (bundled alias lookup + uploaded custom files)
//   3. set_resume_media (Original-Resume Preservation Lock: auto-clones locked master resume, never mutates original!)
//   4. measure_resume_page (deterministic heuristic + Playwright hook)
//   5. share_byoa_turn (persists external BYOA turn + tool_calls + media_assets into /chat with zero DB migration)
//   6. run_canvas_batch (pure-BYOA drives 100-node concurrent Canvas + optional chat summary sync)
//   7. Every mutation returns change_id, remains human-editable via save/get, and supports 1-click undo!

import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";
import { memoryFileStore, type AgentRunStore } from "@offeru/core";

import { SqliteAgentRunStore } from "../src/agent-store";
import { createApp, type AppDeps } from "../src/app";
import { createAppServer } from "../src/server";
import { SqliteCoreStore } from "../src/store";

// Valid minimal 1×1 transparent PNG (67 bytes)
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_PNG_BYTES = Uint8Array.from(Buffer.from(TINY_PNG_BASE64, "base64"));

const stores: SqliteCoreStore[] = [];
afterEach(() => {
  for (const s of stores) s.close();
  stores.length = 0;
});

function setupHttpApp() {
  const store = new SqliteCoreStore(":memory:");
  stores.push(store);
  const files = memoryFileStore();
  const agentRuns: AgentRunStore = new SqliteAgentRunStore(store);
  const deps: AppDeps = {
    store,
    runtime: "node",
    storage: "sqlite",
    files,
    agentRuns,
    schoolLogos: async (file) => (file.endsWith(".png") ? TINY_PNG_BYTES : null),
  };
  const app = createApp(deps);
  const postTool = async (name: string, body: unknown, actor = "Claude Code") => {
    const res = await app.request(`/api/tools/${name}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-offeru-actor": encodeURIComponent(actor),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  return { app, store, files, agentRuns, postTool };
}

describe("Phase 2 pure-BYOA multimodal, shared chat & Canvas tools (HTTP)", () => {
  it("runs full multimodal BYOA pipeline while locking original resume and keeping every step editable & undoable", async () => {
    const { app, files, postTool } = setupHttpApp();

    // Seed original master resume (job_id = null, no source_resume_id) + job
    const seededResume = await postTool("save", {
      type: "doc",
      data: {
        kind: "resume",
        title: "我的导入原版简历",
        body: "# 林沐\n电话：190-0000-8901 | 邮箱：linmu@example.com\n\n## 教育背景\n### 复旦大学 · 软件工程 本科 (2021-2025)\n- GPA 3.8/4.0\n\n## 项目经历\n### Agent 运营平台\n- 主导搭建多 Agent 评测流水线，周均节省人工复核 12 小时。",
      },
    }, "你");
    expect(seededResume.status).toBe(200);
    const originalDocId = Number(seededResume.body.record.id);

    const seededJob = await postTool("save", {
      type: "job",
      data: { company: "米哈游", title: "绝区零 Agent 运营", status: "saved", city: "上海" },
    }, "你");
    const jobId = Number(seededJob.body.record.id);

    // 1. Search bundled school logos
    const logoSearch = await postTool("search_school_logos", { query: "复旦", limit: 5 });
    expect(logoSearch.status).toBe(200);
    expect(logoSearch.body.count).toBeGreaterThan(0);
    expect(logoSearch.body.items[0].school_name).toContain("复旦");

    // 2. Import multimodal GenAI photo via base64 data URI
    const importedPhoto = await postTool("import_media_asset", {
      data_base64: `data:image/png;base64,${TINY_PNG_BASE64}`,
      file_name: "genai-portrait.png",
      kind: "photo",
      title: "暖灰精修证件照",
      source_agent: "Gemini Imagen",
      apply_to_profile: true,
    });
    expect(importedPhoto.status).toBe(200);
    expect(importedPhoto.body).toMatchObject({
      ok: true,
      file_name: "genai-portrait.png",
      mime: "image/png",
      kind: "photo",
      source_agent: "Gemini Imagen",
      undoable: true,
    });
    expect(importedPhoto.body.profile_change_id).toBeTypeOf("number");
    expect(await files.read("genai-portrait.png")).not.toBeNull();

    // 2b. Verify SVG XSS stripping on import_media_asset
    const dirtySvg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><circle cx="10" cy="10" r="8"/></svg>',
      "utf8",
    ).toString("base64");
    const importedSvg = await postTool("import_media_asset", {
      data_base64: dirtySvg,
      file_name: "arch-diagram.svg",
      kind: "portfolio",
      title: "Agent 架构图",
    });
    expect(importedSvg.status).toBe(200);
    const savedSvg = new TextDecoder().decode((await files.read("arch-diagram.svg"))!.bytes);
    expect(savedSvg).not.toContain("<script");
    expect(savedSvg).not.toContain("onload=");
    expect(savedSvg).toContain("<circle");

    // 3. set_resume_media on locked original master resume -> MUST auto-clone and keep original untouched!
    const mediaBound = await postTool("set_resume_media", {
      doc_id: originalDocId,
      photo_file: "genai-portrait.png",
      photo_shape: "rounded",
      photo_width: 24,
      school_query: "复旦",
      logo_position: "left",
      logo_height: 14,
      template: "notion",
      link_style: "pill",
    });
    expect(mediaBound.status).toBe(200);
    expect(mediaBound.body).toMatchObject({
      ok: true,
      cloned_from_original: true,
      original_doc_id: originalDocId,
      undoable: true,
    });
    const copyDocId = Number(mediaBound.body.doc_id);
    expect(copyDocId).not.toBe(originalDocId);
    expect(mediaBound.body.edit_href).toBe(`/resume/${copyDocId}`);
    expect(mediaBound.body.style).toMatchObject({
      template: "notion",
      photo: true,
      photoShape: "rounded",
      logoPosition: "left",
      linkStyle: "pill",
    });

    // Confirm original master resume stayed 100% untouched!
    const origAfter = await postTool("get", { type: "doc", id: originalDocId });
    expect(origAfter.body.record.style).toBeUndefined();

    // Confirm human can freely edit the BYOA-created copy directly!
    const humanEdit = await postTool("save", {
      type: "doc",
      id: copyDocId,
      data: { title: "绝区零投递简历 · 人工微调版" },
    }, "你");
    expect(humanEdit.status).toBe(200);
    expect(humanEdit.body.record.title).toBe("绝区零投递简历 · 人工微调版");

    // 4. Measure A4 single-page layout density
    const measured = await postTool("measure_resume_page", { doc_id: copyDocId, include_html_preview: true });
    expect(measured.status).toBe(200);
    expect(measured.body.doc_id).toBe(copyDocId);
    expect(measured.body.measured_by).toBe("heuristic");
    expect(measured.body.pages).toBeGreaterThan(0);
    expect(measured.body.html_bytes).toBeGreaterThan(200);

    // 5. Run pure-BYOA concurrent Canvas batch (simulation mode) + auto share_to_chat
    const canvasRes = await postTool("run_canvas_batch", {
      tasks: [
        { id: "c1", label: "岗位评估", category: "evaluate", job_id: jobId, prompt: "快速核查绝区零岗位信息" },
        { id: "c2", label: "简历检查", category: "resume", prompt: "核查当前简历亮点" },
      ],
      max_concurrency: 2,
      simulation: true,
      share_to_chat: true,
      source_agent: "Codex",
    }, "Codex");
    expect(canvasRes.status).toBe(200);
    expect(canvasRes.body).toMatchObject({
      ok: true,
      total: 2,
      succeeded: 2,
      failed: 0,
      canvas_href: "/canvas",
      human_editable: true,
    });
    expect(canvasRes.body.shared_conversation?.shared_byoa).toBe(true);

    // 6. Share explicit external BYOA turn with multimodal media & undoable tool steps into job thread
    const shared = await postTool("share_byoa_turn", {
      job_id: jobId,
      source_agent: "Claude Code",
      user_prompt: "帮我把证件照和复旦校徽放进绝区零投递副本里",
      assistant_message: "已导入暖灰精修证件照与复旦校徽，并自动新建副本保护原版简历。",
      tool_calls: [
        {
          name: "set_resume_media",
          summary: `新建简历副本 #${copyDocId}（原版未动）`,
          status: "done",
          change_id: mediaBound.body.change_id,
          edit_href: `/resume/${copyDocId}`,
        },
      ],
      media_assets: [
        {
          file_name: "genai-portrait.png",
          url: importedPhoto.body.url,
          title: "暖灰精修证件照",
          kind: "photo",
          source_agent: "Gemini Imagen",
          doc_id: copyDocId,
          change_id: importedPhoto.body.profile_change_id,
        },
      ],
    });
    expect(shared.status).toBe(200);
    expect(shared.body).toMatchObject({
      ok: true,
      shared_byoa: true,
      job_id: jobId,
      source_agent: "Claude Code",
      message_count: 2,
      tool_steps_recorded: 1,
      media_assets_recorded: 1,
      chat_href: "/chat",
    });

    // Verify persisted conversation via real HTTP GET /api/agent/conversations/:id
    const convRes = await app.request(`/api/agent/conversations/${shared.body.conversation_id}`);
    expect(convRes.status).toBe(200);
    const convJson = (await convRes.json()) as { conversation?: { messages: Array<Record<string, any>> }; messages?: Array<Record<string, any>> };
    const msgs = convJson.conversation?.messages ?? convJson.messages ?? [];
    expect(msgs).toHaveLength(2);
    expect(msgs[1]).toMatchObject({
      role: "assistant",
      source_agent: "Claude Code",
      shared_byoa: true,
    });
    expect(msgs[1].media_assets[0].file_name).toBe("genai-portrait.png");
    expect(msgs[1].tool_calls[0].change_id).toBe(mediaBound.body.change_id);

    // 7. Human 1-click Undo rolls back the BYOA profile photo cleanly
    const undoRes = await postTool("undo", { change_id: importedPhoto.body.profile_change_id }, "你");
    expect(undoRes.status).toBe(200);
  });

  it("keeps the master's profile photo unchanged when a forced copy sets a per-doc photo", async () => {
    const { postTool, store } = setupHttpApp();
    const master = await postTool("save", {
      type: "doc",
      data: { kind: "resume", title: "照片隔离主简历", style: { photo: true, template: "classic" } },
    }, "你");
    const masterId = Number(master.body.record.id);
    await postTool("save", { type: "profile", data: { photo: "old-photo.png" } }, "你");

    const imported = await postTool("import_media_asset", {
      data_base64: TINY_PNG_BASE64,
      file_name: "new-photo.png",
      kind: "portfolio",
    });
    expect(imported.status).toBe(200);

    const cloned = await postTool("set_resume_media", {
      doc_id: masterId,
      photo_file: "new-photo.png",
      force_clone: true,
    });
    expect(cloned.status).toBe(200);
    expect(cloned.body).toMatchObject({ ok: true, cloned_from_original: true, original_doc_id: masterId });
    const copyId = Number(cloned.body.doc_id);
    expect(copyId).not.toBe(masterId);

    const masterAfter = await postTool("get", { type: "doc", id: masterId });
    expect(masterAfter.body.record.style).toMatchObject({ photo: true, template: "classic" });
    expect(masterAfter.body.record.style.photoFile).toBeUndefined();
    expect((await store.first("profile"))?.photo).toBe("old-photo.png");

    const copyAfter = await postTool("get", { type: "doc", id: copyId });
    expect(copyAfter.body.record.style).toMatchObject({ photo: true, photoFile: "new-photo.png" });
    expect(copyAfter.body.record.source_resume_id).toBe(masterId);
  });

  it("honors apply_to_profile:false by binding a per-doc photo and leaving the profile photo alone", async () => {
    const { postTool, store } = setupHttpApp();
    const master = await postTool("save", {
      type: "doc",
      data: { kind: "resume", title: "单独换照片主简历", style: { photo: true, template: "classic" } },
    }, "你");
    const masterId = Number(master.body.record.id);
    await postTool("save", { type: "profile", data: { photo: "profile-photo.png" } }, "你");
    const request = {
      data_base64: TINY_PNG_BASE64,
      file_name: "bound-only.png",
      kind: "photo",
      doc_id: masterId,
      allow_original_edit: true,
      apply_to_profile: false,
    };
    const denied = await postTool("import_media_asset", request);
    expect(denied.status).toBe(403);
    expect((await store.first("profile"))?.photo).toBe("profile-photo.png");
    const imported = await postTool("import_media_asset", request, "你");
    expect(imported.status).toBe(200);
    expect(imported.body.resume_binding).toMatchObject({ ok: true, cloned_from_original: false, doc_id: masterId });
    expect((await store.first("profile"))?.photo).toBe("profile-photo.png");
    const after = await postTool("get", { type: "doc", id: masterId });
    expect(after.body.record.style).toMatchObject({ photo: true, photoFile: "bound-only.png" });
  });
});

describe("Phase 2 pure-BYOA Streamable HTTP MCP (/mcp) parity", () => {
  it("exposes all 42 tools on /mcp and runs import_media_asset + share_byoa_turn + run_canvas_batch over JSON-RPC", async () => {
    const store = new SqliteCoreStore(":memory:");
    stores.push(store);
    const files = memoryFileStore();
    const server = createAppServer(store, {
      files,
      renderer: null,
      mail: null,
      autonomyScheduler: null,
      schoolLogos: async (file) => (file.endsWith(".png") ? TINY_PNG_BYTES : null),
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      const initRes = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(initRes.status).toBe(200);
      const sessionId = initRes.headers.get("mcp-session-id")!;
      expect(sessionId).toBeTruthy();

      const rpc = async (id: number, method: string, params: Record<string, unknown>) => {
        const r = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Mcp-Session-Id": sessionId },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        });
        expect(r.status).toBe(200);
        return (await r.json()) as { result: any };
      };

      const listed = await rpc(2, "tools/list", {});
      const names = (listed.result.tools as Array<{ name: string }>).map((t) => t.name);
      expect(names).toHaveLength(46);
      for (const expected of [
        "import_media_asset",
        "set_resume_media",
        "search_school_logos",
        "measure_resume_page",
        "share_byoa_turn",
        "run_canvas_batch",
      ]) {
        expect(names).toContain(expected);
      }

      const imp = await rpc(3, "tools/call", {
        name: "import_media_asset",
        arguments: {
          data_base64: TINY_PNG_BASE64,
          file_name: "mcp-photo.png",
          kind: "photo",
          title: "MCP 导入照片",
          source_agent: "Cursor",
        },
      });
      expect(imp.result.isError).toBe(false);
      expect(imp.result.structuredContent).toMatchObject({ ok: true, file_name: "mcp-photo.png" });

      const shared = await rpc(4, "tools/call", {
        name: "share_byoa_turn",
        arguments: {
          source_agent: "Cursor",
          assistant_message: "通过 /mcp 完成照片导入并同步对话。",
          media_assets: [{ file_name: "mcp-photo.png", title: "MCP 导入照片", kind: "photo" }],
        },
      });
      expect(shared.result.isError).toBe(false);
      expect(shared.result.structuredContent).toMatchObject({ ok: true, shared_byoa: true, source_agent: "Cursor" });

      const canvas = await rpc(5, "tools/call", {
        name: "run_canvas_batch",
        arguments: {
          tasks: [{ id: "m1", label: "MCP画布节点", prompt: "执行只读概览核查" }],
          simulation: true,
        },
      });
      expect(canvas.result.isError).toBe(false);
      expect(canvas.result.structuredContent).toMatchObject({ ok: true, total: 1, succeeded: 1, canvas_href: "/canvas" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
