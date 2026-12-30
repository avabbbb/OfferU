// 简历 × 岗位「规则对照」（2026-12-22，参考 HiCV 匹配分析卡：关键词覆盖率 / 证据密度 / 投递风险）。
// 全是确定性规则，不调模型，页面上必须标「规则计算」，和模型给的匹配分分开说。
// 数据只来自已有字段：岗位拆好的关键词（job.posting.keywords）、这个岗位下最新一份简历正文、
// 带证据定制时记下的 grounded_evidence。缺哪样就不算哪项，绝不拿 0 分顶替。

export type GroundedLike = { bullet?: string; memory_ids?: number[]; memory_titles?: string[] };

export type ResumeJobCheck = {
  keywords: { total: number; hit: string[]; missing: string[] } | null;
  /** 要点里能对上证据卡（有出处）的比例；没有证据卡时为 null。 */
  evidence: { bullets: number; sourced: number } | null;
  /** 要点里带数字 / 百分比 / 量词的比例（成果是否看得见）。 */
  results: { bullets: number; withNumber: number } | null;
  risk: "高" | "中" | "低" | null;
  riskWhy: string;
};

const LIST_LINE = /^\s*(?:[-+*•·]|\d+[、.)）])\s+/u;
const NUMBER = /\d/u;

const flat = (text: string) => text
  .replace(LIST_LINE, "")
  .replace(/\*\*/g, "")
  .replace(/[\s\p{P}\p{S}]/gu, "")
  .toLowerCase();

/** 简历正文里的要点行（列表行，去掉过短的）。 */
export function resumeBullets(body: string): string[] {
  return body.split("\n").filter((line) => LIST_LINE.test(line)).map((line) => line.replace(LIST_LINE, "").trim()).filter((line) => flat(line).length >= 4);
}

export function keywordCoverage(keywords: readonly string[], body: string): { total: number; hit: string[]; missing: string[] } {
  const text = flat(body);
  const seen = new Set<string>();
  const hit: string[] = [];
  const missing: string[] = [];
  for (const raw of keywords) {
    const kw = raw.trim();
    const key = flat(kw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    (text.includes(key) ? hit : missing).push(kw);
  }
  return { total: hit.length + missing.length, hit, missing };
}

export function evidenceDensity(body: string, rows: readonly GroundedLike[]): { bullets: number; sourced: number } {
  const bullets = resumeBullets(body);
  const sourcedKeys = new Set(rows
    .filter((row) => row.bullet && ((row.memory_ids?.length ?? 0) > 0 || (row.memory_titles?.length ?? 0) > 0))
    .map((row) => flat(row.bullet!)));
  const sourced = bullets.filter((bullet) => {
    const key = flat(bullet);
    for (const s of sourcedKeys) if (key.includes(s) || s.includes(key)) return true;
    return false;
  }).length;
  return { bullets: bullets.length, sourced };
}

export const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

/**
 * 投递风险（规则）：关键词覆盖 < 40% 或（有证据卡时）证据密度 < 30% 为高；
 * 覆盖 < 70% 或密度 < 60% 为中；其余为低。两项都算不出来时不给风险。
 */
export function checkResumeAgainstJob(input: { keywords: readonly string[]; body: string; grounded?: readonly GroundedLike[] | null }): ResumeJobCheck {
  const body = input.body ?? "";
  const kw = input.keywords.length && body.trim() ? keywordCoverage(input.keywords, body) : null;
  const bullets = resumeBullets(body);
  const evidence = input.grounded && input.grounded.length && bullets.length ? evidenceDensity(body, input.grounded) : null;
  const results = bullets.length ? { bullets: bullets.length, withNumber: bullets.filter((b) => NUMBER.test(b)).length } : null;
  const cover = kw && kw.total ? pct(kw.hit.length, kw.total) : null;
  const dense = evidence ? pct(evidence.sourced, evidence.bullets) : null;
  let risk: ResumeJobCheck["risk"] = null;
  const why: string[] = [];
  if (cover !== null || dense !== null) {
    const high = (cover !== null && cover < 40) || (dense !== null && dense < 30);
    const mid = (cover !== null && cover < 70) || (dense !== null && dense < 60);
    risk = high ? "高" : mid ? "中" : "低";
    if (cover !== null && cover < 70) why.push(`JD 关键词只覆盖 ${cover}%`);
    if (dense !== null && dense < 60) why.push(`有出处的要点只占 ${dense}%`);
  }
  return { keywords: kw && kw.total ? kw : null, evidence, results, risk, riskWhy: why.join("；") };
}
