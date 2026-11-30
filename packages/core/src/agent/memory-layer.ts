// Hierarchical Personal Memory Governance (Hark+):
// Separates user-level Global Memory (job_id === null, inherited across every session & job)
// from Job Project Memory (job_id !== null, scoped to one role, promotable to global),
// with provenance tracking (source / quote / said_at / confirmed) and conflict detection.

import { MEMORY_KIND, label } from "../labels";
import { saveRecord } from "../operations";
import { CoreError, type CoreContext, type CoreStore, type MemoryKind, type StoredRecord } from "../types";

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

function relevanceScore(memory: StoredRecord, queryTokens: Set<string>): number {
  if (!queryTokens.size) return 0;
  const titleTokens = tokenSet(String(memory.title ?? ""));
  const bodyTokens = tokenSet(`${String(memory.body ?? "")} ${String(memory.quote ?? "")}`);
  const tagTokens = tokenSet(Array.isArray(memory.tags) ? memory.tags.join(" ") : "");
  let hits = 0;
  for (const tok of queryTokens) {
    if (titleTokens.has(tok)) hits += 3;
    else if (tagTokens.has(tok)) hits += 2;
    else if (bodyTokens.has(tok)) hits += 1.2;
  }
  if (hits === 0) return 0;
  return hits + (memory.confirmed !== false ? 0.5 : 0);
}

function rankByQueryAndRecency(items: readonly StoredRecord[], queryTokens: Set<string>): StoredRecord[] {
  if (!queryTokens.size) return [...items].sort((a, b) => b.id - a.id);
  const scored = items.map((item) => ({ item, score: relevanceScore(item, queryTokens) }));
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.item.id - a.item.id;
  });
  return scored.map((entry) => entry.item);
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
): Promise<string> {
  const [memories, jobs] = await Promise.all([store.all("memory"), store.all("job")]);
  const sorted = [...memories].sort((a, b) => b.id - a.id);
  if (!sorted.length) return "（还没有记忆）";

  const jobLabels: Record<number, string> = {};
  for (const job of jobs) jobLabels[job.id] = label(job);

  const activeJob = activeJobId ? jobs.find((j) => j.id === activeJobId) : undefined;
  const queryParts = [
    ...(queryTexts ?? []).filter((t) => typeof t === "string" && t.trim().length > 0),
    ...(activeJob ? [String(activeJob.company ?? ""), String(activeJob.title ?? ""), String(activeJob.jd ?? "").slice(0, 400)] : []),
  ];
  const queryTokens = queryParts.length ? tokenSet(queryParts.join(" ")) : new Set<string>();

  const globalMems = rankByQueryAndRecency(sorted.filter((m) => !m.job_id), queryTokens);
  const currentProjectMems = activeJobId
    ? rankByQueryAndRecency(sorted.filter((m) => m.job_id === activeJobId), queryTokens)
    : [];
  const otherProjectMems = rankByQueryAndRecency(
    sorted.filter((m) => typeof m.job_id === "number" && m.job_id !== activeJobId),
    queryTokens,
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
  if (sorted.length > shownCount) {
    lines.push(`……还有 ${sorted.length - shownCount} 条更早的没列出，要找就 search`);
  }
  return lines.join("\n");
}
