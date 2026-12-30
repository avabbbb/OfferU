"use client";

import { useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowRight, BookmarkCheck, ShieldCheck, Sparkles, X } from "lucide-react";
import { isLocalLlm } from "@offeru/core";

import { Button, Pill, type Tone } from "@/components/ui";
import type { InstantTriageView } from "@/lib/api";
import { refreshAll, write } from "@/lib/core";

/** 判断 /api/config/ 返回值里是否存在当前可实际调用的模型配置（含本机免 Key 的 Ollama / loopback 服务）。 */
export function hasUsableLlmConfig(cfg: unknown): boolean {
  if (!cfg || typeof cfg !== "object") return false;
  const c = cfg as Record<string, unknown>;
  const disabled = new Set(
    Array.isArray(c.disabled_llm_providers)
      ? c.disabled_llm_providers.map((item) => String(item).trim().toLowerCase())
      : [],
  );
  const configs = Array.isArray(c.llm_api_configs) ? (c.llm_api_configs as Array<Record<string, unknown>>) : [];
  const activeId = typeof c.active_llm_config_id === "string" ? c.active_llm_config_id.trim() : "";
  const active =
    (activeId ? configs.find((item) => item && String(item.id || "") === activeId) : undefined)
    ?? configs.find((item) => item && item.is_active)
    ?? (configs.length === 1 ? configs[0] : undefined);

  if (active && typeof active === "object") {
    const providerId = String(active.provider_id || active.service_name || "custom").trim().toLowerCase();
    if (disabled.has(providerId)) return false;
    const baseUrl = String(active.base_url || "").trim();
    const model = String(active.model || c.llm_model || "").trim();
    const apiKey = String(active.api_key || "").trim();
    if (!baseUrl || !model) return false;
    return Boolean(apiKey) || isLocalLlm(baseUrl);
  }

  const legacyBase = String(c.active_llm_base_url || "").trim();
  const legacyKey = String(c.active_llm_api_key || "").trim();
  const legacyModel = String(c.llm_model || "").trim();
  const legacyProvider = String(c.llm_provider || "").trim().toLowerCase();
  if (legacyProvider && disabled.has(legacyProvider)) return false;
  if (legacyBase && legacyModel && (legacyKey || isLocalLlm(legacyBase))) return true;
  if (legacyProvider === "ollama" && legacyModel) return true;
  if (legacyProvider) {
    const keyField = `${legacyProvider}_api_key`;
    if (String(c[keyField] || "").trim() && legacyModel) return true;
  }
  return false;
}

const BUCKET_TONE: Record<InstantTriageView["bucket"], Tone> = {
  focus_today: "green",
  worth_eval: "blue",
  uncertain: "yellow",
  low_priority: "red",
};

interface SaveJobResult {
  record?: { id?: number };
  existed?: boolean;
}

export function InstantTriageCard({
  result,
  rawText,
  llmConfigured,
  showEnterToday = false,
  onSaveStart,
  onSaveEnd,
  onSaved,
  onEnterToday,
  onDeepAnalyze,
  onClose,
}: {
  result: InstantTriageView;
  rawText: string;
  llmConfigured: boolean;
  showEnterToday?: boolean;
  onSaveStart?: () => number | void;
  onSaveEnd?: (session?: number) => void;
  onSaved?: (jobId: number, session?: number) => void;
  onEnterToday?: () => void;
  onDeepAnalyze?: () => void;
  onClose?: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [savedJobId, setSavedJobId] = useState<number | null>(result.saved_job_id ?? null);
  const [saveError, setSaveError] = useState("");

  const existingJobId = result.duplicate_job_id ?? null;
  const linkedJobId = savedJobId ?? existingJobId;
  const summaryText = result.matched_signals.length
    ? result.matched_signals.slice(0, 3).join(" · ")
    : result.role_delta_preview.evidence_gap;

  const saveJob = async () => {
    if (saving || linkedJobId) return;
    setSaving(true);
    setSaveError("");
    const rawSession = onSaveStart?.();
    const session = typeof rawSession === "number" ? rawSession : undefined;
    try {
      const saved = await write<SaveJobResult>("save", {
        type: "job",
        data: {
          company: result.company,
          title: result.title,
          city: result.city === "城市待确认" ? "" : result.city,
          status: "saved",
          url: result.url || "",
          jd: rawText,
          score: result.triage_score,
          reasons: result.matched_signals.slice(0, 3),
          tags: result.extracted_skills.slice(0, 4),
          auto_tags: ["0-Token初筛", ...result.extracted_skills.slice(0, 2)],
        },
      });
      const id = saved?.record?.id;
      if (typeof id === "number") {
        setSavedJobId(id);
        onSaved?.(id, session);
      }
      await refreshAll();
    } catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : "没能存下这个岗位，请稍后再试。");
    } finally {
      setSaving(false);
      onSaveEnd?.(session);
    }
  };

  return (
    <section
      className="ou-triage-card"
      data-testid="instant-triage-card"
      aria-label="0-Token 初筛结果"
    >
      <div className="ou-triage-head">
        <div className="ou-triage-title-block">
          <div className="ou-triage-pills">
            <Pill tone={BUCKET_TONE[result.bucket]}>{result.bucket_label}</Pill>
            <Pill tone="gray">0 Token · {result.elapsed_ms}ms</Pill>
            {result.is_official_source ? (
              <Pill tone="green">
                <span className="ou-triage-inline-ic"><ShieldCheck size={12} aria-hidden />官方直投</span>
              </Pill>
            ) : result.url ? (
              <Pill tone="orange">非官方域名</Pill>
            ) : null}
          </div>
          <h2 className="ou-triage-title">
            {result.company} · {result.title}
          </h2>
          {result.city && result.city !== "城市待确认" && (
            <p className="ou-triage-city">{result.city}</p>
          )}
        </div>
        <div className="ou-triage-score-wrap" aria-label={`匹配度 ${result.triage_score} 分`}>
          <strong className="ou-triage-score">{result.triage_score}</strong>
          <span className="ou-triage-score-unit">分</span>
        </div>
        {onClose && (
          <button
            type="button"
            className="ou-icon-button ou-triage-close"
            onClick={onClose}
            aria-label="收起初筛结果"
          >
            <X size={15} aria-hidden />
          </button>
        )}
      </div>

      <p className="ou-triage-summary">{summaryText}</p>

      {result.extracted_skills.length > 0 && (
        <ul className="ou-triage-skills" aria-label="识别技能">
          {result.extracted_skills.slice(0, 6).map((skill) => (
            <li key={skill}><Pill tone="gray">{skill}</Pill></li>
          ))}
        </ul>
      )}

      {result.risk_flags.length > 0 && (
        <ul className="ou-triage-risks" aria-label="风险提示">
          {result.risk_flags.map((flag) => (
            <li key={flag} className="ou-triage-risk-item">
              <AlertTriangle size={14} aria-hidden />
              <span>{flag}</span>
            </li>
          ))}
        </ul>
      )}

      {saveError && (
        <p className="ou-field-error" role="alert">{saveError}</p>
      )}

      <div className="ou-triage-actions">
        {linkedJobId ? (
          <div className="ou-triage-saved">
            <span className="ou-triage-saved-label">
              <BookmarkCheck size={15} aria-hidden />
              {savedJobId ? "已存为岗位" : `已在岗位库 #${linkedJobId}`}
            </span>
            <Link className="ou-button ou-button-primary ou-button-sm no-underline" href={`/jobs/${linkedJobId}`}>
              查看岗位 <ArrowRight size={14} aria-hidden />
            </Link>
            {showEnterToday && onEnterToday && (
              <Button variant="ghost" size="sm" onClick={onEnterToday}>
                进入工作台
              </Button>
            )}
          </div>
        ) : (
          <Button variant="primary" size="sm" disabled={saving} onClick={() => void saveJob()}>
            {saving ? "正在保存…" : "存为岗位"}
          </Button>
        )}

        {llmConfigured ? (
          onDeepAnalyze && (
            <Button variant="secondary" size="sm" onClick={onDeepAnalyze}>
              <Sparkles size={14} aria-hidden />
              让 Agent 深度分析
            </Button>
          )
        ) : (
          <Link
            className="ou-button ou-button-secondary ou-button-sm no-underline"
            href="/settings?section=models"
          >
            去配置 AI 模型，解锁深度改写
          </Link>
        )}
      </div>
    </section>
  );
}
