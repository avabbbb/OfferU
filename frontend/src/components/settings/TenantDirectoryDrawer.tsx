"use client";

import { useEffect, useMemo, useState } from "react";
import { sourceLabel } from "@offeru/core";
import { Building2, Check, Link2 } from "lucide-react";

import { Button, Drawer, Field, Input, Pill, Switch } from "@/components/ui";
import {
  acquisitionApi,
  type AcquisitionConfig,
  type AcquisitionConfigTenant,
  type ParsedPortalUrl,
} from "@/lib/api";
import { safeClientErrorMessage } from "@/lib/safe-error";

type TenantDirectoryDrawerProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  config: AcquisitionConfig;
  onChanged: () => void | Promise<void>;
};

function tenantKey(tenant: AcquisitionConfigTenant): string {
  return `${tenant.source_id}:${tenant.key}`;
}

function verifiedLabel(value?: string | null): string {
  if (!value) return "待校验";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day} 已校验`;
}

export function TenantDirectoryDrawer({ open, onOpenChange, config, onChanged }: TenantDirectoryDrawerProps) {
  const [industry, setIndustry] = useState("all");
  const [url, setUrl] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [parsed, setParsed] = useState<ParsedPortalUrl | null>(null);
  const [pasteError, setPasteError] = useState("");
  const [pasteNotice, setPasteNotice] = useState("");
  const [busyTenant, setBusyTenant] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (!open) return;
    setPasteError("");
    setPasteNotice("");
    setError("");
    setNotice("");
  }, [open]);

  const industryLabel = (id?: string | null): string => {
    if (!id) return "未分类";
    return config.industries.find((item) => item.id === id)?.label ?? id;
  };

  const sourceName = (id: string): string => {
    return config.sources.find((item) => item.id === id)?.label ?? sourceLabel(id);
  };

  const counts = useMemo(() => {
    const next: Record<string, number> = { all: config.tenants.length };
    for (const tenant of config.tenants) {
      const key = tenant.industry || "uncategorized";
      next[key] = (next[key] ?? 0) + 1;
    }
    return next;
  }, [config.tenants]);

  const filtered = useMemo(() => {
    if (industry === "all") return config.tenants;
    if (industry === "uncategorized") return config.tenants.filter((tenant) => !tenant.industry);
    return config.tenants.filter((tenant) => tenant.industry === industry);
  }, [config.tenants, industry]);

  const submitUrl = async () => {
    const trimmed = url.trim();
    if (!trimmed) {
      setPasteError("请先粘贴公司招聘页链接。");
      return;
    }
    setSubmitting(true);
    setPasteError("");
    setPasteNotice("");
    setParsed(null);
    try {
      const result = await acquisitionApi.parseUrl(trimmed);
      const next = result.parsed;
      setParsed(next);
      await acquisitionApi.addTenant({
        ...(next.tenant ?? {}),
        source_id: next.source_id,
        key: next.key,
        name: next.name,
      });
      setPasteNotice(`已识别并订阅：${next.name} · ${sourceName(next.source_id)}`);
      setUrl("");
      await onChanged?.();
    } catch (cause) {
      setPasteError(safeClientErrorMessage(cause, "无法解析或订阅这个招聘页链接"));
    } finally {
      setSubmitting(false);
    }
  };

  const toggleTenant = async (tenant: AcquisitionConfigTenant, enabled: boolean) => {
    const key = tenantKey(tenant);
    setBusyTenant(key);
    setError("");
    setNotice("");
    try {
      await acquisitionApi.patchTenant(tenant.source_id, tenant.key, { enabled });
      setNotice(`${tenant.name} 已${enabled ? "启用" : "停用"}订阅`);
      await onChanged?.();
    } catch (cause) {
      setError(safeClientErrorMessage(cause, "订阅开关保存失败"));
    } finally {
      setBusyTenant(null);
    }
  };

  const removeTenant = async (tenant: AcquisitionConfigTenant) => {
    const key = tenantKey(tenant);
    setBusyTenant(key);
    setError("");
    setNotice("");
    try {
      await acquisitionApi.removeTenant(tenant.source_id, tenant.key);
      setNotice(`已删除订阅：${tenant.name}`);
      await onChanged?.();
    } catch (cause) {
      setError(safeClientErrorMessage(cause, "删除订阅失败"));
    } finally {
      setBusyTenant(null);
    }
  };

  return (
    <Drawer open={open} onOpenChange={onOpenChange} title="公司目录 / 订阅公司">
      <div className="flex min-w-0 flex-col gap-4" data-testid="acq-directory">
        <div className="flex flex-col gap-2 rounded-[var(--ou-radius-card)] bg-[var(--ou-bg-control)] p-3">
          <Field
            label="粘贴公司招聘页链接"
            hint="支持 9 类 ATS 招聘页，仅接受 https 公网链接。"
          >
            {(id) => (
              <Input
                id={id}
                data-testid="acq-paste-url-input"
                placeholder="粘贴公司招聘页链接，例如 https://boards.greenhouse.io/figma"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void submitUrl();
                  }
                }}
                autoComplete="off"
                spellCheck={false}
              />
            )}
          </Field>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              size="sm"
              variant="secondary"
              data-testid="acq-paste-url-submit"
              disabled={submitting || !url.trim()}
              onClick={() => void submitUrl()}
            >
              <Link2 size={14} aria-hidden="true" />
              {submitting ? "解析中…" : "解析并订阅"}
            </Button>
            <span className="text-[length:var(--ou-type-xs)] text-[var(--ou-text-tertiary)]">只支持 https 公网地址</span>
          </div>
          {pasteError && (
            <p role="alert" className="text-[length:var(--ou-type-xs)] text-[var(--ou-tone-red-text)]">
              {pasteError}
            </p>
          )}
          {pasteNotice && (
            <p role="status" className="text-[length:var(--ou-type-xs)] text-[var(--ou-tone-green-text)]">
              {pasteNotice}
            </p>
          )}
          {parsed && (
            <div
              data-testid="acq-parse-preview"
              className="flex flex-col gap-0.5 rounded-[var(--ou-radius-control)] bg-[var(--ou-bg-surface-solid)] px-3 py-2 text-[length:var(--ou-type-xs)] text-[var(--ou-text-secondary)]"
            >
              <span className="font-medium text-[var(--ou-text-primary)]">已识别：{parsed.name}</span>
              <span>
                平台 {sourceName(parsed.source_id)} · 标识 {parsed.key}
              </span>
            </div>
          )}
        </div>

        {error && (
          <p role="alert" className="text-[length:var(--ou-type-sm)] text-[var(--ou-tone-red-text)]">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="text-[length:var(--ou-type-sm)] text-[var(--ou-text-secondary)]">
            {notice}
          </p>
        )}

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[length:var(--ou-type-xs)] font-semibold text-[var(--ou-text-tertiary)]">
              已订阅公司 · {config.tenants.length} 家
            </span>
            <span className="text-[length:var(--ou-type-xs)] text-[var(--ou-text-tertiary)]">按行业筛选</span>
          </div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="按行业筛选公司">
            <button
              type="button"
              className="ou-chip"
              aria-pressed={industry === "all"}
              data-testid="acq-directory-industry-all"
              onClick={() => setIndustry("all")}
            >
              <span className="ou-chip-check" aria-hidden="true">
                {industry === "all" ? <Check size={11} /> : null}
              </span>
              全部
              <span className="text-[length:var(--ou-type-xs)] text-[var(--ou-text-tertiary)]">{counts.all ?? 0}</span>
            </button>
            {config.industries.map((item) => {
              const selected = industry === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className="ou-chip"
                  aria-pressed={selected}
                  data-testid={`acq-directory-industry-${item.id}`}
                  onClick={() => setIndustry(item.id)}
                >
                  <span className="ou-chip-check" aria-hidden="true">
                    {selected ? <Check size={11} /> : null}
                  </span>
                  {item.label}
                  <span className="text-[length:var(--ou-type-xs)] text-[var(--ou-text-tertiary)]">
                    {counts[item.id] ?? 0}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {filtered.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-[var(--ou-radius-card)] bg-[var(--ou-bg-control)] px-4 py-6 text-center">
            <span className="ou-tile" aria-hidden="true">
              <Building2 size={16} />
            </span>
            <p className="text-[length:var(--ou-type-sm)] text-[var(--ou-text-secondary)]">
              {config.tenants.length === 0
                ? "还没有订阅公司。粘贴上方招聘页链接即可自动识别并订阅。"
                : "这个行业下暂时没有已订阅的公司。"}
            </p>
          </div>
        ) : (
          <ul className="flex flex-col divide-y divide-[var(--ou-line-separator)]" data-testid="acq-tenant-list">
            {filtered.map((tenant) => {
              const key = tenantKey(tenant);
              const busy = busyTenant === key;
              return (
                <li
                  key={key}
                  className="flex min-w-0 items-start gap-2 py-2.5"
                  data-testid={`acq-tenant-row-${tenant.source_id}-${tenant.key}`}
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="break-words text-[length:var(--ou-type-body)] font-medium text-[var(--ou-text-primary)]">
                        {tenant.name}
                      </span>
                      {tenant.custom && <Pill tone="gray">自定义</Pill>}
                      {!tenant.enabled && <Pill tone="gray">已停用</Pill>}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[length:var(--ou-type-xs)] text-[var(--ou-text-tertiary)]">
                      <span>{sourceName(tenant.source_id)}</span>
                      <span aria-hidden="true">·</span>
                      <span>{industryLabel(tenant.industry)}</span>
                      <span aria-hidden="true">·</span>
                      <span>{verifiedLabel(tenant.last_verified_at)}</span>
                    </div>
                  </div>
                  <div className="flex flex-none items-center gap-1">
                    <Switch
                      checked={tenant.enabled}
                      disabled={busy}
                      aria-label={`${tenant.name} 采集开关`}
                      data-testid={`acq-tenant-toggle-${tenant.source_id}-${tenant.key}`}
                      onCheckedChange={(next) => void toggleTenant(tenant, next)}
                    />
                    {tenant.custom && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="min-h-8"
                        disabled={busy}
                        data-testid={`acq-tenant-delete-${tenant.source_id}-${tenant.key}`}
                        aria-label={`删除 ${tenant.name}`}
                        onClick={() => void removeTenant(tenant)}
                      >
                        删除
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Drawer>
  );
}
