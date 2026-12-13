import type { Tone } from "@/components/ui";
import { JOB_STATUS, type JobStatus } from "@/lib/core";
import { STATUS_TONE } from "@/lib/jobView";

// 岗位各视图共用一套阶段色（「已投递」是棕色），岗位页不出现蓝色。
export const STAGE_TONE: Record<JobStatus, Tone> = STATUS_TONE;

/** 阶段 chip：把八个状态收成用户真正用来筛的几档。 */
export type StageFilter = "all" | "active" | "saved" | "ready" | "offer" | "ended";
export const STAGE_FILTERS: Array<{ value: StageFilter; label: string; statuses: JobStatus[] | null }> = [
  { value: "all", label: "全部", statuses: null },
  { value: "active", label: "进行中", statuses: ["applied", "test", "interview"] },
  { value: "saved", label: JOB_STATUS.saved, statuses: ["saved"] },
  { value: "ready", label: JOB_STATUS.ready, statuses: ["ready"] },
  { value: "offer", label: JOB_STATUS.offer, statuses: ["offer"] },
  { value: "ended", label: "已结束", statuses: ["rejected", "closed"] },
];
export const ENDED: JobStatus[] = ["rejected", "closed"];
