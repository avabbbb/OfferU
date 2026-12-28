import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Job } from "@/lib/core";

vi.mock("@/lib/local/mode", () => ({ LOCAL_WEB: true }));
vi.mock("@/lib/bridge", () => ({
  LOCAL_BRIDGE_BASE: "http://127.0.0.1:8766",
  bridgeActive: () => false,
  getBridgeState: () => ({ active: false, checking: false, version: "", error: "" }),
  subscribeBridge: () => () => undefined,
  bridgeHeaders: () => ({}),
}));

import { JobsBulkBar } from "./JobsBulkBar";

describe("JobsBulkBar local-web 降级", () => {
  it("未连接本机伴侣时批量补 JD 禁用并说明原因", () => {
    const jobs: Job[] = [{ id: 1, type: "job", job_id: null, created_at: "", updated_at: "", company: "A", title: "T", status: "saved", url: "https://jobs.example.com/1", jd: "" }];
    render(<JobsBulkBar jobs={jobs} selectedIds={[1]} llmConfigured={false} onClear={() => undefined} />);
    expect((screen.getByTestId("bulk-enrich") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("bulk-companion-hint").textContent).toContain("批量补 JD 只在桌面伴侣版可用");
  });
});
