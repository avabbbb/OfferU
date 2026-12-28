// 原版主简历判定（Original-Resume Preservation Lock / 投递简历血缘）：
// 未绑定岗位、不是由别的简历派生/克隆出来的那份简历。多处共用这一份定义，避免各写各的。
// 与原版简历保护锁一致：doc kind=resume；job_id 为空（未挂岗位）；
// 没有正数 source_resume_id；origin 不是 tailored_copy。

import type { Json } from "../types";

export function isOriginalMasterResume(doc: Json | null | undefined): boolean {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return false;
  if (doc.kind !== "resume") return false;
  if (doc.job_id !== null && doc.job_id !== undefined) return false;
  if (typeof doc.source_resume_id === "number" && doc.source_resume_id > 0) return false;
  if (doc.origin === "tailored_copy") return false;
  return true;
}
