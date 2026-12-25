import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";

import {
  AcquisitionService,
  AcquisitionSourceRegistry,
  MemoryAcquisitionStateStore,
  MIN_FULL_JD_LENGTH,
  SPAM_JD_MIN_LENGTH,
  jobUrlKey,
  saveRecord,
  sourceDefinition,
  validateAcquisitionInput,
  type AcquisitionRunContext,
  type AcquisitionState,
  type BoardTraffic,
  type CoreContext,
  type JobSourceAdapter,
  type RawJob,
  type TenantHealth,
} from "@offeru/core";
import { MemoryCoreStore } from "../../packages/sync/src/memory-store";

import { SqliteAcquisitionStateStore } from "../src/acquisition-state-store";
import { CdpConnection, NativeCdpPage, type CdpSocket } from "../src/routes/companion/acquisition/board/native-cdp-driver";

const ctx: CoreContext = { actor: "agent", now: "2026-12-05T10:00:00.000Z", today: "2026-12-05" };
const LONG_JD = "岗位职责：负责公司核心产品的后端系统设计与开发，参与高并发分布式架构的演进，持续优化系统性能与稳定性，要求熟悉 TypeScript、Node.js 与关系型数据库，具备良好的沟通能力和团队协作精神。";

function raw(partial: Partial<RawJob> & { source: RawJob["source"]; title: string; company: string; url: string }): RawJob {
  return { ...partial };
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

function fakeAdapter(
  id: JobSourceAdapter["id"],
  fetch: JobSourceAdapter["fetch"],
): JobSourceAdapter {
  const definition = sourceDefinition(id)!;
  return { id, label: definition.label, capabilities: definition.capabilities, fetch };
}

function fakeSocket(handler: (method: string, params: Record<string, unknown>) => { result?: unknown; hang?: boolean }): CdpSocket {
  const ws: CdpSocket = {
    readyState: 1,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data: string) {
      const message = JSON.parse(data) as { id: number; method: string; params?: Record<string, unknown> };
      const reply = handler(message.method, message.params ?? {});
      if (reply.hang) return;
      queueMicrotask(() => {
        ws.onmessage?.({ data: JSON.stringify({ id: message.id, result: reply.result ?? {} }) });
      });
    },
    close() {
      ws.readyState = 3;
    },
  };
  return ws;
}

describe("AcquisitionService shared core contract", () => {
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

  function service(options: { sourceTimeoutMs?: number } = {}) {
    return new AcquisitionService({
      store,
      registry,
      state,
      consent: () => true,
      sourceEnabled: () => true,
      now: () => now,
      sourceTimeoutMs: options.sourceTimeoutMs,
    });
  }

  it("preloads known_keys, deadline_at, source_state and state-store wrappers before adapter.fetch", async () => {
    const knownUrl = "https://www.shixiseng.com/intern/inn_known";
    await saveRecord(store, {
      type: "job",
      data: {
        title: "后端开发实习生",
        company: "字节跳动",
        city: "上海",
        url: knownUrl,
        source: "shixiseng",
        source_job_id: "inn_known",
        jd: "负责后端服务开发与维护，熟悉 Node.js 与数据库。",
      },
    }, ctx);

    let captured: AcquisitionRunContext | null = null;
    registry.register(fakeAdapter("shixiseng", async (_input, runCtx) => {
      captured = runCtx;
      return { status: "completed", items: [] };
    }));

    const priorState: AcquisitionState = {
      source: "shixiseng",
      consecutive_failures: 1,
      risk_locked_until: null,
      cursor: "page-2",
      last_error: "temporary timeout",
      last_attempt_at: "2026-12-05T09:00:00.000Z",
      last_success_at: null,
      updated_at: "2026-12-05T09:00:00.000Z",
    };
    await state.put(priorState);

    const svc = service({ sourceTimeoutMs: 120_000 });
    const started = Date.now();
    const result = await svc.executeInput(input(["shixiseng"]), ctx);
    const finished = Date.now();

    expect(result.outcome_status).toBe("completed");
    expect(captured).not.toBeNull();
    const runCtx = captured as unknown as AcquisitionRunContext;
    const keys = [...(runCtx.known_keys ?? [])];
    expect(keys).toContain(jobUrlKey(knownUrl));
    expect(keys).toContain("shixiseng:inn_known");
    expect(keys).toContain("inn_known");
    expect(typeof runCtx.deadline_at).toBe("number");
    expect(runCtx.deadline_at!).toBeGreaterThanOrEqual(started + 120_000 - 30_000);
    expect(runCtx.deadline_at!).toBeLessThanOrEqual(finished + 120_000 - 30_000);
    expect(runCtx.source_state).toEqual(priorState);

    expect(runCtx.tenant_health).toBeDefined();
    const health: TenantHealth = {
      key: "beisen:tenant-a",
      failures: 2,
      cooldown_until: "2026-12-05T10:15:00.000Z",
      last_error: "HTTP 429",
      updated_at: now,
    };
    await runCtx.tenant_health!.put(health);
    expect(await state.getTenantHealth("beisen:tenant-a")).toEqual(health);

    expect(runCtx.board_traffic).toBeDefined();
    const traffic: BoardTraffic = {
      source: "boss",
      daily_day: "2026-12-05",
      daily_ops: 16,
      manual_resume_required: true,
      updated_at: now,
    };
    await runCtx.board_traffic!.put(traffic);
    expect(await state.getBoardTraffic("boss")).toEqual(traffic);
  });

  it("rejects short or boilerplate-only JDs with skipped_missing_jd and a visible warning", async () => {
    expect(MIN_FULL_JD_LENGTH).toBe(15);
    registry.register(fakeAdapter("shixiseng", async () => ({
      status: "completed",
      items: [
        raw({
          source: "shixiseng",
          title: "太短岗位",
          company: "甲公司",
          url: "https://www.shixiseng.com/intern/inn_short",
          jd: "太短了",
        }),
        raw({
          source: "shixiseng",
          title: "只有标题行",
          company: "乙公司",
          url: "https://www.shixiseng.com/intern/inn_labels",
          jd: "岗位职责：\n任职要求：\n工作内容：\n职位描述：",
        }),
      ],
    })));

    const result = await service().executeInput(input(["shixiseng"]), ctx);

    expect(result.created_count).toBe(0);
    expect(result.total_fetched).toBe(2);
    expect(result.skipped_count).toBe(0);
    expect(result.skipped_missing_jd).toBe(2);
    expect(result.source_results[0].skipped_missing_jd).toBe(2);
    expect(result.warnings.join("")).toContain("正文缺失");
    expect(result.warnings.join("")).toContain("2");
    expect(await store.all("job")).toHaveLength(0);
  });

  it("accepts JDs at or above 15 characters and the real Beisen live-page1 fixture JD", async () => {
    const fixturePath = new URL("./fixtures/acquisition/beisen/live-page1.json", import.meta.url);
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      Data: Array<{ JobAdName: string; Duty: string; Require: string }>;
    };
    const row = fixture.Data[0];
    const fixtureJd = [row.Duty, row.Require].filter(Boolean).join("\n");
    expect(fixtureJd.length).toBeGreaterThanOrEqual(15);

    registry.register(fakeAdapter("shixiseng", async () => ({
      status: "completed",
      items: [
        raw({
          source: "shixiseng",
          title: "前端开发实习生",
          company: "字节跳动",
          url: "https://www.shixiseng.com/intern/inn_full15",
          jd: "负责Web前端页面开发与性能优化",
        }),
      ],
    })));
    const shixiseng = await service().executeInput(input(["shixiseng"]), ctx);
    expect(shixiseng.created_count).toBe(1);
    expect(shixiseng.skipped_missing_jd).toBe(0);

    registry.register(fakeAdapter("beisen", async () => ({
      status: "completed",
      items: [
        raw({
          source: "beisen",
          title: row.JobAdName,
          company: "美团",
          location: "北京",
          url: "https://meituan.zhiye.com/social/detail?jobAdId=190853050",
          jd: fixtureJd,
        }),
      ],
    })));
    const beisen = await service().executeInput(input(["beisen"]), ctx);
    expect(beisen.created_count).toBe(1);
    expect(beisen.skipped_missing_jd).toBe(0);

    const jobs = await store.all("job");
    expect(jobs).toHaveLength(2);
    const beisenJob = jobs.find((job) => job.source === "beisen");
    expect(beisenJob?.jd).toBe(fixtureJd);
  });

  it("drops closed jobs and reports skipped_closed", async () => {
    registry.register(fakeAdapter("shixiseng", async () => ({
      status: "completed",
      items: [
        raw({
          source: "shixiseng",
          title: "已下架岗位",
          company: "甲公司",
          url: "https://www.shixiseng.com/intern/inn_closed",
          jd: "负责前端页面开发与性能优化，熟悉 React 与 TypeScript。",
          closed: true,
        }),
        raw({
          source: "shixiseng",
          title: "在招岗位",
          company: "乙公司",
          url: "https://www.shixiseng.com/intern/inn_open",
          jd: "负责后端服务开发与性能优化，熟悉 Node.js 与数据库。",
        }),
      ],
    })));

    const result = await service().executeInput(input(["shixiseng"]), ctx);

    expect(result.created_count).toBe(1);
    expect(result.total_fetched).toBe(2);
    expect(result.skipped_closed).toBe(1);
    expect(result.source_results[0].skipped_closed).toBe(1);
    expect(result.skipped_count).toBe(0);
    expect(result.warnings.join("")).toContain("已关闭");
    const jobs = await store.all("job");
    expect(jobs).toHaveLength(1);
    expect(jobs[0].url).toBe("https://www.shixiseng.com/intern/inn_open");
  });

  it("keeps list_summary_only jobs with empty jd and propagates lean fields + tag", async () => {
    registry.register(fakeAdapter("zhilian", async () => ({
      status: "completed",
      items: [
        raw({
          source: "zhilian",
          title: "产品经理",
          company: "智联测试公司",
          location: "北京",
          url: "https://www.zhaopin.com/jobdetail/CC123456789J001.html",
          jd: "",
          list_summary_only: true,
          salary_raw: "20-30K·14薪",
          salary_obfuscated: true,
          address: "北京市海淀区中关村",
        }),
      ],
    })));

    const result = await service().executeInput(input(["zhilian"]), ctx);

    expect(result.created_count).toBe(1);
    expect(result.skipped_missing_jd).toBe(0);
    expect(result.warnings.join("")).not.toContain("正文缺失");
    const jobs = await store.all("job");
    expect(jobs).toHaveLength(1);
    expect(jobs[0].jd).toBe("");
    expect(jobs[0].list_summary_only).toBe(true);
    expect(jobs[0].tags).toContain("仅列表摘要");
    expect(jobs[0].salary_raw).toBe("20-30K·14薪");
    expect(jobs[0].salary_obfuscated).toBe(true);
    expect(jobs[0].address).toBe("北京市海淀区中关村");
  });

  it("flags cross-company identical-body jobs with 疑似模板JD and a warning", async () => {
    expect(SPAM_JD_MIN_LENGTH).toBe(80);
    const variant = LONG_JD
      .replace(/[，。、：]/g, " ")
      .replace(/TypeScript/, "typescript")
      .replace(/Node\.js/, "NODE JS")
      .replace(/ /g, "\n ")
      .trim();
    expect(variant).not.toBe(LONG_JD);
    expect(variant.length).toBeGreaterThanOrEqual(80);

    registry.register(fakeAdapter("shixiseng", async () => ({
      status: "completed",
      items: [
        raw({
          source: "shixiseng",
          title: "后端开发实习生",
          company: "甲公司",
          url: "https://www.shixiseng.com/intern/inn_spam_a",
          jd: LONG_JD,
        }),
        raw({
          source: "shixiseng",
          title: "后端开发实习生",
          company: "乙公司",
          url: "https://www.shixiseng.com/intern/inn_spam_b",
          jd: variant,
        }),
      ],
    })));

    const result = await service().executeInput(input(["shixiseng"]), ctx);

    expect(result.created_count).toBe(2);
    const warning = result.warnings.join("");
    expect(warning).toContain("跨公司");
    expect(warning).toContain("指纹");
    expect(warning).toContain("1");
    const jobs = await store.all("job");
    const first = jobs.find((job) => job.company === "甲公司")!;
    const second = jobs.find((job) => job.company === "乙公司")!;
    expect(first.tags).not.toContain("疑似模板JD");
    expect(second.tags).toContain("疑似模板JD");
    expect((second.tags as string[]).length).toBeLessThanOrEqual(12);
  });

  it("does not flag legal-name variants of the same company as cross-company clones", async () => {
    registry.register(fakeAdapter("shixiseng", async () => ({
      status: "completed",
      items: [
        raw({
          source: "shixiseng",
          title: "后端开发实习生",
          company: "字节跳动",
          url: "https://www.shixiseng.com/intern/inn_legal_variant_a",
          jd: LONG_JD,
        }),
        raw({
          source: "shixiseng",
          title: "后端开发实习生",
          company: "字节跳动有限公司",
          url: "https://www.shixiseng.com/intern/inn_legal_variant_b",
          jd: LONG_JD,
        }),
      ],
    })));

    const result = await service().executeInput(input(["shixiseng"]), ctx);

    expect(result.created_count).toBe(2);
    expect(result.warnings.join("")).not.toContain("跨公司");
    const jobs = await store.all("job");
    expect(jobs).toHaveLength(2);
    for (const job of jobs) expect(job.tags).not.toContain("疑似模板JD");
  });

  it("flags against previously stored fingerprints while ignoring same-company repeats", async () => {
    registry.register(fakeAdapter("shixiseng", async () => ({
      status: "completed",
      items: [
        raw({
          source: "shixiseng",
          title: "后端开发实习生",
          company: "甲公司",
          url: "https://www.shixiseng.com/intern/inn_existing_a",
          jd: LONG_JD,
        }),
      ],
    })));
    const svc = service();
    const first = await svc.executeInput(input(["shixiseng"]), ctx);
    expect(first.created_count).toBe(1);
    expect(first.warnings.join("")).not.toContain("跨公司");

    registry.register(fakeAdapter("shixiseng", async () => ({
      status: "completed",
      items: [
        raw({
          source: "shixiseng",
          title: "后端开发实习生",
          company: "丙公司",
          url: "https://www.shixiseng.com/intern/inn_existing_c",
          jd: LONG_JD,
        }),
      ],
    })));
    now = "2026-12-06T10:00:00.000Z";
    const second = await svc.executeInput(input(["shixiseng"]), { ...ctx, now, today: "2026-12-06" });
    expect(second.created_count).toBe(1);
    expect(second.warnings.join("")).toContain("跨公司");
    const stored = (await store.all("job")).find((job) => job.company === "丙公司")!;
    expect(stored.tags).toContain("疑似模板JD");
  });

  it("does not flag same-company repeats with identical long JDs", async () => {
    registry.register(fakeAdapter("shixiseng", async () => ({
      status: "completed",
      items: [
        raw({
          source: "shixiseng",
          title: "后端开发实习生",
          company: "甲公司",
          url: "https://www.shixiseng.com/intern/inn_same_1",
          jd: LONG_JD,
        }),
        raw({
          source: "shixiseng",
          title: "后端开发工程师",
          company: "甲公司",
          url: "https://www.shixiseng.com/intern/inn_same_2",
          jd: LONG_JD,
        }),
      ],
    })));

    const result = await service().executeInput(input(["shixiseng"]), ctx);

    expect(result.created_count).toBe(2);
    expect(result.warnings.join("")).not.toContain("跨公司");
    const jobs = await store.all("job");
    expect(jobs).toHaveLength(2);
    for (const job of jobs) expect(job.tags).not.toContain("疑似模板JD");
  });
});

describe("AcquisitionStateStore tenant health & board traffic", () => {
  const health: TenantHealth = {
    key: "beisen:meituan",
    failures: 2,
    cooldown_until: "2026-12-05T10:15:00.000Z",
    last_error: "HTTP 429",
    updated_at: ctx.now,
  };
  const traffic: BoardTraffic = {
    source: "boss",
    daily_day: "2026-12-05",
    daily_ops: 16,
    manual_resume_required: true,
    updated_at: ctx.now,
  };

  it("round-trips tenant health and board traffic in MemoryAcquisitionStateStore", async () => {
    const memory = new MemoryAcquisitionStateStore();
    await memory.putTenantHealth(health);
    const storedHealth = await memory.getTenantHealth(health.key);
    expect(storedHealth).toEqual(health);
    storedHealth!.failures = 99;
    expect((await memory.getTenantHealth(health.key))?.failures).toBe(2);
    expect(await memory.getTenantHealth("missing")).toBeNull();

    await memory.putBoardTraffic(traffic);
    const storedTraffic = await memory.getBoardTraffic("boss");
    expect(storedTraffic).toEqual(traffic);
    storedTraffic!.daily_ops = 0;
    expect((await memory.getBoardTraffic("boss"))?.daily_ops).toBe(16);
    expect(await memory.getBoardTraffic("zhilian")).toBeNull();
  });

  it("persists SQLite tenant health and board traffic across store re-instantiation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "offeru-b0-state-"));
    const file = join(dir, "state.db");
    try {
      const db = new DatabaseSync(file);
      try {
        const store = new SqliteAcquisitionStateStore(db);
        await store.putTenantHealth(health);
        await store.putBoardTraffic(traffic);
        expect(await new SqliteAcquisitionStateStore(db).getTenantHealth(health.key)).toEqual(health);
        expect(await new SqliteAcquisitionStateStore(db).getBoardTraffic("boss")).toEqual(traffic);
      } finally {
        db.close();
      }

      const reopened = new DatabaseSync(file);
      try {
        const store = new SqliteAcquisitionStateStore(reopened);
        expect(await store.getTenantHealth(health.key)).toEqual(health);
        expect(await store.getBoardTraffic("boss")).toEqual(traffic);

        const updatedHealth: TenantHealth = {
          ...health,
          failures: 3,
          cooldown_until: "2026-12-05T12:00:00.000Z",
          last_error: "verification challenge",
          updated_at: "2026-12-05T10:30:00.000Z",
        };
        await store.putTenantHealth(updatedHealth);
        expect(await store.getTenantHealth(health.key)).toEqual(updatedHealth);

        const updatedTraffic: BoardTraffic = {
          source: "boss",
          daily_day: "2026-12-06",
          daily_ops: 0,
          manual_resume_required: false,
          updated_at: "2026-12-06T00:00:00.000Z",
        };
        await store.putBoardTraffic(updatedTraffic);
        expect(await store.getBoardTraffic("boss")).toEqual(updatedTraffic);
        expect(await store.getTenantHealth("missing")).toBeNull();
        expect(await store.getBoardTraffic("zhilian")).toBeNull();
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("NativeCdpPage.waitForSelector", () => {
  it("polls hasSelector until the selector appears and resolves true", async () => {
    let queries = 0;
    const socket = fakeSocket((method) => {
      if (method === "DOM.getDocument") return { result: { root: { nodeId: 1 } } };
      if (method === "DOM.querySelector") {
        queries += 1;
        return { result: { nodeId: queries >= 3 ? 9 : 0 } };
      }
      return { result: {} };
    });
    const conn = new CdpConnection("ws://fake", { socket: () => socket });
    try {
      await conn.ready();
      const page = new NativeCdpPage(conn, "about:blank");
      const started = Date.now();
      await expect(page.waitForSelector(".job-sec-text", 1_000, 20)).resolves.toBe(true);
      expect(queries).toBeGreaterThanOrEqual(3);
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      conn.close();
    }
  });

  it("resolves false on timeout for both never-found and slow hasSelector", async () => {
    let queries = 0;
    const missing = fakeSocket((method) => {
      if (method === "DOM.getDocument") return { result: { root: { nodeId: 1 } } };
      if (method === "DOM.querySelector") {
        queries += 1;
        return { result: { nodeId: 0 } };
      }
      return { result: {} };
    });
    const conn = new CdpConnection("ws://fake-missing", { socket: () => missing });
    try {
      await conn.ready();
      const page = new NativeCdpPage(conn, "about:blank");
      const started = Date.now();
      await expect(page.waitForSelector(".never", 120, 20)).resolves.toBe(false);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(queries).toBeGreaterThanOrEqual(1);
    } finally {
      conn.close();
    }

    const hanging = fakeSocket((method) => {
      if (method === "DOM.getDocument") return { result: { root: { nodeId: 1 } } };
      if (method === "DOM.querySelector") return { hang: true };
      return { result: {} };
    });
    const slowConn = new CdpConnection("ws://fake-slow", { socket: () => hanging });
    try {
      await slowConn.ready();
      const page = new NativeCdpPage(slowConn, "about:blank");
      const started = Date.now();
      await expect(page.waitForSelector(".hang", 120, 20)).resolves.toBe(false);
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      slowConn.close();
    }
  });
});
