// Product Dreaming — Local-First Sleep-Time Career Memory Consolidation Engine
// Pure TypeScript: zero React, zero DOM, zero node:*, 0 KB cloud upload, strictly isolated from Git Developer Memory.
//
// First Principles (OpenAI Dreaming V3 + Anthropic "The Components of Agent Memory"):
//   1. Never silently promote AI guesses into career facts: emit transparent, per-action proposals
//      (MERGE duplicate drafts, CORRECT stale temporal status, PROMOTE high-value quantitative evidence).
//   2. Honest NOOP: when the user's career archive is already tidy, emit status="NOOP" and touch 0 records.
//   3. Every applied consolidation writes through saveRecord / deleteRecord with real undoable change_ids.

import { deleteRecordInTx, saveRecordInTx } from "../operations";
import { CoreError, type CoreContext, type CoreStore, type StoredRecord } from "../types";
import { todayIso } from "../labels";
import { newBatchId } from "../job-identity";
import { isConfirmableFactMemory } from "./memory-layer";

export type ProductDreamOp = "MERGE" | "CORRECT" | "PROMOTE";

export interface ProductDreamAction {
  id: string;
  op: ProductDreamOp;
  op_label: string;
  title: string;
  why: string;
  target_memory_id: number;
  duplicate_memory_id?: number;
  before_preview: string;
  after_preview: string;
  metrics_preserved: string[];
  /** Executable mutation payload verified at apply time */
  mutation:
    | { kind: "merge_into"; keep_id: number; drop_id: number; next_body: string }
    | { kind: "correct_memory"; id: number; next_title: string; next_body: string; confirm: boolean }
    | { kind: "promote_memory"; id: number };
}

export interface ProductDreamPreviewResult {
  status: "READY" | "NOOP";
  elapsed_ms: number;
  tokens_used: 0;
  privacy: {
    local_only: true;
    cloud_upload_bytes: 0;
    git_isolated: true;
  };
  stats: {
    total_memories: number;
    confirmed_memories: number;
    pending_memories: number;
    proposed_actions: number;
  };
  headline: string;
  actions: ProductDreamAction[];
}

export interface ProductDreamApplyResult {
  applied_count: number;
  change_ids: number[];
  remaining_actions: number;
  status: "READY" | "NOOP";
}

const METRIC_RE = /\d+(?:\.\d+)?(?:%|倍|x|×|ms|s|条|万|k|K)/g;
const STALE_FUTURE_RE = /(?:即将参加|准备参加|待参加|下周(?:参加)?(?:一面|二面|笔试)|明天(?:一面|笔试))/;
const STAGE_LABELS: Record<string, string> = {
  saved: "想投",
  applied: "已投递",
  test: "笔试/测评中",
  interview: "面试中",
  offer: "已拿 Offer",
  rejected: "已结束",
  closed: "已关闭",
};

function tokenizeBilingual(text: string): Set<string> {
  const lower = text.toLowerCase();
  const out = new Set<string>();
  for (const m of lower.matchAll(/[a-z0-9+#.]{2,}/g)) out.add(m[0]);
  for (const chunk of lower.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    for (let i = 0; i < chunk.length - 1; i += 1) {
      out.add(chunk.slice(i, i + 2));
    }
  }
  return out;
}

function containmentScore(smaller: Set<string>, larger: Set<string>): number {
  if (smaller.size === 0 || larger.size === 0) return 0;
  let inter = 0;
  for (const t of smaller) {
    if (larger.has(t)) inter += 1;
  }
  return inter / Math.min(smaller.size, larger.size);
}

function extractMetrics(text: string): string[] {
  return [...new Set([...text.matchAll(METRIC_RE)].map((m) => m[0]))];
}

function shortText(text: string, limit = 120): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > limit ? `${s.slice(0, limit)}…` : s;
}

function memoryText(m: StoredRecord): string {
  return `${String(m.title ?? "")} ${String(m.body ?? "")} ${Array.isArray(m.tags) ? m.tags.join(" ") : ""}`.trim();
}

/** Normalize a company name for exact matching (case, punctuation, common corporate suffixes). */
export function normalizeCompanyMatchKey(name: unknown): string {
  let key = String(name ?? "")
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[（）()【】\[\]·•.,，。:：\-_/／\\]/g, "");
  for (let i = 0; i < 4; i += 1) {
    const next = key.replace(/(?:网络科技有限公司|科技有限公司|有限责任公司|股份有限公司|有限公司|公司|集团|网络科技|信息技术|inc\.?|ltd\.?|corp\.?|limited|llc)$/i, "");
    if (next === key) break;
    key = next;
  }
  return key;
}

const COMPANY_CONTEXT_WORDS = /(?:面试|笔试|简历|投递|岗位|职位|邀约|通知|提醒|备忘|进度|一面|二面|三面|终面|HR面|以及|或者|和|与|或|的)/gi;

function companyScanText(text: string): string {
  return String(text ?? "")
    .replace(COMPANY_CONTEXT_WORDS, "§")
    .replace(/[\s（）()【】\[\]·•.,，。:：\-_/／\\!！?？;；"'“”‘’]/g, "§")
    .split("§")
    .map((part) => normalizeCompanyMatchKey(part))
    .filter(Boolean)
    .join("§");
}

/** Full normalized company boundary match: "腾讯音乐" never matches a bare "腾讯" and vice versa. */
function mentionsCompany(text: string, company: unknown): boolean {
  const key = normalizeCompanyMatchKey(company);
  if (!key) return false;
  for (const segment of companyScanText(text).split("§")) {
    if (!segment) continue;
    let from = 0;
    while (from <= segment.length - key.length) {
      const idx = segment.indexOf(key, from);
      if (idx < 0) break;
      const before = idx > 0 ? segment[idx - 1] : "";
      const after = idx + key.length < segment.length ? segment[idx + key.length] : "";
      const asciiWord = /[a-z0-9]/;
      const beforeOk = !(before && asciiWord.test(before));
      const afterOk = !after || !(/[\u4e00-\u9fff]/.test(after) || asciiWord.test(after));
      if (beforeOk && afterOk) return true;
      from = idx + 1;
    }
  }
  return false;
}

function matchJobForMemory(memory: StoredRecord, jobs: readonly StoredRecord[]): StoredRecord | null {
  if (memory.job_id != null) {
    const byId = jobs.find((job) => job.id === memory.job_id);
    if (byId) return byId;
  }
  const text = `${String(memory.title ?? "")}\n${String(memory.body ?? "")}`;
  return jobs.find((job) => mentionsCompany(text, job.company)) ?? null;
}

function normalizeSentenceForCompare(text: string): string {
  return String(text ?? "").replace(/\s+/g, "").replace(/[，。；：、,.!?！？：;（）()"“”‘’]/g, "").toLowerCase();
}

function splitSentences(text: string): string[] {
  return String(text ?? "")
    .split(/(?<=[。！？!?；;\n])/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

/** Append only sentences from the dropped draft that are not already present in the canonical body. */
function mergeBodiesPreservingUnique(canonBody: string, candBody: string, extraMetrics: string[]): string {
  const canonNorm = normalizeSentenceForCompare(canonBody);
  const kept: string[] = [];
  for (const sentence of splitSentences(candBody)) {
    const norm = normalizeSentenceForCompare(sentence);
    if (!norm) continue;
    if (canonNorm.includes(norm)) continue;
    if (kept.some((prev) => {
      const prevNorm = normalizeSentenceForCompare(prev);
      return prevNorm.includes(norm) || norm.includes(prevNorm);
    })) continue;
    kept.push(sentence);
  }
  const supplement = kept.join(" ");
  const missingMetrics = extraMetrics.filter((metric) => !`${canonBody}${supplement}`.includes(metric));
  if (!supplement && !missingMetrics.length) return canonBody.trim();
  const addition = supplement
    ? `（合并补充：${supplement}${missingMetrics.length ? `；补充指标：${missingMetrics.join("、")}` : ""}）`
    : `（补充指标：${missingMetrics.join("、")}）`;
  return `${canonBody.trim()}${addition}`;
}

/**
 * Inspect the user's private local workspace (IndexedDB / SQLite) and compute deterministic
 * 0-Token Product Dreaming consolidation proposals without modifying any record yet.
 */
export async function previewProductDreaming(store: CoreStore): Promise<ProductDreamPreviewResult> {
  const t0 = Date.now();
  const [memories, jobs, events] = await Promise.all([
    store.all("memory"),
    store.all("job"),
    store.all("event"),
  ]);

  const sorted = [...memories].sort((a, b) => a.id - b.id);
  const confirmed = sorted.filter((m) => m.confirmed !== false);
  const pending = sorted.filter((m) => m.confirmed === false);

  const actions: ProductDreamAction[] = [];
  const claimedIds = new Set<number>();

  // 1. MERGE_DUPLICATE: Find duplicate/overlapping draft notes that repeat an existing confirmed memory
  for (const cand of pending) {
    if (claimedIds.has(cand.id)) continue;
    const candRaw = memoryText(cand);
    if (STALE_FUTURE_RE.test(candRaw)) continue;
    const candToks = tokenizeBilingual(candRaw);
    let bestCanon: StoredRecord | null = null;
    let bestSim = 0;
    for (const canon of confirmed) {
      if (String(canon.kind ?? "") === "preference") continue;
      const sim = containmentScore(candToks, tokenizeBilingual(memoryText(canon)));
      if (sim > bestSim) {
        bestSim = sim;
        bestCanon = canon;
      }
    }
    if (bestCanon && bestSim >= 0.34) {
      const canonBody = String(bestCanon.body ?? "").trim();
      const candBody = String(cand.body ?? "").trim();
      const canonMetrics = extractMetrics(canonBody);
      const extraMetrics = extractMetrics(candBody).filter((m) => !canonMetrics.includes(m));
      const nextBody = mergeBodiesPreservingUnique(canonBody, candBody, extraMetrics);

      actions.push({
        id: `merge-${cand.id}-into-${bestCanon.id}`,
        op: "MERGE",
        op_label: "MERGE · 合并重复草稿",
        title: `将重复草稿 #${cand.id} 合并进已确认经历 #${bestCanon.id}`,
        why: `这条零碎草稿与你已确认的「${String(bestCanon.title ?? `#${bestCanon.id}`)}」内容高度重合（相似度 ${Math.round(bestSim * 100)}%），合并后简历改写与检索更干净，且保留全部真实数据。`,
        target_memory_id: bestCanon.id,
        duplicate_memory_id: cand.id,
        before_preview: `重复草稿 #${cand.id}：${shortText(`${String(cand.title ?? "")} — ${candBody}`)}`,
        after_preview: `保留主记忆 #${bestCanon.id}（已确认）：${shortText(nextBody)}`,
        metrics_preserved: [...new Set([...canonMetrics, ...extraMetrics])],
        mutation: { kind: "merge_into", keep_id: bestCanon.id, drop_id: cand.id, next_body: nextBody },
      });
      claimedIds.add(cand.id);
    }
  }

  // 2. CORRECT_STALE_TEMPORAL: Catch outdated "about to interview/test" notes when job/event already moved forward
  const today = todayIso();
  for (const m of sorted) {
    if (claimedIds.has(m.id)) continue;
    const title = String(m.title ?? "").trim();
    const body = String(m.body ?? "").trim();
    const combined = `${title} ${body}`;
    if (!STALE_FUTURE_RE.test(combined)) continue;

    // Match referenced job by exact job_id or full normalized company name boundary
    const matchedJob = matchJobForMemory(m, jobs);
    const hasPastEvent = matchedJob
      ? events.some((e) => e.job_id === matchedJob.id && (Boolean(e.done) || String(e.at ?? "").slice(0, 10) < today))
      : false;
    const jobAdvanced = matchedJob && ["interview", "offer", "rejected", "closed"].includes(String(matchedJob.status ?? ""));

    if (matchedJob && (jobAdvanced || hasPastEvent)) {
      const company = String(matchedJob.company ?? "目标公司");
      const stageText = STAGE_LABELS[String(matchedJob.status ?? "")] ?? String(matchedJob.status ?? "已推进");
      const cleanedTitle = title
        .replace(/备忘[:：]\s*/g, "")
        .replace(STALE_FUTURE_RE, "已跟进")
        .replace(/（待准备[^）]*）/g, "")
        .trim() || `${company} 面试进度归档`;
      const cleanedBody = body
        .replace(STALE_FUTURE_RE, `已推进至「${stageText}」阶段的`)
        .trim();
      const nextBody = cleanedBody.includes(stageText)
        ? cleanedBody
        : `${cleanedBody}（已核对投递看板：${company} 当前已进入「${stageText}」，自动纠偏旧时间状态）`;

      actions.push({
        id: `correct-${m.id}`,
        op: "CORRECT",
        op_label: "CORRECT · 过时时间纠偏",
        title: `把过时备忘 #${m.id} 同步为「${company} · ${stageText}」最新事实`,
        why: `你的档案还停留在“即将参加”的旧备忘，但投递看板里 ${company} 已经推进到「${stageText}」——像大脑睡前刷新时间线一样纠偏后，Agent 下次不会再把旧进度当成未发生！`,
        target_memory_id: m.id,
        before_preview: `${title}：${shortText(body)}`,
        after_preview: `${cleanedTitle}：${shortText(nextBody)}`,
        metrics_preserved: extractMetrics(combined),
        mutation: {
          kind: "correct_memory",
          id: m.id,
          next_title: cleanedTitle,
          next_body: nextBody,
          confirm: true,
        },
      });
      claimedIds.add(m.id);
    }
  }

  // 3. PROMOTE_VERIFIED_EVIDENCE: Surface unconfirmed high-value memories with concrete metrics for explicit user confirmation
  for (const cand of pending) {
    if (claimedIds.has(cand.id)) continue;
    if (!isConfirmableFactMemory(cand)) continue;
    const title = String(cand.title ?? "").trim();
    const body = String(cand.body ?? "").trim();
    const metrics = extractMetrics(`${title} ${body}`);
    if (metrics.length === 0 && body.length < 24) continue;

    actions.push({
      id: `promote-${cand.id}`,
      op: "PROMOTE",
      op_label: "PROMOTE · 晋升长期档案证据",
      title: `确认并晋升待核对经历 #${cand.id}（含真实指标 ${metrics.slice(0, 3).join(" / ") || "项目实战"}）`,
      why: "AI 发现的新经历不会擅自变成你的简历事实；点确认晋升后，它会被装进长期黄金证据库，下次「原汤逐句红绿 Diff」就能自动引用并附上出处盾牌！",
      target_memory_id: cand.id,
      before_preview: `[待确认] ${title} — ${shortText(body)}`,
      after_preview: `[已确认黄金证据] ${title.replace(/^待确认经历[:：]\s*/, "")} — ${shortText(body)}`,
      metrics_preserved: metrics,
      mutation: { kind: "promote_memory", id: cand.id },
    });
    claimedIds.add(cand.id);
  }

  const status = actions.length > 0 ? "READY" : "NOOP";
  const headline = status === "NOOP"
    ? "🌙 睡前体检完毕：你的个人求职档案干干净净，没有重复草稿、过时进度或待晋升证据，今晚安心休息（NOOP · 0 改动）！"
    : `🌙 睡前体检发现了 ${actions.length} 条可优化记忆（全部 0-Token 本机算完，由你逐条点头才写入，随时 1 秒撤销）`;

  return {
    status,
    elapsed_ms: Math.max(1, Date.now() - t0),
    tokens_used: 0,
    privacy: {
      local_only: true,
      cloud_upload_bytes: 0,
      git_isolated: true,
    },
    stats: {
      total_memories: sorted.length,
      confirmed_memories: confirmed.length,
      pending_memories: pending.length,
      proposed_actions: actions.length,
    },
    headline,
    actions,
  };
}

/**
 * Apply user-approved Product Dreaming actions through standard saveRecord / deleteRecord
 * so every single mutation produces real undoable change_ids.
 */
export async function applyProductDreamActions(
  store: CoreStore,
  actionIds: string[],
  ctx: CoreContext,
): Promise<ProductDreamApplyResult> {
  if (!Array.isArray(actionIds) || actionIds.length === 0) {
    throw new CoreError("请至少选择一条要执行的整理建议", "invalid");
  }
  const preview = await previewProductDreaming(store);
  const wanted = new Set(actionIds);
  const selected = preview.actions.filter((a) => wanted.has(a.id));
  if (selected.length === 0) {
    throw new CoreError("所选整理建议已生效或不再需要修改", "invalid");
  }

  const changeIds: number[] = [];
  let applied = 0;
  const batchCtx: CoreContext = { ...ctx, op: newBatchId("dream") };

  await store.transaction(async () => {
    for (const act of selected) {
      const m = act.mutation;
      if (m.kind === "merge_into") {
        const keep = await store.get("memory", m.keep_id);
        const drop = await store.get("memory", m.drop_id);
        if (!keep || !drop) continue;
        if (String(keep.body ?? "") !== m.next_body) {
          const saved = await saveRecordInTx(store, { type: "memory", id: keep.id, data: { body: m.next_body, confirmed: true } }, batchCtx);
          if (saved.change_id != null) changeIds.push(saved.change_id);
        }
        const del = await deleteRecordInTx(store, { type: "memory", id: drop.id }, batchCtx);
        if (del.change_id != null) changeIds.push(del.change_id);
        applied += 1;
      } else if (m.kind === "correct_memory") {
        const rec = await store.get("memory", m.id);
        if (!rec) continue;
        const saved = await saveRecordInTx(
          store,
          { type: "memory", id: rec.id, data: { title: m.next_title, body: m.next_body, confirmed: m.confirm } },
          batchCtx,
        );
        if (saved.change_id != null) changeIds.push(saved.change_id);
        applied += 1;
      } else if (m.kind === "promote_memory") {
        const rec = await store.get("memory", m.id);
        if (!rec || !isConfirmableFactMemory(rec)) continue;
        const cleanTitle = String(rec.title ?? "").replace(/^待确认经历[:：]\s*/, "").trim() || String(rec.title ?? "");
        const saved = await saveRecordInTx(
          store,
          { type: "memory", id: rec.id, data: { title: cleanTitle, confirmed: true } },
          batchCtx,
        );
        if (saved.change_id != null) changeIds.push(saved.change_id);
        applied += 1;
      }
    }
  });

  const after = await previewProductDreaming(store);
  return {
    applied_count: applied,
    change_ids: changeIds,
    remaining_actions: after.actions.length,
    status: after.status,
  };
}
