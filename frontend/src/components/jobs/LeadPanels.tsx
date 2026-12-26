"use client";

// 招聘线索主路径（演示闭环 M2，2026-12-09）在岗位详情里的几块：
//   LeadBadges       页头的「演示种子」「未核验」「待复核 / 可能已失效」胶囊（演示标记任何时候都不省略）
//   PendingConfirm   Agent 想把岗位记成已投递时挂的待确认项：投递要用户本人完成，用户点了才生效
//   LeadSource       来源区：链接、发现时间、核验级别和证据、失效 / 待复核证据
//   GroundedResume   「带证据定制简历」直达按钮（tailor-grounded），逐条显示 要点 ← JD 要求 ← 已确认经历
//   InterviewPrep    面试题：prepare_interview 出题，前 3 道带证据存成岗位下的笔记
// 文案和规则来自 @offeru/core 的 lead-policy；组件只组合 components/ui。

import Link from "next/link";
import { useState } from "react";

import { Button, Pill, type Tone } from "@/components/ui";
import { careerOsApi } from "@/lib/api";
import { type Doc, type Job, JOB_STATUS, LEAD_STATUS, LEAD_VERIFICATION, LEAD_VERIFICATION_HINT, type LeadVerification, refreshAll, tool, write } from "@/lib/core";

export const VERIFICATION_TONE: Record<LeadVerification, Tone> = { official: "green", poster_original: "brown", unverified: "gray" };
const LEAD_TONE: Record<"stale" | "needs_review", Tone> = { stale: "red", needs_review: "yellow" };

/** 发现时间：2026-12-09T10:00:00+08:00 → 2026-12-09 10:00（不换算时区，原样显示用户录入的墙钟）。 */
export function discoveredLabel(at?: string): string {
  if (!at) return "";
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}))?/.exec(at);
  return m ? [m[1], m[2]].filter(Boolean).join(" ") : at;
}

export function LeadBadges({ job }: { job: Job }) {
  return (
    <>
      {job.demo && <Pill tone="pink" data-testid="job-demo-badge">演示种子</Pill>}
      {job.verification && <Pill tone={VERIFICATION_TONE[job.verification]}>{LEAD_VERIFICATION[job.verification]}</Pill>}
      {job.lead_status && <Pill tone={LEAD_TONE[job.lead_status]}>{LEAD_STATUS[job.lead_status]}</Pill>}
    </>
  );
}

/** Agent 挂的待确认项：只有用户本人能把岗位记成已投递。 */
export function PendingConfirm({ job }: { job: Job }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const pending = job.pending_confirmation;
  if (!pending) return null;
  const act = async (data: Record<string, unknown>) => {
    setBusy(true); setErr("");
    try {
      await write("save", { type: "job", id: job.id, data });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  // 终态（offer / 未通过 / 不投了）：Agent、邮箱、插件只能提议，你点头才改（W1-3）。
  if (pending.to !== "applied") {
    const from = pending.from ? JOB_STATUS[pending.from] : "新建";
    return (
      <section className="jb-confirm" role="region" aria-label="需要你确认" data-testid="job-pending-confirm">
        <div className="jb-confirm-head">
          <Pill tone="yellow">需你确认</Pill>
          <span>{pending.requested_by}想把这个岗位从「{from}」改成「{JOB_STATUS[pending.to]}」。确认前状态不会变。</span>
        </div>
        {pending.reason && <p className="jb-hero-hint">理由：{pending.reason}</p>}
        <div className="jb-actions">
          <Button variant="primary" disabled={busy} onClick={() => void act({ status: pending.to })} data-testid="job-confirm-status">确认改成「{JOB_STATUS[pending.to]}」</Button>
          <button type="button" className="jb-text" disabled={busy} onClick={() => void act({ pending_confirmation: null })}>不改</button>
        </div>
        {err && <p role="alert" className="jb-error">{err}</p>}
      </section>
    );
  }
  return (
    <section className="jb-confirm" role="region" aria-label="需要你确认" data-testid="job-pending-confirm">
      <div className="jb-confirm-head">
        <Pill tone="yellow">需你确认</Pill>
        <span>Agent 想把这个岗位记成「已投递」。投递要你本人完成：投完再点「我已投递」，没投就点「还没投」。</span>
      </div>
      {pending.user_said && <p className="jb-hero-hint">你当时说的：「{pending.user_said}」</p>}
      <div className="jb-actions">
        <Button variant="primary" disabled={busy} onClick={() => void act({ status: "applied" })} data-testid="job-confirm-applied">我已投递</Button>
        <button type="button" className="jb-text" disabled={busy} onClick={() => void act({ pending_confirmation: null })}>还没投</button>
      </div>
      {err && <p role="alert" className="jb-error">{err}</p>}
    </section>
  );
}

export function LeadSource({ job }: { job: Job }) {
  const evidence = job.verification_evidence;
  return (
    <div className="jb-block" data-testid="job-lead-source">
      {job.demo && (
        <p className="jb-paper" data-testid="job-demo-note">演示种子：这是合成的演示线索，不是真实招聘帖，链接打不开；核验级别一律记「未核验」。</p>
      )}
      <dl className="jb-kv jb-kv-rows">
        <div><dt>来源链接</dt><dd>{job.url ? <a href={job.url} target="_blank" rel="noreferrer" className="jb-text">{job.url}</a> : "没记"}</dd></div>
        <div><dt>发现时间</dt><dd>{discoveredLabel(job.discovered_at) || "没记"}</dd></div>
        <div>
          <dt>核验</dt>
          <dd>
            {job.verification
              ? <><Pill tone={VERIFICATION_TONE[job.verification]}>{LEAD_VERIFICATION[job.verification]}</Pill> <span className="jb-hero-hint">{LEAD_VERIFICATION_HINT[job.verification]}</span></>
              : "没记"}
          </dd>
        </div>
        {job.verification === "official" && evidence?.url && (
          <div>
            <dt>官方证据</dt>
            <dd>
              <a href={evidence.url} target="_blank" rel="noreferrer" className="jb-text">{evidence.url}</a>
              {evidence.excerpt && <span className="jb-list-note">摘录：{evidence.excerpt}</span>}
              {evidence.fetched_at && <span className="jb-list-note">抓取于 {discoveredLabel(evidence.fetched_at)}</span>}
            </dd>
          </div>
        )}
        {job.lead_status && (
          <div>
            <dt>{LEAD_STATUS[job.lead_status]}</dt>
            <dd>
              <ul className="jb-list">{(job.lead_evidence ?? []).map((line) => <li key={line}>{line}</li>)}</ul>
            </dd>
          </div>
        )}
      </dl>
    </div>
  );
}

type GroundedRow = { requirement: string; quadrant?: string; bullet?: string; memory_ids: number[]; memory_titles?: string[] };
type ResumeDoc = Doc & { grounded_evidence?: GroundedRow[]; pending_asks?: Array<{ question?: string; why?: string }> };

/** 岗位下最新一份带证据定制的简历（有 grounded_evidence 的 resume 文档）。 */
export function groundedResumeOf(docs: Doc[]): ResumeDoc | undefined {
  return [...docs].filter((d) => d.kind === "resume" && Array.isArray((d as ResumeDoc).grounded_evidence)).sort((a, b) => b.id - a.id)[0] as ResumeDoc | undefined;
}

/** 同一条要点可能同时对上几条 JD 要求：合成一行，要求和出处都列全。 */
export function mergeGroundedRows(rows: GroundedRow[]): Array<{ bullet: string; requirements: string[]; sources: string[] }> {
  const out: Array<{ bullet: string; requirements: string[]; sources: string[] }> = [];
  for (const row of rows) {
    if (!row.bullet) continue;
    const sources = row.memory_titles?.length ? row.memory_titles : row.memory_ids.map((id) => `记忆 #${id}`);
    const hit = out.find((item) => item.bullet === row.bullet);
    if (hit) {
      if (!hit.requirements.includes(row.requirement)) hit.requirements.push(row.requirement);
      for (const s of sources) if (!hit.sources.includes(s)) hit.sources.push(s);
    } else {
      out.push({ bullet: row.bullet, requirements: [row.requirement], sources: [...sources] });
    }
  }
  return out;
}

export function GroundedResume({ job, docs }: { job: Job; docs: Doc[] }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [asks, setAsks] = useState<string[]>([]);
  const doc = groundedResumeOf(docs);
  const rows = mergeGroundedRows(doc?.grounded_evidence ?? []);
  const run = async () => {
    setBusy(true); setErr("");
    try {
      const out = await careerOsApi.tailorGrounded(job.id);
      setAsks((out as { socratic_asks?: string[] }).socratic_asks ?? []);
      await refreshAll();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="jb-block" data-testid="job-grounded-resume">
      {rows.length > 0 ? (
        <ol className="jb-list" aria-label="带证据的简历要点">
          {rows.map((row, index) => (
            <li key={index}>
              {row.bullet}
              <span className="jb-list-note">对应 JD：{row.requirements.join("；")}</span>
              <span className="jb-list-note">出处：{row.sources.join("、")}</span>
            </li>
          ))}
        </ol>
      ) : <p>{job.jd?.trim() ? "还没生成。每条要点都要对到你档案里已确认的经历，找不到出处的不写进简历，改成问你。" : "先贴岗位描述，才能定制。"}</p>}
      {asks.length > 0 && (
        <div className="jb-block">
          <h4 className="jb-subhead">证据不足，想问你</h4>
          <ul className="jb-list">{asks.map((q) => <li key={q}>{q}</li>)}</ul>
        </div>
      )}
      <div className="jb-actions">
        <button type="button" className="jb-text" disabled={busy || !job.jd?.trim()} onClick={() => void run()} data-testid="job-tailor-grounded">
          {busy ? "正在定制，要几十秒…" : rows.length ? "重新带证据定制" : "带证据定制简历"}
        </button>
        {doc && <Link href={`/resume/${doc.id}`} className="jb-text">打开这份简历</Link>}
      </div>
      {err && <p role="alert" className="jb-error">{err}</p>}
    </div>
  );
}

export type QuestionDetail = { question: string; source?: string; evidence_jd: string | null; memory_ids: number[]; memory_titles?: string[] };
export type ResumeQuestionItem = { claim: string; kind?: string; question: string; metric_family?: string };
type NoteDoc = Doc & { interview_questions?: QuestionDetail[]; resume_questions?: ResumeQuestionItem[] };

/** 岗位下最新一份「面试题」笔记（带 interview_questions 的 note）。 */
export function interviewNoteOf(docs: Doc[]): NoteDoc | undefined {
  return [...docs].filter((d) => d.kind === "note" && Array.isArray((d as NoteDoc).interview_questions)).sort((a, b) => b.id - a.id)[0] as NoteDoc | undefined;
}

/** 三道题的笔记正文（Markdown），证据逐题写明；可选简历深挖题一并写入。 */
export function questionsMarkdown(items: QuestionDetail[], resumeQuestions: ResumeQuestionItem[] = []): string {
  const questionLines = items.map((q, i) => [
    `${i + 1}. ${q.question}`,
    `   - JD 原文：${q.evidence_jd ?? "（没有对应的 JD 原文）"}`,
    `   - 可用经历：${q.memory_titles?.length ? q.memory_titles.join("、") : q.memory_ids.length ? q.memory_ids.map((id) => `记忆 #${id}`).join("、") : "（档案里还没有，面试前补）"}`,
  ].join("\n")).join("\n");
  if (!resumeQuestions.length) return questionLines;
  const resumeLines = resumeQuestions.map((q, i) => `${i + 1}. ${q.question}\n   - 简历原句：${q.claim}`).join("\n");
  return `${questionLines}\n\n## 简历深挖题\n${resumeLines}`;
}

export function InterviewPrep({ job, docs }: { job: Job; docs: Doc[] }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const note = interviewNoteOf(docs);
  const items = note?.interview_questions ?? [];
  const resumeQuestions = note?.resume_questions ?? [];
  const run = async () => {
    setBusy(true); setErr("");
    try {
      const plan = await tool<{ likely_questions_detail?: QuestionDetail[]; resume_questions?: ResumeQuestionItem[] }>("prepare_interview", { job_id: job.id });
      const top = (plan.likely_questions_detail ?? []).slice(0, 3);
      if (!top.length) throw new Error("没出题：先评估岗位或贴好 JD");
      const resume = Array.isArray(plan.resume_questions) ? plan.resume_questions : [];
      await write("save", {
        type: "doc",
        ...(note ? { id: note.id } : {}),
        data: { kind: "note", job_id: job.id, title: `面试题（${top.length} 道）`, body: questionsMarkdown(top, resume), interview_questions: top, resume_questions: resume },
      });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="jb-block" data-testid="job-interview-prep">
      {items.length > 0 ? (
        <ol className="jb-list" aria-label="面试题">
          {items.map((q, index) => (
            <li key={index}>
              {q.question}
              <span className="jb-list-note">JD 原文：{q.evidence_jd ?? "没有对应的 JD 原文"}</span>
              <span className="jb-list-note">可用经历：{q.memory_titles?.length ? q.memory_titles.join("、") : "档案里还没有，面试前补"}</span>
            </li>
          ))}
        </ol>
      ) : <p>还没出题。按评估报告和 JD 出 3 道，每道题写明对应的 JD 原文和你能讲的经历，存到这个岗位的材料里。</p>}
      {resumeQuestions.length > 0 && (
        <div className="jb-block" data-testid="job-resume-questions">
          <h4 className="jb-subhead">简历深挖题</h4>
          <ol className="jb-list" aria-label="简历深挖题">
            {resumeQuestions.map((q, index) => (
              <li key={index}>
                {q.question}
                <span className="jb-list-note">简历原句：{q.claim}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
      <div className="jb-actions">
        <button type="button" className="jb-text" disabled={busy} onClick={() => void run()} data-testid="job-interview-generate">
          {busy ? "正在出题…" : items.length ? "重新出题" : "出 3 道面试题"}
        </button>
      </div>
      {err && <p role="alert" className="jb-error">{err}</p>}
    </div>
  );
}
