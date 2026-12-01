// Recursive Self-Improvement (RSI) & Skill Distillation Closed Loop (Hark+):
// Real Execution Traces + User Feedback/Corrections -> Failure Attribution ->
// Distilled Personal Skill Draft (doc kind="skill") -> A/B Eval Verification ->
// User Activation -> Automatic Injection into Prompt/SkillHub -> 1-Click Rollback.

import { USER_ACTOR } from "../labels";
import { saveRecord } from "../operations";
import { CoreError, type CoreContext, type CoreStore, type StoredRecord } from "../types";
import { extractJsonPayload, type ReasoningEngine } from "./autonomy";
import { getActiveCareerGoal } from "./goals";

export type DistilledSkillStatus = "draft" | "verified" | "active" | "rolled_back";

export interface SkillEvalReport {
  evaluated_at: string;
  executor: string;
  test_prompt: string;
  rubric_criteria: string[];
  baseline_hits: string[];
  candidate_hits: string[];
  baseline_score: number;
  candidate_score: number;
  delta: number;
  baseline_preview: string;
  candidate_preview: string;
  passed: boolean;
}

export interface DistilledSkillSpec {
  skill_id: string;
  when: string;
  keywords: string[];
  example: string;
  version: number;
  status: DistilledSkillStatus;
  source_feedback_ids: number[];
  failure_attributions: string[];
  feedback_quotes: string[];
  eval_report?: SkillEvalReport | null;
  previous_body?: string | null;
  activated_at?: string | null;
  rolled_back_at?: string | null;
  permissions?: string[];
}

export interface DistilledSkillView {
  id: number;
  title: string;
  body: string;
  spec: DistilledSkillSpec;
  created_at: string;
  updated_at: string;
}

export interface RsiFeedbackEntry {
  id: number;
  title: string;
  run_id: string;
  task_type: string;
  feedback_quote: string;
  failure_attribution: string;
  expected_behavior: string;
  job_id: number | null;
  created_at: string;
}

export function normalizeSkillId(raw: string): string {
  const clean = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return clean || `personal-skill-${Date.now().toString(36)}`;
}

export function distilledSkillFromRecord(doc: StoredRecord): DistilledSkillView | null {
  if (doc.kind !== "skill" || !doc.skill_spec || typeof doc.skill_spec !== "object") return null;
  const raw = doc.skill_spec as Partial<DistilledSkillSpec>;
  if (!raw.skill_id) return null;
  const status = (["draft", "verified", "active", "rolled_back"].includes(String(raw.status))
    ? raw.status
    : "draft") as DistilledSkillStatus;
  return {
    id: doc.id,
    title: String(doc.title ?? raw.skill_id).trim(),
    body: String(doc.body ?? "").trim(),
    spec: {
      skill_id: String(raw.skill_id),
      when: String(raw.when ?? "").trim(),
      keywords: Array.isArray(raw.keywords) ? raw.keywords.map(String).filter(Boolean).slice(0, 12) : [],
      example: String(raw.example ?? "").trim(),
      version: Math.max(1, Math.trunc(Number(raw.version) || 1)),
      status,
      source_feedback_ids: Array.isArray(raw.source_feedback_ids) ? raw.source_feedback_ids.map(Number).filter(Number.isInteger) : [],
      failure_attributions: Array.isArray(raw.failure_attributions) ? raw.failure_attributions.map(String).filter(Boolean) : [],
      feedback_quotes: Array.isArray(raw.feedback_quotes) ? raw.feedback_quotes.map(String).filter(Boolean) : [],
      eval_report: raw.eval_report ?? null,
      previous_body: raw.previous_body ?? null,
      activated_at: raw.activated_at ?? null,
      rolled_back_at: raw.rolled_back_at ?? null,
      ...(Array.isArray(raw.permissions) ? { permissions: raw.permissions.map(String).filter(Boolean) } : {}),
    },
    created_at: doc.created_at,
    updated_at: doc.updated_at,
  };
}

export async function listDistilledSkills(store: CoreStore, statusFilter?: DistilledSkillStatus): Promise<DistilledSkillView[]> {
  const docs = (await store.all("doc"))
    .filter((doc) => doc.kind === "skill")
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id);
  const views = docs.map(distilledSkillFromRecord).filter((item): item is DistilledSkillView => Boolean(item));
  return statusFilter ? views.filter((item) => item.spec.status === statusFilter) : views;
}

export async function recordRsiFeedback(
  store: CoreStore,
  input: {
    run_id?: string;
    task_type: string;
    feedback_quote: string;
    failure_attribution?: string;
    expected_behavior?: string;
    job_id?: number | null;
  },
  ctx: CoreContext,
): Promise<{ feedback: RsiFeedbackEntry; change_id: number | null }> {
  const quote = String(input.feedback_quote ?? "").trim();
  const taskType = String(input.task_type ?? "").trim() || "interview-prep";
  if (!quote) throw new CoreError("请提供具体的用户反馈或纠正内容（feedback_quote）", "invalid");
  const attribution = String(input.failure_attribution ?? "").trim() || "输出未满足用户的特定方法或证据要求";
  const expected = String(input.expected_behavior ?? "").trim() || quote;
  const runId = String(input.run_id ?? "").trim();

  const meta = {
    rsi_feedback: true,
    run_id: runId,
    task_type: taskType,
    feedback_quote: quote,
    failure_attribution: attribution,
    expected_behavior: expected,
  };
  const title = `反馈归因 · ${taskType}：${quote.slice(0, 28)}`;
  const body = [
    `# ${title}`,
    `- 任务类型：${taskType}`,
    ...(runId ? [`- 关联 Run：${runId}`] : []),
    `- 用户纠正原话：${quote}`,
    `- 失败归因：${attribution}`,
    `- 期望行为：${expected}`,
  ].join("\n");

  const saved = await saveRecord(store, {
    type: "doc",
    data: {
      kind: "note",
      ...(typeof input.job_id === "number" ? { job_id: input.job_id } : {}),
      title,
      body,
      rsi_meta: meta,
    },
  }, ctx);

  return {
    feedback: {
      id: saved.record.id,
      title,
      run_id: runId,
      task_type: taskType,
      feedback_quote: quote,
      failure_attribution: attribution,
      expected_behavior: expected,
      job_id: saved.record.job_id,
      created_at: saved.record.created_at,
    },
    change_id: saved.change_id,
  };
}

export async function listRsiFeedback(store: CoreStore, taskType?: string): Promise<RsiFeedbackEntry[]> {
  const docs = (await store.all("doc"))
    .filter((doc) => doc.kind === "note" && Boolean((doc.rsi_meta as { rsi_feedback?: boolean } | undefined)?.rsi_feedback))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id);
  return docs
    .map((doc) => {
      const m = doc.rsi_meta as Record<string, unknown>;
      return {
        id: doc.id,
        title: String(doc.title ?? ""),
        run_id: String(m.run_id ?? ""),
        task_type: String(m.task_type ?? "general"),
        feedback_quote: String(m.feedback_quote ?? ""),
        failure_attribution: String(m.failure_attribution ?? ""),
        expected_behavior: String(m.expected_behavior ?? ""),
        job_id: doc.job_id,
        created_at: doc.created_at,
      };
    })
    .filter((entry) => !taskType || entry.task_type === taskType);
}

/**
 * Distill accumulated user corrections & failure attributions into a versioned personal Skill draft.
 * Uses real Built-in BYOK LLM or External Super Agent; never fakes synthesis when no model is available.
 */
export async function distillPersonalSkill(
  store: CoreStore,
  input: { task_type?: string; focus?: string; existing_doc_id?: number | null },
  engine: ReasoningEngine | null,
  ctx: CoreContext,
): Promise<{ skill: DistilledSkillView; change_id: number | null; reasoning: { executor: string; origin: string; duration_ms: number; tokens_used: number } }> {
  if (!engine) {
    throw new CoreError("未检测到可用大模型或本机外部 Agent，无法提炼个人技能。", "not_configured");
  }
  const [feedbacks, reviews, activeGoal] = await Promise.all([
    listRsiFeedback(store, input.task_type),
    store.all("doc").then((docs) => docs.filter((d) => d.kind === "review").slice(0, 5)),
    getActiveCareerGoal(store),
  ]);
  if (!feedbacks.length && !input.focus) {
    throw new CoreError("还没有积累足够的用户纠正记录或复盘反馈，请先记录至少一条纠正反馈或指定提炼主题。", "invalid");
  }

  let existing: DistilledSkillView | null = null;
  if (typeof input.existing_doc_id === "number") {
    const row = await store.get("doc", input.existing_doc_id);
    existing = row ? distilledSkillFromRecord(row) : null;
  }

  const systemPrompt = [
    "你是 OfferU 的 Skill Distillation（技能提炼）专家。你只输出合法 JSON，不输出任何其他文字。",
    "任务：把用户多次真实使用中的纠正原话与失败归因，沉淀为一个结构化、可重复执行的个人专属求职 Skill（Specialty）。",
    "要求：",
    "- 必须保留用户的每一条具体偏好和硬性纠正（不要泛泛而谈）；",
    "- 步骤具体、可执行、按顺序编号；",
    "- 不编造经历，严格要求引用真实档案/记忆证据；",
    "输出 JSON 格式：",
    '{"skill_id":"kebab-case-id","title":"中文技能名","when":"一句话说明何时触发","keywords":["触发词1","触发词2","触发词3"],"example":"用户在输入框点击试一下的示例句子","body":"- 步骤1...\\n- 步骤2...\\n- 约束..."}',
  ].join("\n");

  const userPrompt = [
    `提炼主题：${input.focus || input.task_type || "个人求职工作流"}`,
    `长期职业目标：${activeGoal ? activeGoal.title : "未设定"}`,
    ...(existing ? [`已有旧版技能（v${existing.spec.version}）：\n${existing.body}`] : []),
    "",
    "=== 用户真实纠正与失败归因 ===",
    ...feedbacks.map((f) => `- [反馈 #${f.id}] 任务:${f.task_type} | 原话：「${f.feedback_quote}」 | 归因：${f.failure_attribution} | 期望：${f.expected_behavior}`),
    ...(reviews.length ? ["", "=== 最近面试复盘参考 ===", ...reviews.map((r) => `- [复盘 #${r.id}] ${String(r.title ?? "")}: ${String(r.body ?? "").slice(0, 160)}`)] : []),
  ].join("\n");

  const res = await engine.complete({ systemPrompt, userPrompt, expectJson: true, maxTokens: 1500 });
  const parsed = extractJsonPayload<{
    skill_id?: string;
    title?: string;
    when?: string;
    keywords?: string[];
    example?: string;
    body?: string;
  }>(res.text);

  if (!parsed || !parsed.body || !parsed.title) {
    throw new CoreError("模型未能返回有效的技能草案 JSON，请重试。", "upstream");
  }

  const skillId = existing?.spec.skill_id ?? normalizeSkillId(parsed.skill_id || parsed.title);
  const keywords = Array.isArray(parsed.keywords)
    ? [...new Set(parsed.keywords.map((k) => String(k ?? "").trim()).filter((k) => k.length >= 2))].slice(0, 10)
    : [];

  const nextSpec: DistilledSkillSpec = {
    skill_id: skillId,
    when: String(parsed.when ?? input.focus ?? "个人定制工作流").trim().slice(0, 160),
    keywords: keywords.length ? keywords : [skillId],
    example: String(parsed.example ?? `按我的专属方法帮我做一次${parsed.title}`).trim().slice(0, 160),
    version: existing ? existing.spec.version + 1 : 1,
    status: "draft",
    source_feedback_ids: feedbacks.map((f) => f.id),
    failure_attributions: [...new Set(feedbacks.map((f) => f.failure_attribution).filter(Boolean))].slice(0, 8),
    feedback_quotes: feedbacks.map((f) => f.feedback_quote).slice(0, 8),
    eval_report: null,
    previous_body: existing ? existing.body : null,
    activated_at: null,
    rolled_back_at: null,
  };

  const saved = await saveRecord(store, {
    type: "doc",
    ...(existing ? { id: existing.id } : {}),
    data: {
      kind: "skill",
      title: String(parsed.title).trim().slice(0, 60),
      body: String(parsed.body).trim(),
      skill_spec: nextSpec,
    },
  }, ctx);

  return {
    skill: distilledSkillFromRecord(saved.record)!,
    change_id: saved.change_id,
    reasoning: {
      executor: res.executor,
      origin: res.origin,
      duration_ms: res.duration_ms,
      tokens_used: res.tokens_used,
    },
  };
}

/**
 * A/B Eval verification of a distilled personal Skill candidate:
 * Compares Baseline (without candidate skill) vs Candidate (with candidate skill)
 * on a real prompt using explicit rubric criteria derived from user feedback!
 */
export async function verifyDistilledSkillAB(
  store: CoreStore,
  skillDocId: number,
  input: { test_prompt?: string; rubric?: string[] },
  engine: ReasoningEngine | null,
  ctx: CoreContext,
): Promise<{ skill: DistilledSkillView; report: SkillEvalReport; change_id: number | null }> {
  if (!engine) throw new CoreError("未检测到可用大模型或本机外部 Agent，无法执行 A/B 验证。", "not_configured");
  const row = await store.get("doc", skillDocId);
  const current = row ? distilledSkillFromRecord(row) : null;
  if (!current) throw new CoreError(`技能文档 #${skillDocId} 不存在`, "not_found");

  const testPrompt = String(input.test_prompt ?? "").trim()
    || current.spec.example
    || `帮我准备一次 ${current.title}，给出具体执行方案。`;

  const rubric = (input.rubric?.length ? input.rubric : current.spec.feedback_quotes)
    .map((item) => String(item).trim())
    .filter(Boolean)
    .slice(0, 6);
  const criteria = rubric.length ? rubric : ["对比同类岗位", "基于真实证据并主动追问缺口", "给出具体反问或追问清单"];

  const baseSystem = "你是 OfferU 求职助手。请直接、简洁地回答用户的求职请求（不超过 300 字）。";
  const candidateSystem = `${baseSystem}\n\n必须严格遵守用户沉淀的专属技能「${current.title}」：\n${current.body}`;

  const baseRes = await engine.complete({ systemPrompt: baseSystem, userPrompt: testPrompt, maxTokens: 700 });
  const candRes = await engine.complete({ systemPrompt: candidateSystem, userPrompt: testPrompt, maxTokens: 700 });

  // Structured LLM judge comparing both outputs strictly against the user's rubric criteria.
  const judgeSystem = [
    "你是客观严格的 Agent Eval 评分器。只输出合法 JSON，不输出任何其他文字。",
    "分别检查 Baseline 回答与 Candidate 回答是否明确满足每一条评分标准（criteria）。",
    '返回格式：{"baseline_hits":["命中的标准原文"],"candidate_hits":["命中的标准原文"]}',
  ].join("\n");
  const judgeUser = [
    `评分标准（criteria）：${JSON.stringify(criteria)}`,
    "",
    `=== Baseline 回答 ===\n${baseRes.text}`,
    "",
    `=== Candidate 回答 ===\n${candRes.text}`,
  ].join("\n");

  const judgeRes = await engine.complete({ systemPrompt: judgeSystem, userPrompt: judgeUser, expectJson: true, maxTokens: 600 });
  const judged = extractJsonPayload<{ baseline_hits?: string[]; candidate_hits?: string[] }>(judgeRes.text);

  const baselineHits = Array.isArray(judged?.baseline_hits) ? judged!.baseline_hits.map(String) : [];
  const candidateHits = Array.isArray(judged?.candidate_hits) ? judged!.candidate_hits.map(String) : [];
  const denom = Math.max(1, criteria.length);
  const baselineScore = Math.round((Math.min(denom, baselineHits.length) / denom) * 100);
  const candidateScore = Math.round((Math.min(denom, candidateHits.length) / denom) * 100);
  const delta = candidateScore - baselineScore;

  const report: SkillEvalReport = {
    evaluated_at: ctx.now,
    executor: engine.name,
    test_prompt: testPrompt,
    rubric_criteria: criteria,
    baseline_hits: baselineHits,
    candidate_hits: candidateHits,
    baseline_score: baselineScore,
    candidate_score: candidateScore,
    delta,
    baseline_preview: baseRes.text.slice(0, 320),
    candidate_preview: candRes.text.slice(0, 320),
    passed: candidateScore >= baselineScore && candidateScore >= 60,
  };

  const nextSpec: DistilledSkillSpec = {
    ...current.spec,
    status: report.passed ? "verified" : "draft",
    eval_report: report,
  };

  const saved = await saveRecord(store, {
    type: "doc",
    id: current.id,
    data: { kind: "skill", title: current.title, body: current.body, skill_spec: nextSpec },
  }, ctx);

  return { skill: distilledSkillFromRecord(saved.record)!, report, change_id: saved.change_id };
}

export async function setDistilledSkillActivation(
  store: CoreStore,
  skillDocId: number,
  action: "activate" | "rollback",
  ctx: CoreContext,
): Promise<{ skill: DistilledSkillView; change_id: number | null }> {
  if (ctx.actor !== USER_ACTOR) {
    throw new CoreError("只有用户本人能启用或回滚个人/第三方技能。", "forbidden");
  }
  const row = await store.get("doc", skillDocId);
  const current = row ? distilledSkillFromRecord(row) : null;
  if (!current) throw new CoreError(`技能文档 #${skillDocId} 不存在`, "not_found");

  if (action === "activate") {
    if (current.spec.status !== "verified" && current.spec.status !== "rolled_back" && current.spec.status !== "active") {
      throw new CoreError("技能尚未通过 A/B 评测验证（当前为 draft），请先执行对比评测后再由用户确认启用。", "conflict");
    }
    const nextSpec: DistilledSkillSpec = { ...current.spec, status: "active", activated_at: ctx.now };
    const saved = await saveRecord(store, {
      type: "doc",
      id: current.id,
      data: { kind: "skill", title: current.title, body: current.body, skill_spec: nextSpec },
    }, ctx);
    return { skill: distilledSkillFromRecord(saved.record)!, change_id: saved.change_id };
  }

  // Rollback: if a previous version body exists, restore it; otherwise mark rolled_back so it stops loading.
  const hasPrev = Boolean(current.spec.previous_body);
  const nextSpec: DistilledSkillSpec = {
    ...current.spec,
    status: hasPrev ? "active" : "rolled_back",
    version: hasPrev ? Math.max(1, current.spec.version - 1) : current.spec.version,
    previous_body: null,
    rolled_back_at: ctx.now,
  };
  const nextBody = hasPrev ? String(current.spec.previous_body) : current.body;
  const saved = await saveRecord(store, {
    type: "doc",
    id: current.id,
    data: { kind: "skill", title: current.title, body: nextBody, skill_spec: nextSpec },
  }, ctx);
  return { skill: distilledSkillFromRecord(saved.record)!, change_id: saved.change_id };
}

/**
 * Hark-style Specialty creator/editor:
 * Lets the user (or built-in Agent) create or modify a personal career Specialty (`doc kind="skill"`)
 * in natural language or direct Markdown, preserving prior version snapshots for 1-click rollback.
 * Security invariant: ALWAYS lands in `status: "draft"` (never self-activates; requires Eval + user confirm).
 */
export async function upsertPersonalSpecialty(
  store: CoreStore,
  input: {
    doc_id?: number | null;
    skill_id?: string | null;
    instruction?: string | null;
    title?: string | null;
    when?: string | null;
    keywords?: string[] | null;
    example?: string | null;
    body?: string | null;
  },
  ctx: CoreContext,
  engine?: ReasoningEngine | null,
): Promise<{ skill: DistilledSkillView; change_id: number | null; mode: "llm" | "deterministic" }> {
  let existing: DistilledSkillView | null = null;
  if (typeof input.doc_id === "number" && input.doc_id > 0) {
    const row = await store.get("doc", input.doc_id);
    existing = row ? distilledSkillFromRecord(row) : null;
  } else if (input.skill_id) {
    const all = await listDistilledSkills(store);
    const wanted = normalizeSkillId(input.skill_id);
    existing = all.find((s) => s.spec.skill_id === wanted) ?? null;
  }

  const instruction = String(input.instruction ?? "").trim();
  const explicitBody = String(input.body ?? "").trim();
  if (!instruction && !explicitBody) {
    throw new CoreError("请提供自然语言说明（instruction）或专长正文（body）", "invalid");
  }

  let title = String(input.title ?? existing?.title ?? "").trim();
  let when = String(input.when ?? existing?.spec.when ?? "").trim();
  let keywords = Array.isArray(input.keywords) && input.keywords.length
    ? input.keywords.map((k) => String(k).trim()).filter(Boolean).slice(0, 10)
    : [...(existing?.spec.keywords ?? [])];
  let example = String(input.example ?? existing?.spec.example ?? "").trim();
  let body = explicitBody;
  let skillId = normalizeSkillId(input.skill_id ?? existing?.spec.skill_id ?? (title || instruction.slice(0, 28)));
  let mode: "llm" | "deterministic" = "deterministic";

  if (instruction && !explicitBody && engine) {
    const systemPrompt = [
      "你是 OfferU 个人求职专长（Specialty）整理助手。只输出严格合法的 JSON，不输出其他文字。",
      "将用户的自然语言求职习惯或修改要求，整理成一份简洁、可读、可复用的求职方法论（Markdown 要点，不超过 12 条）。",
      "硬性边界：严禁编造经历或数字；严禁自动发信或自动提交网申；若修改旧专长，需在保留原有合理规则的基础上融合新要求。",
      '输出 JSON：{"skill_id":"kebab-case-id","title":"中文专长名","when":"一句话触发时机","keywords":["关键词1","关键词2"],"example":"用户示例问法","body":"- 步骤与约束..."}',
    ].join("\n");
    const userPrompt = [
      existing ? `=== 现有专长（v${existing.spec.version}）===\n标题：${existing.title}\n触发：${existing.spec.when}\n正文：\n${existing.body}` : "=== 新建个人求职专长 ===",
      `=== 用户自然语言要求 ===\n${instruction}`,
    ].join("\n\n");
    try {
      const res = await engine.complete({ systemPrompt, userPrompt, expectJson: true, maxTokens: 900 });
      const parsed = extractJsonPayload<{
        skill_id?: string;
        title?: string;
        when?: string;
        keywords?: string[];
        example?: string;
        body?: string;
      }>(res.text);
      if (parsed?.body?.trim()) {
        skillId = existing?.spec.skill_id ?? normalizeSkillId(parsed.skill_id || skillId);
        title = String(parsed.title || title || instruction.slice(0, 24)).trim();
        when = String(parsed.when || when || instruction.slice(0, 40)).trim();
        keywords = Array.isArray(parsed.keywords) && parsed.keywords.length
          ? parsed.keywords.map((k) => String(k).trim()).filter(Boolean).slice(0, 10)
          : keywords;
        example = String(parsed.example || example || `用「${title}」帮我处理当前岗位`).trim();
        body = String(parsed.body).trim();
        mode = "llm";
      }
    } catch {
      // Deterministic fallback below when LLM fails or returns non-JSON
    }
  }

  if (!body) {
    const prevBody = existing?.body ? `${existing.body.trim()}\n` : "";
    const bulletLines = instruction
      .split(/[。；;\n]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2)
      .map((s) => `- ${s}`);
    body = `${prevBody}${bulletLines.length ? bulletLines.join("\n") : `- ${instruction}`}\n- 所有事实与数字必须引用已确认档案或记忆，不编造经历。`;
  }
  if (!title) title = instruction.slice(0, 24) || "个人求职专长";
  if (!when) when = instruction.slice(0, 48) || title;
  if (!keywords.length) {
    keywords = [...new Set(
      `${title} ${when}`
        .split(/[\s，,、：:·/()-]+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2),
    )].slice(0, 6);
  }
  if (!example) example = `按「${title}」的方法帮我处理当前岗位`;

  const nextSpec: DistilledSkillSpec = {
    skill_id: existing?.spec.skill_id ?? skillId,
    when,
    keywords,
    example,
    version: existing ? existing.spec.version + 1 : 1,
    status: "draft", // Always draft until verified via A/B Eval and explicitly activated by the user
    source_feedback_ids: existing?.spec.source_feedback_ids ?? [],
    failure_attributions: existing?.spec.failure_attributions ?? [],
    feedback_quotes: [...new Set([...(existing?.spec.feedback_quotes ?? []), ...(instruction ? [instruction] : [])])].slice(0, 8),
    eval_report: null,
    previous_body: existing ? existing.body : null,
    activated_at: null,
    rolled_back_at: null,
    permissions: existing?.spec.permissions ?? ["read:records"],
  };

  const saved = await saveRecord(store, {
    type: "doc",
    ...(existing ? { id: existing.id } : {}),
    data: {
      kind: "skill",
      title,
      body,
      skill_spec: nextSpec,
    },
  }, ctx);

  return { skill: distilledSkillFromRecord(saved.record)!, change_id: saved.change_id, mode };
}
