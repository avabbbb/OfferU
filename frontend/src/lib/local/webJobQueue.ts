// 插件「存为岗位」的网页版兜底队列（页面这一侧）。
// 插件那边的队列一取就清空，所以页面先把取到的条目落进本地待存队列（localStorage），存成功一条才移出一条；
// 没存上的留在队列里、告诉用户原因，下次插件来消息、页面重新打开或点「重试」时再存。不再 .catch(() => null) 悄悄丢掉。
import type { QueuedWebJob } from "./extensionMail";

export const PENDING_WEB_JOBS_KEY = "offeru-web-job-pending:v1";

type KeyValue = Pick<Storage, "getItem" | "setItem">;
export type WebJobFailure = { title: string; error: string };

// 没有 localStorage（隐私模式被禁用等）时退回内存，至少这次打开期间不丢。
let memoryQueue: QueuedWebJob[] = [];

function storageOrNull(): KeyValue | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function read(storage: KeyValue | null): QueuedWebJob[] {
  if (!storage) return memoryQueue;
  try {
    const parsed = JSON.parse(storage.getItem(PENDING_WEB_JOBS_KEY) || "[]");
    return Array.isArray(parsed) ? parsed.filter((item) => item && typeof item === "object" && item.data && typeof item.data === "object") : [];
  } catch {
    return [];
  }
}

function write(storage: KeyValue | null, items: QueuedWebJob[]): void {
  memoryQueue = items;
  try {
    storage?.setItem(PENDING_WEB_JOBS_KEY, JSON.stringify(items));
  } catch {
    // 存储写不进去时内存里还留着；save 失败的提示会照常显示
  }
}

const titleOf = (item: QueuedWebJob): string =>
  [item.data.company, item.data.title].filter((v) => typeof v === "string" && v.trim()).join(" · ") || "一个岗位";

/** 把新取到的条目并进待存队列，逐条 save；成功才出队，失败的留下并返回原因。 */
export async function drainWebJobs(
  taken: QueuedWebJob[],
  save: (item: QueuedWebJob) => Promise<void>,
  storage: KeyValue | null = storageOrNull(),
): Promise<{ saved: number; failed: WebJobFailure[] }> {
  let remaining = [...read(storage), ...taken.filter((item) => item?.data && typeof item.data === "object")];
  write(storage, remaining);
  let saved = 0;
  const failed: WebJobFailure[] = [];
  for (const item of [...remaining]) {
    try {
      await save(item);
      saved += 1;
      remaining = remaining.filter((other) => other !== item);
      write(storage, remaining);
    } catch (error) {
      failed.push({ title: titleOf(item), error: error instanceof Error && error.message ? error.message : "保存失败" });
    }
  }
  return { saved, failed };
}

/** 页面上还有多少插件送来、还没存上的岗位。 */
export const pendingWebJobCount = (storage: KeyValue | null = storageOrNull()): number => read(storage).length;
