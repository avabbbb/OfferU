// 按岗位改简历：POST /api/resume/{id}/tailor（preview=true），SSE 推 start → delta…（起草）→ review…（每轮审稿）→ preview | error。
// 先预览后确认：preview 只是终稿和核对结果，一个字没写；用户点「确认写入」才 POST /tailor/commit（后端再核一遍事实）。
// abort 就是取消。review_only：不重新起草，拿已有的定制简历只跑审稿（档案补了新成果后再改一下）。
import { apiUrl } from "@/lib/core";
import { readSse } from "@/lib/sse";
import type { SkillUsage } from "@/lib/userSkills";

// 审稿给的一条修改：old 按原文精确替换成 new；跳过的带 why。
export type TailorEdit = { old: string; new: string; reason: string; category: string; why?: string };
export type TailorRound = { round: number; pages: number | null; applied: TailorEdit[]; skipped: TailorEdit[]; error?: string };
// 只写了动作、没写结果的句子（最多 3 句），拿去问用户。
export type TailorAsk = { old: string; why: string; question: string };
// 改写结果核对：终稿逐行对照档案和原简历。block 是数字找不到出处（有 block 的这一版不能写入），warn 是说法可能拔高。
export type TailorCheck = { line: string; kind: string; detail: string };
// dropped：终稿留了某条确认过的经历，它的数字或强动词却不见了；omitted：整条没写进去的经历标题（按相关性取舍，不提醒）。
export type TailorDropped = { memory_id: number; title: string; missing: string[] };
export type TailorRoleIntelligenceSummary = {
  doc_id: number;
  reused: boolean;
  sample_count: number;
  valid_full_jd_count: number;
  confidence: "high" | "medium" | "low";
  common_ground: string[];
  role_delta: string[];
  senior_benchmark_mode?: "grounded" | "snippet_only" | "inferred_without_samples";
  plus1_count?: number;
  plus2_count?: number;
};
export type TailorGroundedRubric = {
  ai_fluff_hits: string[];
  fact_veto_triggered: boolean;
  fact_veto_reason: string | null;
};
export type TailorChecks = {
  block: TailorCheck[];
  warn: TailorCheck[];
  unchecked: string;
  dropped?: TailorDropped[];
  omitted?: string[];
  rubric?: TailorGroundedRubric;
  /** 用了技能时的事实门：没有出处的数字所在分句被删掉了。 */
  skill_gate?: { removed: string[] };
  /** 所有定制都过的事实门：删掉的无出处分句（数字 / 岗位关键词）、换回档案原话的拔高句。 */
  fact_gate?: {
    removed: string[];
    /** dropped：同一行一起删掉的无出处数字分句 / 岗位关键词（老结果没有这个字段）。 */
    reverted: Array<{ from: string; to: string; detail: string; dropped?: Array<{ kind: "number" | "keyword"; text: string }> }>;
    items: Array<{ line: string; kind: "number" | "keyword" | "inflation"; detail: string; action: "removed" | "reverted"; text: string }>;
  };
};

export type TailorEvent =
  | { type: "start"; job: string }
  | { type: "research"; message: string }
  | { type: "delta"; text: string }
  | { type: "review"; round: number; pages: number | null }
  | {
    type: "done"; doc_id: number; body: string; resume: unknown; change_id: number; pages: number | null;
    rounds: TailorRound[]; notes: Record<string, string>; grounding: TailorEdit[]; asks?: TailorAsk[]; checks?: TailorChecks;
    role_intelligence?: TailorRoleIntelligenceSummary | null;
    skills_used?: SkillUsage[];
  }
  | {
    type: "preview"; target_doc_id: number | null; base_body: string | null; body: string; pages: number | null;
    rounds: TailorRound[]; notes: Record<string, string>; grounding: TailorEdit[]; asks?: TailorAsk[]; checks?: TailorChecks;
    blocked: boolean; review_only: boolean;
    role_intelligence?: TailorRoleIntelligenceSummary | null; role_intelligence_doc_id?: number | null;
    skills_used?: SkillUsage[];
  }
  | { type: "error"; message: string; draft?: string; blocked?: boolean; checks?: TailorChecks };

export type TailorPreview = Extract<TailorEvent, { type: "preview" }>;

const CATEGORY: Record<string, string> = { grounding: "出处", keyword: "关键词", depth: "技术深度", length: "篇幅", tone: "语气" };

// 把审稿过程拼成几行给人看：每轮改了什么、跳过了什么，最终页数，审稿人没法替你补的缺口。
export function tailorNotes(event: Pick<Extract<TailorEvent, { type: "done" }>, "rounds" | "pages" | "notes">): string[] {
  const notes: string[] = [];
  for (const round of event.rounds) {
    if (round.error) {
      notes.push("第 " + round.round + " 轮审稿没完成：" + round.error + "，停在这一轮");
      continue;
    }
    const parts = ["第 " + round.round + " 轮审稿改了 " + round.applied.length + " 处"];
    if (round.applied.length) {
      parts.push(round.applied.map((e) => (CATEGORY[e.category] ?? e.category) + "：" + (e.reason || e.old.slice(0, 16)).trim().replace(/[。；;.]+$/, "")).join("；"));
    }
    if (round.skipped.length) parts.push("跳过 " + round.skipped.length + " 处（" + round.skipped.map((e) => e.why).filter(Boolean).join("、") + "）");
    notes.push(parts.join("，"));
  }
  if (event.pages) notes.push("预计 " + event.pages.toFixed(1) + " 页");
  for (const [key, value] of Object.entries(event.notes ?? {})) if (value && value !== "无") notes.push(key + "：" + value);
  return notes;
}

export async function tailorResume(docId: number, jobId: number, signal: AbortSignal, onEvent: (event: TailorEvent) => void,
  options: { reviewOnly?: boolean; skills?: Array<number | string> | null } = {}): Promise<void> {
  const res = await fetch(apiUrl("/api/resume/" + docId + "/tailor"), {
    method: "POST", headers: { "Content-Type": "application/json" },
    // skills：不传 = 按岗位自动选；[] = 这次不用技能；[id] = 只用这一份
    body: JSON.stringify({ job_id: jobId, review_only: Boolean(options.reviewOnly), preview: true, ...(options.skills ? { skills: options.skills } : {}) }), signal,
  });
  if (!res.ok) throw new Error("改写请求失败（" + res.status + "），简历没动");
  await readSse(res, onEvent);
}

// 确认写入预览过的终稿：后端再核一遍事实（守卫命中 400）、预览之后目标简历被改过（409）都不写。
export async function commitTailor(docId: number, jobId: number, preview: TailorPreview): Promise<{ doc_id: number; change_id: number | null }> {
  const res = await fetch(apiUrl("/api/resume/" + docId + "/tailor/commit"), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      job_id: jobId, body: preview.body, base_body: preview.base_body, review_only: preview.review_only,
      asks: preview.asks ?? [], skills_used: preview.skills_used ?? null, role_intelligence_doc_id: preview.role_intelligence_doc_id ?? null,
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error((data && typeof data.detail === "string" ? data.detail : "写入失败（" + res.status + "）") + "。简历没动");
  return data;
}

// 追问成果：回答 → 记忆草稿（只出草稿不写库）。data 原样传给 save("memory", data, memory_id)。
export type ImpactAnswer = { old: string; question: string; answer: string };
export type ImpactDraft = { memory_id: number | null; title: string; data: Record<string, unknown>; answers: (ImpactAnswer & { add: string; flags?: string[] })[] };
export type ImpactDropped = { index: number; old: string; question: string; quote: string; add?: string; why: string };

export async function captureImpact(answers: ImpactAnswer[], jobId: number | null): Promise<{ drafts: ImpactDraft[]; dropped: ImpactDropped[] }> {
  const res = await fetch(apiUrl("/api/resume/impact"), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ answers, job_id: jobId }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error((data && typeof data.detail === "string" ? data.detail : "整理失败（" + res.status + "）") + "，档案没动");
  return data;
}

/**
 * 换回档案原话那一行要列的「换掉 / 删掉的」：拔高词（detail 里「说法：主导、独立」「入门 / 基础：Python」）+ 同一行一起删掉的数字和关键词。
 * 只列被动到的那几处，不复述整句（2026-12-14 录屏：界面只说改了「主导」，同一行的「提升 25%」「任务拆解」也没了却没提）。
 */
export function revertedChanges(item: { detail: string; dropped?: Array<{ kind: "number" | "keyword"; text: string }> }): string[] {
  const out: string[] = [];
  for (const part of item.detail.split("；")) {
    const m = part.match(/^(.*?)[:：]\s*(.+)$/);
    if (!m) continue;
    const terms = m[2].split("、").map((t) => t.trim()).filter(Boolean).map((t) => `「${t}」`).join("");
    out.push(/入门|基础/.test(m[1]) ? `档案写入门 / 基础的${terms}被写高了` : `拔高说法${terms}`);
  }
  const numbers = (item.dropped ?? []).filter((d) => d.kind === "number").map((d) => `「${d.text}」`).join("");
  const keywords = (item.dropped ?? []).filter((d) => d.kind === "keyword").map((d) => `「${d.text}」`).join("");
  if (numbers) out.push(`没出处的数字${numbers}`);
  if (keywords) out.push(`档案里没有的岗位关键词${keywords}`);
  return out;
}
