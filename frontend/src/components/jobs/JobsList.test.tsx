import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Job } from "@/lib/core";

vi.mock("@/lib/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/core")>();
  return { ...real, write: vi.fn(async () => ({ change_id: 1 })) };
});

vi.mock("./JobDetail", () => ({
  JobDetail: ({ onBack }: { onBack?: () => void }) => (
    <div data-testid="fake-detail">
      <button type="button" onClick={onBack}>回到岗位</button>
    </div>
  ),
}));

import { JobsList } from "./JobsList";

function job(id: number, over: Partial<Job> = {}): Job {
  return {
    id, type: "job", job_id: null, created_at: "2026-12-20T10:00:00", updated_at: "2026-12-20T10:00:00",
    company: `公司${id}`, title: `岗位${id}`, status: "saved", city: "北京", ...over,
  };
}

function renderList(jobs: Job[]) {
  return render(
    <MemoryRouter initialEntries={["/jobs"]}>
      <Routes>
        <Route path="/jobs" element={
          <JobsList jobs={jobs} loaded search="" setSearch={() => undefined} header={() => <div>页头</div>} />
        } />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
});

describe("JobsList 批量选择作用域", () => {
  it("切换阶段会剔除不可见选择，切回后不会恢复旧选择", async () => {
    renderList([job(1, { status: "saved" }), job(2, { status: "applied" })]);
    fireEvent.click(screen.getByLabelText("选中 公司1 岗位1"));
    expect(await screen.findByTestId("jobs-bulk-bar")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^进行中/ }));
    await waitFor(() => expect(screen.queryByTestId("jobs-bulk-bar")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: /^想投/ }));
    await waitFor(() => expect(screen.getAllByTestId("jobs-list-row")).toHaveLength(1));
    expect(screen.queryByTestId("jobs-bulk-bar")).toBeNull();
    expect((screen.getByLabelText("选中 公司1 岗位1") as HTMLInputElement).checked).toBe(false);
  });

  it("进入岗位详情时隐藏批量操作栏", async () => {
    renderList([job(1)]);
    fireEvent.click(screen.getByLabelText("选中 公司1 岗位1"));
    expect(await screen.findByTestId("jobs-bulk-bar")).toBeTruthy();

    fireEvent.click(screen.getAllByTestId("jobs-list-row")[0]);
    expect(await screen.findByTestId("fake-detail")).toBeTruthy();
    expect(screen.queryByTestId("jobs-bulk-bar")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "回到岗位" }));
    expect(await screen.findByTestId("jobs-bulk-bar")).toBeTruthy();
  });
});
