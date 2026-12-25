// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";

const mockMode = vi.hoisted(() => ({ localWeb: true }));
const mockPair = vi.hoisted(() => ({
  pairLocalBridgeWithCode: vi.fn(async (_code: string, _opts?: { base?: string }) => undefined),
  bridgeActive: vi.fn(() => false),
  bridgeBase: vi.fn(() => "http://127.0.0.1:18766"),
  bridgeHeaders: vi.fn(() => ({ "X-OfferU-Pairing": "pair-tok" })),
  refreshAll: vi.fn(async () => undefined),
  exchangeLitePairCode: vi.fn(async () => "lite-tok"),
  liteToken: vi.fn(() => ""),
  saveLiteToken: vi.fn(),
  readLocalIndexedDbRecords: vi.fn(async () => null as unknown[] | null),
  readLocalIndexedDbState: vi.fn(async () => null as { records: unknown[]; changes: unknown[] } | null),
}));

vi.mock("@/lib/local/mode", () => ({
  isLocalWebRuntime: () => mockMode.localWeb,
  LOCAL_WEB: false,
}));

vi.mock("@/lib/bridge", async () => {
  const actual = await vi.importActual<typeof import("@/lib/bridge")>("@/lib/bridge");
  return {
    ...actual,
    pairLocalBridgeWithCode: mockPair.pairLocalBridgeWithCode,
    bridgeActive: mockPair.bridgeActive,
    bridgeBase: mockPair.bridgeBase,
    bridgeHeaders: mockPair.bridgeHeaders,
  };
});

vi.mock("@/lib/core", () => ({
  refreshAll: mockPair.refreshAll,
}));

vi.mock("@/lib/liteSession", () => ({
  exchangeLitePairCode: mockPair.exchangeLitePairCode,
  liteToken: mockPair.liteToken,
  saveLiteToken: mockPair.saveLiteToken,
}));

import { SAMPLE_PACK_TAG } from "@offeru/core";
import PairPage from "./PairPage";
import { mergeUserRecordsToCompanion, readLocalIndexedDbRecords } from "@/lib/local/pairMerge";

vi.mock("@/lib/local/pairMerge", async () => {
  const actual = await vi.importActual<typeof import("@/lib/local/pairMerge")>("@/lib/local/pairMerge");
  return {
    ...actual,
    readLocalIndexedDbRecords: mockPair.readLocalIndexedDbRecords,
    readLocalIndexedDbState: mockPair.readLocalIndexedDbState,
  };
});

function renderPair(entry: string) {
  window.history.replaceState(null, "", entry.startsWith("/#") ? entry : "/");
  return render(
    <MemoryRouter initialEntries={[entry.includes("#") ? entry.slice(entry.indexOf("#") + 1) : entry]}>
      <Routes>
        <Route path="/pair/:code" element={<PairPage />} />
        <Route path="/settings" element={<div data-testid="settings-dest">settings</div>} />
        <Route path="/" element={<div data-testid="home-dest">home</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockMode.localWeb = true;
  mockPair.bridgeActive.mockReturnValue(false);
  mockPair.bridgeBase.mockReturnValue("http://127.0.0.1:18766");
  mockPair.readLocalIndexedDbRecords.mockResolvedValue(null);
  mockPair.readLocalIndexedDbState.mockResolvedValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("PairPage safe merge interstitial (A03)", () => {
  it("auto-switches with ?port=18766 when browser IndexedDB is empty", async () => {
    mockPair.readLocalIndexedDbState.mockResolvedValue({ records: [], changes: [] });
    renderPair("/#/pair/CODE123?port=18766");

    await waitFor(() => expect(screen.getByTestId("settings-dest")).toBeInTheDocument());
    expect(mockPair.pairLocalBridgeWithCode).toHaveBeenCalledWith("CODE123", { base: "http://127.0.0.1:18766" });
    expect(mockPair.refreshAll).toHaveBeenCalled();
    expect(screen.queryByText(/合并导入到本机伴侣/)).not.toBeInTheDocument();
  });

  it("auto-switches without prompting when only untouched golden_3s_demo_v1 records and internal docs exist", async () => {
    const ts = "2026-12-25T10:00:00+08:00";
    mockPair.readLocalIndexedDbState.mockResolvedValue({
      records: [
        { id: 1, type: "profile", job_id: null, name: "林沐（样板）", sample_pack: SAMPLE_PACK_TAG, created_at: ts, updated_at: ts },
        { id: 2, type: "job", job_id: null, company: "字节跳动", title: "后端实习", sample_pack: SAMPLE_PACK_TAG, created_at: ts, updated_at: ts },
        { id: 3, type: "doc", job_id: null, kind: "note", title: "__offeru_inbox_sync_state__", created_at: ts, updated_at: ts },
      ],
      changes: [],
    });

    renderPair("/#/pair/CODE_SAMPLE?port=18766");
    await waitFor(() => expect(screen.getByTestId("settings-dest")).toBeInTheDocument());
    expect(mockPair.pairLocalBridgeWithCode).toHaveBeenCalledWith("CODE_SAMPLE", { base: "http://127.0.0.1:18766" });
    expect(screen.queryByText(/合并导入到本机伴侣/)).not.toBeInTheDocument();
  });

  it("rejects untrusted remote companion origins cleanly", async () => {
    renderPair("/#/pair/CODE_BAD?companion=https://evil.example");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/无效的本机伴侣地址/);
    expect(mockPair.pairLocalBridgeWithCode).not.toHaveBeenCalled();
  });

  it("shows exact counts for real user data, merges via save (never replaceAll/import_data) with remapped job_id, and preserves SQLite records", async () => {
    const ts = "2026-12-25T10:00:00+08:00";
    const browserRecords = [
      { id: 1, type: "job", job_id: null, company: "字节跳动", title: "后端开发实习生", url: "https://jobs.bytedance.com/1?utm_source=browser", notes: "浏览器笔记不应覆盖SQLite", created_at: ts, updated_at: ts },
      { id: 2, type: "job", job_id: null, company: "米哈游", title: "AI 工程实习生", url: "https://jobs.mihoyo.com/2", status: "saved", created_at: ts, updated_at: ts },
      { id: 3, type: "doc", job_id: 2, kind: "resume", title: "米哈游定制简历", body: "# 简历", created_at: ts, updated_at: ts },
      { id: 4, type: "doc", job_id: null, kind: "note", title: "__offeru_inbox_sync_state__", created_at: ts, updated_at: ts },
      { id: 5, type: "job", job_id: null, company: "样板公司", title: "样板岗", sample_pack: SAMPLE_PACK_TAG, created_at: ts, updated_at: ts },
    ];
    mockPair.readLocalIndexedDbState.mockResolvedValue({ records: browserRecords, changes: [] });

    // Companion starts with 1 SQLite job (#10) and 1 other job (#11) — wait, brief says:
    // "2 jobs + 1 job-linked resume doc -> 3 jobs in companion, remapped job_id FK, 0 overwritten SQLite records"
    // So companion starts with 1 job matching browser #1 (id=10, ByteDance), and browser #2 (miHoYo) is new -> 2 total...
    // OR companion starts with 1 UNRELATED job (id=10, Tencent), plus 2 new browser jobs -> 3 total jobs in companion!
    const sqliteJobs = [
      { id: 10, type: "job", job_id: null, company: "腾讯", title: "后台开发实习生", url: "https://join.qq.com/10", notes: "保留原数据", created_at: ts, updated_at: ts },
    ];
    const sqliteDocs: Array<Record<string, unknown>> = [];
    const savedCalls: Array<{ type: string; data: Record<string, unknown> }> = [];
    const calledTools: string[] = [];
    let nextId = 11;

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const match = /\/api\/tools\/([a-z_]+)$/.exec(url);
      if (!match) throw new Error(`unexpected fetch: ${url}`);
      const tool = match[1];
      calledTools.push(tool);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (tool === "list") {
        if (body.type === "job") return new Response(JSON.stringify({ total: sqliteJobs.length, items: sqliteJobs }), { status: 200 });
        if (body.type === "doc") return new Response(JSON.stringify({ total: sqliteDocs.length, items: sqliteDocs }), { status: 200 });
        return new Response(JSON.stringify({ total: 0, items: [] }), { status: 200 });
      }
      if (tool === "save") {
        savedCalls.push({ type: body.type, data: body.data });
        const rec = { ...body.data, id: nextId++, type: body.type, job_id: body.data.job_id ?? null, created_at: ts, updated_at: ts };
        if (body.type === "job") sqliteJobs.push(rec);
        if (body.type === "doc") sqliteDocs.push(rec);
        return new Response(JSON.stringify({ record: rec, change_id: nextId }), { status: 200 });
      }
      throw new Error(`forbidden tool: ${tool}`);
    });

    mockPair.pairLocalBridgeWithCode.mockImplementationOnce(async () => {
      mockPair.bridgeActive.mockReturnValue(true);
    });

    renderPair("/#/pair/CODE_MERGE?port=18766");
    expect(await screen.findByText(/2 个岗位/)).toBeInTheDocument();
    expect(screen.getByText(/1 份简历/)).toBeInTheDocument();
    expect(mockPair.pairLocalBridgeWithCode).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /合并导入到本机伴侣/ }));
    await waitFor(() => expect(screen.getByTestId("settings-dest")).toBeInTheDocument());

    expect(mockPair.pairLocalBridgeWithCode).toHaveBeenCalledWith("CODE_MERGE", { base: "http://127.0.0.1:18766" });
    expect(calledTools).not.toContain("import_data");
    expect(sqliteJobs).toHaveLength(3);
    expect(sqliteJobs[0]).toMatchObject({ id: 10, company: "腾讯", notes: "保留原数据" });

    const importedMihoyo = sqliteJobs.find((j) => j.company === "米哈游")!;
    expect(importedMihoyo).toBeDefined();
    expect(sqliteDocs).toHaveLength(1);
    expect(sqliteDocs[0]).toMatchObject({ title: "米哈游定制简历", job_id: importedMihoyo.id });
    expect(savedCalls.some((c) => String(c.data.title ?? "").includes("__offeru_"))).toBe(false);
    expect(savedCalls.some((c) => c.data.company === "样板公司")).toBe(false);
    expect(fetchMock).toHaveBeenCalled();
  });

  it("dedupes matching URLs and (company, title) without overwriting SQLite and remaps linked docs to existing companion job id", async () => {
    const ts = "2026-12-25T10:00:00+08:00";
    const existingJobs = [
      { id: 10, type: "job", job_id: null, company: "字节跳动", title: "后端实习", url: "https://jobs.bytedance.com/pos/1?utm_source=old", notes: "SQLite 原笔记", created_at: ts, updated_at: ts },
    ];
    const savedDocs: Array<Record<string, unknown>> = [];
    const savedJobs: Array<Record<string, unknown>> = [];
    const callTool = vi.fn(async (tool: string, args: Record<string, unknown>) => {
      if (tool === "list") {
        if (args.type === "job") return { total: existingJobs.length, items: existingJobs };
        return { total: 0, items: [] };
      }
      if (tool === "save") {
        if (args.type === "job") savedJobs.push(args.data as Record<string, unknown>);
        if (args.type === "doc") savedDocs.push(args.data as Record<string, unknown>);
        return { record: { ...(args.data as Record<string, unknown>), id: 99, type: args.type } };
      }
      throw new Error(`unexpected tool: ${tool}`);
    });

    const result = await mergeUserRecordsToCompanion(
      [
        { id: 1, type: "job", job_id: null, company: "字节跳动", title: "后端实习", url: "https://jobs.bytedance.com/pos/1?utm_medium=new", notes: "浏览器覆盖企图", created_at: ts, updated_at: ts },
        { id: 2, type: "doc", job_id: 1, kind: "resume", title: "字节定制简历", body: "# v1", created_at: ts, updated_at: ts },
      ],
      callTool,
    );

    expect(savedJobs).toHaveLength(0);
    expect(existingJobs[0].notes).toBe("SQLite 原笔记");
    expect(savedDocs).toHaveLength(1);
    expect(savedDocs[0].job_id).toBe(10);
    expect(result.skipped.job).toBe(1);
    expect(result.imported.doc).toBe(1);
  });

  it("lets user skip import and switch straight to companion without calling save", async () => {
    const ts = "2026-12-25T10:00:00+08:00";
    mockPair.readLocalIndexedDbState.mockResolvedValue({
      records: [
        { id: 1, type: "job", job_id: null, company: "飞书", title: "前端实习", created_at: ts, updated_at: ts },
      ],
      changes: [],
    });
    const fetchMock = vi.spyOn(globalThis, "fetch");

    renderPair("/#/pair/CODE_SKIP?port=18766");
    expect(await screen.findByText(/1 个岗位/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /暂不导入，直接切换/ }));

    await waitFor(() => expect(screen.getByTestId("settings-dest")).toBeInTheDocument());
    expect(mockPair.pairLocalBridgeWithCode).toHaveBeenCalledWith("CODE_SKIP", { base: "http://127.0.0.1:18766" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses lite pair flow when runtime is companion-served (isLocalWebRuntime() === false)", async () => {
    mockMode.localWeb = false;
    renderPair("/#/pair/LITE_CODE");
    await waitFor(() => expect(screen.getByTestId("home-dest")).toBeInTheDocument());
    expect(mockPair.exchangeLitePairCode).toHaveBeenCalledWith("LITE_CODE");
    expect(mockPair.pairLocalBridgeWithCode).not.toHaveBeenCalled();
  });

  it("re-pairs the requested code and target port on merge even when an earlier bridge session is active on :8766", async () => {
    const ts = "2026-12-25T10:00:00+08:00";
    mockPair.bridgeActive.mockReturnValue(true);
    mockPair.bridgeBase.mockReturnValue("http://127.0.0.1:8766");
    mockPair.readLocalIndexedDbState.mockResolvedValue({
      records: [
        { id: 1, type: "job", job_id: null, company: "米哈游", title: "AI 工程实习", created_at: ts, updated_at: ts },
      ],
      changes: [],
    });
    mockPair.pairLocalBridgeWithCode.mockImplementationOnce(async (_code, opts) => {
      mockPair.bridgeBase.mockReturnValue(opts?.base ?? "http://127.0.0.1:8766");
      mockPair.bridgeActive.mockReturnValue(true);
    });
    const fetchUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      fetchUrls.push(url);
      if (url.endsWith("/api/tools/list")) return new Response(JSON.stringify({ total: 0, items: [] }), { status: 200 });
      if (url.endsWith("/api/tools/save")) return new Response(JSON.stringify({ record: { id: 42, type: "job" } }), { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    });

    renderPair("/#/pair/NEW_CODE?port=18768");
    expect(await screen.findByText(/1 个岗位/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /合并导入到本机伴侣/ }));

    await waitFor(() => expect(screen.getByTestId("settings-dest")).toBeInTheDocument());
    expect(mockPair.pairLocalBridgeWithCode).toHaveBeenCalledWith("NEW_CODE", { base: "http://127.0.0.1:18768" });
    expect(fetchUrls.length).toBeGreaterThanOrEqual(2);
    expect(fetchUrls.every((u) => u.startsWith("http://127.0.0.1:18768/"))).toBe(true);
    expect(fetchUrls.some((u) => u.includes(":8766"))).toBe(false);
  });

  it("re-pairs the requested code and target port on skip even when an earlier bridge session is active on :8766", async () => {
    const ts = "2026-12-25T10:00:00+08:00";
    mockPair.bridgeActive.mockReturnValue(true);
    mockPair.bridgeBase.mockReturnValue("http://127.0.0.1:8766");
    mockPair.readLocalIndexedDbState.mockResolvedValue({
      records: [
        { id: 1, type: "job", job_id: null, company: "飞书", title: "前端实习", created_at: ts, updated_at: ts },
      ],
      changes: [],
    });

    renderPair("/#/pair/SKIP_NEW?port=18768");
    expect(await screen.findByText(/1 个岗位/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /暂不导入，直接切换/ }));

    await waitFor(() => expect(screen.getByTestId("settings-dest")).toBeInTheDocument());
    expect(mockPair.pairLocalBridgeWithCode).toHaveBeenCalledWith("SKIP_NEW", { base: "http://127.0.0.1:18768" });
  });

  it("surfaces pairing errors for a new target port instead of silently redirecting via an older active bridge session", async () => {
    mockPair.bridgeActive.mockReturnValue(true);
    mockPair.bridgeBase.mockReturnValue("http://127.0.0.1:8766");
    mockPair.readLocalIndexedDbState.mockResolvedValue({ records: [], changes: [] });
    mockPair.pairLocalBridgeWithCode.mockRejectedValueOnce(new Error("新端口配对码已失效"));

    renderPair("/#/pair/EXPIRED?port=18768");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("新端口配对码已失效");
    expect(screen.queryByTestId("settings-dest")).not.toBeInTheDocument();
  });
});

// Touch imported helper so TypeScript verifies export shape.
void readLocalIndexedDbRecords;
