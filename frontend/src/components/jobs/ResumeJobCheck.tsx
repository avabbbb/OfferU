"use client";

// 岗位详情「匹配评估」里的简历规则对照：关键词覆盖 / 有出处要点 / 成果带数字 + 投递风险。
// 和模型匹配分分开：标题旁写「规则计算」，数字可复算，不是录用概率。
// 缺关键词时给一个下一步：交给 Agent，只在档案里有出处时补，没有就列成待补（不编经历）。

import { type Doc, type Job, useTool } from "@/lib/core";
import { composeToAgent } from "@/lib/agentCompose";
import { checkResumeAgainstJob, pct, type GroundedLike } from "@/lib/resumeJobCheck";

const MAX_MISSING = 8;

type ResumeDoc = Doc & { grounded_evidence?: GroundedLike[] };

/** 这个岗位下最新一份有正文的简历（列表里的 body 被截到 160 字，只用来挑；正文另取全文）。 */
export function latestJobResume(docs: Doc[]): Doc | undefined {
  return [...docs].filter((d) => d.kind === "resume" && (d.body ?? "").trim()).sort((a, b) => b.id - a.id)[0];
}

export function ResumeJobCheck({ job, docs }: { job: Job; docs: Doc[] }) {
  const keywords = (job.posting?.keywords ?? []).map((k) => String(k ?? "")).filter(Boolean);
  const picked = latestJobResume(docs);
  if (!picked || !keywords.length) return null;
  return <ResumeJobCheckBody job={job} keywords={keywords} docId={picked.id} />;
}

function ResumeJobCheckBody({ job, keywords, docId }: { job: Job; keywords: string[]; docId: number }) {
  const { data } = useTool<{ record: ResumeDoc }>("get", { type: "doc", id: docId });
  const resume = data?.record;
  if (!resume) return null;
  const check = checkResumeAgainstJob({ keywords, body: resume.body ?? "", grounded: resume.grounded_evidence ?? null });
  if (!check.keywords && !check.evidence) return null;
  const kw = check.keywords;
  const missing = kw?.missing ?? [];
  const label = [job.company, job.title].filter(Boolean).join(" · ");
  const fill = () => composeToAgent({
    jobId: job.id,
    message: `对照岗位「${label}」（#${job.id}），简历「${resume.title ?? "#" + resume.id}」还缺这些 JD 关键词：${missing.slice(0, MAX_MISSING).join("、")}。`
      + "只在我的档案里有出处时补进简历；档案里没有的不要写，列成待补问我。",
  });
  return (
    <div className="jb-block jb-check" data-testid="resume-job-check">
      <h4 className="jb-subhead">
        简历对照<span className="jb-infer" title="按关键词和证据卡直接计算，不经过模型，不是录用概率">规则计算</span>
      </h4>
      <p className="jb-check-for">对照：{resume.title ?? `简历 #${resume.id}`}</p>
      <dl className="jb-check-grid">
        {kw && (
          <div><dt>关键词覆盖</dt><dd><b>{pct(kw.hit.length, kw.total)}%</b><span>命中 {kw.hit.length}/{kw.total}</span></dd></div>
        )}
        {check.evidence && (
          <div><dt>有出处的要点</dt><dd><b>{pct(check.evidence.sourced, check.evidence.bullets)}%</b><span>{check.evidence.sourced}/{check.evidence.bullets} 条</span></dd></div>
        )}
        {check.results && (
          <div><dt>成果带数字</dt><dd><b>{pct(check.results.withNumber, check.results.bullets)}%</b><span>{check.results.withNumber}/{check.results.bullets} 条</span></dd></div>
        )}
        {check.risk && (
          <div><dt>投递风险</dt><dd><b data-risk={check.risk}>{check.risk}</b>{check.riskWhy && <span>{check.riskWhy}</span>}</dd></div>
        )}
      </dl>
      {missing.length > 0 && (
        <>
          <p className="jb-check-missing">
            <span className="jb-subhead">还没写进简历</span>
            {missing.slice(0, MAX_MISSING).map((k) => <span key={k} className="jb-check-kw">{k}</span>)}
            {missing.length > MAX_MISSING && <span className="jb-infer">另有 {missing.length - MAX_MISSING} 个</span>}
          </p>
          <div className="jb-actions">
            <button type="button" className="jb-text" onClick={fill} data-testid="resume-job-check-fill">让 Agent 按出处补关键词</button>
          </div>
        </>
      )}
    </div>
  );
}
