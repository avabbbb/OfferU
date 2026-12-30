import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  AcquisitionService,
  AcquisitionSourceRegistry,
  MemoryAcquisitionStateStore,
  actionRequired,
  saveRecord,
  sourceDefinition,
  validateAcquisitionInput,
  type AcquisitionState,
  type JobSourceAdapter,
  type RawJob,
} from "@offeru/core";
import { MemoryCoreStore } from "../../packages/sync/src/memory-store";

const ctx = { actor: "agent", now: "2026-12-05T10:00:00.000Z", today: "2026-12-05" };

function fakeAdapter(
  id: JobSourceAdapter["id"],
  fetch: JobSourceAdapter["fetch"],
  label = sourceDefinition(id)?.label ?? id,
): JobSourceAdapter {
  const definition = sourceDefinition(id)!;
  return {
    id,
    label,
    capabilities: definition.capabilities,
    fetch,
  };
}

function raw(partial: Partial<RawJob> & { source: RawJob["source"]; title: string; company: string; url: string }): RawJob {
  return { jd: "负责核心业务功能的设计、开发与维护，参与需求评审和技术方案设计。", ...partial };
}

function input(sourceIds: JobSourceAdapter["id"][], overrides: Record<string, unknown> = {}) {
  return validateAcquisitionInput({
    source_ids: sourceIds,
    query: "AI 产品经理",
    location: "上海",
    max_results: 30,
    ...overrides,
  });
}

describe("AcquisitionService", () => {
  let store: MemoryCoreStore;
  let state: MemoryAcquisitionStateStore;
  let registry: AcquisitionSourceRegistry;
  let now: string;

  beforeEach(() => {
    store = new MemoryCoreStore();
    state = new MemoryAcquisitionStateStore();
    registry = new AcquisitionSourceRegistry();
    now = "2026-12-05T10:00:00.000Z";
  });

  function service(options: {
    consent?: boolean;
    enabled?: (id: JobSourceAdapter["id"]) => boolean;
  } = {}) {
    return new AcquisitionService({
      store,
      registry,
      state,
      consent: () => options.consent ?? true,
      sourceEnabled: options.enabled ?? (() => true),
      now: () => now,
    });
  }

  it("runs multiple sources and persists every item", async () => {
    registry.register(fakeAdapter("shixiseng", async () => ({
      status: "completed",
      items: [
        raw({ source: "shixiseng", title: "AI 产品实习生", company: "字节跳动", location: "上海", url: "https://www.shixiseng.com/intern/inn_a1" }),
        raw({ source: "shixiseng", title: "算法实习生", company: "腾讯", location: "上海", url: "https://www.shixiseng.com/intern/inn_a2" }),
      ],
    })));
    registry.register(fakeAdapter("beisen", async () => ({
      status: "completed",
      items: [
        raw({ source: "beisen", title: "AI 产品经理", company: "美团", location: "上海", url: "https://meituan.zhiye.com/social/detail?jobAdId=42" }),
      ],
    })));

    const result = await service().executeInput(input(["shixiseng", "beisen"]), ctx);

    expect(result.outcome_status).toBe("completed");
    expect(result.total_fetched).toBe(3);
    expect(result.created_count).toBe(3);
    expect(result.source_results.map((source) => source.source)).toEqual(["shixiseng", "beisen"]);
    const jobs = await store.all("job");
    expect(jobs).toHaveLength(3);
    expect(jobs.map((job) => job.source).sort()).toEqual(["beisen", "shixiseng", "shixiseng"]);
    expect(jobs.every((job) => typeof job.canonical_key === "string")).toBe(true);
  });

  it("does not merge two explicit source ids that share a generic URL", async () => {
    registry.register(fakeAdapter("beisen", async () => ({
      status: "completed",
      items: [
        raw({ source: "beisen", source_job_id: "1", title: "产品经理", company: "甲公司", location: "北京", url: "https://meituan.zhiye.com/social/apply" }),
        raw({ source: "beisen", source_job_id: "2", title: "后端开发", company: "乙公司", location: "北京", url: "https://meituan.zhiye.com/social/apply" }),
      ],
    })));

    const result = await service().executeInput(input(["beisen"]), ctx);

    expect(result.created_count).toBe(2);
    expect(await store.all("job")).toHaveLength(2);
  });

  it("does not merge id-less jobs by a synthetic last-segment id", async () => {
    registry.register(fakeAdapter("beisen", async () => ({
      status: "completed",
      items: [
        raw({ source: "beisen", title: "产品经理", company: "甲公司", location: "北京", url: "https://a.zhiye.com/job/100" }),
        raw({ source: "beisen", title: "后端开发", company: "乙公司", location: "北京", url: "https://b.zhiye.com/job/100" }),
        raw({ source: "beisen", title: "设计师", company: "丙公司", location: "北京", url: "https://a.zhiye.com/social/apply" }),
        raw({ source: "beisen", title: "运营", company: "丁公司", location: "北京", url: "https://a.zhiye.com/social/apply" }),
      ],
    })));

    const result = await service().executeInput(input(["beisen"]), ctx);

    expect(result.created_count).toBe(4);
    expect(await store.all("job")).toHaveLength(4);
  });

  it("keeps query-distinct jobs that share the same detail path segment", async () => {
    registry.register(fakeAdapter("beisen", async () => ({
      status: "completed",
      items: [
        raw({ source: "beisen", title: "后端开发", company: "美团", location: "北京", url: "https://meituan.zhiye.com/social/detail?jobAdId=1" }),
        raw({ source: "beisen", title: "算法工程师", company: "美团", location: "北京", url: "https://meituan.zhiye.com/social/detail?jobAdId=2" }),
      ],
    })));

    const result = await service().executeInput(input(["beisen"]), ctx);

    expect(result.created_count).toBe(2);
    const jobs = await store.all("job");
    expect(jobs).toHaveLength(2);
    expect(new Set(jobs.map((job) => job.source_job_id)).size).toBe(2);
  });

  it("reports partial when the only source partially succeeded", async () => {
    registry.register(fakeAdapter("beisen", async () => ({
      status: "partial",
      items: [raw({ source: "beisen", title: "后端开发", company: "阿里", location: "杭州", url: "https://talent.alibaba.com/3" })],
      warnings: ["其中一个租户 404"],
    })));

    const result = await service().executeInput(input(["beisen"]), ctx);

    expect(result.outcome_status).toBe("partial");
    expect(result.source_results[0].status).toBe("partial");
    expect(result.created_count).toBe(1);
  });

  it("keeps the v1 empty-result warning", async () => {
    registry.register(fakeAdapter("shixiseng", async () => ({ status: "completed", items: [] })));

    const result = await service().executeInput(input(["shixiseng"]), ctx);

    expect(result.outcome_status).toBe("completed");
    expect(result.warnings.join("")).toContain("没有找到匹配岗位");
  });

  it("does not leak a per-source empty warning when another source found jobs", async () => {
    registry.register(fakeAdapter("shixiseng", async () => ({ status: "completed", items: [] })));
    registry.register(fakeAdapter("beisen", async () => ({
      status: "completed",
      items: [raw({ source: "beisen", title: "后端开发", company: "阿里", location: "杭州", url: "https://talent.alibaba.com/4" })],
    })));

    const result = await service().executeInput(input(["shixiseng", "beisen"]), ctx);

    expect(result.created_count).toBe(1);
    expect(result.warnings.join("")).not.toContain("没有找到匹配岗位");
  });

  it("keeps a healthy source when another source throws", async () => {
    registry.register(fakeAdapter("shixiseng", async () => {
      throw new Error("HTTP 503");
    }));
    registry.register(fakeAdapter("beisen", async () => ({
      status: "completed",
      items: [raw({ source: "beisen", title: "后端开发", company: "阿里", location: "杭州", url: "https://talent.alibaba.com/off-campus/position-detail?positionId=1" })],
    })));

    const result = await service().executeInput(input(["shixiseng", "beisen"]), ctx);

    expect(result.outcome_status).toBe("partial");
    expect(result.source_results[0]).toMatchObject({ source: "shixiseng", status: "failed" });
    expect(result.source_results[0].error).toContain("503");
    expect(result.source_results[1]).toMatchObject({ source: "beisen", status: "completed", created_count: 1 });
    expect(await store.all("job")).toHaveLength(1);
  });

  it("aggregates multiple pending actions from one source", async () => {
    registry.register(fakeAdapter("boss", async () => ({
      status: "waiting_user_action",
      items: [],
      action_required: [
        actionRequired({ source: "boss", kind: "login_required", message: "请扫码登录" }),
        actionRequired({ source: "boss", kind: "verification_required", message: "请完成安全验证" }),
      ],
    })));

    const result = await service().executeInput(input(["boss"]), ctx);

    expect(result.outcome_status).toBe("waiting_user_action");
    expect(result.actions_required).toHaveLength(2);
    expect(result.actions_required.map((action) => action.kind)).toEqual(["login_required", "verification_required"]);
    expect(result.source_results[0].actions_required).toHaveLength(2);
  });

  it("persists a verification cooldown and exposes its locked_until", async () => {
    registry.register(fakeAdapter("zhilian", async () => ({
      status: "waiting_user_action",
      items: [],
      action_required: actionRequired({
        source: "zhilian",
        kind: "verification_required",
        message: "请完成滑块验证",
        cooldown_minutes: 180,
      }),
    })));

    const result = await service().executeInput(input(["zhilian"]), ctx);

    expect(result.outcome_status).toBe("waiting_user_action");
    expect(result.actions_required[0].locked_until).toBe("2026-12-05T13:00:00.000Z");
    const locked = await state.get("zhilian");
    expect(locked?.risk_locked_until).toBe("2026-12-05T13:00:00.000Z");
  });

  it("returns the enable gate for a login source that has no adapter in this runtime", async () => {
    // Shipped Slice 1 registers only shixiseng; boss is default-off.
    const result = await service({ enabled: () => false }).executeInput(input(["boss"]), ctx);

    expect(result.outcome_status).toBe("waiting_user_action");
    expect(result.source_results[0]).toMatchObject({ source: "boss", status: "waiting_user_action", error: "" });
    expect(result.actions_required[0]).toMatchObject({ source: "boss", kind: "source_enable_required" });
  });

  it("returns the consent gate before reporting a missing adapter", async () => {
    const result = await service({ enabled: () => true, consent: false }).executeInput(input(["zhilian"]), ctx);

    expect(result.outcome_status).toBe("waiting_user_action");
    expect(result.actions_required[0]).toMatchObject({ source: "zhilian", kind: "consent_required" });
  });

  it("does not call a disabled login source and returns source_enable_required", async () => {
    const spy = vi.fn(async () => ({ status: "completed" as const, items: [] }));
    registry.register(fakeAdapter("boss", spy));

    const result = await service({ enabled: (id) => id !== "boss" }).executeInput(input(["boss"]), ctx);

    expect(spy).not.toHaveBeenCalled();
    expect(result.outcome_status).toBe("waiting_user_action");
    expect(result.actions_required).toEqual([
      expect.objectContaining({ source: "boss", kind: "source_enable_required" }),
    ]);
  });

  it("does not call a login source without consent", async () => {
    const spy = vi.fn(async () => ({ status: "completed" as const, items: [] }));
    registry.register(fakeAdapter("zhilian", spy));

    const result = await service({ consent: false }).executeInput(input(["zhilian"]), ctx);

    expect(spy).not.toHaveBeenCalled();
    expect(result.outcome_status).toBe("waiting_user_action");
    expect(result.actions_required[0]).toMatchObject({ source: "zhilian", kind: "consent_required" });
  });

  it("honors an unexpired risk lock without calling the adapter", async () => {
    const spy = vi.fn(async () => ({ status: "completed" as const, items: [] }));
    const ready = vi.fn(() => true);
    registry.register({ ...fakeAdapter("job51", spy), ready });
    const locked: AcquisitionState = {
      source: "job51",
      consecutive_failures: 0,
      risk_locked_until: "2026-12-05T13:00:00.000Z",
      cursor: null,
      last_error: "verification",
      last_attempt_at: "2026-12-05T09:00:00.000Z",
      last_success_at: null,
      updated_at: "2026-12-05T09:00:00.000Z",
    };
    await state.put(locked);

    const result = await service().executeInput(input(["job51"]), ctx);

    expect(spy).not.toHaveBeenCalled();
    expect(ready).not.toHaveBeenCalled();
    expect(result.outcome_status).toBe("waiting_user_action");
    expect(result.actions_required[0]).toMatchObject({ source: "job51", kind: "risk_locked", locked_until: locked.risk_locked_until });
  });

  it("persists a cooldown even when the adapter reports failed with a verification action", async () => {
    registry.register(fakeAdapter("job51", async () => ({
      status: "failed",
      items: [],
      error: "WAF challenge",
      action_required: actionRequired({
        source: "job51",
        kind: "verification_required",
        message: "请完成滑块验证",
        cooldown_minutes: 120,
      }),
    })));

    const result = await service().executeInput(input(["job51"]), ctx);

    expect(result.outcome_status).toBe("failed");
    expect(result.actions_required[0].locked_until).toBe("2026-12-05T12:00:00.000Z");
    expect((await state.get("job51"))?.risk_locked_until).toBe("2026-12-05T12:00:00.000Z");
  });

  it("compares a risk lock by instant even when now has a non-UTC offset", async () => {
    const spy = vi.fn(async () => ({ status: "completed" as const, items: [] }));
    registry.register(fakeAdapter("zhilian", spy));
    await state.put({
      source: "zhilian",
      consecutive_failures: 0,
      risk_locked_until: "2026-12-05T13:00:00.000Z",
      cursor: null,
      last_error: "",
      last_attempt_at: null,
      last_success_at: null,
      updated_at: "2026-12-05T10:00:00.000Z",
    });

    const result = await service().executeInput(input(["zhilian"]), {
      ...ctx,
      now: "2026-12-05T18:00:00+08:00",
    });

    expect(spy).not.toHaveBeenCalled();
    expect(result.actions_required[0]).toMatchObject({ source: "zhilian", kind: "risk_locked" });
  });

  it("links cross-source duplicates with also_seen_on and keeps both records", async () => {
    registry.register(fakeAdapter("shixiseng", async () => ({
      status: "completed",
      items: [raw({ source: "shixiseng", title: "AI 产品经理", company: "字节跳动有限公司", location: "上海", url: "https://www.shixiseng.com/intern/inn_same" })],
    })));
    registry.register(fakeAdapter("beisen", async () => ({
      status: "completed",
      items: [raw({ source: "beisen", title: "AI 产品经理", company: "字节跳动", location: "上海市", url: "https://jobs.bytedance.com/campus/position/7001/detail" })],
    })));

    const result = await service().executeInput(input(["shixiseng", "beisen"]), ctx);

    expect(result.created_count).toBe(2);
    const jobs = await store.all("job");
    expect(jobs).toHaveLength(2);
    const [a, b] = jobs;
    expect(a.canonical_key).toBe(b.canonical_key);
    expect(a.also_seen_on).toEqual([b.id]);
    expect(b.also_seen_on).toEqual([a.id]);
  });

  it("refreshes a manually saved same-platform URL instead of duplicating it", async () => {
    const url = "https://www.shixiseng.com/intern/inn_manual";
    const manual = await saveRecord(store, {
      type: "job",
      data: { company: "小红书", title: "前端实习生", city: "上海", url, source: "www.shixiseng.com", status: "saved", tags: ["手动收藏"] },
    }, ctx);
    registry.register(fakeAdapter("shixiseng", async () => ({
      status: "completed",
      items: [raw({ source: "shixiseng", source_job_id: "inn_manual", title: "前端实习生", company: "小红书", location: "上海", url, jd: "负责前端页面开发与性能优化，熟悉 React 与 TypeScript。" })],
    })));

    const result = await service().executeInput(input(["shixiseng"]), ctx);

    expect(result.created_count).toBe(0);
    expect(result.updated_count).toBe(1);
    const jobs = await store.all("job");
    expect(jobs).toHaveLength(1);
    expect(jobs[0].id).toBe(manual.record.id);
    expect(jobs[0].source).toBe("shixiseng");
    expect(jobs[0].source_job_id).toBe("inn_manual");
    expect(jobs[0].tags).toContain("手动收藏");
  });

  it("refreshes a placeholder manual record instead of duplicating it", async () => {
    const url = "https://www.shixiseng.com/intern/inn_placeholder_manual";
    await saveRecord(store, {
      type: "job",
      data: { company: "未知公司", title: "前端实习生", city: "上海", url, source: "www.shixiseng.com" },
    }, ctx);
    registry.register(fakeAdapter("shixiseng", async () => ({
      status: "completed",
      items: [raw({ source: "shixiseng", source_job_id: "inn_placeholder_manual", title: "前端实习生", company: "小红书", location: "上海", url })],
    })));

    const result = await service().executeInput(input(["shixiseng"]), ctx);

    expect(result.created_count).toBe(0);
    const jobs = await store.all("job");
    expect(jobs).toHaveLength(1);
    expect(jobs[0].company).toBe("小红书");
  });

  it("does not merge two sources that happen to report the same URL", async () => {
    const sharedUrl = "https://example.com/jobs/42";
    registry.register(fakeAdapter("shixiseng", async () => ({
      status: "completed",
      items: [raw({ source: "shixiseng", title: "产品实习生", company: "甲公司", location: "上海", url: sharedUrl })],
    })));
    registry.register(fakeAdapter("beisen", async () => ({
      status: "completed",
      items: [raw({ source: "beisen", title: "后端开发", company: "乙公司", location: "上海", url: sharedUrl })],
    })));

    const result = await service().executeInput(input(["shixiseng", "beisen"]), ctx);

    expect(result.created_count).toBe(2);
    const jobs = await store.all("job");
    expect(jobs).toHaveLength(2);
    expect(jobs.map((job) => job.source).sort()).toEqual(["beisen", "shixiseng"]);
  });

  it("keeps the 猎头 tag even when an anonymous job returns many tags", async () => {
    registry.register(fakeAdapter("liepin", async () => ({
      status: "completed",
      items: [raw({
        source: "liepin",
        title: "高级算法工程师",
        company: "某头部大厂",
        location: "北京",
        url: "https://www.liepin.com/a/20001.shtml",
        tags: Array.from({ length: 10 }, (_, index) => `标签${index + 1}`),
      })],
    })));

    await service({ enabled: () => true }).executeInput(input(["liepin"]), ctx);

    const job = (await store.all("job"))[0];
    expect(job.canonical_key).toBe("");
    expect(job.tags).toContain("猎头");
  });

  it("keeps two same-URL same-identity sources independent without self-links", async () => {
    const sharedUrl = "https://example.com/jobs/99";
    registry.register(fakeAdapter("shixiseng", async () => ({
      status: "completed",
      items: [raw({ source: "shixiseng", title: "AI 产品经理", company: "字节跳动", location: "上海", url: sharedUrl })],
    })));
    registry.register(fakeAdapter("beisen", async () => ({
      status: "completed",
      items: [raw({ source: "beisen", title: "AI 产品经理", company: "字节跳动", location: "上海", url: sharedUrl })],
    })));

    const result = await service().executeInput(input(["shixiseng", "beisen"]), ctx);

    expect(result.created_count).toBe(2);
    const jobs = await store.all("job");
    expect(jobs).toHaveLength(2);
    for (const job of jobs) {
      expect((job.also_seen_on ?? []) as number[]).not.toContain(job.id);
    }
  });

  it("never links anonymous headhunter companies across sources", async () => {
    registry.register(fakeAdapter("liepin", async () => ({
      status: "completed",
      items: [raw({ source: "liepin", title: "高级算法工程师", company: "某大型互联网公司", location: "北京", url: "https://www.liepin.com/a/10001.shtml" })],
    })));
    registry.register(fakeAdapter("boss", async () => ({
      status: "completed",
      items: [raw({ source: "boss", title: "高级算法工程师", company: "某大型互联网公司", location: "北京", url: "https://www.zhipin.com/job_detail/abc10001.html" })],
    })));

    await service({ consent: true, enabled: () => true }).executeInput(input(["liepin", "boss"]), ctx);

    const jobs = await store.all("job");
    expect(jobs).toHaveLength(2);
    for (const job of jobs) {
      expect(job.canonical_key).toBe("");
      expect(job.tags).toContain("猎头");
      expect(job.also_seen_on ?? []).toEqual([]);
    }
  });

  it("refreshes the same source item instead of creating a duplicate", async () => {
    const item = raw({
      source: "shixiseng",
      source_job_id: "inn_refresh",
      title: "前端实习生",
      company: "小红书",
      location: "上海",
      url: "https://www.shixiseng.com/intern/inn_refresh?from=search",
      jd: "第一版岗位描述：负责前端页面开发与交互优化。",
    });
    registry.register(fakeAdapter("shixiseng", async () => ({ status: "completed", items: [item] })));

    const svc = service();
    const first = await svc.executeInput(input(["shixiseng"]), ctx);
    expect(first.created_count).toBe(1);

    now = "2026-12-06T10:00:00.000Z";
    item.url = "https://www.shixiseng.com/intern/inn_refresh?from=other";
    item.jd = "更完整、更长的岗位描述：负责前端架构设计、性能优化与团队协作，熟悉 React 与 TypeScript。";
    const second = await svc.executeInput(input(["shixiseng"]), { ...ctx, now, today: "2026-12-06" });

    expect(second.created_count).toBe(0);
    expect(second.updated_count).toBe(1);
    const jobs = await store.all("job");
    expect(jobs).toHaveLength(1);
    expect(jobs[0].last_seen_at).toBe(now);
    expect(jobs[0].jd).toBe("更完整、更长的岗位描述：负责前端架构设计、性能优化与团队协作，熟悉 React 与 TypeScript。");
  });

  it("links cross-source peers when a placeholder refresh gains a canonical key", async () => {
    const bei = raw({
      source: "beisen",
      source_job_id: "bei-ai-pm",
      title: "AI 产品经理",
      company: "字节跳动",
      location: "上海",
      url: "https://jobs.bytedance.com/campus/position/8001/detail",
    });
    const shi = raw({
      source: "shixiseng",
      source_job_id: "inn_enrich",
      title: "AI 产品经理",
      company: "",
      location: "上海",
      url: "https://www.shixiseng.com/intern/inn_enrich",
    });
    registry.register(fakeAdapter("beisen", async () => ({ status: "completed", items: [bei] })));
    registry.register(fakeAdapter("shixiseng", async () => ({ status: "completed", items: [shi] })));
    const svc = service();

    await svc.executeInput(input(["beisen"]), ctx);
    await svc.executeInput(input(["shixiseng"]), ctx);
    const placeholder = (await store.all("job")).find((job) => job.source === "shixiseng")!;
    expect(placeholder.canonical_key).toBe("");

    now = "2026-12-06T10:00:00.000Z";
    shi.company = "字节跳动";
    await svc.executeInput(input(["shixiseng"]), { ...ctx, now, today: "2026-12-06" });

    const jobs = await store.all("job");
    expect(jobs).toHaveLength(2);
    const [a, b] = jobs;
    expect(a.canonical_key).toBe(b.canonical_key);
    expect(a.also_seen_on).toEqual([b.id]);
    expect(b.also_seen_on).toEqual([a.id]);
  });

  it("recomputes canonical_key when placeholder identity is replaced", async () => {
    const item = raw({
      source: "shixiseng",
      source_job_id: "inn_placeholder",
      title: "后端开发",
      company: "",
      location: "上海",
      url: "https://www.shixiseng.com/intern/inn_placeholder",
    });
    registry.register(fakeAdapter("shixiseng", async () => ({ status: "completed", items: [item] })));
    const svc = service();

    await svc.executeInput(input(["shixiseng"]), ctx);
    const first = (await store.all("job"))[0];
    expect(first.company).toBe("未知公司");
    expect(first.canonical_key).toBe("");

    now = "2026-12-06T10:00:00.000Z";
    item.company = "字节跳动";
    const second = await svc.executeInput(input(["shixiseng"]), { ...ctx, now, today: "2026-12-06" });

    expect(second.created_count).toBe(0);
    const refreshed = (await store.all("job"))[0];
    expect(refreshed.company).toBe("字节跳动");
    expect(String(refreshed.canonical_key)).toContain("字节跳动");
  });

  it("refreshes applied jobs without rolling status back or losing user content", async () => {
    const item = raw({
      source: "shixiseng",
      source_job_id: "inn_applied",
      title: "数据产品实习生",
      company: "美团",
      location: "北京",
      url: "https://www.shixiseng.com/intern/inn_applied",
      jd: "第一次抓到的岗位描述：负责数据产品需求分析与指标体系设计。",
    });
    registry.register(fakeAdapter("shixiseng", async () => ({ status: "completed", items: [item] })));
    const svc = service();

    await svc.executeInput(input(["shixiseng"]), ctx);
    const first = (await store.all("job"))[0];
    await saveRecord(store, {
      type: "job",
      id: first.id,
      data: { status: "applied", jd: "LONG JD", tags: [...(first.tags as string[]), "我的收藏"] },
    }, { actor: "你", now: "2026-12-05T11:00:00.000Z", today: "2026-12-05" });

    now = "2026-12-06T10:00:00.000Z";
    item.jd = "";
    item.list_summary_only = true;
    item.tags = ["新标签"];
    const second = await svc.executeInput(input(["shixiseng"]), { ...ctx, now, today: "2026-12-06" });

    expect(second.outcome_status).toBe("completed");
    expect(second.created_count).toBe(0);
    const refreshed = (await store.all("job"))[0];
    expect(refreshed.status).toBe("applied");
    expect(refreshed.jd).toBe("LONG JD");
    expect(refreshed.tags).toContain("我的收藏");
    expect(refreshed.tags).toContain("新标签");
    expect(refreshed.first_seen_at).toBe(first.first_seen_at);
    expect(refreshed.last_seen_at).toBe(now);
  });

  it("times out a hung source and still runs the next one", async () => {
    registry.register(fakeAdapter("shixiseng", async () => new Promise(() => undefined)));
    registry.register(fakeAdapter("beisen", async () => ({
      status: "completed",
      items: [raw({ source: "beisen", title: "测试开发", company: "快手", location: "北京", url: "https://zhaopin.kuaishou.cn/1" })],
    })));
    const svc = new AcquisitionService({
      store,
      registry,
      state,
      consent: () => true,
      sourceEnabled: () => true,
      now: () => now,
      sourceTimeoutMs: 1_000,
    });

    const started = Date.now();
    const result = await svc.executeInput(input(["shixiseng", "beisen"]), ctx);

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.source_results[0]).toMatchObject({ source: "shixiseng", status: "failed" });
    expect(result.source_results[0].error).toContain("超过");
    expect(result.source_results[1]).toMatchObject({ source: "beisen", status: "completed", created_count: 1 });
  });

  it("isolates a state-store failure for one source", async () => {
    registry.register(fakeAdapter("shixiseng", async () => ({ status: "completed", items: [] })));
    registry.register(fakeAdapter("beisen", async () => ({
      status: "completed",
      items: [raw({ source: "beisen", title: "前端开发", company: "字节跳动", location: "上海", url: "https://jobs.bytedance.com/2" })],
    })));
    const brokenState = new MemoryAcquisitionStateStore();
    const originalGet = brokenState.get.bind(brokenState);
    brokenState.get = async (source) => {
      if (source === "shixiseng") throw new Error("state db busy");
      return originalGet(source);
    };
    const svc = new AcquisitionService({
      store,
      registry,
      state: brokenState,
      consent: () => true,
      sourceEnabled: () => true,
      now: () => now,
    });

    const result = await svc.executeInput(input(["shixiseng", "beisen"]), ctx);

    expect(result.outcome_status).toBe("partial");
    expect(result.source_results[0]).toMatchObject({ source: "shixiseng", status: "failed" });
    expect(result.source_results[0].warnings.join("")).toContain("已隔离");
    expect(result.source_results[1]).toMatchObject({ source: "beisen", status: "completed", created_count: 1 });
  });

  it("sanitizes legacy whitespace tags and respects tags_muted on refresh", async () => {
    const item = raw({
      source: "shixiseng",
      source_job_id: "inn_tags",
      title: "测试实习生",
      company: "美团",
      location: "北京",
      url: "https://www.shixiseng.com/intern/inn_tags",
    });
    registry.register(fakeAdapter("shixiseng", async () => ({ status: "completed", items: [item] })));
    const svc = service();
    await svc.executeInput(input(["shixiseng"]), ctx);
    const first = (await store.all("job"))[0];
    await store.put("job", {
      ...first,
      tags: [" x ", "旧标签"],
      tags_muted: ["旧标签"],
    }, { id: first.id, now: ctx.now });

    now = "2026-12-06T10:00:00.000Z";
    item.tags = ["旧标签", "新标签", "正常标签"];
    const second = await svc.executeInput(input(["shixiseng"]), { ...ctx, now, today: "2026-12-06" });

    expect(second.outcome_status).toBe("completed");
    const refreshed = (await store.all("job"))[0];
    expect(refreshed.tags).not.toContain(" x ");
    expect(refreshed.tags).not.toContain("旧标签");
    expect(refreshed.tags).toContain("新标签");
    expect(refreshed.tags).toContain("正常标签");
  });

  it("persists adapter cursors and failure state", async () => {
    registry.register(fakeAdapter("feishu", async () => ({
      status: "completed",
      items: [],
      cursor: "page-2",
    })));

    await service().executeInput(input(["feishu"]), ctx);
    expect((await state.get("feishu"))?.cursor).toBe("page-2");

    registry.register(fakeAdapter("moka", async () => {
      throw new Error("tenant 404");
    }));
    await service().executeInput(input(["moka"]), ctx);
    const failedState = await state.get("moka");
    expect(failedState?.consecutive_failures).toBe(1);
    expect(failedState?.last_error).toContain("tenant 404");
  });

  it("does not retry a source while its circuit breaker is open", async () => {
    const spy = vi.fn(async () => {
      throw new Error("boom");
    });
    registry.register(fakeAdapter("moka", spy));
    const svc = service();

    await svc.executeInput(input(["moka"]), ctx);
    await svc.executeInput(input(["moka"]), ctx);
    await svc.executeInput(input(["moka"]), ctx);
    const fourth = await svc.executeInput(input(["moka"]), ctx);

    expect(fourth.outcome_status).toBe("failed");
    expect(fourth.source_results[0].warnings.join("")).toContain("连续失败");
    expect(spy).toHaveBeenCalledTimes(3);
  });
});
