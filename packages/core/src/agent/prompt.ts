// Built-in Agent system prompt — canonical static-first prefix ordering with
// multi-tier PromptCacheEngine (L1 static prefix, L2 epoch-versioned shared
// workspace context + SingleFlight coalescing, L3 compiled prompt LRU).
//
// Ordering (stable → volatile) maximizes upstream LLM KV-cache prefix reuse
// across turns AND across 100 concurrent canvas agents:
//   Block 0 [Immutable]   Role identity + CORE_RULES + sorted capabilityIndex + step budget
//   Block 1 [Semi-Stable] Today + overview summary + goals + preferences + global memory index
//   Block 2 [Dynamic]     Active job project context + matched skill index & bodies

import { DOC_KIND, JOB_STATUS, MEMORY_KIND, label } from "../labels";
import { PROMPT_CACHE_BOUNDARY, promptCacheKeyFor, splitPromptForCache } from "../llm";
import { overview } from "../operations";
import { capabilityIndex } from "../tools/catalog";
import { goalPromptBlock } from "./goals";
import { formatMemorySupplementBlock, hierarchicalMemoryIndex, selectMemorySupplementIds } from "./memory-layer";
import { CORE_RULES, loadAllSkills, matchSkills, skillPrompt } from "./skills";
import { MAX_STEPS } from "./limits";
import { fnv1aHex, globalPromptCache, type CompiledPrompt, type PromptCacheEngine } from "./prompt-cache";
import { DEFAULT_PERMISSION_MODE, isModelVisibleInReadOnly, type PermissionMode } from "./sandbox";

export { MAX_STEPS } from "./limits";
export { PROMPT_CACHE_BOUNDARY, promptCacheKeyFor, splitPromptForCache } from "../llm";
import type { CoreContext, CoreStore, DocKind, JobStatus, MemoryKind, StoredRecord } from "../types";

export const AGENT_ACTOR = "助手";
const INDEX_LINES = 60;
const INDEX_CHARS = 3000;
export type MemoryArm = "none" | "index" | "full";
export type PromptRuntime = "browser" | "node" | "worker";

const BROWSER_UPLOAD_RULE = "- 当前运行在浏览器网页版，无法读取用户电脑上的本机磁盘路径；切勿向用户索要本地文件路径，请引导用户点击「导入旧简历」或在输入框上传附件（PDF / Word / 图片 / PPT）。\n";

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
  /** Optional custom PromptCacheEngine (defaults to globalPromptCache). */
  cache?: PromptCacheEngine;
  /** Current Run's frozen permission mode (read_only / edit / full). */
  permissionMode?: PermissionMode;
  /** Runtime environment (browser / node / worker). */
  runtime?: PromptRuntime;
}

const READ_ONLY_CORE_RULES = "规则：\n"
  + "- 只用工具查到的记录和用户说的话，不编造经历、数字、公司、技能。\n"
  + "- 当前为只读模式：禁止调用任何写入或修改数据的工具，也不要声称已创建、修改或删除任何记录；仅使用只读工具（以及混合工具的只读查询动作）查证事实，并将分析结论、修改建议或草拟内容直接放在回复里。\n"
  + "- 对外的事（发邮件、回复 HR、提交网申）不替用户发出，只读模式下也不写入草稿；如需给用户参考文案，直接写在回复正文里。\n"
  + "- 问值不值得投、怎么准备或核对笔试面试邮件时，先用只读工具（如 get / search / list / mail(action=list / read)）核查现有岗位、评估文档和记忆细节，不要凭标题猜内容。\n"
  + "- 引用档案里的证据（经历、数字）给出建议时，在回复里点名用了哪几条记录，关键数字原样写出来；待确认的记忆不要当成已确认事实。\n"
  + "- 做不完（工具报错、缺只有用户能定的信息、步数用完）就说清哪步没做、为什么。\n";

export function permissionRules(mode: PermissionMode): string {
  if (mode === "read_only") {
    return "- 当前权限档位：只读模式（read_only）。只允许读取与查证，不提供写工具；可结合 request_user_input 澄清问题，并把分析或建议文本直接放在回复里，等用户切到可修改权限后再执行写入。\n";
  }
  if (mode === "full") {
    return "- 当前权限档位：完全权限（full）。普通写入、修改岗位投递状态、覆盖主简历都直接生效，用户可在「最近改动」里撤销，无需等待确认卡；删除记录仍会弹确认卡，等用户批准后才执行；做完告诉用户改了什么。但仍须遵守用户个人偏好规则（记忆待确认等）与对外发信门禁（不替用户直接对外发送邮件或提交网申）。\n";
  }
  return "- 当前权限档位：可修改（edit）。普通写入会直接生效，用户可在「最近改动」里撤销，做完告诉用户改了什么；高风险操作（删除记录、把投递状态改成未通过 / 不投了或往回改、覆盖主简历）会弹出确认卡等待用户批准后才执行；投递状态往前推（想投→已投递→笔试 / 测评→面试中→offer）直接生效。\n";
}

async function projectContextBlock(store: CoreStore, jobId: number | null | undefined): Promise<string> {
  if (!jobId) return "";
  const job = await store.get("job", jobId);
  if (!job) return "";
  const [jobDocs, jobEventsAll] = await Promise.all([
    store.all("doc", jobId),
    store.all("event", jobId),
  ]);
  const jobEvents = jobEventsAll.filter((event) => !event.done);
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
 * Build the byte-stable static prompt prefix (Identity + CORE_RULES + step cap + capabilityIndex).
 * Memoized in O(1) across turns and across 100+ concurrent agents so upstream LLM KV prompt caches
 * (Anthropic cache_control / OpenAI prompt_cache_key / DeepSeek / Qwen prefix cache) achieve maximal hit rate.
 */
export function buildStaticPromptPrefix(
  tools?: readonly string[],
  maxSteps?: number,
  permissionMode: PermissionMode = DEFAULT_PERMISSION_MODE,
  runtime?: PromptRuntime,
): string {
  const steps = maxSteps || MAX_STEPS;
  const mode: PermissionMode = permissionMode ?? DEFAULT_PERMISSION_MODE;
  const visibleTools = mode === "read_only"
    ? (tools ?? []).filter((name) => isModelVisibleInReadOnly(name))
    : tools;
  // local-web uniquely registers read_file (for uploaded files) without find_files;
  // explicit runtime always overrides this capability check.
  const isBrowser = runtime === "browser"
    || (runtime === undefined && Boolean(visibleTools?.includes("read_file") && !visibleTools?.includes("find_files")));
  const runtimeKey = isBrowser ? "browser" : (runtime ?? "default");
  const toolKey = visibleTools?.length ? visibleTools.join(",") : "";
  const cacheKey = `${steps}|${mode}|${runtimeKey}|${toolKey}`;
  const hit = STATIC_PREFIX_CACHE.get(cacheKey);
  if (hit !== undefined) return hit;

  const rules = mode === "read_only" ? READ_ONLY_CORE_RULES : CORE_RULES;
  const stepRule = mode === "read_only"
    ? `- 最多调用 ${steps} 轮工具，先用 overview / search / get 查清楚再回答。\n`
    : `- 最多调用 ${steps} 轮工具，先用 overview / search / get 查清楚再写。\n`;
  const prefix = "你是 OfferU 里的求职助手。\n"
    + (visibleTools?.length ? capabilityIndex(visibleTools) : "")
    + rules
    + (isBrowser ? BROWSER_UPLOAD_RULE : "")
    + permissionRules(mode)
    + stepRule;

  if (STATIC_PREFIX_CACHE.size >= MAX_STATIC_PREFIX_CACHE) {
    const oldest = STATIC_PREFIX_CACHE.keys().next().value;
    if (oldest !== undefined) STATIC_PREFIX_CACHE.delete(oldest);
  }
  STATIC_PREFIX_CACHE.set(cacheKey, prefix);
  return prefix;
}

/**
 * Compile the canonical static-first Agent system prompt with PROMPT_CACHE_BOUNDARY,
 * 3-tier PromptCacheEngine (L1 static, L2 epoch shared + SingleFlight, L3 semantic-ID LRU),
 * and OpenAI/Anthropic KV-cache hints.
 */
export async function agentSystemPromptCompiled(
  store: CoreStore,
  ctx: CoreContext,
  options: PromptOptions = {},
): Promise<CompiledPrompt> {
  const cache = options.cache ?? globalPromptCache;
  const version = typeof store.version === "function" ? store.version() : null;
  const maxSteps = options.maxSteps || MAX_STEPS;
  const arm = options.memoryArm ?? "index";
  const permissionMode: PermissionMode = options.permissionMode ?? DEFAULT_PERMISSION_MODE;
  const toolList = options.tools?.length ? options.tools : [];
  const runtimeKey = options.runtime ?? "auto";
  const staticKey = `${maxSteps}|${permissionMode}|${runtimeKey}|${toolList.join(",")}`;

  // Tier 0 (L1): Immutable Static Prefix — 100% byte-identical across turns, days, queries, and 100 canvas agents.
  const staticBlock = cache.getOrBuildStatic(staticKey, () => buildStaticPromptPrefix(toolList, maxSteps, permissionMode, options.runtime));

  // Tier 1 (L2): Epoch-versioned Shared Workspace Context (coalesced via SingleFlight).
  const sharedKey = `${ctx.today}|${arm}`;
  const shared = await cache.getOrBuildShared(store, version, sharedKey, async () => {
    const [view, goalBlock, allSkills, ruled, baseMemory, rawMemories, rawJobs] = await Promise.all([
      overview(store, ctx),
      goalPromptBlock(store),
      loadAllSkills(store),
      arm === "index" ? preferenceRules(store) : Promise.resolve(""),
      arm === "index"
        ? hierarchicalMemoryIndex(store, null, 60, 3200)
        : arm === "full"
          ? memoryFull(store)
          : Promise.resolve(""),
      arm === "index" ? store.all("memory") : Promise.resolve([]),
      arm === "index" ? store.all("job") : Promise.resolve([]),
    ]);
    const jobScopedMemoryIds = new Set<number>();
    for (const mem of rawMemories) {
      if (typeof mem.job_id === "number" && mem.job_id > 0) jobScopedMemoryIds.add(mem.job_id);
    }
    const jobLabels: Record<number, string> = {};
    for (const job of rawJobs) jobLabels[job.id] = label(job);
    const shownMemoryIds = new Set<number>();
    if (arm === "index" && baseMemory) {
      for (const line of baseMemory.split("\n")) {
        if (line.charCodeAt(0) === 35 /* '#' */) {
          const sp = line.indexOf(" ");
          const id = Number(sp > 1 ? line.slice(1, sp) : line.slice(1));
          if (Number.isFinite(id) && id > 0) shownMemoryIds.add(id);
        }
      }
    }
    const summary: Record<string, unknown> = {
      stage: view.stage,
      next_step: view.next_step,
      jobs: Object.fromEntries(Object.entries(view.jobs).filter(([, count]) => count)),
      todos: Object.fromEntries(Object.entries(view.todos).filter(([, items]) => items.length).map(([key, items]) => [key, items.length])),
    };
    if (view.mail) summary.mail = view.mail;

    let memory = "";
    if (arm === "index") {
      memory = `用户的分层记忆索引（全局跨岗位继承 + 当前项目专属；只有标题，要细节请 get / search）：\n${baseMemory}\n`
        + (ruled ? `用户的口径和偏好（必须遵守，不当作事实）：\n${ruled}\n` : "");
    } else if (arm === "full") {
      memory = `用户的记忆（全文，新的在前；标「待确认」的还不能当事实）：\n${baseMemory}\n`;
    }

    const sharedBlock = `今天是 ${view.today}。\n`
      + `用户现在的情况（overview 摘要）：${pyJson(summary)}\n`
      + goalBlock
      + memory;

    return {
      version: version ?? -1,
      today: ctx.today,
      memoryArm: arm,
      sharedBlock,
      allSkills,
      memories: rawMemories,
      jobLabels,
      shownMemoryIds,
      jobScopedMemoryIds,
    };
  });

  // Match skills in-memory (pure RegExp test over small skill list — ~5us) to derive exact L3 key.
  // 只读也照常匹配注入技能（方法论照用）；写入由 runtime 的只读沙箱拦，技能块里注明当前只读。
  const matched = matchSkills(options.skillTexts ?? [], shared.allSkills);
  const matchedIds = matched.map((s) => s.id).join(",");
  const jobId = options.activeJobId ?? null;
  const queryTexts = options.skillTexts?.filter(Boolean) ?? [];
  const hasJobScopedMemory = jobId !== null && shared.jobScopedMemoryIds.has(jobId);
  // O(|queryTokens|) zero-alloc inverted-index Top-K supplement lookup: canonicalizes L3 key by recalled memory IDs.
  const needsMemorySupplement = arm === "index" && (
    hasJobScopedMemory || (shared.memories.length > shared.shownMemoryIds.size && queryTexts.length > 0)
  );
  const supplement = needsMemorySupplement
    ? selectMemorySupplementIds(
      shared.memories,
      shared.shownMemoryIds,
      hasJobScopedMemory ? jobId : null,
      queryTexts,
    )
    : { idsKey: "", records: [] };
  const compiledKey = `${staticBlock.hash}|${sharedKey}|j:${jobId ?? 0}|s:${matchedIds}|m:${supplement.idsKey}`;

  return cache.getOrCompile(store, version, compiledKey, async () => {
    const project = await projectContextBlock(store, jobId);
    const supplementBlock = formatMemorySupplementBlock(supplement.records, shared.jobLabels);
    const skillsBlock = skillPrompt(matched, shared.allSkills, permissionMode === "read_only");
    const text = `${staticBlock.text}${PROMPT_CACHE_BOUNDARY}${shared.sharedBlock}${project}${supplementBlock}${skillsBlock}`;
    const staticChars = staticBlock.text.length;
    const sharedChars = staticChars + PROMPT_CACHE_BOUNDARY.length + shared.sharedBlock.length;
    const promptCacheKey = `offeru_p_${staticBlock.hash}_${fnv1aHex(shared.sharedBlock).slice(0, 8)}`;
    return {
      text,
      staticChars,
      sharedChars,
      promptCacheKey,
      cacheHints: {
        enableBreakpoints: true,
        staticSystemChars: staticChars,
        sharedSystemChars: sharedChars,
        promptCacheKey,
      },
    };
  });
}

export async function agentSystemPrompt(store: CoreStore, ctx: CoreContext, options: PromptOptions = {}): Promise<string> {
  const compiled = await agentSystemPromptCompiled(store, ctx, options);
  return compiled.text;
}
