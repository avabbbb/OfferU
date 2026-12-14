import type { Hono } from "hono";
import {
  CoreError,
  applyConfigUpdate,
  configureLlm,
  configResponse,
  createLlmClient,
  createSearchClient,
  endpointFromSettings,
  fetchModelList,
  normalizeConfig,
  probeLlmEndpoint,
  resolveLlmClientConfig,
  type ConfigStore,
  type HttpFetch,
  type LlmChoice,
  type LlmClient,
  type SearchClient,
  type StoredConfig,
} from "@offeru/core";

import { jsonBody, type AppDeps, type AppEnv, type ConfigService } from "../app-context";

/**
 * The user's model settings over a ConfigStore (browser IndexedDB on the web,
 * a JSON file on the companion). Keeps the last loaded copy so AppDeps.llm can
 * answer synchronously; a save updates it at once.
 */
export class ConfigRuntime implements ConfigService {
  private cached: StoredConfig | null = null;
  private loading: Promise<StoredConfig> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly store: ConfigStore, private readonly fetchFn: HttpFetch, private readonly env?: (name: string) => string | undefined) {}

  async get(): Promise<StoredConfig> {
    if (this.cached) return this.cached;
    this.loading ??= this.store.load().then((raw) => (this.cached = normalizeConfig(raw)));
    return this.loading;
  }

  /** Read-modify-write, serialized so two saves never overwrite each other. */
  update(patch: Record<string, unknown>): Promise<StoredConfig> {
    const run = this.queue.then(async () => {
      const next = applyConfigUpdate(await this.get(), patch);
      await this.store.save(next);
      this.cached = next;
      return next;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Replace the whole config (restore from 「导出全部数据」), serialized with update(). */
  replace(config: StoredConfig): Promise<StoredConfig> {
    const run = this.queue.then(async () => {
      await this.store.save(config);
      this.cached = config;
      return config;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** AppDeps.llm: null when nothing usable is configured (or not loaded yet); llmError() says why. */
  llm(choice: LlmChoice = {}): LlmClient | null {
    if (!this.cached) {
      void this.get().catch(() => undefined);
      return null;
    }
    try {
      const options = { env: this.env, llmConfigId: choice.llmConfigId || undefined };
      const endpoint = endpointFromSettings(this.cached, "standard", options);
      if (choice.model) endpoint.model = choice.model;
      const client = createLlmClient(endpoint, { fetch: this.fetchFn as never });
      // runtime() for /api/interviews/runtime, transcribe() for interview-review audio.
      return configureLlm(client, this.cached, { fetch: this.fetchFn as never, ...options });
    } catch {
      return null;
    }
  }

  /** 设置解析失败的原话（缺 Base URL / 缺模型名 / env: 没解析 / 被禁用 / 没配）；能用或还没加载时 null。 */
  llmError(choice: LlmChoice = {}): string | null {
    if (!this.cached) return null;
    try {
      endpointFromSettings(this.cached, "standard", { env: this.env, llmConfigId: choice.llmConfigId || undefined });
      return null;
    } catch (cause) {
      return cause instanceof Error ? cause.message : String(cause);
    }
  }

  /** AppDeps.search: builds a multi-provider SearchClient from saved search_config (+ optional env fallback). */
  search(fetchOverride?: HttpFetch): SearchClient | null {
    if (!this.cached) {
      void this.get().catch(() => undefined);
      return null;
    }
    const sc = this.cached.search_config;
    const keys = {
      provider: sc.provider,
      bochaApiKey: sc.bocha_api_key || this.env?.("BOCHA_API_KEY")?.trim() || "",
      tavilyApiKey: sc.tavily_api_key || this.env?.("TAVILY_API_KEY")?.trim() || "",
      serperApiKey: sc.serper_api_key || this.env?.("SERPER_API_KEY")?.trim() || "",
      exaApiKey: sc.exa_api_key || this.env?.("EXA_API_KEY")?.trim() || "",
      braveApiKey: sc.brave_api_key || this.env?.("BRAVE_API_KEY")?.trim() || "",
    };
    if (!keys.bochaApiKey && !keys.tavilyApiKey && !keys.serperApiKey && !keys.exaApiKey && !keys.braveApiKey) return null;
    return createSearchClient(keys, fetchOverride ?? this.fetchFn);
  }
}

function runtimeOf(deps: AppDeps): ConfigService {
  if (!deps.config) throw new CoreError("这个运行环境没有模型设置", "unsupported");
  return deps.config;
}

/**
 * /api/config — the LLM part of Python routes/config.py.
 * GET  /api/config/              → settings, keys masked, active_llm_summary, protocol templates
 * PUT  /api/config/              → partial update; masked keys keep the stored value → {message, config}
 * POST /api/config/test-llm      → {success, provider, model, message}
 * POST /api/config/fetch-models  {base_url, api_key, config_id, api_format} → {success, models, message}
 * One-click provider import (/api/config/llm-providers/import) is not migrated: 501.
 */
export function registerConfig(app: Hono<AppEnv>): void {
  const extra = (deps: AppDeps) => ({ vault_status: { backend: deps.runtime === "browser" ? "browser-indexeddb" : "file", available: true } });

  app.get("/api/config/", async (c) => {
    const deps = c.get("deps");
    return c.json(configResponse(await runtimeOf(deps).get(), extra(deps)));
  });

  app.put("/api/config/", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new CoreError("配置必须是对象", "invalid");
    const next = await runtimeOf(deps).update(body as Record<string, unknown>);
    return c.json({ message: "Config updated", config: configResponse(next, extra(deps)) });
  });

  app.post("/api/config/test-llm", async (c) => {
    const deps = c.get("deps");
    const settings = await runtimeOf(deps).get();
    let resolved;
    try {
      resolved = resolveLlmClientConfig(settings);
    } catch (cause) {
      return c.json({ success: false, provider: settings.llm_provider, model: settings.llm_model, message: cause instanceof Error ? cause.message : String(cause) });
    }
    const fetchFn = deps.llmFetch ?? deps.fetch ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init));
    return c.json(await probeLlmEndpoint({
      baseUrl: resolved.base_url, apiKey: resolved.api_key, model: resolved.model, provider: resolved.provider,
      apiFormat: resolved.api_format, headers: resolved.default_headers,
    }, fetchFn));
  });

  app.post("/api/config/fetch-models", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c) as Record<string, unknown>;
    const fetchFn = deps.llmFetch ?? deps.fetch ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init));
    return c.json(await fetchModelList(body ?? {}, await runtimeOf(deps).get(), fetchFn));
  });

  app.post("/api/config/llm-providers/import", (c) => c.json({ detail: "一键导入还没迁到新后端，请在模型设置里手动添加", code: "unsupported" }, 501));
}
