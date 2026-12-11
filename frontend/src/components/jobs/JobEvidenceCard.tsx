"use client";

// 岗位详情焦点卡「分数圆环 + 证据细线」（2026-12-11，按设计稿返工）。
// 构图：中间一张竖向圆角卡（方格纸底、粗墨描边）：「匹配评估」→ 大圆环 + 分数 → 「mock/模型判断 · 不是录用概率」→ 两个数量胶囊 → 主操作。
// 证据挂在卡外两侧，每条一根水平细线 + 空心小圆点连到卡边：左边有出处（深色），右边待验证（灰色）；
// 待验证不满 3 条时，多出来的有出处条目补到右边（仍是深色）。每侧最多 3 条，多出的另起一行「另有 N 条…」。
// 数据只来自岗位已有的评估结果，不编造：
//   有出处：带证据定制简历里每条要点 ← 已确认经历（grounded_evidence 合并后的行）
//   待验证：评估理由（没有出处）、定制时档案里找不到证据的追问、核验级别为「未核验」的线索本身
// 没有分数不画环，没有证据不画线。
// 数量胶囊显示总数（和下方「带证据定制简历」「匹配评估」的条数一致）；线每侧最多画 3 条，
// 胶囊总数 − 画出来的条数 = 「另有 N 条…」里的 N，同一份数组算，不会对不上。
// 中间竖卡顶部挂一组 OfferU 线圈环（复用 ou-spiral-rings），整屏只出现这一组。

import type { ReactNode } from "react";

import { type Doc, type Job, LEAD_VERIFICATION, LEAD_VERIFICATION_HINT } from "@/lib/core";

import { groundedResumeOf, mergeGroundedRows } from "./LeadPanels";

export type EvidenceItem = {
  key: string;
  kind: "sourced" | "pending";
  /** 完整原文（title 属性和读屏文字用） */
  title: string;
  /** 卡边上显示的短标题（shortEvidenceTitle） */
  short: string;
  /** 第一行：「出处：…」或一句原话 */
  source?: string;
  /** 第二行：一句细节 */
  note?: string;
};
export type JobEvidence = {
  left: EvidenceItem[];
  right: EvidenceItem[];
  /** 画出来的有出处 / 待验证条目 */
  sourced: EvidenceItem[];
  pending: EvidenceItem[];
  /** 有出处 / 待验证的总条数（数量胶囊显示这两个数） */
  sourcedTotal: number;
  pendingTotal: number;
  moreSourced: number;
  morePending: number;
};

/** 每边最多画几条线；多出来的不画，另起一行说明。 */
export const EVIDENCE_PER_SIDE = 3;
/** 短标题最长多少个汉字宽（英文、数字、空格算半个）。 */
export const SHORT_TITLE_MAX = 12;

// ── 短标题：确定性的纯函数 ──────────────────────────────────────────────

const CJK = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f]/;
/** 显示宽度：汉字和全角符号算 1，其余算 0.5。 */
export function evidenceTextWidth(text: string): number {
  let w = 0;
  for (const ch of text) w += CJK.test(ch) ? 1 : 0.5;
  return w;
}

const NOTE = /\s*[（(][^（）()]*(?:mock|判断|推断)[^（）()]*[）)]\s*/gi;
const PREFIXES = ["熟练掌握", "具备", "熟悉", "了解", "掌握", "参与", "负责", "能够", "有"];
const VERB_PAIR = /^[\u4e00-\u9fff]{2}并[\u4e00-\u9fff]{2}\s*/; // 设计并维护、搭建并优化……
const SUFFIXES = ["的能力", "的经验", "能力", "经验"];

/** 在括号外、按「；，、/和与」切开；英文之间的「/」（SQL / Excel）和「参与」里的「与」不切。 */
function splitTopLevel(text: string): string[] {
  const chars = Array.from(text);
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  const neighbour = (i: number, step: number) => {
    for (let j = i + step; j >= 0 && j < chars.length; j += step) if (chars[j].trim()) return chars[j];
    return "";
  };
  chars.forEach((ch, i) => {
    if (ch === "（" || ch === "(") depth++;
    if (ch === "）" || ch === ")") depth = Math.max(0, depth - 1);
    let cut = false;
    if (depth === 0) {
      if ("；;，,、".includes(ch)) cut = true;
      else if (ch === "/") cut = CJK.test(neighbour(i, -1)) || CJK.test(neighbour(i, 1));
      else if (ch === "和" || ch === "与") cut = chars[i - 1] !== "参" && cur.trim() !== "" && i < chars.length - 1;
    }
    if (cut) { parts.push(cur); cur = ""; } else cur += ch;
  });
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

function cleanSegment(segment: string): string {
  const original = segment.trim();
  let s = original;
  let qualifier = "";
  const m = /^(.*?)\s*[（(]([^（）()]+)[）)]$/.exec(s);
  if (m && m[1].trim()) { s = m[1].trim(); qualifier = m[2].trim().replace(/\s*\/\s*/g, " / "); }
  for (let changed = true; changed;) {
    changed = false;
    const p = PREFIXES.find((x) => s.startsWith(x) && Array.from(s).length > Array.from(x).length + 1);
    if (p) { s = s.slice(p.length).trim(); changed = true; continue; }
    const v = VERB_PAIR.exec(s);
    if (v && s.length > v[0].length + 1) { s = s.slice(v[0].length).trim(); changed = true; }
  }
  const suf = SUFFIXES.find((x) => s.endsWith(x) && s.length > x.length + 1);
  if (suf) s = s.slice(0, -suf.length).trim();
  // 削到只剩「经验 / 能力」或空了，就保留原话
  if (!s || SUFFIXES.includes(s)) return original;
  return qualifier ? `${qualifier} ${s}` : s;
}

function truncateToWidth(text: string, max: number): string {
  if (evidenceTextWidth(text) <= max) return text;
  let out = "";
  for (const ch of text) {
    if (evidenceTextWidth(out + ch) > max - 1) break;
    out += ch;
  }
  return out.trimEnd() + "…";
}

/**
 * 把一句长要求缩成卡边上的短标题：去掉 mock/判断注释、开头的「有/具备/熟悉/了解/掌握…」、结尾的「经验/能力」，
 * 按「；，、/和与」切开取前两段用「 · 」连；超过 max 个汉字宽就只取第一段、再去「的」，还超就截断加「…」。
 */
export function shortEvidenceTitle(text: string, max = SHORT_TITLE_MAX): string {
  const raw = (text ?? "").replace(NOTE, "").trim();
  if (!raw) return "";
  const segments = splitTopLevel(raw).map(cleanSegment).filter(Boolean);
  if (!segments.length) return truncateToWidth(raw, max);
  let out = segments.slice(0, 2).join(" · ");
  if (evidenceTextWidth(out) > max) out = segments[0];
  if (evidenceTextWidth(out) > max) out = out.replace(/的/g, "");
  return truncateToWidth(out, max);
}

// ── 数据 ─────────────────────────────────────────────────────────────

type GroundedRows = Parameters<typeof mergeGroundedRows>[0];

/** 分数是不是演示 mock 模型给的：评估报告带 mock 横幅，或评估理由自己标了 mock。 */
export function isMockJudgement(job: Job, docs: Doc[]): boolean {
  const evaluation = docs.find((d) => d.kind === "evaluation");
  return Boolean(evaluation?.body?.includes("演示 mock")) || (job.reasons ?? []).some((r) => /mock/i.test(r));
}

export function jobEvidence(job: Job, docs: Doc[]): JobEvidence {
  const grounded = groundedResumeOf(docs);
  const judge = isMockJudgement(job, docs) ? "mock 判断" : "模型判断";
  const sourcedAll: EvidenceItem[] = mergeGroundedRows((grounded?.grounded_evidence ?? []) as GroundedRows)
    .filter((row) => row.sources.length > 0)
    .map((row, i) => {
      const title = row.requirements.join("；");
      return { key: `g${i}`, kind: "sourced", title, short: shortEvidenceTitle(title), source: `出处：${row.sources.join("、")}`, note: row.bullet };
    });

  const pendingAll: EvidenceItem[] = [];
  (job.reasons ?? []).map((r) => r.trim()).filter(Boolean).forEach((reason, i) => {
    const plain = reason.replace(NOTE, "").trim() || reason;
    pendingAll.push({ key: `r${i}`, kind: "pending", title: plain, short: shortEvidenceTitle(reason), source: plain, note: `${judge}，没有出处` });
  });
  (grounded?.pending_asks ?? []).forEach((ask, i) => {
    const q = ask.question?.trim();
    if (q) pendingAll.push({ key: `a${i}`, kind: "pending", title: q, short: shortEvidenceTitle(q), source: q, note: ask.why?.trim() || "档案里没找到对应经历" });
  });
  const lead: EvidenceItem | null = job.verification === "unverified"
    ? {
      key: "lead", kind: "pending", title: "线索本身", short: "线索本身",
      source: job.demo ? "演示种子，不是真实招聘帖" : LEAD_VERIFICATION_HINT.unverified,
      note: `核验级别一律记「${LEAD_VERIFICATION.unverified}」`,
    }
    : null;

  const cap = EVIDENCE_PER_SIDE;
  // 待验证：线索本身总留一个位置（它关系到这条线索能不能信）
  const pendingDrawn = lead
    ? [...pendingAll.slice(0, cap - 1), lead]
    : pendingAll.slice(0, cap);
  const pendingTotal = pendingAll.length + (lead ? 1 : 0);
  const left = sourcedAll.slice(0, cap);
  const room = Math.max(0, cap - pendingDrawn.length);
  const rightSourced = sourcedAll.slice(cap, cap + room);
  const sourced = [...left, ...rightSourced];

  return {
    left,
    right: [...rightSourced, ...pendingDrawn],
    sourced,
    pending: pendingDrawn,
    sourcedTotal: sourcedAll.length,
    pendingTotal,
    moreSourced: sourcedAll.length - sourced.length,
    morePending: pendingTotal - pendingDrawn.length,
  };
}

/** 焦点卡是否换成「分数圆环 + 证据细线」构图：有分数或有证据。 */
export function hasEvidenceSignature(job: Job, docs: Doc[]): boolean {
  const ev = jobEvidence(job, docs);
  return (typeof job.score === "number" && Number.isFinite(job.score)) || ev.sourced.length + ev.pending.length > 0;
}

// ── 视图 ─────────────────────────────────────────────────────────────

const R = 84;
const C = 2 * Math.PI * R;
const VB = 196;
const MID = VB / 2;

function ScoreRing({ score, caption }: { score: number; caption: string }) {
  const value = Math.max(0, Math.min(100, Math.round(score)));
  const p = value / 100;
  const angle = (-90 + 360 * p) * (Math.PI / 180);
  return (
    <div className="jb-ring">
      <svg viewBox={`0 0 ${VB} ${VB}`} className="jb-ring-svg" role="img" aria-label={`匹配分 ${value} / 100，${caption}`}>
        <circle cx={MID} cy={MID} r={R} className="jb-ring-track" />
        <circle cx={MID} cy={MID} r={R} className="jb-ring-arc" transform={`rotate(-90 ${MID} ${MID})`}
          strokeDasharray={C.toFixed(3)} strokeDashoffset={(C * (1 - p)).toFixed(3)} data-testid="job-score-arc" />
        <circle cx={(MID + R * Math.cos(angle)).toFixed(2)} cy={(MID + R * Math.sin(angle)).toFixed(2)} r="6" className="jb-ring-dot" data-testid="job-score-dot" />
      </svg>
      <div className="jb-ring-center" aria-hidden="true">
        <span className="jb-hero-num">{value}</span>
        <span className="jb-ring-unit">匹配分 / 100</span>
      </div>
    </div>
  );
}

function EvidenceItemView({ item }: { item: EvidenceItem }) {
  return (
    <li className="jb-sig-item" data-kind={item.kind} data-testid="job-evidence-item">
      <div className="jb-sig-text">
        <span className="jb-sig-title" title={item.title} aria-hidden="true">{item.short}</span>
        <span className="sr-only">{item.kind === "pending" ? "待验证：" : "有出处："}{item.title}</span>
        {item.source && <span className="jb-sig-source" title={item.source}>{item.source}</span>}
        {item.note && <span className="jb-sig-note" title={item.note}>{item.note}</span>}
      </div>
      <span className="jb-sig-line" aria-hidden="true" data-testid="job-evidence-line" />
    </li>
  );
}

function EvidenceSide({ side, items, more, moreText, label }: { side: "left" | "right"; items: EvidenceItem[]; more: number; moreText: string; label: string }) {
  if (!items.length && !more) return <div className="jb-sig-side" data-side={side} aria-hidden="true" />;
  return (
    <div className="jb-sig-side" data-side={side}>
      <ul className="jb-sig-list" aria-label={label}>
        {items.map((item) => <EvidenceItemView key={item.key} item={item} />)}
      </ul>
      {more > 0 && <p className="jb-sig-more" data-testid="job-evidence-more">另有 {more} 条{moreText}</p>}
    </div>
  );
}

/**
 * 焦点卡：中间竖卡（顶部线圈环 + 分数圆环 + 数量胶囊 + 主操作），左右两侧证据细线。没有分数也没有证据时什么都不画。
 * action：页面现有逻辑给出的唯一主操作（按钮节点），放在卡里最下方。
 */
export function JobEvidenceSignature({ job, docs, action }: { job: Job; docs: Doc[]; action?: ReactNode }) {
  const ev = jobEvidence(job, docs);
  const hasScore = typeof job.score === "number" && Number.isFinite(job.score);
  const hasEvidence = ev.sourced.length + ev.pending.length > 0;
  if (!hasScore && !hasEvidence) return null;
  const caption = `${isMockJudgement(job, docs) ? "mock 判断" : "模型判断"} · 不是录用概率`;
  const rightSourced = ev.right.some((i) => i.kind === "sourced");
  return (
    <div className="jb-sig" data-testid="job-evidence-card" data-lines={hasEvidence ? "" : undefined}>
      <EvidenceSide side="left" items={ev.left} more={ev.moreSourced} label="有出处的证据"
        moreText="有出处的要点见下方「带证据定制简历」" />
      <div className="jb-sig-card ou-spiral-card">
        <div className="ou-spiral-rings" aria-hidden="true">
          <span className="ou-spiral-ring" />
          <span className="ou-spiral-ring" />
          <span className="ou-spiral-ring" />
          <span className="ou-spiral-ring" />
        </div>
        <p className="jb-sig-label">匹配评估</p>
        {hasScore ? <ScoreRing score={job.score!} caption={caption} /> : <p className="jb-sig-caption">还没有匹配分</p>}
        {hasScore && <p className="jb-sig-caption">{caption}</p>}
        {hasEvidence && (
          <p className="jb-sig-counts" data-testid="job-evidence-counts">
            <span className="jb-sig-count" data-kind="sourced">{ev.sourcedTotal} 条有出处</span>
            <span className="jb-sig-count" data-kind="pending">{ev.pendingTotal} 条待验证</span>
          </p>
        )}
        {action && <div className="jb-sig-action">{action}</div>}
      </div>
      <EvidenceSide side="right" items={ev.right} more={ev.morePending}
        label={rightSourced ? "有出处的证据和待验证的判断" : "待验证的判断"}
        moreText="待验证的见下方「匹配评估」" />
    </div>
  );
}
