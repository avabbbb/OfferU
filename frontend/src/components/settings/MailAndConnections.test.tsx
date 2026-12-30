import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const ext = vi.hoisted(() => ({
  ui: { status: "missing" } as Record<string, unknown>,
  recheck: vi.fn(),
  current: null as null | Record<string, any>,
}));
const mail = vi.hoisted(() => ({ status: vi.fn() }));
const api = vi.hoisted(() => ({
  request: vi.fn(),
  syncInbox: vi.fn(),
  syncStatus: vi.fn(),
  submitReceipt: vi.fn(),
}));
const core = vi.hoisted(() => ({
  write: vi.fn(),
  tool: vi.fn(),
  refreshAll: vi.fn(),
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a>,
}));
vi.mock("@/lib/local/mode", () => ({ LOCAL_WEB: true }));
vi.mock("@/lib/configApi", () => ({
  useConfig: () => ({ data: { active_llm_summary: { model: "test-model", service_name: "测试模型服务" } } }),
}));
vi.mock("@/lib/mailClient", () => ({
  mailApi: { status: (...args: unknown[]) => mail.status(...args) },
  isMailUnsupported: (cause: unknown) => {
    const error = cause as { status?: number; code?: string } | null;
    return error?.status === 501 || error?.code === "unsupported";
  },
}));
vi.mock("@/lib/api", () => ({
  request: (...args: unknown[]) => api.request(...args),
  careerOsApi: { syncInbox: (...args: unknown[]) => api.syncInbox(...args) },
  boardFollowupApi: { syncStatus: (...args: unknown[]) => api.syncStatus(...args) },
  submissionReceiptApi: { submit: (...args: unknown[]) => api.submitReceipt(...args) },
}));
vi.mock("@/lib/core", () => ({
  write: (...args: unknown[]) => core.write(...args),
  tool: (...args: unknown[]) => core.tool(...args),
  refreshAll: (...args: unknown[]) => core.refreshAll(...args),
}));
vi.mock("@/lib/local/extensionMail", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/local/extensionMail")>();
  return {
    ...real,
    useExtensionMail: () => [ext.ui, vi.fn(async () => undefined), ext.recheck],
    getExtensionMail: () => ext.current,
  };
});

import { ConnectionsOverview } from "./ConnectionsOverview";
import { MailSettingsPanel } from "./MailSettingsPanel";
import { ExtensionMailInbox } from "@/components/workbench/ExtensionMailInbox";

beforeEach(() => {
  ext.ui = { status: "missing" };
  ext.current = null;
  mail.status.mockReset();
  api.request.mockReset();
  api.syncInbox.mockReset();
  api.syncStatus.mockReset();
  api.submitReceipt.mockReset();
  core.write.mockReset();
  core.tool.mockReset();
  core.refreshAll.mockReset();
  core.write.mockResolvedValue({ record: { id: 1 }, existed: false });
  core.tool.mockResolvedValue({ todos: {} });
  core.refreshAll.mockResolvedValue(undefined);
  api.syncInbox.mockResolvedValue({ items: [], summary: "", updated_count: 0, job_related_count: 0 });
  api.syncStatus.mockResolvedValue({ ok: true, total: 1 });
  api.submitReceipt.mockResolvedValue({ ok: true, status: "processed", job_id: 1, job_status: "applied", applied_resume_id: null, change_id: 1, idempotency_key: "key-1" });
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
});

describe("MailSettingsPanel · 默认手动交接与可选增量扫描（F07）", () => {
  it("explains the default manual handoff vs optional incremental scan and exposes 重新检测", async () => {
    mail.status.mockRejectedValue(Object.assign(new Error("unsupported"), { status: 501, code: "unsupported" }));
    render(<MailSettingsPanel />);
    await waitFor(() => expect(screen.getByTestId("mail-settings").textContent).toContain("手动交接"));
    const panel = screen.getByTestId("mail-settings");
    expect(panel.textContent).toContain("增量扫描默认关闭");
    expect(panel.textContent).toContain("Outlook");
    expect(panel.textContent).toContain("不点开邮件");
    const recheck = within(panel).getByTestId("mail-ext-recheck");
    expect(recheck.textContent).toBe("重新检测");
    fireEvent.click(recheck);
    expect(ext.recheck).toHaveBeenCalledTimes(1);
  });
});

describe("ConnectionsOverview · 合并桌面邮箱与浏览器插件（F07 / P2-F0-4）", () => {
  it("merges desktop mail status and extension provider across Gmail / QQ / 163 / Outlook / 其他邮箱 with zero jargon", async () => {
    ext.ui = {
      status: "ready",
      caps: { protocol: 1, version: "0.2.0", providers: [{ id: "outlook", label: "Outlook" }], provider: "outlook" },
    };
    mail.status.mockResolvedValue({
      connected: true,
      account: {
        provider: "qq", address: "me@qq.com",
        imap: { host: "imap.qq.com", port: 993, secure: true },
        smtp: { host: "smtp.qq.com", port: 465, secure: true },
      },
      providers: [],
    });
    const onSelect = vi.fn();
    render(<ConnectionsOverview onSelectSection={onSelect} />);
    const qq = await screen.findByTestId("connection-card-qq");
    await waitFor(() => expect(qq.textContent).toContain("桌面版已连接 · me@qq.com"));
    expect(qq.textContent).toContain("已连接");
    const outlook = screen.getByTestId("connection-card-outlook");
    expect(outlook.textContent).toContain("已连接");
    expect(outlook.textContent).toContain("浏览器插件已就绪");
    for (const id of ["gmail", "163", "custom"]) {
      expect(screen.getByTestId(`connection-card-${id}`).textContent).toContain("未连接");
    }
    expect(screen.queryByRole("alert")).toBeNull();
    const text = screen.getByTestId("connections-overview").parentElement?.textContent ?? "";
    expect(text).not.toMatch(/IMAP|SMTP|MV3|IndexedDB|501/);
    fireEvent.click(within(screen.getByTestId("connection-card-gmail")).getByRole("button", { name: "连接" }));
    expect(onSelect).toHaveBeenCalledWith("mail");
  });

  it("handles unavailable desktop mail status silently on the web build", async () => {
    mail.status.mockRejectedValue(Object.assign(new Error("unsupported"), { status: 501, code: "unsupported" }));
    render(<ConnectionsOverview />);
    await waitFor(() => expect(mail.status).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("connection-card-gmail")).toBeTruthy();
    for (const id of ["gmail", "qq", "163", "outlook", "custom"]) {
      expect(screen.getByTestId(`connection-card-${id}`).textContent).toContain("未连接");
    }
    expect(screen.queryByRole("alert")).toBeNull();
    const text = screen.getByTestId("connections-overview").parentElement?.textContent ?? "";
    expect(text).not.toMatch(/IMAP|SMTP|MV3|IndexedDB|501/);
  });
});

describe("ExtensionMailInbox · local-web 桥与同意门（F07 / P1-7）", () => {
  it("enforces platform consent before saving queued boss/xhs cards and then retries after consent", async () => {
    const fakeExt = {
      detect: vi.fn(async () => ({ protocol: 1, version: "0.2.0", providers: [], provider: null, reminders: false })),
      takeInbox: vi.fn(async () => []),
      takeJobInbox: vi.fn(async () => [{ data: { company: "演示公司", title: "后端实习生", source: "boss" }, queued_at: 1 }]),
      onIncoming: vi.fn(() => () => {}),
      onJobIncoming: vi.fn(() => () => {}),
      syncReminders: vi.fn(async () => null),
    };
    ext.current = fakeExt;
    api.request.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/consent/platform-collect")) return { agreed: false };
      return {};
    });
    render(<ExtensionMailInbox />);
    await waitFor(() => expect(api.request).toHaveBeenCalledWith("/api/consent/platform-collect"));
    const notice = await screen.findByRole("alert");
    expect(notice.textContent).toContain("登录态采集");
    expect(notice.textContent).not.toMatch(/boss|xhs|consentStatus|501/i);
    expect(core.write).not.toHaveBeenCalledWith("save", expect.objectContaining({ type: "job" }));

    api.request.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/consent/platform-collect")) return { agreed: true };
      return {};
    });
    fireEvent.click(within(notice).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(core.write).toHaveBeenCalledWith("save", expect.objectContaining({
      type: "job",
      data: expect.objectContaining({ company: "演示公司" }),
    })));
  });

  it("handles OFFERU_SMARTFILL_PROFILE_READ, OFFERU_SUBMIT_RECEIPT and OFFERU_BOARD_ACTIVITY_SYNC bridge messages", async () => {
    ext.current = {
      detect: vi.fn(async () => null),
      takeInbox: vi.fn(async () => []),
      takeJobInbox: vi.fn(async () => []),
      onIncoming: vi.fn(() => () => {}),
      onJobIncoming: vi.fn(() => () => {}),
      syncReminders: vi.fn(async () => null),
    };
    const replies: Array<Record<string, unknown>> = [];
    const onPageReply = (event: MessageEvent) => {
      const data = event.data as Record<string, unknown> | null;
      if (data?.source === "offeru-page") replies.push(data);
    };
    window.addEventListener("message", onPageReply);
    api.request.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/profile")) return { profileVersion: "normalized", basic: { fullName: "张三", phone: "13800000000" } };
      if (path.startsWith("/api/consent/platform-collect")) return { agreed: true };
      if (path === "/api/companion/submit/receipt") return { ok: true, status: "processed", job_id: 3, job_status: "applied", applied_resume_id: 9, change_id: 1, idempotency_key: "key-1" };
      return {};
    });
    render(<ExtensionMailInbox />);
    const dispatch = (data: Record<string, unknown>) => {
      window.dispatchEvent(new MessageEvent("message", { data: { source: "offeru-ext", ...data }, origin: window.location.origin, source: window }));
    };
    // Messages without a same-window source or same-origin must be ignored.
    window.dispatchEvent(new MessageEvent("message", { data: { source: "offeru-ext", type: "OFFERU_SMARTFILL_PROFILE_READ", id: "bad-src" }, origin: window.location.origin }));
    window.dispatchEvent(new MessageEvent("message", { data: { source: "offeru-ext", type: "OFFERU_SMARTFILL_PROFILE_READ", id: "bad-origin" }, origin: "https://evil.test", source: window }));

    dispatch({ type: "OFFERU_SMARTFILL_PROFILE_READ", id: "p1" });
    await waitFor(() => expect(api.request).toHaveBeenCalledWith("/api/profile"));
    await waitFor(() => {
      expect(replies.some((reply) => {
        if (reply.type !== "OFFERU_SMARTFILL_PROFILE_READ_ACK" || reply.id !== "p1" || reply.ok !== true) return false;
        const profile = reply.profile as { basic?: { fullName?: string } } | undefined;
        return profile?.basic?.fullName === "张三";
      })).toBe(true);
    });
    expect(replies.some((reply) => reply.id === "bad-src" || reply.id === "bad-origin")).toBe(false);

    dispatch({
      type: "OFFERU_SUBMIT_RECEIPT",
      id: "r1",
      receipt: { job_id: 3, source_url: "https://jobs.example/3", idempotency_key: "key-1", applied_resume_id: 9 },
    });
    await waitFor(() => expect(api.request).toHaveBeenCalledWith("/api/companion/submit/receipt", expect.objectContaining({
      method: "POST",
      body: expect.stringContaining("\"job_id\":3"),
    })));
    await waitFor(() => {
      expect(replies.some((reply) => reply.type === "OFFERU_SUBMIT_RECEIPT_ACK" && reply.id === "r1" && reply.ok === true)).toBe(true);
    });

    const items = [{ platform: "boss", board_status: "viewed", company: "DemoCo", title: "后端实习生" }];
    dispatch({ type: "OFFERU_BOARD_ACTIVITY_SYNC", id: "b1", items });
    await waitFor(() => expect(api.syncStatus).toHaveBeenCalledWith(items));
    await waitFor(() => {
      expect(replies.some((reply) => reply.type === "OFFERU_BOARD_ACTIVITY_SYNC_ACK" && reply.id === "b1" && reply.ok === true)).toBe(true);
    });
    expect(core.refreshAll).toHaveBeenCalled();
    window.removeEventListener("message", onPageReply);
  });
});
