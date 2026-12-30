"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import useSWR from "swr";
import { ExternalLink, RefreshCw, Target } from "lucide-react";

import { ExternalUrlLink } from "@/components/ExternalUrlLink";
import { Button, Drawer, Pill, Textarea } from "@/components/ui";
import { careerOsApi, type RoleIntelligenceSpecView } from "@/lib/api";
import { refreshAll, type Doc, type Job } from "@/lib/core";

function safeHttpUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

/** Partition research docs: Role Intelligence docs vs plain company research (zero double-render). */
export function splitResearchDocs(docs: Doc[]): { riDocs: Doc[]; companyResearch: Doc[] } {
  const riDocs: Doc[] = [];
  const companyResearch: Doc[] = [];
  for (const doc of docs) {
    if (doc.kind !== "research") continue;
    if (doc.role_intelligence) riDocs.push(doc);
    else companyResearch.push(doc);
  }
  return { riDocs, companyResearch };
}

function seniorModeLabel(mode: string | undefined): string {
  if (mode === "grounded") return "已接入 +1/+2 完整 JD 实证";
  if (mode === "snippet_only") return "仅有高阶搜索摘要 · 推断";
  return "无实证样本 · 行业常规推断";
}

function peerModeLabel(mode: string | undefined): string {
  if (mode === "grounded") return "已接入同级完整 JD 实证";
  if (mode === "snippet_only") return "仅有同级搜索摘要";
  return "仅基于目标 JD 原文";
}

export function RoleIntelligencePanel({ job, docs, onChanged }: { job: Job; docs: Doc[]; onChanged?: () => void }) {
  const sorted = useMemo(() => [...docs].sort((a, b) => b.id - a.id), [docs]);
  const latest = sorted[0];
  const spec = latest?.role_intelligence as RoleIntelligenceSpecView | undefined;
  const { data: autonomy, error: autonomyError } = useSWR("autonomy-status", () => careerOsApi.autonomy(), {
    revalidateOnFocus: false,
    revalidateOnMount: true,
    dedupingInterval: 0,
    shouldRetryOnError: false,
  });
  const checkingExecutor = autonomy === undefined && !autonomyError;
  const executorReady = Boolean(autonomy?.active_executor);
  const modelMissing = !checkingExecutor && !executorReady;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pasteOpen, setPasteOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [draft2, setDraft2] = useState("");

  const drafts = [draft.trim(), draft2.trim()].filter(Boolean);
  const draftError = drafts.some((d) => d.length < 40)
    ? "每条高阶同行 JD 至少粘贴 40 字完整岗位描述"
    : drafts.some((d) => d.length > 12000)
      ? "单条 JD 不超过 12000 字"
      : "";
  const canSubmitPaste = executorReady && !busy && drafts.length > 0 && drafts.length <= 2 && !draftError;
  const reasons = spec?.sample_quality?.confidence_reasons ?? [];
  const seniorMode = spec?.senior_benchmark_mode;
  const peerMode = spec?.peer_benchmark_mode;
  const seniorRows = spec?.senior_benchmark ?? [];
  const seniorInferred = seniorMode === "inferred_without_samples" || seniorRows.some((row) => row.inferred_without_samples);

  const run = async (extraSamples?: string[]) => {
    if (!executorReady || busy) return;
    setBusy(true);
    setError("");
    try {
      await careerOsApi.roleIntelligence(job.id, extraSamples?.length ? { extra_samples: extraSamples } : undefined);
      if (extraSamples?.length) {
        setPasteOpen(false);
        setDraft("");
        setDraft2("");
      }
      await refreshAll();
      onChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "生成岗位三维标尺失败，请稍后重试");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3" data-testid="role-intel-panel">
      {spec ? (
        <div className="ou-canvas-well space-y-2.5 p-3">
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <Pill tone={spec.confidence === "high" ? "green" : spec.confidence === "medium" ? "yellow" : "gray"}>
              置信度 {spec.confidence}
            </Pill>
            <Pill tone="gray">有效完整 JD {spec.sample_quality?.valid_full_jd_count ?? 0} 份</Pill>
            <Pill tone="gray">同级 {spec.sample_quality?.peer_count ?? 0}</Pill>
            <Pill tone="yellow">+1 {spec.sample_quality?.plus1_count ?? 0}</Pill>
            <Pill tone="orange">+2 {spec.sample_quality?.plus2_count ?? 0}</Pill>
            {(spec.sample_quality?.snippet_only_count ?? 0) > 0 && (
              <Pill tone="gray">摘要 {spec.sample_quality?.snippet_only_count} 份</Pill>
            )}
            {(spec.sample_quality?.excluded_sample_count ?? 0) > 0 && (
              <Pill tone="gray">剔除 {spec.sample_quality?.excluded_sample_count} 份</Pill>
            )}
          </div>
          {(seniorMode === "inferred_without_samples" || seniorInferred) && (
            <div role="note" className="ou-canvas-well space-y-1 p-2 text-xs" data-testid="role-intel-inferred-banner">
              <span className="ou-nb-tape ou-nb-tape-coral">无实证高阶样本 · 行业常规推断</span>
              <p className="text-[var(--ou-text-secondary)]">
                本次没有拿到 +1/+2 完整 JD 或搜索摘要，高阶基准仅作行业常规参考，不代表真实高阶岗位要求。可在下方粘贴 1–2 条高阶同行 JD 补充实证对照。
              </p>
            </div>
          )}
          {seniorMode === "snippet_only" && (
            <div role="note" className="ou-canvas-well space-y-1 p-2 text-xs" data-testid="role-intel-snippet-banner">
              <span className="ou-nb-tape ou-nb-tape-butter">仅有高阶搜索摘要 · 无完整高阶 JD 原文</span>
              <p className="text-[var(--ou-text-secondary)]">高阶参考仅来自搜索摘要，属于摘要推断，建议补充完整 JD 原文。</p>
            </div>
          )}
          <p className="text-xs text-[var(--ou-text-tertiary)]">
            对标口径：同级 {peerModeLabel(peerMode)} · 高阶 {seniorModeLabel(seniorMode)}
          </p>
          {reasons.length > 0 && (
            <ul className="jb-list text-xs text-[var(--ou-text-secondary)]">
              {reasons.slice(0, 3).map((reason, index) => <li key={index}>{reason}</li>)}
            </ul>
          )}

          {spec.common_ground.length > 0 && (
            <div className="space-y-1">
              <span className="ou-nb-tape ou-nb-tape-sky">Common Ground · 同级共性</span>
              {spec.common_ground.slice(0, 5).map((item, index) => (
                <div key={index} className="text-xs leading-relaxed">
                  <strong className="text-[var(--ou-text-primary)]">{item.skill}</strong>
                  <span className="text-[var(--ou-text-secondary)]">：{item.evidence_note}</span>
                </div>
              ))}
            </div>
          )}

          {spec.role_delta.length > 0 && (
            <div className="space-y-1">
              <span className="ou-nb-tape ou-nb-tape-lavender">Role Delta · 差异化信号（推断）</span>
              {spec.role_delta.slice(0, 5).map((item, index) => (
                <div key={index} className="text-xs leading-relaxed">
                  <strong className="text-[var(--ou-text-primary)]">{item.skill}</strong>
                  <span className="text-[var(--ou-text-secondary)]">：{item.why_differentiating}</span>
                </div>
              ))}
            </div>
          )}

          {seniorRows.length > 0 && (
            <div className="space-y-1">
              <span className={`ou-nb-tape ${seniorMode === "grounded" ? "ou-nb-tape-butter" : "ou-nb-tape-coral"}`}>
                Senior Benchmark · {seniorMode === "grounded" ? "+1 / +2 实证专业表达" : "无实证高阶样本 · 行业常规推断"}
              </span>
              {seniorRows.slice(0, 6).map((item, index) => (
                <div key={index} className="text-xs leading-relaxed">
                  <p className="font-semibold text-[var(--ou-text-primary)]">
                    {item.level} · {item.capability}
                    {item.inferred_without_samples ? <span className="ou-tag ml-1">推断</span> : null}
                  </p>
                  <p className="text-[var(--ou-text-secondary)]">专业表达：{item.authentic_phrasing}</p>
                </div>
              ))}
            </div>
          )}

          {(spec.capability_matrix ?? []).length > 0 && (
            <div className="space-y-1.5">
              <span className="ou-nb-tape ou-nb-tape-mint">能力频次与原文引用矩阵</span>
              {(spec.capability_matrix ?? []).slice(0, 8).map((row, index) => (
                <div key={index} className="ou-canvas-well space-y-1 p-2 text-xs">
                  <p className="font-semibold text-[var(--ou-text-primary)]">
                    {row.capability}
                    <span className="ml-2 font-normal text-[var(--ou-text-tertiary)]">
                      同级 {row.peer_frequency} · 高阶 {row.senior_frequency}
                    </span>
                  </p>
                  {row.citations.map((cite, citeIndex) => {
                    const safeUrl = safeHttpUrl(cite.url);
                    const citeLabel = cite.is_target_jd ? "目标 JD 原文" : `样本 ${cite.sample_id} 原话`;
                    return (
                      <div key={citeIndex} className="space-y-0.5">
                        {safeUrl ? (
                          <ExternalUrlLink href={safeUrl} className="jb-text">
                            <ExternalLink size={12} aria-hidden="true" />
                            {citeLabel}
                          </ExternalUrlLink>
                        ) : (
                          <span className="text-[var(--ou-text-tertiary)]">{citeLabel}</span>
                        )}
                        <blockquote className="jb-paper m-0 p-1 text-[var(--ou-text-secondary)]">「{cite.quote}」</blockquote>
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          )}

          {spec.evidence_gaps.length > 0 && (
            <div className="space-y-1">
              <span className="ou-nb-tape ou-nb-tape-coral">Evidence Gap · 证据缺口追问</span>
              {spec.evidence_gaps.slice(0, 6).map((item, index) => (
                <div key={index} className="text-xs leading-relaxed">
                  <strong className="text-[var(--ou-text-primary)]">{item.requirement}</strong>
                  <span className="text-[var(--ou-text-secondary)]"> → {item.mining_question}</span>
                </div>
              ))}
            </div>
          )}
          {sorted.length > 1 && (
            <p className="text-xs text-[var(--ou-text-tertiary)]">共 {sorted.length} 份历史三维标尺，这里展示最新一份。</p>
          )}
        </div>
      ) : (
        <p className="text-xs text-[var(--ou-text-secondary)]" data-testid="role-intel-empty">
          还没有生成岗位三维标尺（同级 / +1 / +2 对标）。没有搜索 Key 也能先运行本地对照，再粘贴 1–2 个高阶同行 JD 补充实证对照。
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          disabled={busy || !executorReady}
          onClick={() => void run()}
          data-testid="role-intel-refresh"
        >
          <RefreshCw size={13} aria-hidden="true" />
          {busy ? "正在调研岗位标尺…" : spec ? "刷新三维标尺" : "生成三维标尺"}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => setPasteOpen(true)}
          data-testid="role-intel-paste-open"
        >
          <Target size={13} aria-hidden="true" />
          粘贴 1–2 个高阶同行 JD 补充对照
        </Button>
        {modelMissing && (
          <Link href="/settings?section=models" className="jb-text" data-testid="role-intel-model-cta">
            前往配置 AI 模型
          </Link>
        )}
      </div>
      {modelMissing && (
        <p className="text-xs text-[var(--ou-text-secondary)]">
          当前还没有可用的 AI 模型：先前往「设置 › 模型服务」配置，生成按钮已前置拦截，不会把请求发到 501 死路。
        </p>
      )}
      {error && (
        <p role="alert" className="jb-error" data-testid="role-intel-error">
          {error}
        </p>
      )}

      <Drawer open={pasteOpen} onOpenChange={setPasteOpen} title="粘贴 1–2 个高阶同行 JD 补充对照">
        <div className="space-y-3" data-testid="role-intel-paste-drawer">
          <p className="text-xs text-[var(--ou-text-secondary)]">
            无搜索 Key 或只想补充 1–2 个高阶同行 JD 时，把 +1 / +2 senior 岗位 JD 原文粘贴到这里。系统会做防注入审计并标注为「用户粘贴 JD」，只用于三维标尺与能力频次校验。
          </p>
          {modelMissing && (
            <div className="ou-canvas-well space-y-2 p-3 text-xs">
              <p>还没有配置 AI 模型，无法生成三维标尺。请先配置模型再提交；你粘贴的草稿会原样保留。</p>
              <Link href="/settings?section=models" className="jb-text" data-testid="role-intel-paste-model-cta">
                前往配置 AI 模型
              </Link>
            </div>
          )}
          <label className="ou-field-label" htmlFor={`ri-paste-1-${job.id}`}>
            第 1 条高阶 JD（必填，40–12000 字）
          </label>
          <Textarea
            id={`ri-paste-1-${job.id}`}
            rows={5}
            value={draft}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="粘贴高级 / 资深 / 专家级同行岗位的完整 JD 原文…"
            data-testid="role-intel-paste-textarea"
          />
          <label className="ou-field-label" htmlFor={`ri-paste-2-${job.id}`}>
            第 2 条高阶 JD（可选，40–12000 字）
          </label>
          <Textarea
            id={`ri-paste-2-${job.id}`}
            rows={4}
            value={draft2}
            disabled={busy}
            onChange={(event) => setDraft2(event.target.value)}
            placeholder="可选：再粘贴一条高阶同行 JD 做交叉对照…"
            data-testid="role-intel-paste-textarea-2"
          />
          {draftError && <p role="alert" className="jb-error">{draftError}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              size="sm"
              disabled={!canSubmitPaste}
              onClick={() => void run(drafts)}
              data-testid="role-intel-paste-submit"
            >
              {busy ? "正在生成实证标尺…" : "用粘贴 JD 生成三维标尺"}
            </Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => setPasteOpen(false)}>
              取消
            </Button>
          </div>
          {error && (
            <p role="alert" className="jb-error" data-testid="role-intel-paste-error">
              {error}
            </p>
          )}
        </div>
      </Drawer>
    </div>
  );
}
