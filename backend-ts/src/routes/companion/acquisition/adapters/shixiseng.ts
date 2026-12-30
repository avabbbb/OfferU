// Shixiseng adapter: wraps the v1 anonymous SSR fetcher in the multi-source
// contract. No login, no Cookie, no anti-bot bypass.

import {
  sourceDefinition,
  type AdapterFetchInput,
  type AdapterFetchResult,
  type AcquisitionRunContext,
  type JobAcquisitionFetcher,
  type JobAcquisitionItem,
  type JobSourceAdapter,
  type RawJob,
} from "@offeru/core";

import { ShixisengFetcher } from "../../shixiseng";

function sourceJobId(url: string): string {
  const intern = /\/intern\/(inn_[0-9A-Za-z]+)/.exec(url);
  if (intern) return intern[1];
  const path = new URL(url).pathname.replace(/\/+$/, "");
  return path.slice(path.lastIndexOf("/") + 1).replace(/\.(?:html?|shtml)$/i, "");
}

function toRaw(item: JobAcquisitionItem): RawJob {
  const url = String(item.url ?? "").trim();
  let id = "";
  try {
    id = sourceJobId(url);
  } catch {
    id = "";
  }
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

  async fetch(input: AdapterFetchInput, _ctx: AcquisitionRunContext): Promise<AdapterFetchResult> {
    const items = await this.fetcher.fetch({
      keywords: input.keywords,
      location: input.location,
      max_results: input.max_results,
    });
    return {
      status: "completed",
      items: items.map(toRaw),
      cursor: null,
    };
  }
}
