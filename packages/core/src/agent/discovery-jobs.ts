// Public Opportunity Discovery (Hark+):
// Discovers candidate jobs from public official career pages / web search aligned with
// the user's active Career Goal, deduplicating against existing CoreStore jobs via jobUrlKey.
// Strictly obeys AGENTS.md: NEVER scrapes or auto-acts on risk platforms (BOSS / Xiaohongshu).

import { jobUrlKey } from "../operations";
import { PASTE_ONLY_DOMAINS, RESTRICTED_DOMAINS, webSearch, type SearchClient } from "../tools/net";
import type { CoreStore } from "../types";
import { getActiveCareerGoal } from "./goals";

export interface DiscoveredOpportunity {
  title: string;
  url: string;
  snippet: string;
  query: string;
  domain: string;
  engine: string;
  is_official_source: boolean;
  fetched_at: string;
  goal_alignment_score: number;
  matched_keywords: string[];
  already_saved: boolean;
}

export interface OpportunityDiscoveryResult {
  queries_used: string[];
  candidates: DiscoveredOpportunity[];
  skipped_restricted_count: number;
  skipped_duplicate_count: number;
  search_available: boolean;
  message: string;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

const OFFICIAL_CAREER_HOST_RE = /(?:^|\.)(?:jobs\.|careers\.|campus\.|join\.|hire\.|mokahr\.com$|zhiye\.com$|feishu\.cn$|greenhouse\.io$|lever\.co$|ashbyhq\.com$|workday\.com$|myworkdayjobs\.com$|bytedance\.com$|tencent\.com$|mihoyo\.com$|alibaba\.com$|alibabagroup\.com$|meituan\.com$|huawei\.com$|stripe\.com$|linear\.app$|notion\.so$|openai\.com$|anthropic\.com$)/i;

function isOfficialCareerHost(host: string): boolean {
  return Boolean(host && OFFICIAL_CAREER_HOST_RE.test(host));
}

function isDisallowedHost(host: string): boolean {
  if (!host) return true;
  for (const domain of [...PASTE_ONLY_DOMAINS, ...RESTRICTED_DOMAINS]) {
    if (host === domain || host.endsWith(`.${domain}`)) return true;
  }
  return false;
}

export async function discoverPublicOpportunities(
  store: CoreStore,
  search: SearchClient | null | undefined,
  options: { queries?: string[]; limitPerQuery?: number } = {},
): Promise<OpportunityDiscoveryResult> {
  const [goal, profile, existingJobs] = await Promise.all([
    getActiveCareerGoal(store),
    store.first("profile"),
    store.all("job"),
  ]);

  const defaultQueries = goal?.spec.discovery_queries?.length
    ? goal.spec.discovery_queries
    : goal?.spec.target_roles?.length
      ? goal.spec.target_roles.slice(0, 2).map((role) => `${role} 校招 OR 社招 官网招聘`)
      : profile?.target
        ? [`${String(profile.target)} 官网招聘`]
        : [];

  const queries = (options.queries?.length ? options.queries : defaultQueries)
    .map((q) => String(q).trim())
    .filter(Boolean)
    .slice(0, 4);

  if (!queries.length) {
    return {
      queries_used: [],
      candidates: [],
      skipped_restricted_count: 0,
      skipped_duplicate_count: 0,
      search_available: Boolean(search?.available),
      message: `还没有目标方向：先用 career_goal 设好目标方向，或直接传 queries（如「AI 产品经理 官网招聘」）。${search?.available ? "" : "另外本机还没配联网搜索服务（设置 → 搜索），配好前只能给出搜索词。"}`,
    };
  }

  if (!search?.available) {
    return {
      queries_used: queries,
      candidates: [],
      skipped_restricted_count: 0,
      skipped_duplicate_count: 0,
      search_available: false,
      message: "当前未配置联网搜索服务（Bocha / Tavily / Serper / Exa / Brave），已生成推荐公开搜索词供本机外部 Agent 或配置搜索后执行。",
    };
  }

  const existingKeys = new Set(existingJobs.map((j) => jobUrlKey(j.url)).filter(Boolean));
  const seenKeys = new Set<string>();
  const alignmentTerms = [
    ...(goal?.spec.target_roles ?? []),
    ...(goal?.spec.priority_focus ?? []),
    ...(profile?.target ? [String(profile.target)] : []),
    ...(profile?.city ? [String(profile.city)] : []),
  ]
    .flatMap((text) => text.toLowerCase().split(/[\s/+、，,·-]+/))
    .filter((term) => term.length >= 2);

  const candidates: DiscoveredOpportunity[] = [];
  let skippedRestricted = 0;
  let skippedDuplicate = 0;

  for (const query of queries) {
    const res = await webSearch(search, query, options.limitPerQuery ?? 6);
    for (const item of res.items) {
      const url = String(item.url ?? "").trim();
      const host = hostOf(url);
      if (isDisallowedHost(host)) {
        skippedRestricted += 1;
        continue;
      }
      const key = jobUrlKey(url) || url;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const alreadySaved = existingKeys.has(key);
      if (alreadySaved) skippedDuplicate += 1;

      const haystack = `${item.title} ${item.snippet}`.toLowerCase();
      const matched = [...new Set(alignmentTerms.filter((term) => haystack.includes(term)))];
      const official = isOfficialCareerHost(host);
      const baseScore = alignmentTerms.length
        ? Math.min(93, Math.round(45 + (matched.length / Math.min(6, alignmentTerms.length)) * 48))
        : 60;
      const score = Math.min(99, baseScore + (official ? 6 : 0));

      candidates.push({
        title: item.title,
        url,
        snippet: item.snippet,
        query,
        domain: host,
        engine: item.engine,
        is_official_source: official,
        fetched_at: new Date().toISOString(),
        goal_alignment_score: score,
        matched_keywords: matched,
        already_saved: alreadySaved,
      });
    }
  }

  candidates.sort((a, b) => Number(a.already_saved) - Number(b.already_saved) || Number(b.is_official_source) - Number(a.is_official_source) || b.goal_alignment_score - a.goal_alignment_score);

  return {
    queries_used: queries,
    candidates: candidates.slice(0, 15),
    skipped_restricted_count: skippedRestricted,
    skipped_duplicate_count: skippedDuplicate,
    search_available: true,
    message: `从公开来源发现 ${candidates.filter((c) => !c.already_saved).length} 条新候选机会（已自动跳过 ${skippedRestricted} 条风控平台与 ${skippedDuplicate} 条已收藏岗位）。`,
  };
}
