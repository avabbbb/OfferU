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

    // 3) full mode (inherited from persisted global default without initial_permission_mode): deletes directly without card
    boot2.llm.pushTurns(
      { calls: [{ id: "fu_del", name: "delete", args: { type: "memory", id: memFull.body.record.id } }] },
      { text: "完全权限已直接删除。" },
    );
    const fullRes = await httpJson(boot2.instance.baseUrl, "POST", "/api/agent/runtime/runs", {
      message: "继承全局 full 删除",
    });
    expect(fullRes.status).toBe(200);
    expect(fullRes.body.run.llm_runtime).toMatchObject({ permission_mode: "full", sandbox: "workspace_write" });
    expect(fullRes.body.input_request).toBeNull();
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

  it("Case 2: executes mixed allow/deny approval batch and keeps edit frozen during /answer and direct-message redirect after mid-card PUT full (P2-022)", async () => {
    const { dbFile, configFile } = createIsolatedWorkspace();
    const { instance, llm } = await startCompanion({ dbFile, configFile });

    const jobRes = await httpJson(instance.baseUrl, "POST", "/api/tools/save", {
      type: "job",
      data: { company: "字节跳动", title: "后端开发", status: "applied" },
    });
    const docRes = await httpJson(instance.baseUrl, "POST", "/api/tools/save", {
      type: "doc",
      data: { kind: "note", title: "保留文档", body: "不要删" },
    });
    const jobId = jobRes.body.record.id as number;
    const docId = docRes.body.record.id as number;

    // Turn 1: high-risk allow + high-risk deny
    // Turn 2 (/answer continuation): calls delete(doc) again -> must STILL trigger approval card because run is frozen at "edit"!
    // Turn 3 (direct message while card 2 pending): calls delete(doc) again -> STILL same run & frozen "edit", pops card 3!
    // Turn 4 (next brand new run): inherits switched "full", executes delete(doc) directly without card!
    llm.pushTurns(
      {
        calls: [
          { id: "c_allow_job", name: "save", args: { type: "job", id: jobId, data: { status: "interview" } } },
          { id: "c_deny_doc", name: "delete", args: { type: "doc", id: docId } },
        ],
      },
      { calls: [{ id: "c_cont_del", name: "delete", args: { type: "doc", id: docId } }] },
      { calls: [{ id: "c_redirect_del", name: "delete", args: { type: "doc", id: docId } }] },
      { calls: [{ id: "c_next_run_del", name: "delete", args: { type: "doc", id: docId } }] },
      { text: "新 Run 已按完全权限直接删除文档。" },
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

    // P2-022: Switch conversation permission mode to "full" while approval card is pending
    const switchRes = await httpJson(instance.baseUrl, "PUT", `/api/agent/conversations/${convId}/permission-mode`, {
      permission_mode: "full",
    });
    expect(switchRes.status).toBe(200);
    expect(switchRes.body).toMatchObject({ ok: true, permission_mode: "full", persisted: true });

    // A) Answer card 1 (allow job status change + deny doc deletion); continuation must stay frozen at "edit"
    const answerRes = await httpJson(instance.baseUrl, "POST", `/api/agent/runtime/runs/${runId}/input-requests/${req1Id}/answer`, {
      answer_id: "ans_e2e_mixed",
      decisions: { c_allow_job: "allow", c_deny_doc: "deny" },
    });
    expect(answerRes.status).toBe(200);
    expect(answerRes.body.ok).toBe(true);
    expect((await instance.store.get("job", jobId))?.status).toBe("interview");
    expect(await instance.store.get("doc", docId)).not.toBeNull();

    const card2 = answerRes.body.continuation.input_request;
    expect(answerRes.body.continuation.run.llm_runtime.permission_mode).toBe("edit");
    expect(card2).toMatchObject({
      kind: "approval",
      approval: [expect.objectContaining({ tool_call_id: "c_cont_del", tool: "delete" })],
    });

    // B) While card 2 is pending, send direct message over SSE -> redirects on same run, STILL frozen at "edit"
    const sseDirect = await httpSse(instance.baseUrl, "/api/agent/runtime/runs/stream", {
      message: "先再试试直接操作",
      conversation_id: convId,
    });
    expect(sseDirect.status).toBe(200);
    const msgFrame = sseDirect.events.find((e) => e.event === "message");
    expect(msgFrame?.data.response.run.id).toBe(runId);
    expect(msgFrame?.data.response.run.llm_runtime.permission_mode).toBe("edit");
    expect(msgFrame?.data.response.input_request).toMatchObject({
      kind: "approval",
      approval: [expect.objectContaining({ tool_call_id: "c_redirect_del", tool: "delete" })],
    });
    expect(await instance.store.get("doc", docId)).not.toBeNull();

    // Abort card 3 cleanly by conversationId so next run can start
    const abortRes = await httpJson(instance.baseUrl, "POST", `/api/agent/runtime/conversations/${convId}/abort`);
    expect(abortRes.status).toBe(200);
    expect(abortRes.body).toMatchObject({ ok: true, aborted: true, expired_input_requests: 1 });

    // Next brand new run picks up switched "full" mode and deletes without approval card
    const nextRun = await httpJson(instance.baseUrl, "POST", "/api/agent/runtime/runs", {
      message: "现在请删除文档",
      conversation_id: convId,
    });
    expect(nextRun.status).toBe(200);
    expect(nextRun.body.run.id).not.toBe(runId);
    expect(nextRun.body.run.llm_runtime.permission_mode).toBe("full");
    expect(nextRun.body.input_request).toBeNull();
    expect(nextRun.body.assistant_message).toBe("新 Run 已按完全权限直接删除文档。");
    expect(await instance.store.get("doc", docId)).toBeNull();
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
          handlers: { read_file: crashTool.handler },
        },
      },
    });

    const jobRes = await httpJson(boot1.instance.baseUrl, "POST", "/api/tools/save", {
      type: "job",
      data: { company: "小红书", title: "前端", status: "applied" },
    });
    const jobId = jobRes.body.record.id as number;

    // 1) Start crash conversation and reach approval card
    boot1.llm.pushTurns({
      calls: [
        { id: "call_disk_ok", name: "save", args: { type: "job", id: jobId, data: { status: "interview" } } },
        { id: "call_disk_lost", name: "read_file", args: { path: "crash.txt" } },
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

    expect((await boot1.instance.store.get("job", jobId))?.status).toBe("interview");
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
      (c) => c.type === "job" && c.record_id === jobId && c.op === `${runId}:call_disk_ok`,
    );
    expect(jobChanges).toHaveLength(1);
    expect((await boot2.instance.store.get("job", jobId))?.status).toBe("interview");
  });
});
