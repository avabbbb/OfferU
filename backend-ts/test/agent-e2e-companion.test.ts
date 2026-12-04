// Cross-runtime real Companion E2E tests over Node HTTP/TCP + on-disk SQLite.
// Exercises createAppServer() listening on 127.0.0.1:0 with isolated temp OFFERU_DATA_DIR,
// real fetch() requests, SSE streams, three-tier permission persistence, P2-022 regressions,
// approval batch execution, and crash recovery reconciliation across server/store restarts.

import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { AppDeps } from "../src/app";
import { SqliteAgentRunStore } from "../src/agent-store";
import { nodeConfigFile } from "../src/routes/companion/config-file";
import { ConfigRuntime } from "../src/routes/config";
import { createAppServer } from "../src/server";
import { SqliteCoreStore } from "../src/store";
import {
  createBlockingToolHandler,
  createGate,
  createScriptedLlm,
  parseSse,
  type ScriptedTurn,
} from "./helpers/agent-seam";

interface CompanionInstance {
  baseUrl: string;
  dbFile: string;
  configFile: string;
  store: SqliteCoreStore;
  server: Server;
  close: () => Promise<void>;
}

const activeInstances = new Set<CompanionInstance>();
const tempDirs: string[] = [];
const originalEnv = {
  OFFERU_DATA_DIR: process.env.OFFERU_DATA_DIR,
  OFFERU_DB_PATH: process.env.OFFERU_DB_PATH,
};

function restoreEnv(): void {
  if (originalEnv.OFFERU_DATA_DIR === undefined) delete process.env.OFFERU_DATA_DIR;
  else process.env.OFFERU_DATA_DIR = originalEnv.OFFERU_DATA_DIR;

  if (originalEnv.OFFERU_DB_PATH === undefined) delete process.env.OFFERU_DB_PATH;
  else process.env.OFFERU_DB_PATH = originalEnv.OFFERU_DB_PATH;
}

function createIsolatedWorkspace(): { tmpDir: string; dbFile: string; configFile: string } {
  const tmpDir = mkdtempSync(join(tmpdir(), "offeru-e2e-companion-"));
  tempDirs.push(tmpDir);
  const dbFile = join(tmpDir, "offeru.db");
  const configFile = join(tmpDir, "config.json");
  process.env.OFFERU_DATA_DIR = tmpDir;
  process.env.OFFERU_DB_PATH = dbFile;
  return { tmpDir, dbFile, configFile };
}

async function startCompanion(options: {
  dbFile: string;
  configFile: string;
  turns?: ScriptedTurn[];
  extraDeps?: Partial<AppDeps>;
}): Promise<{ instance: CompanionInstance; llm: ReturnType<typeof createScriptedLlm> }> {
  const llm = createScriptedLlm(options.turns ?? []);
  const store = new SqliteCoreStore(options.dbFile);
  const config = new ConfigRuntime(nodeConfigFile(options.configFile), globalThis.fetch);
  const server = createAppServer(store, {
    config,
    llm: () => llm,
    autonomyScheduler: null,
    superAgent: null,
    renderer: null,
    mail: null,
    bossLogin: null,
    ...options.extraDeps,
  });

  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  let closed = false;
  const instance: CompanionInstance = {
    baseUrl,
    dbFile: options.dbFile,
    configFile: options.configFile,
    store,
    server,
    async close() {
      if (closed) return;
      closed = true;
      activeInstances.delete(instance);
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
  activeInstances.add(instance);
  return { instance, llm };
}

async function httpJson<T = Record<string, any>>(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return {
    status: res.status,
    body: (text ? JSON.parse(text) : {}) as T,
  };
}

async function httpSse(baseUrl: string, path: string, body: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  return { status: res.status, raw, events: parseSse(raw) };
}

afterEach(async () => {
  for (const instance of [...activeInstances]) {
    await instance.close();
  }
  restoreEnv();
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("Companion E2E over real Node TCP + disk SQLite", () => {
  it("Case 1: persists global default config across restart, enforces all 3 modes, and blocks legacy escalation (P2-022)", async () => {
    const { dbFile, configFile } = createIsolatedWorkspace();

    // Pre-create one legacy conversation without any permission_mode entry on disk
    const seedStore = new SqliteCoreStore(dbFile);
    const seedRunStore = new SqliteAgentRunStore(seedStore);
    await seedRunStore.putConversation({
      id: "conv_legacy_e2e",
      title: "历史老对话",
      created_at: "2026-10-01T00:00:00Z",
      updated_at: "2026-10-01T00:00:00Z",
      messages: [
        { role: "user", content: "之前聊过简历" },
        { role: "assistant", content: "好的，我记下了。" },
      ],
    });
    seedStore.close();

    // Boot 1: verify factory default "edit" and update global default to "full"
    const boot1 = await startCompanion({ dbFile, configFile });
    const cfg0 = await httpJson(boot1.instance.baseUrl, "GET", "/api/config/");
    expect(cfg0.status).toBe(200);
    expect(cfg0.body.agent_default_permission_mode).toBe("edit");

    const cfgPut = await httpJson(boot1.instance.baseUrl, "PUT", "/api/config/", {
      agent_default_permission_mode: "full",
    });
    expect(cfgPut.status).toBe(200);
    expect(cfgPut.body.config.agent_default_permission_mode).toBe("full");

    // Seed records for permission checks via real HTTP
    const memRo = await httpJson(boot1.instance.baseUrl, "POST", "/api/tools/save", {
      type: "memory",
      data: { kind: "note", title: "只读保护", body: "keep" },
    });
    const memEdit = await httpJson(boot1.instance.baseUrl, "POST", "/api/tools/save", {
      type: "memory",
      data: { kind: "note", title: "待确认删除", body: "edit-del" },
    });
    const memFull = await httpJson(boot1.instance.baseUrl, "POST", "/api/tools/save", {
      type: "memory",
      data: { kind: "note", title: "全权直接删", body: "full-del" },
    });
    const memLegacy = await httpJson(boot1.instance.baseUrl, "POST", "/api/tools/save", {
      type: "memory",
      data: { kind: "note", title: "老对话受保护记忆", body: "legacy-keep" },
    });
    expect(memRo.status).toBe(200);
    expect(memEdit.status).toBe(200);
    expect(memFull.status).toBe(200);
    expect(memLegacy.status).toBe(200);

    await boot1.instance.close();

    // Boot 2: verify persisted config survived disk restart and exercise all 3 modes + P2-022
    const boot2 = await startCompanion({ dbFile, configFile });
    const cfgAfterRestart = await httpJson(boot2.instance.baseUrl, "GET", "/api/config/");
    expect(cfgAfterRestart.status).toBe(200);
    expect(cfgAfterRestart.body.agent_default_permission_mode).toBe("full");

    // 1) read_only mode: filters write tools from model & intercepts forged write call
    boot2.llm.pushTurns(
      { calls: [{ id: "ro_save", name: "save", args: { type: "memory", data: { kind: "note", title: "不应写入", body: "x" } } }] },
      { text: "只读档已拦截写入。" },
    );
    const roRes = await httpJson(boot2.instance.baseUrl, "POST", "/api/agent/runtime/runs", {
      message: "只读测试",
      initial_permission_mode: "read_only",
    });
    expect(roRes.status).toBe(200);
    expect(roRes.body.run.llm_runtime).toMatchObject({ permission_mode: "read_only", sandbox: "read_only" });
    expect(boot2.llm.seen[0].tools.map((t) => t.name)).not.toContain("save");
    const roToolMsg = JSON.parse(String(boot2.llm.seen[1].messages.findLast((m) => m.role === "tool")?.content));
    expect(roToolMsg).toMatchObject({ ok: false, error: { code: "read_only" } });

    // 2) edit mode: ordinary save succeeds immediately, delete pops approval card
    boot2.llm.pushTurns(
      {
        calls: [
          { id: "ed_save", name: "save", args: { type: "memory", data: { kind: "note", title: "普通新建", body: "ok" } } },
          { id: "ed_del", name: "delete", args: { type: "memory", id: memEdit.body.record.id } },
        ],
      },
    );
    const editRes = await httpJson(boot2.instance.baseUrl, "POST", "/api/agent/runtime/runs", {
      message: "可修改测试",
      initial_permission_mode: "edit",
    });
    expect(editRes.status).toBe(200);
    expect(editRes.body.run.llm_runtime).toMatchObject({ permission_mode: "edit", sandbox: "workspace_write" });
    expect(editRes.body.input_request).toMatchObject({ kind: "approval" });
    expect((await boot2.instance.store.all("memory")).some((m) => m.title === "普通新建")).toBe(true);
    expect(await boot2.instance.store.get("memory", memEdit.body.record.id)).not.toBeNull();

    // 3) full mode (inherited from persisted global default without initial_permission_mode): a delete still asks once
    boot2.llm.pushTurns(
      { calls: [{ id: "fu_del", name: "delete", args: { type: "memory", id: memFull.body.record.id } }] },
      { text: "完全权限下确认后已删除。" },
    );
    const fullRes = await httpJson(boot2.instance.baseUrl, "POST", "/api/agent/runtime/runs", {
      message: "继承全局 full 删除",
    });
    expect(fullRes.status).toBe(200);
    expect(fullRes.body.run.llm_runtime).toMatchObject({ permission_mode: "full", sandbox: "workspace_write" });
    expect(fullRes.body.input_request).toMatchObject({ kind: "approval", approval: [expect.objectContaining({ tool_call_id: "fu_del" })] });
    expect(await boot2.instance.store.get("memory", memFull.body.record.id)).not.toBeNull();
    const fullAllow = await httpJson(boot2.instance.baseUrl, "POST", `/api/agent/runtime/runs/${fullRes.body.run.id}/input-requests/${fullRes.body.input_request.request_id}/answer`, {
      answer_id: "ans_full_del",
      decisions: { fu_del: "allow" },
    });
    expect(fullAllow.body.continuation.assistant_message).toBe("完全权限下确认后已删除。");
    expect(await boot2.instance.store.get("memory", memFull.body.record.id)).toBeNull();

    // 4) P2-022 combined regression: legacy conversation without permission_mode entry + global "full" + request "full"
    //    must lock to "edit" and emit approval card on high-risk delete!
    const seenOffset = boot2.llm.seen.length;
    boot2.llm.pushTurns({
      calls: [{ id: "leg_del", name: "delete", args: { type: "memory", id: memLegacy.body.record.id } }],
    });
    const legacyRes = await httpJson(boot2.instance.baseUrl, "POST", "/api/agent/runtime/runs", {
      message: "帮我删掉老记忆",
      conversation_id: "conv_legacy_e2e",
      initial_permission_mode: "full",
    });
    expect(legacyRes.status).toBe(200);
    expect(legacyRes.body.run.llm_runtime).toMatchObject({ permission_mode: "edit", sandbox: "workspace_write" });
    expect(legacyRes.body.input_request).toMatchObject({
      kind: "approval",
      approval: [expect.objectContaining({ tool_call_id: "leg_del", tool: "delete" })],
    });
    expect(await boot2.instance.store.get("memory", memLegacy.body.record.id)).not.toBeNull();
    expect(String(boot2.llm.seen[seenOffset].messages[0].content)).toContain("确认卡");
    expect(String(boot2.llm.seen[seenOffset].messages[0].content)).not.toContain("完全权限");

    const legacyPerm = await httpJson(boot2.instance.baseUrl, "GET", "/api/agent/conversations/conv_legacy_e2e/permission-mode");
    expect(legacyPerm.status).toBe(200);
    expect(legacyPerm.body).toEqual({
      conversation_id: "conv_legacy_e2e",
      permission_mode: "edit",
      persisted: true,
    });
  });

  it("Case 2: mixed allow/deny batch after a mid-card PUT full continues under full; a direct message after PUT read_only redirects the same run read-only", async () => {
    const { dbFile, configFile } = createIsolatedWorkspace();
    const { instance, llm } = await startCompanion({ dbFile, configFile });

    const jobRes = await httpJson(instance.baseUrl, "POST", "/api/tools/save", {
      type: "doc",
      data: { kind: "resume", title: "字节跳动 主简历", body: "原版" }, // 默认模式仍弹卡的写入：覆盖主简历（权限原则 2026-12-04）
    });
    const docRes = await httpJson(instance.baseUrl, "POST", "/api/tools/save", {
      type: "doc",
      data: { kind: "note", title: "保留文档", body: "不要删" },
    });
    const keepRes = await httpJson(instance.baseUrl, "POST", "/api/tools/save", {
      type: "doc",
      data: { kind: "note", title: "只读时不能删", body: "留着" },
    });
    const jobId = jobRes.body.record.id as number;
    const docId = docRes.body.record.id as number;
    const keepId = keepRes.body.record.id as number;

    // Turn 1: high-risk allow + high-risk deny (card 1)
    // Turn 2 (/answer continuation, user switched to full while card 1 waited): the model re-issues the denied delete,
    // and full still asks once before deleting
    llm.pushTurns(
      {
        calls: [
          { id: "c_allow_job", name: "save", args: { type: "doc", id: jobId, data: { body: "新版主简历" } } },
          { id: "c_deny_doc", name: "delete", args: { type: "doc", id: docId } },
        ],
      },
      { calls: [{ id: "c_cont_del", name: "delete", args: { type: "doc", id: docId } }] },
      { text: "确认后已删除文档。" },
    );

    const startRes = await httpJson(instance.baseUrl, "POST", "/api/agent/runtime/runs", {
      message: "把岗位改成面试并删掉文档",
      initial_permission_mode: "edit",
    });
    expect(startRes.status).toBe(200);
    const runId = startRes.body.run.id as string;
    const convId = startRes.body.conversation_id as string;
    const req1Id = startRes.body.input_request.request_id as string;
    expect(startRes.body.input_request.kind).toBe("approval");

    const switchRes = await httpJson(instance.baseUrl, "PUT", `/api/agent/conversations/${convId}/permission-mode`, {
      permission_mode: "full",
    });
    expect(switchRes.status).toBe(200);
    expect(switchRes.body).toMatchObject({ ok: true, permission_mode: "full", persisted: true });
    // The switch runs nothing on its own: card 1 still decides.
    expect(String((await instance.store.get("doc", jobId))?.body)).not.toContain("新版主简历");

    const answerRes = await httpJson(instance.baseUrl, "POST", `/api/agent/runtime/runs/${runId}/input-requests/${req1Id}/answer`, {
      answer_id: "ans_e2e_mixed",
      decisions: { c_allow_job: "allow", c_deny_doc: "deny" },
    });
    expect(answerRes.status).toBe(200);
    expect(answerRes.body.ok).toBe(true);
    expect(String((await instance.store.get("doc", jobId))?.body)).toContain("新版主简历");
    const batchLine = String(llm.seen[1].messages.at(-1)?.content).split("\n").find((line) => line.startsWith("{"));
    expect(JSON.parse(batchLine!).batch_results.map((r: { tool_call_id: string; status: string }) => [r.tool_call_id, r.status])).toEqual([
      ["c_allow_job", "executed"],
      ["c_deny_doc", "denied"],
    ]);
    expect(answerRes.body.continuation.run.llm_runtime.permission_mode).toBe("full");
    expect(answerRes.body.continuation.input_request).toMatchObject({ kind: "approval", approval: [expect.objectContaining({ tool_call_id: "c_cont_del" })] });
    expect(await instance.store.get("doc", docId)).not.toBeNull();
    const delAllow = await httpJson(instance.baseUrl, "POST", `/api/agent/runtime/runs/${runId}/input-requests/${answerRes.body.continuation.input_request.request_id}/answer`, {
      answer_id: "ans_e2e_full_del",
      decisions: { c_cont_del: "allow" },
    });
    expect(delAllow.body.continuation.assistant_message).toBe("确认后已删除文档。");
    expect(await instance.store.get("doc", docId)).toBeNull();

    // Card 2 in edit, then the user drops to read_only and types a message while the card waits:
    // same run continues, read-only, and its delete is refused.
    await httpJson(instance.baseUrl, "PUT", `/api/agent/conversations/${convId}/permission-mode`, { permission_mode: "edit" });
    llm.pushTurns(
      { calls: [{ id: "c_card2_del", name: "delete", args: { type: "doc", id: keepId } }] },
      { calls: [{ id: "c_redirect_del", name: "delete", args: { type: "doc", id: keepId } }] },
      { text: "只读下没有删除。" },
    );
    const run2 = await httpJson(instance.baseUrl, "POST", "/api/agent/runtime/runs", {
      message: "把另一份也删了",
      conversation_id: convId,
    });
    expect(run2.body.input_request).toMatchObject({ kind: "approval" });
    await httpJson(instance.baseUrl, "PUT", `/api/agent/conversations/${convId}/permission-mode`, { permission_mode: "read_only" });
    const sseDirect = await httpSse(instance.baseUrl, "/api/agent/runtime/runs/stream", {
      message: "先别删了，换个做法",
      conversation_id: convId,
    });
    expect(sseDirect.status).toBe(200);
    const msgFrame = sseDirect.events.find((e) => e.event === "message");
    expect(msgFrame?.data.response.run.id).toBe(run2.body.run.id);
    expect(msgFrame?.data.response.run.llm_runtime.permission_mode).toBe("read_only");
    expect(msgFrame?.data.response.input_request).toBeNull();
    expect(msgFrame?.data.response.assistant_message).toBe("只读下没有删除。");
    expect(await instance.store.get("doc", keepId)).not.toBeNull();
  });

  it("Case 3: reconciles approval_exec_start crash on disk SQLite restart after recoverInterrupted() without duplicate writes", async () => {
    const { dbFile, configFile } = createIsolatedWorkspace();
    const crashTool = createBlockingToolHandler();
    const inflightGate = createGate();

    const boot1 = await startCompanion({
      dbFile,
      configFile,
      extraDeps: {
        companion: {
          readFile: async () => { throw new Error("unused"); },
          // A write held behind the card (a read would already have run while the card waited).
          handlers: { add_job: crashTool.handler },
        },
      },
    });

    const jobRes = await httpJson(boot1.instance.baseUrl, "POST", "/api/tools/save", {
      type: "doc",
      data: { kind: "resume", title: "小红书 主简历", body: "原版" }, // 默认模式仍弹卡的写入：覆盖主简历（权限原则 2026-12-04）
    });
    const jobId = jobRes.body.record.id as number;

    // 1) Start crash conversation and reach approval card
    boot1.llm.pushTurns({
      calls: [
        { id: "call_disk_ok", name: "save", args: { type: "doc", id: jobId, data: { body: "新版主简历" } } },
        { id: "call_disk_lost", name: "add_job", args: { text: "小红书 前端 二面岗" } },
      ],
    });
    const first = await httpJson(boot1.instance.baseUrl, "POST", "/api/agent/runtime/runs", {
      message: "改状态并读本地文件",
      initial_permission_mode: "edit",
    });
    expect(first.status).toBe(200);
    const runId = first.body.run.id as string;
    const reqId = first.body.input_request.request_id as string;
    const convId = first.body.conversation_id as string;

    // 2) Also park an in-flight run on another conversation so boot 2's startup recoverInterrupted() is observable via HTTP
    boot1.llm.pushTurns({ gate: inflightGate, text: "unreachable" });
    let inflightRunId = "";
    const inflightPromise = httpJson(boot1.instance.baseUrl, "POST", "/api/agent/runtime/runs", {
      message: "后台正在执行中的任务",
    }).catch(() => undefined);
    await inflightGate.waitEntered();
    const allRunsBeforeCrash = await httpJson<{ runs: Array<{ id: string; goal: string }> }>(
      boot1.instance.baseUrl,
      "GET",
      "/api/agent/runs?limit=10",
    );
    inflightRunId = allRunsBeforeCrash.body.runs.find((r) => r.goal === "后台正在执行中的任务")?.id ?? "";
    expect(inflightRunId).toBeTruthy();

    // 3) Trigger approval batch execution: call_disk_ok commits to offeru.db, then call_disk_lost hangs
    const crashAnswerPromise = httpJson(
      boot1.instance.baseUrl,
      "POST",
      `/api/agent/runtime/runs/${runId}/input-requests/${reqId}/answer`,
      {
        answer_id: "ans_disk_crash",
        decisions: { call_disk_ok: "allow" },
      },
    ).catch(() => undefined);
    await crashTool.gate.waitEntered();

    expect(String((await boot1.instance.store.get("doc", jobId))?.body)).toContain("新版主简历");
    const preRunsStore = new SqliteAgentRunStore(boot1.instance.store);
    const preEntries = await preRunsStore.listConversationEntries(convId);
    expect(
      preEntries
        .filter((e) => e.kind === "approval_exec_start")
        .map((e) => (e.data as { tool_call_id: string }).tool_call_id),
    ).toEqual(["call_disk_ok", "call_disk_lost"]);

    // 4) Simulate abrupt process crash: close TCP server and SQLite handle without letting blocked calls resolve
    await boot1.instance.close();
    await Promise.allSettled([inflightPromise, crashAnswerPromise]);

    // 5) Reopen the exact same offeru.db and boot a fresh createAppServer; wait for startup recoverInterrupted()
    const boot2 = await startCompanion({
      dbFile,
      configFile,
      turns: [{ text: "已对账：小红书岗位变更已保留，未重复执行。" }],
    });

    await expect.poll(async () => {
      const check = await httpJson<{ run: { status: string } }>(
        boot2.instance.baseUrl,
        "GET",
        `/api/agent/runs/${inflightRunId}`,
      );
      return check.body.run.status;
    }, { timeout: 5000, interval: 25 }).toBe("interrupted");

    // 6) Send a new message to the crashed conversation via real HTTP
    const recoveredTurn = await httpJson(boot2.instance.baseUrl, "POST", "/api/agent/runtime/runs", {
      message: "继续",
      conversation_id: convId,
    });
    expect(recoveredTurn.status).toBe(200);
    expect(recoveredTurn.body.assistant_message).toBe("已对账：小红书岗位变更已保留，未重复执行。");

    // Verify model received reconciliation message carrying real change_ids + interrupted marker
    const committedChange = (await boot2.instance.store.changes(20)).find((c) => c.op === `${runId}:call_disk_ok`);
    expect(committedChange).toBeDefined();

    const reconciledUserMsg = boot2.llm.seen[0].messages.find(
      (m) => m.role === "user" && String(m.content).includes("call_disk_ok"),
    );
    expect(reconciledUserMsg).toBeDefined();
    const reconciledText = String(reconciledUserMsg?.content);
    expect(reconciledText).toContain(String(committedChange!.id));
    expect(reconciledText).toContain("call_disk_lost");
    expect(reconciledText).toContain("中断");

    // Verify no duplicate writes happened for call_disk_ok
    const jobChanges = (await boot2.instance.store.changes(50)).filter(
      (c) => c.type === "doc" && c.record_id === jobId && c.op === `${runId}:call_disk_ok`,
    );
    expect(jobChanges).toHaveLength(1);
    expect(String((await boot2.instance.store.get("doc", jobId))?.body)).toContain("新版主简历");
  });
});
