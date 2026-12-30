// add_job / enrich_jobs (evaluate_jobs lives in ../research/evaluate.ts),
// ported from backend/app/core/tools.py. Writes go through saveRecord, one undoable change each.

import { label, stable } from "../labels";
import { findJobByUrl, jobsByUrl, knownTags, mergeAutoTags, saveRecord } from "../operations";
import { CoreError, isCoreError, type Json, type StoredRecord } from "../types";
import { autoTags, extractIntake, guessIntake, hireFromUrl } from "./job-intake";
import { officialKind } from "../research/official-sources";
import { API_COMPANIES, findViaApi, hostOf, parseWant, splitName, type OfficialPosting } from "./job-sources";
import { fetchPage, hostIn, NO_SEARCH, PASTE_ONLY_DOMAINS, RESTRICTED_DOMAINS, type FetchPageResult, type SearchResult } from "./net";
import { guard as runGuard, guardCounts, guardWarning, type GuardCounts } from "./posting-guard";
import type { ToolDeps } from "./deps";
import { assessLead, isDiscoveredAt, isLeadVerification, LEAD_STATUS } from "../lead-policy";

const truthy = (value: unknown) => value !== null && value !== undefined && value !== "" && value !== false && value !== 0
  && !(Array.isArray(value) && !value.length)
  && !(typeof value === "object" && !Array.isArray(value) && value !== null && !Object.keys(value as object).length);
const compact = (data: Json): Json => Object.fromEntries(Object.entries(data).filter(([, value]) => truthy(value)));
const NO_MODEL_SPLIT = "没配模型，没法拆 JD";

/** 一行、很短、不是链接：当成「公司 岗位」去联网找。 */
function isJobName(text: string): boolean {
  return !text.includes("\n") && [...text].length <= 60 && !/https?:\/\//.test(text);
}

type Page = (FetchPageResult | OfficialPosting) & { guard?: GuardCounts | null; warning?: string | null };

/** 线索来源字段（演示闭环 M2）：发现时间、核验级别及其证据、演示标记。都是可选的，不给就不写。 */
export type LeadInput = { discovered_at?: string | null; verification?: string | null; verification_evidence?: Json | null; demo?: boolean | null; skip_llm?: boolean | null };

/** 校验线索字段。演示种子 / official 证据的规范化在 saveRecord 里统一做（lead-policy normalizeVerification）。 */
function leadFields(lead: LeadInput | undefined): Json {
  const data: Json = {};
  if (!lead) return data;
  const at = typeof lead.discovered_at === "string" ? lead.discovered_at.trim() : "";
  if (at) {
    if (!isDiscoveredAt(at)) throw new CoreError("discovered_at 要是 YYYY-MM-DD 或 ISO 时间（如 2026-12-09T10:00:00+08:00）");
    data.discovered_at = at;
  }
  if (lead.verification !== undefined && lead.verification !== null && lead.verification !== "") {
    if (!isLeadVerification(lead.verification)) throw new CoreError("verification 只能是 official / poster_original / unverified");
    data.verification = lead.verification;
  }
  if (lead.verification_evidence && typeof lead.verification_evidence === "object") data.verification_evidence = compact(lead.verification_evidence);
  if (lead.demo === true) data.demo = true;
  return data;
}

/** 只有「公司 岗位」时拿官方 JD：腾讯、百度、字节先查官网接口；其余联网搜，只认官方招聘域名和托管招聘系统。 */
async function findOfficialPosting(deps: ToolDeps, name: string): Promise<[string, Page]> {
  const [company, rest] = splitName(name);
  if (company && API_COMPANIES.includes(company) && deps.fetch) {
    let posting: OfficialPosting | null = null;
    let similar: string[] | null = null;
    try {
      [posting, similar] = await findViaApi(deps.fetch, company, rest);
    } catch {
      // 接口不通就退回联网搜，不当成「官网没有」
      posting = null;
      similar = null;
    }
    if (posting) return [posting.url, posting];
    if (similar !== null) {
      const near = similar.length ? `官网上名字相近的有：${similar.join("、")}，要的是其中一个就贴它的链接。` : "";
      throw new CoreError(`${company}招聘官网没找到「${rest}」，没存。${near}这个岗位可能只挂在 BOSS 等平台上：把 JD 文字贴进来就行`);
    }
  }
  if (!deps.search?.available) {
    throw new CoreError(`只有「${name}」要联网找官方岗位页。${NO_SEARCH}也可以直接贴岗位链接或 JD`, "not_configured");
  }
  const blocked = [...RESTRICTED_DOMAINS, ...PASTE_ONLY_DOMAINS];
  const tokens = name.split(/[\s·|/,，、]+/).filter(Boolean);
  const owner = (company || tokens[0] || "").toLowerCase();
  const seen = new Set<string>();
  const skipped: string[] = [];
  const ranked: Array<[number, string]> = [];
  for (const query of [`${name} 招聘 官网`, `${name} 岗位详情 投递`]) {
    // 搜索服务报错（key 失效、额度用完）直接报出来，不当成「没找到」。
    const results: SearchResult[] = await deps.search.search(query, 8);
    for (const result of results) {
      const url = String(result.url ?? "").trim();
      const host = hostOf(url);
      if (!url || seen.has(url) || !host || hostIn(host, blocked)) continue;
      seen.add(url);
      const kind = officialKind(url, company);
      if (!kind) {
        skipped.push(host);
        continue;
      }
      const title = String(result.title ?? "").toLowerCase();
      ranked.push([(kind === "own" ? 4 : 2) + tokens.filter((t) => title.includes(t.toLowerCase())).length * 2, url]);
    }
  }
  ranked.sort((a, b) => b[0] - a[0]);
  const tried: string[] = [];
  for (const [, url] of ranked.slice(0, 4)) {
    let page: FetchPageResult;
    try {
      page = await fetchPage(deps.fetch, url, { spaRender: deps.spaRender ?? null });
    } catch {
      tried.push(hostOf(url) || url);
      continue;
    }
    const body = `${page.title}\n${page.text}`.toLowerCase();
    const matched = tokens.filter((t) => body.includes(t.toLowerCase())).length;
    if (page.text.length >= 200 && owner && body.includes(owner) && matched * 2 >= tokens.length) return [url, page];
    tried.push(hostOf(url) || url);
  }
  const where = tried.length ? `（试过：${[...new Set(tried)].join("、")}）` : "";
  const other = skipped.length ? `搜到的 ${[...new Set(skipped)].slice(0, 4).join("、")} 不是官方招聘站，没采用。` : "";
  throw new CoreError(`联网没找到「${name}」能直接读到正文的官方岗位页${where}，没存。${other}把官网岗位链接或 JD 文字贴进来`);
}

/**
 * 没配模型时从第一行认出「公司 岗位（城市）」：认得的公司（官方招聘域名表 + 别名）才拆，
 * 认不出就不填，岗位名仍由 guessIntake 给。guessIntake 本身和 Python 版逐字节对齐，这里不改它。
 */
function guessHead(source: string): Json {
  const first = source.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
  if ([...first].length > 60) return {};
  const [company, rest] = splitName(first);
  if (!company || !rest) return {};
  const [title, city] = parseWant(rest.replace(/[（(]\s*[）)]/g, ""));
  const cleanTitle = title.replace(/[（(]\s*[）)]/g, "").trim();
  return compact({ company, title: cleanTitle || null, city: city || null });
}

/** JD text for sameness checks: no whitespace, no punctuation. */
const squashJd = (value: unknown): string => String(value ?? "").replace(/[\s\p{P}\p{S}]+/gu, "");

/**
 * 贴链接、JD 或只写「公司 岗位」建岗位。sourceUrl 是贴来的 JD 文字原本所在的页面：
 * 只记成 job.url（来源和按链接去重都靠它），不抓取、不联网找。
 */
export async function addJob(deps: ToolDeps, rawText: string, sourceUrl?: string | null, lead?: LeadInput): Promise<Json> {
  const { store, ctx } = deps;
  const text = rawText.trim();
  if (!text) throw new CoreError("要给岗位链接或 JD 文本");
  if (sourceUrl && !/^https?:\/\/\S+$/.test(sourceUrl)) throw new CoreError("source_url 只支持 http/https 链接");
  const leadInfo = leadFields(lead);
  let fetchedAt: string | null = null;
  let url: string | null = /^https?:\/\/\S+$/.test(text) ? text : null;
  let page: Page | null = null;
  if (!url && !sourceUrl && isJobName(text)) [url, page] = await findOfficialPosting(deps, text);
  let source = text;
  let guardInfo: GuardCounts | null;
  let warn: string | null;
  if (url) {
    page = page ?? await fetchPage(deps.fetch, url, { spaRender: deps.spaRender ?? null });
    fetchedAt = ctx.now;
    if (page.text.length < 200) throw new CoreError("这个页面要登录或靠 JS 渲染，抓不到正文，没存。用插件「存为岗位」，或者把 JD 文字贴进来");
    source = `${page.title}\n${page.text}`;
    guardInfo = page.guard ?? null;
    warn = page.warning ?? null;
  } else {
    const [clean, findings] = runGuard(text, false);
    source = clean;
    guardInfo = guardCounts(findings);
    warn = guardWarning(findings);
  }
  url = url ?? sourceUrl ?? null;
  // 同一链接已经存过、JD 也一样：不用再让模型拆一遍（重复存只会补空字段），直接告诉调用方用已有岗位。
  // 冷启动实测 2026-12-05：没配模型时这一步白白多答一轮 handoff，答完才知道 existed。
  if (url && !page) {
    const same = (await jobsByUrl(store, url)).find((job) => {
      const saved = squashJd(job.jd);
      const pasted = squashJd(source);
      return saved.length > 0 && pasted.length > 0 && (saved === pasted || saved.includes(pasted));
    });
    if (same) {
      const out: Json = {
        record: same,
        change_ids: [],
        existed: true,
        guard: guardInfo,
        warning: [warn, `这个链接和 JD 已经存过：#${same.id}「${label(same)}」，没有新建也没有改动；直接用这个岗位（评估、定制简历都传 ${same.id}），不要重复评估已有岗位。`].filter(Boolean).join("\n"),
      };
      return out;
    }
  }
  const known = await knownTags(store);
  const fields: Json = deps.llm && !lead?.skip_llm ? await extractIntake(deps.llm, source, known) : { ...guessIntake(source), ...guessHead(source) };
  const posting = (fields.posting ?? {}) as Json;
  const hire = url && !posting.hire_type ? hireFromUrl(url) : "";
  if (hire) fields.posting = { ...posting, hire_type: hire };
  const auto = autoTags(fields, url);
  delete fields.tags;
  const deadline = fields.deadline as string | undefined;
  delete fields.deadline;
  const how = fields.apply as string | undefined;
  delete fields.apply;
  const data: Json = {
    ...fields,
    jd: fields.jd || source,
    url,
    source: url ? hostOf(url) || null : null,
    notes: [warn, how ? `投递方式：${how}` : null].filter(Boolean).join("\n") || null,
    ...leadInfo,
  };
  // 旧 / 失效线索（lead-policy）：有关闭或过期证据才标 stale（失效），证据记在 lead_evidence；只是发现得早 → needs_review（待复核）。
  const freshness = assessLead(source, data.discovered_at, ctx.today, deadline);
  if (freshness.status) {
    data.lead_status = freshness.status;
    data.lead_evidence = freshness.evidence;
  }
  // official 而调用方没给证据、这次又真的抓了官方页面：抓取记录就是证据（url + 抓取时间 + 页面标题摘录）。
  if (data.verification === "official" && !data.verification_evidence && page && url && fetchedAt && officialKind(url, String(data.company ?? ""))) {
    data.verification_evidence = compact({ url, fetched_at: fetchedAt, excerpt: String(page.title ?? "").slice(0, 120), source: "add_job 抓取" });
  }
  if (!data.company && !data.title) data.title = guessIntake(source).title;
  // Duplicate link: keep the existing job byte-for-byte. Re-fetching a longer page or generating
  // new auto tags must not overwrite user-owned fields or turn a re-add into a re-evaluation.
  const duplicate = url ? await findJobByUrl(store, url, data) : null;
  if (duplicate) {
    return {
      record: duplicate,
      change_ids: [],
      existed: true,
      guard: guardInfo,
      warning: [warn, `这个链接已经存过：#${duplicate.id}「${label(duplicate)}」，保留原岗位信息与 JD，没有新建也没有改动；不要重复评估已有岗位（除非用户明确要求重评）。`].filter(Boolean).join("\n"),
    };
  }
  Object.assign(data, mergeAutoTags(url ? await findJobByUrl(store, url, data) : null, auto));
  // 岗位和截止事项同一事务、同一批次写入（W2-3）：撤销一起撤，不会只剩一半。
  const saved = await saveRecord(store, { type: "job", data: compact(data) }, ctx, deadline ? { deadline } : {});
  // 链接撞上了公司 / 岗位名明显不同的已存岗位：没合并，另存一条，并告诉用户（可能是列表页链接，或同一链接换了岗位）。
  const clash = url && !saved.existed
    ? (await jobsByUrl(store, url)).filter((job) => job.id !== saved.record.id).map((job) => `#${job.id}「${label(job)}」`)
    : [];
  if (saved.existed && !clash.length) {
    warn = [warn, `这个链接已经存过：合并进了 #${saved.record.id}「${label(saved.record)}」（只补了原来空着的字段），没有新建。`].filter(Boolean).join("\n");
  }
  if (clash.length) {
    const note = `这个链接已存过 ${clash.join("、")}，但公司或岗位名对不上，没合并，另存成了新岗位；如果其实是同一个岗位，删掉多的那条即可。`;
    warn = [warn, note].filter(Boolean).join("\n");
  }
  if (freshness.status === "stale") {
    warn = [warn, `线索可能已失效：${freshness.evidence.join("；")}。证据已记在岗位上；先到官网或原帖核实还在招，Agent 不能把它存为「待投」或「已投递」。`].filter(Boolean).join("\n");
  } else if (freshness.status === "needs_review") {
    warn = [warn, `线索${LEAD_STATUS.needs_review}：${freshness.evidence.join("；")}。这不等于失效，投之前先确认岗位还在。`].filter(Boolean).join("\n");
  }
  if (saved.notes?.length) warn = [warn, ...saved.notes].filter(Boolean).join("\n");
  const out: Json = {
    record: saved.record,
    change_ids: saved.change_id ? [saved.change_id] : [],
    existed: saved.existed,
    guard: guardInfo,
  };
  if (warn) out.warning = warn;
  if (saved.deadline_change_id) (out.change_ids as number[]).push(saved.deadline_change_id);
  return out;
}

/** 给已存的岗位补 job.posting；只写 posting，顶层字段只补空的，不动 JD 和投递状态。 */
export async function enrichJobs(deps: ToolDeps, ids?: number[] | null, redo = false): Promise<Json> {
  const { store, ctx } = deps;
  if (!deps.llm) throw new CoreError(NO_MODEL_SPLIT, "unsupported");
  let jobs: StoredRecord[];
  if (ids?.length) {
    const found = await Promise.all(ids.map((id) => store.get("job", id)));
    const missing = ids.filter((_, index) => !found[index]).map(String);
    if (missing.length) throw new CoreError("岗位不存在：#" + missing.join("、#"), "not_found");
    jobs = found as StoredRecord[];
  } else {
    jobs = (await store.all("job")).filter((job) => redo || !truthy(job.posting));
  }
  jobs = jobs.filter((job) => String(job.jd ?? "").trim());
  const known = await knownTags(store);
  const changeIds: number[] = [];
  const items: Json[] = [];
  const failed: string[] = [];
  for (const job of jobs) {
    const source = [job.company, job.title, job.city, String(job.jd)].filter(truthy).map(String).join("\n");
    let fields: Json;
    try {
      fields = await extractIntake(deps.llm, source, known);
    } catch (cause) {
      if (isCoreError(cause) && cause.code === "invalid") {
        failed.push(label(job));
        continue;
      }
      throw cause;
    }
    const data: Json = Object.fromEntries(["company", "title", "city"].filter((key) => truthy(fields[key]) && !truthy(job[key])).map((key) => [key, fields[key]]));
    const detail: Json = { ...((fields.posting ?? {}) as Json) };
    if (!detail.hire_type) {
      const hire = hireFromUrl(job.url);
      if (hire) detail.hire_type = hire;
    }
    if (Object.keys(detail).length) data.posting = detail;
    const auto = autoTags({ city: job.city || fields.city, posting: detail, tags: fields.tags }, job.url);
    const merged = mergeAutoTags(job, auto);
    if (stable([merged.tags, merged.auto_tags]) !== stable([job.tags ?? null, job.auto_tags ?? null])) Object.assign(data, merged);
    if (!Object.keys(data).length) {
      failed.push(label(job));
      continue;
    }
    const saved = await saveRecord(store, { type: "job", id: job.id, data }, ctx);
    changeIds.push(saved.change_id!);
    items.push({ id: job.id, label: label(job), keywords: ((data.posting ?? {}) as Json).keywords ?? [] });
  }
  return { count: items.length, change_ids: changeIds, items, failed };
}
