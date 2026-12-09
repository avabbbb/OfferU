// Acceptance tests for Part 1: three-tier permission model (read_only / edit / full),
// two-layer read-only enforcement, Ask continuation mode preservation, and tiered system prompts.

import { afterEach, describe, expect, it } from "vitest";

import {
  CORE_RULES,
  DEFAULT_PERMISSION_MODE,
  PERMISSION_MODES,
  READ_ONLY_ACTIONS,
  READ_ONLY_TOOLS,
  agentSystemPrompt,
  isPermissionMode,
  resolvePermissionMode,
  type MailClient,
} from "@offeru/core";

import type { MailRuntime } from "../src/routes/mail";
import { createAgentSeam, type AgentSeam } from "./helpers/agent-seam";

let seams: AgentSeam[] = [];

afterEach(() => {
  while (seams.length) seams.pop()?.close();
});

function openSeam(...args: Parameters<typeof createAgentSeam>): AgentSeam {
  const seam = createAgentSeam(...args);
  seams.push(seam);
  return seam;
}

const PURE_WRITE_TOOLS = [
  "save",
  "delete",
  "undo",
  "tailor_resume",
  "split_resume",
  "add_job",
  "evaluate_jobs",
  "apply_answer",
  "draft_email",
  "promote_memory",
  "run_role_intelligence",
  "tailor_resume_grounded",
  "sync_inbox_emails",
  "debrief_interview",
] as const;

describe("Part 1 permission mode helpers", () => {
  it("exports PermissionMode constants, validator and resolver", () => {
    expect(PERMISSION_MODES).toEqual(["read_only", "edit", "full"]);
    expect(DEFAULT_PERMISSION_MODE).toBe("edit");
    expect(isPermissionMode("read_only")).toBe(true);
    expect(isPermissionMode("edit")).toBe(true);
    expect(isPermissionMode("full")).toBe(true);
    expect(isPermissionMode("workspace_write")).toBe(false);
    expect(isPermissionMode("bogus")).toBe(false);
    expect(resolvePermissionMode("full", "read_only")).toBe("full");
    expect(resolvePermissionMode(undefined, "read_only")).toBe("read_only");
    expect(resolvePermissionMode("bogus", undefined)).toBe("edit");
  });
});

describe("Part 1 request validation & initial_permission_mode resolution", () => {
  it("accepts read_only / edit / full, defaults to edit, maps legacy sandbox, and rejects invalid values with 400", async () => {
    const seam = openSeam({
      turns: [
        { text: "默认档" },
        { text: "只读档" },
        { text: "编辑档" },
        { text: "完全档" },
        { text: "兼容旧只读" },
      ],
    });

    const def = await seam.call("POST", "/api/agent/runtime/runs", { message: "默认" });
    expect(def.status).toBe(200);
    expect(def.body.run.llm_runtime).toMatchObject({ permission_mode: "edit", sandbox: "workspace_write" });

    const ro = await seam.call("POST", "/api/agent/runtime/runs", { message: "只读", initial_permission_mode: "read_only" });
    expect(ro.status).toBe(200);
    expect(ro.body.run.llm_runtime).toMatchObject({ permission_mode: "read_only", sandbox: "read_only" });

    const edit = await seam.call("POST", "/api/agent/runtime/runs", { message: "可改", initial_permission_mode: "edit" });
    expect(edit.status).toBe(200);
    expect(edit.body.run.llm_runtime).toMatchObject({ permission_mode: "edit", sandbox: "workspace_write" });

    const full = await seam.call("POST", "/api/agent/runtime/runs", { message: "完全", initial_permission_mode: "full" });
    expect(full.status).toBe(200);
    expect(full.body.run.llm_runtime).toMatchObject({ permission_mode: "full", sandbox: "workspace_write" });

    const legacy = await seam.call("POST", "/api/agent/runtime/runs", { message: "旧字段", sandbox: "read_only" });
    expect(legacy.status).toBe(200);
    expect(legacy.body.run.llm_runtime).toMatchObject({ permission_mode: "read_only", sandbox: "read_only" });

    const invalid = await seam.call("POST", "/api/agent/runtime/runs", { message: "非法", initial_permission_mode: "admin" });
    expect(invalid.status).toBe(400);

    const invalidType = await seam.call("POST", "/api/agent/runtime/runs", { message: "非法数字", initial_permission_mode: 123 });
    expect(invalidType.status).toBe(400);

    const invalidStream = await seam.call("POST", "/api/agent/runtime/runs/stream", { message: "流式非法", initial_permission_mode: "bogus" });
    expect(invalidStream.status).toBe(400);
  });
});

describe("Part 1 read_only two-layer defense", () => {
  it("filters pure write tools from model tool specs while exposing read tools, request_user_input, delegate_research and hybrid tools", async () => {
    const mailClient: MailClient = {
      address: "me@example.com",
      async list() {
        return {
          messages: [{ id: "m1", subject: "面试通知", from: "hr@example.com", date: "2026-12-01", preview: "请准备", seen: false, message_id: "<m1@example.com>", has_attachments: false, attachment_names: [] }],
          cursor: "1:1",
        };
      },
      async read() {
        return {
          id: "m1", subject: "面试通知", from: "hr@example.com", to: ["me@example.com"], cc: [], date: "2026-12-01",
          text: "明天 14:00 一面", html: null, attachments: [], message_id: "<m1@example.com>", in_reply_to: null,
          references: [], attachment_meta: [], calendar_ics: null,
        };
      },
      async saveDraft() {
        throw new Error("should not create draft in read_only");
      },
      async send() {
        throw new Error("should not send mail in read_only");
      },
    };
    const mailRuntime: MailRuntime = {
      async status() { return { connected: true, account: null, providers: [] }; },
      async test() { return { ok: true, imap: { ok: true, error: null }, smtp: { ok: true, error: null } }; },
      async configure() { return { connected: true, account: null, providers: [] }; },
      async disconnect() { return { connected: false, account: null, providers: [] }; },
      client: () => mailClient,
    };

    const seam = openSeam({
      extraDeps: { mail: mailRuntime },
      turns: [
        {
          calls: [
            { name: "save", args: { type: "memory", data: { kind: "note", title: "绕过尝试", body: "不应写入" } } },
            { name: "delete", args: { type: "memory", id: 1 } },
            { name: "mail", args: { action: "draft", to: "hr@example.com", subject: "Re", body: "hi" } },
            { name: "career_goal", args: { action: "upsert", target_role: "后端" } },
            { name: "mail", args: { action: "list" } },
            { name: "career_goal", args: { action: "get" } },
            { name: "overview", args: {} },
          ],
        },
        { text: "已只读查询完成，未做任何写入。" },
      ],
    });

    const response = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "帮我查一下邮箱和目标，不要修改任何数据",
      initial_permission_mode: "read_only",
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, assistant_message: "已只读查询完成，未做任何写入。" });

    const exposedTools = seam.seen[0].tools;
    const exposedNames = exposedTools.map((tool) => tool.name);

    // Layer 1: pure write tools must not be sent to the model.
    for (const writeName of PURE_WRITE_TOOLS) {
      expect(exposedNames, `expected ${writeName} to be filtered in read_only`).not.toContain(writeName);
    }

    // Available read-only tools, Ask, delegate_research and hybrid tools remain visible.
    for (const expectedRead of ["overview", "search", "list", "get", "changes", "tool_manual", "skill_read", "request_user_input", "delegate_research"]) {
      expect(exposedNames).toContain(expectedRead);
    }
    for (const hybrid of Object.keys(READ_ONLY_ACTIONS)) {
      expect(exposedNames).toContain(hybrid);
      const spec = exposedTools.find((tool) => tool.name === hybrid);
      expect(spec?.description).toMatch(/^【只读模式下只能 /);
    }

    // Layer 2: hallucinated pure write tools and write actions on hybrid tools are rejected with read_only (not unknown_tool).
    const toolReplies = seam.seen[1].messages
      .filter((message) => message.role === "tool")
      .map((message) => JSON.parse(String(message.content)));
    expect(toolReplies).toHaveLength(7);
    expect(toolReplies[0]).toMatchObject({ ok: false, error: { code: "read_only" } });
    expect(toolReplies[1]).toMatchObject({ ok: false, error: { code: "read_only" } });
    expect(toolReplies[2]).toMatchObject({ ok: false, error: { code: "read_only" } });
    expect(toolReplies[3]).toMatchObject({ ok: false, error: { code: "read_only" } });
    // Read actions on hybrid tools and pure read tools succeed.
    expect(toolReplies[4].ok).not.toBe(false);
    expect(toolReplies[5].ok).not.toBe(false);
    expect(toolReplies[6].ok).not.toBe(false);

    // Zero database writes occurred.
    expect(await seam.store.changes(50)).toHaveLength(0);
    expect(await seam.store.all("memory")).toHaveLength(0);
  });

  it("keeps delegate_research working with read-only child tools when parent run is read_only", async () => {
    const childSeenTools: string[][] = [];
    const baseSeam = openSeam({
      llm: {
        provider: "fake",
        model: "fake-1",
        async chat() { return null; },
        async *completeStream(request) {
          const system = String(request.messages[0]?.content ?? "");
          if (system.includes("只读核查子任务")) {
            childSeenTools.push((request.tools ?? []).map((t) => t.name));
            yield {
              type: "done",
              result: {
                provider: "fake",
                model: "fake-1",
                content: JSON.stringify({ summary: "只读子核查完成", findings: [], gaps: [] }),
                reasoning: "",
                toolCalls: [],
                finishReason: "stop",
                usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, estimated: false },
              },
            };
            return;
          }
          if (!request.messages.some((m) => m.role === "tool")) {
            const args = { tasks: [{ title: "岗位A", instructions: "查岗位信息" }] };
            yield {
              type: "done",
              result: {
                provider: "fake",
                model: "fake-1",
                content: "",
                reasoning: "",
                toolCalls: [{ id: "call_del_1", name: "delegate_research", arguments: JSON.stringify(args), args }],
                finishReason: "tool_calls",
                usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10, estimated: false },
              },
            };
            return;
          }
          yield {
            type: "done",
            result: {
              provider: "fake",
              model: "fake-1",
              content: "子任务调研汇总完成。",
              reasoning: "",
              toolCalls: [],
              finishReason: "stop",
              usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10, estimated: false },
            },
          };
        },
      },
    });

    const res = await baseSeam.call("POST", "/api/agent/runtime/runs", {
      message: "帮我只读调研岗位A",
      initial_permission_mode: "read_only",
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, assistant_message: "子任务调研汇总完成。" });
    expect(childSeenTools).toHaveLength(1);
    for (const toolName of childSeenTools[0]) {
      expect(READ_ONLY_TOOLS.has(toolName)).toBe(true);
    }
    expect(childSeenTools[0]).not.toContain("save");
    expect(childSeenTools[0]).not.toContain("request_user_input");
  });
});

describe("Part 1 Ask continuation preserves permission_mode", () => {
  it("allows request_user_input in read_only and preserves read_only tools and system prompt after /answer", async () => {
    const seam = openSeam({
      turns: [
        {
          calls: [{
            name: "request_user_input",
            args: { question: "你想先看哪个方向？", options: [{ option_id: "be", label: "后端" }, { option_id: "ai", label: "AI Agent" }] },
          }],
        },
      ],
    });

    const first = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "帮我分析适合我的岗位",
      initial_permission_mode: "read_only",
    });
    expect(first.status).toBe(200);
    expect(first.body.input_request).toMatchObject({ question: "你想先看哪个方向？", status: "pending" });
    const runId = first.body.run.id as string;
    const requestId = first.body.input_request.request_id as string;

    seam.pushTurns(
      { calls: [{ name: "save", args: { type: "memory", data: { kind: "note", title: "非法续跑写入", body: "不能写" } } }] },
      { text: "续跑也在只读模式下完成。" },
    );

    const answered = await seam.call("POST", `/api/agent/runtime/runs/${runId}/input-requests/${requestId}/answer`, {
      answer_id: "ans_ro_1",
      selected_option_ids: ["ai"],
    });
    expect(answered.status).toBe(200);
    expect(answered.body.continuation).toMatchObject({ ok: true, assistant_message: "续跑也在只读模式下完成。" });
    expect(answered.body.continuation.run.llm_runtime).toMatchObject({ permission_mode: "read_only", sandbox: "read_only" });

    // Next turn after Ask continuation still filters write tools and keeps read_only system prompt.
    const nextTurn = seam.seen[1];
    expect(nextTurn.tools.map((tool) => tool.name)).not.toContain("save");
    expect(nextTurn.tools.map((tool) => tool.name)).toContain("overview");
    const systemText = String(nextTurn.messages[0].content);
    expect(systemText).toContain("只读");
    // Rules and tool index stay free of write tools; matched skills are still injected (P1-1),
    // with a note that their write steps are blocked by the read-only runtime.
    const [rulesPart, skillsPart] = systemText.split("技能索引");
    for (const writeName of PURE_WRITE_TOOLS) {
      expect(rulesPart).not.toMatch(new RegExp(`\\b${writeName}\\b`));
    }
    expect(skillsPart).toContain("## 技能 job-evaluation");
    expect(skillsPart).toContain("当前是只读模式");

    // Even in continuation, calling save fails with read_only and DB stays untouched.
    const thirdTurnToolReply = JSON.parse(String(seam.seen[2].messages.findLast((m) => m.role === "tool")?.content));
    expect(thirdTurnToolReply).toMatchObject({ ok: false, error: { code: "read_only" } });
    expect(await seam.store.changes(20)).toHaveLength(0);
  });
});

describe("Part 1 three-tier system prompts", () => {
  it("removes hardcoded 'save / delete 直接生效' from CORE_RULES and tailors prompts for read_only, edit, and full", async () => {
    expect(CORE_RULES).not.toContain("save / delete 直接生效");

    const seam = openSeam({
      turns: [
        { text: "read_only ok" },
        { text: "edit ok" },
        { text: "full ok" },
      ],
    });

    await seam.call("POST", "/api/agent/runtime/runs", { message: "今天要做什么", initial_permission_mode: "read_only" });
    await seam.call("POST", "/api/agent/runtime/runs", { message: "今天要做什么", initial_permission_mode: "edit" });
    await seam.call("POST", "/api/agent/runtime/runs", { message: "今天要做什么", initial_permission_mode: "full" });

    const roPrompt = String(seam.seen[0].messages[0].content);
    const editPrompt = String(seam.seen[1].messages[0].content);
    const fullPrompt = String(seam.seen[2].messages[0].content);

    for (const p of [roPrompt, editPrompt, fullPrompt]) {
      expect(p).not.toContain("save / delete 直接生效");
    }

    // read_only: explicitly states read-only, does not mention write tools, puts suggestions in reply.
    expect(roPrompt).toContain("只读");
    expect(roPrompt).toContain("回复");
    for (const writeName of PURE_WRITE_TOOLS) {
      expect(roPrompt).not.toMatch(new RegExp(`\\b${writeName}\\b`));
    }

    // edit: ordinary writes direct & undoable; high-risk operations trigger confirmation card.
    expect(editPrompt).toContain("最近改动");
    expect(editPrompt).toContain("确认卡");
    expect(editPrompt).toMatch(/删除.*投递状态.*主简历/);

    // full: both ordinary and high-risk writes take effect directly & undoable, subject to preferences and external send gate.
    expect(fullPrompt).toContain("完全权限");
    expect(fullPrompt).toContain("最近改动");
    expect(fullPrompt).toMatch(/无需.*确认卡|不.*确认卡/);
    expect(fullPrompt).toMatch(/对外|发信|发送/);

    // Direct agentSystemPrompt call also filters write tools when permissionMode === "read_only".
    const directReadOnly = await agentSystemPrompt(seam.store, { actor: "助手", now: "2026-12-01T00:00:00", today: "2026-12-01" }, {
      permissionMode: "read_only",
      tools: ["overview", "search", "save", "delete", "tailor_resume", "mail", "request_user_input"],
    });
    expect(directReadOnly).not.toContain("save");
    expect(directReadOnly).not.toContain("delete");
    expect(directReadOnly).not.toContain("tailor_resume");
    expect(directReadOnly).toContain("overview");
    expect(directReadOnly).toContain("mail");
  });
});
