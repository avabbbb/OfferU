// Hierarchical Personal Memory Governance (Hark+):
// Separates user-level Global Memory (job_id === null, inherited across every session & job)
// from Job Project Memory (job_id !== null, scoped to one role, promotable to global),
// with provenance tracking (source / quote / said_at / confirmed) and conflict detection.

import { MEMORY_KIND, USER_ACTOR, label } from "../labels";
import { saveRecord, saveRecordInTx } from "../operations";
import { CoreError, type CoreContext, type CoreStore, type MemoryKind, type StoredRecord } from "../types";

export type ConfirmableFactMemoryLike = {
  kind?: string;
  tags?: readonly string[];
  source?: string | null;
};

const NON_FACT_MEMORY_KINDS = new Set(["preference", "practice", "hypothesis", "inference"]);

/**
 * Whether a memory may be confirmed as a career fact. Permissive structural signature:
 * accepts StoredRecord, frontend Memory, and AgentMemoryPanelItem without casts.
 */
export function isConfirmableFactMemory(memory: ConfirmableFactMemoryLike | null | undefined): boolean;
export function isConfirmableFactMemory(memory: object | null | undefined): boolean;
export function isConfirmableFactMemory(memory: object | null | undefined): boolean {
  if (!memory) return false;
  const candidate = memory as ConfirmableFactMemoryLike;
  if (NON_FACT_MEMORY_KINDS.has(String(candidate.kind ?? ""))) return false;
  if (String(candidate.source ?? "") === "mock_interview") return false;
  const tags = candidate.tags;
  if (tags && Array.from(tags).some((tag) => String(tag).toLowerCase() === "practice")) return false;
  return true;
}

const DEBRIEF_FACT_SUFFIX = /\s*（源自面试复盘 #\d+，待本人核实确认）\s*/g;

export function stripDebriefFactSuffix(body: string): string {
  return String(body ?? "").replace(DEBRIEF_FACT_SUFFIX, "").trim();
}

export interface SaveAndConfirmMemoryInput {
  id: number;
  title?: string;
  body?: string;
  start?: string;
  end?: string;
  mode?: string;
  promote_global?: boolean;
}

/**
 * User-only atomic memory confirmation: edits + confirmed=true (+ optional promote_global)
 * commit in ONE transaction and ONE undoable change row. Existing job_id is preserved
 * unless promote_global is true.
 */
export async function saveAndConfirmMemory(
  store: CoreStore,
  input: SaveAndConfirmMemoryInput,
  ctx: CoreContext,
): Promise<{ record: StoredRecord; change_id: number | null }> {
  if (ctx.actor !== USER_ACTOR) {
    throw new CoreError("只有用户本人能确认新事实写入长期档案。", "forbidden");
  }
  const id = Number(input.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new CoreError("memory 需要正整数 id", "invalid");
  let saved: { record: StoredRecord; change_id: number | null } = { record: null as unknown as StoredRecord, change_id: null };
  await store.transaction(async () => {
    const existing = await store.get("memory", id);
    if (!existing) throw new CoreError(`记忆 #${id} 不存在`, "not_found");
    if (!isConfirmableFactMemory(existing)) {
      throw new CoreError("模拟面试练习回答、推断或偏好记录不能直接确认为职业事实。", "forbidden");
    }
    const data: Record<string, unknown> = { confirmed: true };
    if (input.title !== undefined) {
      if (typeof input.title !== "string") throw new CoreError("title 必须是字符串", "invalid");
      data.title = input.title;
    }
    if (input.body !== undefined) {
      if (typeof input.body !== "string") throw new CoreError("body 必须是字符串", "invalid");
      data.body = stripDebriefFactSuffix(input.body);
    } else {
      const currentBody = String(existing.body ?? "");
      const cleaned = stripDebriefFactSuffix(currentBody);
      if (cleaned !== currentBody) data.body = cleaned;
    }
    for (const field of ["start", "end", "mode"] as const) {
      const value = input[field];
      if (value === undefined) continue;
      if (typeof value !== "string") throw new CoreError(`${field} 必须是字符串`, "invalid");
      data[field] = value;
    }
    if (input.promote_global === true) data.job_id = null;
    const result = await saveRecordInTx(store, { type: "memory", id, data }, ctx);
    saved = { record: result.record, change_id: result.change_id ?? null };
  });
  return saved;
}

export interface MemoryConflictHint {
  id: string;
  kind: "duplicate" | "preference_conflict" | "missing_evidence";
  memory_ids: number[];
  summary: string;
  suggested_action: string;
}

export interface LayeredMemorySummary {
  global_confirmed: StoredRecord[];
  project_confirmed: StoredRecord[];
  preferences: StoredRecord[];
  pending: StoredRecord[];
  promotable_project_ids: number[];
  conflicts: MemoryConflictHint[];
  job_labels: Record<number, string>;
}

const NEGATIVE_MARKERS = /不要|避免|禁止|不看|不写|拒绝|别写|剔除/;

function tokenSet(text: string): Set<string> {
  const cleaned = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const tokens = new Set<string>();
  for (const part of cleaned.split(/\s+/)) {
    if (part.length >= 2) tokens.add(part);
    // Add 2-char CJK bigrams so Chinese overlap is detected accurately.
    if (/[\u4e00-\u9fff]{3,}/.test(part)) {
      for (let i = 0; i < part.length - 1; i += 1) tokens.add(part.slice(i, i + 2));
    }
  }
  return tokens;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const item of a) if (b.has(item)) inter += 1;
  return inter / (a.size + b.size - inter);
}

export function detectMemoryConflicts(memories: readonly StoredRecord[]): MemoryConflictHint[] {
  const hints: MemoryConflictHint[] = [];
  const confirmed = memories.filter((m) => m.confirmed !== false);
  const tokensById = new Map(confirmed.map((m) => [m.id, tokenSet(`${String(m.title ?? "")} ${String(m.body ?? "")}`)]));

  for (let i = 0; i < confirmed.length; i += 1) {
    const a = confirmed[i];
    const ta = tokensById.get(a.id)!;
    for (let j = i + 1; j < confirmed.length; j += 1) {
      const b = confirmed[j];
      const tb = tokensById.get(b.id)!;
      const sim = jaccard(ta, tb);
      if (a.kind === "preference" && b.kind === "preference" && sim >= 0.25) {
        const aNeg = NEGATIVE_MARKERS.test(`${String(a.title ?? "")} ${String(a.body ?? "")}`);
        const bNeg = NEGATIVE_MARKERS.test(`${String(b.title ?? "")} ${String(b.body ?? "")}`);
        if (aNeg !== bNeg) {
          hints.push({
            id: `pref_conflict:${a.id}:${b.id}`,
            kind: "preference_conflict",
            memory_ids: [a.id, b.id],
            summary: `偏好 #${a.id}「${String(a.title ?? "")}」与 #${b.id}「${String(b.title ?? "")}」可能存在口径冲突`,
            suggested_action: "检查并保留较新的一条偏好，或忘记旧偏好。",
          });
          continue;
        }
      }
      if (a.kind === b.kind && sim >= 0.65) {
        hints.push({
          id: `dup:${a.id}:${b.id}`,
          kind: "duplicate",
          memory_ids: [a.id, b.id],
          summary: `记忆 #${a.id}「${String(a.title ?? "")}」与 #${b.id}「${String(b.title ?? "")}」高度相似`,
          suggested_action: a.job_id !== b.job_id
            ? "可将项目级记忆合并或提升为全局记忆，避免重复维护。"
            : "建议合并或删除较旧的一条，保持记忆库精简。",
        });
      }
    }
  }

  for (const m of confirmed) {
    if (["experience", "project"].includes(String(m.kind)) && !m.quote && m.source === "agent") {
      hints.push({
        id: `evidence:${m.id}`,
        kind: "missing_evidence",
        memory_ids: [m.id],
        summary: `记忆 #${m.id}「${String(m.title ?? "")}」来自 Agent 总结，缺少用户原话 quote`,
        suggested_action: "补充原话或来源证据，提升面试深挖与简历可信度。",
      });
    }
  }
  return hints.slice(0, 12);
}

export async function summarizeLayeredMemory(store: CoreStore): Promise<LayeredMemorySummary> {
  const [memories, jobs] = await Promise.all([store.all("memory"), store.all("job")]);
  const sorted = [...memories].sort((a, b) => b.id - a.id);
  const jobLabels: Record<number, string> = {};
  for (const job of jobs) jobLabels[job.id] = label(job);

  const pending = sorted.filter((m) => m.confirmed === false);
  const preferences = sorted.filter((m) => m.confirmed !== false && m.kind === "preference");
  const globalConfirmed = sorted.filter((m) => m.confirmed !== false && m.kind !== "preference" && !m.job_id);
  const projectConfirmed = sorted.filter((m) => m.confirmed !== false && m.kind !== "preference" && typeof m.job_id === "number");
  const promotableIds = projectConfirmed.map((m) => m.id);

  return {
    global_confirmed: globalConfirmed,
    project_confirmed: projectConfirmed,
    preferences,
    pending,
    promotable_project_ids: promotableIds,
    conflicts: detectMemoryConflicts(sorted),
    job_labels: jobLabels,
  };
}

/** Promote a job-scoped project memory into user-level Global Memory (undoable via saveRecord). */
export async function promoteMemoryToGlobal(
  store: CoreStore,
  memoryId: number,
  ctx: CoreContext,
): Promise<{ record: StoredRecord; change_id: number | null }> {
  const existing = await store.get("memory", memoryId);
  if (!existing) throw new CoreError(`记忆 #${memoryId} 不存在`, "not_found");
  const data: Record<string, unknown> = { job_id: null };
  // Preserve origin job tag so evidence traceability is never lost after promotion.
  if (typeof existing.job_id === "number") {
    const job = await store.get("job", existing.job_id);
    const originTag = job ? `源自:${label(job)}` : `源自岗位#${existing.job_id}`;
    const prevTags = Array.isArray(existing.tags) ? existing.tags.map(String) : [];
    if (!prevTags.includes(originTag)) data.tags = [...prevTags, originTag].slice(0, 12);
  }
  const saved = await saveRecord(store, { type: "memory", id: memoryId, data }, ctx);
  return { record: saved.record, change_id: saved.change_id };
}

function formatLine(memory: StoredRecord, jobLabels: Record<number, string>): string {
  const title = String(memory.title ?? "").split(/\s+/).filter(Boolean).join(" ") || "（无标题）";
  const kind = MEMORY_KIND[memory.kind as MemoryKind] ?? "其他";
  const scope = typeof memory.job_id === "number" ? ` · 岗位:${jobLabels[memory.job_id] ?? `#${memory.job_id}`}` : "";
  const pending = memory.confirmed === false ? " · 待确认" : "";
  const quoteTag = memory.quote ? " · 有原话" : "";
  return `#${memory.id} [${kind}] ${title}${scope}${quoteTag}${pending}`;
}

interface Posting {
  idx: number;
  weight: number;
}

interface MemoryInvertedIndex {
  sorted: StoredRecord[];
  postings: Map<string, Posting[]>;
  /** Reusable synchronous scratch buffers (zero heap allocation per recall). */
  scratchScores: Float32Array;
  scratchTouched: Int32Array;
  /** Pre-collected indices of job-scoped memories per job_id for O(1) project lookup. */
  byJobId: Map<number, number[]>;
}

const invertedIndexCache = new WeakMap<readonly StoredRecord[], MemoryInvertedIndex>();

function getMemoryInvertedIndex(memories: readonly StoredRecord[]): MemoryInvertedIndex {
  const cached = invertedIndexCache.get(memories);
  if (cached) return cached;
  const sorted = [...memories].sort((a, b) => b.id - a.id);
  const postings = new Map<string, Posting[]>();
  const byJobId = new Map<number, number[]>();
  const add = (tok: string, idx: number, weight: number) => {
    let list = postings.get(tok);
    if (!list) {
      list = [];
      postings.set(tok, list);
    }
    list.push({ idx, weight });
  };
  for (let idx = 0; idx < sorted.length; idx += 1) {
    const memory = sorted[idx];
    if (typeof memory.job_id === "number" && memory.job_id > 0) {
      let jl = byJobId.get(memory.job_id);
      if (!jl) {
        jl = [];
        byJobId.set(memory.job_id, jl);
      }
      jl.push(idx);
    }
    const titleTokens = tokenSet(String(memory.title ?? ""));
    const tagTokens = tokenSet(Array.isArray(memory.tags) ? memory.tags.join(" ") : "");
    const bodyTokens = tokenSet(`${String(memory.body ?? "")} ${String(memory.quote ?? "")}`);
    for (const tok of titleTokens) add(tok, idx, 3);
    for (const tok of tagTokens) {
      if (!titleTokens.has(tok)) add(tok, idx, 2);
    }
    for (const tok of bodyTokens) {
      if (!titleTokens.has(tok) && !tagTokens.has(tok)) add(tok, idx, 1.2);
    }
  }
  const built: MemoryInvertedIndex = {
    sorted,
    postings,
    scratchScores: new Float32Array(sorted.length),
    scratchTouched: new Int32Array(sorted.length),
    byJobId,
  };
  invertedIndexCache.set(memories, built);
  return built;
}

const PURE_DIGITS = /^\d+$/;

function scoreIndices(index: MemoryInvertedIndex, queryTokens: Set<string>): Map<number, number> {
  const scores = new Map<number, number>();
  if (!queryTokens.size) return scores;
  for (const tok of queryTokens) {
    const list = index.postings.get(tok);
    if (!list) continue;
    for (let i = 0; i < list.length; i += 1) {
      const p = list[i];
      scores.set(p.idx, (scores.get(p.idx) ?? 0) + p.weight);
    }
  }
  for (const [idx, hits] of scores) {
    if (index.sorted[idx].confirmed !== false) scores.set(idx, hits + 0.5);
  }
  return scores;
}

function rankSubset(
  index: MemoryInvertedIndex,
  scores: Map<number, number>,
  predicate: (m: StoredRecord) => boolean,
): StoredRecord[] {
  const matched: Array<{ m: StoredRecord; score: number }> = [];
  const rest: StoredRecord[] = [];
  for (let idx = 0; idx < index.sorted.length; idx += 1) {
    const m = index.sorted[idx];
    if (!predicate(m)) continue;
    const sc = scores.get(idx) ?? 0;
    if (sc > 0) matched.push({ m, score: sc });
    else rest.push(m);
  }
  if (matched.length > 1) {
    matched.sort((a, b) => (b.score !== a.score ? b.score - a.score : b.m.id - a.m.id));
  }
  return matched.length ? [...matched.map((e) => e.m), ...rest] : rest;
}

/**
 * Zero-allocation O(|queryTokens|) Top-K supplement selector for memories NOT
 * already present in the epoch-shared system prompt block.
 * Uses IDF specificity filtering (skipping pure numbers and >50% DF stopwords)
 * and reusable Float32Array scratch buffers, returning canonical IDs so
 * PromptCacheEngine L3 keys deduplicate across concurrent canvas agents.
 */
export function selectMemorySupplementIds(
  memories: readonly StoredRecord[],
  shownMemoryIds: ReadonlySet<number>,
  activeJobId: number | null,
  queryTexts: readonly string[],
  maxExtra = 12,
  includeUnconfirmed = false,
): { idsKey: string; records: StoredRecord[] } {
  if (!memories.length) return { idsKey: "", records: [] };
  const index = getMemoryInvertedIndex(memories);
  const scores = index.scratchScores;
  const touched = index.scratchTouched;
  let touchedCount = 0;

  const maxDf = Math.max(20, Math.floor(index.sorted.length * 0.5));
  if (queryTexts.length > 0) {
    const seenQueryTok = new Set<string>();
    for (let q = 0; q < queryTexts.length; q += 1) {
      const raw = queryTexts[q];
      if (!raw || !raw.trim()) continue;
      const toks = tokenSet(raw);
      for (const tok of toks) {
        if (seenQueryTok.has(tok) || PURE_DIGITS.test(tok)) continue;
        seenQueryTok.add(tok);
        const list = index.postings.get(tok);
        if (!list || list.length > maxDf) continue;
        for (let i = 0; i < list.length; i += 1) {
          const p = list[i];
          if (scores[p.idx] === 0) touched[touchedCount++] = p.idx;
          scores[p.idx] += p.weight;
        }
      }
    }
  }

  // Also include any unshown job-scoped memories for the active job.
  if (activeJobId !== null) {
    const jobIndices = index.byJobId.get(activeJobId);
    if (jobIndices) {
      for (let i = 0; i < jobIndices.length; i += 1) {
        const idx = jobIndices[i];
        if (scores[idx] === 0) touched[touchedCount++] = idx;
        scores[idx] += 1000; // Prioritize current job project memories
      }
    }
  }

  if (touchedCount === 0) return { idsKey: "", records: [] };

  const candidates: Array<{ idx: number; score: number }> = [];
  for (let i = 0; i < touchedCount; i += 1) {
    const idx = touched[i];
    const sc = scores[idx];
    scores[idx] = 0; // Reset scratch buffer immediately
    const m = index.sorted[idx];
    if (shownMemoryIds.has(m.id)) continue;
    if (!includeUnconfirmed && m.confirmed === false) continue;
    candidates.push({ idx, score: sc + (m.confirmed !== false ? 0.5 : 0) });
  }
  if (!candidates.length) return { idsKey: "", records: [] };

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return index.sorted[b.idx].id - index.sorted[a.idx].id;
  });

  const picked = candidates.slice(0, maxExtra);
  const records = picked.map((e) => index.sorted[e.idx]);
  const idsKey = records.map((r) => r.id).join(",");
  return { idsKey, records };
}

export function formatMemorySupplementBlock(
  records: readonly StoredRecord[],
  jobLabels: Record<number, string>,
  maxChars = 1400,
): string {
  if (!records.length) return "";
  const lines: string[] = [];
  let chars = 0;
  for (const m of records) {
    const line = formatLine(m, jobLabels);
    if (chars + line.length + 1 > maxChars) break;
    lines.push(line);
    chars += line.length + 1;
  }
  return lines.length ? `与本轮问题高相关的历史/项目记忆补充：\n${lines.join("\n")}\n` : "";
}

/**
 * Hierarchical memory index for Agent system prompt with relevance-ranked Top-K retrieval:
 * 1) Global Personal Memory (inherited across all sessions and jobs; relevance-ranked when query/job context exists)
 * 2) Current Job Project Memory (when activeJobId is set)
 * 3) Other Project Memories that can be referenced across roles (relevance-ranked)
 */
export async function hierarchicalMemoryIndex(
  store: CoreStore,
  activeJobId?: number | null,
  maxLines = 60,
  maxChars = 3200,
  queryTexts?: readonly string[],
  includeUnconfirmed = false,
): Promise<string> {
  const [memories, jobs] = await Promise.all([store.all("memory"), store.all("job")]);
  if (!memories.length) return "（还没有记忆）";
  const unconfirmedCount = memories.filter((m) => m.confirmed === false).length;
  const visibleMemories = includeUnconfirmed ? memories : memories.filter((m) => m.confirmed !== false);
  const unconfirmedFooter = !includeUnconfirmed && unconfirmedCount > 0
    ? `（另有 ${unconfirmedCount} 条待确认经历暂未纳入事实索引，待用户确认后自动生效）`
    : "";
  if (!visibleMemories.length) return unconfirmedFooter || "（还没有记忆）";
  const index = getMemoryInvertedIndex(visibleMemories);

  const jobLabels: Record<number, string> = {};
  for (const job of jobs) jobLabels[job.id] = label(job);

  const activeJob = activeJobId ? jobs.find((j) => j.id === activeJobId) : undefined;
  const queryParts = [
    ...(queryTexts ?? []).filter((t) => typeof t === "string" && t.trim().length > 0),
    ...(activeJob ? [String(activeJob.company ?? ""), String(activeJob.title ?? ""), String(activeJob.jd ?? "").slice(0, 400)] : []),
  ];
  const queryTokens = queryParts.length ? tokenSet(queryParts.join(" ")) : new Set<string>();
  const scores = scoreIndices(index, queryTokens);

  const globalMems = rankSubset(index, scores, (m) => !m.job_id);
  const currentProjectMems = activeJobId
    ? rankSubset(index, scores, (m) => m.job_id === activeJobId)
    : [];
  const otherProjectMems = rankSubset(
    index,
    scores,
    (m) => typeof m.job_id === "number" && m.job_id !== activeJobId,
  );

  const lines: string[] = [];
  let chars = 0;
  const push = (text: string): boolean => {
    if (lines.length >= maxLines || chars + text.length + 1 > maxChars) return false;
    lines.push(text);
    chars += text.length + 1;
    return true;
  };

  if (globalMems.length) {
    push(queryTokens.size ? "【全局个人记忆（按与当前话题相关性 + 时间排序）】" : "【全局个人记忆（跨会话、跨岗位自动继承）】");
    for (const m of globalMems) if (!push(formatLine(m, jobLabels))) break;
  }
  if (currentProjectMems.length) {
    push(`【当前项目专属记忆（岗位 #${activeJobId}）】`);
    for (const m of currentProjectMems) if (!push(formatLine(m, jobLabels))) break;
  }
  if (otherProjectMems.length && lines.length < maxLines) {
    push("【其他岗位项目记忆（跨岗位可按需引用或建议提升为全局）】");
    for (const m of otherProjectMems) if (!push(formatLine(m, jobLabels))) break;
  }

  const shownCount = lines.filter((line) => line.startsWith("#")).length;
  if (index.sorted.length > shownCount) {
    lines.push(`……还有 ${index.sorted.length - shownCount} 条更早的没列出，要找就 search`);
  }
  if (unconfirmedFooter) lines.push(unconfirmedFooter);
  return lines.join("\n");
}
