"use client";

import { useEffect, useState } from "react";
import { ChevronDown, ChevronUp, Globe, Save } from "lucide-react";

import { Button, Field, Input, Pill, Select } from "@/components/ui";
import { updateConfig, useConfig } from "@/lib/configApi";

type SearchProviderChoice = "auto" | "bocha" | "tavily" | "serper" | "exa" | "brave";

interface SearchConfigShape {
  provider: SearchProviderChoice;
  bocha_api_key: string;
  tavily_api_key: string;
  serper_api_key: string;
  exa_api_key: string;
  brave_api_key: string;
}

const PROVIDER_OPTIONS: Array<{ value: SearchProviderChoice; label: string }> = [
  { value: "auto", label: "自动切换（Bocha → Tavily → Serper → Exa → Brave）" },
  { value: "bocha", label: "优先 Bocha（国内中文检索）" },
  { value: "tavily", label: "优先 Tavily" },
  { value: "serper", label: "优先 Serper（Google）" },
  { value: "exa", label: "优先 Exa（语义搜索）" },
  { value: "brave", label: "优先 Brave Search" },
];

const KEY_FIELDS: Array<{ key: keyof Omit<SearchConfigShape, "provider">; label: string; placeholder: string }> = [
  { key: "bocha_api_key", label: "Bocha 密钥", placeholder: "sk-..." },
  { key: "tavily_api_key", label: "Tavily 密钥", placeholder: "tvly-..." },
  { key: "serper_api_key", label: "Serper 密钥", placeholder: "填入密钥…" },
  { key: "exa_api_key", label: "Exa 密钥", placeholder: "填入密钥…" },
  { key: "brave_api_key", label: "Brave Search 密钥", placeholder: "BSA..." },
];

/**
 * 网页版与桌面版共用的联网搜索配置卡：
 * Key 在网页版使用不可导出设备密钥 AES-GCM 加密存 IndexedDB，在桌面版存于 0600 配置文件；
 * 线上网页版配合 OfferU 浏览器插件的严格 5 域名搜索转发白名单，无需本地 EXE 即可跑 Role Intelligence 公开对标与机会发现。
 */
export function SearchSettingsCard() {
  const { data: config, mutate } = useConfig();
  const [form, setForm] = useState<SearchConfigShape>({
    provider: "auto",
    bocha_api_key: "",
    tavily_api_key: "",
    serper_api_key: "",
    exa_api_key: "",
    brave_api_key: "",
  });
  const [saving, setSaving] = useState(false);
  const [keysOpen, setKeysOpen] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    const sc = (config as { search_config?: Partial<SearchConfigShape> } | undefined)?.search_config;
    if (!sc) return;
    setForm({
      provider: (sc.provider as SearchProviderChoice) || "auto",
      bocha_api_key: sc.bocha_api_key || "",
      tavily_api_key: sc.tavily_api_key || "",
      serper_api_key: sc.serper_api_key || "",
      exa_api_key: sc.exa_api_key || "",
      brave_api_key: sc.brave_api_key || "",
    });
  }, [config]);

  const configured = Boolean((config as { has_search_configured?: boolean } | undefined)?.has_search_configured);

  const save = async () => {
    setSaving(true);
    setStatus("");
    setError("");
    try {
      await updateConfig({ search_config: form });
      await mutate();
      setStatus("联网搜索配置已保存（密钥已加密存储，已脱敏显示）。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存搜索配置失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="ou-sheet space-y-4 p-5" aria-label="公开联网搜索配置" data-testid="search-settings-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Globe size={15} aria-hidden className="text-[var(--ou-color-purple)]" />
          <h3 className="text-sm font-semibold text-[var(--ou-text-primary)]">公开招聘搜索（岗位对标与机会发现）</h3>
        </div>
        <Pill tone={configured ? "green" : "gray"}>{configured ? "已开启" : "未开启"}</Pill>
      </div>

      <p className="text-xs leading-relaxed text-[var(--ou-text-secondary)]">
        填入任意一家公开搜索服务的密钥即可开启联网检索。密钥只加密保存在你的本机设备中，配合浏览器插件直接请求搜索服务，无需安装桌面端也能做岗位对标与机会发现。
      </p>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button variant="secondary" size="sm" onClick={() => setKeysOpen((v) => !v)}>
          {keysOpen ? <ChevronUp size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />}
          {keysOpen ? "收起搜索密钥" : configured ? "管理已保存的搜索密钥" : "展开配置公开搜索密钥"}
        </Button>
      </div>

      {keysOpen && (
        <div className="space-y-4">
          <Field label="检索策略">
            {(id) => (
              <Select
                id={id}
                value={form.provider}
                onValueChange={(val) => setForm((prev) => ({ ...prev, provider: val as SearchProviderChoice }))}
                options={PROVIDER_OPTIONS}
              />
            )}
          </Field>

          <div className="grid gap-3 md:grid-cols-2">
            {KEY_FIELDS.map(({ key, label, placeholder }) => (
              <Field key={key} label={label}>
                {(id) => (
                  <Input
                    id={id}
                    type="password"
                    autoComplete="off"
                    value={form[key]}
                    onChange={(e) => setForm((prev) => ({ ...prev, [key]: e.target.value }))}
                    placeholder={placeholder}
                  />
                )}
              </Field>
            ))}
          </div>

          {status && <p role="status" className="text-xs text-[var(--ou-tone-green-text)]">{status}</p>}
          {error && <p role="alert" className="text-xs text-[var(--ou-tone-red-text)]">{error}</p>}

          <div className="flex justify-end">
            <Button variant="primary" size="sm" disabled={saving} onClick={() => void save()}>
              <Save size={13} aria-hidden />
              {saving ? "保存中…" : "保存搜索配置"}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
