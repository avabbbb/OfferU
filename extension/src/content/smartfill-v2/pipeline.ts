// One-Click Smart Fill Pipeline Orchestrator
// 8-stage pipeline: detect > expand > addEntries > scan > profile > match > write > verify
import type {
  ScannedField,
  NormalizedProfile,
  SmartFillOutcome,
  PipelineOptions,
  PipelineProgress,
  PipelineResult,
  DetectionResult,
  MatchCandidate,
  WriteResult,
  AiFieldMapping,
  CriticalSmartFillPlan,
  FullSmartFillPlan,
  CriticalPlanItem,
  CriticalPlanSkippedItem,
  FieldSnapshotRecord,
} from "./core/types.js";
import { detectSite } from "./ats/detector.js";
import { scanFields } from "./scan/scanner.js";
import { expandEditableSections, addNewEntries, addNewEntriesFromModuleCount } from "./scan/section-expander.js";
import { normalizeProfile, buildFlatFieldEntries, buildProfileSignature } from "./core/schema.js";
import { buildProfileCatalog } from "./core/catalog.js";
import { matchFieldsWithRules, mergeAiCandidates } from "./core/match-engine.js";
import { writeBatch } from "./write/writer.js";
import { captureFieldSnapshots } from "./write/recovery.js";
import { logPipelineStage, logRunEntry } from "./shared/logger.js";
import { sleep } from "../../lib/async.js";
import { MATCH, AI as AiConst } from "./shared/constants.js";
import { atsRegistry } from "./ats/registry.js";
import {
  __CriticalPlanInternals,
  buildCriticalSmartFillPlan,
  candidatesFromCriticalPlan,
  isHardBlockedField,
  readCurrentFieldValue,
} from "./core/critical-plan.js";

export { restoreFieldSnapshots } from "./write/recovery.js";

// These adapters register themselves on import
import "./ats/adapters/feishu.adapter.js";
import "./ats/adapters/beisen.adapter.js";
import "./ats/adapters/moka.adapter.js";
import "./ats/adapters/dayee.adapter.js";
import "./ats/adapters/self-built.adapter.js";
import "./ats/adapters/unknown.adapter.js";
import "./ats/adapters/atsx.adapter.js";
import "./ats/adapters/hotjob.adapter.js";
import "./ats/adapters/alibaba.adapter.js";
import "./ats/adapters/chinatelecom.adapter.js";
import "./ats/adapters/netease.adapter.js";
import "./ats/adapters/greenhouse.adapter.js";
import "./ats/adapters/lever.adapter.js";
import "./ats/adapters/workday.adapter.js";

// Profile cache with TTL — respects backend updates
const PROFILE_CACHE_TTL_MS = 60_000; // 60 seconds
const MAX_SMART_FILL_ROUNDS = 3;
const ROUND_SETTLE_DELAY_MS = 800;
export const SMART_FILL_PLAN_TTL_MS = 15 * 60_000;
const cachedProfiles = new Map<"full" | "critical", { profile: NormalizedProfile; cachedAt: number }>();

/** Plan URLs are compared by origin + pathname (query/hash changes keep plans valid). */
export function planUrlKey(url: string): string {
  const raw = String(url || "");
  try {
    const parsed = new URL(raw);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return raw.split(/[?#]/)[0] || "";
  }
}

function assertPlanValid(plan: { pageUrl: string; createdAt: number }): void {
  if (planUrlKey(plan.pageUrl) !== planUrlKey(window.location.href)) {
    throw new Error("页面已变化，请重新扫描");
  }
  if (Date.now() - plan.createdAt > SMART_FILL_PLAN_TTL_MS) {
    throw new Error("填写计划已过期，请重新扫描");
  }
}

async function safeScanFields(
  root: Document,
  options: Parameters<typeof scanFields>[1],
): Promise<ScannedField[]> {
  try {
    const result = await scanFields(root, options);
    return Array.isArray(result) ? result : [];
  } catch {
    return [];
  }
}

export function invalidateProfileCache(): void {
  cachedProfiles.clear();
}

export async function loadProfile(scope: "full" | "critical" = "full"): Promise<NormalizedProfile> {
  const now = Date.now();
  const cached = cachedProfiles.get(scope);
  if (cached && (now - cached.cachedAt) < PROFILE_CACHE_TTL_MS) {
    return cached.profile;
  }
  try {
    const response = await chrome.runtime.sendMessage({ type: "GET_SMART_FILL_PROFILE", scope });
    // P0-1 fix: background sends { ok, profile } not { ok, data }
    const rawProfile = response?.profile || response?.data;
    if (response?.ok && rawProfile) {
      const profile = normalizeProfile(rawProfile);
      cachedProfiles.set(scope, { profile, cachedAt: now });
      return profile;
    }
  } catch { /* background not available */ }
  const emptyProfile = normalizeProfile(null);
  cachedProfiles.set(scope, { profile: emptyProfile, cachedAt: now });
  return emptyProfile;
}

export async function getAiSettings(): Promise<{
  enabled: boolean;
  provider?: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
}> {
  try {
    const response = await chrome.runtime.sendMessage({ type: "GET_SMART_FILL_SETTINGS" });
    // Background returns { ok: true, settings } not { ok: true, data }
    const settings = response?.settings || response?.data;
    if (response?.ok && settings) return settings;
  } catch { /* ignore */ }
  return { enabled: false };
}

export async function requestAiMapping(
  fields: ScannedField[],
  profile: NormalizedProfile,
  adapterHint: string,
): Promise<AiFieldMapping[]> {
  try {
    const fieldCandidates = fields.map((f) => ({
      fieldId: f.fieldId,
      label: f.label || f.semanticLabel,
      // Module-qualified label helps AI disambiguate (e.g., "教育经历 / 开始时间" vs "实习经历 / 开始时间")
      qualifiedLabel: f.qualifiedLabel || (f.moduleName ? `${f.moduleName} / ${f.label || f.semanticLabel}` : (f.label || f.semanticLabel)),
      controlType: f.controlType,
      moduleName: f.moduleName,
      level1Title: f.level1Title,
      level2Title: f.level2Title,
      repeatGroupIndex: f.repeatGroupIndex,
      structureToken: f.structureToken,
      nearbyText: f.nearbyText?.slice(0, 100) || "",
      options: f.options.slice(0, 8).map((o) => o.text),
      isRequired: f.isRequired,
    }));

    const catalog = buildProfileCatalog(profile).map((item) => ({
      key: item.key,
      path: item.path,
      label: item.label,
      categoryKey: item.categoryKey,
      categoryLabel: item.categoryLabel,
      sectionType: item.sectionType,
      itemIndex: item.itemIndex,
      valueType: item.valueType,
      aliases: item.aliases,
      sourceRef: item.sourceRef,
      signature: item.signature,
    }));

    const response = await chrome.runtime.sendMessage({
      type: "SMART_FILL_AI_MAP",
      fields: fieldCandidates,
      catalog,
      adapterHint,
      pageUrl: window.location.href,
    });

    if (response?.ok && response.mappings) {
      return response.mappings as AiFieldMapping[];
    }
  } catch { /* AI unavailable */ }
  return [];
}

export async function requestFieldMap(
  fields: ScannedField[],
): Promise<Map<string, MatchCandidate>> {
  const candidates = new Map<string, MatchCandidate>();
  if (fields.length === 0) return candidates;

  try {
    const fragments = fields.map((f) => ({
      module_name: f.level1Title || f.moduleName || "",
      field_label: f.semanticLabel || f.label || "",
      item_index: f.repeatGroupIndex || f.occurrenceIndex || 0,
    })).filter((fr) => fr.module_name && fr.field_label);

    if (fragments.length === 0) return candidates;

    const response = await chrome.runtime.sendMessage({
      type: "SMART_FILL_FIELD_MAP",
      fragments,
    });

    if (response?.ok && Array.isArray(response.mappings)) {
      for (const mapping of response.mappings) {
        if (mapping.match_type === "NONE" || !mapping.value) continue;
        const matchedField = fields.find((f) => {
          const modMatch = (f.level1Title || f.moduleName || "") === mapping.module_name;
          const lblMatch = (f.semanticLabel || f.label || "") === mapping.field_label;
          const idxMatch = (f.repeatGroupIndex || f.occurrenceIndex || 0) === (mapping.item_index || 0);
          return modMatch && lblMatch && idxMatch;
        });
        if (matchedField) {
          candidates.set(matchedField.fieldId, {
            fieldId: matchedField.fieldId,
            value: mapping.value,
            confidence: 1.0,
            intent: mapping.field_label,
            source: "field-map",
            occurrenceIndex: mapping.item_index || 0,
          });
        }
      }
    }
  } catch { /* field-map unavailable */ }
  return candidates;
}

async function resolveCandidates(
  fields: ScannedField[],
  profile: NormalizedProfile,
  detection: DetectionResult,
  aliases: Record<string, string>,
  allowFullProfileFieldMap = true,
): Promise<{ candidates: Map<string, MatchCandidate>; aiUsed: boolean }> {
  const catalog = buildProfileCatalog(profile);
  let candidates = new Map<string, MatchCandidate>();
  let aiUsed = false;

  if (allowFullProfileFieldMap) {
    try {
      candidates = await requestFieldMap(fields);
    } catch { /* field-map unavailable */ }
  }

  const ruleCandidates = matchFieldsWithRules(fields, profile, aliases);
  for (const [fieldId, candidate] of ruleCandidates) {
    if (!candidates.has(fieldId)) candidates.set(fieldId, candidate);
  }

  try {
    const aiSettings = await getAiSettings();
    if (aiSettings.enabled && (profile.availableCount || 0) > 0) {
      const unmatched = fields.filter((field) => !candidates.has(field.fieldId));
      if (unmatched.length > 0) {
        const aiMappings = await requestAiMapping(unmatched, profile, detection.adapterId);
        if (aiMappings.length > 0) {
          candidates = mergeAiCandidates(
            candidates,
            aiMappings,
            MATCH.aiConfidenceThreshold,
            catalog,
            fields,
          );
          aiUsed = true;
        }
      }
    }
  } catch { /* AI unavailable; deterministic candidates remain usable */ }

  return { candidates, aiUsed };
}

export async function prepareCriticalSmartFillPlan(
  options?: PipelineOptions,
): Promise<CriticalSmartFillPlan> {
  const { signal, onProgress } = options || {};
  const report = (stage: PipelineProgress) => onProgress?.(stage);

  report({ stage: "detect", detail: "正在识别当前网申页面", percent: 10 });
  const detection = detectSite(document, window.location.href);
  const adapter = atsRegistry.get(detection.adapterId);
  const selectorOverrides = adapter?.getSelectorOverrides?.();

  report({ stage: "scan", detail: "正在扫描可填写字段", percent: 35 });
  const scanStats = { crossOriginIframeCount: 0 };
  const fields = await scanFields(document, {
    adapter: {
      supportedFrameworks: detection.capabilities.supportedFrameworks as string[],
      sectionExpandSelectors: detection.capabilities.sectionExpandSelectors,
      pageStructure: selectorOverrides?.pageStructure,
    },
    labelSelector: selectorOverrides?.labelSelector,
    containerSelector: selectorOverrides?.containerSelector,
    sectionSelector: selectorOverrides?.sectionSelector,
    expandSections: false,
    signal,
    stats: scanStats,
  });
  if (signal?.aborted) throw new Error("Aborted");

  report({ stage: "profile", detail: "正在读取已确认档案", percent: 55 });
  const profile = await loadProfile("critical");
  if ((profile.availableCount || 0) <= 0) {
    throw new Error("档案中暂无可填写信息");
  }

  report({ stage: "match", detail: "正在生成关键字段填写计划", percent: 75 });
  const { candidates, aiUsed } = await resolveCandidates(
    fields,
    profile,
    detection,
    adapter?.getIntentAliases?.() || {},
    false,
  );
  const plan = buildCriticalSmartFillPlan(
    fields,
    candidates,
    detection,
    aiUsed,
    window.location.href,
  );
  logPipelineStage("match", `关键字段计划: ${plan.items.length} 项`, {
    scannedCount: fields.length,
    skippedCount: plan.skipped.length,
    aiUsed,
  });
  report({ stage: "verify", detail: "计划已生成，等待确认", percent: 100 });
  return plan;
}

export async function applyCriticalSmartFillPlan(
  plan: CriticalSmartFillPlan,
  options?: PipelineOptions,
): Promise<PipelineResult> {
  const { signal, onProgress } = options || {};
  const report = (stage: PipelineProgress) => onProgress?.(stage);
  assertPlanValid(plan);
  if (signal?.aborted) throw new Error("Aborted");

  const safeItems = plan.items.filter((item) => !isHardBlockedField(item.field, item.candidate));
  const candidates = candidatesFromCriticalPlan(plan);
  const fields = safeItems.map((item) => item.field);
  report({ stage: "write", detail: `正在填写 ${fields.length} 个关键字段`, percent: 55 });
  const results = fields.length === 0 ? [] : await writeBatch(fields, candidates, {
    signal,
    adapterId: plan.adapterId,
    preserveExistingValues: true,
    onFieldDone: (result) => {
      logRunEntry({
        scope: "smart-fill.field",
        severity: result.written ? "info" : "warn",
        payload: { mode: "critical-confirmed", ...result },
      });
    },
  });

  report({ stage: "verify", detail: "正在回读校验填写结果", percent: 90 });
  const outcome = evaluateOutcome(
    fields,
    results,
    plan.aiUsed,
  );
  const relevantSkipped = plan.skipped.filter((item) => item.reason !== "not_critical");
  outcome.skippedCount += relevantSkipped.length;
  outcome.protectedCount += relevantSkipped.filter((item) => (
    item.reason === "existing_value" || item.reason === "sensitive"
  )).length;
  outcome.submitReadiness = false;
  logPipelineStage("verify", `关键字段填写完成: ${outcome.filledCount}/${plan.items.length}`, {
    filledCount: outcome.filledCount,
    pendingCount: outcome.pendingCount,
    preservedExistingCount: outcome.protectedCount,
    skippedCount: outcome.skippedCount,
  });
  report({ stage: "verify", detail: "关键字段填写完成", percent: 100 });

  return {
    fields,
    outcome,
    adapterId: plan.adapterId,
    adapterName: plan.adapterName,
    adapterConfidence: plan.adapterConfidence,
    aiUsed: plan.aiUsed,
  };
}

function buildFullPlanItems(
  fields: ScannedField[],
  candidates: Map<string, MatchCandidate>,
): { items: CriticalPlanItem[]; skipped: CriticalPlanSkippedItem[] } {
  const items: CriticalPlanItem[] = [];
  const skipped: CriticalPlanSkippedItem[] = [];
  for (const field of fields) {
    const candidate = candidates.get(field.fieldId);
    const label = (field.semanticLabel || field.label || field.name || "未命名字段").trim();
    if (!candidate) {
      skipped.push({ field, label, reason: isHardBlockedField(field) ? "sensitive" : "not_critical" });
      continue;
    }
    if (isHardBlockedField(field, candidate)) {
      skipped.push({ field, label, reason: "sensitive" });
      continue;
    }
    if (!field.runtime.writable) {
      skipped.push({ field, label, reason: "unsupported_control" });
      continue;
    }
    if (readCurrentFieldValue(field)) {
      skipped.push({ field, label, reason: "existing_value" });
      continue;
    }
    if (candidate.confidence < MATCH.minAcceptableConfidence) {
      skipped.push({ field, label, reason: "low_confidence" });
      continue;
    }
    items.push({
      field,
      candidate,
      label,
      valuePreview: __CriticalPlanInternals.previewValue(
        candidate.value,
        __CriticalPlanInternals.fieldIdentity(field, candidate),
      ),
    });
  }
  return { items, skipped };
}

export async function prepareFullSmartFillPlan(
  options?: PipelineOptions,
): Promise<FullSmartFillPlan> {
  const { signal, onProgress } = options || {};
  const report = (stage: PipelineProgress) => onProgress?.(stage);
  const pageUrl = window.location.href;

  report({ stage: "detect", detail: "正在识别当前网申页面", percent: 5 });
  const detection = detectSite(document, pageUrl);
  const adapter = atsRegistry.get(detection.adapterId);
  const selectorOverrides = adapter?.getSelectorOverrides?.();

  report({ stage: "expand", detail: "展开可编辑区域", percent: 10 });
  await expandEditableSections({
    editLabels: adapter?.getSectionExpandInstructions?.()
      ?.flatMap((s) => [s.expandButtonText]) || undefined,
    sectionExpandSelectors: detection.capabilities.sectionExpandSelectors,
    signal,
  });
  if (signal?.aborted) throw new Error("Aborted");

  report({ stage: "addEntries", detail: "添加新条目", percent: 15 });
  const profile = await loadProfile("full");
  if ((profile.availableCount || 0) <= 0) {
    throw new Error("档案中暂无可填写信息");
  }

  let moduleCountMap = new Map<string, number>();
  try {
    const mcResponse = await chrome.runtime.sendMessage({ type: "SMART_FILL_MODULE_COUNT" });
    if (mcResponse?.ok && Array.isArray(mcResponse.modules)) {
      for (const mod of mcResponse.modules) {
        moduleCountMap.set(mod.module_name, mod.count);
      }
    }
  } catch { /* module-count unavailable */ }

  if (moduleCountMap.size > 0 && typeof addNewEntriesFromModuleCount === "function") {
    await addNewEntriesFromModuleCount(moduleCountMap, {
      signal,
      adapterAddInstructions: adapter?.getAddButtonInstructions?.(),
    });
  } else if (typeof addNewEntries === "function") {
    await addNewEntries(profile, { signal });
  }
  if (signal?.aborted) throw new Error("Aborted");

  report({ stage: "profile", detail: "读取档案数据", percent: 30 });
  const aliases = adapter?.getIntentAliases?.() || {};
  const scanStats = { crossOriginIframeCount: 0 };
  const scanOptions = {
    adapter: {
      supportedFrameworks: detection.capabilities.supportedFrameworks as string[],
      sectionExpandSelectors: detection.capabilities.sectionExpandSelectors,
      pageStructure: selectorOverrides?.pageStructure,
    },
    labelSelector: selectorOverrides?.labelSelector,
    containerSelector: selectorOverrides?.containerSelector,
    sectionSelector: selectorOverrides?.sectionSelector,
    expandSections: false,
    signal,
    stats: scanStats,
  };

  const allFields: ScannedField[] = [];
  const candidates = new Map<string, MatchCandidate>();
  let aiUsed = false;
  let lastRoundFields: ScannedField[] = [];

  for (let roundIndex = 1; roundIndex <= MAX_SMART_FILL_ROUNDS; roundIndex++) {
    report({
      stage: "scan",
      detail: `正在扫描表单字段 (${roundIndex}/${MAX_SMART_FILL_ROUNDS})`,
      percent: roundIndex === 1 ? 35 : 70,
    });
    const scanned = await safeScanFields(document, scanOptions);
    if (signal?.aborted) throw new Error("Aborted");
    const freshFields = roundIndex === 1
      ? scanned
      : scanned.filter((field) => {
        const key = field.structureToken || field.cssPath || field.fieldId;
        return !allFields.some((existing) => (existing.structureToken || existing.cssPath || existing.fieldId) === key);
      });
    lastRoundFields = freshFields;
    if (freshFields.length === 0) break;
    mergeScannedFields(allFields, freshFields);

    report({
      stage: "match",
      detail: `正在匹配字段 (${roundIndex}/${MAX_SMART_FILL_ROUNDS})`,
      percent: 50,
    });
    const roundResolved = await resolveCandidates(
      freshFields,
      profile,
      detection,
      aliases,
      true,
    );
    if (roundResolved.aiUsed) aiUsed = true;
    for (const [fieldId, candidate] of roundResolved.candidates) {
      if (!candidates.has(fieldId)) candidates.set(fieldId, candidate);
    }
    if (roundIndex > 1) {
      const hasNewCandidate = freshFields.some((field) => candidates.has(field.fieldId));
      if (!hasNewCandidate) break;
    }
  }

  const fields = allFields.length > 0 ? allFields : lastRoundFields;
  if (fields.length === 0) {
    return {
      mode: "full",
      pageUrl,
      createdAt: Date.now(),
      adapterId: detection.adapterId,
      adapterName: detection.adapterName,
      adapterConfidence: detection.confidence,
      aiUsed,
      scannedFields: [],
      items: [],
      skipped: [],
      beforeSnapshots: [],
    };
  }

  const { items, skipped } = buildFullPlanItems(fields, candidates);
  // Snapshot only fields the plan will actually write; skipped existing/sensitive/file fields
  // (and anything a user types later into password/ID uploads) must never be touched by undo.
  const plannedFields = items
    .filter((item) => !isHardBlockedField(item.field, item.candidate))
    .map((item) => item.field);
  const beforeSnapshots = captureFieldSnapshots(plannedFields);
  const plan: FullSmartFillPlan = {
    mode: "full",
    pageUrl,
    createdAt: Date.now(),
    adapterId: detection.adapterId,
    adapterName: detection.adapterName,
    adapterConfidence: detection.confidence,
    aiUsed,
    scannedFields: fields,
    items,
    skipped,
    beforeSnapshots,
  };

  logPipelineStage("match", `完整填写计划: ${plan.items.length} 项`, {
    scannedCount: fields.length,
    skippedCount: plan.skipped.length,
    aiUsed,
  });
  report({ stage: "verify", detail: "计划已生成，等待确认", percent: 100 });
  return plan;
}

export async function applyFullSmartFillPlan(
  plan: FullSmartFillPlan,
  options?: PipelineOptions,
): Promise<PipelineResult> {
  const { signal, onProgress } = options || {};
  const report = (stage: PipelineProgress) => onProgress?.(stage);
  assertPlanValid(plan);
  if (signal?.aborted) throw new Error("Aborted");

  const safeItems = plan.items.filter((item) => !isHardBlockedField(item.field, item.candidate));
  const candidateMap = new Map<string, MatchCandidate>();
  for (const item of safeItems) candidateMap.set(item.field.fieldId, item.candidate);
  const fields = safeItems.map((item) => item.field);

  const beforeSnapshots: FieldSnapshotRecord[] = Array.isArray(plan.beforeSnapshots)
    ? [...plan.beforeSnapshots]
    : [];
  const snapshotElements = new Set(beforeSnapshots.map((snapshot) => snapshot.element));
  const missingSnapshotFields = fields.filter((field) => !snapshotElements.has(field.element));
  if (missingSnapshotFields.length > 0) {
    beforeSnapshots.push(...captureFieldSnapshots(missingSnapshotFields));
  }
  plan.beforeSnapshots = beforeSnapshots;

  const adapter = atsRegistry.get(plan.adapterId);
  const optionSelectorConfig = adapter?.getSelectorOverrides?.()?.optionSelectorConfig;

  report({ stage: "write", detail: `正在填写 ${fields.length} 个字段`, percent: 55 });
  const results = fields.length === 0 ? [] : await writeBatch(fields, candidateMap, {
    signal,
    adapterId: plan.adapterId,
    optionSelectorConfig,
    preserveExistingValues: true,
    onFieldDone: (result) => {
      logRunEntry({
        scope: "smart-fill.field",
        severity: result.written ? "info" : "warn",
        payload: { mode: "full-confirmed", ...result },
      });
    },
  });

  report({ stage: "verify", detail: "正在回读校验填写结果", percent: 90 });
  const outcome = evaluateOutcome(fields, results, plan.aiUsed);
  const relevantSkipped = plan.skipped.filter((item) => item.reason !== "not_critical");
  outcome.skippedCount += relevantSkipped.length;
  outcome.protectedCount += relevantSkipped.filter((item) => (
    item.reason === "existing_value" || item.reason === "sensitive"
  )).length;
  outcome.submitReadiness = false;

  logPipelineStage("verify", `完整填写完成: ${outcome.filledCount}/${fields.length}`, {
    filledCount: outcome.filledCount,
    pendingCount: outcome.pendingCount,
    preservedExistingCount: outcome.protectedCount,
    skippedCount: outcome.skippedCount,
  });
  report({ stage: "verify", detail: "完整填写完成", percent: 100 });

  return {
    fields,
    outcome,
    adapterId: plan.adapterId,
    adapterName: plan.adapterName,
    adapterConfidence: plan.adapterConfidence,
    aiUsed: plan.aiUsed,
    beforeSnapshots,
  };
}

export async function runSmartFillPipeline(
  options?: PipelineOptions,
): Promise<PipelineResult> {
  const { signal, onProgress } = options || {};
  const report = (stage: PipelineProgress) => onProgress?.(stage);

  // Stage 1: DETECT - identify ATS system
  report({ stage: "detect", detail: "正在识别网站", percent: 5 });
  const detection = detectSite(document, window.location.href);
  logPipelineStage("detect", detection.adapterName, { confidence: detection.confidence });

  // Stage 2: EXPAND - expand dynamic sections
  report({ stage: "expand", detail: "展开可编辑区域", percent: 10 });
  const adapter = atsRegistry.get(detection.adapterId);
  const selectorOverrides = adapter?.getSelectorOverrides?.();
  await expandEditableSections({
    editLabels: adapter?.getSectionExpandInstructions?.()
      ?.flatMap((s) => [s.expandButtonText]) || undefined,
    sectionExpandSelectors: detection.capabilities.sectionExpandSelectors,
    signal,
  });

  // Stage 2.5: ADD ENTRIES - click "add" buttons to create new entry rows
  report({ stage: "addEntries", detail: "添加新条目", percent: 15 });
  const profile = await loadProfile();
  const catalog = buildProfileCatalog(profile);

  let moduleCountMap = new Map<string, number>();
  try {
    const mcResponse = await chrome.runtime.sendMessage({ type: "SMART_FILL_MODULE_COUNT" });
    if (mcResponse?.ok && Array.isArray(mcResponse.modules)) {
      for (const mod of mcResponse.modules) {
        moduleCountMap.set(mod.module_name, mod.count);
      }
    }
  } catch { /* module-count unavailable */ }

  if (moduleCountMap.size > 0) {
    await addNewEntriesFromModuleCount(moduleCountMap, {
      signal,
      adapterAddInstructions: adapter?.getAddButtonInstructions?.(),
    });
  } else {
    await addNewEntries(profile, { signal });
  }

  const scanStats = { crossOriginIframeCount: 0 };
  const scanOptions = {
    adapter: {
      supportedFrameworks: detection.capabilities.supportedFrameworks as string[],
      sectionExpandSelectors: detection.capabilities.sectionExpandSelectors,
      pageStructure: selectorOverrides?.pageStructure,
    },
    labelSelector: selectorOverrides?.labelSelector,
    containerSelector: selectorOverrides?.containerSelector,
    sectionSelector: selectorOverrides?.sectionSelector,
    signal,
    stats: scanStats,
  };

  // Stage 4: PROFILE - profile already loaded in addEntries stage
  report({ stage: "profile", detail: "读取档案数据", percent: 30 });

  const aliases = adapter?.getIntentAliases?.() || {};
  let aiUsed = false;
  const allFields: ScannedField[] = [];
  const allResults: WriteResult[] = [];
  let lastRoundFields: ScannedField[] = [];

  for (let roundIndex = 1; roundIndex <= MAX_SMART_FILL_ROUNDS; roundIndex++) {
    // Stage 3: SCAN - scan DOM for form fields
    report({ stage: "scan", detail: `正在扫描表单字段 (${roundIndex}/${MAX_SMART_FILL_ROUNDS})`, percent: roundIndex === 1 ? 20 : 80 });
    const scanResult = await scanFields(document, scanOptions);
    const fields = (Array.isArray(scanResult) ? scanResult : [])
      .filter((field) => field.element.getAttribute("data-offeru-filled") !== "1");
    if (signal?.aborted) throw new Error("Aborted");
    lastRoundFields = fields;
    mergeScannedFields(allFields, fields);
    logPipelineStage("scan", `第 ${roundIndex} 轮发现 ${fields.length} 个待填字段`);

    if (fields.length === 0) break;
    if (roundIndex === 1 && fields.length === 0) {
      return {
        fields: [],
        outcome: emptyOutcome(),
        adapterId: detection.adapterId,
        adapterName: detection.adapterName,
        adapterConfidence: detection.confidence,
        aiUsed: false,
      };
    }

    // Stage 6: MATCH - deterministic field-map + rule-based + AI field matching
    report({ stage: "match", detail: `正在匹配字段 (${roundIndex}/${MAX_SMART_FILL_ROUNDS})`, percent: 50 });

    let candidates = new Map<string, MatchCandidate>();

    try {
      const fieldMapCandidates = await requestFieldMap(fields);
      if (fieldMapCandidates.size > 0) {
        candidates = fieldMapCandidates;
      }
    } catch { /* field-map failed, fall through to rules */ }

    const ruleCandidates = matchFieldsWithRules(fields, profile, aliases as Record<string, string>);
    for (const [fieldId, candidate] of ruleCandidates) {
      if (!candidates.has(fieldId)) {
        candidates.set(fieldId, candidate);
      }
    }

    // AI mapping for unmatched fields
    report({ stage: "match", detail: `AI 正在匹配字段 (${roundIndex}/${MAX_SMART_FILL_ROUNDS})`, percent: 70 });
    try {
      const aiSettings = await getAiSettings();
      if (aiSettings.enabled && (profile.availableCount || 0) > 0) {
        const unmatched = fields.filter((f) => !candidates.has(f.fieldId));
        if (unmatched.length > 0) {
          const aiMappings = await requestAiMapping(unmatched, profile, detection.adapterId);
          if (aiMappings.length > 0) {
            candidates = mergeAiCandidates(
              candidates,
              aiMappings,
              MATCH.aiConfidenceThreshold,
              catalog,
              fields,
            );
            aiUsed = true;
          }
        }
      }
    } catch { /* AI failed, continue with rule candidates */ }

    // Stage 7: WRITE - write values to fields (hard-blocked fields never reach the writer)
    report({ stage: "write", detail: `正在填写表单 (${roundIndex}/${MAX_SMART_FILL_ROUNDS})`, percent: 80 });
    const writableFields = fields.filter(
      (field) => !isHardBlockedField(field, candidates.get(field.fieldId)),
    );
    const results = await writeBatch(writableFields, candidates, {
      signal,
      adapterId: detection.adapterId,
      optionSelectorConfig: selectorOverrides?.optionSelectorConfig,
      onFieldDone: (result) => {
        logRunEntry({
          scope: "smart-fill.field",
          severity: result.written ? "info" : "warn",
          payload: { roundIndex, ...result },
        });
      },
    });
    allResults.push(...results);

    const wroteCount = results.filter((result) => result.written || result.recovered).length;
    if (wroteCount === 0) break;
    await sleep(ROUND_SETTLE_DELAY_MS);
  }

  const fields = allFields.length > 0 ? allFields : lastRoundFields;
  if (fields.length === 0) {
    return {
      fields: [],
      outcome: emptyOutcome(),
      adapterId: detection.adapterId,
      adapterName: detection.adapterName,
      adapterConfidence: detection.confidence,
      aiUsed: false,
    };
  }

  // Stage 8: VERIFY - evaluate results
  report({ stage: "verify", detail: "检查填写结果", percent: 95 });
  const outcome = evaluateOutcome(fields, allResults, aiUsed);

  logPipelineStage("verify", `填写完成: ${outcome.filledCount}/${outcome.matchedCount}`, {
    filledCount: outcome.filledCount,
    pendingCount: outcome.pendingCount,
    aiUsed,
  });

  return {
    fields,
    outcome,
    adapterId: detection.adapterId,
    adapterName: detection.adapterName,
    adapterConfidence: detection.confidence,
    aiUsed,
  };
}

function mergeScannedFields(target: ScannedField[], incoming: ScannedField[]): void {
  const seen = new Set(target.map((field) => field.structureToken || field.cssPath || field.fieldId));
  for (const field of incoming) {
    const key = field.structureToken || field.cssPath || field.fieldId;
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(field);
  }
}


function evaluateOutcome(
  fields: ScannedField[],
  results: WriteResult[],
  aiUsed: boolean,
): SmartFillOutcome {
  const resultMap = new Map(results.map((r) => [r.fieldId, r]));
  const filled: WriteResult[] = [];
  const pending: ScannedField[] = [];
  const protectedFields: ScannedField[] = [];
  const matchedIds = new Set(results.map((r) => r.fieldId));

  for (const field of fields) {
    const result = resultMap.get(field.fieldId);
    if (result?.written) {
      filled.push(result);
    } else if (result?.failureReason === "existing_value") {
      field.runtime.failureReason = "existing_value";
      protectedFields.push(field);
    } else {
      // Tag field with reason: no_match vs write_failed vs write_blocked
      if (!matchedIds.has(field.fieldId)) {
        field.runtime.failureReason = "no_match";
      } else if (result && !result.written) {
        field.runtime.failureReason = result.failureReason || "write_failed";
      }
      pending.push(field);
    }
  }

  const requiredTotal = fields.filter((f) => f.isRequired).length;
  const requiredFilled = fields.filter(
    (f) => f.isRequired && resultMap.get(f.fieldId)?.verified,
  ).length;

  return {
    scannedFields: fields,
    results,
    filledCount: filled.length,
    matchedCount: results.filter((r) => r.written || r.recovered).length,
    pendingFields: pending,
    pendingCount: pending.length,
    skippedCount: protectedFields.length,
    protectedCount: protectedFields.length,
    requiredTotal,
    requiredFilled,
    submitReadiness: pending.filter((f) => f.isRequired).length === 0,
    aiUsed,
    aiChannel: aiUsed ? "plugin-direct" : "none",
  };
}

function emptyOutcome(): SmartFillOutcome {
  return {
    scannedFields: [],
    results: [],
    filledCount: 0,
    matchedCount: 0,
    pendingFields: [],
    pendingCount: 0,
    skippedCount: 0,
    protectedCount: 0,
    requiredTotal: 0,
    requiredFilled: 0,
    submitReadiness: false,
    aiUsed: false,
    aiChannel: "none",
  };
}

export const __PipelineInternals = {
  evaluateOutcome,
  emptyOutcome,
};
