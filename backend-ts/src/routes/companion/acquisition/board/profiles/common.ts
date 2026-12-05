// Shared helpers for board profiles. Each site supplies its own URLs and risk
// codes; this file only contains defensive payload flattening and field maps.

import type { RawJob } from "@offeru/core";

import type { BoardSiteProfile, BoardSourceId } from "../types";

export function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function firstString(...values: unknown[]): string {
  for (const value of values) {
    const text = str(value);
    if (text) return text;
  }
  return "";
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function genericBoardList(
  source: BoardSourceId,
  label: string,
  raw: unknown,
  detailBase: string,
): { items: RawJob[]; has_more: boolean } {
  const root = obj(raw);
  const data = obj(root.data ?? root.zpData ?? root);
  const rows = asArray(data.jobList ?? data.list ?? data.records ?? data.items ?? data.jobs);
  const items: RawJob[] = [];
  for (const row of rows) {
    const job = obj(row);
    const id = firstString(job.jobId, job.id, job.positionId, job.encryptJobId, job.jobAdId);
    const title = firstString(job.jobName, job.title, job.jobTitle, job.positionName);
    if (!id || !title) continue;
    const company = firstString(job.companyName, job.company, job.brandName, job.companyShortName);
    const location = firstString(job.cityName, job.city, job.workCity, job.location);
    const url = firstString(job.jobUrl, job.url, job.positionUrl) || `${detailBase}${encodeURIComponent(id)}`;
    const jd = firstString(job.jobDescription, job.description, job.jd);
    items.push({
      source,
      source_job_id: id,
      title,
      company: company || label,
      location,
      url,
      jd,
      ...(firstString(job.salaryDesc, job.salary) ? { salary: firstString(job.salaryDesc, job.salary) } : {}),
      ...(firstString(job.postedAt, job.publishTime, job.updateTime) ? { posted_at: firstString(job.postedAt, job.publishTime, job.updateTime).slice(0, 10) } : {}),
      tags: [label],
    });
  }
  const total = Number(data.total ?? data.count ?? 0);
  const hasMore = Boolean(data.hasMore ?? data.has_more) || (Number.isFinite(total) && total > items.length);
  return { items, has_more: hasMore };
}

export function baseProfile(
  partial: BoardSiteProfile,
): BoardSiteProfile {
  return partial;
}
