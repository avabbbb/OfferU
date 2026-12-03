// Acceptance tests for Part 5: global default permission mode in config,
// conversation-level permission mode persistence & switching, legacy conversation
// anti-escalation migration, and mid-run switches that the current run follows.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyConfigUpdate,
  latestConversationPermissionMode,
  normalizeConfig,
  type ConfigStore,
  type ConversationEntry,
  type StoredConfig,
} from "@offeru/core";
import { afterEach, describe, expect, it } from "vitest";

import { nodeConfigFile } from "../src/routes/companion/config-file";
import { ConfigRuntime } from "../src/routes/config";
import { createAgentSeam, createGate, type AgentSeam } from "./helpers/agent-seam";

const seams: AgentSeam[] = [];

afterEach(() => {
  while (seams.length) seams.pop()?.close();
});

function openSeam(...args: Parameters<typeof createAgentSeam>): AgentSeam {
  const seam = createAgentSeam(...args);
  seams.push(seam);
  return seam;
}

function memoryConfigRuntime(initial: Partial<StoredConfig> | null = null) {
  let saved: StoredConfig | null = initial ? normalizeConfig(initial) : null;
  const store: ConfigStore = {
    async load() {
      return saved ? structuredClone(saved) : null;
    },
    async save(config) {
      saved = structuredClone(config);
    },
  };
  const noopFetch = (async () => new Response("{}", { status: 500 })) as typeof globalThis.fetch;
  return {
    runtime: new ConfigRuntime(store, noopFetch),
    readSaved: () => (saved ? structuredClone(saved) : null),
  };
}

describe("Part 5 pure helpers & global default config (AC 1)", () => {
  it("latestConversationPermissionMode finds the last valid permission_mode entry", () => {
    const entries: ConversationEntry[] = [
      { id: "e1", conversation_id: "c1", seq: 1, kind: "message", created_at: "2026-12-01T00:00:00Z", data: { role: "user", content: "hi" } },
      { id: "e2", conversation_id: "c1", seq: 2, kind: "permission_mode", created_at: "2026-12-01T00:00:01Z", data: { mode: "read_only" } },
      { id: "e3", conversation_id: "c1", seq: 3, kind: "permission_mode", created_at: "2026-12-01T00:00:02Z", data: { mode: "invalid_mode" } },
      { id: "e4", conversation_id: "c1", seq: 4, kind: "message", created_at: "2026-12-01T00:00:03Z", data: { role: "assistant", content: "ok" } },
    ];
    expect(latestConversationPermissionMode([])).toBeNull();
    expect(latestConversationPermissionMode([entries[0]])).toBeNull();
    expect(latestConversationPermissionMode(entries)).toBe("read_only");
    expect(
      latestConversationPermissionMode([
        ...entries,
        { id: "e5", conversation_id: "c1", seq: 5, kind: "permission_mode", created_at: "2026-12-01T00:00:04Z", data: { mode: "full" } },
      ]),
    ).toBe("full");
  });

  it("defaults agent_default_permission_mode to edit, normalizes invalid stored values, and validates updates with 400", async () => {
    expect(normalizeConfig(null).agent_default_permission_mode).toBe("edit");
    expect(normalizeConfig({ agent_default_permission_mode: "bogus" as unknown as "edit" }).agent_default_permission_mode).toBe("edit");
    expect(() => applyConfigUpdate(normalizeConfig(null), { agent_default_permission_mode: "admin" })).toThrow(/read_only \/ edit \/ full/);

    const configPath = join(mkdtempSync(join(tmpdir(), "offeru-p5-cfg-")), "config.json");
    const fileRuntime = new ConfigRuntime(nodeConfigFile(configPath), globalThis.fetch);
    const seam = openSeam({
      config: fileRuntime,
      turns: [{ text: "first" }, { text: "second" }],
    });

    const initialCfg = await seam.call("GET", "/api/config/");
    expect(initialCfg.status).toBe(200);
    expect(initialCfg.body.agent_default_permission_mode).toBe("edit");

    for (const bad of ["admin", "", null, 123]) {
      const rejected = await seam.call("PUT", "/api/config/", { agent_default_permission_mode: bad });
      expect(rejected.status).toBe(400);
    }

    const updated = await seam.call("PUT", "/api/config/", { agent_default_permission_mode: "full" });
    expect(updated.status).toBe(200);
    expect(updated.body.config.agent_default_permission_mode).toBe("full");

    // Survives reload from disk ConfigStore
    const reloaded = new ConfigRuntime(nodeConfigFile(configPath), globalThis.fetch);
    expect((await reloaded.get()).agent_default_permission_mode).toBe("full");

    // Updating global default does not alter an already existing conversation
    const firstTurn = await seam.call("POST", "/api/agent/runtime/runs", { message: "新建默认 full 对话" });
    expect(firstTurn.status).toBe(200);
    expect(firstTurn.body.run.llm_runtime.permission_mode).toBe("full");
    const convId = firstTurn.body.conversation_id as string;

    const downgrade = await seam.call("PUT", "/api/config/", { agent_default_permission_mode: "read_only" });
    expect(downgrade.status).toBe(200);

    const secondTurn = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "继续原有对话",
      conversation_id: convId,
    });
    expect(secondTurn.status).toBe(200);
    expect(secondTurn.body.run.llm_runtime.permission_mode).toBe("full");
  });
});

describe("Part 5 new conversation inheritance & initial_permission_mode (AC 2)", () => {
  it("prioritizes initial_permission_mode > read_only sandbox > global default > edit, and persists for subsequent turns", async () => {
    const { runtime, readSaved } = memoryConfigRuntime({ agent_default_permission_mode: "full" });
    const seam = openSeam({
      config: runtime,
      turns: [
        { text: "继承全局 full" },
        { text: "即使携带 initial_permission_mode 也忽略" },
        { text: "显式 read_only 优先于全局 full" },
        { text: "兼容 sandbox=read_only" },
        { text: "sandbox=workspace_write 走全局 full" },
      ],
    });

    expect(readSaved()?.agent_default_permission_mode).toBe("full");

    // 1) Brand-new conversation without initial_permission_mode inherits global "full" (must NOT be misclassified as legacy!)
    const inherited = await seam.call("POST", "/api/agent/runtime/runs", { message: "新对话不传档位" });
    expect(inherited.status).toBe(200);
    expect(inherited.body.run.llm_runtime).toMatchObject({ permission_mode: "full", sandbox: "workspace_write" });
    const convFull = inherited.body.conversation_id as string;

    const entriesFull = await seam.agentRuns.listConversationEntries(convFull);
    expect(entriesFull.some((e) => e.kind === "permission_mode" && e.data.mode === "full")).toBe(true);

    // Subsequent turn on existing conversation ignores initial_permission_mode & sandbox
    const ignored = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "再次发言试图改档",
      conversation_id: convFull,
      initial_permission_mode: "read_only",
      sandbox: "read_only",
    });
    expect(ignored.status).toBe(200);
    expect(ignored.body.run.llm_runtime).toMatchObject({ permission_mode: "full", sandbox: "workspace_write" });

    // 2) Brand-new conversation with explicit initial_permission_mode overrides global "full"
    const explicit = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "只读探索",
      initial_permission_mode: "read_only",
    });
    expect(explicit.status).toBe(200);
    expect(explicit.body.run.llm_runtime).toMatchObject({ permission_mode: "read_only", sandbox: "read_only" });
    expect(seam.seen[2].tools.map((t) => t.name)).not.toContain("save");

    const modeGet = await seam.call("GET", `/api/agent/conversations/${explicit.body.conversation_id}/permission-mode`);
    expect(modeGet.status).toBe(200);
    expect(modeGet.body).toEqual({
      conversation_id: explicit.body.conversation_id,
      permission_mode: "read_only",
      persisted: true,
    });

    // 3) Legacy sandbox=read_only compatibility when initial_permission_mode is absent
    const legacyRo = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "兼容只读",
      sandbox: "read_only",
    });
    expect(legacyRo.status).toBe(200);
    expect(legacyRo.body.run.llm_runtime).toMatchObject({ permission_mode: "read_only", sandbox: "read_only" });

    // 4) Pre-created empty conversation with sandbox=workspace_write inherits global "full"
    await seam.agentRuns.putConversation({
      id: "conv_empty_new",
      title: "空对话",
      created_at: "2026-12-01T00:00:00+00:00",
      updated_at: "2026-12-01T00:00:00+00:00",
      messages: [],
    });
    const emptyRes = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "空对话首条消息",
      conversation_id: "conv_empty_new",
      sandbox: "workspace_write",
    });
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body.run.llm_runtime).toMatchObject({ permission_mode: "full", sandbox: "workspace_write" });
  });
});

describe("Part 5 legacy conversation migration without silent escalation (AC 3)", () => {
  it("locks legacy conversations (messages or entries without permission_mode) to edit even when global and request say full", async () => {
    const { runtime } = memoryConfigRuntime({ agent_default_permission_mode: "full" });
    const seam = openSeam({
      config: runtime,
      turns: [{ text: "老对话1已迁回edit" }, { text: "老对话2已迁回edit" }],
    });

    // Case A: legacy conversation with plain messages only
    await seam.agentRuns.putConversation({
      id: "conv_legacy_plain",
      title: "老对话A",
      created_at: "2026-11-01T00:00:00+00:00",
      updated_at: "2026-11-01T00:00:00+00:00",
      messages: [
        { role: "user", content: "以前聊过" },
        { role: "assistant", content: "是的" },
      ],
    });

    const beforeA = await seam.call("GET", "/api/agent/conversations/conv_legacy_plain/permission-mode");
    expect(beforeA.status).toBe(200);
    expect(beforeA.body).toEqual({
      conversation_id: "conv_legacy_plain",
      permission_mode: "edit",
      persisted: false,
    });

    const turnA = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "继续聊",
      conversation_id: "conv_legacy_plain",
      initial_permission_mode: "full",
    });
    expect(turnA.status).toBe(200);
    expect(turnA.body.run.llm_runtime).toMatchObject({ permission_mode: "edit", sandbox: "workspace_write" });
    // System prompt is edit mode (mentions confirmation card), NOT full mode
    expect(String(seam.seen[0].messages[0].content)).toContain("确认卡");
    expect(String(seam.seen[0].messages[0].content)).not.toContain("完全权限");

    const entriesA = await seam.agentRuns.listConversationEntries("conv_legacy_plain");
    const migratedA = entriesA.find((e) => e.kind === "permission_mode");
    expect(migratedA).toBeDefined();
    expect(migratedA?.data).toMatchObject({ mode: "edit", source: "legacy_migration" });

    const afterA = await seam.call("GET", "/api/agent/conversations/conv_legacy_plain/permission-mode");
    expect(afterA.status).toBe(200);
    expect(afterA.body).toEqual({
      conversation_id: "conv_legacy_plain",
      permission_mode: "edit",
      persisted: true,
    });

    // Case B: legacy conversation with message entry in agent_conversation_entries but no permission_mode entry
    await seam.agentRuns.putConversation({
      id: "conv_legacy_entries",
      title: "老对话B",
      created_at: "2026-11-01T00:00:00+00:00",
      updated_at: "2026-11-01T00:00:00+00:00",
      messages: [],
    });
    await seam.agentRuns.appendConversationEntry("conv_legacy_entries", {
      kind: "message",
      data: { role: "user", content: "历史条目" },
    });

    const streamB = await seam.stream("POST", "/api/agent/runtime/runs/stream", {
      message: "流式续聊老对话",
      conversation_id: "conv_legacy_entries",
      initial_permission_mode: "full",
    });
    expect(streamB.status).toBe(200);
    const msgEvent = streamB.events.at(-1);
    expect(msgEvent?.event).toBe("message");
    expect(msgEvent?.data.response.run.llm_runtime).toMatchObject({ permission_mode: "edit", sandbox: "workspace_write" });
    const entriesB = await seam.agentRuns.listConversationEntries("conv_legacy_entries");
    expect(entriesB.some((e) => e.kind === "permission_mode" && e.data.mode === "edit" && e.data.source === "legacy_migration")).toBe(true);
  });
});

describe("Part 5 conversation permission-mode HTTP routes & mid-run switch (AC 4)", () => {
  it("validates 400/404 on conversation permission-mode endpoints and applies a mid-run upgrade to the same run's continuation", async () => {
    const sampleGate = createGate();
    const { runtime } = memoryConfigRuntime({ agent_default_permission_mode: "edit" });
    const seam = openSeam({
      config: runtime,
      turns: [
        {
          gate: sampleGate,
          calls: [{ name: "request_user_input", args: { question: "先确认方向？", options: [{ option_id: "a", label: "A" }] } }],
        },
        {
          calls: [{ name: "save", args: { type: "memory", data: { kind: "note", title: "升级后续跑写入", body: "saved" } } }],
        },
        { text: "同 Run Ask 续跑已按 full 执行。" },
        {
          calls: [{ name: "save", args: { type: "memory", data: { kind: "note", title: "新 Run 已切 full", body: "saved" } } }],
        },
        { text: "新 Run 已按 full 执行完成。" },
      ],
    });

    // 404 for unknown conversation; 400 for invalid mode
    expect((await seam.call("GET", "/api/agent/conversations/conv_missing/permission-mode")).status).toBe(404);
    expect((await seam.call("PUT", "/api/agent/conversations/conv_missing/permission-mode", { permission_mode: "full" })).status).toBe(404);

    await seam.agentRuns.putConversation({
      id: "conv_switch",
      title: "切档测试",
      created_at: "2026-12-01T00:00:00+00:00",
      updated_at: "2026-12-01T00:00:00+00:00",
      messages: [],
    });
    expect((await seam.call("PUT", "/api/agent/conversations/conv_switch/permission-mode", { permission_mode: "yolo" })).status).toBe(400);
    expect((await seam.call("PUT", "/api/agent/conversations/conv_switch/permission-mode", {})).status).toBe(400);

    // Start Run 1 in read_only, block at LLM gate
    const run1Promise = seam.call("POST", "/api/agent/runtime/runs", {
      message: "先只读查一下",
      conversation_id: "conv_switch",
      initial_permission_mode: "read_only",
    });
    await sampleGate.waitEntered();

    // Switch conversation permission mode to "full" mid-run (accepts `mode` or `permission_mode`)
    const switched = await seam.call("PUT", "/api/agent/conversations/conv_switch/permission-mode", {
      mode: "full",
    });
    expect(switched.status).toBe(200);
    expect(switched.body).toEqual({
      ok: true,
      conversation_id: "conv_switch",
      permission_mode: "full",
      persisted: true,
    });

    const entriesAfterSwitch = await seam.agentRuns.listConversationEntries("conv_switch");
    expect(entriesAfterSwitch.at(-1)).toMatchObject({
      kind: "permission_mode",
      data: { mode: "full", source: "user_switch" },
    });

    sampleGate.open();
    const run1Ask = await run1Promise;
    expect(run1Ask.status).toBe(200);
    // The run records the mode it ended in (the user's switch), not the one it started with.
    expect(run1Ask.body.run.llm_runtime.permission_mode).toBe("full");
    const runId = run1Ask.body.run.id as string;
    const requestId = run1Ask.body.input_request.request_id as string;

    // Answering Ask continues Run 1 with its context, now under the user's explicit "full".
    const continued = await seam.call("POST", `/api/agent/runtime/runs/${runId}/input-requests/${requestId}/answer`, {
      answer_id: "ans_upgraded",
      selected_option_ids: ["a"],
    });
    expect(continued.status).toBe(200);
    expect(continued.body.continuation).toMatchObject({
      ok: true,
      assistant_message: "同 Run Ask 续跑已按 full 执行。",
    });
    expect(continued.body.continuation.run.id).toBe(runId);
    expect(continued.body.continuation.run.llm_runtime.permission_mode).toBe("full");
    expect(seam.seen[1].tools.map((t) => t.name)).toContain("save");
    expect(String(seam.seen[1].messages.at(-1)?.content)).toContain("先确认方向？");
    expect(await seam.store.all("memory")).toHaveLength(1);

    // Next new Run in the same conversation picks up "full"
    const run2 = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "现在可以写入了",
      conversation_id: "conv_switch",
    });
    expect(run2.status).toBe(200);
    expect(run2.body).toMatchObject({ ok: true, assistant_message: "新 Run 已按 full 执行完成。" });
    expect(run2.body.run.llm_runtime.permission_mode).toBe("full");
    expect(seam.seen[3].tools.map((t) => t.name)).toContain("save");
    expect(await seam.store.all("memory")).toHaveLength(2);
  });

  it("lets explicit PUT permission-mode override legacy migration and applies it when an interrupted run resumes", async () => {
    const seam = openSeam({
      turns: [
        { text: "老对话经显式切档后按 full 运行" },
        { text: "中断恢复按用户切到的 full 继续" },
      ],
    });

    // 1) Legacy conversation explicitly switched via PUT before next turn -> honors explicit user_switch ("full")
    await seam.agentRuns.putConversation({
      id: "conv_legacy_switched",
      title: "显式切档老对话",
      created_at: "2026-11-01T00:00:00+00:00",
      updated_at: "2026-11-01T00:00:00+00:00",
      messages: [{ role: "user", content: "旧消息" }],
    });
    const setRes = await seam.call("PUT", "/api/agent/conversations/conv_legacy_switched/permission-mode", {
      permission_mode: "full",
    });
    expect(setRes.status).toBe(200);

    const legacySwitchedTurn = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "按新切档跑",
      conversation_id: "conv_legacy_switched",
    });
    expect(legacySwitchedTurn.status).toBe(200);
    expect(legacySwitchedTurn.body.run.llm_runtime.permission_mode).toBe("full");

    // 2) Interrupted run resumed via /resume follows the user's explicit switch made while it was interrupted
    await seam.agentRuns.putConversation({
      id: "conv_resume_frozen",
      title: "中断恢复保持原档",
      created_at: "2026-11-01T00:00:00+00:00",
      updated_at: "2026-11-01T00:00:00+00:00",
      messages: [{ role: "user", content: "先跑一半" }],
    });
    await seam.agentRuns.appendConversationEntry("conv_resume_frozen", {
      kind: "permission_mode",
      data: { mode: "read_only", source: "initial" },
    });
    const interruptedRun = await seam.agentRuns.putRun({
      schema_version: "offeru.agent_runs.v2",
      id: "run_aaaaaaaaaaaaaaaa",
      task_id: "task_1111111111111111",
      conversation_id: "conv_resume_frozen",
      goal: "先跑一半",
      mode: "core",
      skill_id: "offeru",
      skill_version: "core",
      skill_snapshot: {},
      status: "interrupted",
      exit_criteria: [],
      steps: [],
      llm_runtime: { runtime: "ts_agent", permission_mode: "read_only", sandbox: "read_only" },
      recovery_cursor: {},
      final_result: {},
      failure_reason: "",
      event_sequence: 0,
      created_at: "2026-11-01T00:00:00+00:00",
      updated_at: "2026-11-01T00:00:00+00:00",
    });
    void interruptedRun;
    await seam.agentRuns.putSession("run_aaaaaaaaaaaaaaaa", [{ role: "user", content: "先跑一半" }]);

    // Switch conversation permission mode to "full" before resuming the interrupted run
    await seam.call("PUT", "/api/agent/conversations/conv_resume_frozen/permission-mode", {
      permission_mode: "full",
    });

    const resumed = await seam.call("POST", "/api/agent/runtime/runs/run_aaaaaaaaaaaaaaaa/resume");
    expect(resumed.status).toBe(200);
    expect(resumed.body.run.llm_runtime).toMatchObject({ permission_mode: "full", sandbox: "workspace_write" });
    expect(seam.seen[1].tools.map((t) => t.name)).toContain("save");
  });
});
