// W4-1：默认数据目录不能跟着启动时的 cwd 走（Lite / 源码 / offeru tool 与桌面版读同一个库）。
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { appDataDir, dataDir, dbPath, defaultDataRoot } from "../src/paths";

const saved = { OFFERU_DATA_DIR: process.env.OFFERU_DATA_DIR, OFFERU_DB_PATH: process.env.OFFERU_DB_PATH };
afterEach(() => { for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : (process.env[key] = value); });
const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

describe("默认数据目录", () => {
  it("不随 cwd 变化：在两个不同目录下得到同一个 offeru.db（仓库里的 backend-ts/.data）；OFFERU_DATA_DIR 仍然优先", () => {
    // vitest 的 worker 里不能 chdir：在子进程里按不同 cwd 各问一次 dbPath()。
    const env = { ...process.env, OFFERU_DATA_DIR: undefined, OFFERU_DB_PATH: undefined };
    const script = `import(${JSON.stringify(pathToFileURL(resolve(__dirname, "../src/paths.ts")).href)}).then((m) => process.stdout.write(m.dbPath()))`;
    const ask = (cwd: string) => execFileSync(process.execPath, ["--no-warnings", "-e", script], { cwd, env, encoding: "utf8" });
    const first = ask(tmp("offeru-cwd-a-"));
    // 旧代码：/tmp/offeru-cwd-a-*/backend-ts/.data/offeru.db 与 /tmp/offeru-cwd-b-*/... 两份库。
    expect(ask(tmp("offeru-cwd-b-"))).toBe(first);
    expect(first).toBe(join(resolve(__dirname, "../.data"), "offeru.db"));
    delete process.env.OFFERU_DATA_DIR;
    expect(dataDir()).toBe(resolve(__dirname, "../.data"));
    expect(defaultDataRoot("/repo/backend-ts/src/paths.ts")).toBe(resolve("/repo/backend-ts/.data"));
    delete process.env.OFFERU_DB_PATH;
    const dir = (process.env.OFFERU_DATA_DIR = tmp("offeru-env-")); // 显式设置仍然优先
    expect(dbPath()).toBe(join(dir, "offeru.db"));
  });
  it("打包运行（Lite / 侧车 bundle）时与桌面正式版一致：系统应用数据目录下的 com.offeru.app", () => {
    expect(defaultDataRoot("/usr/lib/node_modules/offeru-lite/dist/chunk-ABC.mjs")).toBe(appDataDir());
    expect(appDataDir("darwin", {}, "/Users/u")).toBe(join("/Users/u", "Library", "Application Support", "com.offeru.app"));
    expect(appDataDir("win32", { APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, "C:\\Users\\u")).toBe(join("C:\\Users\\u\\AppData\\Roaming", "com.offeru.app"));
    expect(appDataDir("linux", {}, "/home/u")).toBe(join("/home/u", ".local", "share", "com.offeru.app"));
    expect(appDataDir("linux", { XDG_DATA_HOME: "/data/xdg" }, "/home/u")).toBe(join("/data/xdg", "com.offeru.app"));
  });

});
