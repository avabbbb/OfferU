// Shared fact guard for model-written text that speaks for the candidate (resume bullets, HR greetings).
// Pure and deterministic: a claim passes only when the candidate's own confirmed evidence supports it.
//
// Two checks, both literal on purpose (cheap, explainable, no model):
// - metrics: a number with a unit (35%, 2万, 10k+) the evidence never mentions;
// - inflation: an ownership/mastery word (主导, 独立, 精通…) the evidence never uses — "参与" does not become "主导",
//   "SQL（基础）" does not become "精通 SQL".

/** Ownership / mastery words a model tends to upgrade to. Present in a claim but absent from evidence → flagged. */
export const INFLATION_TERMS = [
  "主导", "牵头", "全权负责", "全面负责", "独立", "带领", "领导", "统筹", "操盘", "一手",
  "从0到1", "从零到一", "精通", "熟练掌握", "专家", "首席",
] as const;

export type UngroundedClaims = { metrics: string[]; inflated: string[] };

const squash = (text: string) => text.toLowerCase().replace(/\s+/g, "");

export function ungroundedClaims(claim: string, evidence: string): UngroundedClaims {
  const ev = evidence.toLowerCase();
  const evSquashed = squash(evidence);
  const evNumbers = new Set([...ev.matchAll(/(?<![0-9.])\d+(?:\.\d+)?(?![0-9.])/g)].map((x) => x[0]));
  const metrics: string[] = [];
  for (const m of claim.matchAll(/(?<![0-9.])\d+(?:\.\d+)?(?:\s*%|[kKwW万亿]\+?)/g)) {
    const token = m[0].replace(/\s+/g, "").toLowerCase();
    const bare = token.replace(/[%kw万亿+]/g, "");
    if (!ev.includes(token) && !evNumbers.has(bare)) metrics.push(m[0]);
  }
  const claimSquashed = squash(claim);
  const inflated = INFLATION_TERMS.filter((term) => claimSquashed.includes(squash(term)) && !evSquashed.includes(squash(term)));
  return { metrics: [...new Set(metrics)], inflated: [...inflated] };
}

export function describeUngrounded(found: UngroundedClaims): string | null {
  const parts = [
    found.metrics.length ? `无档案出处的量化指标：${found.metrics.join("、")}` : "",
    found.inflated.length ? `档案里没有的拔高说法：${found.inflated.join("、")}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join("；") : null;
}
