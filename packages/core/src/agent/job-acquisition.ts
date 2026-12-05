// Job acquisition domain rules (v1: Shixiseng only). Pure core: the actual
// fetcher is injected by the companion; tests use a fake. No node:* imports.

import { CoreError, type CoreContext, type CoreStore, type Json } from "../types";
import { findJobByUrl, saveRecord } from "../operations";
import { todayIso } from "../labels";
import type { BackgroundTask } from "./background-tasks";

export type AcquisitionSourceId = "shixiseng";

export interface AcquisitionSource {
  id: AcquisitionSourceId;
  label: string;
  enabled: boolean;
  ready: boolean;
  note: string;
}

export interface AcquisitionInput {
  source_ids: AcquisitionSourceId[];
  keywords: string[];
  location: string;
  max_results: number;
}

export interface JobAcquisitionItem {
  title: string;
  company: string;
  location?: string;
  url: string;
  jd?: string;
  salary?: string;
  apply_url?: string;
  posted_at?: string;
  employment_type?: string;
  tags?: string[];
}

export interface JobAcquisitionFetcher {
  fetch(input: {
    keywords: string[];
    location: string;
    max_results: number;
  }): Promise<JobAcquisitionItem[]>;
}

export interface AcquisitionSourceResult {
  source: AcquisitionSourceId;
  label: string;
  status: "completed" | "partial" | "failed";
  total_fetched: number;
  created_count: number;
  skipped_count: number;
  warnings: string[];
  error: string;
}

export type JobAcquisitionResult = Json & {
  outcome_status: "completed" | "partial" | "failed";
  total_fetched: number;
  created_count: number;
  skipped_count: number;
  batch_tag: string;
  warnings: string[];
  error: string;
  source_results: AcquisitionSourceResult[];
};

const SOURCES: AcquisitionSource[] = [
  {
    id: "shixiseng",
    label: "实习僧",
    enabled: true,
    ready: true,
    note: "桌面伴侣本机采集；不登录、不读取 Cookie、不绕反爬。",
  },
];

const QUERY_SPLIT = /[,，、;；|\n]+/;
const MAX_KEYWORDS = 5;
const DEFAULT_MAX_RESULTS = 30;
const MAX_RESULTS = 100;

export function listAcquisitionSources(): AcquisitionSource[] {
  return SOURCES.map((source) => ({ ...source }));
}

export function validateAcquisitionInput(raw: unknown): AcquisitionInput {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Json : {};
  const rawSources = input.source_ids;
  if (!Array.isArray(rawSources) || !rawSources.length) {
    throw new CoreError("source_ids 必须是非空数组；v1 仅支持 [\"shixiseng\"]", "invalid");
  }
  const sourceIds = [...new Set(rawSources.map((value) => String(value).trim()).filter(Boolean))];
  if (sourceIds.length !== 1 || sourceIds[0] !== "shixiseng") {
    throw new CoreError("v1 仅支持 source_ids=[\"shixiseng\"]；其他来源尚未接入", "invalid");
  }

  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (!query) throw new CoreError("query 不能为空：请提供关键词", "invalid");
  const keywords = [...new Set(query.split(QUERY_SPLIT).map((value) => value.trim()).filter(Boolean))];
  if (!keywords.length) throw new CoreError("query 至少要包含 1 个关键词", "invalid");
  if (keywords.length > MAX_KEYWORDS) {
    throw new CoreError(`关键词最多 ${MAX_KEYWORDS} 个，当前 ${keywords.length} 个；请合并或缩减后重试`, "invalid");
  }

  const rawLocation = input.location;
  if (rawLocation !== undefined && rawLocation !== null && typeof rawLocation !== "string") {
    throw new CoreError("location 必须是字符串", "invalid");
  }
  const location = typeof rawLocation === "string" ? rawLocation.trim() : "";

  const rawMax = input.max_results;
  if (rawMax !== undefined && rawMax !== null && (typeof rawMax !== "number" || !Number.isInteger(rawMax) || rawMax < 1 || rawMax > MAX_RESULTS)) {
    throw new CoreError(`max_results 必须是 1–${MAX_RESULTS} 的整数`, "invalid");
  }
  const maxResults = rawMax === undefined || rawMax === null ? DEFAULT_MAX_RESULTS : rawMax;

  return { source_ids: ["shixiseng"], keywords, location, max_results: maxResults };
}

export function formatAcquisitionSummary(input: AcquisitionInput): string {
  const source = SOURCES.find((item) => item.id === input.source_ids[0]);
  const parts = [
    `采集岗位：${source?.label ?? "实习僧"}`,
    `关键词：${input.keywords.join("、")}`,
    input.location ? `城市：${input.location}` : "",
    `最多 ${input.max_results} 条`,
  ].filter(Boolean);
  return parts.join("｜");
}

function batchTag(task: BackgroundTask, today: string): string {
  const date = today.replace(/[^0-9]/g, "").slice(0, 8) || todayIso().replace(/-/g, "");
  const suffix = task.id.replace(/[^A-Za-z0-9]/g, "").slice(-6) || "000000";
  return `采集批次:${date}-${suffix}`;
}

function toJobData(item: JobAcquisitionItem, fallbackLocation: string, tag: string): Json {
  const data: Json = {
    title: item.title.trim() || "未命名岗位",
    company: item.company.trim() || "未知公司",
    city: (item.location || fallbackLocation).trim(),
    url: item.url.trim(),
    jd: item.jd ?? "",
    source: "shixiseng",
    status: "saved",
    tags: [...new Set(["实习僧", tag, ...(item.tags ?? [])]
      .map((value) => value.trim())
      .filter((value) => value.length >= 1 && value.length <= 20))].slice(0, 12),
  };
  if (item.salary) data.salary = item.salary;
  if (item.apply_url) data.apply_url = item.apply_url;
  if (item.posted_at) data.posted_at = item.posted_at;
  if (item.employment_type) data.employment_type = item.employment_type;
  return data;
}

/**
 * Run one acquisition task. The fetcher is injected; all writes go through
 * CoreStore job records with URL dedup and a unique batch tag. Throws on
 * fetcher/write failure so the scheduler marks the task failed honestly.
 */
export async function executeJobAcquisitionTask(
  store: CoreStore,
  task: BackgroundTask,
  fetcher: JobAcquisitionFetcher,
  ctx: CoreContext,
  shouldContinue: () => Promise<boolean> = async () => true,
): Promise<JobAcquisitionResult> {
  const checkActive = async () => {
    if (!(await shouldContinue())) throw new CoreError("采集任务已暂停或取消", "conflict");
  };
  await checkActive();
  const payload = task.payload && typeof task.payload === "object" && !Array.isArray(task.payload) ? task.payload : {};
  const input = validateAcquisitionInput({
    source_ids: payload.source_ids ?? ["shixiseng"],
    query: payload.query ?? (Array.isArray(payload.keywords) ? payload.keywords.join("、") : ""),
    location: payload.location,
    max_results: payload.max_results,
  });

  const tag = batchTag(task, ctx.today);
  let items: JobAcquisitionItem[];
  try {
    items = await fetcher.fetch({
      keywords: input.keywords,
      location: input.location,
      max_results: input.max_results,
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new CoreError(`采集失败：${message}`.slice(0, 400), "upstream");
  }
  if (!Array.isArray(items)) throw new CoreError("采集器返回了无效结果", "upstream");

  let created = 0;
  let skipped = 0;
  for (const item of items) {
    await checkActive();
    const url = typeof item?.url === "string" ? item.url.trim() : "";
    if (!url) {
      skipped += 1;
      continue;
    }
    if (await findJobByUrl(store, url)) {
      skipped += 1;
      continue;
    }
    await checkActive();
    const saved = await saveRecord(store, {
      type: "job",
      data: toJobData({ ...item, url }, input.location, tag),
    }, ctx);
    if (saved.existed) skipped += 1;
    else created += 1;
  }

  await checkActive();
  const warnings: string[] = [];
  if (!items.length) {
    warnings.push("没有找到匹配岗位：可能是关键词/城市无结果，或平台暂时限制；可调整条件后重试。");
  }
  if (skipped > 0) warnings.push(`有 ${skipped} 条岗位已存在或被重复返回，已跳过。`);

  const missingDetail = items.filter(item => !item.jd?.trim()).length;
  if (missingDetail > 0) warnings.push(`${missingDetail} 条岗位仅有搜索摘要，详情未获取。`);
  const outcome = missingDetail > 0 ? "partial" : "completed";
  const sourceResult: AcquisitionSourceResult = {
    source: "shixiseng",
    label: "实习僧",
    status: outcome,
    total_fetched: items.length,
    created_count: created,
    skipped_count: skipped,
    warnings,
    error: "",
  };
  return {
    outcome_status: outcome,
    total_fetched: items.length,
    created_count: created,
    skipped_count: skipped,
    batch_tag: tag,
    warnings,
    error: "",
    source_results: [sourceResult],
  };
}
