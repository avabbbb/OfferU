// 岗位身份与事项归属：公司名 / 岗位名归一化只有这一套（手动加岗、贴 JD、插件存岗的去重都用它），
// 以及「有效事项」谓词（今天、本周、日历、甘特、插件提醒都用同一个）。
// 纯函数、无 node:* / DOM，浏览器与 Node 同用。

import type { Json } from "./types";

/** 非用户来源（Agent、邮箱、插件）想改成这些状态时只挂待确认项，用户点头才生效。 */
export const JOB_CONFIRM_STATUSES = ["offer", "rejected", "closed"] as const;
/** 岗位已结束：它下面没做完的事项不再出现在今天 / 日历 / 提醒里。 */
export const ENDED_STATUSES = ["rejected", "closed"] as const;

const LEGAL_SUFFIX = /(?:股份有限公司|有限责任公司|集团有限公司|集团股份有限公司|有限公司|控股|集团|公司)$/u;
const BUSINESS_WORD = /(?:网络科技|信息技术|网络技术|计算机系统|电子商务|互联网|科技|网络|信息|技术|软件|计算机)$/u;
const CITY_PREFIX = /^(?:北京|上海|天津|重庆|深圳|广州|杭州|南京|苏州|成都|武汉|西安|长沙|厦门|青岛|合肥|郑州|济南|福州|东莞|珠海|宁波|无锡|大连|沈阳|哈尔滨|长春|昆明|南昌|贵阳|南宁|石家庄|太原|佛山|香港)(?:市)?/u;
/** 去掉城市前缀后剩下的是这些泛称，就说明城市本来就是名字的一部分（上海银行、北京大学）。 */
const GENERIC_REST = /^(?:银行|证券|保险|大学|医院|地铁|电信|移动|联通|电视台|日报|海关|农商行|信托)$/u;
const EN_SUFFIX = new Set(["inc", "incorporated", "ltd", "limited", "llc", "corp", "corporation", "co", "company", "group", "holdings", "technologies", "technology", "gmbh", "plc"]);

const stripParens = (value: string): string => value.replace(/[（(][^）)]*[）)]/gu, " ");
const squash = (value: string): string => value.replace(/[\s\u3000\p{P}\p{S}]+/gu, "");

/**
 * 公司名归一化：「字节跳动」「字节跳动（北京）」「北京字节跳动科技有限公司」都是 字节跳动；
 * 「腾讯」≠「腾讯音乐」；「上海银行股份有限公司」是 上海银行（城市是名字的一部分）。空名返回 ""。
 */
export function companyKey(value: unknown): string {
  let text = stripParens(String(value ?? "").toLowerCase()).trim();
  // 英文后缀按词去：bytedance inc. / ByteDance Ltd → bytedance（不会把 tesco 的 co 剥掉）。
  const words = text.split(/[\s,.]+/u).filter(Boolean);
  while (words.length > 1 && EN_SUFFIX.has(words[words.length - 1])) words.pop();
  text = squash(words.join(" "));
  let legal = false;
  for (let next = text.replace(LEGAL_SUFFIX, ""); next && next !== text; next = text.replace(LEGAL_SUFFIX, "")) {
    text = next;
    legal = true;
  }
  // 「科技 / 网络」和城市前缀只在注册全称里剥（北京字节跳动科技有限公司）；简称里的不动（上海交通大学 ≠ 西安交通大学）。
  if (legal) {
    for (let next = text.replace(BUSINESS_WORD, ""); next && next !== text; next = text.replace(BUSINESS_WORD, "")) text = next;
    const rest = text.replace(CITY_PREFIX, "");
    if (rest !== text && [...rest].length >= 2 && !GENERIC_REST.test(rest)) text = rest;
  }
  return text;
}

/** 岗位名归一化：只去空白和标点、大小写不敏感；括号里的内容保留（「产品经理（AI）」≠「产品经理（数据）」）。 */
export function titleKey(value: unknown): string {
  return squash(String(value ?? "").toLowerCase());
}

const cityKey = (value: unknown): string => squash(String(value ?? "").toLowerCase()).replace(/(?:市|省)$/u, "");

/**
 * 没有链接（或链接没撞上）时，新存的岗位是不是库里某个在投岗位：同公司 + 同岗位名，城市都写了就要一致；
 * 两边都有链接却不同，说明是不同来源的帖子（交给采集的 also_seen_on），不算同一条。
 */
export function sameJobIdentity(existing: Json, data: Json, urlKey: (url: unknown) => string): boolean {
  const company = companyKey(data.company);
  const title = titleKey(data.title);
  if (!company || !title) return false;
  if (companyKey(existing.company) !== company || titleKey(existing.title) !== title) return false;
  const [a, b] = [cityKey(existing.city), cityKey(data.city)];
  if (a && b && a !== b) return false;
  const [ua, ub] = [urlKey(existing.url), urlKey(data.url)];
  if (ua && ub && ua !== ub) return false;
  return true;
}

/** 岗位是否已结束（未通过 / 不投了）。 */
export function isEndedStatus(status: unknown): boolean {
  return (ENDED_STATUSES as readonly string[]).includes(String(status));
}

type EventLike = { done?: unknown; job_id?: number | null };
type JobLike = { id: number; status?: unknown };

/**
 * 有效事项：没做完；挂在岗位下的，岗位还在、也没结束。今天、本周、日历、甘特、插件提醒都用这一个谓词，
 * 所以标了「未通过」或删了岗位以后，各处看到的事项集合一致。
 */
export function activeEvents<E extends EventLike>(events: E[], jobs: JobLike[]): E[] {
  return liveJobEvents(events, jobs).filter((event) => !event.done);
}

/**
 * activeEvents 去掉「没做完」那一条：日历要把做完的也画出来（打勾），但岗位已结束 / 已删的事项照样不画。
 * complete=false（只拿到了部分岗位，如列表上限 500）时，找不到岗位的事项保留，免得把还在的岗位的事项误藏。
 */
export function liveJobEvents<E extends EventLike>(events: E[], jobs: JobLike[], complete = true): E[] {
  const byId = new Map(jobs.map((job) => [job.id, job]));
  return events.filter((event) => {
    if (event.job_id === null || event.job_id === undefined) return true;
    const job = byId.get(event.job_id);
    return job ? !isEndedStatus(job.status) : !complete;
  });
}

/** 一次自动动作（一次邮件同步、一次删除连带的子记录、一次插件存岗 + 截止）的批次 id，记在 ChangeRow.op。 */
export function newBatchId(kind = "batch"): string {
  const rand = typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${kind}:${Date.now().toString(36)}-${rand}`;
}
