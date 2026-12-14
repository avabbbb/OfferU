// 用户本人把岗位改到终态（拿到 offer / 未通过 / 不投了）：先确认，写完给一个就地撤销。
// 未通过 / 不投了以后，岗位下没做完的事项会从今天、日历、提醒里隐藏（同一个「有效事项」谓词），所以要先说清楚。
import { JOB_STATUS, type Job, type JobStatus, write } from "@/lib/core";

export const TERMINAL_MOVES: JobStatus[] = ["offer", "rejected", "closed"];

/** 要不要先问一句；不用问返回 null。 */
export function terminalMovePrompt(job: Pick<Job, "status" | "company" | "title">, next: JobStatus): string | null {
  if (job.status === next || !TERMINAL_MOVES.includes(next)) return null;
  const name = [job.company, job.title].filter(Boolean).join(" · ") || "这个岗位";
  if (next === "offer") return `把「${name}」标成「${JOB_STATUS.offer}」？标完以后 Agent 不能再改它的状态，你可以随时撤销。`;
  return `把「${name}」改成「${JOB_STATUS[next]}」？它下面没做完的事项会从今天、日历和提醒里隐藏；改完可以马上撤销。`;
}

export type StatusMove = { change_id: number | null; status: JobStatus; label: string };

/** 改状态；终态先确认（用户取消返回 null）。返回的 change_id 给「撤销」用。 */
export async function moveJobStatus(
  job: Pick<Job, "id" | "status" | "company" | "title">,
  next: JobStatus,
  confirm: (message: string) => boolean = (message) => window.confirm(message),
): Promise<StatusMove | null> {
  const prompt = terminalMovePrompt(job, next);
  if (prompt && !confirm(prompt)) return null;
  const result = await write<{ change_id: number | null }>("save", { type: "job", id: job.id, data: { status: next } });
  const name = [job.company, job.title].filter(Boolean).join(" · ") || "岗位";
  return { change_id: result.change_id ?? null, status: next, label: `已把「${name}」改成「${JOB_STATUS[next]}」` };
}
