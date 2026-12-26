// Module G Part G-2: atomic memory confirmation gate + confirmed-only prompt memory index.
import { afterEach, describe, expect, it } from "vitest";
import {
  hierarchicalMemoryIndex,
  isConfirmableFactMemory,
  saveAndConfirmMemory,
  saveRecord,
  selectMemorySupplementIds,
  undoChange,
  type CoreContext,
} from "@offeru/core";

import { SqliteCoreStore } from "../src/store";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function newStore(): SqliteCoreStore {
  const store = new SqliteCoreStore(":memory:");
  cleanups.push(() => store.close());
  return store;
}

let clock = Date.parse("2026-12-20T02:00:00Z");
const user = (): CoreContext => ({ actor: "你", now: new Date((clock += 60_000)).toISOString(), today: "2026-12-20" });
const agent = (): CoreContext => ({ ...user(), actor: "Agent" });

describe("isConfirmableFactMemory structural gate", () => {
  it("accepts permissive fact-like objects and rejects non-fact kinds / practice / mock sources", () => {
    expect(isConfirmableFactMemory({ kind: "project", tags: ["SQL"], source: "user" })).toBe(true);
    expect(isConfirmableFactMemory({ kind: "experience" })).toBe(true);
    expect(isConfirmableFactMemory({})).toBe(true);
    expect(isConfirmableFactMemory(null)).toBe(false);
    expect(isConfirmableFactMemory({ kind: "preference" })).toBe(false);
    expect(isConfirmableFactMemory({ kind: "practice" })).toBe(false);
    expect(isConfirmableFactMemory({ kind: "hypothesis" })).toBe(false);
    expect(isConfirmableFactMemory({ kind: "inference" })).toBe(false);
    expect(isConfirmableFactMemory({ kind: "project", source: "mock_interview" })).toBe(false);
    expect(isConfirmableFactMemory({ kind: "project", tags: ["Practice"] })).toBe(false);
  });
});

describe("saveAndConfirmMemory atomic confirmation", () => {
  it("preserves job_id by default, strips debrief suffix, edits atomically in ONE undoable change", async () => {
    const store = newStore();
    const job = (await saveRecord(store, { type: "job", data: { company: "测试", title: "后端实习生" } }, user())).record;
    const pending = (await saveRecord(store, {
      type: "memory",
      data: {
        kind: "project",
        title: "待核实压测",
        body: "做了 10 轮冷启动压测（源自面试复盘 #7，待本人核实确认）",
        job_id: job.id,
        confirmed: false,
      },
    }, user())).record;
    expect(pending.confirmed).toBe(false);
    const beforeCount = (await store.changes(1000)).length;

    const confirmed = await saveAndConfirmMemory(store, {
      id: pending.id,
      title: "冷启动压测事实",
      body: "做了 10 轮冷启动压测，P50 11ms（源自面试复盘 #7，待本人核实确认）",
      mode: "实习",
    }, user());
    expect(confirmed.record.confirmed).toBe(true);
    expect(confirmed.record.title).toBe("冷启动压测事实");
    expect(confirmed.record.body).toBe("做了 10 轮冷启动压测，P50 11ms");
    expect(confirmed.record.mode).toBe("实习");
    expect(confirmed.record.job_id).toBe(job.id);
    expect(confirmed.change_id).toBeTypeOf("number");
    expect((await store.changes(1000)).length).toBe(beforeCount + 1);

    await undoChange(store, { change_id: confirmed.change_id! }, user());
    const restored = await store.get("memory", pending.id);
    expect(restored?.confirmed).toBe(false);
    expect(restored?.title).toBe("待核实压测");
    expect(restored?.job_id).toBe(job.id);

    const global = await saveAndConfirmMemory(store, { id: pending.id, promote_global: true }, user());
    expect(global.record.confirmed).toBe(true);
    expect(global.record.job_id).toBeNull();
    expect(global.record.body).toBe("做了 10 轮冷启动压测");
  });

  it("enforces USER_ACTOR and fact gates (403), and not_found for missing memories", async () => {
    const store = newStore();
    const project = (await saveRecord(store, {
      type: "memory",
      data: { kind: "project", title: "项目", body: "正文", confirmed: false },
    }, user())).record;
    await expect(saveAndConfirmMemory(store, { id: project.id }, agent())).rejects.toMatchObject({ code: "forbidden" });
    const preference = (await saveRecord(store, {
      type: "memory",
      data: { kind: "preference", title: "偏好", body: "只投上海", confirmed: false },
    }, user())).record;
    await expect(saveAndConfirmMemory(store, { id: preference.id }, user())).rejects.toMatchObject({ code: "forbidden" });
    const practice = await store.put("memory", {
      kind: "project", title: "练习", body: "模拟回答", confirmed: false, source: "mock_interview",
    }, { now: user().now });
    await expect(saveAndConfirmMemory(store, { id: practice.id }, user())).rejects.toMatchObject({ code: "forbidden" });
    const tagged = (await saveRecord(store, {
      type: "memory",
      data: { kind: "project", title: "练习标签", body: "模拟回答", confirmed: false, tags: ["practice"] },
    }, user())).record;
    await expect(saveAndConfirmMemory(store, { id: tagged.id }, user())).rejects.toMatchObject({ code: "forbidden" });
    await expect(saveAndConfirmMemory(store, { id: 99999 }, user())).rejects.toMatchObject({ code: "not_found" });
    expect((await store.get("memory", project.id))?.confirmed).toBe(false);
  });
});

describe("confirmed-only primary prompt memory index", () => {
  it("excludes unconfirmed memories from hierarchical index and supplement selector while yielding confirmed matches", async () => {
    const store = newStore();
    const confirmed = (await saveRecord(store, {
      type: "memory",
      data: {
        kind: "project",
        title: "Milvus 向量检索项目",
        body: "搭建 Milvus 向量检索召回索引，准确率提升 12%",
        confirmed: true,
      },
    }, user())).record;
    const pendingA = (await saveRecord(store, {
      type: "memory",
      data: {
        kind: "project",
        title: "待确认向量检索草稿",
        body: "Milvus 向量检索召回方案草稿",
        confirmed: false,
      },
    }, user())).record;
    const pendingB = (await saveRecord(store, {
      type: "memory",
      data: {
        kind: "project",
        title: "待确认另一个草稿",
        body: "向量检索评测补充",
        confirmed: false,
      },
    }, user())).record;

    const index = await hierarchicalMemoryIndex(store, null, 30, 3200, ["Milvus 向量检索"]);
    expect(index).toContain(`#${confirmed.id} `);
    expect(index).not.toContain(`#${pendingA.id} `);
    expect(index).not.toContain(`#${pendingB.id} `);
    expect(index).toContain("另有 2 条待确认经历暂未纳入事实索引");

    const withPending = await hierarchicalMemoryIndex(store, null, 30, 3200, ["Milvus 向量检索"], true);
    expect(withPending).toContain(`#${pendingA.id} `);

    const selected = selectMemorySupplementIds(await store.all("memory"), new Set(), null, ["Milvus 向量检索"]);
    expect(selected.records.some((record) => record.id === confirmed.id)).toBe(true);
    expect(selected.records.some((record) => record.id === pendingA.id)).toBe(false);
    expect(selected.records.some((record) => record.id === pendingB.id)).toBe(false);

    const selectedWithPending = selectMemorySupplementIds(await store.all("memory"), new Set(), null, ["Milvus 向量检索"], 12, true);
    expect(selectedWithPending.records.some((record) => record.id === pendingA.id)).toBe(true);
  });
});
