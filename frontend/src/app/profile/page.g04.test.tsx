import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const state = vi.hoisted(() => ({
  profile: { school: "浙江大学", major: "计算机科学与技术", degree: "本科", grad_year: "2027" } as Record<string, unknown>,
  memories: [] as Array<Record<string, unknown>>,
  confirmMemory: vi.fn(async () => ({ record: {}, change_id: 1 })),
  write: vi.fn(async () => ({})),
}));

vi.mock("@/lib/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/core")>();
  return {
    ...real,
    useTool: (name: string, args?: Record<string, unknown>) => {
      if (name === "get" && args?.type === "profile") return { data: { record: state.profile }, mutate: async () => undefined };
      if (name === "list" && args?.type === "memory") return { data: { items: state.memories }, mutate: async () => undefined };
      return { data: null, mutate: async () => undefined };
    },
    write: state.write,
    refreshAll: vi.fn(async () => undefined),
  };
});

vi.mock("@/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...real,
    careerOsApi: {
      ...real.careerOsApi,
      confirmMemory: state.confirmMemory,
    },
  };
});

import ProfilePage from "./page";

const baseMemory = { type: "memory", created_at: "2026-12-20T00:00:00", updated_at: "2026-12-20T00:00:00", confirmed: false };

beforeEach(() => {
  state.memories = [];
  state.confirmMemory.mockClear();
  state.write.mockClear();
});
afterEach(cleanup);

describe("Profile G04 consistency, layout and unified pending queue", () => {
  it("renders the 教育 section from profile fields when there are no education memories", async () => {
    render(<ProfilePage />);
    const synced = await screen.findByTestId("profile-education-sync");
    expect(synced.textContent).toContain("浙江大学 · 计算机科学与技术 · 本科 · 2027");
    expect(synced.textContent).toContain("来自档案基本信息");
  });

  it("shows unconfirmed facts in ONE top queue with non-clipping title input, range toggle, and no duplicate confirm in lower rows", async () => {
    state.memories = [
      { ...baseMemory, id: 1, kind: "project", job_id: 9, title: "项目事实", body: "负责接口优化 30%" },
      { ...baseMemory, id: 2, kind: "preference", title: "偏好规则", body: "只投杭州" },
      { ...baseMemory, id: 3, kind: "note", title: "练习回答", body: "模拟面试", tags: ["practice"] },
    ];
    render(<ProfilePage />);
    const queue = await screen.findByTestId("pending-memory-queue");
    expect(within(queue).getByText("待确认记忆队列")).toBeTruthy();
    expect(screen.getAllByTestId("pending-memory-queue")).toHaveLength(1);
    const titleInput = within(queue).getByTestId("pending-title-1") as HTMLInputElement;
    expect(titleInput.className).toContain("min-w-0");
    expect(titleInput.className).toContain("flex-1");
    expect(within(queue).getByTestId("pending-confirm-1")).toBeTruthy();
    expect(within(queue).getByTestId("pending-keep-scoped-1")).toBeTruthy();
    expect(within(queue).getByTestId("pending-promote-1")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "确认" })).toHaveLength(1);
    const prefRow = within(queue).getByTestId("pending-memory-2");
    expect(within(prefRow).getByText(/不可确认为事实/)).toBeTruthy();
    expect(within(prefRow).queryByRole("button", { name: "确认" })).toBeNull();
    const practiceRow = within(queue).getByTestId("pending-memory-3");
    expect(within(practiceRow).getByText(/不可确认为事实/)).toBeTruthy();
  });

  it("confirms with edited title + promote_global toggle, and batch confirms only fact-type memories", async () => {
    state.memories = [
      { ...baseMemory, id: 1, kind: "project", job_id: 9, title: "项目事实", body: "负责接口优化 30%" },
      { ...baseMemory, id: 4, kind: "experience", title: "实习事实", body: "负责周报" },
      { ...baseMemory, id: 2, kind: "preference", title: "偏好规则", body: "只投杭州" },
    ];
    render(<ProfilePage />);
    const queue = await screen.findByTestId("pending-memory-queue");
    fireEvent.change(within(queue).getByTestId("pending-title-1"), { target: { value: "项目事实（已核对）" } });
    fireEvent.click(within(queue).getByTestId("pending-promote-1"));
    fireEvent.click(within(queue).getByTestId("pending-confirm-1"));
    await waitFor(() => expect(state.confirmMemory).toHaveBeenLastCalledWith(1, { title: "项目事实（已核对）", promote_global: true }));

    state.confirmMemory.mockClear();
    fireEvent.click(within(queue).getByTestId("pending-confirm-all"));
    await waitFor(() => expect(state.confirmMemory).toHaveBeenCalledTimes(2));
    expect(state.confirmMemory).toHaveBeenCalledWith(1, expect.any(Object));
    expect(state.confirmMemory).toHaveBeenCalledWith(4, {});
    expect(state.confirmMemory).not.toHaveBeenCalledWith(2, expect.anything());
  });
});
