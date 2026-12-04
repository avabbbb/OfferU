import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  careerOsApi: { byoaStatus: vi.fn(), byoaSyncSpecialties: vi.fn() },
}));

import { careerOsApi, type ByoaStatusResponse } from "@/lib/api";
import { ByoaSyncCard } from "./ByoaSyncCard";

const STATUS: ByoaStatusResponse = {
  runtime: "node",
  companion_available: true,
  super_agents: [{ id: "codex", name: "Codex", executable: "/bin/codex", available: true, headless_supported: true }],
  failover_chain: ["codex", "claude"],
  syncable_specialties: 0,
  can_sync_specialties: false,
  quick_commands: { context: "offeru context --pretty", batch: "offeru batch '[]'", doctor: "offeru doctor --byoa" },
};

describe("ByoaSyncCard", () => {
  let writeText: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.mocked(careerOsApi.byoaStatus).mockResolvedValue(STATUS);
    writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  });
  afterEach(cleanup);

  it("explains the working contract the Skill sets, in plain words", async () => {
    render(<ByoaSyncCard />);
    const rules = await screen.findByRole("list", { name: "外置 Agent 工作约定" });
    expect(rules.textContent).toContain("offeru context");
    expect(rules.textContent).toContain("自己作答");
    expect(rules.textContent).toContain("只写草稿");
    expect(rules.textContent).toContain("最近改动");
    expect(screen.getByText(/接力顺序：codex → claude/)).toBeTruthy();
  });

  it("copies the one-shot context command", async () => {
    render(<ByoaSyncCard />);
    fireEvent.click(await screen.findByRole("button", { name: /复制 offeru context 命令/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("offeru context --pretty"));
  });
});
