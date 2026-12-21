"use client";

// 多来源岗位采集启动卡：在入队前把关键词、城市、招聘类型、条数上限和 14 个来源摊开。
// 登录态 / 风控来源必须已在设置中开启并同意条款；卡片不绕过，只把后端拒绝原样显示。

import { useEffect, useMemo, useState } from "react";
import { Search } from "lucide-react";

import { Button, Input, Select } from "@/components/ui";
import type { AcquisitionSource } from "@offeru/core";
import type { ApprovalCardItem } from "@/lib/agentAsk";
import { useTool } from "@/lib/core";

import { ConfirmCardPrimaryButton, ConfirmCardStatusLine, NotebookConfirmCard } from "./NotebookConfirmCard";

type HireType = "intern" | "campus" | "experienced" | "any";
type Fields = {
  query: string;
  location: string;
  hireType: HireType;
  maxResults: string;
};

const HIRE_OPTIONS = [
  { value: "intern", label: "实习" },
  { value: "campus", label: "校招" },
  { value: "experienced", label: "社招" },
  { value: "any", label: "不限" },
];
const HIRE_VALUES = new Set(HIRE_OPTIONS.map((item) => item.value));

function initialFields(item: ApprovalCardItem): Fields {
  const args = item.args ?? {};
  const hire = typeof args.hire_type === "string" && HIRE_VALUES.has(args.hire_type) ? args.hire_type as HireType : "any";
  const max = Number(args.max_results);
  return {
    query: typeof args.query === "string" ? args.query : "",
    location: typeof args.location === "string" ? args.location : "",
    hireType: hire,
    maxResults: Number.isInteger(max) && max >= 1 && max <= 100 ? String(max) : "30",
  };
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : "读取岗位来源失败";
}

export function AcquisitionConfirmCard({
  item,
  busy = false,
  submitting = false,
  error = "",
  onSubmit,
  onCancel,
}: {
  item: ApprovalCardItem;
  busy?: boolean;
  submitting?: boolean;
  error?: string;
  onSubmit: (editedArgs: Record<string, unknown>) => void;
  onCancel: () => void;
}) {
  const { data, error: loadError } = useTool<{ sources: AcquisitionSource[]; login_consent?: boolean }>(
    "job_acquisition_status",
    {},
  );
  const sources = data?.sources ?? [];
  const loginConsent = data?.login_consent === true;
  const [fields, setFields] = useState<Fields>(() => initialFields(item));
  const [selected, setSelected] = useState<Set<string> | null>(null);
  const [skipped, setSkipped] = useState<string[]>([]);

  const publicSources = useMemo(() => sources.filter((source) => !source.requires_login), [sources]);
  const loginSources = useMemo(() => sources.filter((source) => source.requires_login), [sources]);

  useEffect(() => {
    if (selected !== null || !sources.length) return;
    const raw = Array.isArray(item.args.source_ids) ? item.args.source_ids.map(String) : [];
    const byId = new Map<string, AcquisitionSource>(sources.map((source) => [source.id, source]));
    const fromArgs = raw.filter((id) => byId.has(id));
    // Never preselect a source the user cannot submit: the backend rejects disabled / unready
    // explicit sources, and a checked-but-disabled row would be impossible to uncheck.
    const usable = fromArgs.filter((id) => {
      const source = byId.get(id);
      return Boolean(source?.enabled && source.ready);
    });
    setSkipped(fromArgs.filter((id) => !usable.includes(id)));
    setSelected(new Set(usable.length ? usable : publicSources.filter((source) => source.enabled && source.ready).map((source) => source.id)));
  }, [item.args.source_ids, publicSources, selected, sources]);

  const chosenSources = sources.filter((source) => selected?.has(source.id) && source.enabled && source.ready);
  const selectedLogin = chosenSources.filter((source) => source.requires_login);
  const selectedCount = chosenSources.length;
  const maxResults = Number(fields.maxResults);
  const maxValid = Number.isInteger(maxResults) && maxResults >= 1 && maxResults <= 100;
  const valid = Boolean(fields.query.trim()) && selectedCount > 0 && maxValid && !busy && !submitting;

  const toggle = (id: string) => {
    setSelected((current) => {
      const next = new Set(current ?? []);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const submit = () => {
    if (!valid) return;
    const chosen = chosenSources.map((source) => source.id);
    onSubmit({
      query: fields.query.trim(),
      location: fields.location.trim() || null,
      hire_type: fields.hireType,
      max_results: maxResults,
      source_ids: chosen,
      include_login_sources: chosen.some((id) => loginSources.some((source) => source.id === id)),
    });
  };

  const sourceRow = (source: AcquisitionSource) => {
    const on = selected?.has(source.id) ?? false;
    const unavailable = !source.ready || !source.enabled;
    const warning = !source.enabled ? "未开启" : !source.ready ? "未就绪" : "";
    return (
      <label key={source.id} className="ou-confirm-acq-source" data-selected={on ? "true" : undefined} data-disabled={warning ? "true" : undefined} title={`${source.note}${warning ? `（${warning}）` : ""}`}>
        <input
          type="checkbox"
          checked={on}
          // A checked unavailable row must stay clickable so the user can remove it.
          disabled={busy || submitting || (!on && unavailable)}
          onChange={() => toggle(source.id)}
          aria-label={source.label}
        />
        <span className="ou-confirm-acq-source-name">{source.label}</span>
      </label>
    );
  };

  return (
    <NotebookConfirmCard
      icon={Search}
      title="多来源岗位采集"
      data-testid="acquisition-confirm-card"
      footer={(
        <div className="flex flex-wrap items-center justify-end gap-2">
          <ConfirmCardPrimaryButton
            disabled={!valid}
            onClick={submit}
            data-testid="acquisition-submit"
          >
            {submitting ? "正在入队…" : "开始采集"}
          </ConfirmCardPrimaryButton>
          <Button variant="secondary" size="sm" disabled={busy || submitting} onClick={onCancel} data-testid="acquisition-cancel">
            取消
          </Button>
        </div>
      )}
      statusLine={(
        <ConfirmCardStatusLine state={error || loadError ? "error" : "done"} testId="acquisition-status">
          {error
            || (loadError ? errorText(loadError) : "")
            || (selectedLogin.length && !loginConsent
              ? "所选登录态来源还需要先到 设置 → 登录态采集 同意风险条款；未同意时后端会拒绝。"
              : skipped.length
                ? `已跳过 ${skipped.length} 个未开启 / 未就绪来源；其余来源确认后才会在后台启动采集。`
                : "确认后才会在后台启动采集。")}
        </ConfirmCardStatusLine>
      )}
    >
      <p className="ou-confirm-acq-hint">核对条件后再入队；登录态来源需先同意风险条款。</p>

      <div className="ou-confirm-acq-fields">
        <label className="ou-confirm-acq-row">
          <span>关键词</span>
          <Input
            aria-label="采集关键词"
            value={fields.query}
            disabled={busy || submitting}
            onChange={(event) => setFields((current) => ({ ...current, query: event.target.value }))}
          />
        </label>
        <label className="ou-confirm-acq-row">
          <span>城市</span>
          <Input
            aria-label="采集城市"
            placeholder="不限"
            value={fields.location}
            disabled={busy || submitting}
            onChange={(event) => setFields((current) => ({ ...current, location: event.target.value }))}
          />
        </label>
        <label className="ou-confirm-acq-row">
          <span>类型</span>
          <Select
            aria-label="招聘类型"
            size="sm"
            value={fields.hireType}
            onValueChange={(value) => setFields((current) => ({ ...current, hireType: value as HireType }))}
            options={HIRE_OPTIONS}
            disabled={busy || submitting}
          />
        </label>
        <label className="ou-confirm-acq-row">
          <span>条数</span>
          <Input
            aria-label="每个来源最多抓取条数"
            type="number"
            min={1}
            max={100}
            value={fields.maxResults}
            disabled={busy || submitting}
            onChange={(event) => setFields((current) => ({ ...current, maxResults: event.target.value }))}
          />
        </label>
      </div>

      <div className="ou-confirm-acq-sources">
        <div className="ou-confirm-acq-group">
          <p className="ou-confirm-acq-group-title">公开来源 · 无需登录</p>
          <div className="ou-confirm-acq-grid">{publicSources.map(sourceRow)}</div>
          {publicSources.some((source) => !source.enabled) && (
            <p className="ou-confirm-acq-group-note">灰色来源当前未开启，可在 设置 → 岗位来源 开启。</p>
          )}
        </div>
        <div className="ou-confirm-acq-group" data-risk="true">
          <p className="ou-confirm-acq-group-title">需登录 / 有风控 · 默认关闭</p>
          <p className="ou-confirm-acq-group-note">
            {loginConsent
              ? "已同意风险条款；只有已开启的来源可选。"
              : "未开启的来源不可选；未同意风险条款时后端会拒绝，绝不绕过验证。"}
          </p>
          <div className="ou-confirm-acq-grid">{loginSources.map(sourceRow)}</div>
        </div>
      </div>

      <p className="ou-confirm-acq-count" role="status">已选 {selectedCount} 个来源{selectedLogin.length && !loginConsent ? "（含未同意条款的登录源）" : ""}</p>
    </NotebookConfirmCard>
  );
}
