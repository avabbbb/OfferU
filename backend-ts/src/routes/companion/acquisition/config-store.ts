// Companion-only SQLite config for job acquisition: per-source enable/disable
// overrides, industry preferences, and custom/toggled company tenants. These
// tables are runtime configuration (like acquisition_source_state), never part
// of the user's records/changes/backups.

import type { DatabaseSync } from "node:sqlite";

import {
  CONSENT_NOT_AGREED,
  CoreError,
  consentStatus,
  isAcquisitionSourceId,
  isCoreError,
  listAcquisitionSources,
  sourceDefinition,
  type AcquisitionSource,
  type AcquisitionSourceId,
  type AcquisitionState,
  type AcquisitionStateStore,
  type BoardTraffic,
  type ConsentRecord,
  type ConsentStore,
} from "@offeru/core";

import { validateTenantFields } from "./catalogs/url-parser";

import type {
  AcquisitionConfigService,
  AcquisitionConfigView,
  AcquisitionPreferencesView,
  AcquisitionSourceConfigView,
  AcquisitionTenantView,
  BoardLoginSource,
  ParsedAcquisitionTenant,
} from "../../../app-context";

/** Pinned provider contract for the curated industry directory + URL parser (Part B-4b). */
export interface AcquisitionCatalogEntry {
  source_id: string;
  key: string;
  name: string;
  industry: string;
  last_verified_at: string;
  slug?: string;
  org?: string;
  siteId?: string;
  site?: string;
  host?: string;
  region?: string;
}

export interface AcquisitionCatalogProvider {
  industries(): Array<{ id: string; label: string }>;
  entries(): AcquisitionCatalogEntry[];
  parseUrl(url: string): { source_id: string; key: string; name?: string; tenant: Record<string, unknown> } | null;
}

export const DEFAULT_ACQUISITION_INDUSTRIES: readonly { id: string; label: string }[] = [
  { id: "ai_llm", label: "AI / 大模型" },
  { id: "internet", label: "互联网" },
  { id: "semiconductor_hardware", label: "半导体 / 硬件" },
  { id: "ev_robotics", label: "新能源 / 机器人" },
  { id: "gaming_media", label: "游戏 / 媒体" },
  { id: "fintech", label: "金融科技" },
  { id: "advanced_manufacturing", label: "先进制造" },
  { id: "consumer_retail", label: "消费 / 零售" },
  { id: "enterprise_saas", label: "企业服务 / SaaS" },
];

export const DEFAULT_ACQUISITION_PREFERENCES: AcquisitionPreferencesView = {
  preferred_industries: [],
  expand_cross_industry: true,
};

export const ACQUISITION_BOARD_IDS: readonly BoardLoginSource[] = ["boss", "zhilian", "job51", "liepin"];
export const DEFAULT_BOARD_DAILY_LIMIT = 120;
export const PENDING_VERIFICATION_BADGE = "仅列表摘要 · 待真机校准";
export const PENDING_VERIFICATION_SOURCE_IDS: readonly AcquisitionSourceId[] = ["zhilian", "liepin", "job51"];

/** Default catalog: 9 fixed industries, no built-in companies, no URL parsing (Part B-4b injects the real one). */
export function defaultAcquisitionCatalog(): AcquisitionCatalogProvider {
  return {
    industries: () => DEFAULT_ACQUISITION_INDUSTRIES.map((industry) => ({ ...industry })),
    entries: () => [],
    parseUrl: () => null,
  };
}

const ENV_TRUE = new Set(["1", "true", "on", "yes"]);
const ENV_FALSE = new Set(["0", "false", "off", "no"]);

/** Explicit OFFERU_ENABLE_<ID> override; null when the variable is unset/blank. */
export function envSourceOverride(id: AcquisitionSourceId, env: NodeJS.ProcessEnv = process.env): boolean | null {
  const raw = env[`OFFERU_ENABLE_${id.toUpperCase()}`];
  if (raw === undefined) return null;
  const value = String(raw).trim().toLowerCase();
  if (!value) return null;
  if (ENV_TRUE.has(value)) return true;
  if (ENV_FALSE.has(value)) return false;
  // Keep the historical runtime fallback for unexpected non-empty values:
  // login boards need an explicit truthy switch; public sources default on.
  return sourceDefinition(id)?.requires_login ? false : true;
}

export interface SourceOverrideReader {
  getSourceOverride(id: AcquisitionSourceId): boolean | null;
}

/** Precedence: explicit env override > persisted toggle > source default (login boards default off). */
export function effectiveSourceEnabled(
  id: AcquisitionSourceId,
  store: SourceOverrideReader,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const fromEnv = envSourceOverride(id, env);
  if (fromEnv !== null) return fromEnv;
  const saved = store.getSourceOverride(id);
  if (saved !== null) return saved;
  return sourceDefinition(id)?.default_enabled ?? false;
}

type RawTenantRow = {
  source_id: string;
  key: string;
  name: string | null;
  data: string;
  enabled: number | null;
  deleted: number;
  updated_at: string;
};

export interface AcquisitionTenantRow {
  source_id: string;
  key: string;
  name: string | null;
  data: Record<string, unknown>;
  enabled: boolean | null;
  deleted: boolean;
  updated_at: string;
}

export interface AcquisitionTenantRowInput {
  source_id: string;
  key: string;
  name: string | null;
  data: Record<string, unknown>;
  enabled: boolean | null;
  deleted: boolean;
  updated_at?: string;
}

const CONFIG_SCHEMA = `
CREATE TABLE IF NOT EXISTS acquisition_source_overrides (
  source TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS acquisition_preferences (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS acquisition_tenants (
  source_id TEXT NOT NULL,
  key TEXT NOT NULL,
  name TEXT,
  data TEXT NOT NULL,
  enabled INTEGER,
  deleted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (source_id, key)
);
`;

function parseData(raw: string): Record<string, unknown> {
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function tenantRowFromSql(row: RawTenantRow): AcquisitionTenantRow {
  return {
    source_id: row.source_id,
    key: row.key,
    name: row.name,
    data: parseData(row.data),
    enabled: row.enabled === null || row.enabled === undefined ? null : Number(row.enabled) !== 0,
    deleted: Number(row.deleted) !== 0,
    updated_at: row.updated_at,
  };
}

export class SqliteAcquisitionConfigStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(CONFIG_SCHEMA);
  }

  getSourceOverride(source: AcquisitionSourceId): boolean | null {
    const row = this.db.prepare(
      "SELECT enabled FROM acquisition_source_overrides WHERE source=?",
    ).get(source) as { enabled: number } | undefined;
    return row ? Number(row.enabled) !== 0 : null;
  }

  setSourceOverride(source: AcquisitionSourceId, enabled: boolean, updatedAt: string = new Date().toISOString()): void {
    this.db.prepare(`
      INSERT INTO acquisition_source_overrides (source, enabled, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET enabled=excluded.enabled, updated_at=excluded.updated_at
    `).run(source, enabled ? 1 : 0, updatedAt);
  }

  getPreferences(): AcquisitionPreferencesView {
    const row = this.db.prepare(
      "SELECT value FROM acquisition_preferences WHERE key=?",
    ).get("preferences") as { value: string } | undefined;
    if (!row) return { ...DEFAULT_ACQUISITION_PREFERENCES, preferred_industries: [] };
    try {
      const raw = JSON.parse(row.value) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { ...DEFAULT_ACQUISITION_PREFERENCES, preferred_industries: [] };
      }
      const record = raw as Record<string, unknown>;
      const industries = Array.isArray(record.preferred_industries)
        ? [...new Set(record.preferred_industries.filter((item): item is string => typeof item === "string"))]
        : [];
      return {
        preferred_industries: industries,
        expand_cross_industry: typeof record.expand_cross_industry === "boolean" ? record.expand_cross_industry : true,
      };
    } catch {
      return { ...DEFAULT_ACQUISITION_PREFERENCES, preferred_industries: [] };
    }
  }

  setPreferences(preferences: AcquisitionPreferencesView, updatedAt: string = new Date().toISOString()): void {
    this.db.prepare(`
      INSERT INTO acquisition_preferences (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
    `).run("preferences", JSON.stringify(preferences), updatedAt);
  }

  getTenantRow(source_id: string, key: string): AcquisitionTenantRow | null {
    const row = this.db.prepare(
      "SELECT source_id, key, name, data, enabled, deleted, updated_at FROM acquisition_tenants WHERE source_id=? AND key=?",
    ).get(source_id, key) as RawTenantRow | undefined;
    return row ? tenantRowFromSql(row) : null;
  }

  listTenantRows(): AcquisitionTenantRow[] {
    const rows = this.db.prepare(
      "SELECT source_id, key, name, data, enabled, deleted, updated_at FROM acquisition_tenants ORDER BY source_id, key",
    ).all() as RawTenantRow[];
    return rows.map(tenantRowFromSql);
  }

  upsertTenantRow(row: AcquisitionTenantRowInput): void {
    this.db.prepare(`
      INSERT INTO acquisition_tenants (source_id, key, name, data, enabled, deleted, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id, key) DO UPDATE SET
        name=excluded.name,
        data=excluded.data,
        enabled=excluded.enabled,
        deleted=excluded.deleted,
        updated_at=excluded.updated_at
    `).run(
      row.source_id,
      row.key,
      row.name,
      JSON.stringify(row.data),
      row.enabled === null ? null : row.enabled ? 1 : 0,
      row.deleted ? 1 : 0,
      row.updated_at ?? new Date().toISOString(),
    );
  }

  softDeleteCustomTenant(source_id: string, key: string, updatedAt: string = new Date().toISOString()): void {
    this.db.prepare(
      "UPDATE acquisition_tenants SET deleted=1, enabled=0, updated_at=? WHERE source_id=? AND key=?",
    ).run(updatedAt, source_id, key);
  }
}

export type AcquisitionConfigConsent = ConsentStore | (() => boolean | Promise<boolean>) | null;

export interface AcquisitionConfigServiceOptions {
  db: DatabaseSync;
  /** Consent store (companion), agreed-boolean loader, or null. */
  consent: AcquisitionConfigConsent;
  state: AcquisitionStateStore;
  /** Effective enabled resolver; defaults to env override > persisted toggle > default. */
  sourceEnabled?: (id: AcquisitionSourceId) => boolean;
  /** Runtime sources (e.g. acquisition.sources()) for `ready`; defaults to static definitions ready=false. */
  sourceList?: () => AcquisitionSource[];
  /** Curated industries + built-in tenant directory + URL parser (Part B-4b). */
  catalog?: AcquisitionCatalogProvider;
  env?: NodeJS.ProcessEnv;
  now?: () => string;
  /** Reuse a store already created on the same db (server constructs one before the runtime). */
  store?: SqliteAcquisitionConfigStore;
}

const KEY_PATTERN = /^[^\s\x00-\x1f]+$/u;
const OPTIONAL_TENANT_FIELDS = ["slug", "org", "siteId", "site", "host", "region"] as const;

function assertValidTenantKey(key: string): void {
  if (!key || key.length > 256 || !KEY_PATTERN.test(key)) {
    throw new CoreError("企业标识 key 不合法", "invalid");
  }
}

function optionalStringField(input: Record<string, unknown>, field: string, label: string): string | undefined {
  const value = input[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new CoreError(`${label} 要是字符串`, "invalid");
  const trimmed = value.trim();
  return trimmed || undefined;
}

function deriveTenantKey(
  source_id: AcquisitionSourceId,
  fields: { slug?: string; org?: string; siteId?: string; site?: string; host?: string },
): string {
  if (source_id === "ats_workday") {
    if (fields.slug && fields.site) return `${fields.slug}:${fields.site}`;
    if (fields.slug) return fields.slug;
  }
  if (source_id === "ats_smartrecruiters") {
    if (fields.org && fields.siteId) return `${fields.org}/${fields.siteId}`;
    if (fields.org) return fields.org;
    if (fields.siteId) return fields.siteId;
  }
  if (fields.slug) return fields.slug;
  if (fields.org && fields.siteId) return `${fields.org}/${fields.siteId}`;
  return fields.org ?? fields.siteId ?? fields.site ?? fields.host ?? "";
}

function textValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function catalogTenantView(entry: AcquisitionCatalogEntry, row: AcquisitionTenantRow | null): AcquisitionTenantView {
  if (!isAcquisitionSourceId(entry.source_id)) throw new CoreError("未知采集来源", "invalid");
  const overrideActive = row !== null && row.data.custom !== true;
  const enabled = overrideActive && row.enabled !== null ? row.enabled : true;
  const name = overrideActive && row.name ? row.name : entry.name;
  const view: AcquisitionTenantView = {
    source_id: entry.source_id,
    key: entry.key,
    name,
    ...(entry.industry ? { industry: entry.industry } : {}),
    custom: false,
    enabled,
    last_verified_at: entry.last_verified_at || null,
  };
  for (const field of OPTIONAL_TENANT_FIELDS) {
    const value = entry[field];
    if (value) view[field] = value;
  }
  return view;
}

function customTenantView(row: AcquisitionTenantRow): AcquisitionTenantView {
  if (!isAcquisitionSourceId(row.source_id)) throw new CoreError("未知采集来源", "invalid");
  const data = row.data;
  const industry = textValue(data.industry);
  const view: AcquisitionTenantView = {
    source_id: row.source_id,
    key: row.key,
    name: row.name ?? textValue(data.name) ?? row.key,
    ...(industry ? { industry } : {}),
    custom: true,
    enabled: row.enabled !== false,
    last_verified_at: null,
  };
  for (const field of OPTIONAL_TENANT_FIELDS) {
    const value = textValue(data[field]);
    if (value) view[field] = value;
  }
  return view;
}

export class SqliteAcquisitionConfigService implements AcquisitionConfigService {
  private readonly store: SqliteAcquisitionConfigStore;
  private readonly now: () => string;

  constructor(private readonly options: AcquisitionConfigServiceOptions) {
    this.store = options.store ?? new SqliteAcquisitionConfigStore(options.db);
    this.now = options.now ?? (() => new Date().toISOString());
  }

  isSourceEnabled(id: AcquisitionSourceId): boolean {
    if (this.options.sourceEnabled) return this.options.sourceEnabled(id);
    return effectiveSourceEnabled(id, this.store, this.options.env ?? process.env);
  }

  private catalogProvider(): AcquisitionCatalogProvider {
    return this.options.catalog ?? defaultAcquisitionCatalog();
  }

  private catalogIndustries(): Array<{ id: string; label: string }> {
    let list: unknown;
    try {
      list = this.catalogProvider().industries();
    } catch {
      list = null;
    }
    const out: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();
    if (Array.isArray(list)) {
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const record = item as Record<string, unknown>;
        const id = typeof record.id === "string" ? record.id.trim() : "";
        const label = typeof record.label === "string" ? record.label.trim() : "";
        if (!id || !label || seen.has(id)) continue;
        seen.add(id);
        out.push({ id, label });
      }
    }
    if (out.length) return out;
    return DEFAULT_ACQUISITION_INDUSTRIES.map((industry) => ({ ...industry }));
  }

  private catalogEntries(): AcquisitionCatalogEntry[] {
    let list: unknown;
    try {
      list = this.catalogProvider().entries();
    } catch {
      list = null;
    }
    if (!Array.isArray(list)) return [];
    const out: AcquisitionCatalogEntry[] = [];
    const seen = new Set<string>();
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      if (typeof record.source_id !== "string" || !isAcquisitionSourceId(record.source_id)) continue;
      const key = typeof record.key === "string" ? record.key.trim() : "";
      if (!key) continue;
      const dedupe = `${record.source_id}\0${key}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      const entry: AcquisitionCatalogEntry = {
        source_id: record.source_id,
        key,
        name: textValue(record.name) ?? key,
        industry: textValue(record.industry) ?? "",
        last_verified_at: typeof record.last_verified_at === "string" ? record.last_verified_at : "",
      };
      for (const field of OPTIONAL_TENANT_FIELDS) {
        const value = textValue(record[field]);
        if (value) entry[field] = value;
      }
      out.push(entry);
    }
    return out;
  }

  private async consentAgreed(): Promise<boolean> {
    const consent = this.options.consent;
    if (!consent) return false;
    try {
      if (typeof consent === "function") return Boolean(await consent());
      const record: ConsentRecord | null = await consent.load();
      return consentStatus(record).agreed === true;
    } catch {
      return false;
    }
  }

  private runtimeSourcesById(): Map<AcquisitionSourceId, AcquisitionSource> {
    let list: AcquisitionSource[] | null = null;
    if (this.options.sourceList) {
      try {
        list = this.options.sourceList();
      } catch {
        list = null;
      }
    }
    return new Map((list ?? []).map((source) => [source.id, source]));
  }

  private async safeListStates(): Promise<AcquisitionState[]> {
    try {
      return await this.options.state.list();
    } catch {
      return [];
    }
  }

  private async readBoardTraffic(id: AcquisitionSourceId): Promise<BoardTraffic | null> {
    if (!ACQUISITION_BOARD_IDS.includes(id as BoardLoginSource)) return null;
    const { getBoardTraffic } = this.options.state;
    if (typeof getBoardTraffic !== "function") return null;
    try {
      return await getBoardTraffic.call(this.options.state, id);
    } catch {
      return null;
    }
  }

  private async buildSourceView(
    definition: AcquisitionSource,
    agreed: boolean,
    runtimeReady: boolean,
    state: AcquisitionState | null,
    traffic: BoardTraffic | null,
  ): Promise<AcquisitionSourceConfigView> {
    const id = definition.id;
    const pending = PENDING_VERIFICATION_SOURCE_IDS.includes(id);
    const verification = pending ? "pending_verification" : id === "boss" ? "verified" : undefined;
    return {
      id,
      label: definition.label,
      enabled: this.isSourceEnabled(id),
      default_enabled: definition.default_enabled,
      requires_login: definition.requires_login,
      ready: runtimeReady,
      note: definition.note,
      ...(verification ? { verification_status: verification } : {}),
      badges: pending ? [PENDING_VERIFICATION_BADGE] : [],
      consent_required: definition.requires_login,
      consent_agreed: agreed,
      manual_resume_required: traffic?.manual_resume_required === true,
      locked_until: state?.risk_locked_until ?? null,
      daily_ops: traffic?.daily_ops ?? 0,
      daily_day: traffic?.daily_day ?? "",
      daily_limit: definition.requires_login ? DEFAULT_BOARD_DAILY_LIMIT : 0,
    };
  }

  private async sourceView(id: AcquisitionSourceId, agreed?: boolean): Promise<AcquisitionSourceConfigView> {
    const definition = listAcquisitionSources().find((source) => source.id === id);
    if (!definition) throw new CoreError(`未知采集来源：${id}`, "invalid");
    const consentAgreed = agreed ?? await this.consentAgreed();
    const states = await this.safeListStates();
    const state = states.find((item) => item.source === id) ?? null;
    const runtime = this.runtimeSourcesById().get(id);
    const traffic = await this.readBoardTraffic(id);
    return this.buildSourceView(definition, consentAgreed, runtime ? runtime.ready : definition.ready, state, traffic);
  }

  async view(): Promise<AcquisitionConfigView> {
    const agreed = await this.consentAgreed();
    const states = await this.safeListStates();
    const stateBySource = new Map(states.map((state) => [state.source, state]));
    const runtimeById = this.runtimeSourcesById();
    const sources: AcquisitionSourceConfigView[] = [];
    for (const definition of listAcquisitionSources()) {
      const runtime = runtimeById.get(definition.id);
      const traffic = await this.readBoardTraffic(definition.id);
      sources.push(await this.buildSourceView(
        definition,
        agreed,
        runtime ? runtime.ready : definition.ready,
        stateBySource.get(definition.id) ?? null,
        traffic,
      ));
    }
    return {
      sources,
      preferences: this.store.getPreferences(),
      industries: this.catalogIndustries(),
      tenants: this.listTenants(),
      consent: { agreed },
    };
  }

  async setSourceEnabled(id: AcquisitionSourceId, enabled: boolean): Promise<AcquisitionSourceConfigView> {
    if (!isAcquisitionSourceId(id)) throw new CoreError(`未知采集来源：${String(id)}`, "invalid");
    if (typeof enabled !== "boolean") throw new CoreError("enabled 要是布尔值", "invalid");
    const definition = sourceDefinition(id);
    if (!definition) throw new CoreError(`未知采集来源：${id}`, "invalid");
    const agreed = await this.consentAgreed();
    if (enabled && definition.requires_login && !agreed) {
      throw new CoreError(CONSENT_NOT_AGREED, "forbidden");
    }
    this.store.setSourceOverride(id, enabled, this.now());
    return this.sourceView(id, agreed);
  }

  async setPreferences(preferences: AcquisitionPreferencesView): Promise<AcquisitionPreferencesView> {
    const input: unknown = preferences;
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new CoreError("偏好设置要是对象", "invalid");
    }
    const record = input as Record<string, unknown>;
    if (!Array.isArray(record.preferred_industries)) {
      throw new CoreError("preferred_industries 要是字符串数组", "invalid");
    }
    const known = new Set<string>([
      ...DEFAULT_ACQUISITION_INDUSTRIES.map((industry) => industry.id),
      ...this.catalogIndustries().map((industry) => industry.id),
    ]);
    const seen = new Set<string>();
    const preferred: string[] = [];
    for (const item of record.preferred_industries) {
      if (typeof item !== "string") throw new CoreError("preferred_industries 只能包含字符串", "invalid");
      const id = item.trim();
      if (!id || !known.has(id)) throw new CoreError(`未知行业：${item}`, "invalid");
      if (seen.has(id)) continue;
      seen.add(id);
      preferred.push(id);
    }
    if (typeof record.expand_cross_industry !== "boolean") {
      throw new CoreError("expand_cross_industry 要是布尔值", "invalid");
    }
    const next: AcquisitionPreferencesView = {
      preferred_industries: preferred,
      expand_cross_industry: record.expand_cross_industry,
    };
    this.store.setPreferences(next, this.now());
    return next;
  }

  parseUrl(url: string): ParsedAcquisitionTenant | null {
    if (typeof url !== "string") return null;
    const trimmed = url.trim();
    if (!trimmed) return null;
    let parsed: unknown;
    try {
      parsed = this.catalogProvider().parseUrl(trimmed);
    } catch (cause) {
      if (isCoreError(cause)) throw cause;
      return null;
    }
    if (parsed === null || parsed === undefined) return null;
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new CoreError("无法识别这个招聘页链接", "invalid");
    }
    const record = parsed as Record<string, unknown>;
    const sourceId = record.source_id;
    if (typeof sourceId !== "string" || !isAcquisitionSourceId(sourceId)) {
      throw new CoreError("无法识别这个招聘页链接：来源不受支持", "invalid");
    }
    const key = typeof record.key === "string" ? record.key.trim() : "";
    if (!key) throw new CoreError("无法识别这个招聘页链接：缺少企业标识", "invalid");
    assertValidTenantKey(key);
    if (!record.tenant || typeof record.tenant !== "object" || Array.isArray(record.tenant)) {
      throw new CoreError("无法识别这个招聘页链接：租户信息无效", "invalid");
    }
    let name: string | undefined;
    if (record.name !== undefined && record.name !== null) {
      if (typeof record.name !== "string") {
        throw new CoreError("无法识别这个招聘页链接：企业名称无效", "invalid");
      }
      name = record.name.trim() || undefined;
    }
    return {
      source_id: sourceId,
      key,
      ...(name ? { name } : {}),
      tenant: { ...(record.tenant as Record<string, unknown>) },
    };
  }

  async addTenant(input: Record<string, unknown>): Promise<AcquisitionTenantView> {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new CoreError("请求体要是 JSON 对象", "invalid");
    }
    const sourceRaw = input.source_id;
    if (!isAcquisitionSourceId(sourceRaw)) throw new CoreError("请选择有效的采集来源", "invalid");
    const source_id = sourceRaw;
    const fields = {
      slug: optionalStringField(input, "slug", "slug"),
      org: optionalStringField(input, "org", "org"),
      siteId: optionalStringField(input, "siteId", "siteId"),
      site: optionalStringField(input, "site", "site"),
      host: optionalStringField(input, "host", "host"),
      region: optionalStringField(input, "region", "region"),
      industry: optionalStringField(input, "industry", "industry"),
    };
    let name: string | undefined;
    if (input.name !== undefined && input.name !== null) {
      if (typeof input.name !== "string") throw new CoreError("企业名称要是字符串", "invalid");
      name = input.name.trim();
      if (!name) throw new CoreError("企业名称不能为空", "invalid");
    }
    if (input.key !== undefined && input.key !== null && typeof input.key !== "string") {
      throw new CoreError("企业标识 key 要是字符串", "invalid");
    }
    const explicitKey = typeof input.key === "string" ? input.key.trim() : "";
    const key = explicitKey || deriveTenantKey(source_id, fields);
    if (!key) throw new CoreError("缺少企业标识 key", "invalid");
    assertValidTenantKey(key);
    if (this.catalogEntries().some((entry) => entry.source_id === source_id && entry.key === key)) {
      throw new CoreError("该企业已在目录中，直接开启即可", "conflict");
    }
    const existing = this.store.getTenantRow(source_id, key);
    if (existing && !existing.deleted) throw new CoreError("已经订阅过这个企业", "conflict");
    const validationInput: Record<string, unknown> = { ...input };
    for (const field of ["industry", ...OPTIONAL_TENANT_FIELDS] as const) {
      if (fields[field] === undefined) delete validationInput[field];
      else validationInput[field] = fields[field];
    }
    if (name !== undefined) validationInput.name = name;
    else delete validationInput.name;
    const validated = validateTenantFields(source_id, validationInput);
    if (!validated.ok) throw new CoreError(validated.error, "invalid");
    const validatedFields = validated.value.fields;
    const displayName = validated.value.name ?? validatedFields.slug ?? validatedFields.org ?? key;
    const data: Record<string, unknown> = { custom: true };
    for (const field of OPTIONAL_TENANT_FIELDS) {
      const value = validatedFields[field];
      if (value) data[field] = value;
    }
    if (validated.value.industry) data.industry = validated.value.industry;
    this.store.upsertTenantRow({
      source_id,
      key,
      name: displayName,
      data,
      enabled: true,
      deleted: false,
      updated_at: this.now(),
    });
    return customTenantView(this.store.getTenantRow(source_id, key)!);
  }

  async updateTenant(source_id: AcquisitionSourceId, key: string, patch: Record<string, unknown>): Promise<AcquisitionTenantView> {
    if (!isAcquisitionSourceId(source_id)) throw new CoreError("请选择有效的采集来源", "invalid");
    const tenantKey = typeof key === "string" ? key.trim() : "";
    assertValidTenantKey(tenantKey);
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new CoreError("请求体要是 JSON 对象", "invalid");
    }
    let enabled: boolean | undefined;
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== "boolean") throw new CoreError("enabled 要是布尔值", "invalid");
      enabled = patch.enabled;
    }
    let name: string | undefined;
    if (patch.name !== undefined) {
      if (typeof patch.name !== "string") throw new CoreError("企业名称要是字符串", "invalid");
      name = patch.name.trim();
      if (!name) throw new CoreError("企业名称不能为空", "invalid");
      if (name.length > 120) throw new CoreError("企业名称不能超过 120 个字符", "invalid");
    }
    if (enabled === undefined && name === undefined) throw new CoreError("没有可更新的字段", "invalid");
    const now = this.now();
    const catalogEntry = this.catalogEntries().find((entry) => entry.source_id === source_id && entry.key === tenantKey);
    const row = this.store.getTenantRow(source_id, tenantKey);
    if (catalogEntry) {
      const overrideActive = row !== null && row.data.custom !== true;
      const nextEnabled = enabled ?? (overrideActive ? row.enabled : null);
      const nextName = name ?? (overrideActive ? row.name : null);
      this.store.upsertTenantRow({
        source_id,
        key: tenantKey,
        name: nextName,
        data: {},
        enabled: nextEnabled,
        deleted: false,
        updated_at: now,
      });
      return catalogTenantView(catalogEntry, this.store.getTenantRow(source_id, tenantKey));
    }
    if (!row || row.deleted || row.data.custom !== true) throw new CoreError("找不到这个企业订阅", "not_found");
    const nextEnabled = enabled ?? (row.enabled ?? true);
    const nextName = name ?? row.name ?? textValue(row.data.name) ?? tenantKey;
    this.store.upsertTenantRow({
      source_id,
      key: tenantKey,
      name: nextName,
      data: { ...row.data, custom: true },
      enabled: nextEnabled,
      deleted: false,
      updated_at: now,
    });
    return customTenantView(this.store.getTenantRow(source_id, tenantKey)!);
  }

  async deleteTenant(source_id: AcquisitionSourceId, key: string): Promise<void> {
    if (!isAcquisitionSourceId(source_id)) throw new CoreError("请选择有效的采集来源", "invalid");
    const tenantKey = typeof key === "string" ? key.trim() : "";
    assertValidTenantKey(tenantKey);
    const now = this.now();
    const catalogEntry = this.catalogEntries().find((entry) => entry.source_id === source_id && entry.key === tenantKey);
    const row = this.store.getTenantRow(source_id, tenantKey);
    if (catalogEntry) {
      // Built-in directory entry: disable it (effective enabled=false) while keeping it listed
      // so the user can switch it back on; DELETE never destroys catalog definitions.
      this.store.upsertTenantRow({
        source_id,
        key: tenantKey,
        name: row && row.data.custom !== true ? row.name : null,
        data: {},
        enabled: false,
        deleted: false,
        updated_at: now,
      });
      return;
    }
    if (!row || row.deleted || row.data.custom !== true) throw new CoreError("找不到这个企业订阅", "not_found");
    this.store.softDeleteCustomTenant(source_id, tenantKey, now);
  }

  async resumeBoard(id: BoardLoginSource): Promise<{ ok: true; source: AcquisitionSourceConfigView }> {
    if (!ACQUISITION_BOARD_IDS.includes(id)) throw new CoreError(`不支持的登录态来源：${String(id)}`, "invalid");
    const now = this.now();
    const state = this.options.state;
    const current = await state.get(id);
    if (current) {
      await state.put({
        ...current,
        consecutive_failures: 0,
        risk_locked_until: null,
        last_error: "",
        updated_at: now,
      });
    }
    if (typeof state.getBoardTraffic === "function" && typeof state.putBoardTraffic === "function") {
      const traffic = await state.getBoardTraffic(id);
      await state.putBoardTraffic({
        source: id,
        daily_day: traffic?.daily_day ?? "",
        daily_ops: traffic?.daily_ops ?? 0,
        manual_resume_required: false,
        updated_at: now,
      });
    }
    return { ok: true, source: await this.sourceView(id) };
  }

  /** Merged tenant directory: built-in catalog entries (with persisted overrides) + active custom tenants. */
  listTenants(): AcquisitionTenantView[] {
    const rows = this.store.listTenantRows();
    const rowByKey = new Map(rows.map((row) => [`${row.source_id}\0${row.key}`, row]));
    const seen = new Set<string>();
    const out: AcquisitionTenantView[] = [];
    for (const entry of this.catalogEntries()) {
      if (!isAcquisitionSourceId(entry.source_id)) continue;
      const mapKey = `${entry.source_id}\0${entry.key}`;
      if (seen.has(mapKey)) continue;
      const row = rowByKey.get(mapKey) ?? null;
      if (row && row.deleted && row.data.custom !== true) continue;
      seen.add(mapKey);
      out.push(catalogTenantView(entry, row && row.data.custom === true ? null : row));
    }
    for (const row of rows) {
      if (row.deleted || row.data.custom !== true) continue;
      if (!isAcquisitionSourceId(row.source_id)) continue;
      const mapKey = `${row.source_id}\0${row.key}`;
      if (seen.has(mapKey)) continue;
      seen.add(mapKey);
      out.push(customTenantView(row));
    }
    return out;
  }
}

export function createAcquisitionConfigService(options: AcquisitionConfigServiceOptions): SqliteAcquisitionConfigService {
  return new SqliteAcquisitionConfigService(options);
}
