// Input validation shared by the Agent tool, the companion enqueue path, and
// the executor. Unknown sources are rejected before anything is queued.

import { CoreError } from "../../types";
import { isAcquisitionSourceId, sourceLabel } from "./registry";
import type { AcquisitionInput, AcquisitionSourceId, HireCategory } from "./types";

const QUERY_SPLIT = /[,，、;；|\n]+/;
const MAX_KEYWORDS = 5;
const DEFAULT_MAX_RESULTS = 30;
const MAX_RESULTS = 100;
const MAX_SOURCES = 14;
const HIRE_TYPES = new Set<HireCategory>(["intern", "campus", "experienced", "any"]);

const asObject = (raw: unknown): Record<string, unknown> =>
  raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};

function booleanOr(raw: unknown, fallback: boolean): boolean {
  return typeof raw === "boolean" ? raw : fallback;
}

export function validateAcquisitionInput(raw: unknown): AcquisitionInput {
  const input = asObject(raw);

  const rawSources = input.source_ids;
  if (!Array.isArray(rawSources) || !rawSources.length) {
    throw new CoreError("source_ids 必须是非空数组：至少选 1 个采集来源", "invalid");
  }
  const sourceIds = [...new Set(rawSources.map((value) => String(value).trim()).filter(Boolean))];
  if (sourceIds.length > MAX_SOURCES) {
    throw new CoreError(`采集来源最多 ${MAX_SOURCES} 个，当前 ${sourceIds.length} 个`, "invalid");
  }
  if (!sourceIds.length) throw new CoreError("source_ids 必须是非空数组", "invalid");
  for (const id of sourceIds) {
    if (!isAcquisitionSourceId(id)) {
      throw new CoreError(`未知来源：${id}。可用来源：${sourceLabel("shixiseng")} 等 ${MAX_SOURCES} 个`, "invalid");
    }
  }

  const query = typeof input.query === "string"
    ? input.query.trim()
    : Array.isArray(input.keywords)
      ? input.keywords.map((value) => String(value).trim()).filter(Boolean).join("、")
      : "";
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

  const rawHireType = input.hire_type;
  if (rawHireType !== undefined && rawHireType !== null && !HIRE_TYPES.has(rawHireType as HireCategory)) {
    throw new CoreError("hire_type 只能是 intern / campus / experienced / any", "invalid");
  }
  const hireType = (rawHireType as HireCategory | undefined) ?? "any";

  const includeBoss = booleanOr(input.include_boss, false);
  const includeLoginSources = booleanOr(input.include_login_sources, false) || includeBoss;

  return {
    source_ids: sourceIds as AcquisitionSourceId[],
    keywords,
    location,
    max_results: maxResults,
    hire_type: hireType,
    include_login_sources: includeLoginSources,
    include_boss: includeBoss,
  };
}

export function formatAcquisitionSummary(input: AcquisitionInput): string {
  const labels = input.source_ids.map((id) => sourceLabel(id)).join("、");
  const parts = [
    `采集岗位：${labels}`,
    `关键词：${input.keywords.join("、")}`,
    input.location ? `城市：${input.location}` : "",
    `每个来源最多 ${input.max_results} 条`,
  ].filter(Boolean);
  return parts.join("｜");
}
