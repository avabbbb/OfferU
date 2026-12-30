// 回归：2026-12-05 香港时间 01:17 跑 `offeru context`，today 报成 12-04。
// 根因是「今天」按进程时区（容器里是 UTC）算，而不是用户所在时区。
// 约定：今天 / 当前墙钟按 OFFERU_TZ → TZ → Intl 解析出的用户时区计算，并在 context 里暴露 timezone；
// 存储用的 toISOString() UTC 时间戳不动。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addDays, computeNextRunIso, nowIso, setUserTimeZone, todayIso, userTimeZone } from "@offeru/core";
import { ensureBundledCli, runBundledCli } from "./helpers/fast-cli";

const HK_0117 = new Date("2026-12-04T17:17:00Z"); // 香港 2026-12-05 01:17
const dirs: string[] = [];
const saved = process.env.OFFERU_TZ;

beforeAll(async () => {
  await ensureBundledCli();
});
beforeEach(() => {
  setUserTimeZone(null);
});
afterEach(() => {
  if (saved === undefined) delete process.env.OFFERU_TZ;
  else process.env.OFFERU_TZ = saved;
  vi.useRealTimers();
});
afterAll(() => {
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

describe("用户时区下的今天", () => {
  it("OFFERU_TZ=Asia/Hong_Kong：UTC 12-04 17:17 是香港 12-05", () => {
    process.env.OFFERU_TZ = "Asia/Hong_Kong";
    expect(userTimeZone()).toBe("Asia/Hong_Kong");
    expect(todayIso(HK_0117)).toBe("2026-12-05");
    expect(nowIso(HK_0117)).toBe("2026-12-05T01:17:00");
  });

  it("OFFERU_TZ=America/Los_Angeles：同一时刻还是 12-04 上午", () => {
    process.env.OFFERU_TZ = "America/Los_Angeles";
    expect(todayIso(HK_0117)).toBe("2026-12-04");
    expect(nowIso(HK_0117)).toBe("2026-12-04T09:17:00");
  });

  it("无效的 OFFERU_TZ 不抛错，回退到一个可用时区", () => {
    process.env.OFFERU_TZ = "Mars/Olympus_Mons";
    const tz = userTimeZone();
    expect(tz).not.toBe("Mars/Olympus_Mons");
    expect(() => new Intl.DateTimeFormat("en-US", { timeZone: tz })).not.toThrow();
    expect(todayIso(HK_0117)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("addDays 是纯日历运算，跨年、跨时区都不漂", () => {
    for (const tz of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "Asia/Hong_Kong", "UTC"]) {
      process.env.OFFERU_TZ = tz;
      expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
      expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
      expect(addDays("2026-12-05", 0)).toBe("2026-12-05");
    }
  });

  it("定时任务下次运行按用户墙钟算：带 Z 的时刻先换成用户时区", () => {
    process.env.OFFERU_TZ = "Asia/Hong_Kong";
    expect(computeNextRunIso({ cadence: "daily", time_of_day: "09:00" }, "2026-12-04T17:17:00Z")).toBe("2026-12-05T09:00");
    expect(computeNextRunIso({ cadence: "daily", time_of_day: "09:00" }, "2026-12-05T01:17:00")).toBe("2026-12-05T09:00");
    expect(computeNextRunIso({ cadence: "weekdays", time_of_day: "09:00" }, "2026-12-05T10:00:00")).toBe("2026-12-07T09:00");
    expect(computeNextRunIso({ cadence: "interval_hours", time_of_day: "09:00", interval_hours: 6 }, "2026-12-05T22:30:00")).toBe("2026-12-06T04:30");
  });

  it("CLI context：香港 01:17 的 today 是 12-05，并带出 timezone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "offeru-tz-"));
    dirs.push(dir);
    vi.useFakeTimers({ toFake: ["Date"], now: HK_0117 });
    const result = await runBundledCli(dir, ["context"], { OFFERU_TZ: "Asia/Hong_Kong" });
    vi.useRealTimers();
    expect(result.code, result.err).toBe(0);
    const pack = JSON.parse(result.out);
    expect(pack.today).toBe("2026-12-05");
    expect(pack.timezone).toBe("Asia/Hong_Kong");
    expect(String(pack.generated_at).startsWith("2026-12-05T01:17")).toBe(true);
  });
});
