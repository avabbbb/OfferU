import { afterEach, describe, expect, it, vi } from "vitest";
import { savePageAsJob, type PageSnapshot } from "./save-page-job.js";

const SERVER = "http" + "://127.0.0.1:8766";
const snapshot: PageSnapshot = {
  url: "https" + "://jobs.example.com/position/1",
  title: "测试岗位",
  selection: "",
  text: "岗位描述",
  meta: {},
  ldjson: [],
  images: [],
};

function stubSaveResponse() {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ record: { id: 7, title: "测试岗位" } }),
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("savePageAsJob", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses a content-script snapshot without injecting into the tab", async () => {
    const executeScript = vi.fn();
    vi.stubGlobal("chrome", { scripting: { executeScript } });
    const fetchMock = stubSaveResponse();

    const result = await savePageAsJob(undefined, SERVER, snapshot);

    expect(executeScript).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: true, message: "已存为岗位：测试岗位", id: 7 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(SERVER + "/api/companion/ingest/jobs");
    expect(init.headers["x-offeru-actor"]).toBe(encodeURIComponent("插件"));
    expect(JSON.parse(init.body).type).toBe("job");
  });

  it("sends the JSON-LD deadline with the job in one ingest request (job + deadline written atomically)", async () => {
    const fetchMock = stubSaveResponse();
    const dated: PageSnapshot = { ...snapshot, ldjson: [{ "@type": "JobPosting", validThrough: "2026-12-31" }] };
    await savePageAsJob(undefined, SERVER, dated, undefined, "ingest-secret");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(SERVER + "/api/companion/ingest/jobs");
    expect(init.headers["x-offeru-ingest-token"]).toBe("ingest-secret");
    expect(JSON.parse(init.body)).toMatchObject({ type: "job", deadline: "2026-12-31" });
  });

  it("sends the ingest token when configured", async () => {
    const fetchMock = stubSaveResponse();
    await savePageAsJob(undefined, SERVER, snapshot, undefined, "ingest-secret");
    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers["x-offeru-ingest-token"]).toBe("ingest-secret");
  });

  it("injects into the tab when no snapshot is given", async () => {
    const executeScript = vi.fn().mockResolvedValue([{ result: snapshot }]);
    vi.stubGlobal("chrome", { scripting: { executeScript } });
    stubSaveResponse();

    const result = await savePageAsJob(3, SERVER);

    expect(executeScript).toHaveBeenCalledTimes(1);
    expect(executeScript.mock.calls[0][0].target).toEqual({ tabId: 3 });
    expect(result.ok).toBe(true);
  });

  it("fails cleanly with neither a snapshot nor a tab", async () => {
    const executeScript = vi.fn();
    vi.stubGlobal("chrome", { scripting: { executeScript } });

    const result = await savePageAsJob(undefined, SERVER);

    expect(executeScript).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
  });

  it("falls back to queueing the job into online OfferU web tab when local companion is offline", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));
    const enqueue = vi.fn().mockResolvedValue({ ok: true, delivered: "tab" });

    const result = await savePageAsJob(undefined, SERVER, snapshot, { enqueue });

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0][0].data.title).toBe("测试岗位");
    expect(result.ok).toBe(true);
    expect(result.message).toContain("线上 OfferU");
  });

  it("403（首次使用 token 为空）时给出配对恢复办法", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 403, json: async () => ({ detail: "请求被拒绝", code: "forbidden", reason: "needs_pairing" }) }));
    const result = await savePageAsJob(undefined, SERVER, snapshot);
    expect(result).toMatchObject({ ok: false, needsPairing: true, message: expect.stringContaining("打开一次本机 OfferU 页面") });
  });

  it("points pairing recovery at a verified custom local port", async () => {
    const custom = "http" + "://127.0.0.1:18818";
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 403, json: async () => ({ detail: "请求被拒绝", code: "forbidden", reason: "needs_pairing" }) });
    vi.stubGlobal("fetch", fetchMock);
    const result = await savePageAsJob(undefined, custom, snapshot);
    expect(result).toMatchObject({ ok: false, needsPairing: true });
    expect(result.message).toContain("http://127.0.0.1:18818");
    expect(fetchMock.mock.calls[0][0]).toBe(custom + "/api/companion/ingest/jobs");
  });
});
