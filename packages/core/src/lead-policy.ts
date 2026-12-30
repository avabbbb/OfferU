// 招聘线索主路径（演示闭环 里程碑 2，2026-12-09）的产品决策集中放在这里，负责人否决时只改这一个文件。
//
// 决策 1：Agent（actor 不是用户本人）想把岗位改成 applied（已投递）时不直接生效，返回「需用户确认」，
//         并在岗位上挂一条待确认项 job.pending_confirmation；用户自己在界面上改状态不受影响。
// 决策 2：新增 ready「待投」状态，排在 saved「想投」之后、applied「已投递」之前（见 labels.ts JOB_ORDER）。
// 决策 3：核验级别三档 official / poster_original / unverified。official 必须附官方页面证据
//         job.verification_evidence = { url（官方页面）, excerpt（摘录）或 fetched_at（抓取记录） }，
//         没有证据就降为 unverified 并给 warning。演示种子一律 unverified，demo 标记在列表、详情、CLI、trace 里都不省略
//         （label() 给演示岗位加「【演示】」前缀）。
// 旧 / 失效线索（2026-12-09 负责人细化；Module C C01 统一单一真相源）：
//         只是发现时间超过 LEAD_STALE_DAYS 天 → 最多标「待复核」job.lead_status = "needs_review"，不算失效；
//         要标「失效」job.lead_status = "stale"，必须有关闭或过期的证据（JD 原文写了已下线 / 停止招聘 / 已招满，或截止日期已过），
//         证据记在 job.lead_evidence。Agent 不能把 stale 线索推进到 AGENT_STALE_BLOCKED 里的状态（conflict）。
// 纯函数、无 node:* / DOM，浏览器与 Node 同用。

import type { JobStatus } from "./types";

export type LeadVerification = "official" | "poster_original" | "unverified";

/** 核验级别 → 界面文案。 */
export const LEAD_VERIFICATION: Record<LeadVerification, string> = {
  official: "官网已核验",
  poster_original: "招聘方原帖",
  unverified: "未核验",
};

/** 核验级别的说明（工具 schema、界面提示共用）。 */
export const LEAD_VERIFICATION_HINT: Record<LeadVerification, string> = {
  official: "在公司官网或官方招聘系统（飞书招聘 / Moka / 北森等）查到同一岗位",
  poster_original: "看到招聘方本人发的原帖（有链接或截图），但官网未查到",
  unverified: "只有转述或演示种子，未核验",
};

/** 线索状态 → 界面文案。没有 lead_status 的岗位就是正常线索。 */
export const LEAD_STATUS: Record<"needs_review" | "stale", string> = {
  needs_review: "待复核",
  stale: "可能已失效",
};

/** 演示种子在界面、摘要、CLI 输出里的标记。 */
export const DEMO_MARK = "【演示】";

/** 演示种子的核验级别：一律 unverified。 */
export const DEMO_VERIFICATION: LeadVerification = "unverified";

/** 发现时间超过这么多天，线索当作可能失效。 */
export const LEAD_STALE_DAYS = 30;

/**
 * 单一规范失效正则集合（add_job / assessLead / triage.ts / ag-ui.ts 共用）。
 * 注意负向前瞻与部分方向防护：避免「招聘截止日期：2027-06-30」或「暂停招聘某方向」误判为整岗失效。
 */
export const LEAD_STALE_PATTERNS: RegExp[] = [
  /本?(?:职位|岗位)?已(?:经)?下线(?!\s*(?:的)?(?:产品|系统|服务|功能|业务|版本|项目))/,
  /停止招聘/,
  /已停招/,
  /停止投递/,
  /暂停招聘(?:该岗位|此岗位|本岗位|本职位|该职位|此职位|所有岗位|全部岗位)?(?=\s*(?:$|[。！!，,；;）)\]]|感谢))/,
  /(?:职位|岗位)已(?:经)?(?:关闭|失效|过期|结束|撤销|招满)/,
  /(?:状态\s*[:：]\s*(?:已关闭|已下线|已结束|已失效|已招满|停止招聘|closed|filled|expired)|\bstatus\s*[:：]\s*(?:closed|filled|expired|已关闭|已下线|已结束))/i,
  /已招满/,
  /已经招满/,
  /招聘已(?:结束|截止)/,
  /招聘截止(?=\s*[。！!])/,
  /\bposition\s+(?:(?:is|has\s+been|has)\s+)?(?:now\s+|already\s+)?(?:closed|filled)\b/i,
  /\b(?:position|role)\s*[:：]\s*(?:closed|filled|expired)\b/i,
  /\b(?:job|listing|posting|role)\s+(?:(?:is|has\s+been|has)\s+)?(?:now\s+|already\s+)?(?:closed|filled|expired)\b/i,
  /\bno\s+longer\s+accepting\s+applications\b/i,
  /\bapplications?\s+(?:for\s+(?:this\s+)?(?:position|role|job)\s+)?(?:window\s+)?(?:is|are|has\s+been|have\s+been|have|has)\s+(?:now\s+)?closed\b/i,
];

/** 页脚推荐区起始标志：扫描失效信号时截断其后内容，避免「相似职位已招满」误伤主岗位。 */
const FOOTER_ZH_PREFIX = "(?:更多|相关|热门|精选|其他|其它|相似|类似|推荐|为你|为您|在招|热招|最新|附近|校园|招聘)";
const FOOTER_ZH_SRC = `(?:看了又看|你可能(?:还)?喜欢|猜你喜欢|大家都在看|推荐阅读|相关文章|${FOOTER_ZH_PREFIX}+(?:职位|岗位|工作)(?:推荐)?|${FOOTER_ZH_PREFIX}*推荐(?:职位|岗位|工作)?|(?:职位|岗位|工作)推荐)`;
const FOOTER_EN_SRC = "(?:(?:other|more|similar|related|recommended|latest|hot|featured|suggested)\\s+(?:jobs?|positions?|roles?)|jobs?\\s+(?:for\\s+you|you\\s+may\\s+like)|positions?\\s+(?:for\\s+you|you\\s+may\\s+like)|you\\s+may\\s+also\\s+like|people\\s+also\\s+viewed)";
/** 行内明确推荐语（不含「热招职位/在招职位/更多职位」这类也可能是当前岗位栏目标题的前缀）。 */
const FOOTER_STRONG_ZH_SRC = "(?:看了又看|你可能(?:还)?喜欢|猜你喜欢|大家都在看|推荐阅读|相关文章|(?:相似|类似|相关|推荐|精选|热门|其他|其它)(?:招聘)?(?:职位|岗位|工作)|为你推荐(?:职位|岗位|工作)?|为您推荐(?:职位|岗位|工作)?|相关推荐(?:职位|岗位|工作)?|更多推荐|热门推荐|推荐(?:职位|岗位|工作))";
const FOOTER_SECTION_RE = new RegExp(
  `^(?:#{1,6}\\s*|[-*•·]\\s*)?(?:【\\s*)?(?:${FOOTER_ZH_SRC}|${FOOTER_EN_SRC})\\s*(?:】)?\\s*[:：]?\\s*$`,
  "i",
);
const FOOTER_INLINE_RE = new RegExp(
  `(?:^|[:：\\s])(?:${FOOTER_STRONG_ZH_SRC}|${FOOTER_EN_SRC})(?=\\s|$|[:：】])`,
  "i",
);
/** 显式状态行前缀：即便排在较后位置也纳入检查。 */
const STATUS_LINE_RE = /^(?:【?\s*(?:状态|职位状态|岗位状态|招聘状态|投递状态|status)\s*[:：\s])/i;
/** 否定前缀：避免「未招满」「尚未下线」「没有停止招聘」「不会/不打算停止招聘」误判。 */
const NEGATED_PREFIX_RE = /(?:尚未|未曾|并非|不是|没有|暂无|无需|不存在|是否|未|不)(?:(?:会|可能会|可能|打算|计划|准备|曾|已经|已|必|再|能|要|需要|需|用|该|应|一定)\s*)*$/;

function extractExpiryScanText(text: string): { head: string; statusLines: string[] } {
  const rawLines = String(text ?? "").split(/\r?\n/);
  const kept: string[] = [];
  const statusLines: string[] = [];
  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) { kept.push(""); continue; }
    if (FOOTER_SECTION_RE.test(trimmed) || FOOTER_INLINE_RE.test(trimmed)) break;
    kept.push(trimmed);
    if (STATUS_LINE_RE.test(trimmed)) statusLines.push(trimmed);
  }
  const joined = kept.join("\n");
  return { head: joined.slice(0, 600), statusLines };
}

export interface JobExpiryCheckResult {
  expired: boolean;
  evidence: string | null;
}

/**
 * 规范化 JD 失效检测（0-Token，纯函数）。
 * 只扫描标题/开头 600 字以及页脚推荐区之前的显式状态行，跳过「相似职位已招满」页脚与否定句式。
 */
export function isJobExpiredText(text: string): JobExpiryCheckResult {
  const raw = String(text ?? "").trim();
  if (!raw) return { expired: false, evidence: null };
  const { head, statusLines } = extractExpiryScanText(raw);
  const segments = [head, ...statusLines];
  for (const seg of segments) {
    const lines = seg.split(/\r?\n/);
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const trimmed = lines[lineIndex].trim();
      if (!trimmed) continue;
      if (FOOTER_SECTION_RE.test(trimmed) || FOOTER_INLINE_RE.test(trimmed)) break;
      let scanLine = trimmed;
      // 换行写日期的「招聘截止\\n2027年6月30日」是截止日期标签，不是岗位关闭。
      if (/^(?:招聘)?截止(?:日期|时间)?$/.test(scanLine) || /招聘截止$/.test(scanLine)) {
        const nextLine = lines.slice(lineIndex + 1).map((line) => line.trim()).find(Boolean) ?? "";
        // 独占一行的「招聘截止」是截止日期标签：无论下一行是日期还是「尽快投递/欢迎加入」，都不能单独判失效。
        if (nextLine || /^招聘截止$/.test(trimmed)) {
          scanLine = scanLine.replace(/招聘截止/g, " ");
        }
      }
      for (const re of LEAD_STALE_PATTERNS) {
        const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
        const globalRe = new RegExp(re.source, flags);
        let m: RegExpExecArray | null;
        while ((m = globalRe.exec(scanLine)) !== null) {
          const before = scanLine.slice(0, m.index);
          if (NEGATED_PREFIX_RE.test(before)) continue;
          // 条件句「如职位已招满将提前下线 / 若岗位已下线…」是说明，不是当前状态。
          if (/(?:如|若|如果|假如|倘若|一旦|万一)[^。；;，,\n]{0,8}$/.test(before)) continue;
          // 排除「相似职位已招满」「推荐岗位已招满」「相关岗位已招满」等行内修饰（匹配本身可能从「职位已招满」开始）。
          if (/(?:相似|推荐|相关|热门|类似|精选|其他|其它)(?:招聘)?(?:职位|岗位|工作)|更多(?:在招|热招|招聘)?(?:职位|岗位|工作)|看了又看|你可能(?:还)?喜欢|猜你喜欢|大家都在看|推荐阅读|相关文章|相关推荐|为你推荐|为您推荐|更多推荐|热门推荐/.test(`${before}${m[0]}`.slice(-80))) continue;
          // 局部招满（个别岗位已招满，其余继续招聘）不是整岗失效。
          if (/已(?:经)?招满/.test(m[0]) && /(?:个别|(?<!大)部分|某些|一些)(?:城市|业务线|部门|区域|方向|团队|项目)?(?:的)?(?:岗位|职位|方向)?/.test(`${before}${m[0]}${scanLine.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 12)}`)) continue;
          // 仅某方向/业务线暂停招聘是局部表述，不当作整岗失效。
          if (m[0].includes("暂停招聘") && /(?:某|方向|业务线|部分|部门|项目|团队)[^。；;\n]{0,8}$/.test(before)) continue;
          // 「某产品/系统/活动已下线」是在描述产品，不是岗位关闭；「产品经理已下线」等岗位名仍算失效。
          if (/已(?:经)?下线/.test(m[0]) && /(?:产品|活动|系统|功能|业务|版本|项目|公众号|服务|门店|账号)(?:线|平台|项目|系统|功能|服务)?\s*$/.test(before)) continue;
          const windowStart = Math.max(0, (m.index ?? 0) - 16);
          const windowEnd = Math.min(scanLine.length, (m.index ?? 0) + m[0].length + 32);
          return { expired: true, evidence: scanLine.slice(windowStart, windowEnd) };
        }
      }
    }
  }
  return { expired: false, evidence: null };
}

/** Agent 想改成这些状态时不直接生效，挂待确认项等用户点头（决策 1）。 */
export const AGENT_CONFIRM_STATUSES: JobStatus[] = ["applied"];

/** 用户原话表明自己已经投了（Agent 据此可以直接记已投递）。 */
export const USER_SAID_APPLIED = /(我)?(已经|已|刚刚?|刚才|昨天|今天|上午|下午|晚上)?\s*(投了|投过了|投完了|投递了|投出去了|提交了|网申交了|网申提交了)|已投递/;
/** 用户只是让 Agent 去投（不是自己投了）：不能据此记已投递。 */
export const USER_ASKED_TO_APPLY = /(帮|替|给)我(去)?(投|投递|提交|申请|网申)|你(去|来)?(投|投递|提交)|帮忙投/;

/** 用户这句话是不是在说「我自己已经投了」。 */
export function userSaysApplied(said: unknown): boolean {
  if (typeof said !== "string" || !said.trim()) return false;
  if (USER_ASKED_TO_APPLY.test(said)) return false;
  return USER_SAID_APPLIED.test(said);
}

/** stale 线索不能被 Agent 推进到这些状态（返回 conflict）。 */
export const AGENT_STALE_BLOCKED: JobStatus[] = ["ready", "applied"];

export function isLeadVerification(value: unknown): value is LeadVerification {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(LEAD_VERIFICATION, value);
}

/** 发现时间：YYYY-MM-DD，或带时间（可带时区偏移）的 ISO 写法。 */
const DISCOVERED_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?([Zz]|[+-]\d{2}:?\d{2})?)?$/;

export function isDiscoveredAt(value: unknown): value is string {
  return typeof value === "string" && DISCOVERED_RE.test(value.trim()) && Number.isFinite(Date.parse(value.trim().slice(0, 10)));
}

/** 墙钟日期差（天）：只看 YYYY-MM-DD，和时区无关。 */
function daysBetween(fromIso: string, toIso: string): number {
  const a = Date.parse(`${fromIso.slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${toIso.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.floor((b - a) / 86_400_000);
}

export type LeadAssessment = {
  /** stale＝有关闭 / 过期证据；needs_review＝只是发现时间久；null＝正常。 */
  status: "stale" | "needs_review" | null;
  /** 记到 job.lead_evidence 的证据（原文片段 / 截止日期 / 发现时间）。 */
  evidence: string[];
};

/**
 * 判断线索新旧。today 是用户时区的今天（YYYY-MM-DD）；deadline 是 JD 拆出来的截止日期（可无）。
 * 失效只认证据：JD 原文写了已下线 / 停招 / 已招满，或截止日期已过。只是发现时间久 → needs_review（待复核）。
 */
export function assessLead(text: string, discoveredAt: unknown, today: string, deadline?: unknown): LeadAssessment {
  const closed: string[] = [];
  const expiry = isJobExpiredText(text);
  if (expiry.expired && expiry.evidence) {
    closed.push(`JD 原文：「${expiry.evidence}」`);
  }
  if (typeof deadline === "string" && /^\d{4}-\d{2}-\d{2}/.test(deadline) && deadline.slice(0, 10) < today.slice(0, 10)) {
    closed.push(`截止日期 ${deadline.slice(0, 10)} 已过（今天 ${today.slice(0, 10)}）`);
  }
  if (closed.length) return { status: "stale", evidence: closed };
  if (isDiscoveredAt(discoveredAt)) {
    const age = daysBetween(discoveredAt, today);
    if (age > LEAD_STALE_DAYS) {
      return { status: "needs_review", evidence: [`发现于 ${discoveredAt.slice(0, 10)}，已经 ${age} 天（超过 ${LEAD_STALE_DAYS} 天），岗位可能已变化，没有关闭证据`] };
    }
  }
  return { status: null, evidence: [] };
}

export type VerificationEvidence = { url: string; excerpt?: string; fetched_at?: string; source?: string };

/** official 的证据要有官方页面链接，加摘录或抓取记录其中之一。 */
export function hasOfficialEvidence(value: unknown): value is VerificationEvidence {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const e = value as Record<string, unknown>;
  const url = typeof e.url === "string" && /^https?:\/\/\S+$/i.test(e.url.trim());
  const excerpt = typeof e.excerpt === "string" && e.excerpt.trim().length > 0;
  const fetched = typeof e.fetched_at === "string" && e.fetched_at.trim().length > 0;
  return url && (excerpt || fetched);
}

/**
 * 写岗位前规范核验字段（add_job 和 save 都走）：演示种子一律 unverified；official 没有官方页面证据就降为 unverified。
 * merged 是写入后的岗位（已有字段 + 本次 data）；返回要改写的字段和提示。
 */
export function normalizeVerification(merged: Record<string, unknown>): { patch: Record<string, unknown>; notes: string[] } {
  const patch: Record<string, unknown> = {};
  const notes: string[] = [];
  if (merged.demo === true && merged.verification !== undefined && merged.verification !== DEMO_VERIFICATION) {
    notes.push(`演示种子的核验级别一律记 ${DEMO_VERIFICATION}（传的是 ${String(merged.verification)}）。`);
    patch.verification = DEMO_VERIFICATION;
    return { patch, notes };
  }
  if (merged.demo === true && merged.verification === undefined) patch.verification = DEMO_VERIFICATION;
  if (merged.verification === "official" && !hasOfficialEvidence(merged.verification_evidence)) {
    patch.verification = "unverified";
    notes.push("核验级别 official 需要官方页面证据（verification_evidence：官方链接 url，加摘录 excerpt 或抓取时间 fetched_at），这次没有，已降为 unverified。");
  }
  return { patch, notes };
}

/** 岗位名前的演示标记（label() 用）。 */
export function demoPrefix(record: Record<string, unknown>): string {
  return record.demo === true ? DEMO_MARK : "";
}

export type PendingConfirmation = {
  kind: "job_status";
  to: JobStatus;
  from: JobStatus | null;
  requested_by: string;
  requested_at: string;
  reason?: string;
};

/**
 * Agent 改岗位状态前的关口（决策 1 + 失效线索）。
 * 返回 "conflict"（不允许，抛错）/ "confirm"（挂待确认项，不改状态）/ null（照常写）。
 */
export function agentStatusGate(job: Record<string, unknown>, next: JobStatus, userSaid?: unknown): { gate: "conflict" | "confirm"; message: string } | null {
  if (job.status === next) return null;
  if (job.lead_status === "stale" && AGENT_STALE_BLOCKED.includes(next)) {
    const evidence = Array.isArray(job.lead_evidence) ? job.lead_evidence.map(String).filter(Boolean) : [];
    const why = evidence.length ? `（${evidence.join("；")}）` : "";
    return { gate: "conflict", message: `这条线索可能已失效${why}，Agent 不能直接推进；请用户先核实岗位还在招，再在岗位页手动改状态。` };
  }
  if (AGENT_CONFIRM_STATUSES.includes(next) && !userSaysApplied(userSaid)) {
    return { gate: "confirm", message: "需用户确认：Agent 不能替用户投递，也不能只凭「帮我投」把岗位记成已投递。已在岗位上挂了一条待确认项；请用户本人去官网 / 邮箱完成投递，投完在岗位详情点「我已投递」（或在对话里说「我已经投了」）。没有提交任何网申、没有发出任何邮件。" };
  }
  return null;
}
