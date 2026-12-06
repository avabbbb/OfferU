// 跟进 617bf153：「今天」按用户时区算，但时区只能靠环境变量（OFFERU_TZ / TZ）给，
// 远端 Agent / 容器里常是 UTC，用户没法在档案或设置里改。
// 约定：档案 profile.timezone（IANA 名）是用户显式设置，优先级最高：
//   档案 profile.timezone → OFFERU_TZ → TZ → 系统默认（Intl）→ UTC
// 每个入口（CLI、HTTP/companion、浏览器版、Agent 工具）启动和每次调用都按档案同步；改了立即生效。
// context 里带 timezone_source：profile | env | system | default。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  saveRecord,
  setUserTimeZone,
  syncUserTimeZoneFromStore,
  todayIso,
  userTimeZone,
  userTimeZoneSource,
} from "@offeru/core";

import { createApp } from "../src/app";
import { SqliteCoreStore } from "../src/store";
import { ensureBundledCli, runBundledCli } from "./helpers/fast-cli";

const HK_0117 = new Date("2026-12-04T17:17:00Z"); // 香港 2026-12-05 01:17
const ctx = { actor: "你", now: "2026-12-05T01:17:00", today: "2026-12-05" };
const savedEnv = { OFFERU_TZ: process.env.OFFERU_TZ, TZ: process.env.TZ };
const dirs: string[] = [];
let store: SqliteCoreStore;

function restoreEnv() {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

beforeAll(async () => {
  await ensureBundledCli();
});
beforeEach(() => {
  store = new SqliteCoreStore(":memory:");
  setUserTimeZone(null);
});
afterEach(() => {
  store.close();
  setUserTimeZone(null);
  restoreEnv();
  vi.useRealTimers();
});
afterAll(() => {
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

describe("时区来源 timezone_source", () => {
  it("OFFERU_TZ → env；setUserTimeZone → profile；清掉回到 env", () => {
    process.env.OFFERU_TZ = "America/Los_Angeles";
    expect(userTimeZoneSource()).toBe("env");
    expect(setUserTimeZone("Asia/Hong_Kong")).toBe(true);
    expect(userTimeZone()).toBe("Asia/Hong_Kong");
    expect(userTimeZoneSource()).toBe("profile");
    setUserTimeZone(null);
    expect(userTimeZone()).toBe("America/Los_Angeles");
    expect(userTimeZoneSource()).toBe("env");
  });

  it("没有 OFFERU_TZ / TZ 时来源是 system 或 default", () => {
    delete process.env.OFFERU_TZ;
    delete process.env.TZ;
    expect(["system", "default"]).toContain(userTimeZoneSource());
  });
});

describe("档案里的 timezone", () => {
  it("无效的 IANA 名被拒，中文报错，不写入", async () => {
    await expect(saveRecord(store, { type: "profile", data: { timezone: "Mars/Olympus_Mons" } }, ctx))
      .rejects.toThrow(/时区.*Mars\/Olympus_Mons|Mars\/Olympus_Mons.*时区/);
    await expect(saveRecord(store, { type: "profile", data: { timezone: 8 } }, ctx)).rejects.toThrow(/时区/);
    expect(await store.first("profile")).toBeNull();
  });

  it("保存后立即生效，并压过 OFFERU_TZ；清空后回到环境变量", async () => {
    process.env.OFFERU_TZ = "America/Los_Angeles";
    expect(todayIso(HK_0117)).toBe("2026-12-04");
    await saveRecord(store, { type: "profile", data: { name: "测试", timezone: " Asia/Hong_Kong " } }, ctx);
    expect((await store.first("profile"))?.timezone).toBe("Asia/Hong_Kong");
    expect(userTimeZone()).toBe("Asia/Hong_Kong");
    expect(userTimeZoneSource()).toBe("profile");
    expect(todayIso(HK_0117)).toBe("2026-12-05");

    await saveRecord(store, { type: "profile", data: { timezone: null } }, ctx);
    expect((await store.first("profile"))?.timezone).toBeUndefined();
    expect(userTimeZone()).toBe("America/Los_Angeles");
    expect(userTimeZoneSource()).toBe("env");
  });

  it("syncUserTimeZoneFromStore 按档案同步（启动时用）", async () => {
    process.env.OFFERU_TZ = "UTC";
    await store.put("profile", { name: "测试", timezone: "Asia/Hong_Kong" }, { now: ctx.now });
    setUserTimeZone(null);
    expect(userTimeZone()).toBe("UTC");
    expect(await syncUserTimeZoneFromStore(store)).toBe("Asia/Hong_Kong");
    expect(userTimeZoneSource()).toBe("profile");

    const empty = new SqliteCoreStore(":memory:");
    expect(await syncUserTimeZoneFromStore(empty)).toBeNull();
    empty.close();
    expect(userTimeZone()).toBe("UTC");
    expect(userTimeZoneSource()).toBe("env");
  });
});

describe("入口都按档案时区", () => {
  it("HTTP：/api/tools/save 存时区后，byoa context 给出 timezone 与 timezone_source=profile", async () => {
    process.env.OFFERU_TZ = "UTC";
    const app = createApp({ store, runtime: "node", storage: "sqlite", llm: () => null });
    const before = await (await app.request("/api/agent/byoa/context")).json() as Record<string, unknown>;
    expect(before.timezone).toBe("UTC");
    expect(before.timezone_source).toBe("env");

    const bad = await app.request("/api/tools/save", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "profile", data: { timezone: "Hong Kong" } }),
    });
    expect(bad.status).toBe(400);
    expect(String(((await bad.json()) as Record<string, unknown>).detail ?? "")).toMatch(/时区/);

    const ok = await app.request("/api/tools/save", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "profile", data: { timezone: "Asia/Hong_Kong" } }),
    });
    expect(ok.status).toBe(200);
    const after = await (await app.request("/api/agent/byoa/context")).json() as Record<string, unknown>;
    expect(after.timezone).toBe("Asia/Hong_Kong");
    expect(after.timezone_source).toBe("profile");
  });

  it("HTTP：另一个进程改了档案（直接写库），下一次请求就同步", async () => {
    process.env.OFFERU_TZ = "UTC";
    const app = createApp({ store, runtime: "node", storage: "sqlite", llm: () => null });
    await store.put("profile", { timezone: "America/Los_Angeles" }, { now: ctx.now });
    const pack = await (await app.request("/api/agent/byoa/context")).json() as Record<string, unknown>;
    expect(pack.timezone).toBe("America/Los_Angeles");
    expect(pack.timezone_source).toBe("profile");
  });

  it("CLI：tool save 存时区，TZ=UTC 下 context 的 today / timezone / timezone_source 跟档案走", async () => {
    const dir = mkdtempSync(join(tmpdir(), "offeru-tzp-"));
    dirs.push(dir);
    delete process.env.OFFERU_TZ;
    const bad = await runBundledCli(dir, ["tool", "save", JSON.stringify({ type: "profile", data: { timezone: "UTC+8" } })], { TZ: "UTC" });
    expect(bad.code).toBe(1);
    expect(JSON.parse(bad.out).error).toMatch(/时区/);

    const saved = await runBundledCli(dir, ["tool", "save", JSON.stringify({ type: "profile", data: { timezone: "Asia/Hong_Kong" } })], { TZ: "UTC" });
    expect(saved.code, saved.out + saved.err).toBe(0);
    setUserTimeZone(null); // 模拟新进程：全靠启动时读档案

    vi.useFakeTimers({ toFake: ["Date"], now: HK_0117 });
    const result = await runBundledCli(dir, ["context"], { TZ: "UTC" });
    vi.useRealTimers();
    expect(result.code, result.err).toBe(0);
    const pack = JSON.parse(result.out);
    expect(pack.today).toBe("2026-12-05");
    expect(pack.timezone).toBe("Asia/Hong_Kong");
    expect(pack.timezone_source).toBe("profile");
  });
});
