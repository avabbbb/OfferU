// 演示闭环 M2：「待投」ready 是独立状态，排在「想投」之后、「已投递」之前；saved 仍叫「想投」。
import { describe, expect, it } from "vitest";
import { JOB_STATUS } from "@/lib/core";
import { STATUS_GROUPS, STATUS_ORDER, STATUS_TONE, groupJobs } from "@/lib/jobView";
import { STAGE_FILTERS } from "@/components/jobs/stage";
import type { Job } from "@/lib/core";

describe("待投 ready 状态", () => {
  it("文案与顺序：想投 → 待投 → 已投递", () => {
    expect(JOB_STATUS.saved).toBe("想投");
    expect(JOB_STATUS.ready).toBe("待投");
    expect(STATUS_ORDER.slice(0, 3)).toEqual(["saved", "ready", "applied"]);
    expect(STATUS_TONE.ready).toBeTruthy();
    expect(STATUS_GROUPS[0][1]).toEqual(["saved", "ready"]);
  });

  it("阶段筛选有独立的「待投」，只筛 ready", () => {
    const f = STAGE_FILTERS.find((x) => x.value === "ready");
    expect(f?.label).toBe("待投");
    expect(f?.statuses).toEqual(["ready"]);
    expect(STAGE_FILTERS.find((x) => x.value === "saved")?.statuses).toEqual(["saved"]);
  });

  it("看板按状态分组时「待投」是一列，排在「想投」后面", () => {
    const jobs = [
      { id: 1, type: "job", company: "A", title: "x", status: "applied" },
      { id: 2, type: "job", company: "B", title: "y", status: "ready" },
      { id: 3, type: "job", company: "C", title: "z", status: "saved" },
    ] as unknown as Job[];
    const order = groupJobs(jobs, ["status"]).map((g) => g.value);
    expect(order.indexOf("ready")).toBeGreaterThan(order.indexOf("saved"));
    expect(order.indexOf("ready")).toBeLessThan(order.indexOf("applied"));
    expect(groupJobs(jobs, ["status"]).find((g) => g.value === "ready")?.label).toBe("待投");
  });
});
