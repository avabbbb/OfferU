"use client";

// 岗位详情焦点卡里的「分数圆环 + 证据细线」（2026-12-11）。保留 OfferU 原有风格，只换掉旧的分数圆章。
// 数据只来自岗位已有的评估结果，不编造：
//   有出处（实线、深色）：带证据定制简历里每条要点 ← 已确认经历（grounded_evidence 合并后的行）
//   待验证（灰线、标「待验证」）：评估理由（没有出处）、定制时档案里找不到证据的追问、核验级别为「未核验」的线索本身
// 没有分数不画环，没有证据不画线；数量文案和画出来的线从同一份数组算，不会对不上。

import { type Doc, type Job, LEAD_VERIFICATION, LEAD_VERIFICATION_HINT } from "@/lib/core";

import { groundedResumeOf, mergeGroundedRows } from "./LeadPanels";

export type EvidenceItem = { key: string; kind: "sourced" | "pending"; title: string; detail?: string };
export type JobEvidence = { sourced: EvidenceItem[]; pending: EvidenceItem[]; moreSourced: number; morePending: number };

/** 每边最多画几条线；多出来的不画，另起一句说明。 */
export const EVIDENCE_PER_SIDE = 4;

type GroundedRows = Parameters<typeof mergeGroundedRows>[0];

export function jobEvidence(job: Job, docs: Doc[]): JobEvidence {
  const grounded = groundedResumeOf(docs);
  const sourcedAll: EvidenceItem[] = mergeGroundedRows((grounded?.grounded_evidence ?? []) as GroundedRows)
    .filter((row) => row.sources.length > 0)
    .map((row, i) => ({ key: `g${i}`, kind: "sourced", title: row.requirements.join("；"), detail: `出处：${row.sources.join("、")}` }));

  const pendingAll: EvidenceItem[] = [];
  (job.reasons ?? []).map((r) => r.trim()).filter(Boolean).forEach((reason, i) => {
    pendingAll.push({ key: `r${i}`, kind: "pending", title: reason, detail: "评估判断，没有出处" });
  });
  (grounded?.pending_asks ?? []).forEach((ask, i) => {
    if (ask.question?.trim()) pendingAll.push({ key: `a${i}`, kind: "pending", title: ask.question.trim(), detail: ask.why?.trim() || "档案里没找到对应经历" });
  });
  if (job.verification === "unverified") {
    pendingAll.push({
      key: "lead", kind: "pending", title: "线索本身",
      detail: `核验级别「${LEAD_VERIFICATION.unverified}」：${job.demo ? "演示种子，不是真实招聘帖" : LEAD_VERIFICATION_HINT.unverified}`,
    });
  }

  return {
    sourced: sourcedAll.slice(0, EVIDENCE_PER_SIDE),
    pending: pendingAll.slice(0, EVIDENCE_PER_SIDE),
    moreSourced: Math.max(0, sourcedAll.length - EVIDENCE_PER_SIDE),
    morePending: Math.max(0, pendingAll.length - EVIDENCE_PER_SIDE),
  };
}

/** 分数是不是演示 mock 模型给的：评估报告带 mock 横幅，或评估理由自己标了 mock。 */
export function isMockJudgement(job: Job, docs: Doc[]): boolean {
  const evaluation = docs.find((d) => d.kind === "evaluation");
  return Boolean(evaluation?.body?.includes("演示 mock")) || (job.reasons ?? []).some((r) => /mock/i.test(r));
}

const R = 52;
const C = 2 * Math.PI * R;

function ScoreRing({ score, caption }: { score: number; caption: string }) {
  const value = Math.max(0, Math.min(100, Math.round(score)));
  const p = value / 100;
  const angle = (-90 + 360 * p) * (Math.PI / 180);
  return (
    <div className="jb-ring">
      <svg viewBox="0 0 120 120" className="jb-ring-svg" role="img" aria-label={`匹配分 ${value} / 100，${caption}`}>
        <circle cx="60" cy="60" r={R} className="jb-ring-track" />
        <circle cx="60" cy="60" r={R} className="jb-ring-arc" transform="rotate(-90 60 60)"
          strokeDasharray={C.toFixed(3)} strokeDashoffset={(C * (1 - p)).toFixed(3)} data-testid="job-score-arc" />
        <circle cx={(60 + R * Math.cos(angle)).toFixed(2)} cy={(60 + R * Math.sin(angle)).toFixed(2)} r="4.5" className="jb-ring-dot" data-testid="job-score-dot" />
      </svg>
      <div className="jb-ring-center" aria-hidden="true">
        <span className="jb-hero-num">{value}</span>
        <span className="jb-ring-unit">匹配分 / 100</span>
      </div>
    </div>
  );
}

function EvidenceSide({ items, more, kind, label }: { items: EvidenceItem[]; more: number; kind: "sourced" | "pending"; label: string }) {
  if (!items.length) return null;
  return (
    <div className="jb-sig-side" data-side={kind}>
      <ul className="jb-sig-list" aria-label={label}>
        {items.map((item) => (
          <li key={item.key} className="jb-sig-item" data-kind={item.kind} data-testid="job-evidence-item">
            <div className="jb-sig-text">
              <span className="jb-sig-title">
                {item.title}
                {item.kind === "pending" && <span className="jb-sig-tag">待验证</span>}
              </span>
              {item.detail && <span className="jb-sig-detail">{item.detail}</span>}
            </div>
            <span className="jb-sig-line" aria-hidden="true" data-testid="job-evidence-line" />
          </li>
        ))}
      </ul>
      {more > 0 && <p className="jb-sig-more">另有 {more} 条{kind === "sourced" ? "有出处的要点见下方「带证据定制简历」" : "待验证的见下方「匹配评估」"}</p>}
    </div>
  );
}

/** 焦点卡顶部：分数圆环居中，左边有出处、右边待验证。没有分数也没有证据时什么都不画。 */
export function JobEvidenceSignature({ job, docs }: { job: Job; docs: Doc[] }) {
  const ev = jobEvidence(job, docs);
  const hasScore = typeof job.score === "number" && Number.isFinite(job.score);
  const hasEvidence = ev.sourced.length + ev.pending.length > 0;
  if (!hasScore && !hasEvidence) return null;
  const caption = `${isMockJudgement(job, docs) ? "mock 判断" : "模型判断"} · 不是录用概率`;
  return (
    <div className="jb-sig" data-testid="job-evidence-card" data-lines={hasEvidence ? "" : undefined}>
      <div className="jb-sig-center">
        {hasScore ? (
          <>
            <ScoreRing score={job.score!} caption={caption} />
            <p className="jb-sig-caption">{caption}</p>
          </>
        ) : <p className="jb-sig-caption">还没有匹配分</p>}
        {hasEvidence && (
          <p className="jb-sig-counts" data-testid="job-evidence-counts">
            <span className="jb-sig-count" data-kind="sourced">{ev.sourced.length} 条有出处</span>
            <span className="jb-sig-count" data-kind="pending">{ev.pending.length} 条待验证</span>
          </p>
        )}
      </div>
      <EvidenceSide items={ev.sourced} more={ev.moreSourced} kind="sourced" label="有出处的证据" />
      <EvidenceSide items={ev.pending} more={ev.morePending} kind="pending" label="待验证的判断" />
    </div>
  );
}
