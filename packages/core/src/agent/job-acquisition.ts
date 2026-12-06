// Job acquisition domain rules. v1 used one injected Shixiseng fetcher; this
// module now re-exports the multi-source contracts and keeps the legacy
// single-fetcher entry point working for old callers/tests.

import { CoreError, type CoreContext, type CoreStore, type Json } from "../types";
import { findJobByUrl, saveRecord } from "../operations";
import type { BackgroundTask } from "./background-tasks";
import { batchTag, normalizeJob } from "./acquisition/normalizer";
import { sourceLabel } from "./acquisition/registry";
import { validateAcquisitionInput } from "./acquisition/validation";
import type {
  AcquisitionInput,
  AcquisitionSourceResult,
  JobAcquisitionResult,
  RawJob,
} from "./acquisition/types";

export * from "./acquisition/types";
export * from "./acquisition/service";
export * from "./acquisition/state-store";
export * from "./acquisition/resilience";
export * from "./acquisition/router";
export { AcquisitionSourceRegistry, acquisitionSourceIds, isAcquisitionSourceId, listAcquisitionSources, sourceDefinition, sourceLabel } from "./acquisition/registry";
export { canonicalJobKey, isAnonymousCompany, normalizeCompanyName } from "./acquisition/normalizer";
export { formatAcquisitionSummary, validateAcquisitionInput } from "./acquisition/validation";
export type { AcquisitionSourceResult };

/** v1 item shape, retained for injected fetchers and old fixtures. */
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

function toRaw(item: JobAcquisitionItem, source: AcquisitionInput["source_ids"][number]): RawJob {
  return {
    source,
    title: item.title,
    company: item.company,
    location: item.location,
    url: item.url,
    jd: item.jd,
    salary: item.salary,
    apply_url: item.apply_url,
    posted_at: item.posted_at,
    employment_type: item.employment_type,
    tags: item.tags,
    hire_type: "intern",
  };
}

/**
 * Legacy single-source executor (Shixiseng v1). New code should use
 * AcquisitionService; this stays so existing tasks and external callers do not
 * break while the multi-source slices land.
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
    hire_type: payload.hire_type,
  });
  if (input.source_ids.length !== 1 || input.source_ids[0] !== "shixiseng") {
    throw new CoreError("兼容执行器只支持 source_ids=[\"shixiseng\"]；多来源或登录态来源请使用 AcquisitionService", "unsupported");
  }
  const source = input.source_ids[0];

  const tag = batchTag(task.id, ctx.today);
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
    const data = normalizeJob(toRaw({ ...item, url }, source), {
      fallbackLocation: input.location,
      batchTag: tag,
      now: ctx.now,
    }) as Json;
    const saved = await saveRecord(store, { type: "job", data }, ctx);
    if (saved.existed) skipped += 1;
    else created += 1;
  }

  const warnings: string[] = [];
  if (!items.length) {
    warnings.push("没有找到匹配岗位：可能是关键词/城市无结果，或平台暂时限制；可调整条件后重试。");
  }
  if (skipped > 0) warnings.push(`有 ${skipped} 条岗位已存在或被重复返回，已跳过。`);
  const missingDetail = items.filter((item) => !item.jd?.trim()).length;
  if (missingDetail > 0) warnings.push(`${missingDetail} 条岗位仅有搜索摘要，详情未获取。`);
  const outcome = missingDetail > 0 ? "partial" : "completed";

  const sourceResult: AcquisitionSourceResult = {
    source,
    label: sourceLabel(source),
    status: outcome,
    total_fetched: items.length,
    created_count: created,
    updated_count: 0,
    skipped_count: skipped,
    warnings,
    error: "",
    actions_required: [],
  };
  return {
    outcome_status: outcome,
    total_fetched: items.length,
    created_count: created,
    updated_count: 0,
    skipped_count: skipped,
    batch_tag: tag,
    warnings,
    error: "",
    source_results: [sourceResult],
    actions_required: [],
  };
}
