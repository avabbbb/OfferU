import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

import { ToolExecutionList } from "./EmbeddedAgentStreamView";
import type { ToolExecutionState } from "@/lib/embeddedAgentStream";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function runningTool(startedAt: number): Record<string, ToolExecutionState> {
  return {
    call_list: {
      id: "call_list",
      toolName: "list",
      operation: "list",
      status: "running",
      startedAt,
    },
  };
}

describe("ToolExecutionList elapsed timer", () => {
  it("does not keep ticking when the list is rendered as a finished message (non-live)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T14:00:10Z"));
    const startedAt = Date.parse("2026-12-30T14:00:00Z");
    render(<ToolExecutionList executions={runningTool(startedAt)} />);
    expect(screen.getByText("· 10s")).toBeTruthy();
    act(() => { vi.advanceTimersByTime(5000); });
    expect(screen.getByText("· 10s")).toBeTruthy();
  });

  it("ticks while the turn is live", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T14:00:10Z"));
    const startedAt = Date.parse("2026-12-30T14:00:00Z");
    render(<ToolExecutionList executions={runningTool(startedAt)} live />);
    expect(screen.getByText("· 10s")).toBeTruthy();
    act(() => { vi.advanceTimersByTime(5000); });
    expect(screen.getByText("· 15s")).toBeTruthy();
  });
});
