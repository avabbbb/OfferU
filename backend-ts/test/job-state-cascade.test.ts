// 轨道 B 回归：岗位状态机终态闸门 + 删除/撤销级联 + 按批撤销 + 岗位与截止原子写入 + 去重 + 用户时区。
// 由 G3 审查（e78af2f2）g3-review-repro.test.ts 的 11 条复现迁来，每条改成断言修好后的行为。
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  companyKey,
  overview,
  saveRecord,
  setReportedTimeZone,
  setUserTimeZone,
  todayIso,
  userTimeZoneSource,
} from "@offeru/core";

import { createApp } from "../src/app";
import { SqliteCoreStore } from "../src/store";
import { callTool } from "../src/tools";

let store: SqliteCoreStore | null = null;
afterEach(() => {
  store?.close();
  store = null;
  setUserTimeZone(null);
  setReportedTimeZone(null);
});
const open = () => (store = new SqliteCoreStore(":memory:"));
const tool = (name: string, args: unknown, actor = "你"): Promise<any> => callTool(name, args, store!, actor);
const todos = (ov: any) => Object.values(ov.todos).flat() as Array<{ id: number; job_id: number | null }>;

describe("W1-3 终态闸门：非用户来源只生成待确认项", () => {
  for (const actor of ["助手", "邮箱", "插件"]) {
    for (const status of ["offer", "rejected", "closed"]) {
      it(`${actor} → ${status}：状态不动，挂待确认项；用户确认后才生效`, async () => {
        open();
        const job = await tool("save", { type: "job", data: { company: "美团", title: "算法" } });
        await tool("save", { type: "job", id: job.record.id, data: { status: "interview" } });
        const r = await tool("save", { type: "job", id: job.record.id, data: { status } }, actor);
        expect(r.needs_confirmation).toBe(true);
        expect(r.record.status).toBe("interview");
        expect(r.record.pending_confirmation).toMatchObject({ kind: "job_status", to: status, from: "interview", requested_by: actor });
        const confirmed = await tool("save", { type: "job", id: job.record.id, data: { status } });
        expect(confirmed.record.status).toBe(status);
        expect(confirmed.record.pending_confirmation).toBeUndefined();
      });
    }
  }

  it("Agent 不能 saved → offer 跳级直写；新建岗位带终态也只挂待确认", async () => {
    open();
    const j = await tool("save", { type: "job", data: { company: "美团", title: "算法2" } });
    const o = await tool("save", { type: "job", id: j.record.id, data: { status: "offer" } }, "助手");
    expect(o.record.status).toBe("saved");
    expect(o.record.pending_confirmation.to).toBe("offer");
    const created = await tool("save", { type: "job", data: { company: "腾讯", title: "后端", status: "rejected" } }, "邮箱");
    expect(created.record.status).toBe("saved");
    expect(created.record.pending_confirmation).toMatchObject({ to: "rejected", from: null });
  });

  it("用户确认后的 offer 仍是冻结态，Agent 改不动", async () => {
    open();
    const j = await tool("save", { type: "job", data: { company: "美团", title: "算法" } });
    await tool("save", { type: "job", id: j.record.id, data: { status: "offer" } });
    await expect(tool("save", { type: "job", id: j.record.id, data: { status: "rejected" } }, "助手")).rejects.toThrow(/只有用户/);
  });

  it("用户点「不改」清掉待确认项，状态不变", async () => {
    open();
    const j = await tool("save", { type: "job", data: { company: "美团", title: "算法" } });
    await tool("save", { type: "job", id: j.record.id, data: { status: "rejected" } }, "邮箱");
    const kept = await tool("save", { type: "job", id: j.record.id, data: { pending_confirmation: null } });
    expect(kept.record.status).toBe("saved");
    expect(kept.record.pending_confirmation).toBeUndefined();
  });
});

describe("W1-6 看板「添加记录」", () => {
  it("R9 看板新建带占位名「未命名岗位」能建出来", async () => {
    open();
    await expect(tool("save", { type: "job", data: { status: "saved" } })).rejects.toThrow(/company 或 title/);
    const r = await tool("save", { type: "job", data: { title: "未命名岗位", status: "saved" } });
    expect(r.record.id).toBeGreaterThan(0);
  });
});

describe("W2-1 删除 / 撤销建岗级联到事项", () => {
  it("R1 删岗后今天、事项列表都不再有它的事项；撤销删除后事项回来", async () => {
    open();
    const job = await tool("save", { type: "job", data: { company: "字节跳动", title: "后端实习" } });
    const ev = await tool("save", { type: "event", data: { kind: "interview", title: "一面", at: "2099-01-01T10:00", job_id: job.record.id } });
    const doc = await tool("save", { type: "doc", data: { kind: "note", title: "准备", body: "x", job_id: job.record.id } });
    const del = await tool("delete", { type: "job", id: job.record.id });
    expect(todos(await tool("overview", {}))).toEqual([]);
    expect((await tool("list", { type: "event" })).total).toBe(0);
    expect((await tool("get", { type: "doc", id: doc.record.id })).record.job_id).toBeNull();
    const undone = await tool("undo", { change_id: del.change_id });
    expect(undone.undone_ids.length).toBe(3);
    const back = await tool("get", { type: "job", id: job.record.id });
    expect(back.events.map((e: any) => e.id)).toEqual([ev.record.id]);
    expect(back.docs.map((d: any) => d.id)).toEqual([doc.record.id]);
    expect(todos(await tool("overview", {})).map((e) => e.id)).toEqual([ev.record.id]);
  });

  it("R2 撤销「新建岗位」把同时建的截止事项一起撤掉，不留孤儿", async () => {
    open();
    const job = await tool("save", { type: "job", data: { company: "腾讯", title: "前端" } });
    await tool("save", { type: "event", data: { kind: "deadline", title: "截止", at: "2099-01-01", job_id: job.record.id } });
    const r = await tool("undo", { change_id: job.change_id });
    expect(r.undone).toBe(job.change_id);
    expect((await tool("list", { type: "event" })).total).toBe(0);
  });

  it("撤销「新建岗位」时岗位下已有文档：返回 conflict，不留孤儿", async () => {
    open();
    const job = await tool("save", { type: "job", data: { company: "腾讯", title: "前端" } });
    await tool("save", { type: "doc", data: { kind: "note", title: "x", job_id: job.record.id } });
    await expect(tool("undo", { change_id: job.change_id })).rejects.toThrow(/删除这个岗位/);
    expect((await tool("list", { type: "job" })).total).toBe(1);
  });

  it("R10 删岗后不会有事项挂着不存在的岗位；撤销删除成功", async () => {
    open();
    const job = await tool("save", { type: "job", data: { company: "A", title: "B" } });
    const ev = await tool("save", { type: "event", data: { kind: "interview", title: "一面", at: "2099-01-01T10:00", job_id: job.record.id } });
    const del = await tool("delete", { type: "job", id: job.record.id });
    await expect(tool("get", { type: "event", id: ev.record.id })).rejects.toThrow(/不存在/);
    const u = await tool("undo", { change_id: del.change_id });
    expect(u.undone).toBe(del.change_id);
    const saved = await tool("save", { type: "event", id: ev.record.id, data: { job_id: job.record.id, title: "x" } });
    expect(saved.record.title).toBe("x");
  });

  it("删岗时摘掉别的岗位「也出现在」指向它的链接；撤销删除后链接回来", async () => {
    open();
    const a = await tool("save", { type: "job", data: { company: "A", title: "B", url: "https://a.example.com/1" } });
    const b = await tool("save", { type: "job", data: { company: "A", title: "B", url: "https://b.example.com/1", also_seen_on: [a.record.id] } });
    const del = await tool("delete", { type: "job", id: a.record.id });
    expect((await tool("get", { type: "job", id: b.record.id })).record.also_seen_on).toBeUndefined();
    await tool("undo", { change_id: del.change_id });
    expect((await tool("get", { type: "job", id: b.record.id })).record.also_seen_on).toEqual([a.record.id]);
  });

  it("库里已有的孤儿事项（老数据）：今天页不显示", async () => {
    open();
    const job = await tool("save", { type: "job", data: { company: "A", title: "B" } });
    await tool("save", { type: "event", data: { kind: "interview", title: "一面", at: "2099-01-01T10:00", job_id: job.record.id } });
    await store!.remove("job", job.record.id); // 模拟修复前删出来的孤儿
    expect(todos(await tool("overview", {}))).toEqual([]);
  });
});

describe("W2-2 一次自动动作一个 batch id，撤销回滚整批", () => {
  it("R6 同一批（邮箱：状态 + 元数据 + 事项）一次撤销全部回滚", async () => {
    open();
    const job = await tool("save", { type: "job", data: { company: "阿里", title: "产品" } });
    await tool("save", { type: "job", id: job.record.id, data: { status: "applied" } });
    const ctx = { actor: "邮箱", now: "2026-12-14T09:00:00", today: "2026-12-14", op: "mail:abc" };
    const s = await saveRecord(store!, { type: "job", id: job.record.id, data: { status: "interview" } }, ctx);
    await saveRecord(store!, { type: "job", id: job.record.id, data: { latest_mail_at: "2026-12-14" } }, ctx);
    await saveRecord(store!, { type: "event", data: { kind: "interview", title: "一面", at: "2099-01-01T10:00", job_id: job.record.id } }, ctx);
    const r = await tool("undo", { change_id: s.change_id });
    expect(r.undone_ids.length).toBe(3);
    const back = await tool("get", { type: "job", id: job.record.id });
    expect(back.record.status).toBe("applied");
    expect(back.record.latest_mail_at).toBeUndefined();
    expect(back.events).toEqual([]);
    const changes = await tool("changes", { limit: 10 });
    expect(changes.items.find((c: any) => c.id === s.change_id)).toMatchObject({ batch: "mail:abc", undone_at: expect.any(String) });
  });

  it("批次之后记录又被别人改过：整批撤销返回 conflict，什么都不动", async () => {
    open();
    const job = await tool("save", { type: "job", data: { company: "阿里", title: "产品" } });
    const ctx = { actor: "邮箱", now: "2026-12-14T09:00:00", today: "2026-12-14", op: "mail:def" };
    const s = await saveRecord(store!, { type: "job", id: job.record.id, data: { status: "applied" } }, ctx);
    await tool("save", { type: "job", id: job.record.id, data: { notes: "我改的" } });
    await expect(tool("undo", { change_id: s.change_id })).rejects.toMatchObject({ code: "conflict" });
    expect((await tool("get", { type: "job", id: job.record.id })).record.status).toBe("applied");
  });

  it("状态没变化不写改动行", async () => {
    open();
    const job = await tool("save", { type: "job", data: { company: "阿里", title: "产品" } });
    const same = await tool("save", { type: "job", id: job.record.id, data: { status: "saved" } }, "邮箱");
    expect(same.change_id).toBeNull();
  });
});

describe("W2-3 岗位与截止原子写入", () => {
  it("saveRecord(deadline) 岗位和截止同一批写入；撤销新建一起撤", async () => {
    open();
    const ctx = { actor: "插件", now: "2026-12-14T09:00:00", today: "2026-12-14" };
    const r = await saveRecord(store!, { type: "job", data: { company: "京东", title: "测试" } }, ctx, { deadline: "2099-01-01" });
    expect(r.deadline_event?.at).toBe("2099-01-01");
    expect((await tool("list", { type: "event", job_id: r.record.id })).total).toBe(1);
    await tool("undo", { change_id: r.change_id });
    expect((await tool("list", { type: "event" })).total).toBe(0);
    expect((await tool("list", { type: "job" })).total).toBe(0);
  });

  it("已存在、还没有截止的岗位再次保存带截止：补上截止事项", async () => {
    open();
    const ctx = { actor: "插件", now: "2026-12-14T09:00:00", today: "2026-12-14" };
    const url = "https://www.zhipin.com/job_detail/abc123.html";
    await saveRecord(store!, { type: "job", data: { company: "京东", title: "测试", url } }, ctx);
    const again = await saveRecord(store!, { type: "job", data: { company: "京东", title: "测试", url } }, ctx, { deadline: "2099-02-01" });
    expect(again.existed).toBe(true);
    expect((await tool("list", { type: "event", kind: "deadline" })).total).toBe(1);
    const third = await saveRecord(store!, { type: "job", data: { company: "京东", title: "测试", url } }, ctx, { deadline: "2099-02-01" });
    expect(third.deadline_event).toBeUndefined();
    expect((await tool("list", { type: "event", kind: "deadline" })).total).toBe(1);
  });

  it("截止日期格式不对：整个写入失败，岗位也不落库", async () => {
    open();
    const ctx = { actor: "插件", now: "2026-12-14T09:00:00", today: "2026-12-14" };
    await expect(saveRecord(store!, { type: "job", data: { company: "京东", title: "测试" } }, ctx, { deadline: "明天" })).rejects.toThrow();
    expect((await tool("list", { type: "job" })).total).toBe(0);
  });
});

describe("P1-5 没有链接也去重：同公司同岗位不重复建", () => {
  it("R4 「字节跳动」「字节跳动（北京）」「北京字节跳动科技有限公司」+ 同岗位名 → 同一条", async () => {
    open();
    const a = await tool("save", { type: "job", data: { company: "字节跳动", title: "后端开发实习生" } });
    const b = await tool("save", { type: "job", data: { company: "字节跳动（北京）", title: "后端开发实习生" } });
    const c = await tool("save", { type: "job", data: { company: "北京字节跳动科技有限公司", title: "后端开发实习生" } });
    expect([b.existed, c.existed]).toEqual([true, true]);
    expect(new Set([a.record.id, b.record.id, c.record.id]).size).toBe(1);
  });

  it("R11 同一段 JD 贴两次（无链接、无模型）→ 第二次 existed", async () => {
    open();
    const jd = "字节跳动 后端开发实习生（北京）\n岗位职责：负责抖音后端服务开发，参与高并发系统设计。\n任职要求：计算机相关专业，熟悉 Go/Java。";
    const a = await tool("add_job", { text: jd });
    const b = await tool("add_job", { text: jd });
    expect(b.existed).toBe(true);
    expect(b.record.id).toBe(a.record.id);
  });

  it("不同城市、不同公司、已结束的旧岗位都不算重复", async () => {
    open();
    const a = await tool("save", { type: "job", data: { company: "腾讯", title: "后端", city: "深圳" } });
    expect((await tool("save", { type: "job", data: { company: "腾讯", title: "后端", city: "北京" } })).existed).toBe(false);
    expect((await tool("save", { type: "job", data: { company: "腾讯音乐", title: "后端", city: "深圳" } })).existed).toBe(false);
    await tool("save", { type: "job", id: a.record.id, data: { status: "rejected" } });
    expect((await tool("save", { type: "job", data: { company: "腾讯", title: "后端", city: "深圳" } })).existed).toBe(false);
  });

  it("公司名归一化只有一套：表驱动", () => {
    const same = [
      ["字节跳动", "字节跳动（北京）", "北京字节跳动科技有限公司", "字节跳动有限公司", " 字节跳动 "],
      ["腾讯", "深圳市腾讯有限公司", "腾讯集团"],
      ["ByteDance", "bytedance inc.", "ByteDance Ltd"],
    ];
    for (const group of same) expect(new Set(group.map(companyKey)).size).toBe(1);
    expect(companyKey("腾讯")).not.toBe(companyKey("腾讯音乐"));
    expect(companyKey("上海银行股份有限公司")).toBe("上海银行");
  });
});

describe("P1-6 标终态后今天、日历、插件提醒的事项集合一致", () => {
  it("R7 rejected 后 overview 与 list(event, active) 都不含它的事项", async () => {
    open();
    const job = await tool("save", { type: "job", data: { company: "京东", title: "测试" } });
    await tool("save", { type: "event", data: { kind: "interview", title: "二面", at: "2099-01-01T10:00", job_id: job.record.id } });
    const r = await tool("save", { type: "job", id: job.record.id, data: { status: "rejected" } });
    expect(r.open_events).toBe(1);
    const ov = await tool("overview", {});
    expect(todos(ov)).toEqual([]);
    const { activeEvents } = await import("@offeru/core");
    const jobs = (await tool("list", { type: "job" })).items;
    const events = (await tool("list", { type: "event", done: false })).items;
    expect(activeEvents(events, jobs)).toEqual([]);
  });
});

describe("W4-3 「今天」按用户时区：浏览器报的时区排在档案之后、环境变量之前", () => {
  it("TZ=UTC、档案没设：带 X-OfferU-TZ 的请求 overview.today 是用户当地日期", async () => {
    open();
    const savedTz = process.env.OFFERU_TZ;
    process.env.OFFERU_TZ = "UTC";
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-13T23:30:00Z") }); // 上海 12-14 07:30，UTC 还是 12-13
    try {
      const app = createApp({ store: store!, runtime: "node", storage: "sqlite", llm: () => null });
      const res = await app.request("/api/tools/overview", {
        method: "POST",
        headers: { "content-type": "application/json", "x-offeru-tz": "Asia/Shanghai" },
        body: "{}",
      });
      const body = await res.json() as { today: string };
      expect(body.today).toBe("2026-12-14");
      expect(todayIso(new Date(), "UTC")).toBe("2026-12-13");
      expect(userTimeZoneSource()).toBe("browser");
      await saveRecord(store!, { type: "profile", data: { timezone: "America/Los_Angeles" } }, { actor: "你", now: "2026-12-14T07:30:00", today: "2026-12-14" });
      const res2 = await app.request("/api/tools/overview", {
        method: "POST",
        headers: { "content-type": "application/json", "x-offeru-tz": "Asia/Shanghai" },
        body: "{}",
      });
      expect(((await res2.json()) as { today: string }).today).toBe("2026-12-13");
    } finally {
      vi.useRealTimers();
      if (savedTz === undefined) delete process.env.OFFERU_TZ;
      else process.env.OFFERU_TZ = savedTz;
    }
  });

  it("overview 不靠进程时区：ctx.today 决定分桶", async () => {
    open();
    await tool("save", { type: "event", data: { kind: "todo", title: "交材料", at: "2026-12-14" } });
    const ov = await overview(store!, { actor: "你", now: "2026-12-14T07:30:00", today: "2026-12-14" });
    expect(ov.todos.today.length).toBe(1);
  });
});
