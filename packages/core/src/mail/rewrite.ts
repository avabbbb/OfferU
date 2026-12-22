// 「帮我写」：按用户指令局部改写一封邮件草稿。
// 只喂已确认档案（memory.confirmed !== false）与关联岗位 JD；模型结果过一遍 Fact Veto，
// 出现原稿和证据里没有的数字 / 主导类表述就拒绝，不把编造内容写回草稿。

import { CoreError, type CoreStore } from "../types";
import { extractJson, type LlmClient } from "../llm";
import { describeUngrounded, ungroundedClaims } from "../research/fact-guard";

export type MailRewritePreset = "concise" | "formal" | "highlight_fit" | "followup";

export interface MailRewriteInput {
  doc_id?: number | null;
  job_id?: number | null;
  subject: string;
  body: string;
  instruction: string;
  preset?: MailRewritePreset | null;
  signal?: AbortSignal;
}

export interface MailRewriteResult {
  subject: string;
  body: string;
  executor: "llm";
}

const PRESET_INSTRUCTION: Record<MailRewritePreset, string> = {
  concise: "更简短：压缩到原文约 2/3，保留称呼、事实、附件说明和落款，不要删掉岗位名。",
  formal: "更正式：用规范的商务邮件语气，不用口语和感叹号，保留原意。",
  highlight_fit: "突出岗位匹配：把已确认档案里与 JD 最相关的 1–2 条放到正文前部，不新增事实。",
  followup: "礼貌跟进：表达已投递 / 面试后的跟进与感谢，不催促、不编造进度。",
};

const SYSTEM_PROMPT = [
  "你是中文求职邮件编辑。只根据「已确认档案」「岗位 JD」和「原邮件」改写，",
  "绝不编造新的数字、公司、项目、奖项或经历；原邮件没有的事实不补。",
  "保留原邮件的称呼、落款和附件说明；正文用纯文本，段落之间空一行。",
  '只输出严格 JSON：{"subject":"...","body":"..."}，不要 Markdown 代码块。',
].join("");

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

const BLOCKED_MEMORY_KINDS = new Set(["preference", "practice", "hypothesis", "inference", "note"]);

function memoryLine(memory: Record<string, unknown>): string {
  return [text(memory.title), text(memory.body), text(memory.kind), text(memory.mode)].filter(Boolean).join(" · ");
}

export async function rewriteMailDraft(
  store: CoreStore,
  llm: LlmClient,
  input: MailRewriteInput,
): Promise<MailRewriteResult> {
  const subject = text(input.subject).slice(0, 300);
  const body = String(input.body ?? "").trim();
  const instruction = text(input.instruction) || (input.preset ? PRESET_INSTRUCTION[input.preset] : "");
  if (!body) throw new CoreError("草稿正文是空的，先写几句再让 Agent 改。", "invalid");
  if (!instruction) throw new CoreError("要告诉 Agent 怎么改，例如「更简短」或「突出岗位匹配」。", "invalid");

  const doc = typeof input.doc_id === "number" ? await store.get("doc", input.doc_id) : null;
  const jobId = typeof input.job_id === "number" ? input.job_id : doc && typeof doc.job_id === "number" ? doc.job_id : null;
  const job = jobId ? await store.get("job", jobId) : null;
  const profile = ((await store.first("profile")) ?? {}) as Record<string, unknown>;
  const profileText = ["name", "school", "major", "degree", "grad_year"]
    .map((key) => text(profile[key]))
    .filter(Boolean)
    .join(" · ");
  // Only confirmed, job-relevant experience facts; preferences / practice notes never enter the prompt.
  const memories = (await store.all("memory"))
    .filter((memory) => memory.confirmed !== false
      && !BLOCKED_MEMORY_KINDS.has(String(memory.kind ?? ""))
      && (memory.job_id == null || (jobId !== null && memory.job_id === jobId)))
    .slice(-12)
    .map((memory) => memoryLine(memory as Record<string, unknown>))
    .filter(Boolean);
  const memoryText = memories.join("\n").slice(0, 2400);
  // Fact Veto evidence is candidate evidence only; the JD must never license a claim in the candidate's voice.
  const evidence = [subject, body, profileText, memoryText].filter(Boolean).join("\n");
  const preset = input.preset ? PRESET_INSTRUCTION[input.preset] ?? "" : "";

  const userPrompt = [
    `改写指令：${instruction}`,
    preset && preset !== instruction ? `语气 / 结构要求：${preset}` : "",
    profileText ? `候选人已确认信息：${profileText}` : "",
    memoryText ? `已确认档案（只能使用这些经历和数字）：\n${memoryText}` : "",
    job ? `岗位：${text(job.company) || "（公司未填）"} · ${text(job.title) || "（岗位未填）"}\nJD：\n${text(job.jd).slice(0, 4000)}` : "",
    `原主题：${subject || "（空）"}`,
    `原正文：\n${body.slice(0, 6000)}`,
    "现在按要求改写，只输出 JSON。",
  ].filter(Boolean).join("\n\n");

  const raw = await llm.chat(
    [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: userPrompt }],
    { temperature: 0.2, json: true, maxTokens: 900, signal: input.signal },
  );
  const parsed = extractJson(raw ?? "") as { subject?: unknown; body?: unknown } | null;
  const nextSubject = text(parsed?.subject).slice(0, 300);
  const nextBody = String(parsed?.body ?? "").trim();
  if (!nextBody) throw new CoreError("Agent 没有返回可用的改写正文，草稿没动。", "upstream");

  const metric = ungroundedClaims(`${nextSubject}\n${nextBody}`, evidence);
  const metricWarning = describeUngrounded(metric);
  if (metricWarning) {
    throw new CoreError(`改写里有草稿和已确认档案里没有的事实：${metricWarning}。草稿没动，可以换个指令再试。`, "invalid");
  }

  return { subject: nextSubject || subject, body: nextBody, executor: "llm" };
}
