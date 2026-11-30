// Built-in Agent system prompt — port of backend/app/core/agent.py
// (system_prompt / memory_index / memory_full), core/tailor.py rules(), plus
// the host suffix from services/embedded_agent_host.py _system_prompt.
// The rule text is copied verbatim from Python.

import { epochCached } from "../concurrency";
import { DOC_KIND, JOB_STATUS, MEMORY_KIND, label } from "../labels";
import { PROMPT_CACHE_BOUNDARY, promptCacheKeyFor, splitPromptForCache } from "../llm";
import { overview } from "../operations";
import { capabilityIndex } from "../tools/catalog";
import { goalPromptBlock } from "./goals";
import { hierarchicalMemoryIndex } from "./memory-layer";
import { CORE_RULES, loadAllSkills, matchSkills, skillPrompt, type AgentSkill } from "./skills";
import { MAX_STEPS } from "./limits";

export { MAX_STEPS } from "./limits";
export { PROMPT_CACHE_BOUNDARY, promptCacheKeyFor, splitPromptForCache } from "../llm";
import type { CoreContext, CoreStore, DocKind, JobStatus, MemoryKind, StoredRecord } from "../types";

export const AGENT_ACTOR = "助手";
const INDEX_LINES = 60;
const INDEX_CHARS = 3000;
export type MemoryArm = "none" | "index" | "full";


export const HOST_PROMPT_SUFFIX = "\n缺少只有用户能定的偏好或取舍时，用 request_user_input 问一句。";

/** json.dumps(value, ensure_ascii=False) with Python's default ", " / ": " separators. */
export function pyJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(pyJson).join(", ")}]`;
  if (typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>).map(([key, item]) => `${JSON.stringify(key)}: ${pyJson(item)}`).join(", ")}}`;
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  return JSON.stringify(value);
}

function head(memory: StoredRecord): string {
  const title = String(memory.title ?? "").split(/\s+/).filter(Boolean).join(" ") || "（无标题）";
  const line = `#${memory.id} [${MEMORY_KIND[memory.kind as MemoryKind] ?? "其他"}] ${title}`;
  return memory.confirmed === false ? `${line} · 待确认` : line;
}

export async function memoryIndex(store: CoreStore): Promise<string> {
  const memories = [...await store.all("memory")].sort((a, b) => b.id - a.id);
  const lines: string[] = [];
  let size = 0;
  for (const memory of memories) {
    const line = head(memory);
    if (lines.length >= INDEX_LINES || size + line.length + 1 > INDEX_CHARS) break;
    lines.push(line);
    size += line.length + 1;
  }
  if (memories.length > lines.length) lines.push(`……还有 ${memories.length - lines.length} 条更早的没列出，要找就 search`);
  return lines.join("\n") || "（还没有记忆）";
}

export async function memoryFull(store: CoreStore): Promise<string> {
  const blocks = [...await store.all("memory")].sort((a, b) => b.id - a.id).map((memory) => {
    const quote = memory.quote ? `（用户原话：${String(memory.quote)}）` : "";
    return [head(memory), String(memory.body ?? "").trim(), quote].filter(Boolean).join("\n");
  });
  return blocks.join("\n\n") || "（还没有记忆）";
}

/** core/tailor.py rules(): confirmed kind=preference memories, one "- title：body" line each. */
export async function preferenceRules(store: CoreStore): Promise<string> {
  const usable = [...await store.all("memory")].sort((a, b) => a.id - b.id).filter((memory) => memory.confirmed !== false);
  return usable
    .filter((memory) => memory.kind === "preference")
    .map((memory) => [String(memory.title ?? "").trim(), String(memory.body ?? "").trim()].filter(Boolean).join("："))
    .filter(Boolean)
    .map((line) => `- ${line}`)
    .join("\n");
}

export interface PromptOptions {
  maxSteps?: number;
  memoryArm?: MemoryArm;
  /** Tool names this run has; adds the capability index (tools/catalog.ts). */
  tools?: readonly string[];
  /** The user's message and recent conversation: skills whose triggers match are loaded up front. */
  skillTexts?: readonly string[];
  /** Active job project id for job-scoped conversations (conv_job_<id>_*). */
  activeJobId?: number | null;
}

async function projectContextBlock(store: CoreStore, jobId: number | null | undefined): Promise<string> {
  if (!jobId) return "";
  const job = await store.get("job", jobId);
  if (!job) return "";
  const [docs, events] = await Promise.all([
    store.all("doc"),
    store.all("event"),
  ]);
  const jobDocs = docs.filter((doc) => doc.job_id === jobId);
  const jobEvents = events.filter((event) => event.job_id === jobId && !event.done);
  const docSummary = jobDocs.length
    ? jobDocs.map((doc) => `#${doc.id} [${DOC_KIND[doc.kind as DocKind] ?? String(doc.kind ?? "文档")}] ${String(doc.title ?? "未命名")}`).join("；")
    : "暂无";
  const eventSummary = jobEvents.length
    ? jobEvents.map((event) => `${String(event.title ?? "事项")}${event.at ? `（${String(event.at).replace("T", " ")}）` : ""}`).join("；")
    : "暂无";
  const status = JOB_STATUS[job.status as JobStatus] ?? String(job.status ?? "");
  const score = typeof job.score === "number" ? ` · 匹配分 ${job.score}` : "";
  const city = job.city ? ` · ${String(job.city)}` : "";
  return `当前项目空间（本对话专属岗位，默认围绕它展开，需要看 JD 全文请 get job #${job.id}）：\n`
    + `- 岗位：#${job.id} ${label(job)}（${status}${score}${city}）\n`
    + `- 关联文档：${docSummary}\n`
    + `- 未完成日程：${eventSummary}\n`;
}

const STATIC_PREFIX_CACHE = new Map<string, string>();
const MAX_STATIC_PREFIX_CACHE = 64;

/**
 * Build the byte-stable static prompt prefix (Identity + CORE_RULES + capabilityIndex + step cap).
 * Memoized in O(1) across turns and across 100+ concurrent agents so upstream LLM KV prompt caches
 * (Anthropic cache_control / OpenAI prompt_cache_key / DeepSeek / Qwen prefix cache) achieve maximal hit rate.
 */
export function buildStaticPromptPrefix(tools?: readonly string[], maxSteps?: number): string {
  const steps = maxSteps || MAX_STEPS;
  const toolKey = tools?.length ? tools.join(",") : "";
  const cacheKey = `${steps}|${toolKey}`;
  const hit = STATIC_PREFIX_CACHE.get(cacheKey);
  if (hit !== undefined) return hit;

  const prefix = "你是 OfferU 里的求职助手。\n"
    + CORE_RULES
    + `- 最多调用 ${steps} 轮工具，先用 overview / search / get 查清楚再写。\n`
    + (tools?.length ? capabilityIndex(tools) : "");

  if (STATIC_PREFIX_CACHE.size >= MAX_STATIC_PREFIX_CACHE) {
    const oldest = STATIC_PREFIX_CACHE.keys().next().value;
    if (oldest !== undefined) STATIC_PREFIX_CACHE.delete(oldest);
  }
  STATIC_PREFIX_CACHE.set(cacheKey, prefix);
  return prefix;
}

export async function agentSystemPrompt(store: CoreStore, ctx: CoreContext, options: PromptOptions = {}): Promise<string> {
  const arm = options.memoryArm ?? "index";
  const staticPrefix = buildStaticPromptPrefix(options.tools, options.maxSteps);

  // Execute all dynamic reads in parallel, with epoch-cached + singleflight-coalesced shared snapshots.
  const [view, goalBlock, project, allSkills, memory] = await Promise.all([
    overview(store, ctx),
    epochCached(store, "prompt:goal", () => goalPromptBlock(store)),
    options.activeJobId
      ? epochCached(store, `prompt:project:${options.activeJobId}`, () => projectContextBlock(store, options.activeJobId))
      : Promise.resolve(""),
    epochCached(store, "prompt:skills", () => loadAllSkills(store)),
    arm === "index"
      ? Promise.all([
        epochCached(store, "prompt:pref_rules", () => preferenceRules(store)),
        options.skillTexts?.length
          ? hierarchicalMemoryIndex(store, options.activeJobId, 60, 3200, options.skillTexts)
          : epochCached(store, `prompt:mem_idx:${options.activeJobId ?? "global"}`, () => hierarchicalMemoryIndex(store, options.activeJobId, 60, 3200)),
      ]).then(([ruled, idx]) =>
        `用户的分层记忆索引（全局跨岗位继承 + 当前项目专属；只有标题，要细节请 get / search）：\n${idx}\n`
        + (ruled ? `用户的口径和偏好（必须遵守，不当作事实）：\n${ruled}\n` : ""))
      : arm === "full"
        ? epochCached(store, "prompt:mem_full", () => memoryFull(store)).then(
          (full) => `用户的记忆（全文，新的在前；标「待确认」的还不能当事实）：\n${full}\n`,
        )
        : Promise.resolve(""),
  ]);

  const summary: Record<string, unknown> = {
    stage: view.stage,
    next_step: view.next_step,
    jobs: Object.fromEntries(Object.entries(view.jobs).filter(([, count]) => count)),
    todos: Object.fromEntries(Object.entries(view.todos).filter(([, items]) => items.length).map(([key, items]) => [key, items.length])),
  };
  if (view.mail) summary.mail = view.mail;

  const dynamicSuffix = `今天是 ${view.today}。\n`
    + `用户现在的情况（overview 摘要）：${pyJson(summary)}\n`
    + goalBlock
    + project
    + memory
    + skillPrompt(matchSkills(options.skillTexts ?? [], allSkills), allSkills);

  return `${staticPrefix}${PROMPT_CACHE_BOUNDARY}${dynamicSuffix}`;
}
