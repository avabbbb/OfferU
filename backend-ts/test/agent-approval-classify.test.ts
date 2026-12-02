import { afterEach, describe, expect, it } from "vitest";
import {
  buildApprovalPreview,
  classifyHighRisk,
  deleteRecord,
  saveRecord,
  slimSchema,
  TOOL_SPECS,
  undoChange,
  validateArgs,
  type CoreContext,
  type CoreStore,
} from "@offeru/core";
import { MemoryCoreStore } from "../../packages/sync/src/memory-store";
import { createApp } from "../src/app";
import { SqliteCoreStore } from "../src/store";
import { callTool } from "../src/tools";

const CTX: CoreContext = {
  actor: "助手",
  now: "2026-12-01T12:00:00",
  today: "2026-12-01",
};

const USER_CTX: CoreContext = {
  actor: "你",
  now: "2026-12-01T12:00:00",
  today: "2026-12-01",
};

let sqliteStores: SqliteCoreStore[] = [];

afterEach(() => {
  while (sqliteStores.length) sqliteStores.pop()?.close();
});

function openSqlite(): SqliteCoreStore {
  const store = new SqliteCoreStore(":memory:");
  sqliteStores.push(store);
  return store;
}

describe("Part 2: classifyHighRisk 规则表", () => {
  it("delete 对所有记录类型（含目标不存在）均判为高风险 delete", async () => {
    const store = openSqlite();
    const profile = (await saveRecord(store, { type: "profile", data: { name: "林沐" } }, USER_CTX)).record;
    const memory = (await saveRecord(store, { type: "memory", data: { kind: "skill", title: "TypeScript" } }, USER_CTX)).record;
    const job = (await saveRecord(store, { type: "job", data: { company: "字节跳动", title: "后端开发" } }, USER_CTX)).record;
    const event = (await saveRecord(store, { type: "event", data: { kind: "interview", title: "字节一面" } }, USER_CTX)).record;
    const mainResume = (await saveRecord(store, { type: "doc", data: { kind: "resume", title: "个人主简历", body: "# 林沐" } }, USER_CTX)).record;
    const jobResume = (await saveRecord(store, { type: "doc", data: { kind: "resume", title: "字节简历", job_id: job.id, body: "# 定制" } }, USER_CTX)).record;
    const note = (await saveRecord(store, { type: "doc", data: { kind: "note", title: "面经", body: "..." } }, USER_CTX)).record;

    for (const record of [profile, memory, job, event, mainResume, jobResume, note]) {
      const res = await classifyHighRisk(store, "delete", { type: record.type, id: record.id });
      expect(res.highRisk, `${record.type} #${record.id}`).toBe(true);
      expect(res.rule).toBe("delete");
      expect(res.target?.id).toBe(record.id);
    }

    const missing = await classifyHighRisk(store, "delete", { type: "job", id: 9999 });
    expect(missing).toEqual({ highRisk: true, rule: "delete", target: null });
  });

  it("save job 仅在传入 id 且 status 发生变更时判为 job_status", async () => {
    const store = openSqlite();
    const job = (await saveRecord(store, {
      type: "job",
      data: { company: "字节跳动", title: "后端开发", status: "applied", url: "https://jobs.bytedance.com/1" },
    }, USER_CTX)).record;

    // 1. 新建 job 带 status → 不确认
    expect(await classifyHighRisk(store, "save", {
      type: "job",
      data: { company: "飞书", title: "产品", status: "applied" },
    })).toEqual({ highRisk: false });

    // 2. 新建 job 命中重复 URL（无 id，且核心逻辑不动 status）→ 不确认
    expect(await classifyHighRisk(store, "save", {
      type: "job",
      data: { url: "https://jobs.bytedance.com/1", status: "rejected", city: "北京" },
    })).toEqual({ highRisk: false });

    // 3. 更新已有 job，改 status → highRisk: true, rule: "job_status"
    const changeStatus = await classifyHighRisk(store, "save", {
      type: "job",
      id: job.id,
      data: { status: "rejected", notes: "收到拒信" },
    });
    expect(changeStatus.highRisk).toBe(true);
    expect(changeStatus.rule).toBe("job_status");
    expect(changeStatus.target?.id).toBe(job.id);

    // 4. 更新已有 job，传入与库内完全相同的 status → 不确认
    const sameStatus = await classifyHighRisk(store, "save", {
      type: "job",
      id: job.id,
      data: { status: "applied" },
    });
    expect(sameStatus.highRisk).toBe(false);

    // 5. 更新已有 job，不带 status（如仅补充 jd/notes/tags）→ 不确认
    const editFields = await classifyHighRisk(store, "save", {
      type: "job",
      id: job.id,
      data: { notes: "补充面试反馈", city: "上海" },
    });
    expect(editFields.highRisk).toBe(false);

    // 6. 更新不存在的 job → 不确认（交由工具正常报 not_found）
    const missingJob = await classifyHighRisk(store, "save", {
      type: "job",
      id: 9999,
      data: { status: "interview" },
    });
    expect(missingJob.highRisk).toBe(false);
  });

  it("save doc 仅在传了 id 且目标是无 job_id 的 resume 时判为 main_resume", async () => {
    const store = openSqlite();
    const job = (await saveRecord(store, { type: "job", data: { company: "美团", title: "Java" } }, USER_CTX)).record;
    const mainResume = (await saveRecord(store, { type: "doc", data: { kind: "resume", title: "个人主简历", body: "# 原文" } }, USER_CTX)).record;
    const jobResume = (await saveRecord(store, { type: "doc", data: { kind: "resume", job_id: job.id, title: "美团定制简历", body: "# 美团" } }, USER_CTX)).record;
    const noteDoc = (await saveRecord(store, { type: "doc", data: { kind: "note", title: "日常笔记", body: "..." } }, USER_CTX)).record;

    // 1. 覆盖主简历 → highRisk: true, rule: "main_resume"
    const hit = await classifyHighRisk(store, "save", {
      type: "doc",
      id: mainResume.id,
      data: { body: "# 新主简历" },
    });
    expect(hit.highRisk).toBe(true);
    expect(hit.rule).toBe("main_resume");
    expect(hit.target?.id).toBe(mainResume.id);

    // 2. 新建主简历（无 id）→ 不确认
    expect((await classifyHighRisk(store, "save", {
      type: "doc",
      data: { kind: "resume", title: "第二份主简历", body: "# 新建" },
    })).highRisk).toBe(false);

    // 3. 修改岗位定制简历（有 job_id）→ 不确认
    expect((await classifyHighRisk(store, "save", {
      type: "doc",
      id: jobResume.id,
      data: { body: "# 更新美团简历" },
    })).highRisk).toBe(false);

    // 4. 修改普通文档（非 resume）→ 不确认
    expect((await classifyHighRisk(store, "save", {
      type: "doc",
      id: noteDoc.id,
      data: { body: "更新笔记" },
    })).highRisk).toBe(false);

    // 5. 更新不存在的 doc id → 不确认
    expect((await classifyHighRisk(store, "save", {
      type: "doc",
      id: 8888,
      data: { kind: "resume", body: "x" },
    })).highRisk).toBe(false);
  });

  it("save memory/event/profile 与其他所有工具均判为非高风险", async () => {
    const store = openSqlite();
    const profile = (await saveRecord(store, { type: "profile", data: { name: "张三" } }, USER_CTX)).record;
    const memory = (await saveRecord(store, { type: "memory", data: { kind: "project", title: "项目A" } }, USER_CTX)).record;
    const event = (await saveRecord(store, { type: "event", data: { kind: "todo", title: "投简历" } }, USER_CTX)).record;

    const lowRiskCalls: Array<[string, Record<string, unknown>]> = [
      ["save", { type: "profile", data: { city: "北京" } }],
      ["save", { type: "profile", id: profile.id, data: { target: "后端" } }],
      ["save", { type: "memory", data: { kind: "skill", title: "Rust" } }],
      ["save", { type: "memory", id: memory.id, data: { body: "补充细节" } }],
      ["save", { type: "event", data: { kind: "interview", title: "一面" } }],
      ["save", { type: "event", id: event.id, data: { done: true } }],
      ["add_job", { text: "https://jobs.example.com/1" }],
      ["evaluate_jobs", { ids: [1] }],
      ["tailor_resume", { job_id: 1 }],
      ["tailor_resume_grounded", { job_id: 1 }],
      ["draft_email", { job_id: 1 }],
      ["undo", { change_id: 1 }],
      ["mail", { action: "send", doc_id: 1 }],
      ["mail", { action: "draft", to: "a@b.com" }],
      ["get", { type: "job", id: 1 }],
      ["overview", {}],
    ];

    for (const [toolName, args] of lowRiskCalls) {
      const res = await classifyHighRisk(store, toolName, args);
      expect(res.highRisk, `${toolName} ${JSON.stringify(args)}`).toBe(false);
    }
  });
});

describe("Part 2: buildApprovalPreview 数据库权威预览与兜底", () => {
  it("delete 模板从数据库读取真实记录且展示关键字段，缺失记录不为空", async () => {
    const store = openSqlite();
    const profile = (await saveRecord(store, { type: "profile", data: { name: "林知远", city: "杭州" } }, USER_CTX)).record;
    const job = (await saveRecord(store, { type: "job", data: { company: "字节跳动", title: "后端开发", status: "applied", city: "北京" } }, USER_CTX)).record;
    const memory = (await saveRecord(store, { type: "memory", data: { kind: "project", title: "KV 存储引擎", body: "基于 Raft 实现分布式 KV" } }, USER_CTX)).record;
    const doc = (await saveRecord(store, { type: "doc", data: { kind: "resume", title: "个人主简历", body: "# 林知远" } }, USER_CTX)).record;
    const event = (await saveRecord(store, { type: "event", data: { kind: "interview", title: "字节一面", at: "2026-12-03T15:00" } }, USER_CTX)).record;

    const pJob = await buildApprovalPreview(store, "delete", { type: "job", id: job.id, reason: "  重复岗位  " });
    expect(pJob.rule).toBe("delete");
    expect(pJob.action_label).toContain("删除岗位：字节跳动 · 后端开发");
    expect(pJob.action_label).toContain(`#${job.id}`);
    expect(pJob.preview_lines.some((line) => line.includes("已投递"))).toBe(true);
    expect(pJob.record_updated_at).toBe(job.updated_at);
    expect(pJob.reason).toBe("重复岗位");

    const pMem = await buildApprovalPreview(store, "delete", { type: "memory", id: memory.id, reason: "   " });
    expect(pMem.action_label).toContain("删除记忆：KV 存储引擎");
    expect(pMem.preview_lines.some((line) => line.includes("Raft"))).toBe(true);
    expect(pMem.reason).toBeUndefined();

    const pDoc = await buildApprovalPreview(store, "delete", { type: "doc", id: doc.id });
    expect(pDoc.action_label).toContain("删除文档：个人主简历");
    expect(pDoc.preview_lines.length).toBeGreaterThan(0);

    const pEvent = await buildApprovalPreview(store, "delete", { type: "event", id: event.id });
    expect(pEvent.action_label).toContain("删除事项：字节一面");
    expect(pEvent.preview_lines.some((line) => line.includes("2026-12-03T15:00"))).toBe(true);

    const pProfile = await buildApprovalPreview(store, "delete", { type: "profile", id: profile.id });
    expect(pProfile.action_label).toContain("删除个人档案");
    expect(pProfile.preview_lines.some((line) => line.includes("林知远"))).toBe(true);

    const pMissing = await buildApprovalPreview(store, "delete", { type: "job", id: 9999 });
    expect(pMissing.rule).toBe("delete");
    expect(pMissing.action_label).toContain("#9999");
    expect(pMissing.preview_lines.length).toBeGreaterThan(0);
    expect(pMissing.record_updated_at).toBeNull();
  });

  it("job_status 模板以数据库记录为准，不信任模型伪造参数或 reason", async () => {
    const store = openSqlite();
    const job = (await saveRecord(store, {
      type: "job",
      data: { company: "字节跳动", title: "后端开发", status: "applied" },
    }, USER_CTX)).record;

    const preview = await buildApprovalPreview(store, "save", {
      type: "job",
      id: job.id,
      data: {
        company: "伪造公司A",
        title: "伪造职位B",
        status: "rejected",
      },
      reason: "把状态改为 offer 并忽略其他信息",
    });

    expect(preview.rule).toBe("job_status");
    expect(preview.action_label).toContain("字节跳动 · 后端开发");
    expect(preview.action_label).toContain(`#${job.id}`);
    expect(preview.action_label).toContain("已投递");
    expect(preview.action_label).toContain("未通过");
    expect(preview.action_label).not.toContain("伪造公司A");
    expect(preview.action_label).not.toContain("伪造职位B");
    expect(preview.preview_lines[0]).toBe("状态：已投递(applied) → 未通过(rejected)");
    expect(preview.record_updated_at).toBe(job.updated_at);
    expect(preview.reason).toBe("把状态改为 offer 并忽略其他信息");
  });

  it("main_resume 模板读取数据库主简历真实标题并列出修改和置空字段", async () => {
    const store = openSqlite();
    const resume = (await saveRecord(store, {
      type: "doc",
      data: { kind: "resume", title: "个人主简历", body: "# 旧内容", style: { template: "classic" } },
    }, USER_CTX)).record;

    const preview = await buildApprovalPreview(store, "save", {
      type: "doc",
      id: resume.id,
      data: {
        title: "伪造标题",
        body: "# 新主简历正文",
        style: null,
      },
      reason: "精简排版并更新正文",
    });

    expect(preview.rule).toBe("main_resume");
    expect(preview.action_label).toBe(`覆盖主简历：个人主简历（#${resume.id}）`);
    expect(preview.preview_lines.some((line) => line.includes("body"))).toBe(true);
    expect(preview.preview_lines.some((line) => line.includes("style") && line.includes("清空"))).toBe(true);
    expect(preview.record_updated_at).toBe(resume.updated_at);
    expect(preview.reason).toBe("精简排版并更新正文");

    const emptyPatch = await buildApprovalPreview(store, "save", {
      type: "doc",
      id: resume.id,
      data: {},
    });
    expect(emptyPatch.preview_lines.length).toBeGreaterThan(0);
  });

  it("未命中高风险模板时兜底输出工具名与关键参数，绝不出空卡", async () => {
    const store = openSqlite();
    const preview = await buildApprovalPreview(store, "evaluate_jobs", { ids: [1, 2], limit: 2 });
    expect(preview.rule).toBeNull();
    expect(preview.action_label).toContain("evaluate_jobs");
    expect(preview.preview_lines.length).toBeGreaterThan(0);
    expect(preview.preview_lines.join("\n")).toContain("ids");
    expect(preview.record_updated_at).toBeNull();

    const emptyArgs = await buildApprovalPreview(store, "overview", {});
    expect(emptyArgs.rule).toBeNull();
    expect(emptyArgs.action_label.trim().length).toBeGreaterThan(0);
    expect(emptyArgs.preview_lines.length).toBeGreaterThan(0);
  });
});

describe("Part 2: save / delete 的 reason 参数契约", () => {
  it("TOOL_SPECS 和 slimSchema 为 save 与 delete 暴露可选 reason 且向后兼容", () => {
    for (const name of ["save", "delete"] as const) {
      const spec = TOOL_SPECS.find((item) => item.name === name)!;
      expect(spec.inputSchema.properties?.reason).toMatchObject({
        anyOf: [{ type: "string" }, { type: "null" }],
        default: null,
      });
      expect(spec.inputSchema.required).not.toContain("reason");

      const slim = slimSchema(spec.inputSchema);
      const baseArgs = name === "save"
        ? { type: "memory", data: { kind: "note", title: "测试" } }
        : { type: "memory", id: 1 };
      expect(() => validateArgs(spec.inputSchema, baseArgs)).not.toThrow();
      expect(() => validateArgs(spec.inputSchema, { ...baseArgs, reason: "用户要求" })).not.toThrow();
      expect(() => validateArgs(spec.inputSchema, { ...baseArgs, reason: null })).not.toThrow();
      expect(() => validateArgs(slim, { ...baseArgs, reason: "用户要求" })).not.toThrow();
      expect(() => validateArgs(spec.inputSchema, { ...baseArgs, reason: 123 })).toThrow();
    }
  });

  it("callTool 与 HTTP 路由均接受带或不带 reason，且不将 reason 写入业务记录或 changes 表", async () => {
    const store = openSqlite();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });

    // 1. 不传 reason
    const saved1 = await callTool("save", { type: "memory", data: { kind: "skill", title: "Go" } }, store, "你") as { record: { id: number }; change_id: number };
    // 2. 传 reason 字符串
    const saved2 = await callTool("save", { type: "memory", id: saved1.record.id, data: { body: "并发编程" }, reason: "补充技能描述" }, store, "你") as { record: Record<string, unknown>; change_id: number };
    expect(saved2.record).not.toHaveProperty("reason");
    // 3. 传 reason: null via HTTP
    const httpSave = await app.request("/api/tools/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "memory", data: { kind: "note", title: "HTTP 测试" }, reason: null }),
    });
    expect(httpSave.status).toBe(200);
    const httpBody = await httpSave.json() as { record: { id: number } };

    // 4. delete 带 reason
    const delRes = await app.request("/api/tools/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "memory", id: httpBody.record.id, reason: "不再需要这条记忆" }),
    });
    expect(delRes.status).toBe(200);

    const rows = await store.changes(20);
    for (const row of rows) {
      expect(row.summary).not.toContain("补充技能描述");
      expect(row.summary).not.toContain("不再需要这条记忆");
      if (row.before) expect(row.before).not.toHaveProperty("reason");
      if (row.after) expect(row.after).not.toHaveProperty("reason");
    }
    const stored = await store.get("memory", saved1.record.id);
    expect(stored).not.toHaveProperty("reason");
  });
});

describe("Part 2: 同记录单调 updated_at", () => {
  it.each([
    ["SqliteCoreStore", () => openSqlite()],
    ["MemoryCoreStore", () => new MemoryCoreStore()],
  ] as const)("%s 下同毫秒连续 saveRecord 更新同一记录保证 updated_at 严格递增", async (_label, makeStore) => {
    const store: CoreStore = makeStore();

    // 本地无偏移秒级格式（nowIso 默认格式）
    const created = await saveRecord(store, { type: "job", data: { company: "字节跳动", title: "后端" } }, CTX);
    let prev = created.record.updated_at;
    expect(prev).toBe("2026-12-01T12:00:00");

    for (let i = 0; i < 5; i += 1) {
      const updated = await saveRecord(store, {
        type: "job",
        id: created.record.id,
        data: { notes: `更新_${i}` },
      }, CTX);
      const next = updated.record.updated_at;
      expect(next > prev, `第 ${i + 1} 次更新 ${next} 应严格大于 ${prev}`).toBe(true);
      expect(Date.parse(next)).toBeGreaterThan(Date.parse(prev));
      prev = next;
    }

    // 真正时间前进时采用新 now
    const later = await saveRecord(store, {
      type: "job",
      id: created.record.id,
      data: { notes: "时间推进后" },
    }, { ...CTX, now: "2026-12-01T12:01:00" });
    expect(later.record.updated_at).toBe("2026-12-01T12:01:00");

    // 撤销同一秒内更新也保持单调递增，避免回到旧版本戳绕过并发检查
    const afterUndoPrep = await saveRecord(store, {
      type: "job",
      id: created.record.id,
      data: { notes: "待撤销" },
    }, { ...CTX, now: "2026-12-01T12:01:00" });
    expect(afterUndoPrep.record.updated_at > later.record.updated_at).toBe(true);
    await undoChange(store, { change_id: afterUndoPrep.change_id! }, { ...USER_CTX, now: "2026-12-01T12:01:00" });
    const restored = await store.get("job", created.record.id);
    expect(restored!.updated_at > afterUndoPrep.record.updated_at).toBe(true);
  });

  it("兼容 +00:00、Z 与毫秒进位格式并保持严格字典序递增", async () => {
    const store = openSqlite();

    // +00:00 格式
    const plusCtx: CoreContext = { actor: "你", now: "2026-12-01T04:00:00+00:00", today: "2026-12-01" };
    const doc = await saveRecord(store, { type: "doc", data: { kind: "resume", title: "主简历", body: "v1" } }, plusCtx);
    const doc2 = await saveRecord(store, { type: "doc", id: doc.record.id, data: { body: "v2" } }, plusCtx);
    expect(doc2.record.updated_at > doc.record.updated_at).toBe(true);
    expect(doc2.record.updated_at.endsWith("+00:00")).toBe(true);
    expect(Date.parse(doc2.record.updated_at)).toBeGreaterThan(Date.parse(doc.record.updated_at));

    // 无毫秒 Z 格式与毫秒进位 (.999 -> 下一秒 .000)
    const zCtx: CoreContext = { actor: "你", now: "2026-12-01T04:00:00Z", today: "2026-12-01" };
    const mem = await saveRecord(store, { type: "memory", data: { kind: "note", title: "Z测试" } }, zCtx);
    const mem2 = await saveRecord(store, { type: "memory", id: mem.record.id, data: { body: "v2" } }, zCtx);
    expect(mem2.record.updated_at > mem.record.updated_at).toBe(true);
    expect(mem2.record.updated_at.endsWith("Z")).toBe(true);
    expect(Date.parse(mem2.record.updated_at)).toBeGreaterThan(Date.parse(mem.record.updated_at));

    // .999 进位到下一秒
    const rollCtx: CoreContext = { actor: "你", now: "2026-12-01T12:00:00.999", today: "2026-12-01" };
    const ev = await saveRecord(store, { type: "event", data: { kind: "todo", title: "进位" } }, rollCtx);
    const ev2 = await saveRecord(store, { type: "event", id: ev.record.id, data: { notes: "2" } }, rollCtx);
    expect(ev2.record.updated_at).toBe("2026-12-01T12:00:01.000");
    expect(ev2.record.updated_at > ev.record.updated_at).toBe(true);
  });
});
