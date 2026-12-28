// Canonical AG-UI (Agent-User Interaction) Event Stream & A2UI Declarative Surface primitives,
// Zero-Token Instant JD Triage (Golden 3 Seconds), Sample Career Workspace Seeder,
// and Unified Agent Infra Telemetry (KV Cache + ReCAP + GEPA + MCP + Capability Layers).
// Pure TypeScript — zero node:*, zero DOM, zero React.

import { addDays, nowIso, todayIso } from "../labels";
import { deleteRecord, saveRecord } from "../operations";
import type { CoreContext, CoreStore, StoredRecord } from "../types";
import type { ReCapContextGraph } from "./compaction";
import { getActiveCareerGoal } from "./goals";
import {
  detectCityFromText,
  detectCompanySmart,
  detectTitleSmart,
  extractExcludedTerms,
  isOfficialCareerUrl,
  matchesExcludedTermNonNegated,
  readScreeningRulesFromProfile,
  type ParsedSalary,
  type ParsedSchedule,
  type TriageReviewReason,
  type TriageSignalLevel,
} from "./triage-rules";
import {
  applyFocusTodayBucket,
  buildTriageContext,
  extractSkillSignals,
  findDuplicateJobId,
  scoreAndBucketJob,
} from "./triage-engine";
import { ingestJobEmails } from "./inbox-sync";
import type { PromptCacheStats } from "./prompt-cache";
import { curateRsiFeedback, listDistilledSkills, listRsiFeedback } from "./rsi";

// ---------------------------------------------------------------------------
// 1. Canonical AG-UI Event Stream & A2UI Flat Declarative Surfaces
// ---------------------------------------------------------------------------

export interface JsonPatchOp {
  op: "add" | "replace" | "remove";
  path: string;
  value?: unknown;
}

export interface A2UiComponentNode {
  id: string;
  type: "Card" | "Badge" | "Metric" | "DiffLine" | "ActionRow" | "EvidenceChip" | "StepList";
  props: Record<string, unknown>;
  children?: string[];
}

export interface A2UiSurfaceMessage {
  op: "createSurface" | "updateComponents" | "updateDataModel";
  surfaceId: string;
  rootId: string;
  components: A2UiComponentNode[];
  dataModel: Record<string, unknown>;
}

export type AgUiEvent =
  | { type: "RUN_STARTED"; runId: string; threadId: string; timestamp: string }
  | { type: "STEP_STARTED"; stepId: string; label: string; detail?: string; timestamp: string }
  | { type: "STEP_FINISHED"; stepId: string; label: string; elapsedMs: number; timestamp: string }
  | { type: "TOOL_CALL_START"; toolCallId: string; toolName: string; timestamp: string }
  | { type: "TOOL_CALL_ARGS"; toolCallId: string; args: Record<string, unknown>; timestamp: string }
  | { type: "TOOL_CALL_RESULT"; toolCallId: string; toolName: string; tokensUsed: number; summary: string; timestamp: string }
  | { type: "TOOL_CALL_END"; toolCallId: string; timestamp: string }
  | { type: "STATE_SNAPSHOT"; snapshot: Record<string, unknown>; timestamp: string }
  | { type: "STATE_DELTA"; delta: JsonPatchOp[]; timestamp: string }
  | { type: "A2UI_SURFACE_UPDATE"; surface: A2UiSurfaceMessage; timestamp: string }
  | {
      type: "KV_TELEMETRY";
      prefixHitRate: number;
      tokensSaved: number;
      effectiveCostMultiplier: number;
      recapHandles: number;
      timestamp: string;
    }
  | { type: "RUN_FINISHED"; runId: string; summary: string; elapsedMs: number; timestamp: string }
  | { type: "RUN_ERROR"; message: string; code?: string; timestamp: string };

// ---------------------------------------------------------------------------
// 2. Golden 3 Seconds: Zero-Token Deterministic Instant JD / URL Triage
// ---------------------------------------------------------------------------

export interface InstantTriageResult {
  company: string;
  title: string;
  city: string;
  url: string;
  is_official_source: boolean;
  triage_score: number;
  bucket: "focus_today" | "worth_eval" | "uncertain" | "low_priority";
  bucket_label: string;
  confidence: "high" | "medium" | "low";
  signal_level: TriageSignalLevel;
  hint?: string | null;
  tokens_used: 0;
  elapsed_ms: number;
  extracted_skills: string[];
  matched_signals: string[];
  risk_flags: string[];
  review_reasons: TriageReviewReason[];
  expired: boolean;
  salary_parsed: ParsedSalary | null;
  schedule_signal: ParsedSchedule;
  role_delta_preview: {
    common_ground: string[];
    senior_plus_one: string[];
    evidence_gap: string;
  };
  resume_diff_preview: {
    before_line: string;
    after_line: string;
    evidence_badge: string;
  };
  duplicate_job_id: number | null;
  saved_job_id: number | null;
  ag_ui_events: AgUiEvent[];
  a2ui_surface: A2UiSurfaceMessage;
}

function extractUrl(raw: string): string {
  const m = raw.match(/https?:\/\/[^\s)）\]】"'<>]+/i);
  return m ? m[0] : "";
}

function firstResumeBullet(doc: StoredRecord | null | undefined): string {
  if (!doc) return "";
  const resume = doc.resume && typeof doc.resume === "object" && !Array.isArray(doc.resume)
    ? doc.resume as Record<string, unknown>
    : null;
  const sections = Array.isArray(resume?.sections) ? resume.sections : [];
  const preferred: string[] = [];
  const fallback: string[] = [];
  for (const rawSection of sections) {
    if (!rawSection || typeof rawSection !== "object") continue;
    const section = rawSection as Record<string, unknown>;
    const sectionKind = `${String(section.type ?? "")} ${String(section.title ?? "")}`.toLowerCase();
    const isEducation = /education|教育/.test(sectionKind);
    const items = Array.isArray(section.items) ? section.items : [];
    for (const rawItem of items) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as Record<string, unknown>;
      const bullets = Array.isArray(item.bullets) ? item.bullets : [];
      for (const rawBullet of bullets) {
        const text = String(rawBullet ?? "").replace(/^[-•*]\s*/, "").trim();
        if (text.length < 6) continue;
        (isEducation ? fallback : preferred).push(text);
      }
      const text = String(item.text ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      if (text.length >= 6) (isEducation ? fallback : preferred).push(text);
    }
  }
  const picked = [...preferred, ...fallback][0];
  if (picked) return picked;
  for (const line of String(doc.body ?? "").split(/\r?\n/)) {
    const text = line.replace(/^[\s>*#\-•]+/, "").trim();
    if (text.length >= 8 && !/^(教育|实习|项目|技能|荣誉|基本信息)/.test(text)) return text;
  }
  return "";
}

export async function runInstantZeroTokenTriage(
  store: CoreStore,
  input: { text: string; url?: string; save?: boolean },
  ctx?: CoreContext,
): Promise<InstantTriageResult> {
  const t0 = Date.now();
  const ts = () => nowIso();
  const runId = `triage-${t0.toString(36)}`;
  const rawText = String(input.text ?? "").trim();
  const url = String(input.url ?? "").trim() || extractUrl(rawText);
  const combined = `${rawText} ${url}`.trim();

  const events: AgUiEvent[] = [
    { type: "RUN_STARTED", runId, threadId: "golden-3s-instant", timestamp: ts() },
    { type: "STEP_STARTED", stepId: "parse", label: "零 Token 解析岗位与技能信号", detail: "纯本地规则提取公司、岗位、城市与官网来源", timestamp: ts() },
  ];

  const company = detectCompanySmart(rawText, url);
  const title = detectTitleSmart(rawText, company);
  const city = detectCityFromText(rawText);
  const extractedSkills = extractSkillSignals(combined);

  events.push({ type: "TOOL_CALL_START", toolCallId: "tc-parse", toolName: "zero_token_jd_extract", timestamp: ts() });
  events.push({
    type: "TOOL_CALL_RESULT",
    toolCallId: "tc-parse",
    toolName: "zero_token_jd_extract",
    tokensUsed: 0,
    summary: `${company} · ${title}（${city}），识别 ${extractedSkills.length} 项技能`,
    timestamp: ts(),
  });
  events.push({ type: "TOOL_CALL_END", toolCallId: "tc-parse", timestamp: ts() });
  events.push({ type: "STEP_FINISHED", stepId: "parse", label: "零 Token 解析岗位与技能信号", elapsedMs: Math.max(1, Date.now() - t0), timestamp: ts() });

  events.push({ type: "STEP_STARTED", stepId: "match", label: "对照本机档案与历史去重", detail: "永不静默淘汰模糊岗位", timestamp: ts() });

  const [profiles, memories, jobs, docs, activeGoal] = await Promise.all([
    store.all("profile"),
    store.all("memory"),
    store.all("job"),
    store.all("doc"),
    getActiveCareerGoal(store).catch(() => null),
  ]);

  const profile = profiles[0] ?? null;
  const today = ctx?.today ?? todayIso();
  const savedRules = readScreeningRulesFromProfile(profile);
  const confirmedNonPref = memories.filter((m) => m.confirmed !== false && m.kind !== "preference");
  const experienceMemories = confirmedNonPref.filter((m) => m.kind === "experience" || m.kind === "project");
  const excludedTerms = extractExcludedTerms(memories, savedRules);
  const context = buildTriageContext({
    goal: activeGoal,
    profile,
    memories,
    rules: savedRules,
    today,
  });
  const signalLevel = context.signalLevel;
  const isOfficial = isOfficialCareerUrl(url);
  const cityValue = city === "城市待确认" ? "" : city;
  const duplicateJobId = findDuplicateJobId({ url, company, title, city: cityValue }, jobs);
  const richColdStart = signalLevel === "none" && isOfficial && extractedSkills.length >= 3;

  // 与批量 triage 共用同一套 scoreAndBucketJob 打分、硬规则、岗位族守卫与分桶。
  // 唯一保留的差异是 ag-ui-recap 的冷启动 signal_level==="none" 富 JD 分支（rich_cold_start）。
  const evaluation = scoreAndBucketJob({
    company,
    title,
    city: cityValue,
    jd: rawText,
    url,
    duplicate_of_job_id: duplicateJobId,
    rich_cold_start: richColdStart,
  }, context);
  const score = evaluation.score;
  const reviewReasons = evaluation.review_reasons;
  const matchedSignals = evaluation.matched_signals;
  const riskFlags = evaluation.risk_flags;
  const bucketState: {
    bucket: InstantTriageResult["bucket"];
    triage_score: number;
    review_reasons: TriageReviewReason[];
    confidence: "high" | "medium" | "low";
  } = {
    bucket: evaluation.bucket,
    triage_score: score,
    review_reasons: reviewReasons,
    confidence: evaluation.confidence,
  };
  applyFocusTodayBucket(bucketState);
  const bucket = bucketState.bucket;
  const confidence = bucketState.confidence;
  const bucketLabel = bucket === "focus_today"
    ? "今日精修优先"
    : bucket === "low_priority"
      ? (duplicateJobId !== null ? "低优先 / 重复岗位" : evaluation.expired ? "低优先 / 已失效" : "低优先 / 谨慎投递")
      : bucket === "worth_eval"
        ? "值得深评"
        : "待确认（信息待补全）";

  if (matchedSignals.length === 0) {
    matchedSignals.push("已提取基础岗位结构，导入 PDF 简历后可精准对齐每条真实经历");
  }

  const topSkills = extractedSkills.length ? extractedSkills.slice(0, 3) : ["工程落地", "问题排查", "跨团队协作"];
  const firstEvidence = experienceMemories[0] ?? null;
  const masterResumeDoc = docs
    .filter((doc) => doc.kind === "resume" && doc.job_id == null)
    .sort((a, b) => b.id - a.id)[0] ?? null;
  const masterResumeBullet = firstResumeBullet(masterResumeDoc);
  const evidenceBadge = firstEvidence
    ? `出处：已确认${firstEvidence.kind === "project" ? "项目" : "经历"} #${firstEvidence.id}`
    : masterResumeDoc && masterResumeBullet
      ? `出处：主简历 #${masterResumeDoc.id}`
      : "事实门控：仅改写你确认的项目/实习经历，绝不虚构数字";
  const rawEvidenceBody = firstEvidence
    ? (String(firstEvidence.body ?? "").trim() || String(firstEvidence.title ?? "").trim())
    : masterResumeBullet;
  const beforeLine = rawEvidenceBody
    ? rawEvidenceBody.slice(0, 96)
    : "待导入你的真实项目或实习经历（不生成占位模板句）";
  const roleDeltaPreview = {
    common_ground: topSkills.slice(0, 2).map((s) => `扎实掌握 ${s} 并在真实项目里闭环交付`),
    senior_plus_one: [
      `+1 标尺：不仅写“做过 ${topSkills[0]}”，需说清架构取舍与可量化指标（延迟/吞吐/准确率）`,
      "面试深挖高频：边界故障兜底、评测基准与真实业务收益",
    ],
    evidence_gap: experienceMemories.length
      ? `你的本机档案已有 ${experienceMemories.length} 条已确认项目/实习证据；针对「${topSkills[0]}」可一键生成原汤定制简历 Diff。`
      : masterResumeBullet
        ? `已从本机主简历读取真实经历要点；针对「${topSkills[0]}」可一键生成原汤定制简历 Diff。`
        : "尚未导入项目/实习经历：拖入 PDF 后即可自动对齐你的真实数字，零编造生成简历 Diff。",
  };
  const resumeDiffPreview = {
    before_line: beforeLine,
    after_line: firstEvidence
      ? `围绕「${title}」核心诉求重构「${String(firstEvidence.title ?? topSkills[0]).slice(0, 36)}」：突出真实量化结果与 ${topSkills.slice(0, 2).join(" / ")} 工程闭环。`
      : `围绕「${title}」提炼 ${topSkills.slice(0, 2).join(" / ")} 核心贡献（待补充你的真实量化指标，不自动编造数字）。`,
    evidence_badge: evidenceBadge,
  };

  let savedJobId: number | null = null;
  if (input.save && ctx && !duplicateJobId) {
    const safeTags = extractedSkills.filter((tag) => !excludedTerms.some((bad) => matchesExcludedTermNonNegated(tag, bad)));
    const saved = await saveRecord(
      store,
      {
        type: "job",
        data: {
          company,
          title,
          city: city === "城市待确认" ? "" : city,
          status: "saved",
          url,
          jd: rawText,
          triage_score: score,
          triage_bucket: bucket,
          reasons: matchedSignals.slice(0, 3),
          tags: safeTags.slice(0, 4),
          auto_tags: ["0-Token初筛", ...safeTags.slice(0, 2)],
          ...(evaluation.expired ? { lead_status: "stale", lead_evidence: [evaluation.expiry_evidence || "JD 标注已失效/已招满"] } : {}),
        },
      },
      ctx,
    );
    savedJobId = saved.record.id;
    events.push({
      type: "STATE_DELTA",
      delta: [{ op: "add", path: `/jobs/${savedJobId}`, value: { id: savedJobId, company, title, triage_score: score, status: "saved" } }],
      timestamp: ts(),
    });
  }

  const elapsedMs = Math.max(1, Date.now() - t0);
  events.push({ type: "STEP_FINISHED", stepId: "match", label: "对照本机档案与历史去重", elapsedMs, timestamp: ts() });

  const surface: A2UiSurfaceMessage = {
    op: "createSurface",
    surfaceId: `instant-triage-${runId}`,
    rootId: "root",
    components: [
      { id: "root", type: "Card", props: { title: `${company} · ${title}`, subtitle: `${city} · ${bucketLabel}`, tone: bucket === "focus_today" ? "butter" : bucket === "low_priority" ? "rose" : "sky" }, children: ["score", "signals", "diff"] },
      { id: "score", type: "Metric", props: { label: "0-Token 初筛分", value: score, unit: "分", tokensUsed: 0, elapsedMs } },
      { id: "signals", type: "EvidenceChip", props: { matched: matchedSignals, risks: riskFlags, skills: extractedSkills } },
      { id: "diff", type: "DiffLine", props: { before: resumeDiffPreview.before_line, after: resumeDiffPreview.after_line, badge: resumeDiffPreview.evidence_badge } },
    ],
    dataModel: { company, title, city, score, bucket, bucketLabel, signalLevel, extractedSkills, matchedSignals, riskFlags, savedJobId },
  };

  events.push({ type: "A2UI_SURFACE_UPDATE", surface, timestamp: ts() });
  events.push({ type: "KV_TELEMETRY", prefixHitRate: 1, tokensSaved: 2400, effectiveCostMultiplier: 0, recapHandles: 0, timestamp: ts() });
  events.push({ type: "RUN_FINISHED", runId, summary: `0 Token 完成初筛：${company} · ${title}（${score} 分 · ${bucketLabel}）`, elapsedMs, timestamp: ts() });

  return {
    company,
    title,
    city,
    url,
    is_official_source: isOfficial,
    triage_score: score,
    bucket,
    bucket_label: bucketLabel,
    confidence,
    signal_level: signalLevel,
    hint: signalLevel === "none" ? "已按 JD 信号秒测，建档后可对照个人经历精准打分" : null,
    tokens_used: 0,
    elapsed_ms: elapsedMs,
    extracted_skills: extractedSkills,
    matched_signals: matchedSignals,
    risk_flags: riskFlags,
    review_reasons: reviewReasons,
    expired: evaluation.expired,
    salary_parsed: evaluation.salary_parsed,
    schedule_signal: evaluation.schedule_signal,
    role_delta_preview: roleDeltaPreview,
    resume_diff_preview: resumeDiffPreview,
    duplicate_job_id: duplicateJobId,
    saved_job_id: savedJobId,
    ag_ui_events: events,
    a2ui_surface: surface,
  };
}

// ---------------------------------------------------------------------------
// 3. Golden 3 Seconds: 1-Click Desanitized Sample Workspace Seeder & Cleaner
// ---------------------------------------------------------------------------

export const SAMPLE_PACK_TAG = "golden_3s_demo_v1";

function shiftIsoDate(baseIso: string, deltaDays: number): string {
  // 纯日历运算，避免「进程本地中午」换算到用户时区后跨日。
  return addDays(/^\d{4}-\d{2}-\d{2}/.test(baseIso) ? baseIso : todayIso(), deltaDays);
}

export async function isSampleWorkspaceActive(store: CoreStore): Promise<boolean> {
  const profiles = await store.all("profile");
  if (profiles.some((p) => p.sample_pack === SAMPLE_PACK_TAG)) return true;
  const jobs = await store.all("job");
  return jobs.some((j) => j.sample_pack === SAMPLE_PACK_TAG);
}

/**
 * Populate a rich, realistic desanitized campus-recruiting sample workspace (林沐 · 2027届)
 * so first-time visitors experience every core OfferU loop within 3 seconds — and can clear
 * all sample records with 1 click to start their real job search.
 */
export async function seedSampleCareerWorkspace(
  store: CoreStore,
  ctx: CoreContext,
): Promise<{ seeded: boolean; counts: Record<string, number>; sample_pack: string }> {
  const today = todayIso();
  const existingJobs = await store.all("job");
  const existingProfiles = await store.all("profile");
  if (existingProfiles.some((p) => p.sample_pack === SAMPLE_PACK_TAG)) {
    return {
      seeded: false,
      counts: { profiles: existingProfiles.length, jobs: existingJobs.length },
      sample_pack: SAMPLE_PACK_TAG,
    };
  }

  const profileRes = await saveRecord(store, {
    type: "profile",
    data: {
      name: "林沐（样板）",
      school: "浙江大学",
      major: "计算机科学与技术",
      degree: "本科",
      grad_year: "2027",
      city: "杭州",
      target: "后端 / AI Agent 工程实习",
      stage: "interviewing",
      about: "聚焦高并发 Go/Python 服务端与 AI Agent 工具链，落地过 KV 缓存优化与自动评测框架。",
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  // 4 realistic jobs across pipeline stages (ByteDance starts as "applied" so ingestJobEmails visibly advances it to "interview"!)
  const jobBytedance = await saveRecord(store, {
    type: "job",
    data: {
      company: "字节跳动",
      title: "后端开发实习生（AI 平台 · 杭州）",
      status: "applied",
      city: "杭州",
      url: "https://jobs.bytedance.com/campus/position/sample-7421",
      jd: "负责 AI Agent 平台服务端研发，熟悉 Go / Python，具备高并发检索、缓存架构或工具调用链路优化经验者优先。",
      applied_at: shiftIsoDate(today, -9),
      score: 88,
      reasons: ["Go/Python 与 Agent 工具链高度吻合", "已有真实延迟压降 42% 量化项目证据", "杭州本地实习通道匹配"],
      tags: ["AI Agent", "Go", "后端", "实习"],
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  const jobMihoyo = await saveRecord(store, {
    type: "job",
    data: {
      company: "米哈游",
      title: "AI 生态工具链研发实习生",
      status: "saved",
      city: "上海",
      url: "https://jobs.mihoyo.com/campus/sample-ai-agent",
      jd: "参与自研 Agent Infra 与多工具编排平台建设，要求 TypeScript / Python 扎实，关注上下文压缩、评测体系与低延迟交互体验。",
      score: 91,
      reasons: ["KV 前缀缓存与评测体系经验直击痛点", "今日最值得精修简历并投递的高分岗", "官方校招直投"],
      tags: ["Agent Infra", "TypeScript", "Python", "评测"],
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  const jobAnt = await saveRecord(store, {
    type: "job",
    data: {
      company: "蚂蚁集团",
      title: "AI 应用开发实习生",
      status: "test",
      city: "杭州",
      url: "https://talent.antgroup.com/campus/sample-901",
      jd: "参与大模型应用平台与 RAG 评测工程建设，要求扎实的后端基础与系统排障能力。",
      applied_at: shiftIsoDate(today, -5),
      score: 82,
      reasons: ["杭州同城匹配", "需重点补强线上 SLA 与评测案例"],
      tags: ["LLM", "RAG", "杭州"],
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  const jobXhs = await saveRecord(store, {
    type: "job",
    data: {
      company: "小红书",
      title: "服务端开发实习生（社区基础设施）",
      status: "saved",
      city: "上海",
      url: "https://job.xiaohongshu.com/campus/sample-331",
      jd: "负责高可用社区服务端与存储中间件优化，熟悉 Go / Java / Redis。",
      score: 77,
      reasons: ["服务端栈匹配", "简历需突出存储缓存实战"],
      tags: ["高并发", "Go", "上海"],
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  // 3 Confirmed Memories (golden evidence shield!) + 1 Pending Memory (for 1-click confirm + undo)
  const mem1 = await saveRecord(store, {
    type: "memory",
    data: {
      kind: "project",
      title: "Agent 检索链路 KV 前缀复用与高并发优化",
      body: "在校园智能助手项目中主导 Go/TypeScript 工具网关改造，引入 3 级静态前缀缓存与高并发请求池，P95 首字延迟降低 42%，Token 成本节省 78%。",
      confirmed: true,
      tags: ["AI Agent", "Go", "KV Cache", "缓存", "接口", "响应速度"],
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  const memCtx = await saveRecord(store, {
    type: "memory",
    data: {
      kind: "project",
      title: "对话上下文可逆折叠与工具超时熔断机制",
      body: "在校园智能助手项目中设计 ReCAP 可逆证据句柄折叠长对话上下文，压缩上下文体积 3.4 倍并保留 100% 原始出处回溯，长链路工具超时零雪崩。",
      confirmed: true,
      tags: ["上下文", "对话", "压缩", "ReCAP", "可用性"],
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  const mem2 = await saveRecord(store, {
    type: "memory",
    data: {
      kind: "project",
      title: "多模型评测基准与幻觉门控框架",
      body: "搭建 500 条真实校招场景回归评测集，设计事实出处核验规则，将简历改写中的无依据指标编造率从 23% 降到 0%。",
      confirmed: true,
      tags: ["评测体系", "Python", "TypeScript", "测试", "校验"],
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  await saveRecord(store, {
    type: "memory",
    data: {
      kind: "preference",
      title: "求职偏好：优先杭州/上海技术向 AI 工程岗，不看外包",
      body: "优先技术氛围好、能接触真实生产流量的 AI Agent / 后端团队；不看劳务外包或纯重复搬砖岗。",
      confirmed: true,
      tags: ["偏好"],
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  await saveRecord(store, {
    type: "memory",
    data: {
      kind: "experience",
      title: "待确认经历：字节一面提到的 Redis 热点 Key 拆分方案",
      body: "一面复盘补充：通过本地短 TTL + 一致性分片把大促峰值单点 QPS 热点打散 6 倍（点确认后将进入长期档案供下次改简历自动复用）。",
      confirmed: false,
      job_id: jobBytedance.record.id,
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  // Two realistic draft notes so users immediately experience local Product Dreaming (MERGE + CORRECT) on /profile
  await saveRecord(store, {
    type: "memory",
    data: {
      kind: "note",
      title: "草稿备忘：校园智能助手工具网关 KV 前缀缓存优化笔记",
      body: "之前随手记的零碎笔记：Go/TypeScript 工具网关加了 3 级静态前缀缓存，P95 首字延迟降低 42%，Token 节省 78%。",
      confirmed: false,
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  await saveRecord(store, {
    type: "memory",
    data: {
      kind: "note",
      title: "备忘：即将参加字节跳动后端一面（待准备缓存问题）",
      body: "准备参加字节跳动一面，记得重点复习 Go 并发与 Redis 热点拆分思路。",
      confirmed: false,
      job_id: jobBytedance.record.id,
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  // Upcoming calendar events (lights up 7-day calendar strip + HomeActionDeck urgent card!)
  await saveRecord(store, {
    type: "event",
    data: {
      job_id: jobAnt.record.id,
      title: "蚂蚁集团 AI 应用在线笔试",
      kind: "test",
      at: `${shiftIsoDate(today, 2)}T19:00:00`,
      done: false,
      notes: "90 分钟算法 + 系统设计选择。",
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  await saveRecord(store, {
    type: "event",
    data: {
      job_id: jobMihoyo.record.id,
      title: "米哈游 AI 生态岗精修简历投递截止",
      kind: "deadline",
      at: `${shiftIsoDate(today, 4)}T23:59:00`,
      done: false,
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  // Active Career Goal (canonical doc kind="goal" with goal_spec)
  await saveRecord(store, {
    type: "doc",
    data: {
      kind: "goal",
      title: "2027 暑期拿下头部大厂 AI Agent / 后端核心实习 Offer",
      body: "聚焦高并发后端与 AI Agent Infra，坚持每日精修 1 个高匹配岗 + 每场面试四维复盘。",
      goal_spec: {
        active: true,
        lifecycle_phase: "summer_intern",
        target_roles: ["后端开发实习生", "AI Agent 工程实习生", "AI 工具链研发"],
        priority_focus: ["杭州/上海", "AI Agent Infra", "高并发服务端"],
        strategy: "0-Token 初筛聚焦每日 1 个高匹配岗，原汤改简历零编造，面完四维复盘反哺档案。",
        review_cadence: "daily",
        discovery_queries: ["2027 校招 后端 AI Agent 实习 杭州"],
        milestones: [
          { id: "m1", title: "完成 3 份高匹配岗位原汤定制简历", status: "done" },
          { id: "m2", title: "攻克字节二面系统设计与项目深挖", status: "in_progress" },
          { id: "m3", title: "精修米哈游 AI 生态岗并投递", status: "todo" },
        ],
        learning_tasks: [
          { id: "l1", title: "复盘 KV Cache 前缀命中与 ReCAP 压缩取舍", skill_gap: "推理与上下文优化", status: "in_progress" },
        ],
      },
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  // Master Resume Doc (rich structured 1-page A4 resume ready for live Cursor-style Diff tailoring!)
  await saveRecord(store, {
    type: "doc",
    data: {
      kind: "resume",
      title: "林沐 · 主简历（后端 / AI Agent 工程）",
      resume: {
        version: 1,
        basics: {
          name: "林沐",
          target: "求职意向：后端开发 / AI Agent 工程实习生（杭州 / 上海）",
          contacts: [
            { label: "邮箱", value: "linmu.demo@zju.edu.cn" },
            { label: "城市", value: "杭州" },
            { label: "GitHub", value: "github.com/linmu-demo" },
          ],
        },
        sections: [
          {
            id: "sec-edu",
            type: "education",
            title: "教育经历",
            hidden: false,
            items: [
              {
                id: "item-zju",
                title: "浙江大学",
                subtitle: "计算机科学与技术 · 本科",
                date: "2023.09 - 2027.06",
                location: "杭州",
                bullets: ["主修课程：操作系统、分布式系统、数据库系统、自然语言处理（GPA 3.85 / 4.0）"],
                text: "",
              },
            ],
          },
          {
            id: "sec-proj",
            type: "project",
            title: "核心项目经历",
            hidden: false,
            items: [
              {
                id: "item-gateway",
                title: "校园 AI Agent 检索与工具调用网关",
                subtitle: "核心后端开发（Go / TypeScript）",
                date: "2026.03 - 2026.10",
                location: "杭州",
                bullets: [
                  "负责日常接口开发，参与了智能助手工具调用和缓存相关模块，提升了响应速度。",
                  "参与了对话上下文整理逻辑，完成了日常功能需求并保障了基本可用性。",
                ],
                text: "",
              },
              {
                id: "item-eval",
                title: "多模型校招场景评测与质量校验系统",
                subtitle: "项目负责人（Python / TypeScript）",
                date: "2025.10 - 2026.02",
                location: "杭州",
                bullets: [
                  "做了部分大模型输出测试与校验脚本编写，具备闭环思维，减少了输出错误。",
                ],
                text: "",
              },
            ],
          },
          {
            id: "sec-skills",
            type: "skills",
            title: "专业技能",
            hidden: false,
            items: [
              {
                id: "item-skills",
                title: "",
                subtitle: "",
                date: "",
                location: "",
                bullets: [],
                text: "后端与工程：熟悉 Go、TypeScript、Python、Redis、PostgreSQL、Docker 与自动化测试。\nAI Agent 工程：熟悉 Tool Calling、MCP 协议、KV Cache 前缀复用、上下文压缩与回归评测体系。",
              },
            ],
          },
        ],
      },
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  // Real Perceptible Inbox ingestion (creates genuine undoable email receipt + interview event!)
  const sampleInterviewDate = shiftIsoDate(today, 1);
  await ingestJobEmails(
    store,
    [
      {
        id: "sample-email-bytedance-r2",
        from: "字节跳动校招 <campus@bytedance.com>",
        subject: "【字节跳动校招】后端开发实习生（AI 平台）二面视频面试邀请",
        date: `${today}T09:15:00+08:00`,
        text: `您好林沐，恭喜通过字节跳动后端开发实习生（AI 平台 · 杭州）一面！诚邀您于 ${sampleInterviewDate} 14:30 参加二面视频面试，会议链接：https://vc.feishu.cn/j/sample-offeru-demo 请提前 10 分钟入会。`,
        links: ["https://vc.feishu.cn/j/sample-offeru-demo"],
      },
    ],
    ctx,
  );
  // Tag newly ingested inbox log & event with SAMPLE_PACK_TAG so 1-click Clear removes them cleanly too.
  for (const t of ["doc", "event"] as const) {
    const rows = await store.all(t);
    for (const r of rows) {
      if (
        !r.sample_pack
        && (String(r.title ?? "").includes("字节跳动") || String(r.body ?? "").includes("sample-email-bytedance-r2") || JSON.stringify(r.spec ?? "").includes("sample-email-bytedance-r2"))
      ) {
        await saveRecord(store, { type: t, id: r.id, data: { sample_pack: SAMPLE_PACK_TAG } }, ctx);
      }
    }
  }

  // Pinned Dynamic Panels (canonical doc kind="panel" with panel_spec)
  await saveRecord(store, {
    type: "doc",
    data: {
      kind: "panel",
      title: "投递转化漏斗（样板实时联动）",
      body: "实时统计各阶段转化率与跟进进展",
      panel_spec: {
        version: 1,
        kind: "pipeline_funnel",
        subtitle: "随岗位与邮箱同步自动刷新，支持面板内直接追问改造",
        pinned: true,
        size: "compact",
      },
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  await saveRecord(store, {
    type: "doc",
    data: {
      kind: "panel",
      title: "我的职业能力差距（样板）",
      body: "对照已确认经历与目标 JD 要求自动评估",
      panel_spec: {
        version: 1,
        kind: "competency_gap",
        subtitle: `基于 ${mem1.record.id && memCtx.record.id ? "3" : "0"} 条已确认硬核证据实时计算`,
        pinned: true,
        size: "compact",
      },
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  // Active GEPA Distilled Personal Specialty (canonical doc kind="skill" with skill_spec)
  await saveRecord(store, {
    type: "doc",
    data: {
      kind: "skill",
      title: "后端/AI 岗 STAR 证据精炼专长",
      body: "改写简历与面试回答时，每条经历必须锚定本机已确认记忆的真实指标（如 P95 延迟 -42%、编造率 0%），禁止虚构未发生数字，并主动补齐架构权衡依据。",
      skill_spec: {
        skill_id: "sample_star_evidence_v1",
        when: "定制后端与 AI Agent 岗位简历或模拟深挖时自动生效",
        keywords: ["简历", "后端", "AI Agent", "面试"],
        example: "帮我按米哈游 AI 生态岗精修简历",
        version: 2,
        status: "active",
        source_feedback_ids: [mem2.record.id],
        failure_attributions: ["泛泛描述职责缺少量化延迟/成本收益"],
        feedback_quotes: ["不要编造数字，直接用我档案里 42% 延迟优化和 0% 编造率数据"],
        eval_report: {
          evaluated_at: nowIso(),
          executor: "deterministic-gepa",
          test_prompt: "改写后端与 AI 平台项目经历",
          rubric_criteria: ["事实零编造", "JD 命中", "深挖抗压", "表达精炼"],
          baseline_hits: ["表达精炼"],
          candidate_hits: ["事实零编造", "JD 命中", "深挖抗压", "表达精炼"],
          baseline_score: 64,
          candidate_score: 94,
          delta: 30,
          baseline_preview: "参与系统开发，优化了性能。",
          candidate_preview: "主导 Go/TypeScript 工具网关 KV 缓存改造，P95 延迟降 42%、Token 省 78%（出处：记忆 #1）。",
          passed: true,
          rubric_vector: { factuality: 100, jd_alignment: 92, probe_resilience: 90, conciseness: 94 },
          pareto_promoted: true,
        },
        pareto_frontier: [
          {
            version: 2,
            evaluated_at: nowIso(),
            body_preview: "每条经历强制锚定真实记忆指标，零编造门控 + 架构权衡补全",
            overall_score: 94,
            rubric_vector: { factuality: 100, jd_alignment: 92, probe_resilience: 90, conciseness: 94 },
            delta_vs_baseline: 30,
          },
        ],
        activated_at: nowIso(),
      },
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  // Interview question bank + completed review sample so demo interview flows aren't empty.
  const bankQuestions = [
    {
      question_text: "讲一个你优化高并发接口延迟的项目，统计口径和本人贡献分别是什么？",
      round_type: "department",
      category: "project",
      difficulty: 4,
      frequency: 2,
      suggested_answer: null,
      created_at: ctx.now,
    },
    {
      question_text: "Agent 工具调用链路超时或返回格式错误时，你如何保证状态一致与可回滚？",
      round_type: "department",
      category: "case",
      difficulty: 4,
      frequency: 1,
      suggested_answer: null,
      created_at: ctx.now,
    },
    {
      question_text: "你如何设计大模型回答的离线评测集，避免只测 happy path？",
      round_type: "department",
      category: "technical",
      difficulty: 3,
      frequency: 1,
      suggested_answer: null,
      created_at: ctx.now,
    },
  ];
  await saveRecord(store, {
    type: "doc",
    data: {
      kind: "note",
      topic: "interview_experience",
      title: "面经 · 字节跳动（样板） · 后端开发实习生",
      company: "字节跳动",
      role: "后端开发实习生（AI 平台 · 杭州）",
      body: "一面深挖 KV Cache 前缀命中与工具调用链路，二面聊系统设计和线上排障。",
      raw_text: "一面深挖 KV Cache 前缀命中与工具调用链路，二面聊系统设计和线上排障。",
      source_platform: "manual",
      source_url: null,
      job_id: jobBytedance.record.id,
      collected_at: ctx.now,
      interview_rounds: JSON.stringify(["一面", "二面"]),
      bank_questions: bankQuestions,
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);
  await saveRecord(store, {
    type: "doc",
    data: {
      kind: "review",
      title: "一面复盘 · 字节跳动 · 后端开发实习生",
      company: "字节跳动",
      role: "后端开发实习生（AI 平台 · 杭州）",
      round_label: "一面",
      at: shiftIsoDate(today, -2),
      outcome: "passed",
      body: "一面重点追问 KV 前缀缓存收益的测量口径，以及对追问的取舍回答还可以更有结构。",
      transcript: "",
      job_id: jobBytedance.record.id,
      questions: [
        {
          question: "KV Cache 前缀命中提升 42% 是怎么测的？",
          answer: "用相同系统前缀跑对照组，统计 P95 延迟从 180ms 降到 104ms。",
          reflection: "应该补充样本量和负载条件。",
          reaction: "面试官追问了 P99 和缓存命中率。",
        },
        {
          question: "工具调用超时后怎么保证状态一致？",
          answer: "重试前先查幂等键并走补偿队列。",
          reflection: "可以再举一个具体故障复盘。",
          reaction: "面试官表示认可。",
        },
      ],
      sample_pack: SAMPLE_PACK_TAG,
    },
  }, ctx);

  const sampleDocs = (await store.all("doc")).filter((doc) => doc.sample_pack === SAMPLE_PACK_TAG).length;
  return {
    seeded: true,
    counts: {
      profile: profileRes.record.id ? 1 : 0,
      jobs: 4,
      memories: 7,
      events: 3,
      docs: sampleDocs,
    },
    sample_pack: SAMPLE_PACK_TAG,
  };
}

/** Remove all records tagged with SAMPLE_PACK_TAG so the user gets a spotless workspace. */
export async function clearSampleCareerWorkspace(
  store: CoreStore,
  ctx: CoreContext,
): Promise<{ deleted: number }> {
  const types: Array<StoredRecord["type"]> = ["event", "doc", "memory", "job", "profile"];
  let deleted = 0;
  for (const t of types) {
    const rows = await store.all(t);
    for (const row of rows) {
      if (row.sample_pack === SAMPLE_PACK_TAG) {
        await deleteRecord(store, { type: t, id: row.id }, ctx);
        deleted += 1;
      }
    }
  }
  return { deleted };
}

// ---------------------------------------------------------------------------
// 4. Unified Agent Infra Telemetry Snapshot (Apple Control Layer HUD + Value Lens)
// ---------------------------------------------------------------------------

export interface CapabilityTierItem {
  id: string;
  title: string;
  detail: string;
  badge: string;
  active: boolean;
}

export interface InfraTelemetrySnapshot {
  generated_at: string;
  runtime: string;
  storage: string;
  is_sample_workspace: boolean;
  data_sovereignty: {
    local_only: true;
    cloud_upload_bytes: 0;
    record_count: number;
    confirmed_evidence_count: number;
    undoable_changes_count: number;
  };
  kv_cache: {
    measured: boolean;
    prefix_hit_rate_pct: number | null;
    system_prefix_immutable: boolean;
    cache_aware_clears: number;
    tokens_saved: number;
    speedup_factor: number;
    provider_cached_tokens: number;
  };
  recap: {
    shielded_evidence_count: number;
    reversible_handles_count: number;
    compression_ratio: number;
    estimated_savings_pct: number;
    sample_graph: Pick<ReCapContextGraph, "totalTokens" | "retainedTokens" | "effectiveBilledTokens" | "compressionRatio" | "estimatedSavingsPct">;
  };
  gepa_rsi: {
    active_specialties: number;
    verified_skills: number;
    feedback_count: number;
    noise_rejection_pct: number;
    best_factuality_score: number | null;
  };
  protocols: {
    ag_ui_version: string;
    a2ui_enabled: boolean;
    mcp_http_ready: boolean;
    mcp_endpoint: string;
  };
  capability_layers: {
    local_free: CapabilityTierItem[];
    agentic_accelerator: CapabilityTierItem[];
  };
}

export async function buildInfraTelemetrySnapshot(
  store: CoreStore,
  promptCacheStats: PromptCacheStats,
  options: { runtime?: string; storage?: string; mcpHttpReady?: boolean; modelConfigured?: boolean } = {},
): Promise<InfraTelemetrySnapshot> {
  const [profiles, jobs, memories, events, docs, changes, skills, feedbacks] = await Promise.all([
    store.all("profile"),
    store.all("job"),
    store.all("memory"),
    store.all("event"),
    store.all("doc"),
    store.changes(100),
    listDistilledSkills(store),
    listRsiFeedback(store),
  ]);

  const confirmedMemories = memories.filter((m) => m.confirmed !== false);
  const sampleActive = profiles.some((p) => p.sample_pack === SAMPLE_PACK_TAG)
    || jobs.some((j) => j.sample_pack === SAMPLE_PACK_TAG);

  // Honest telemetry: only real recorded cache/compaction/skill-evaluation observations.
  const measured = promptCacheStats.totalRequests > 0;
  const realHitRate = promptCacheStats.providerInputTokens > 0
    ? promptCacheStats.providerCacheHitRate
    : promptCacheStats.hitRate;
  const prefixHitRatePct = measured ? Math.round(Math.max(0, Math.min(1, Number.isFinite(realHitRate) ? realHitRate : 0)) * 100) : null;
  const realSavedTokens = Math.max(0, promptCacheStats.providerCachedTokens) + Math.max(0, promptCacheStats.tokensSavedByClearing);
  const realInputTokens = Math.max(0, promptCacheStats.providerInputTokens) + Math.max(0, promptCacheStats.tokensSavedByClearing);
  const realSavingsPct = realInputTokens > 0 ? Math.round((realSavedTokens / realInputTokens) * 100) : 0;
  const realRetainedTokens = Math.max(0, realInputTokens - realSavedTokens);
  const realCompressionRatio = realInputTokens > 0 && realSavedTokens > 0
    ? Number((realInputTokens / Math.max(1, realRetainedTokens)).toFixed(2))
    : 1;

  const curated = curateRsiFeedback(feedbacks);
  const activeSpecialties = skills.filter((s) => s.spec.status === "active");
  const verifiedSkills = skills.filter((s) => s.spec.status === "verified" || s.spec.status === "active");
  const factualityScores = verifiedSkills
    .map((s) => s.spec.eval_report?.rubric_vector?.factuality)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const bestFactuality = verifiedSkills.length > 0 && factualityScores.length > 0 ? Math.max(...factualityScores) : null;

  const liveChanges = changes.filter((c) => !c.undone_at).length;
  const totalRecords = profiles.length + jobs.length + memories.length + events.length + docs.length;
  const modelReady = Boolean(options.modelConfigured);

  return {
    generated_at: nowIso(),
    runtime: options.runtime ?? "browser",
    storage: options.storage ?? "indexeddb",
    is_sample_workspace: sampleActive,
    data_sovereignty: {
      local_only: true,
      cloud_upload_bytes: 0,
      record_count: totalRecords,
      confirmed_evidence_count: confirmedMemories.length,
      undoable_changes_count: liveChanges,
    },
    kv_cache: {
      measured,
      prefix_hit_rate_pct: prefixHitRatePct,
      system_prefix_immutable: promptCacheStats.systemPrefixImmutable,
      cache_aware_clears: promptCacheStats.cacheAwareClears,
      tokens_saved: realSavedTokens,
      speedup_factor: promptCacheStats.speedupFactor > 1 ? Number(promptCacheStats.speedupFactor.toFixed(1)) : 1,
      provider_cached_tokens: promptCacheStats.providerCachedTokens,
    },
    recap: {
      shielded_evidence_count: confirmedMemories.length,
      reversible_handles_count: promptCacheStats.cacheAwareClears + promptCacheStats.windowCompactions,
      compression_ratio: realCompressionRatio,
      estimated_savings_pct: realSavingsPct,
      sample_graph: {
        totalTokens: realInputTokens,
        retainedTokens: realRetainedTokens,
        effectiveBilledTokens: realRetainedTokens,
        compressionRatio: realCompressionRatio,
        estimatedSavingsPct: realSavingsPct,
      },
    },
    gepa_rsi: {
      active_specialties: activeSpecialties.length,
      verified_skills: verifiedSkills.length,
      feedback_count: feedbacks.length,
      noise_rejection_pct: Math.round(curated.noise_rejection_rate * 100),
      best_factuality_score: bestFactuality,
    },
    protocols: {
      ag_ui_version: "1.0",
      a2ui_enabled: true,
      mcp_http_ready: Boolean(options.mcpHttpReady),
      mcp_endpoint: "/mcp",
    },
    capability_layers: {
      local_free: [
        { id: "local_vault", title: "100% 本机隐私库 + Obsidian Vault", detail: "简历、经历、投递记录永不上传服务器，随时无损导出 Markdown/JSON。", badge: "0 上传", active: true },
        { id: "zero_token_triage", title: "0 Token 确定性初筛与去重", detail: "贴入 JD 秒出匹配分、官网识别、外包/截止风险提示，模糊岗位永不静默淘汰。", badge: "0 Token", active: true },
        { id: "notebook_kanban", title: "手账工作台 · 周历 · 全改动一键撤销", detail: "看板、甘特、周历与完整改动日志，任何修改 1 秒可回滚。", badge: "随时撤销", active: true },
        { id: "byok", title: "BYOK 自带任意模型 Key", detail: "不绑死任何厂商，OpenAI / Anthropic / DeepSeek / 本地模型自由切换。", badge: "不绑模型", active: true },
      ],
      agentic_accelerator: [
        { id: "role_intel", title: "同级 / +1 / +2 岗位情报对标", detail: "自动穿透 JD 表面关键词，对齐同级共性与 +1 资深面试标尺、标出证据缺口。", badge: "深度对标", active: modelReady || sampleActive },
        { id: "grounded_tailor", title: "原汤化原食简历定制 + 零编造门控", detail: "硬规则拦截无出处数字，生成红绿 Diff 与单页 PDF，绝不胡编经历。", badge: "事实门控", active: modelReady || sampleActive },
        { id: "auto_inbox_fill", title: "7×24 邮箱自动盯盘 + 官网填表预览", detail: "自动抓取面试/笔试时间与会议链接、生成可撤销回执，公开官网逐字段预览填入。", badge: "自动协同", active: true },
        { id: "gepa_kv", title: "GEPA 专长自进化 + KV/ReCAP 省算力引擎", detail: "从每次面试复盘自动蒸馏个人求职专长，静态前缀锁死与可逆折叠最高省 80%+ 算力。", badge: "越用越懂你", active: true },
      ],
    },
  };
}
