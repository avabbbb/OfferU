// Non-blocking suggestion to install the OfferU browser extension (web build only).
// When and why it shows: src/lib/local/extensionPrompt.ts. Model calls keep working through
// the /llm-proxy fallback whether or not the user follows it.

import { useEffect, useSyncExternalStore } from "react";

import { Button } from "@/components/ui";
import { useConfig } from "@/lib/configApi";
import { isLocalWebRuntime } from "@/lib/local/mode";
import { getExtensionPromptStore } from "@/lib/local/llmTransport";
import {
  baseUrlNeedsRelay,
  EXTENSION_STORE_URL,
  extensionInstallUrl,
  learnedRelayHosts,
} from "@/lib/local/extensionPrompt";

interface ConfigLike {
  active_llm_config_id?: string;
  llm_api_configs?: Array<{ id?: string; base_url?: string }>;
}

/** Base URL of the active model config, if any. */
export function activeBaseUrl(config: ConfigLike | undefined): string {
  const configs = config?.llm_api_configs || [];
  const active = configs.find((item) => item.id === config?.active_llm_config_id) || configs[0];
  return active?.base_url || "";
}

function ConfiguredProviderWatcher() {
  const { data } = useConfig();
  const baseUrl = activeBaseUrl(data as ConfigLike | undefined);
  useEffect(() => {
    if (baseUrlNeedsRelay(baseUrl, learnedRelayHosts())) getExtensionPromptStore().report("configured");
  }, [baseUrl]);
  return null;
}

export function ExtensionInstallPrompt() {
  if (!isLocalWebRuntime()) return null;
  return <ExtensionInstallPromptView />;
}

function ExtensionInstallPromptView() {
  const store = getExtensionPromptStore();
  const view = useSyncExternalStore(store.subscribe, store.view, store.view);
  const installUrl = extensionInstallUrl();
  return (
    <>
      <ConfiguredProviderWatcher />
      {view.visible && (
        <div
          role="status"
          aria-live="polite"
          data-testid="extension-install-prompt"
          className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-[var(--ou-radius-card)] border border-[var(--ou-line-separator)] bg-[var(--ou-bg-surface-solid)] px-3 py-2 text-[length:var(--ou-type-sm)] text-[var(--ou-text-primary)]"
        >
          <p className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5 leading-snug">
            <span className="font-medium">
              {view.trigger === "quota" ? "共享转发通道今天已满" : "安装 OfferU 浏览器扩展，模型请求直连"}
            </span>
            <span className="text-[length:var(--ou-type-xs)] text-[var(--ou-text-secondary)]">
              {view.trigger === "quota"
                ? "你的模型服务不支持网页直接访问，共享转发免费额度已用完；装上扩展后浏览器直连不受限制。"
                : "你的模型服务不支持网页直接访问，现在经共享转发（不保存内容）；装上扩展后更快且不占额度。"}
            </span>
          </p>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <a href={installUrl} target="_blank" rel="noopener noreferrer" className="ou-button ou-button-primary ou-button-sm">
              {EXTENSION_STORE_URL ? "安装扩展" : "查看安装方法"}
            </a>
            <Button size="sm" variant="ghost" onClick={() => store.dismiss()}>稍后</Button>
            <Button size="sm" variant="ghost" onClick={() => store.neverRemind()}>不再提醒</Button>
          </div>
        </div>
      )}
    </>
  );
}
