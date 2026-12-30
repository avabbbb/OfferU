// Shixiseng adapter: wraps the v1 anonymous SSR fetcher in the multi-source
// contract. No login, no Cookie, no anti-bot bypass.

import {
  jobUrlKey,
  sourceDefinition,
  type AdapterFetchInput,
  type AdapterFetchResult,
  type AcquisitionRunContext,
  type JobAcquisitionFetcher,
  type JobAcquisitionItem,
  type JobSourceAdapter,
  type RawJob,
} from "@offeru/core";

import {
  ShixisengFetcher,
  shixisengSourceJobId,
  type ShixisengFetchContext,
} from "../../shixiseng";

interface ShixisengFetcherLike {
  fetch(
    input: { keywords: string[]; location: string; max_results: number },
    options?: ShixisengFetchContext,
  ): Promise<JobAcquisitionItem[]>;
  lastWarnings?: string[];
  lastStatus?: "completed" | "partial";
}

/** Check every key shape the core service preloads into `known_keys`. */
function knownShixisengItem(url: string, knownKeys?: ReadonlySet<string>): boolean {
  if (!knownKeys || knownKeys.size === 0) return false;
  const value = url.trim();
  if (!value) return false;
  if (knownKeys.has(value)) return true;
  const urlKey = jobUrlKey(value);
  if (urlKey && knownKeys.has(urlKey)) return true;
  const sourceJobId = shixisengSourceJobId(value);
  if (!sourceJobId) return false;
  return knownKeys.has(`shixiseng:${sourceJobId}`) || knownKeys.has(sourceJobId);
}

function toRaw(item: JobAcquisitionItem): RawJob {
  const url = String(item.url ?? "").trim();
  const id = shixisengSourceJobId(url);
  return {
    source: "shixiseng",
    source_job_id: id,
    title: item.title,
    company: item.company,
    location: item.location,
    url,
    jd: item.jd,
    salary: item.salary,
    apply_url: item.apply_url,
    posted_at: item.posted_at,
    ...(item.posted_at ? { posted_at_kind: "refreshed" as const } : {}),
    employment_type: item.employment_type ?? "实习",
    hire_type: "intern",
    tags: item.tags,
  };
}

export class ShixisengAdapter implements JobSourceAdapter {
  readonly id = "shixiseng" as const;
  readonly label = "实习僧";
  readonly capabilities = sourceDefinition("shixiseng")!.capabilities;

  constructor(private readonly fetcher: JobAcquisitionFetcher = new ShixisengFetcher()) {}

  async fetch(input: AdapterFetchInput, ctx: AcquisitionRunContext): Promise<AdapterFetchResult> {
    const fetcher = this.fetcher as unknown as ShixisengFetcherLike;
    const fetchOptions: ShixisengFetchContext = {};
    if (ctx.known_keys) fetchOptions.known_keys = ctx.known_keys;
    if (typeof ctx.deadline_at === "number") fetchOptions.deadline_at = ctx.deadline_at;
    const signal = input.signal ?? ctx.signal;
    if (signal) fetchOptions.signal = signal;

    const items = await fetcher.fetch({
      keywords: input.keywords,
      location: input.location,
      max_results: input.max_results,
    }, fetchOptions);

    const known = ctx.known_keys;
    const fresh = known && known.size > 0
      ? items.filter((item) => !knownShixisengItem(String(item.url ?? ""), known))
      : items;
    const warnings = Array.isArray(fetcher.lastWarnings) ? [...fetcher.lastWarnings] : [];
    const status: AdapterFetchResult["status"] = fetcher.lastStatus === "partial"
      ? "partial"
      : "completed";

    return {
      status,
      items: fresh.map(toRaw),
      cursor: null,
      warnings,
    };
  }
}
