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

/**
 * Resume lines (not greetings) also check 负责 / 推动: everyday words, so they too need an un-negated, same-thing clause
 * in the evidence. Real tailoring eval 2026-12-14: 「参与 Prompt 调试」→「负责 Prompt 调优」, 「协助撰写」→「推动方案上线」.
 */
export const RESUME_INFLATION_TERMS = [...INFLATION_TERMS, "负责", "推动"] as const;

export type UngroundedClaims = { metrics: string[]; inflated: string[] };

/** Units that make a number a claim. Dates (年/月/日) and versions stay out on purpose. */
const METRIC_RE = /(?<![0-9.])(?<!\d,)(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*(?:%|％|倍|[xX×](?![a-zA-Z])|[kKwW](?![a-zA-Z])|万|亿|个|名|人|次|家|位|场|条|项|篇|款|份|所)\+?/g;
/** Chinese-numeral headcounts (三人, 十余名, 三十三人): a model upgrades "参与" to "带领三人小组" without digits. 「一名」 stays out (作为一名产品经理). */
const CN_HEADCOUNT_RE = /(?<![一二两三四五六七八九十百千数几零〇])([二两三四五六七八九十百千][一二两三四五六七八九十百千]*[余多]?)\s*(人|名|位)/g;
/** Managing a team / headcount: 管理 alone is everyday wording (Memory 管理, 项目管理), 管理 + a team or people is a claim. */
const MANAGE_TEAM_RE = /管理(?:过|了)?\s*(?:一支|一个|\d+|[二两三四五六七八九十百千]+)?\s*(?:人|名|位)?\s*(?:的)?\s*[^、，,。；;与和及]{0,4}?(?:团队|小组|成员|下属)/;
const MANAGE_TEAM_TERM = "管理团队";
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
const CN_DIGIT: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNIT: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };
/** 三十三 → 33, 十 → 10, 两百 → 200; 余/多 → "+". Small numbers only (headcounts). */
function cnNumber(text: string): string {
  const plus = /[余多]$/.test(text);
  let total = 0;
  let digit = 0;
  for (const ch of text.replace(/[余多]$/, "")) {
    if (ch in CN_DIGIT) digit = CN_DIGIT[ch];
    else if (ch in CN_UNIT) {
      total += (digit || 1) * CN_UNIT[ch];
      digit = 0;
    }
  }
  return `${total + digit}${plus ? "+" : ""}`;
}
const cnHeadcounts = (text: string): Array<{ raw: string; key: string }> =>
  [...squash(text).matchAll(CN_HEADCOUNT_RE)].map((m) => ({ raw: m[0], key: `${cnNumber(m[1])}人` }));

/** Prefix count nouns: 「参与人数 460」 reads as 「460 人」; a number that already has an explicit unit (「人数 460 万」) stays 460万. */
const PREFIX_NOUN_UNITS: Record<string, string> = {
  人数: "人", 用户数: "人", 客户数: "人", 粉丝数: "人", 观众数: "人", 学员数: "人", 成员数: "人",
  次数: "次", 场次: "次", 人次: "次",
  条数: "条", 篇数: "篇", 项数: "项", 家数: "家", 个数: "个", 份数: "份", 款数: "款",
};
const EXPLICIT_UNIT_AHEAD = String.raw`\s*(?:%|％|倍|[xX×](?![a-zA-Z])|[kKwW](?![a-zA-Z])|万|亿|千|百|个|名|人|次|家|位|场|条|项|篇|款|份|所)`;
const PREFIX_NOUN_RE = new RegExp(
  `(?<![0-9.])(人数|用户数|客户数|粉丝数|观众数|学员数|成员数|次数|场次|人次|条数|篇数|项数|家数|个数|份数|款数)\\s*[:：]?\\s*(\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)(?![0-9.])(?![,]\\d)(?!${EXPLICIT_UNIT_AHEAD})`,
  "g",
);
/** 「460,000」「460.0」与「460」是同一个数：去掉千分位和多余的小数零。 */
const canonicalNumber = (raw: string): string => {
  const n = Number(raw.replace(/,/g, ""));
  return Number.isFinite(n) ? String(n) : raw.replace(/,/g, "");
};
const prefixMetrics = (text: string): Array<{ raw: string; key: string }> =>
  [...text.matchAll(PREFIX_NOUN_RE)].map((m) => ({ raw: m[0].trim(), key: `${canonicalNumber(m[2])}${PREFIX_NOUN_UNITS[m[1]]}` }));
const metricKey = (raw: string) => {
  const key = squash(raw).replace(/\+$/, "");
  const matched = /^([0-9][0-9,]*(?:\.[0-9]+)?)(.+)$/u.exec(key);
  if (!matched) return key;
  const [, number, rest] = matched;
  const unit = rest.slice(-1);
  const normalizedRest = UNIT_SYNONYM[unit] ? rest.slice(0, -1) + UNIT_SYNONYM[unit] : rest;
  return `${canonicalNumber(number)}${normalizedRest}`;
};

/** Distinctive words of a text: latin/digit runs and CJK bigrams, minus generic ones and inflation terms. */
function distinctive(text: string): Set<string> {
  let t = squash(text);
  for (const term of RESUME_INFLATION_TERMS) t = t.split(squash(term)).join(" ");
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

export function ungroundedClaims(claim: string, evidence: string, options: { resume?: boolean } = {}): UngroundedClaims {
  const terms: readonly string[] = options.resume ? RESUME_INFLATION_TERMS : INFLATION_TERMS;
  const evMetrics = new Set([...squash(evidence).matchAll(METRIC_RE)].map((m) => metricKey(m[0])));
  for (const m of cnHeadcounts(evidence)) evMetrics.add(m.key.replace(/\+$/, ""));
  for (const m of prefixMetrics(evidence)) evMetrics.add(m.key);
  const metrics: string[] = [];
  for (const m of claim.matchAll(METRIC_RE)) {
    if (!evMetrics.has(metricKey(m[0]))) metrics.push(m[0].trim());
  }
  for (const m of cnHeadcounts(claim)) {
    if (!evMetrics.has(m.key.replace(/\+$/, ""))) metrics.push(m.raw);
  }
  for (const m of prefixMetrics(claim)) {
    if (!evMetrics.has(m.key)) metrics.push(m.raw);
  }

  const claimSquashed = squash(claim);
  const claimWords = distinctive(claim);
  const clauses = evidence.split("\n").flatMap((line) => line.split(CLAUSE_SPLIT)).map(squash).filter(Boolean);
  const inflated: string[] = terms.filter((term) => {
    const t = squash(term);
    if (!claimSquashed.includes(t)) return false;
    // 「全权负责」已经按自己核过，里面的「负责」不再单算一次。
    if (terms.some((other) => other !== term && other.includes(term) && claimSquashed.includes(squash(other)))) return false;
    return !clauses.some((clause) => affirmed(clause, t)
      && (claimWords.size === 0 || [...distinctive(clause)].some((w) => claimWords.has(w))));
  });
  // 管理 + 团队 / 人：证据里得有同样「管理一群人」的说法，而且讲的是同一件事（或证据只此一处）。
  if (MANAGE_TEAM_RE.test(claimSquashed) && !clauses.some((clause) => MANAGE_TEAM_RE.test(clause) && !NEGATION_RE.test(clause.slice(0, Math.max(0, clause.indexOf("管理"))).slice(-3)))) {
    inflated.push(MANAGE_TEAM_TERM);
  }
  return { metrics: [...new Set(metrics)], inflated: [...inflated] };
}

export function describeUngrounded(found: UngroundedClaims): string | null {
  const parts = [
    found.metrics.length ? `无档案出处的量化指标：${found.metrics.join("、")}` : "",
    found.inflated.length ? `档案里没有的拔高说法：${found.inflated.join("、")}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join("；") : null;
}

// ---------- 程度词对档案程度（2026-12-14 真实评测：「Figma（入门）」被写成「熟练使用 Figma」） ----------

const LEVEL_UP_RE = /精通|熟练掌握|熟练使用|熟练运用|熟练|擅长|深入掌握|深度掌握/;
const LOW_LEVEL_RE = /入门|基础|了解|初学|接触过|简单/;
const LEVELED_TOOL_RE = /([A-Za-z][A-Za-z0-9.+#-]*|[\u4e00-\u9fff]{2,8})\s*[（(]([^）)]*)[）)]/g;

/**
 * Tools the claim calls 精通 / 熟练 / 擅长 while the evidence marks them 入门 / 基础 / 了解 (「Figma（入门）」).
 * Tools the evidence gives no level for pass: only a stated low level conflicts.
 */
export function levelConflicts(claim: string, evidence: string): string[] {
  if (!LEVEL_UP_RE.test(claim)) return [];
  const low = new Map<string, string>();
  for (const m of evidence.matchAll(LEVELED_TOOL_RE)) {
    if (LOW_LEVEL_RE.test(m[2]) && !low.has(m[1].toLowerCase())) low.set(m[1].toLowerCase(), m[1]);
  }
  const lower = claim.toLowerCase();
  return [...low].filter(([key]) => new RegExp(`(?<![a-z0-9])${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`).test(lower)).map(([, name]) => name);
}

// ---------- JD 关键词无出处（2026-12-14：「运用 Context Engineering 优化…工具调用」档案里没有也照写） ----------

/** Well-known equivalents only: 「需求文档（PRD）」 is the profile's own fact. Not a synonym engine. */
const KEYWORD_ALIASES: Record<string, string[]> = {
  prd: ["需求文档", "产品需求"],
  ctr: ["点击率", "点击通过率"],
  dau: ["日活", "日活跃用户", "日活跃用户数", "日活用户", "日均活跃用户"],
  mau: ["月活", "月活跃用户", "月活跃用户数", "月活用户"],
  cvr: ["转化率"],
  roi: ["投资回报率", "投入产出比", "投入产出"],
  kr: ["关键结果", "关键成果"],
  kpi: ["关键绩效指标", "关键指标", "绩效指标"],
  okr: ["目标与关键结果", "目标与关键成果"],
  llm: ["大语言模型", "大模型", "大型语言模型"],
  rag: ["检索增强生成", "检索增强"],
  sop: ["标准作业流程", "标准操作流程", "标准作业程序"],
  gmv: ["成交总额", "商品交易总额", "商品成交总额"],
  uv: ["独立访客", "访客数"],
  pv: ["页面浏览量", "浏览量", "页面访问量"],
  nps: ["净推荐值", "净推荐分数"],
  arpu: ["每用户平均收入", "用户平均收入", "单用户平均收入"],
  ltv: ["用户生命周期价值", "生命周期价值", "客户终身价值", "客户生命周期价值"],
};
const latinWord = (hay: string, word: string) => new RegExp(`(?<![a-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`).test(hay);

const aliasesFor = (key: string): readonly string[] => (Object.hasOwn(KEYWORD_ALIASES, key) ? KEYWORD_ALIASES[key] : []);

function addKeywordAliases(forms: Set<string>, text: string): void {
  const key = squash(text);
  if (!key) return;
  forms.add(key);
  for (const alias of aliasesFor(key)) forms.add(squash(alias));
  for (const [abbr, aliases] of Object.entries(KEYWORD_ALIASES)) {
    if (abbr === key || aliases.some((alias) => squash(alias) === key)) {
      forms.add(abbr);
      for (const alias of aliases) forms.add(squash(alias));
    }
  }
}

/** Keyword spellings: itself, aliases both ways, and bilingual brackets (「点击率（CTR）」) in the keyword or claim. */
function keywordForms(raw: string, claim: string): Set<string> {
  const forms = new Set<string>();
  const rawText = String(raw ?? "");
  for (const m of rawText.matchAll(/([^（(]+?)\s*[（(]\s*([^）)]+?)\s*[）)]/g)) {
    addKeywordAliases(forms, m[1]);
    addKeywordAliases(forms, m[2]);
  }
  addKeywordAliases(forms, rawText);
  const linkPair = (latin: string, zhRun: string) => {
    const abbr = latin.toLowerCase();
    const zh = squash(zhRun);
    const zhForms = [...forms].filter((form) => !/^[a-z0-9.+#-]+$/.test(form));
    const matched = zhForms.some((form) => form.length >= 2 && zh.endsWith(form));
    if (matched) {
      forms.add(abbr);
      for (const alias of aliasesFor(abbr)) forms.add(squash(alias));
    }
    if (forms.has(abbr)) {
      const aliases = aliasesFor(abbr);
      const suffix = aliases.map(squash).find((alias) => zh.endsWith(alias));
      if (suffix) forms.add(suffix);
      else if (!aliases.length && [...zh].length >= 2 && [...zh].length <= 8) forms.add(zh);
    }
  };
  for (const m of claim.matchAll(/([\u4e00-\u9fff]{2,16})\s*[（(]\s*([A-Za-z][A-Za-z0-9.+#-]*)\s*[）)]/g)) linkPair(m[2], m[1]);
  for (const m of claim.matchAll(/([A-Za-z][A-Za-z0-9.+#-]*)\s*[（(]\s*([\u4e00-\u9fff]{2,16})\s*[）)]/g)) linkPair(m[1], m[2]);
  return forms;
}

/**
 * JD keywords the claim uses that the evidence does not back. A keyword counts as backed when it is in the evidence
 * literally, through a listed alias (either direction, bilingual brackets included), or when each latin word appears
 * and each Chinese run's last two characters (its head noun: 「用户反馈」→「反馈」) appear.
 * 「评测数据集」「工具调用」「Context Engineering」 then need the candidate's own words.
 */
export function unsourcedKeywords(claim: string, keywords: readonly string[], evidence: string): string[] {
  const hay = squash(evidence);
  const lowerEvidence = evidence.toLowerCase();
  const lowerClaim = claim.toLowerCase();
  const line = squash(claim);
  const out: string[] = [];
  for (const raw of keywords) {
    const key = squash(String(raw ?? ""));
    if ([...key].length < 2 || hay.includes(key)) continue;
    const forms = keywordForms(String(raw ?? ""), claim);
    const present = [...forms].some((form) => line.includes(form)
      || (/^[a-z][a-z0-9.+#-]*$/.test(form) && latinWord(lowerClaim, form)));
    if (!present) continue;
    const aliasBacked = [...forms].some((form) => {
      if (form === key) return false;
      if (/^[a-z][a-z0-9.+#-]*$/.test(form)) return latinWord(lowerEvidence, form);
      return hay.includes(form);
    });
    const words = String(raw).toLowerCase().match(/[a-z][a-z0-9.+#-]*/g) ?? [];
    const runs = key.match(/[\u4e00-\u9fff]+/g) ?? [];
    const backed = aliasBacked || (words.every((word) => latinWord(lowerEvidence, word))
      && runs.every((run) => run.length < 2 || hay.includes(run.slice(-2))));
    if (!backed && !out.includes(String(raw))) out.push(String(raw));
  }
  return out;
}

/** Share of the claim's distinctive words (latin runs, CJK bigrams) that the source line also has. */
export function claimOverlap(claim: string, source: string): number {
  const words = distinctive(claim);
  if (!words.size) return 0;
  const there = distinctive(source);
  return [...words].filter((word) => there.has(word)).length / words.size;
}
