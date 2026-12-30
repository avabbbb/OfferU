"use client";

import { useEffect, useMemo, useState } from "react";
import { Button, Drawer, Field, Input, Pill, Select, Switch, type Tone } from "@/components/ui";
import {
  acquisitionApi,
  type AcquisitionConfig,
  type AcquisitionConfigSource,
} from "@/lib/api";
import { safeClientErrorMessage } from "@/lib/safe-error";

type HireType = "intern" | "campus" | "experienced" | "any";

const HIRE_OPTIONS: Array<{ value: HireType; label: string }> = [
  { value: "any", label: "不限" },
  { value: "intern", label: "实习" },
  { value: "campus", label: "校招" },
  { value: "experienced", label: "社招" },
];

const PENDING_BADGE = "仅列表摘要 · 待真机校准";
const PENDING_BADGE_IDS = new Set(["zhilian", "liepin", "job51"]);
const PENDING_BADGE_PATTERN = /仅列表摘要|待真机校准|pending_verification|list_summary/i;
const KEYWORD_SPLIT = /[,，、;；|\n]+/;

function parseKeywords(input: string): string[] {
  return [...new Set(input.split(KEYWORD_SPLIT).map((item) => item.trim()).filter(Boolean))];
}

function sourceBadges(source: AcquisitionConfigSource): Array<{ text: string; tone: Tone }> {
  const raw = Array.isArray(source.badges)
    ? source.badges.filter((badge): badge is string => typeof badge === "string" && badge.trim().length > 0)
    : [];
  const pending = PENDING_BADGE_IDS.has(source.id)
    || /pending/i.test(String(source.verification_status ?? ""))
    || raw.some((badge) => PENDING_BADGE_PATTERN.test(badge));
  const badges: Array<{ text: string; tone: Tone }> = [];
  if (pending) badges.push({ text: PENDING_BADGE, tone: "yellow" });
  for (const badge of raw) {
    if (PENDING_BADGE_PATTERN.test(badge)) continue;
    badges.push({ text: badge, tone: "gray" });
  }
  if (source.id === "boss" && !pending && !badges.some((badge) => /验证|校准/.test(badge.text))) {
    badges.push({ text: "已验证", tone: "green" });
  }
  if (!source.ready) badges.push({ text: "当前未接入", tone: "gray" });
  return badges;
}

function loginConsentAgreed(config: AcquisitionConfig, source: AcquisitionConfigSource): boolean {
  return Boolean(config.consent?.agreed || source.consent_agreed);
}

function canSelectSource(config: AcquisitionConfig, source: AcquisitionConfigSource): boolean {
  if (!source.enabled || !source.ready) return false;
  if (source.requires_login && !loginConsentAgreed(config, source)) return false;
  return true;
}

function sourceBlockReason(config: AcquisitionConfig, source: AcquisitionConfigSource): string {
  if (!source.ready) return "当前环境未接入该来源";
  if (!source.enabled) return "未开启，可在设置 → 账号与来源中开启";
  if (source.requires_login && !loginConsentAgreed(config, source)) return "需先同意登录态采集条款并在设置中开启";
  return "";
}

function defaultSelectedIds(config: AcquisitionConfig): string[] {
  return config.sources
    .filter((source) => !source.requires_login && canSelectSource(config, source))
    .map((source) => source.id);
}

type AcquisitionLaunchDrawerProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onLaunched?: (message: string) => void;
};

export function AcquisitionLaunchDrawer({ open, onOpenChange, onLaunched }: AcquisitionLaunchDrawerProps) {
  const [config, setConfig] = useState<AcquisitionConfig | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [keywordsInput, setKeywordsInput] = useState("");
  const [location, setLocation] = useState("");
  const [hireType, setHireType] = useState<HireType>("any");
  const [maxResults, setMaxResults] = useState("30");
  const [selected, setSelected] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [fieldErrors, setFieldErrors] = useState<{ keywords?: string; maxResults?: string; sources?: string }>({});

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setLoadError("");
    setUnavailable(false);
    setSubmitError("");
    setFieldErrors({});
    setConfig(null);
    acquisitionApi.config()
      .then((next) => {
        if (cancelled) return;
        setConfig(next);
        setSelected(defaultSelectedIds(next));
      })
      .catch((cause) => {
        if (cancelled) return;
        const status = (cause as { status?: number } | null)?.status;
        if (status === 404 || status === 501) {
          setUnavailable(true);
          setLoadError("");
        } else {
          setLoadError(safeClientErrorMessage(cause, "批量采集配置加载失败"));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, reloadKey]);

  const publicSources = useMemo(
    () => (config?.sources ?? []).filter((source) => !source.requires_login),
    [config],
  );
  const loginSources = useMemo(
    () => (config?.sources ?? []).filter((source) => source.requires_login),
    [config],
  );

  const tierSummary = useMemo(() => {
    if (!config) return "";
    const preferred = (config.preferences?.preferred_industries ?? [])
      .map((id) => config.industries.find((industry) => industry.id === id)?.label ?? id)
      .filter(Boolean);
    const expand = Boolean(config.preferences?.expand_cross_industry);
    const tier1 = preferred.length
      ? `Tier 1：偏好行业（${preferred.join("、")}）与自定义订阅公司优先`
      : "Tier 1：全部已收录行业与自定义订阅公司优先";
    const tier2 = expand ? "Tier 2：偏好行业结果不足时跨行业扩招" : "Tier 2：关闭（不跨行业扩招）";
    return `${tier1}；${tier2}。`;
  }, [config]);

  const toggleSource = (source: AcquisitionConfigSource) => {
    if (!config || !canSelectSource(config, source)) return;
    setFieldErrors((prev) => ({ ...prev, sources: undefined }));
    setSelected((prev) => (
      prev.includes(source.id) ? prev.filter((id) => id !== source.id) : [...prev, source.id]
    ));
  };

  const submit = async () => {
    if (!config || submitting) return;
    const keywords = parseKeywords(keywordsInput);
    const max = Number(maxResults);
    const selectedSources = config.sources.filter(
      (source) => selected.includes(source.id) && canSelectSource(config, source),
    );
    const nextErrors: { keywords?: string; maxResults?: string; sources?: string } = {};
    if (!keywords.length) nextErrors.keywords = "请至少填写一个关键词";
    else if (keywords.length > 5) nextErrors.keywords = "关键词最多 5 个，请合并或删减";
    if (!Number.isInteger(max) || max < 1 || max > 100) nextErrors.maxResults = "每个来源最多 1–100 条";
    if (!selectedSources.length) nextErrors.sources = "请至少选择一个已开启且可用的来源";
    setFieldErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    setSubmitting(true);
    setSubmitError("");
    try {
      const sourceIds = selectedSources.map((source) => source.id);
      const includeLoginSources = selectedSources.some((source) => source.requires_login);
      const includeBoss = sourceIds.includes("boss");
      await acquisitionApi.enqueueAcquisition({
        source_ids: sourceIds,
        keywords,
        query: keywords.join("、"),
        location: location.trim(),
        max_results: max,
        hire_type: hireType,
        include_login_sources: includeLoginSources,
        include_boss: includeBoss,
      });
      void Promise.resolve()
        .then(() => acquisitionApi.wakeScheduler())
        .catch(() => undefined);
      const labels = selectedSources.map((source) => source.label).join("、");
      onLaunched?.(`已加入采集队列：${labels}`);
      setKeywordsInput("");
      setLocation("");
      setMaxResults("30");
      setHireType("any");
      onOpenChange(false);
    } catch (cause) {
      setSubmitError(safeClientErrorMessage(cause, "提交采集任务失败"));
    } finally {
      setSubmitting(false);
    }
  };

  const renderSourceRows = (sources: AcquisitionConfigSource[]) => {
    if (!config || !sources.length) return null;
    return (
      <ul className="flex flex-col divide-y divide-[var(--ou-line-separator)]">
        {sources.map((source) => {
          const selectable = canSelectSource(config, source);
          const reason = selectable ? "" : sourceBlockReason(config, source);
          const badges = sourceBadges(source);
          const checked = selectable && selected.includes(source.id);
          return (
            <li key={source.id} className="flex min-w-0 items-center gap-2 py-1.5">
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="text-[length:var(--ou-type-sm)] font-medium text-[var(--ou-text-primary)]">
                    {source.label}
                  </span>
                  {badges.map((badge) => (
                    <Pill key={badge.text} tone={badge.tone}>{badge.text}</Pill>
                  ))}
                </div>
                {reason && (
                  <span className="text-[length:var(--ou-type-xs)] text-[var(--ou-text-tertiary)]">{reason}</span>
                )}
              </div>
              <Switch
                checked={checked}
                disabled={!selectable || submitting}
                onCheckedChange={() => toggleSource(source)}
                aria-label={`${source.label}参与本次采集`}
                data-testid={`acq-launch-source-${source.id}`}
              />
            </li>
          );
        })}
      </ul>
    );
  };

  return (
    <Drawer open={open} onOpenChange={onOpenChange} title="批量采集">
      <div className="flex min-w-0 flex-col gap-4" data-testid="acq-launch-drawer">
        <p className="text-[length:var(--ou-type-sm)] leading-[var(--ou-line-body)] text-[var(--ou-text-secondary)]">
          按关键词从多个公开来源与已开启的登录态来源批量采集岗位；采到的岗位会先进入岗位列表，不自动投递。
        </p>

        {loading ? (
          <p role="status" className="text-[length:var(--ou-type-sm)] text-[var(--ou-text-secondary)]">
            正在读取来源配置…
          </p>
        ) : unavailable ? (
          <p role="status" data-testid="acq-launch-unavailable" className="text-[length:var(--ou-type-sm)] text-[var(--ou-text-secondary)]">
            批量采集配置只在本机伴侣可用，当前环境未接入批量采集。
          </p>
        ) : loadError ? (
          <div className="flex flex-wrap items-center gap-2">
            <p role="alert" className="text-[length:var(--ou-type-sm)] text-[var(--ou-tone-red-text)]">
              {loadError}
            </p>
            <Button size="sm" variant="secondary" onClick={() => setReloadKey((value) => value + 1)}>
              重试
            </Button>
          </div>
        ) : config ? (
          <>
            <Field label="关键词" error={fieldErrors.keywords} hint="多个关键词用逗号或顿号分隔，最多 5 个。">
              {(id) => (
                <Input
                  id={id}
                  data-testid="acq-launch-keywords"
                  placeholder="例如 AI产品经理、产品实习"
                  value={keywordsInput}
                  onChange={(event) => {
                    setKeywordsInput(event.target.value);
                    if (fieldErrors.keywords) setFieldErrors((prev) => ({ ...prev, keywords: undefined }));
                  }}
                  disabled={submitting}
                  autoComplete="off"
                />
              )}
            </Field>

            <div className="grid grid-cols-2 gap-3">
              <Field label="城市">
                {(id) => (
                  <Input
                    id={id}
                    data-testid="acq-launch-location"
                    placeholder="留空不限"
                    value={location}
                    onChange={(event) => setLocation(event.target.value)}
                    disabled={submitting}
                    autoComplete="off"
                  />
                )}
              </Field>
              <div className="flex flex-col gap-1">
                <label className="ou-field-label" htmlFor="acq-launch-hire-type">招聘类型</label>
                <Select
                  id="acq-launch-hire-type"
                  aria-label="招聘类型"
                  value={hireType}
                  disabled={submitting}
                  onValueChange={(value) => setHireType(value as HireType)}
                  options={HIRE_OPTIONS}
                />
              </div>
            </div>

            <Field label="每个来源最多" error={fieldErrors.maxResults}>
              {(id) => (
                <Input
                  id={id}
                  data-testid="acq-launch-max-results"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={100}
                  step={1}
                  value={maxResults}
                  onChange={(event) => {
                    setMaxResults(event.target.value);
                    if (fieldErrors.maxResults) setFieldErrors((prev) => ({ ...prev, maxResults: undefined }));
                  }}
                  disabled={submitting}
                />
              )}
            </Field>

            <div className="flex flex-col gap-2">
              <span className="ou-field-label">采集来源</span>
              {fieldErrors.sources && (
                <p role="alert" className="text-[length:var(--ou-type-xs)] text-[var(--ou-tone-red-text)]">
                  {fieldErrors.sources}
                </p>
              )}
              {publicSources.length > 0 && (
                <div className="flex flex-col gap-1">
                  <span className="text-[length:var(--ou-type-xs)] font-semibold text-[var(--ou-text-tertiary)]">公开来源 · 无需登录</span>
                  {renderSourceRows(publicSources)}
                </div>
              )}
              {loginSources.length > 0 && (
                <div className="flex flex-col gap-1">
                  <span className="text-[length:var(--ou-type-xs)] font-semibold text-[var(--ou-text-tertiary)]">需登录 / 有风控 · 按站开启并已同意条款</span>
                  {renderSourceRows(loginSources)}
                </div>
              )}
            </div>

            <div
              className="flex flex-col gap-1 rounded-[var(--ou-radius-card)] bg-[var(--ou-bg-control)] px-3 py-2"
              data-testid="acq-launch-tier-summary"
            >
              <span className="text-[length:var(--ou-type-xs)] font-semibold text-[var(--ou-text-tertiary)]">采集优先级</span>
              <p className="text-[length:var(--ou-type-xs)] leading-[var(--ou-line-body)] text-[var(--ou-text-secondary)]">
                {tierSummary}
              </p>
            </div>
          </>
        ) : null}

        {submitError && (
          <p role="alert" className="text-[length:var(--ou-type-sm)] text-[var(--ou-tone-red-text)]">
            {submitError}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <Button variant="ghost" disabled={submitting} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            variant="primary"
            data-testid="acq-launch-submit"
            disabled={!config || loading || submitting}
            onClick={() => void submit()}
          >
            {submitting ? "提交中…" : "开始采集"}
          </Button>
        </div>
      </div>
    </Drawer>
  );
}
