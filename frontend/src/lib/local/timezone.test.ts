// @vitest-environment jsdom
// 网页版（纯浏览器，本地库）也存用户时区：档案 profile.timezone，in-page backend 每次请求按它同步。
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/demo/keyVault", () => ({
  encryptSecret: async (value: string) => ({ v: 1, iv: "test", data: btoa(value) }),
  decryptSecret: async (secret?: { data: string }) => (secret?.data ? atob(secret.data) : ""),
}));
// PDF 读取与时区无关；pdfjs-dist 在测试环境缺失，桩掉免得整文件加载失败。
vi.mock("./pdfJsReader", () => ({ extractBrowserPdfText: async () => "" }));

import { setUserTimeZone } from "@offeru/core";
import { createLocalBackend } from "./backend";

const json = async (res: Response) => res.json() as Promise<Record<string, any>>;
const save = (body: unknown) => new Request("http://localhost/api/tools/save", {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

afterEach(() => setUserTimeZone(null));

describe("网页版时区设置", () => {
  it("存进浏览器本地库，context 给出 timezone_source=profile；无效值中文报错", async () => {
    const backend = createLocalBackend(vi.fn(async () => new Response("no network", { status: 599 })) as never);
    const bad = await backend.fetch(save({ type: "profile", data: { timezone: "GMT+8 北京" } }));
    expect(bad.status).toBe(400);
    expect(String((await json(bad)).detail)).toMatch(/时区/);

    const ok = await backend.fetch(save({ type: "profile", data: { timezone: "Asia/Hong_Kong" } }));
    expect(ok.status).toBe(200);
    setUserTimeZone(null); // 模拟刷新页面：下一次请求从本地库读回
    const pack = await json(await backend.fetch(new Request("http://localhost/api/agent/byoa/context")));
    expect(pack.timezone).toBe("Asia/Hong_Kong");
    expect(pack.timezone_source).toBe("profile");
  });
});
