// =============================================
// OfferU Extension — Background Service Worker
// =============================================
// 存为岗位、smartfill 网申智填与剪贴板等后台能力
// =============================================

import type {
  ExtensionSettings,
  SmartFillAiMapping,
  SmartFillAiSettings,
  SmartFillAiTransform,
  SmartFillCatalogItem,
  SmartFillFieldCandidate,
  SmartFillRuntimeStats,
  SmartFillRunLogEntry,
  Message,
} from "./types.js";
import { copyImageToClipboardViaOffscreen, resolveOffscreenClipboardResult } from "./background/offscreen-clipboard.js";
import { senderOrigin } from "./background/origin.js";
import { handleIngestPair, INGEST_PAIR_MESSAGE } from "./background/ingest-pair.js";
import { SETTINGS_KEY } from "./lib/storage-keys.js";
import { savePageAsJob, showToast, type PageSnapshot, type SavePageResult } from "./background/save-page-job.js";
import { saveListJobs } from "./background/list-jobs.js";
import {
  hasDirectChannelConfig,
  resolveChannelOrder,
  type SmartFillChannel,
} from "./background/smartfill-channel.js";
import {
  buildRuntimeCatalog,
  buildSmartFillCatalogSignature,
  selectAuthoritativeCatalog,
} from "./background/smartfill-catalog-contract.js";
import {
  DEFAULT_OFFERU_SERVER_URL,
  normalizeOfferUServerUrl,
} from "./background/server-url.js";
import {
  advanceApplySessionStep,
  bindApplySessionTab,
  clearApplySession,
  createApplySession,
  getApplySessionForTab,
  type ApplySessionInput,
  type ApplySessionStore,
} from "./background/apply-session.js";
import { handleRelayPort, isOfferUOrigin, relayCapabilities, type RelayPort } from "./background/llm-relay.js";
import { enqueueWebJob, handleMailMessage, isMailMessage, type KeyValueStore, type MailBackgroundDeps } from "./background/mail.js";
import {
  handleReminderAlarm,
  handleReminderMessage,
  handleReminderNotificationClick,
  isReminderMessage,
  recoverAutomationOnStartup,
  type RemindersDeps,
} from "./background/reminders.js";
import { safeExtensionDebugPayload, safeExtensionError } from "./lib/safe-error.js";
import {
  buildSmartFillProfileFieldValues,
  countSmartFillAvailableFields,
  normalizeSmartFillProfile,
  selectCriticalSmartFillProfile,
  type SmartFillProfileFieldValue,
  type SmartFillProfileNormalized,
} from "./background/smartfill-profile.js";

const DEFAULT_SETTINGS: ExtensionSettings = {
  serverUrl: DEFAULT_OFFERU_SERVER_URL,
  ingestToken: "",
};

const SMART_FILL_SETTINGS_KEY = "smartFillSettingsV1";
const SMART_FILL_RUNTIME_KEY = "smartFillRuntimeV1";
const SMART_FILL_MAP_CACHE_KEY = "smartFillAiMapCacheV1";
const SMART_FILL_REQUEST_TIMEOUT_MS = 90000;
const SMART_FILL_MAP_CACHE_TTL_MS = 5 * 60 * 1000;
const SMART_FILL_MAP_CACHE_MAX_ENTRIES = 24;
const SMART_FILL_DEBUG_FLAG_KEY = "smartFillDebug";
const SMART_FILL_DEBUG_CACHE_TTL_MS = 2500;

const DEFAULT_SMART_FILL_SETTINGS: SmartFillAiSettings = {
  enabled: false,
  provider: "openai-compatible",
  baseUrl: "",
  apiKey: "",
  model: "",
  enableFallback: true,
  cacheTtlSeconds: 300,
  cacheMaxEntries: 24,
  cacheCrossDomainReuse: false,
};

interface SmartFillMapCacheEntry {
  key: string;
  createdAt: number;
  expiresAt: number;
  mappings: SmartFillAiMapping[];
  channel: SmartFillChannel;
  fallbackUsed: boolean;
  runId?: string;
}

interface SmartFillMapCacheStore {
  version: number;
  entries: Record<string, SmartFillMapCacheEntry>;
}

let smartFillDebugEnabledCache = false;
let smartFillDebugCacheAt = 0;

// In-memory L1 caches (write-through & invalidated by chrome.storage.onChanged) to avoid
// redundant chrome.storage.local IPC deserialization during rapid SmartFill / popup bursts.
const SETTINGS_CACHE_TTL_MS = 15_000;
let settingsMemoryCache: { value: ExtensionSettings; at: number } | null = null;
let smartFillSettingsMemoryCache: { value: SmartFillAiSettings; at: number } | null = null;
let smartFillMapStoreMemoryCache: SmartFillMapCacheStore | null = null;

if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (SETTINGS_KEY in changes) settingsMemoryCache = null;
    if (SMART_FILL_SETTINGS_KEY in changes) smartFillSettingsMemoryCache = null;
    if (SMART_FILL_MAP_CACHE_KEY in changes) smartFillMapStoreMemoryCache = null;
    if (SMART_FILL_DEBUG_FLAG_KEY in changes) smartFillDebugCacheAt = 0;
  });
}

async function getSettings(): Promise<ExtensionSettings> {
  const now = nowMs();
  if (settingsMemoryCache && (now - settingsMemoryCache.at) < SETTINGS_CACHE_TTL_MS) {
    return settingsMemoryCache.value;
  }
  const result = await chrome.storage.local.get(SETTINGS_KEY);
  const stored = (result[SETTINGS_KEY] as Partial<ExtensionSettings> | undefined) || {};
  const resolved: ExtensionSettings = {
    ...DEFAULT_SETTINGS,
    serverUrl: normalizeOfferUServerUrl(stored.serverUrl),
    ingestToken: typeof stored.ingestToken === "string" ? stored.ingestToken.trim() : "",
  };
  settingsMemoryCache = { value: resolved, at: now };
  return resolved;
}

function sanitizeSmartFillSettings(input: unknown): SmartFillAiSettings {
  if (!input || typeof input !== "object") {
    return { ...DEFAULT_SMART_FILL_SETTINGS };
  }

  const raw = input as Partial<SmartFillAiSettings>;
  const ttl = Number(raw.cacheTtlSeconds);
  const maxEntries = Number(raw.cacheMaxEntries);
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_SMART_FILL_SETTINGS.enabled,
    provider: (raw.provider || DEFAULT_SMART_FILL_SETTINGS.provider || "").trim(),
    baseUrl: (raw.baseUrl || "").trim(),
    apiKey: (raw.apiKey || "").trim(),
    model: (raw.model || "").trim(),
    enableFallback:
      typeof raw.enableFallback === "boolean"
        ? raw.enableFallback
        : DEFAULT_SMART_FILL_SETTINGS.enableFallback,
    cacheTtlSeconds: Number.isFinite(ttl) && ttl > 0 ? Math.round(ttl) : DEFAULT_SMART_FILL_SETTINGS.cacheTtlSeconds,
    cacheMaxEntries: Number.isFinite(maxEntries) && maxEntries > 0 ? Math.round(maxEntries) : DEFAULT_SMART_FILL_SETTINGS.cacheMaxEntries,
    cacheCrossDomainReuse:
      typeof raw.cacheCrossDomainReuse === "boolean"
        ? raw.cacheCrossDomainReuse
        : DEFAULT_SMART_FILL_SETTINGS.cacheCrossDomainReuse,
  };
}

async function getSmartFillSettings(): Promise<SmartFillAiSettings> {
  const now = nowMs();
  if (smartFillSettingsMemoryCache && (now - smartFillSettingsMemoryCache.at) < SETTINGS_CACHE_TTL_MS) {
    return smartFillSettingsMemoryCache.value;
  }
  const result = await chrome.storage.local.get(SMART_FILL_SETTINGS_KEY);
  const resolved = sanitizeSmartFillSettings(result[SMART_FILL_SETTINGS_KEY]);
  smartFillSettingsMemoryCache = { value: resolved, at: now };
  return resolved;
}

function nowMs(): number {
  return Date.now();
}

interface BackendHttpError extends Error {
  status?: number;
  reason?: string;
}

function applySessionArea(): chrome.storage.StorageArea {
  return chrome.storage.session ?? chrome.storage.local;
}

function applySessionStore(): ApplySessionStore {
  const area = applySessionArea();
  return {
    get: async (key) => (await area.get(key))[key],
    set: async (key, value) => { await area.set({ [key]: value }); },
    remove: async (key) => { await area.remove(key); },
  };
}

function smartFillHeaders(
  settings: Pick<ExtensionSettings, "ingestToken">,
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...extra };
  const token = typeof settings.ingestToken === "string" ? settings.ingestToken.trim() : "";
  if (token) headers["x-offeru-ingest-token"] = token;
  return headers;
}

function isBridgeFallbackEligible(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status !== "number") return true; // network / CORS / abort
  return status === 403 || status === 404 || status === 501;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function parseDownloadFileName(disposition: string, fallback: string): string {
  const utf8 = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition)?.[1];
  if (utf8) {
    try {
      const decoded = decodeURIComponent(utf8.trim().replace(/^["']|["']$/g, ""));
      if (decoded) return decoded.slice(0, 160);
    } catch { /* keep fallback */ }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(disposition)?.[1];
  if (plain && plain.trim()) return plain.trim().slice(0, 160);
  return fallback;
}

async function offeruTabsForBridge(): Promise<Array<{ id: number; url: string }>> {
  try {
    const tabs = await chrome.tabs.query({
      url: ["https://offeru.avabbbb.com/*", "http://localhost/*", "http://127.0.0.1/*"],
    });
    const list = tabs
      .filter((tab) => tab.id !== undefined && typeof tab.url === "string")
      .map((tab) => ({ id: tab.id!, url: tab.url! }));
    // Prefer the production web app and the default local web port before other local tabs.
    const score = (url: string): number => {
      try {
        const parsed = new URL(url);
        if (parsed.origin === "https://offeru.avabbbb.com") return 0;
        if (parsed.port === "7410") return 1;
        return 2;
      } catch {
        return 3;
      }
    };
    return list.sort((a, b) => score(a.url) - score(b.url));
  } catch {
    return [];
  }
}

function sendTabMessageWithTimeout(
  tabId: number,
  message: unknown,
  timeoutMs = 4000,
): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: Record<string, unknown> | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    try {
      chrome.tabs.sendMessage(tabId, message, (response: unknown) => {
        void chrome.runtime.lastError;
        done(response && typeof response === "object" ? (response as Record<string, unknown>) : null);
      });
    } catch {
      done(null);
    }
  });
}

async function bridgeToOfferUWebTab(
  type: "OFFERU_SMARTFILL_PROFILE_READ" | "OFFERU_SUBMIT_RECEIPT" | "OFFERU_BOARD_ACTIVITY_SYNC",
  payload: Record<string, unknown>,
  timeoutMs = 3500,
): Promise<Record<string, unknown> | null> {
  const tabs = await offeruTabsForBridge();
  for (const tab of tabs) {
    const reply = await sendTabMessageWithTimeout(tab.id, { type, ...payload }, timeoutMs);
    if (reply && reply.ok) return reply;
  }
  return null;
}

async function fetchProfileViaLocalWebBridge(
  settings: ExtensionSettings,
  resumeId?: number | null,
): Promise<unknown> {
  const reply = await bridgeToOfferUWebTab("OFFERU_SMARTFILL_PROFILE_READ", {
    ...(typeof resumeId === "number" && resumeId > 0 ? { resume_id: resumeId } : {}),
    serverUrl: settings.serverUrl,
  }, 4500);
  if (!reply || !reply.ok || !reply.profile) return null;
  return reply.profile;
}

async function isSmartFillDebugEnabledInBackground(): Promise<boolean> {
  if (nowMs() - smartFillDebugCacheAt < SMART_FILL_DEBUG_CACHE_TTL_MS) {
    return smartFillDebugEnabledCache;
  }
  const result = await chrome.storage.local.get(SMART_FILL_DEBUG_FLAG_KEY);
  const enabled = Boolean(result?.[SMART_FILL_DEBUG_FLAG_KEY]);
  smartFillDebugEnabledCache = enabled;
  smartFillDebugCacheAt = nowMs();
  return enabled;
}

async function logSmartFillBackground(stage: string, payload: unknown): Promise<void> {
  if (!(await isSmartFillDebugEnabledInBackground())) return;
  try {
    // eslint-disable-next-line no-console
    console.groupCollapsed(`[OfferU SmartFill Background] ${stage}`);
    // eslint-disable-next-line no-console
    console.log(safeExtensionDebugPayload(payload));
    // eslint-disable-next-line no-console
    console.groupEnd();
  } catch {
    // ignore debug logging errors
  }
}

function simpleHash(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function buildSmartFillMapCacheKey(
  pageStructureSig: string,
  profileSig: string,
  modelSig: string,
  adapterId: string,
): string {
  return simpleHash([
    pageStructureSig,
    profileSig,
    modelSig,
    adapterId || "unknown",
  ].join("##"));
}

function buildSmartFillModelSignature(settings: SmartFillAiSettings): string {
  return simpleHash([
    settings.provider,
    settings.model,
    settings.baseUrl,
    settings.enableFallback ? "1" : "0",
  ].join("::"));
}

function buildSmartFillAdapterHint(fields: SmartFillFieldCandidate[]): string {
  const signatures = fields
    .map((field) => field.canonicalFieldKey || "")
    .filter(Boolean)
    .join("||")
    .toLowerCase();
  if (signatures.includes("feishu")) return "feishu";
  if (signatures.includes("beisen")) return "beisen";
  if (signatures.includes("dayee")) return "dayee";
  if (signatures.includes("moka")) return "moka";
  if (signatures.includes("self-built")) return "self-built";
  return "unknown";
}

function buildSmartFillPageStructureSignature(fields: SmartFillFieldCandidate[]): string {
  const compact = fields
    .map((field) => [
      field.fieldId,
      field.canonicalFieldKey || "",
      field.label || "",
      field.level1Title || "",
      field.level2Title || "",
      field.repeatGroupIndex ? String(field.repeatGroupIndex) : "",
      field.structureToken || "",
      field.qualifiedLabel || "",
      field.placeholder || "",
      field.name || "",
      field.inputType || "",
      field.required ? "1" : "0",
      field.options.join("|"),
    ].join("::"))
    .join("||");
  return simpleHash(compact);
}

function resolveSmartFillCacheScope(
  settings: SmartFillAiSettings,
  pageUrl?: string,
): string {
  const text = (pageUrl || "").trim();
  try {
    const parsed = new URL(text);
    if (settings.cacheCrossDomainReuse) {
      return `domain:${parsed.hostname || "unknown"}`;
    }
    return `origin:${parsed.origin || "unknown"}`;
  } catch {
    return settings.cacheCrossDomainReuse ? "domain:unknown" : "origin:unknown";
  }
}

function resolveSmartFillCacheTtlMs(settings: SmartFillAiSettings): number {
  const ttlSeconds = Number(settings.cacheTtlSeconds || 0);
  if (Number.isFinite(ttlSeconds) && ttlSeconds > 0) {
    return Math.max(30, Math.round(ttlSeconds)) * 1000;
  }
  return SMART_FILL_MAP_CACHE_TTL_MS;
}

function resolveSmartFillCacheMaxEntries(settings: SmartFillAiSettings): number {
  const maxEntries = Number(settings.cacheMaxEntries || 0);
  if (Number.isFinite(maxEntries) && maxEntries > 0) {
    return Math.max(8, Math.round(maxEntries));
  }
  return SMART_FILL_MAP_CACHE_MAX_ENTRIES;
}

function isSmartFillAiRuntimeEnabled(settings: SmartFillAiSettings): boolean {
  return Boolean(settings.enabled || hasDirectChannelConfig(settings));
}

function sanitizeSmartFillMapCacheStore(input: unknown): SmartFillMapCacheStore {
  if (!input || typeof input !== "object") {
    return { version: 1, entries: {} };
  }
  const raw = input as Partial<SmartFillMapCacheStore>;
  const entriesRaw = raw.entries && typeof raw.entries === "object" ? raw.entries : {};
  const entries: Record<string, SmartFillMapCacheEntry> = {};
  for (const [key, value] of Object.entries(entriesRaw)) {
    if (!value || typeof value !== "object") continue;
    const row = value as Partial<SmartFillMapCacheEntry>;
    const createdAt = Number(row.createdAt);
    const expiresAt = Number(row.expiresAt);
    const channel = row.channel === "backend" ? "backend" : row.channel === "plugin-direct" ? "plugin-direct" : null;
    if (!channel || !Number.isFinite(createdAt) || !Number.isFinite(expiresAt)) continue;
    entries[key] = {
      key,
      createdAt,
      expiresAt,
      mappings: Array.isArray(row.mappings) ? row.mappings : [],
      channel,
      fallbackUsed: Boolean(row.fallbackUsed),
      runId: typeof row.runId === "string" ? row.runId : undefined,
    };
  }
  return {
    version: 1,
    entries,
  };
}

async function getSmartFillMapCacheStore(): Promise<SmartFillMapCacheStore> {
  if (smartFillMapStoreMemoryCache) {
    return smartFillMapStoreMemoryCache;
  }
  const result = await chrome.storage.local.get(SMART_FILL_MAP_CACHE_KEY);
  const sanitized = sanitizeSmartFillMapCacheStore(result[SMART_FILL_MAP_CACHE_KEY]);
  smartFillMapStoreMemoryCache = sanitized;
  return sanitized;
}

function pruneSmartFillMapCacheEntries(
  entries: Record<string, SmartFillMapCacheEntry>,
  maxEntries: number,
): Record<string, SmartFillMapCacheEntry> {
  const now = nowMs();
  const alive = Object.values(entries)
    .filter((item) => item.expiresAt > now)
    .sort((a, b) => b.createdAt - a.createdAt);
  const trimmed = alive.slice(0, maxEntries);
  const next: Record<string, SmartFillMapCacheEntry> = {};
  for (const item of trimmed) {
    next[item.key] = item;
  }
  return next;
}

async function readSmartFillMapCache(
  key: string,
  settings: SmartFillAiSettings,
): Promise<SmartFillMapCacheEntry | null> {
  const store = await getSmartFillMapCacheStore();
  const entry = store.entries[key];
  if (!entry) return null;
  if (entry.expiresAt <= nowMs()) {
    const nextEntries = { ...store.entries };
    delete nextEntries[key];
    const maxEntries = resolveSmartFillCacheMaxEntries(settings);
    const nextStore: SmartFillMapCacheStore = { version: 1, entries: pruneSmartFillMapCacheEntries(nextEntries, maxEntries) };
    smartFillMapStoreMemoryCache = nextStore;
    await chrome.storage.local.set({ [SMART_FILL_MAP_CACHE_KEY]: nextStore });
    return null;
  }
  return entry;
}

async function writeSmartFillMapCache(
  key: string,
  settings: SmartFillAiSettings,
  payload: {
    mappings: SmartFillAiMapping[];
    channel: SmartFillChannel;
    fallbackUsed: boolean;
    runId?: string;
  },
): Promise<void> {
  const store = await getSmartFillMapCacheStore();
  const now = nowMs();
  const ttlMs = resolveSmartFillCacheTtlMs(settings);
  const maxEntries = resolveSmartFillCacheMaxEntries(settings);
  const nextEntries = {
    ...store.entries,
    [key]: {
      key,
      createdAt: now,
      expiresAt: now + ttlMs,
      mappings: payload.mappings,
      channel: payload.channel,
      fallbackUsed: payload.fallbackUsed,
      runId: payload.runId,
    },
  };
  const nextStore: SmartFillMapCacheStore = {
    version: 1,
    entries: pruneSmartFillMapCacheEntries(nextEntries, maxEntries),
  };
  smartFillMapStoreMemoryCache = nextStore;
  await chrome.storage.local.set({ [SMART_FILL_MAP_CACHE_KEY]: nextStore });
}

async function saveSmartFillSettings(settings: SmartFillAiSettings): Promise<void> {
  const sanitized = sanitizeSmartFillSettings(settings);
  smartFillSettingsMemoryCache = { value: sanitized, at: nowMs() };
  await chrome.storage.local.set({ [SMART_FILL_SETTINGS_KEY]: sanitized });
}

async function saveSmartFillRuntime(stats: SmartFillRuntimeStats): Promise<void> {
  await chrome.storage.local.set({ [SMART_FILL_RUNTIME_KEY]: stats });
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "";
  return trimmed.replace(/\/+$/, "");
}

function parseJsonPayload(input: string): Record<string, unknown> | null {
  if (!input) return null;
  const text = input.trim();
  if (!text) return null;

  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    // continue
  }

  const match = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (match?.[1]) {
    try {
      return JSON.parse(match[1]) as Record<string, unknown>;
    } catch {
      // continue
    }
  }

  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  return null;
}

async function fetchJsonWithTimeout<T>(
  url: string,
  init: RequestInit = {},
  timeoutMs = SMART_FILL_REQUEST_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...init,
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) {
      const errorId = response.headers.get("X-OfferU-Error-Id")?.trim();
      let detail = "";
      let reason = "";
      try {
        const body = (await response.json()) as { detail?: unknown; error?: unknown; reason?: unknown };
        const candidate = typeof body?.detail === "string" ? body.detail : typeof body?.error === "string" ? body.error : "";
        if (candidate) detail = candidate.slice(0, 300);
        if (typeof body?.reason === "string") reason = body.reason;
      } catch { /* non-JSON error body */ }
      const message = detail || (errorId ? `HTTP ${response.status}（错误 ID: ${errorId}）` : `HTTP ${response.status}`);
      const error = new Error(message) as BackendHttpError;
      error.status = response.status;
      if (reason) error.reason = reason;
      throw error;
    }
    return (await response.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchSmartFillProfilePayload(resumeId?: number | null): Promise<SmartFillProfileNormalized> {
  const settings = await getSettings();
  const base = settings.serverUrl.replace(/\/+$/, "");
  const profileUrl = typeof resumeId === "number" && resumeId > 0
    ? `${base}/api/profile?_ts=${Date.now()}&resume_id=${resumeId}`
    : `${base}/api/profile?_ts=${Date.now()}`;
  let rawProfile: unknown;
  try {
    rawProfile = await fetchJsonWithTimeout<unknown>(
      profileUrl,
      {
        method: "GET",
        cache: "no-store",
        headers: smartFillHeaders(settings, {
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
        }),
      },
    );
  } catch (localError) {
    if (!isBridgeFallbackEligible(localError)) throw localError;
    const bridged = await fetchProfileViaLocalWebBridge(settings, resumeId).catch(() => null);
    if (bridged === null) throw localError;
    rawProfile = bridged;
  }
  const normalized = normalizeSmartFillProfile(rawProfile);
  const availableCount = countSmartFillAvailableFields(normalized);
  if (availableCount <= 0) {
    throw new Error("未读取到可用于智填的档案数据");
  }
  return normalized;
}

async function fetchSmartFillProfileContext(): Promise<{
  profile: SmartFillProfileNormalized;
  profileValues: SmartFillProfileFieldValue[];
}> {
  const profile = await fetchSmartFillProfilePayload();
  const profileValues = buildSmartFillProfileFieldValues(profile);
  if (profileValues.length <= 0) {
    throw new Error("未读取到可用于智填的档案数据");
  }
  return { profile, profileValues };
}

function normalizeApplyHandoff(raw: unknown): { ok: true; value: ApplySessionInput & { url: string } } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "投递上下文无效" };
  const body = raw as Record<string, unknown>;
  const jobId = Number(body.job_id);
  if (!Number.isFinite(jobId) || jobId <= 0) return { ok: false, error: "job_id 无效" };
  const url = typeof body.url === "string" ? body.url.trim() : "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false, error: "官网链接无效" };
  } catch {
    return { ok: false, error: "官网链接无效" };
  }
  const resumeIdRaw = body.resume_id === null || body.resume_id === undefined ? null : Number(body.resume_id);
  const resumeId = resumeIdRaw !== null && Number.isFinite(resumeIdRaw) && resumeIdRaw > 0 ? Math.trunc(resumeIdRaw) : null;
  const resumePdfRaw = typeof body.resume_pdf_url === "string" ? body.resume_pdf_url.trim() : "";
  const resolvedPdf = resumePdfRaw || (resumeId ? `/api/resume/${resumeId}/pdf` : "");
  return {
    ok: true,
    value: {
      job_id: Math.trunc(jobId),
      company: typeof body.company === "string" ? body.company : "",
      title: typeof body.title === "string" ? body.title : "",
      url,
      resume_id: resumeId,
      resume_title: typeof body.resume_title === "string" ? body.resume_title : null,
      resume_pdf_url: resolvedPdf || null,
    },
  };
}

async function handleApplyHandoffMessage(
  message: Record<string, unknown>,
  sender: chrome.runtime.MessageSender,
): Promise<{ ok: boolean; error?: string; sessionId?: string; tabId?: number | null }> {
  if (sender.id !== chrome.runtime.id) return { ok: false, error: "来源不被允许" };
  if (!isOfferUOrigin(senderOrigin(sender))) return { ok: false, error: "只接受 OfferU 网页的投递交接" };
  const parsed = normalizeApplyHandoff(message.handoff);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const settings = await getSettings();
  const now = Date.now();
  let record;
  try {
    record = await createApplySession(parsed.value, {
      store: applySessionStore(),
      tabId: null,
      now,
      serverUrl: settings.serverUrl,
    });
  } catch (error) {
    return { ok: false, error: safeExtensionError(error, "记录投递上下文失败") };
  }
  let tabId: number | null = null;
  try {
    const created = await chrome.tabs.create({ url: parsed.value.url, active: true });
    tabId = typeof created?.id === "number" ? created.id : null;
  } catch (error) {
    return { ok: false, error: safeExtensionError(error, "打开官网失败") };
  }
  if (tabId !== null) {
    await bindApplySessionTab(applySessionStore(), record.session.sessionId, tabId, now).catch(() => null);
  }
  return { ok: true, sessionId: record.session.sessionId, tabId };
}

async function submitReceiptWithFallback(
  receipt: unknown,
  tabId: number | null,
): Promise<Record<string, unknown>> {
  const settings = await getSettings();
  try {
    const result = await fetchJsonWithTimeout<Record<string, unknown>>(
      `${settings.serverUrl}/api/companion/submit/receipt`,
      {
        method: "POST",
        headers: smartFillHeaders(settings, { "x-offeru-actor": encodeURIComponent("插件") }),
        body: JSON.stringify(receipt ?? {}),
      },
      15000,
    );
    if (tabId !== null) await clearApplySession(applySessionStore(), tabId).catch(() => false);
    return { ok: true, ...result };
  } catch (localError) {
    if (isBridgeFallbackEligible(localError)) {
      const bridged = await bridgeToOfferUWebTab("OFFERU_SUBMIT_RECEIPT", { receipt }, 4500).catch(() => null);
      if (bridged && bridged.ok) {
        if (tabId !== null) await clearApplySession(applySessionStore(), tabId).catch(() => false);
        const result = bridged.result && typeof bridged.result === "object"
          ? bridged.result as Record<string, unknown>
          : bridged;
        return { ok: true, ...result };
      }
    }
    return { ok: false, error: safeExtensionError(localError, "记录投递回执失败") };
  }
}

async function syncBoardActivityWithFallback(items: unknown): Promise<Record<string, unknown>> {
  const settings = await getSettings();
  try {
    const result = await fetchJsonWithTimeout<Record<string, unknown>>(
      `${settings.serverUrl}/api/boards/sync-status`,
      {
        method: "POST",
        headers: smartFillHeaders(settings, { "x-offeru-actor": encodeURIComponent("插件") }),
        body: JSON.stringify({ items }),
      },
      15000,
    );
    return { ok: true, ...result };
  } catch (localError) {
    if (isBridgeFallbackEligible(localError)) {
      const bridged = await bridgeToOfferUWebTab("OFFERU_BOARD_ACTIVITY_SYNC", { items }, 4500).catch(() => null);
      if (bridged && bridged.ok) {
        const result = bridged.result && typeof bridged.result === "object"
          ? bridged.result as Record<string, unknown>
          : bridged;
        return { ok: true, ...result };
      }
    }
    return { ok: false, error: safeExtensionError(localError, "同步站内进度失败") };
  }
}

async function fetchResumePdfPayload(resumeId: number): Promise<Record<string, unknown>> {
  const settings = await getSettings();
  if (!Number.isFinite(resumeId) || resumeId <= 0) return { ok: false, error: "没有绑定简历" };
  try {
    const headers: Record<string, string> = {};
    if (settings.ingestToken) headers["x-offeru-ingest-token"] = settings.ingestToken;
    const response = await fetch(`${settings.serverUrl}/api/resume/${Math.trunc(resumeId)}/pdf`, {
      method: "GET",
      headers,
      redirect: "error",
    });
    if (!response.ok) {
      let detail = "";
      try {
        const body = (await response.json()) as { detail?: unknown };
        if (typeof body?.detail === "string") detail = body.detail;
      } catch { /* binary or empty */ }
      return { ok: false, status: response.status, error: detail || `HTTP ${response.status}` };
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!bytes.length) return { ok: false, error: "简历 PDF 是空的" };
    const disposition = response.headers.get("content-disposition") || "";
    const fileName = parseDownloadFileName(disposition, `OfferU_Resume_${Math.trunc(resumeId)}.pdf`);
    return {
      ok: true,
      base64: bytesToBase64(bytes),
      fileName,
      contentType: response.headers.get("content-type") || "application/pdf",
    };
  } catch (error) {
    return { ok: false, error: safeExtensionError(error, "下载简历 PDF 失败") };
  }
}

async function ensureHostPermissionForUrl(url: string): Promise<void> {
  const baseUrl = normalizeBaseUrl(url);
  if (!baseUrl) return;

  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return;
  }

  const originPattern = `${parsed.protocol}//${parsed.host}/*`;
  const chromeWithPermissions = chrome as typeof chrome & {
    permissions?: {
      contains: (permissions: { origins?: string[] }) => Promise<boolean>;
      request: (permissions: { origins?: string[] }) => Promise<boolean>;
    };
  };

  if (!chromeWithPermissions.permissions) return;
  const hasPermission = await chromeWithPermissions.permissions.contains({ origins: [originPattern] });
  if (!hasPermission) {
    throw new Error("未授予目标 AI 服务地址权限，请在插件设置中点击“检查连接”重新授权");
  }
}

function parseAiMappings(
  payload: unknown,
  source: "plugin-direct" | "backend",
  fields: SmartFillFieldCandidate[],
): SmartFillAiMapping[] {
  const fieldSet = new Set(fields.map((field) => field.fieldId));
  if (!payload || typeof payload !== "object") {
    return [];
  }

  const mappings = Array.isArray((payload as { mappings?: unknown[] }).mappings)
    ? ((payload as { mappings?: unknown[] }).mappings as unknown[])
    : [];
  const normalized: SmartFillAiMapping[] = [];

  for (const item of mappings) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const fieldId = String(row.fieldId || "").trim();
    const profilePath = String(row.profilePath || row.sourcePath || row.resumePath || "").trim();
    const catalogKey = String(row.catalogKey || row.key || "").trim();
    const reason = String(row.reason || "").trim();
    const intent = String(row.intent || "").trim();
    const category = String(row.category || "").trim();
    const transform = normalizeAiTransform(row.transform);
    const itemIndexRaw = Number(row.itemIndex);
    const itemIndex = Number.isFinite(itemIndexRaw) && itemIndexRaw > 0 ? Math.round(itemIndexRaw) : undefined;
    const confidenceRaw = Number(row.confidence);
    const confidence = Number.isFinite(confidenceRaw) ? Math.max(0, Math.min(1, confidenceRaw)) : 0;
    if (!fieldId || !fieldSet.has(fieldId)) continue;
    if (!profilePath && !catalogKey) continue;
    normalized.push({
      fieldId,
      profilePath: profilePath || undefined,
      catalogKey: catalogKey || undefined,
      confidence,
      intent: intent || undefined,
      category: category || undefined,
      itemIndex,
      reason,
      transform,
      source,
    });
  }

  return normalized;
}

function normalizeAiTransform(input: unknown): SmartFillAiTransform | undefined {
  if (!input || typeof input !== "object") return undefined;
  const row = input as Record<string, unknown>;
  const type = String(row.type || "none").trim();
  if (type === "date_part") {
    const part = row.part === "month" || row.part === "day" ? row.part : "year";
    return { type: "date_part", part };
  }
  if (type === "phone_part") {
    return { type: "phone_part", part: row.part === "countryCode" ? "countryCode" : "nationalNumber" };
  }
  if (type === "boolean_choice") {
    return {
      type: "boolean_choice",
      trueValue: String(row.trueValue ?? "是"),
      falseValue: String(row.falseValue ?? "否"),
    };
  }
  if (type === "join") {
    return { type: "join", separator: String(row.separator || ", ") };
  }
  return { type: "none" };
}

async function pluginDirectPing(settings: SmartFillAiSettings): Promise<{ ok: true }> {
  const baseUrl = normalizeBaseUrl(settings.baseUrl);
  await ensureHostPermissionForUrl(baseUrl);
  await fetchJsonWithTimeout<unknown>(
    `${baseUrl}/models`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${settings.apiKey}`,
      },
    },
    12000,
  );
  return { ok: true };
}

async function backendPing(): Promise<{ ok: true }> {
  const settings = await getSettings();
  await fetchJsonWithTimeout<unknown>(
    `${settings.serverUrl}/api/profile/smart-fill/ping`,
    {
      method: "POST",
      headers: smartFillHeaders(settings),
      body: JSON.stringify({ mode: "smart-fill" }),
    },
    12000,
  );
  return { ok: true };
}

async function pluginDirectMap(
  settings: SmartFillAiSettings,
  fields: SmartFillFieldCandidate[],
  profile: SmartFillProfileNormalized,
  catalog: SmartFillCatalogItem[],
): Promise<SmartFillAiMapping[]> {
  const baseUrl = normalizeBaseUrl(settings.baseUrl);
  await ensureHostPermissionForUrl(baseUrl);

  const body = {
    model: settings.model,
    temperature: 0.1,
    response_format: { type: "json_object" },
    messages: [
      {
        role: "system",
        content:
          "你是表单字段映射助手。只返回 JSON：{ \"mappings\": [{\"fieldId\":\"\", \"profilePath\":\"\", \"catalogKey\":\"\", \"confidence\":0-1, \"intent\":\"\", \"category\":\"\", \"itemIndex\":1, \"transform\":{\"type\":\"none\"}, \"reason\":\"\"}] }。"
          + "你只能从 catalog 中选择 profilePath/catalogKey，不要输出用户真实值。"
          + "重要：字段的 level1Title/moduleName 表示模块，level2Title 表示字段名，repeatGroupIndex 表示第几条经历。"
          + "遇到时间、名称、描述、职责等同名字段时，必须同时参考 qualifiedLabel、category 和 itemIndex。"
          + "catalog 中 path/key 是唯一可选来源；value 已被隐藏，本地会根据 path 解析最终值。"
          + "如果没有足够证据，省略该字段，不要猜测。",
      },
      {
        role: "user",
        content: JSON.stringify(
          {
            fields,
            catalog,
          },
          null,
          2,
        ),
      },
    ],
  };

  const response = await fetchJsonWithTimeout<{ choices?: Array<{ message?: { content?: string } }> }>(
    `${baseUrl}/chat/completions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${settings.apiKey}`,
      },
      body: JSON.stringify(body),
    },
  );

  const content = response.choices?.[0]?.message?.content || "";
  const parsed = parseJsonPayload(content);
  return parseAiMappings(parsed, "plugin-direct", fields);
}

async function backendMap(
  fields: SmartFillFieldCandidate[],
  profile: SmartFillProfileNormalized,
  profileValues: SmartFillProfileFieldValue[],
  catalog: SmartFillCatalogItem[],
): Promise<{ mappings: SmartFillAiMapping[]; runId?: string }> {
  const settings = await getSettings();
  const response = await fetchJsonWithTimeout<{ mappings?: unknown[]; runId?: string }>(
    `${settings.serverUrl}/api/profile/smart-fill/map`,
    {
      method: "POST",
      headers: smartFillHeaders(settings),
      body: JSON.stringify({ fields, profile, profileValues, catalog }),
    },
  );
  return {
    mappings: parseAiMappings(response, "backend", fields),
    runId: typeof response.runId === "string" ? response.runId : undefined,
  };
}

async function backendCatalog(): Promise<SmartFillCatalogItem[]> {
  const settings = await getSettings();
  const response = await fetchJsonWithTimeout<{ catalog?: unknown[] }>(
    `${settings.serverUrl}/api/profile/smart-fill/catalog`,
    {
      method: "GET",
      headers: smartFillHeaders(settings),
    },
    12000,
  );
  if (!Array.isArray(response.catalog)) return [];
  return response.catalog
    .filter((item): item is SmartFillCatalogItem => Boolean(item && typeof item === "object"))
    .map((item) => ({
      ...item,
      key: String(item.key || item.path || "").trim(),
      path: String(item.path || item.key || "").trim(),
      label: String(item.label || "").trim(),
      categoryKey: String(item.categoryKey || item.sectionType || "").trim(),
      categoryLabel: String(item.categoryLabel || "").trim(),
      sectionType: String(item.sectionType || item.categoryKey || "general").trim() || "general",
      aliases: Array.isArray(item.aliases) ? item.aliases : [],
      sourceRef: String(item.sourceRef || "").trim(),
      signature: String(item.signature || "").trim(),
      valueType: item.valueType || "text",
    }))
    .filter((item) => item.path && item.label);
}

async function backendCacheGet(params: {
  cacheKey: string;
  adapterId: string;
  modelSignature: string;
  fields: SmartFillFieldCandidate[];
}): Promise<{
  hit: boolean;
  mappings: SmartFillAiMapping[];
  channel: SmartFillChannel | "none";
  fallbackUsed: boolean;
  runId?: string;
}> {
  const settings = await getSettings();
  const response = await fetchJsonWithTimeout<{
    hit?: boolean;
    mappings?: unknown[];
    channel?: "plugin-direct" | "backend" | "none";
    fallbackUsed?: boolean;
    runId?: string;
  }>(
    `${settings.serverUrl}/api/profile/smart-fill/cache/get`,
    {
      method: "POST",
      headers: smartFillHeaders(settings),
      body: JSON.stringify(params),
    },
  );
  return {
    hit: Boolean(response.hit),
    mappings: parseAiMappings(response, "backend", params.fields),
    channel: response.channel === "plugin-direct" || response.channel === "backend" ? response.channel : "none",
    fallbackUsed: Boolean(response.fallbackUsed),
    runId: typeof response.runId === "string" ? response.runId : undefined,
  };
}

async function backendCacheSet(params: {
  cacheKey: string;
  adapterId: string;
  modelSignature: string;
  ttlSeconds: number;
  mappings: SmartFillAiMapping[];
  channel: SmartFillChannel;
  fallbackUsed: boolean;
  runId?: string;
}): Promise<void> {
  const settings = await getSettings();
  await fetchJsonWithTimeout(
    `${settings.serverUrl}/api/profile/smart-fill/cache/set`,
    {
      method: "POST",
      headers: smartFillHeaders(settings),
      body: JSON.stringify(params),
    },
  );
}

async function backendRunLog(params: {
  runId?: string;
  logs: SmartFillRunLogEntry[];
}): Promise<void> {
  if (!params.runId || !params.logs.length) return;
  const settings = await getSettings();
  await fetchJsonWithTimeout(
    `${settings.serverUrl}/api/profile/smart-fill/runs/log`,
    {
      method: "POST",
      headers: smartFillHeaders(settings),
      body: JSON.stringify(params),
    },
    8000,
  );
}

async function runPingWithFallback(settings: SmartFillAiSettings): Promise<{
  ok: boolean;
  channel: SmartFillChannel | "none";
  fallbackUsed: boolean;
  error?: string;
}> {
  const { preferred, secondary } = resolveChannelOrder(settings);
  const errors: string[] = [];
  if (!preferred) {
    return {
      ok: false,
      channel: "none",
      fallbackUsed: false,
      error: "未找到可用的智填 AI 通道",
    };
  }

  try {
    if (preferred === "plugin-direct") {
      await pluginDirectPing(settings);
    } else {
      await backendPing();
    }
    return { ok: true, channel: preferred, fallbackUsed: false };
  } catch (error: unknown) {
    errors.push(safeExtensionError(error, "主通道失败"));
  }

  if (!settings.enableFallback || !secondary) {
    return { ok: false, channel: "none", fallbackUsed: false, error: errors.join(" | ") };
  }

  try {
    if (secondary === "plugin-direct") {
      await pluginDirectPing(settings);
    } else {
      await backendPing();
    }
    return { ok: true, channel: secondary, fallbackUsed: true };
  } catch (error: unknown) {
    errors.push(safeExtensionError(error, "备用通道失败"));
    return { ok: false, channel: "none", fallbackUsed: true, error: errors.join(" | ") };
  }
}

async function runAiMapWithFallback(
  settings: SmartFillAiSettings,
  fields: SmartFillFieldCandidate[],
  profile: SmartFillProfileNormalized,
  profileValues: SmartFillProfileFieldValue[],
  catalog: SmartFillCatalogItem[],
): Promise<{
  ok: boolean;
  channel: SmartFillChannel | "none";
  fallbackUsed: boolean;
  mappings: SmartFillAiMapping[];
  runId?: string;
  error?: string;
}> {
  const { preferred, secondary } = resolveChannelOrder(settings);
  const errors: string[] = [];
  if (!preferred) {
    return {
      ok: false,
      channel: "none",
      fallbackUsed: false,
      mappings: [],
      error: "未找到可用的智填 AI 通道",
    };
  }

  try {
    let mappings: SmartFillAiMapping[] = [];
    let runId: string | undefined;
    if (preferred === "plugin-direct") {
      mappings = await pluginDirectMap(settings, fields, profile, catalog);
    } else {
      const response = await backendMap(fields, profile, profileValues, catalog);
      mappings = response.mappings;
      runId = response.runId;
    }
    return {
      ok: true,
      channel: preferred,
      fallbackUsed: false,
      mappings,
      runId,
    };
  } catch (error: unknown) {
    errors.push(safeExtensionError(error, "AI 映射主通道失败"));
  }

  if (!settings.enableFallback || !secondary) {
    return { ok: false, channel: "none", fallbackUsed: false, mappings: [], error: errors.join(" | ") };
  }

  try {
    let mappings: SmartFillAiMapping[] = [];
    let runId: string | undefined;
    if (secondary === "plugin-direct") {
      mappings = await pluginDirectMap(settings, fields, profile, catalog);
    } else {
      const response = await backendMap(fields, profile, profileValues, catalog);
      mappings = response.mappings;
      runId = response.runId;
    }
    return {
      ok: true,
      channel: secondary,
      fallbackUsed: true,
      mappings,
      runId,
    };
  } catch (error: unknown) {
    errors.push(safeExtensionError(error, "AI 映射备用通道失败"));
    return { ok: false, channel: "none", fallbackUsed: true, mappings: [], error: errors.join(" | ") };
  }
}

// ---- 消息处理 ----
chrome.runtime.onMessage.addListener(
  (message: Message, _sender, sendResponse: (response: unknown) => void) => {
    switch (message.type) {
      case "GET_SMART_FILL_PROFILE":
        fetchSmartFillProfilePayload(message.resume_id)
          .then(
          (profile) => {
            sendResponse({
              ok: true,
              profile: message.scope === "critical"
                ? selectCriticalSmartFillProfile(profile)
                : profile,
            });
          },
          (error: unknown) => {
            sendResponse({
              ok: false,
              error: safeExtensionError(error, "AI 运行失败"),
            });
          },
        );
        return true;

      case "GET_SMART_FILL_SETTINGS":
        getSmartFillSettings().then((settings) => {
          sendResponse({ ok: true, settings });
        });
        return true;

      case "SAVE_SMART_FILL_SETTINGS":
        saveSmartFillSettings(message.settings).then(() => {
          sendResponse({ ok: true });
        });
        return true;

      case "CHECK_SMART_FILL_AI_CONNECTION":
        getSmartFillSettings().then(async (settings) => {
          const hasDirectConfig = Boolean(
            settings.baseUrl.trim()
            && settings.apiKey.trim()
            && settings.model.trim(),
          );
          if (!settings.enabled && !hasDirectConfig) {
            sendResponse({
              ok: false,
              channel: "none",
              fallbackUsed: false,
              error: "AI 智填未启用，请先开启开关或补全 API 地址 / Key / 模型后重试",
            });
            return;
          }
          const result = await runPingWithFallback(settings);
          sendResponse(result);
        });
        return true;

      case "SMART_FILL_AI_MAP":
        getSmartFillSettings().then(async (settings) => {
          if (!isSmartFillAiRuntimeEnabled(settings)) {
            sendResponse({ ok: false, channel: "none", fallbackUsed: false, mappings: [], error: "AI 智填未启用" });
            return;
          }
          if (!Array.isArray(message.fields) || message.fields.length === 0) {
            sendResponse({ ok: true, channel: "none", fallbackUsed: false, mappings: [] });
            return;
          }

          try {
            const { profile, profileValues } = await fetchSmartFillProfileContext();
            const contentCatalog = buildRuntimeCatalog(message.catalog, profileValues);
            const serverCatalog = await backendCatalog().catch(() => []);
            const runtimeCatalog = selectAuthoritativeCatalog(serverCatalog, contentCatalog, profileValues);
            const modelSignature = buildSmartFillModelSignature(settings);
            const adapterId = buildSmartFillAdapterHint(message.fields);
            const pageStructureSig = buildSmartFillPageStructureSignature(message.fields);
            const profileSig = simpleHash(buildSmartFillCatalogSignature(runtimeCatalog));
            const siteKeySource = resolveSmartFillCacheScope(settings, message.pageUrl);
            const scopedStructureSig = simpleHash(`${siteKeySource}##${pageStructureSig}`);
            const cacheKey = buildSmartFillMapCacheKey(
              scopedStructureSig,
              profileSig,
              modelSignature,
              adapterId,
            );
            const backendCache = await backendCacheGet({
              cacheKey,
              adapterId,
              modelSignature,
              fields: message.fields,
            }).catch(() => null);
            const cached = backendCache?.hit
              ? {
                  mappings: backendCache.mappings,
                  channel: (backendCache.channel === "plugin-direct" || backendCache.channel === "backend")
                    ? backendCache.channel
                    : "backend",
                  fallbackUsed: backendCache.fallbackUsed,
                  runId: backendCache.runId,
                }
              : await readSmartFillMapCache(cacheKey, settings);
            if (cached) {
              await logSmartFillBackground("cache.hit", {
                key: cacheKey,
                mappings: cached.mappings.length,
                channel: cached.channel,
                fallbackUsed: cached.fallbackUsed,
                runId: (cached as { runId?: string }).runId,
              });
              const runtimeStats: SmartFillRuntimeStats = {
                filledCount: cached.mappings.length,
                pendingCount: Math.max(0, message.fields.length - cached.mappings.length),
                failedCount: 0,
                usedAi: true,
                channel: cached.channel,
                updatedAt: new Date().toISOString(),
              };
              await saveSmartFillRuntime(runtimeStats);
              sendResponse({
                ok: true,
                channel: cached.channel,
                fallbackUsed: cached.fallbackUsed,
                mappings: cached.mappings,
                runId: (cached as { runId?: string }).runId,
              });
              return;
            }

            const result = await runAiMapWithFallback(settings, message.fields, profile, profileValues, runtimeCatalog);
            const runtimeStats: SmartFillRuntimeStats = {
              filledCount: result.mappings.length,
              pendingCount: Math.max(0, message.fields.length - result.mappings.length),
              failedCount: result.ok ? 0 : message.fields.length,
              usedAi: true,
              channel: result.channel,
              updatedAt: new Date().toISOString(),
              errorCode: result.ok ? undefined : "AI_MAP_FAILED",
            };
            if (result.ok && result.channel !== "none") {
              await writeSmartFillMapCache(cacheKey, settings, {
                mappings: result.mappings,
                channel: result.channel,
                fallbackUsed: result.fallbackUsed,
                runId: result.runId,
              });
              await backendCacheSet({
                cacheKey,
                adapterId,
                modelSignature,
                ttlSeconds: Math.max(30, Math.round(Number(settings.cacheTtlSeconds || 300))),
                mappings: result.mappings,
                channel: result.channel,
                fallbackUsed: result.fallbackUsed,
                runId: result.runId,
              }).catch(() => undefined);
              await backendRunLog({
                runId: result.runId,
                logs: [
                  {
                    stage: "ai-map",
                    severity: "info",
                    scope: "run",
                    message: "smart-fill mappings generated",
                    payload: {
                      mappingCount: result.mappings.length,
                      adapterId,
                      channel: result.channel,
                      fallbackUsed: result.fallbackUsed,
                    },
                    ts: new Date().toISOString(),
                  },
                ],
              }).catch(() => undefined);
              await logSmartFillBackground("cache.store", {
                key: cacheKey,
                mappings: result.mappings.length,
                channel: result.channel,
                fallbackUsed: result.fallbackUsed,
                runId: result.runId,
              });
            }
            await saveSmartFillRuntime(runtimeStats);
            sendResponse({
              ...result,
              runId: result.runId,
            });
          } catch (error: unknown) {
            const runtimeStats: SmartFillRuntimeStats = {
              filledCount: 0,
              pendingCount: message.fields.length,
              failedCount: message.fields.length,
              usedAi: true,
              channel: "none",
              updatedAt: new Date().toISOString(),
              errorCode: "AI_MAP_EXCEPTION",
            };
            await saveSmartFillRuntime(runtimeStats);
            sendResponse({
              ok: false,
              channel: "none",
              fallbackUsed: false,
              mappings: [],
              error: safeExtensionError(error, "AI 映射失败"),
            });
          }
        });
        return true;

      case "SMART_FILL_OPTION_MATCH":
        (async () => {
          try {
            const settings = await getSettings();
            const response = await fetchJsonWithTimeout<{
              ok?: boolean;
              value?: string;
              matchType?: string;
              confidence?: number;
            }>(
              `${settings.serverUrl}/api/profile/smart-fill/option-match`,
              {
                method: "POST",
                headers: smartFillHeaders(settings),
                body: JSON.stringify({
                  candidates: message.candidates,
                  resume_value: message.resumeValue,
                  level1_title: message.level1Title,
                  level2_title: message.level2Title,
                }),
              },
              15000,
            );
            sendResponse({
              ok: Boolean(response.ok),
              value: response.value || "",
              matchType: response.matchType || "NONE",
              confidence: response.confidence ?? 0,
            });
          } catch (error: unknown) {
            sendResponse({
              ok: false,
              value: "",
              matchType: "NONE",
              confidence: 0,
              error: safeExtensionError(error, "字段匹配失败"),
            });
          }
        })();
        return true;

      case "SMART_FILL_FIELD_MAP":
        (async () => {
          try {
            const settings = await getSettings();
            const response = await fetchJsonWithTimeout<{
              ok?: boolean;
              mappings?: Array<{
                module_name: string;
                field_label: string;
                item_index: number;
                value: string | null;
                match_type: string;
                archive_path: string | null;
              }>;
            }>(
              `${settings.serverUrl}/api/profile/smart-fill/field-map`,
              {
                method: "POST",
                headers: smartFillHeaders(settings),
                body: JSON.stringify({
                  fragments: message.fragments,
                }),
              },
              15000,
            );
            sendResponse({
              ok: Boolean(response.ok),
              mappings: response.mappings || [],
            });
          } catch (error: unknown) {
            sendResponse({
              ok: false,
              mappings: [],
              error: safeExtensionError(error, "字段匹配失败"),
            });
          }
        })();
        return true;

      case "SMART_FILL_MODULE_COUNT":
        (async () => {
          try {
            const settings = await getSettings();
            const response = await fetchJsonWithTimeout<{
              ok?: boolean;
              modules?: Array<{
                module_name: string;
                field_name: string;
                count: number;
              }>;
            }>(
              `${settings.serverUrl}/api/profile/smart-fill/module-count`,
              {
                method: "POST",
                headers: smartFillHeaders(settings),
                body: JSON.stringify({}),
              },
              15000,
            );
            sendResponse({
              ok: Boolean(response.ok),
              modules: response.modules || [],
            });
          } catch (error: unknown) {
            sendResponse({
              ok: false,
              modules: [],
              error: safeExtensionError(error, "模块统计失败"),
            });
          }
        })();
        return true;

      case "COPY_IMAGE_TO_CLIPBOARD":
        copyImageToClipboardViaOffscreen(message.imageUrl).then((result) => {
          sendResponse(result);
        });
        return true;

      case "OFFSCREEN_WRITE_IMAGE_RESULT": {
        resolveOffscreenClipboardResult(message.requestId, { ok: message.ok, error: message.error });
        return false;
      }

      case "OFFSCREEN_WRITE_IMAGE":
        // Relay message for offscreen page only.
        return false;

      case "OPEN_DRAWER": {
        const tab = message.tab || "settings";
        const url = chrome.runtime.getURL(`popup.html?tab=${tab}`);
        chrome.tabs.create({ url }, () => {
          if (chrome.runtime.lastError) {
            sendResponse({ ok: false, error: safeExtensionError(chrome.runtime.lastError.message, "无法打开扩展面板") });
            return;
          }
          sendResponse({ ok: true });
        });
        return true;
      }

      case "SAVE_LIST_JOBS":
        getSettings()
          .then((settings) => saveListJobs(settings.serverUrl, message.cards, settings.ingestToken, {
            enqueue: (job) => enqueueWebJob(job, mailDeps),
          }))
          .then(sendResponse, (error: unknown) => {
            sendResponse({ ok: false, message: safeExtensionError(error, "存岗位失败") });
          });
        return true;

      case "GET_APPLY_SESSION":
        getApplySessionForTab({
          store: applySessionStore(),
          tabId: _sender?.tab?.id ?? null,
          openerTabId: _sender?.tab?.openerTabId ?? null,
          url: message.url || _sender?.url || "",
          now: nowMs(),
        }).then(
          (session) => sendResponse({ ok: true, session }),
          (error: unknown) => sendResponse({ ok: false, session: null, error: safeExtensionError(error, "读取投递上下文失败") }),
        );
        return true;

      case "ADVANCE_APPLY_SESSION_STEP":
        advanceApplySessionStep({
          store: applySessionStore(),
          tabId: _sender?.tab?.id ?? null,
          openerTabId: _sender?.tab?.openerTabId ?? null,
          url: message.url || _sender?.url || "",
          now: nowMs(),
        }).then(
          (session) => sendResponse({ ok: Boolean(session), session }),
          (error: unknown) => sendResponse({ ok: false, session: null, error: safeExtensionError(error, "更新步骤失败") }),
        );
        return true;

      case "CLEAR_APPLY_SESSION":
        clearApplySession(applySessionStore(), _sender?.tab?.id ?? null, nowMs()).then(
          (cleared) => sendResponse({ ok: true, cleared }),
          () => sendResponse({ ok: false, cleared: false }),
        );
        return true;

      case "SUBMIT_RECEIPT":
        submitReceiptWithFallback(message.receipt, _sender?.tab?.id ?? null).then(sendResponse);
        return true;

      case "SYNC_BOARD_ACTIVITY":
        syncBoardActivityWithFallback(message.items).then(sendResponse);
        return true;

      case "FETCH_RESUME_PDF":
        fetchResumePdfPayload(Number(message.resume_id)).then(sendResponse);
        return true;

      case "SAVE_PAGE_AS_JOB":
        // 带 page 的是页内 content script 已读好的快照（悬浮 dock 抽屉），直接用；否则走 activeTab 注入。
        (message.page ? saveTabAsJob(_sender.tab?.id, message.page) : saveActiveTabAsJob()).then(sendResponse);
        return true;

      default:
        // 模型直连握手 / 邮箱桥 / 日程提醒 / 投递交接由下方单独的监听器回答
        if (
          (message as { type?: string }).type === "OFFERU_LLM_HELLO"
          || (message as { type?: string }).type === "OFFERU_APPLY_HANDOFF"
          || (message as { type?: string }).type === INGEST_PAIR_MESSAGE
          || isMailMessage(message)
          || isReminderMessage(message)
        ) return false;
        sendResponse({ error: "Unknown message type" });
    }
  }
);

// ---- 存为岗位：popup 按钮和右键菜单共用；优先写本机 OfferU，没开伴侣时自动直送线上网页版 OfferU ----
async function saveTabAsJob(tabId: number | undefined, page?: PageSnapshot): Promise<SavePageResult> {
  const settings = await getSettings();
  return savePageAsJob(tabId, settings.serverUrl, page, {
    enqueue: (job) => enqueueWebJob(job, mailDeps),
  }, settings.ingestToken);
}

async function saveActiveTabAsJob(): Promise<SavePageResult> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return { ok: false, message: "未找到当前标签页" };
  return saveTabAsJob(tab.id);
}

const SAVE_MENU_ID = "offeru-save-job";

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: SAVE_MENU_ID, title: "存为 OfferU 岗位", contexts: ["page", "selection"] });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== SAVE_MENU_ID || !tab?.id) return;
  const result = await saveTabAsJob(tab.id);
  await chrome.scripting
    .executeScript({ target: { tabId: tab.id }, func: showToast, args: [result.message] })
    .catch(() => undefined);
});

// ---- 模型直连（OfferU 网页 → 扩展 → 模型服务商，代替 Worker /llm-proxy）----
chrome.runtime.onConnect.addListener((port) => {
  handleRelayPort(port as unknown as RelayPort, { fetch: (input, init) => fetch(input, init), extensionId: chrome.runtime.id });
});

chrome.runtime.onMessage.addListener((message: { type?: string } | null, sender, sendResponse) => {
  if (message?.type !== "OFFERU_LLM_HELLO") return undefined;
  const origin = senderOrigin(sender);
  if (sender.id !== chrome.runtime.id || !isOfferUOrigin(origin)) {
    sendResponse({ ok: false });
    return undefined;
  }
  sendResponse({ ok: true, capabilities: relayCapabilities(chrome.runtime.getManifest().version) });
  return undefined;
});

// ---- 投递交接（OfferU 网页「去官网投递」→ 插件记 apply session 并打开官网）----
chrome.runtime.onMessage.addListener((message: { type?: string } | null, sender, sendResponse) => {
  if (message?.type !== "OFFERU_APPLY_HANDOFF") return undefined;
  handleApplyHandoffMessage(message as Record<string, unknown>, sender)
    .then(sendResponse, (error) => sendResponse({ ok: false, error: safeExtensionError(error, "投递交接失败") }));
  return true;
});

// ---- 采集 Token 自动配对：本机 OfferU 页面经 content script 推来 ingest_token，校验通过才存 ----
chrome.runtime.onMessage.addListener((message: { type?: string; token?: unknown; serverUrl?: unknown } | null, sender, sendResponse) => {
  if (message?.type !== INGEST_PAIR_MESSAGE) return undefined;
  if (sender.id !== chrome.runtime.id) {
    sendResponse({ ok: false });
    return undefined;
  }
  void handleIngestPair(message, senderOrigin(sender), {
    serverUrl: async () => (await getSettings()).serverUrl,
    saveServerUrl: async (url) => {
      const stored = ((await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] as Partial<ExtensionSettings> | undefined) || {};
      if (normalizeOfferUServerUrl(stored.serverUrl) === url) return;
      await chrome.storage.local.set({ [SETTINGS_KEY]: { ...stored, serverUrl: url } });
      settingsMemoryCache = null;
    },
    saveToken: async (token) => {
      const stored = ((await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] as Partial<ExtensionSettings> | undefined) || {};
      if (stored.ingestToken === token) return;
      await chrome.storage.local.set({ [SETTINGS_KEY]: { ...stored, ingestToken: token } });
      settingsMemoryCache = null;
    },
  }).then(sendResponse, () => sendResponse({ ok: false, error: "配对失败" }));
  return true;
});

// ---- 网页版邮箱（插件填写邮箱网页的写信页、接收「交给 OfferU」；不调邮件 API、不发信）----
const storeOf = (area: chrome.storage.StorageArea): KeyValueStore => ({
  get: async (key) => (await area.get(key))[key],
  set: (key, value) => area.set({ [key]: value }),
  remove: (key) => area.remove(key),
});

const mailDeps: MailBackgroundDeps = {
  extensionId: chrome.runtime.id,
  version: chrome.runtime.getManifest().version,
  local: storeOf(chrome.storage.local),
  session: storeOf(chrome.storage.session),
  openTab: (url) => chrome.tabs.create({ url, active: true }),
  offeruTabs: async () => {
    const tabs = await chrome.tabs.query({ url: ["https://offeru.avabbbb.com/*", "http://localhost/*", "http://127.0.0.1/*"] });
    return tabs.filter((tab) => tab.id !== undefined && tab.url).map((tab) => ({ id: tab.id!, url: tab.url! }));
  },
  webmailTabs: async () => {
    const tabs = await chrome.tabs.query({
      url: [
        "https://mail.google.com/*",
        "https://mail.qq.com/*",
        "https://wx.mail.qq.com/*",
        "https://mail.163.com/*",
        "https://outlook.live.com/*",
        "https://outlook.office.com/*",
        "https://outlook.office365.com/*",
      ],
    });
    return tabs.filter((tab) => tab.id !== undefined && tab.url).map((tab) => ({ id: tab.id!, url: tab.url! }));
  },
  requestTab: (tabId, message) =>
    new Promise((resolve) => {
      chrome.tabs.sendMessage(tabId, message, (response) => {
        void chrome.runtime.lastError;
        resolve(response && typeof response === "object" ? (response as Record<string, unknown>) : null);
      });
    }),
  notifyTab: (tabId, message) =>
    new Promise((resolve) => {
      chrome.tabs.sendMessage(tabId, message, (response) => {
        void chrome.runtime.lastError;
        resolve(Boolean((response as { ok?: boolean } | undefined)?.ok));
      });
    }),
  focusTab: async (tabId) => {
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (tab?.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
  },
  now: () => Date.now(),
};

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (!isMailMessage(message)) return undefined;
  handleMailMessage(message, sender, mailDeps)
    .then(sendResponse)
    .catch((error) => sendResponse({ ok: false, error: safeExtensionError(error, "插件出错了") }));
  return true;
});

// ---- 离线日程提醒与邮箱同步轻提醒（chrome.alarms + chrome.notifications，不自动发信）----
const remindersDeps: RemindersDeps = {
  extensionId: chrome.runtime.id,
  local: mailDeps.local,
  alarms: {
    create: (name, info) => chrome.alarms.create(name, info),
    clear: (name) => chrome.alarms.clear(name),
    getAll: () => chrome.alarms.getAll(),
  },
  notifications: {
    create: (id, options) => new Promise<string>((resolve) => chrome.notifications.create(id, options, (createdId) => {
      void chrome.runtime.lastError;
      resolve(createdId || id);
    })),
    clear: (id) => new Promise<boolean>((resolve) => chrome.notifications.clear(id, (wasCleared) => {
      void chrome.runtime.lastError;
      resolve(Boolean(wasCleared));
    })),
  },
  offeruTabs: mailDeps.offeruTabs,
  webmailTabs: () => mailDeps.webmailTabs ? mailDeps.webmailTabs() : Promise.resolve([]),
  requestTab: mailDeps.requestTab,
  notifyTab: mailDeps.notifyTab,
  openTab: mailDeps.openTab,
  focusTab: mailDeps.focusTab,
  now: mailDeps.now,
};

chrome.runtime.onStartup?.addListener(() => {
  void recoverAutomationOnStartup(remindersDeps).catch(() => undefined);
});

chrome.runtime.onInstalled.addListener(() => {
  void recoverAutomationOnStartup(remindersDeps).catch(() => undefined);
});

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (!isReminderMessage(message)) return undefined;
  handleReminderMessage(message, sender, remindersDeps)
    .then(sendResponse)
    .catch((error) => sendResponse({ ok: false, error: safeExtensionError(error, "插件日程提醒失败") }));
  return true;
});

chrome.tabs?.onRemoved?.addListener((tabId) => {
  void clearApplySession(applySessionStore(), tabId).catch(() => undefined);
});

chrome.alarms?.onAlarm?.addListener((alarm) => {
  void handleReminderAlarm(alarm.name, remindersDeps).catch(() => undefined);
});

chrome.notifications?.onClicked?.addListener((notificationId) => {
  void handleReminderNotificationClick(notificationId, remindersDeps).catch(() => undefined);
});
