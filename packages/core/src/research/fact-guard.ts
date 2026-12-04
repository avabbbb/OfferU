// Shared fact guard for model-written text that speaks for the candidate (resume bullets, HR greetings).
// Pure and deterministic: a claim passes only when the candidate's own confirmed evidence supports it.
// This is the cheap code layer only; semantics (scope, attribution, paraphrase) stay with the model + the user.
//
// Two checks, literal on purpose (cheap, explainable, no model):
// - metrics: a number with its unit (35%, 3 倍, 500 名, 2万, 10k+) must appear in the evidence WITH THE SAME UNIT.
//   A bare "35" in "35 个客户" no longer licenses "GMV 提升 35%" (counterexample, 2026-12-04).
// - inflation: an ownership/mastery word (主导, 独立, 精通…) must appear, un-negated, in an evidence clause that is
//   about the same thing as the claim (shares a distinctive word with it). "主导 Iris" does not license
//   "主导 OfferU"; "没有主导过团队" does not license "主导团队建设".
//
// Evidence is one record per line (memories are joined with "\n" by callers); clauses split on ，,；;。！？.

/** Ownership / mastery words a model tends to upgrade to. Present in a claim but unsupported by evidence → flagged. */
export const INFLATION_TERMS = [
  "主导", "牵头", "全权负责", "全面负责", "独立", "带领", "领导", "统筹", "操盘", "一手",
  "从0到1", "从零到一", "精通", "熟练掌握", "专家", "首席",
] as const;

export type UngroundedClaims = { metrics: string[]; inflated: string[] };

/** Units that make a number a claim. Dates (年/月/日) and versions stay out on purpose. */
const METRIC_RE = /(?<![0-9.])\d+(?:\.\d+)?\s*(?:%|％|倍|[xX×](?![a-zA-Z])|[kKwW](?![a-zA-Z])|万|亿|个|名|人|次|家|位|场|条|项|篇|款|所)\+?/g;
const NEGATION_RE = /(没有|没|未曾|未|并未|不曾|不是|并非|非|无)$/;
const CLAUSE_SPLIT = /[，,；;。！？!?]/;
/** Bigrams too generic to tie a claim to one piece of evidence. */
const GENERIC = new Set([
  "项目", "负责", "参与", "工作", "团队", "公司", "实习", "业务", "相关", "进行", "完成", "通过", "以及",
  "我们", "过程", "期间", "经历", "能力", "使用", "建设", "管理", "工具", "需求",
]);

const squash = (text: string) => text.toLowerCase().replace(/\s+/g, "").replace(/％/g, "%").replace(/×/g, "x");
/** Classifier synonyms a rewrite may swap freely (3 次 ↔ 3 场, 50 人 ↔ 50 名); every other unit must match exactly. */
const UNIT_SYNONYM: Record<string, string> = { "名": "人", "位": "人", "场": "次" };
const metricKey = (raw: string) => {
  const key = squash(raw).replace(/\+$/, "");
  const unit = key.slice(-1);
  return UNIT_SYNONYM[unit] ? key.slice(0, -1) + UNIT_SYNONYM[unit] : key;
};

/** Distinctive words of a text: latin/digit runs and CJK bigrams, minus generic ones and inflation terms. */
function distinctive(text: string): Set<string> {
  let t = squash(text);
  for (const term of INFLATION_TERMS) t = t.split(squash(term)).join(" ");
  const out = new Set<string>();
  for (const m of t.matchAll(/[a-z][a-z0-9.+#-]*/g)) out.add(m[0]);
  for (const run of t.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let i = 0; i + 1 < run.length; i++) {
      const bi = run.slice(i, i + 2);
      if (!GENERIC.has(bi)) out.add(bi);
    }
  }
  return out;
}

/** The term occurs in this clause at least once without a negation right before it. */
function affirmed(clause: string, term: string): boolean {
  let from = 0;
  for (;;) {
    const at = clause.indexOf(term, from);
    if (at < 0) return false;
    if (!NEGATION_RE.test(clause.slice(Math.max(0, at - 3), at))) return true;
    from = at + term.length;
  }
}

export function ungroundedClaims(claim: string, evidence: string): UngroundedClaims {
  const evMetrics = new Set([...squash(evidence).matchAll(METRIC_RE)].map((m) => metricKey(m[0])));
  const metrics: string[] = [];
  for (const m of claim.matchAll(METRIC_RE)) {
    if (!evMetrics.has(metricKey(m[0]))) metrics.push(m[0].trim());
  }

  const claimSquashed = squash(claim);
  const claimWords = distinctive(claim);
  const clauses = evidence.split("\n").flatMap((line) => line.split(CLAUSE_SPLIT)).map(squash).filter(Boolean);
  const inflated = INFLATION_TERMS.filter((term) => {
    const t = squash(term);
    if (!claimSquashed.includes(t)) return false;
    return !clauses.some((clause) => affirmed(clause, t)
      && (claimWords.size === 0 || [...distinctive(clause)].some((w) => claimWords.has(w))));
  });
  return { metrics: [...new Set(metrics)], inflated: [...inflated] };
}

export function describeUngrounded(found: UngroundedClaims): string | null {
  const parts = [
    found.metrics.length ? `无档案出处的量化指标：${found.metrics.join("、")}` : "",
    found.inflated.length ? `档案里没有的拔高说法：${found.inflated.join("、")}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join("；") : null;
}
