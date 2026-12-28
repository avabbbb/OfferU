// Shared deterministic zero-token triage rules (C01-C08).
// Single source of truth for triage.ts, ag-ui.ts, and frontend/API screening previews.
// Pure TypeScript — zero node:*, zero DOM, zero React, zero ICU-dependent Intl.Segmenter.

import { jobUrlKey } from "../operations";
import type { StoredRecord } from "../types";

export type TriageSignalLevel = "none" | "partial" | "full";
export type WorkScheduleRule =
  | "any"
  | "prefer_double_rest"
  | "require_double_rest"
  | "no_single_rest"
  | "no_alternate_rest";
export type EducationLevel = "none" | "associate" | "bachelor" | "master" | "doctor";
export type TriageReviewReason =
  | "missing_jd"
  | "short_jd"
  | "ambiguous_title"
  | "direction_unknown"
  | "cold_start"
  | "salary_ambiguous"
  | "schedule_ambiguous"
  | "education_ambiguous"
  | "company_size_ambiguous"
  | "excluded_body_mention"
  | "seniority_risk"
  | "rescued_override";

export interface TriageScreeningRules {
  daily_focus_limit?: 1 | 2 | 3;
  min_monthly_salary?: number | null;
  max_monthly_salary?: number | null;
  min_daily_intern_salary?: number | null;
  work_schedule?: WorkScheduleRule;
  candidate_degree?: EducationLevel | null;
  max_intern_days_per_week?: number | null;
  min_company_size?: number | null;
  preferred_cities?: string[];
  excluded_terms?: string[];
  allow_review_categories?: string[];
}

export const DEFAULT_SCREENING_RULES: Required<TriageScreeningRules> = {
  daily_focus_limit: 3,
  min_monthly_salary: null,
  max_monthly_salary: null,
  min_daily_intern_salary: null,
  work_schedule: "any",
  candidate_degree: null,
  max_intern_days_per_week: null,
  min_company_size: null,
  preferred_cities: [],
  excluded_terms: [],
  allow_review_categories: [],
};

const VALID_SCHEDULES = new Set<WorkScheduleRule>([
  "any",
  "prefer_double_rest",
  "require_double_rest",
  "no_single_rest",
  "no_alternate_rest",
]);
const VALID_DEGREES = new Set<EducationLevel>(["none", "associate", "bachelor", "master", "doctor"]);

function normalizeStringList(raw: unknown, maxItems = 30, minLen = 1, maxLen = 24): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(
    raw
      .map((x) => String(x ?? "").trim())
      .filter((s) => s.length >= minLen && s.length <= maxLen),
  )].slice(0, maxItems);
}

export function normalizeCandidateDegree(raw: unknown): EducationLevel | null {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return null;
  const compact = s.replace(/\./g, "");
  if (/博士|doctor/.test(compact) || /\bphd\b/.test(compact)) return "doctor";
  if (/硕士|研究生/.test(s) || /\b(?:master|masters|mba|ms|msc|ma|meng|mfa|mph)\b/.test(compact)) return "master";
  if (/本科|学士/.test(s) || /\b(?:bachelor|bachelors|bs|ba|beng|bfa|bsc)\b/.test(compact)) return "bachelor";
  if (/大专|专科/.test(s) || /\bassociate\b/.test(compact)) return "associate";
  if (s === "none" || /不限/.test(s)) return "none";
  return null;
}

export function normalizeScreeningRules(raw: unknown): Required<TriageScreeningRules> {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const limitRaw = src.daily_focus_limit;
  const limitNum = limitRaw === undefined || limitRaw === null || limitRaw === "" ? 3 : Math.trunc(Number(limitRaw));
  const daily_focus_limit = (Number.isFinite(limitNum) ? Math.min(3, Math.max(1, limitNum)) : 3) as 1 | 2 | 3;
  const optPosNum = (v: unknown, max = 1_000_000): number | null => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.min(max, Math.round(n));
  };
  const work_schedule: WorkScheduleRule = typeof src.work_schedule === "string" && VALID_SCHEDULES.has(src.work_schedule as WorkScheduleRule)
    ? (src.work_schedule as WorkScheduleRule)
    : "any";
  let candidate_degree: EducationLevel | null = null;
  if (typeof src.candidate_degree === "string") {
    const degLower = src.candidate_degree.trim().toLowerCase();
    if (degLower === "phd") candidate_degree = "doctor";
    else if (VALID_DEGREES.has(degLower as EducationLevel)) candidate_degree = degLower as EducationLevel;
    else candidate_degree = normalizeCandidateDegree(degLower);
  }
  const excluded_terms = normalizeStringList(src.excluded_terms, 30, 2, 20).map((s) => s.toLowerCase());
  const preferred_cities = [...new Set(
    normalizeStringList(src.preferred_cities, 20, 2, 200).flatMap((c) => extractPreferredCities(c)),
  )];
  const allow_review_categories = normalizeStringList(src.allow_review_categories, 20, 2, 32);
  return {
    daily_focus_limit,
    min_monthly_salary: optPosNum(src.min_monthly_salary, 500_000),
    max_monthly_salary: optPosNum(src.max_monthly_salary, 500_000),
    min_daily_intern_salary: optPosNum(src.min_daily_intern_salary, 20_000),
    work_schedule,
    candidate_degree,
    max_intern_days_per_week: optPosNum(src.max_intern_days_per_week, 7),
    min_company_size: optPosNum(src.min_company_size, 1_000_000),
    preferred_cities,
    excluded_terms: [...new Set(excluded_terms)],
    allow_review_categories,
  };
}

export function readScreeningRulesFromProfile(profile: StoredRecord | null | undefined): Required<TriageScreeningRules> {
  return normalizeScreeningRules(profile?.screening_rules);
}

export const KNOWN_CITIES: string[] = [
  "北京", "上海", "广州", "深圳", "杭州", "南京", "苏州", "成都", "武汉", "西安",
  "天津", "重庆", "合肥", "长沙", "郑州", "青岛", "大连", "济南", "宁波", "无锡",
  "福州", "厦门", "昆明", "哈尔滨", "沈阳", "佛山", "东莞", "珠海", "惠州", "中山",
  "常州", "南通", "温州", "嘉兴", "金华", "石家庄", "太原", "南昌", "贵阳", "南宁",
  "海口", "兰州", "长春", "乌鲁木齐", "香港", "澳门", "台北", "湾区",
  "新加坡", "东京", "伦敦", "纽约", "旧金山", "西雅图", "悉尼", "多伦多", "柏林", "巴黎", "洛杉矶",
  "Remote", "Singapore", "Tokyo", "London", "New York", "San Francisco", "Bay Area", "Seattle", "Sydney", "Toronto", "Berlin", "Paris",
  "远程",
];

const CITY_ALIASES: Record<string, string> = {
  beijing: "北京", shanghai: "上海", shenzhen: "深圳", guangzhou: "广州", hangzhou: "杭州",
  chengdu: "成都", nanjing: "南京", suzhou: "苏州", wuhan: "武汉", xian: "西安", "xi'an": "西安",
  tianjin: "天津", chongqing: "重庆", hefei: "合肥", ningbo: "宁波", qingdao: "青岛",
  changsha: "长沙", zhengzhou: "郑州", jinan: "济南", fuzhou: "福州", wuxi: "无锡",
  dongguan: "东莞", foshan: "佛山", zhuhai: "珠海", kunming: "昆明", dalian: "大连", shenyang: "沈阳",
  "hong kong": "香港", hongkong: "香港", macau: "澳门", taipei: "台北", singapore: "新加坡",
  tokyo: "东京", london: "伦敦", "new york": "纽约", nyc: "纽约", "san francisco": "旧金山",
  sf: "旧金山", "bay area": "湾区", seattle: "西雅图", sydney: "悉尼", toronto: "多伦多",
  berlin: "柏林", paris: "巴黎", remote: "远程", "不限地点": "远程", "居家办公": "远程", "居家": "远程",
};
const CITY_DETECTION_CANDIDATES: string[] = [...new Set([...KNOWN_CITIES, ...Object.keys(CITY_ALIASES)])]
  .sort((a, b) => b.length - a.length);

function normalizeSingleCityPiece(raw: string): string {
  let s = String(raw ?? "").trim().replace(/[（(][^（）()]*[）)]/g, " ").trim();
  if (!s) return "";
  // 「意向城市：上海 / Location: Beijing」这类标签前缀不是城市名的一部分。
  s = s.replace(/^(?:(?:意向|期望|目标|工作|求职|所在|办公)\s*)*(?:城市|地点|地区|地址|位置)\s*[:：]?\s*/u, "")
    .replace(/^(?:location|city|base)\s*[:：]\s*/i, "")
    .replace(/(?:\s*[,，]\s*|\s+)(?:china|中国|prc|usa|u\.s\.|uk|japan|日本|sar)\s*$/i, "")
    .trim();
  if (!s) return "";
  const lower = s.toLowerCase();
  if (CITY_ALIASES[lower]) return CITY_ALIASES[lower];
  if (KNOWN_CITIES.includes(s)) return s;
  const sar = s.match(/^(香港|澳门)特别行政区/u);
  if (sar) return sar[1];
  const commaParts = s.split(/[,，]/).map((p) => p.trim()).filter(Boolean);
  if (commaParts.length > 1) {
    const first = normalizeSingleCityPiece(commaParts[0]);
    if (KNOWN_CITIES.includes(first)) return first;
  }
  // 先去掉组合城市分隔符，只取第一段（北京-海淀 / 北京/上海 → 北京）；点号分隔由调用方拆开。
  const split = s.split(/[\/\-—–]+/).map((p) => p.trim()).filter(Boolean);
  if (split.length > 1) {
    const first = split.find((p) => CITY_ALIASES[p.toLowerCase()] || KNOWN_CITIES.some((k) => p.startsWith(k))) ?? split[0];
    s = first;
    const firstLower = s.toLowerCase();
    if (CITY_ALIASES[firstLower]) return CITY_ALIASES[firstLower];
  }
  // 先剥离省 / 自治区 / 特别行政区前缀，只在其后仍有内容时才剥离，避免把「香港特别行政区」整段吃掉。
  const provincePrefix = s.match(/^[\u4e00-\u9fff]{2,8}?(?:自治区|省|特别行政区)\s*(.+)$/u);
  if (provincePrefix) s = provincePrefix[1].trim();
  else {
    const bareProvince = PROVINCE_NAMES.find((name) => s.startsWith(name) && s.length > name.length + 1 && /^[\u4e00-\u9fff\s]/.test(s.slice(name.length)));
    if (bareProvince) s = s.slice(bareProvince.length).trim();
  }
  // 「江苏省苏州市工业园区」「黑龙江省哈尔滨市南岗区」「内蒙古自治区呼和浩特市新城区」：取到第一个「市」为止。
  const cityWithSuffix = s.match(/^([\u4e00-\u9fff]{2,10}?市)/u);
  if (cityWithSuffix) {
    s = cityWithSuffix[1];
  } else {
    const knownPrefix = KNOWN_CITIES.find((city) => /^[\u4e00-\u9fff]{2,5}$/.test(city)
      && s.startsWith(city)
      && /^[\u4e00-\u9fff]{1,8}$/u.test(s.slice(city.length)));
    if (knownPrefix) s = knownPrefix;
  }
  s = s.replace(/(?:特别行政区|自治区|自治州|省|市|区|县)$/u, "").trim();
  const sLower = s.toLowerCase();
  if (CITY_ALIASES[sLower]) return CITY_ALIASES[sLower];
  return s;
}

export function normalizeCity(raw: unknown): string {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  if (/^(?:不限|全国|任意)(?:城市|地区)?$/u.test(s)) return "";
  // 去掉英文城市后的州/省缩写（New York NY / San Francisco, CA / Los Angeles, CA）。
  s = s.replace(/[,\s]+(?:CA|NY|TX|WA|MA|IL|NJ|VA|FL|GA|CO|AZ|OR|PA|OH|MI|NC|ON|BC|QC|NS|AB)\.?$/i, "").trim();
  if (s.startsWith("中国") && s.length > 2) s = s.slice(2).trim();
  const lower = s.toLowerCase();
  if (CITY_ALIASES[lower]) return CITY_ALIASES[lower];
  const districtCity = DISTRICT_TO_CITY[s] ?? DISTRICT_TO_CITY[s.replace(/区$/u, "")];
  if (districtCity) return districtCity;
  if (/\s/.test(s)) {
    const first = s.split(/\s+/)[0] ?? "";
    if (KNOWN_CITIES.includes(first) || CITY_ALIASES[first.toLowerCase()]) return CITY_ALIASES[first.toLowerCase()] ?? first;
  }
  if (s.includes("·")) {
    const segs = s.split("·").map((p) => p.trim()).filter(Boolean);
    const citySeg = segs.find((p) => /市$/.test(p) || KNOWN_CITIES.some((k) => p.startsWith(k)))
      ?? (segs.length >= 2 ? segs[1] : segs[0]);
    if (citySeg) return normalizeSingleCityPiece(citySeg);
  }
  return normalizeSingleCityPiece(s);
}

const MULTIWORD_CITY_ALIASES = ["new york", "san francisco", "bay area", "hong kong"];
const NON_CITY_PLACES = new Set([
  "广东", "江苏", "浙江", "山东", "河南", "河北", "湖南", "湖北", "四川", "福建", "安徽", "辽宁", "吉林", "黑龙江",
  "山西", "陕西", "甘肃", "青海", "云南", "贵州", "广西", "海南", "宁夏", "新疆", "西藏", "内蒙古",
  "朝阳", "海淀", "浦东", "浦东新", "南山", "福田", "罗湖", "宝安", "徐汇", "静安", "黄浦", "天河", "越秀",
  "余杭", "滨江", "西湖", "洪山", "武侯", "高新", "开发区", "高新区",
  "望京", "张江", "中关村", "陆家嘴", "前海", "未来科技城", "光谷", "天府软件园", "国贸", "徐家汇",
  "西二旗", "上地", "科技园", "天府三街", "后厂村", "五道口", "亦庄", "张江高科",
  "工业园", "开发", "不限", "全国",
]);
const DISTRICT_TO_CITY: Record<string, string> = {
  浦东: "上海", 浦东新区: "上海", 徐汇: "上海", 静安: "上海", 黄浦: "上海", 张江: "上海", 陆家嘴: "上海", 徐家汇: "上海",
  朝阳: "北京", 海淀: "北京", 望京: "北京", 中关村: "北京", 国贸: "北京",
  南山: "深圳", 福田: "深圳", 罗湖: "深圳", 宝安: "深圳", 前海: "深圳",
  天河: "广州", 越秀: "广州", 余杭: "杭州", 滨江: "杭州", 西湖: "杭州", 未来科技城: "杭州",
  光谷: "武汉", 洪山: "武汉", 武侯: "成都", 天府软件园: "成都",
};
const PROVINCE_NAMES = ["广东", "江苏", "浙江", "山东", "河南", "河北", "湖南", "湖北", "四川", "福建", "安徽", "辽宁", "吉林", "黑龙江", "山西", "陕西", "甘肃", "青海", "云南", "贵州", "广西", "海南", "宁夏", "新疆", "西藏", "内蒙古"];
const CITY_NOISE_WORDS = new Set([
  "china", "中国", "prc", "usa", "u.s.", "u.s.a.", "us", "united states", "uk", "united kingdom",
  "japan", "日本", "sar", "asia", "apac", "emea", "europe", "global", "worldwide",
  "al", "ak", "az", "ar", "ca", "co", "ct", "de", "fl", "ga", "hi", "id", "il", "in", "ia", "ks", "ky", "la", "me",
  "md", "ma", "mi", "mn", "ms", "mo", "mt", "ne", "nv", "nh", "nj", "nm", "ny", "nc", "nd", "oh", "ok", "or", "pa",
  "ri", "sc", "sd", "tn", "tx", "ut", "vt", "va", "wa", "wv", "wi", "wy", "dc",
]);
function isCityNoiseWord(word: string): boolean {
  return CITY_NOISE_WORDS.has(word.trim().toLowerCase());
}

export function extractPreferredCities(rawCity: unknown): string[] {
  let raw = String(rawCity ?? "").trim();
  if (!raw) return [];
  raw = raw.replace(/^(?:(?:意向|期望|目标|工作|求职|所在|办公)\s*)*(?:城市|地点|地区|地址|位置)\s*[:：]?\s*/u, "").trim();
  const withoutParens = raw.replace(/[（(][^（）()]*[）)]/gu, " ").trim();
  raw = (withoutParens || raw.replace(/[（()）]/g, " ")).trim();
  if (!raw) return [];
  const pieces = raw.split(/[\/+、·|；;\-—–]+/u).map((p) => p.trim()).filter(Boolean);
  const out: string[] = [];
  const pushCity = (city: string) => {
    if (city.length < 2) return;
    if (/^(?:不限|全国|任意)(?:城市|地区)?$/u.test(city) || city === "不限城") return;
    const known = KNOWN_CITIES.includes(city) || Object.values(CITY_ALIASES).includes(city);
    if (!known && (NON_CITY_PLACES.has(city) || /(?:省|自治区|特别行政区|区|县|镇|街道)$/u.test(city))) return;
    out.push(city);
  };
  const isKnownCity = (city: string): boolean => {
    const text = city.trim();
    return Boolean(text) && (KNOWN_CITIES.includes(text) || CITY_ALIASES[text.toLowerCase()] !== undefined);
  };
  const pushWords = (piece: string) => {
    if (/^(?:不限|全国|任意)(?:城市|地区)?$/u.test(piece.trim())) return;
    const pieceLower = piece.toLowerCase();
    if (CITY_ALIASES[pieceLower]) { out.push(CITY_ALIASES[pieceLower]); return; }
    const words = piece.split(/\s+/u).filter(Boolean);
    if (words.length <= 1) {
      if (isCityNoiseWord(piece)) return;
      const city = normalizeCity(piece);
      if (city) pushCity(city);
      return;
    }
    let index = 0;
    let anyKnown = false;
    while (index < words.length) {
      let matchedAlias = false;
      for (const alias of MULTIWORD_CITY_ALIASES) {
        const aliasWords = alias.split(" ");
        if (aliasWords.every((word, offset) => words[index + offset]?.toLowerCase() === word)) {
          out.push(CITY_ALIASES[alias]);
          index += aliasWords.length;
          anyKnown = true;
          matchedAlias = true;
          break;
        }
      }
      if (matchedAlias) continue;
      const word = words[index];
      if (isCityNoiseWord(word)) { index += 1; continue; }
      const city = normalizeCity(word);
      if (isKnownCity(city)) { pushCity(city); anyKnown = true; index += 1; continue; }
      if (anyKnown) { index += 1; continue; }
      break;
    }
    if (!anyKnown) {
      // 未收录的多词城市（如 Los Angeles）整体保留，不拆成两个碎词。
      const whole = normalizeCity(piece);
      if (whole && !isCityNoiseWord(whole)) pushCity(whole);
    }
  };
  for (const piece of pieces) {
    const conjunctionParts = piece.split(/(?:或者|或|和|与|及|&)/u).map((p) => p.trim()).filter(Boolean);
    if (conjunctionParts.length > 1) {
      const normalized = conjunctionParts.map((part) => normalizeCity(part));
      if (normalized.length > 1 && normalized.every((city) => isKnownCity(city))) {
        normalized.forEach(pushCity);
        continue;
      }
    }
    const commaParts = piece.split(/[,，]/u).map((p) => p.trim()).filter(Boolean);
    if (commaParts.length > 1) {
      const normalized = commaParts.map((part) => normalizeCity(part));
      const known = normalized.map(isKnownCity);
      if (known.some(Boolean)) {
        // 「北京, 上海」都保留；「Beijing, China」「Bay Area, USA」只取城市，丢掉国家名。
        normalized.forEach((city, i) => { if (known[i]) pushCity(city); });
        continue;
      }
      for (const part of commaParts) pushWords(part);
      continue;
    }
    pushWords(piece);
  }
  return [...new Set(out.filter((city) => city.length >= 2))];
}

export function cityMatchesPreferred(jobCity: unknown, preferredCities: readonly string[]): boolean {
  if (!preferredCities.length) return false;
  const raw = String(jobCity ?? "").trim();
  if (!raw) return false;
  const compareKey = (value: unknown) => {
    const key = normalizeCity(value).toLowerCase();
    return key === "los angeles" ? "洛杉矶" : key;
  };
  const parts = raw.split(/[\s/+、，,·|；;()-]+/).map((p) => compareKey(p)).filter(Boolean);
  const normWhole = compareKey(raw);
  const expanded = preferredCities.flatMap((pref) => {
    const extracted = extractPreferredCities(pref);
    return extracted.length ? extracted : [String(pref ?? "")];
  });
  return expanded.some((pref) => {
    const p = compareKey(pref);
    if (!p) return false;
    return normWhole === p || parts.some((jc) => jc === p);
  });
}

/** 去掉文本里的城市词（含多词英文城市/别名），避免城市被当成方向/重点能力命中。 */
export function stripCityMentions(text: string): string {
  let out = String(text ?? "");
  for (const city of CITY_DETECTION_CANDIDATES) {
    if (!city) continue;
    if (/^[a-z][a-z\s'.-]*$/i.test(city)) {
      const pattern = escapeRegExp(city).replace(/\s+/g, "\\s+");
      out = out.replace(new RegExp(`(?<![a-z0-9])${pattern}(?![a-z0-9])`, "gi"), " ");
    } else {
      out = out.split(city).join(" ");
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

export function detectCityFromText(text: string): string {
  const raw = String(text ?? "");
  const lower = raw.toLowerCase();
  const matches: Array<{ city: string; index: number; length: number }> = [];
  for (const city of CITY_DETECTION_CANDIDATES) {
    if (/^[a-z][a-z\s'-]*$/i.test(city)) {
      const pattern = escapeRegExp(city.toLowerCase()).replace(/\s+/g, "\\s+");
      const re = new RegExp(`(?<![a-z])${pattern}(?![a-z])`, "gi");
      let m: RegExpExecArray | null;
      while ((m = re.exec(lower)) !== null) {
        matches.push({ city: normalizeCity(city), index: m.index, length: m[0].length });
        if (m.index === re.lastIndex) re.lastIndex += 1;
      }
    } else {
      let from = 0;
      while (from <= lower.length) {
        const idx = lower.indexOf(city.toLowerCase(), from);
        if (idx < 0) break;
        matches.push({ city: normalizeCity(city), index: idx, length: city.length });
        from = idx + Math.max(1, city.length);
      }
    }
  }
  if (!matches.length) {
    if (/los\s+angeles/i.test(raw)) return "洛杉矶";
    return "城市待确认";
  }
  const label = /(?:工作地点|地点|城市|所在地|base|location)\s*[:：]\s*/i.exec(raw);
  if (label) {
    const start = label.index + label[0].length;
    const labeled = matches.filter((m) => m.index >= start && m.index <= start + 30).sort((a, b) => a.index - b.index);
    if (labeled.length) return labeled[0].city;
  }
  matches.sort((a, b) => a.index - b.index || b.length - a.length);
  const betweenIsSeparators = matches.slice(1).every((m, i) => (
    /^[\s/、,，·|+;&\-—–]*$/.test(raw.slice(matches[i].index + matches[i].length, m.index))
  ));
  if (betweenIsSeparators) return matches[0].city;
  // 「北京某科技 … 上海」：公司名前缀里的城市不是工作地点，取最后出现的城市（地点通常在标题后/句尾）。
  return matches[matches.length - 1].city;
}

// ---------------------------------------------------------------------------
// 2. Bilingual Tokenization, Word Boundaries & Synonym Clusters (C02, C03)
// ---------------------------------------------------------------------------

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const SYNONYM_CLUSTERS: string[][] = [
  ["产品经理", "产品", "pm", "product manager", "product"],
  ["后端", "服务端", "后台", "backend", "back-end", "server", "golang", "go"],
  ["前端", "frontend", "front-end", "web前端", "react", "vue"],
  ["全栈", "fullstack", "full-stack"],
  ["ai", "大模型", "llm", "aigc", "agent", "智能体", "人工智能", "gpt", "多模态"],
  ["算法", "机器学习", "深度学习", "nlp", "cv", "ml"],
  ["研发", "开发", "工程师", "engineer", "developer", "dev"],
  ["实习生", "实习", "intern", "internship"],
  ["数据", "数据分析", "数仓", "data"],
  ["评测", "eval", "evaluation", "benchmark", "基准"],
  ["高并发", "分布式", "微服务", "high concurrency", "distributed"],
  ["测试", "qa", "sdet", "质量"],
  ["运维", "sre", "devops", "基础架构", "infra"],
  ["设计", "ui", "ux", "交互", "产品设计"],
  ["运营", "增长", "growth"],
];

const SYNONYM_LOOKUP = new Map<string, string[]>();
for (const cluster of SYNONYM_CLUSTERS) {
  for (const term of cluster) {
    const key = term.toLowerCase();
    const existing = SYNONYM_LOOKUP.get(key) ?? [];
    for (const peer of cluster) {
      const p = peer.toLowerCase();
      if (!existing.includes(p)) existing.push(p);
    }
    SYNONYM_LOOKUP.set(key, existing);
  }
}

const GENERIC_NOISE_TOKENS = new Set([
  "负责", "参与", "熟悉", "掌握", "具备", "了解", "相关", "以上", "优先", "工作", "岗位", "职位", "能力",
  "经验", "方向", "业务", "团队", "进行", "要求", "优秀", "良好", "以及", "能够", "完成", "使用",
  "实习", "实习生", "校招", "应届", "暑期", "日常", "转正", "2025", "2026", "2027", "2028", "intern", "internship",
  "经理", "专员", "顾问", "助理", "主管", "总监", "代表", "工程师", "人员", "品经", "理实", "习生", "管培",
  "manager", "specialist", "assistant", "associate", "consultant", "representative", "coordinator",
]);

export const GO_IDIOM_RE = /\b(?:go-to-market|go\s+to\s+market|go\s+live|go-live|go\s+through|go\s+with|go\s+on|on\s+the\s+go|let['’]?s\s+go|ready\s+to\s+go)\b/gi;
const NON_TECH_AGENT_RE = /\b(?:travel|insurance|real[- ]?estate|customer\s*service|customer\s*support|booking|sales|support|call\s*center|ticket)\s+agents?\b/gi;
const NON_PRODUCT_PM_RE = /\b(?:project|program|portfolio)\s+(?:manager|management|pm)\b|\bproduct\s+marketing\b(?:\s+(?:manager|management|pm|intern|lead|specialist|director))?|产品市场(?:经理|专员|助理|实习生|营销|推广)?|产品营销(?:经理|专员|助理|实习生|主管|总监)?|(?:项目经理|项目主管|项目助理|项目专员)(?:\s*[（(][^（）()]*[）)])?|\bpmo\b/gi;
const SINGLE_LANG_C_RE = /(?:\bc\/c\+\+|\bc语言|\bc\s*编程)/i;
const SINGLE_LANG_R_RE = /(?:\br语言|\bpython\s*\/\s*r\b|\br\s*\/\s*python\b|\bsql\s*\/\s*r\b|\br\s*编程)/i;

export function hasWordSafeMatch(haystack: string, rawTerm: string): boolean {
  const term = String(rawTerm ?? "").trim().toLowerCase();
  if (!term) return false;
  let hay = String(haystack ?? "").toLowerCase();
  if (term === "go" || term === "golang") hay = hay.replace(GO_IDIOM_RE, " ");
  if (term === "agent") hay = hay.replace(NON_TECH_AGENT_RE, " ");
  if (term === "pm") hay = hay.replace(NON_PRODUCT_PM_RE, " ");
  if (term === "c") return SINGLE_LANG_C_RE.test(hay);
  if (term === "r") return SINGLE_LANG_R_RE.test(hay);
  if (/^[cr]语言$/i.test(term)) return new RegExp(`(?<![a-z])${term[0]}\\s*语言`, "i").test(hay);
  const isAscii = /^[a-z0-9+#._\-\s]+$/i.test(term);
  if (!isAscii) return hay.includes(term);
  const escaped = escapeRegExp(term).replace(/\\ /g, "\\s+");
  const re = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9-])`, "i");
  return re.test(hay);
}

export function tokenizeBilingual(values: readonly string[]): string[] {
  const out = new Set<string>();
  for (const val of values) {
    const raw = String(val ?? "").toLowerCase();
    if (!raw) continue;
    // C语言 / R语言 是完整语言名，不能被拆成裸「语言」误命中所有语言要求。
    const hasCRLanguage = /(?:^|[\s、,，/+])[cr]\s*语言/.test(raw);
    if (hasCRLanguage) {
      for (const match of raw.matchAll(/(?:^|[\s、,，/+])([cr])\s*语言/g)) out.add(`${match[1]}语言`);
    }
    const spaced = raw
      .replace(/([\u4e00-\u9fff])([a-z0-9+#])/gi, "$1 $2")
      .replace(/([a-z0-9+#])([\u4e00-\u9fff])/gi, "$1 $2");
    const chunks = spaced.split(/[\s/+、，,·|()（）[\]【】:：;；。!！?？]+/).map((s) => s.trim()).filter(Boolean);
    for (const chunk of chunks) {
      if (hasCRLanguage && chunk === "语言") continue;
      if (GENERIC_NOISE_TOKENS.has(chunk)) continue;
      if (/^[a-z0-9+#.-]+$/i.test(chunk)) {
        if (chunk.length >= 2 && !/^\d+$/.test(chunk)) out.add(chunk);
        continue;
      }
      if (/^[\u4e00-\u9fff]{2,}$/.test(chunk)) {
        const coreChunk = chunk.replace(/(?:实习生|实习|应届生|应届|校招|暑期|日常|岗位|方向)+$/g, "");
        let matchedKnown = false;
        for (const key of SYNONYM_LOOKUP.keys()) {
          if (/^[\u4e00-\u9fff]{2,}$/.test(key) && chunk.includes(key)) {
            out.add(key);
            matchedKnown = true;
          }
        }
        if (coreChunk.length >= 2 && coreChunk.length <= 6 && !GENERIC_NOISE_TOKENS.has(coreChunk)) {
          out.add(coreChunk);
        } else if (!matchedKnown && coreChunk.length > 6) {
          for (let i = 0; i <= coreChunk.length - 2; i += 1) {
            const bg = coreChunk.slice(i, i + 2);
            if (!GENERIC_NOISE_TOKENS.has(bg)) out.add(bg);
          }
        }
      }
    }
  }
  return [...out].filter((t) => t.length >= 2 && !GENERIC_NOISE_TOKENS.has(t));
}

export function expandWithSynonyms(terms: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of terms) {
    const t = String(raw ?? "").trim().toLowerCase();
    if (!t || t.length < 2) continue;
    out.add(t);
    const peers = SYNONYM_LOOKUP.get(t);
    if (peers) for (const p of peers) out.add(p);
  }
  return [...out];
}

export function matchRoleSignals(
  roleTerms: readonly string[],
  jobTitle: string,
  jobJd: string,
): { titleHits: string[]; clusterHits: string[]; jdSupportHits: string[] } {
  const titleHits = new Set<string>();
  const clusterHits = new Set<string>();
  const jdSupportHits = new Set<string>();

  const cleanedTitle = String(jobTitle ?? "").replace(NON_TECH_AGENT_RE, " ").replace(NON_PRODUCT_PM_RE, " ");
  const cleanedJd = String(jobJd ?? "").replace(NON_TECH_AGENT_RE, " ").replace(NON_PRODUCT_PM_RE, " ");

  const baseTerms = tokenizeBilingual(roleTerms);
  const expanded = expandWithSynonyms(baseTerms);
  const family = classifyRoleFamily(jobTitle);
  const isUnrelated = family === "sales" || family === "customer_service" || family === "hospitality" || family === "labor";
  const unrelatedBroadTerms = new Set(["ai", "agent", "大模型", "llm", "aigc", "智能体", "人工智能", "gpt", "多模态", "产品", "产品经理", "product", "pm", "product manager"]);
  const skipBroad = (t: string) => isUnrelated && unrelatedBroadTerms.has(t);

  for (const t of baseTerms) {
    if (!skipBroad(t) && hasWordSafeMatch(cleanedTitle, t)) titleHits.add(t);
  }
  for (const t of expanded) {
    if (skipBroad(t)) continue;
    if (hasWordSafeMatch(cleanedTitle, t)) clusterHits.add(t);
    else if (hasWordSafeMatch(cleanedJd, t)) jdSupportHits.add(t);
  }

  const wantsPm = baseTerms.some((t) => ["产品经理", "产品", "pm", "product manager", "product"].includes(t));
  const wantsBackend = baseTerms.some((t) => ["后端", "服务端", "后台", "backend", "golang", "go", "java"].includes(t));
  const wantsAi = baseTerms.some((t) => ["ai", "大模型", "llm", "aigc", "agent", "智能体"].includes(t));

  if (wantsPm && !isUnrelated && /产品经理|产品助理|产品实习|产品策划|product\s+manager|\bpm\b/i.test(cleanedTitle)) {
    clusterHits.add("产品经理");
  }
  if (wantsBackend && !isUnrelated && /后端|服务端|后台|golang|\bgo\b|backend|server/i.test(cleanedTitle.replace(GO_IDIOM_RE, " "))) {
    clusterHits.add("后端");
  }
  if (wantsAi && !isUnrelated && (hasWordSafeMatch(cleanedTitle, "ai") || /大模型|llm|aigc|agent|智能体/i.test(cleanedTitle))) {
    clusterHits.add("ai");
  }

  return { titleHits: [...titleHits], clusterHits: [...clusterHits], jdSupportHits: [...jdSupportHits] };
}

// ---------------------------------------------------------------------------
// 3. Company, Official Host & Deduplication Helpers (C07, DEDUPE_DIFF)
// ---------------------------------------------------------------------------

const AGGREGATOR_HOSTS = new Set([
  "shixiseng.com", "zhipin.com", "bosszhipin.com", "nowcoder.com", "liepin.com",
  "zhaopin.com", "51job.com", "lagou.com", "indeed.com", "linkedin.com", "glassdoor.com",
  "xiaohongshu.com", "zhihu.com", "maimai.cn", "v2ex.com", "douban.com",
]);

const KNOWN_COMPANY_HOSTS: Array<[RegExp, string]> = [
  [/\b(?:jobs|careers|campus)\.bytedance\.com/i, "字节跳动"],
  [/bytedance\.com/i, "字节跳动"],
  [/antgroup\.com|alipay\.com/i, "蚂蚁集团"],
  [/mihoyo\.com/i, "米哈游"],
  [/xiaohongshu\.com/i, "小红书"],
  [/qq\.com|tencent\.com/i, "腾讯"],
  [/alibaba\.com|alibabagroup\.com|aliyun\.com/i, "阿里巴巴"],
  [/meituan\.com/i, "美团"],
  [/huawei\.com/i, "华为"],
  [/pinduoduo\.com|pdd\.com/i, "拼多多"],
  [/jd\.com/i, "京东"],
  [/baidu\.com/i, "百度"],
  [/bilibili\.com/i, "哔哩哔哩"],
  [/kuaishou\.com/i, "快手"],
  [/163\.com|netease\.com/i, "网易"],
  [/iflytek\.com/i, "科大讯飞"],
  [/stripe\.com/i, "Stripe"],
  [/openai\.com/i, "OpenAI"],
  [/anthropic\.com/i, "Anthropic"],
  [/google\.com/i, "Google"],
  [/deepseek\.com/i, "DeepSeek"],
  [/minimax\.io|minimaxi\.com/i, "MiniMax"],
  [/zhipuai\.cn|zhipu\.cn/i, "智谱"],
];

const FEISHU_TENANT_MAP: Record<string, string> = {
  mihoyo: "米哈游", bytedance: "字节跳动", feishu: "飞书", lark: "飞书",
  xiaohongshu: "小红书", xhs: "小红书", deepseek: "DeepSeek", moonshot: "月之暗面",
  minimax: "MiniMax", zhipu: "智谱", zhipuai: "智谱", dewu: "得物", pdd: "拼多多",
  bilibili: "哔哩哔哩", nio: "蔚来", lixiang: "理想汽车", xiaopeng: "小鹏", dji: "大疆",
};

export const KNOWN_COMPANY_NAMES = [
  "字节跳动", "蚂蚁集团", "米哈游", "小红书", "腾讯", "阿里巴巴", "阿里云", "火山引擎",
  "美团", "华为", "拼多多", "京东", "百度", "网易", "哔哩哔哩", "快手", "飞书", "得物",
  "蔚来", "理想汽车", "小鹏", "大疆", "科大讯飞", "华润数科", "北森",
  "OpenAI", "Anthropic", "Google", "DeepSeek", "月之暗面", "智谱", "MiniMax", "Stripe",
];

const OFFICIAL_CAREER_HOST_RE = /(?:^|\.)(?:jobs\.|careers\.|campus\.|join\.|hire\.|talent\.|mokahr\.com$|zhiye\.com$|feishu\.cn$|greenhouse\.io$|lever\.co$|ashbyhq\.com$|workday\.com$|myworkdayjobs\.com$|bytedance\.com$|tencent\.com$|mihoyo\.com$|antgroup\.com$|alibaba\.com$|alibabagroup\.com$|meituan\.com$|huawei\.com$|stripe\.com$|linear\.app$|notion\.so$|openai\.com$|anthropic\.com$|pinduoduo\.com$|baidu\.com$|jd\.com$|163\.com$|kuaishou\.com$|iflytek\.com$)/i;
const STRUCTURAL_BRACKET_RE = /^(?:状态|职位状态|岗位状态|招聘状态|已招满|急招|内推|校招|春招|秋招|暑期实习|实习|岗位职责|工作职责|职位描述|职位详情|工作内容|任职要求|任职资格|岗位要求|工作地点|薪资福利|福利待遇|加分项|投递方式|公司介绍|团队介绍|岗位名称|职位名称|工作名称|公司名称|企业名称|薪资|薪资范围|薪酬|待遇|福利|地点|职责|要求|备注|学历要求|经验要求|公司简介|招聘人数|招聘岗位|招聘单位|用人单位|所属公司|职位诱惑|岗位亮点|五险一金|职位福利|岗位类别|工作地址|联系方式|联系|简历投递|上班时间|工作时间|薪资待遇|薪酬福利|基本要求|工作地址|公司福利|团队福利|其他要求)$/;

export function isOfficialCareerUrl(url: unknown): boolean {
  const raw = String(url ?? "").trim();
  if (!raw) return false;
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^www\./, "");
    if (/^(?:job|jobs|campus)\.xiaohongshu\.com$/i.test(host)) return true;
    if ([...AGGREGATOR_HOSTS].some((agg) => host === agg || host.endsWith(`.${agg}`))) return false;
    return OFFICIAL_CAREER_HOST_RE.test(host);
  } catch {
    return false;
  }
}

const ROLE_CN_SUFFIX_SOURCE = "(?:实习生|实习|工程师|科学家|首席|开发|研发|产品经理|产品助理|管培生|培训生|储备干部|专家|总监|经理|助理|专员|设计师|架构师|分析师|顾问|代表|负责人|厨师长|厨师|服务员|保洁|收银员?|仓管|保安|司机|骑手|外卖员|主播|美容师|销售代表|电话销售|销售专员|客服|销售|运营|策划|业务拓展|渠道拓展|市场拓展|拓展|增长黑客|量化研究员|研究员|用户研究|用户研究员|会计|审计|内容审核|审核|综合岗|专项岗|数据分析|数据科学|数据挖掘|HRBP|人力|财务|行政|法务|公关|编辑|文案|商务)";
const ROLE_CN_SUFFIX_RE = new RegExp(ROLE_CN_SUFFIX_SOURCE);
const ROLE_EN_WORD_RE = /^(?:ai|llm|aigc|agent|pm|staff|principal|senior|lead|head|chief|vp|svp|evp|cto|ceo|cfo|coo|cpo|cio|president|founder|partner|officer|intern(?:ship)?|trainee|engineer|developer|manager|designer|director|analyst|architect|scientist|specialist|associate|assistant|executive|consultant|builder|creator|producer|writer|product|project|program|data|backend|frontend|fullstack|software|security|test|qa|operations|marketing|sales|growth|hrbp|recruiter|bd)$/i;
const ROLE_EN_SUFFIX_RE = /\b(?:intern(?:ship)?|trainee|engineer|developer|manager|designer|director|analyst|architect|scientist|specialist|associate|assistant|executive|consultant|builder|creator|producer|writer|recruiter|coordinator|hacker)\b/i;
const PROSE_START_RE = /^(?:负责|参与|熟悉|要求|掌握|主要职责|工作(?:地点|地址|职责|内容|时间|经验|要求)|岗位(?:职责|描述|要求)|职位(?:描述|职责|要求)|任职(?:要求|资格)|福利|薪资|公司介绍|团队介绍|欢迎|我们|具有|具备|汇报(?:对象|给|线|至)|有\d|[Rr]eports?\s+to\b|[Rr]eporting\s+to\b|[Ww]ork(?:ing)?\s+(?:closely|with)\b|[Yy]ou\s+will\b|[Pp]artner\s+with\b)/;
const ROLE_CN_PART_RE = /^(?:资深|高级|首席|产品|技术|研发|工程|架构|算法|运营|市场|销售|设计|项目|数据|后端|服务端|前端|全栈|客户端|测试|运维|安全|商业化|游戏|视觉|交互|服务|餐厅|连锁)$/u;

function looksLikeRoleToken(value: string): boolean {
  const text = String(value ?? "").trim();
  if (!text) return false;
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length === 1 && tokens.every((token) => /^(?:coordinator|hacker)$/i.test(token))) return true;
  return ROLE_CN_SUFFIX_RE.test(text) || ROLE_EN_WORD_RE.test(text) || ROLE_EN_SUFFIX_RE.test(text);
}

function isCityTokenText(token: string): boolean {
  const value = String(token ?? "").replace(/^[（(]|[）)]$/g, "").trim();
  if (!value) return false;
  if (KNOWN_CITIES.some((city) => city.toLowerCase() === value.toLowerCase())
    || Boolean(CITY_ALIASES[value.toLowerCase()])) return true;
  if (/\d|[\-—–/|]/.test(value) || value.length > 12) return false;
  const normalized = normalizeCity(value);
  if (!KNOWN_CITIES.includes(normalized)) return false;
  if (value === normalized || value === `${normalized}市`) return true;
  if (DISTRICT_TO_CITY[value] || DISTRICT_TO_CITY[value.replace(/区$/u, "")]) return true;
  return value.startsWith(normalized) && value.length <= normalized.length + 4 && /(?:新区|区|县)$/.test(value);
}

function isCitySuffixToken(token: string): boolean {
  const value = String(token ?? "").trim();
  if (!value) return false;
  if (isCityTokenText(value)) return true;
  return CITY_DETECTION_CANDIDATES.some((city) => {
    if (!/^[\u4e00-\u9fff]/.test(city) || !value.startsWith(city) || value.length <= city.length || value.length > city.length + 4) return false;
    const suffix = value.slice(city.length);
    if (!/^[\u4e00-\u9fff]+$/.test(suffix)) return false;
    return Boolean(DISTRICT_TO_CITY[suffix] || DISTRICT_TO_CITY[suffix.replace(/区$/u, "")])
      || NON_CITY_PLACES.has(suffix)
      || /(?:新区|区|县)$/.test(suffix);
  });
}

const INTERN_FIRST_EXTRA_STOPWORDS = new Set([
  "we", "our", "you", "your", "are", "is", "will", "be", "looking", "hiring", "seeking", "join", "as",
  "at", "in", "for", "with", "and", "or", "to", "of", "the", "a", "an", "on", "by", "from", "this", "that",
  "role", "position", "job", "company", "team", "location", "salary", "benefits", "responsibilities",
  "requirements", "qualifications", "responsible", "work", "works", "working", "closely", "partner",
  "collaborate", "support", "drive", "own", "build", "design", "develop", "learn", "help",
  "assist", "assists", "assisting", "participate", "participates", "participating", "coordinate",
  "coordinates", "coordinating", "prepare", "preparing", "analyze", "analyzing", "conduct", "conducting",
  "create", "creating", "supporting",
]);

const TITLE_MARKER_LOOKAHEAD_SRC = "(?:(?:19|20)\\d{2}\\s*届(?:\\s*(?:暑期|寒假|日常)?\\s*(?:实习生?|实习|校招)?)?|(?:19|20)\\d{2}\\s+(?:(?:Summer|Winter|Fall|Spring)\\s+)?(?:Intern(?:ship)?|Assistant)|(?:暑期|寒假|日常)?实习(?:生)?|校招|助理|Intern(?:ship)?(?![A-Za-z])|Assistant(?![A-Za-z]))";

/** 去掉「岗位/角色, 标记」之间的逗号，交给统一尾部标记解析。 */
function normalizeCommaTitleMarkers(text: string): string {
  return String(text ?? "").replace(new RegExp(`([\\u4e00-\\u9fffA-Za-z0-9）)])\\s*[,，]\\s*(?=${TITLE_MARKER_LOOKAHEAD_SRC})`, "gi"), "$1 ");
}

/** 英文 intern-first 标题（Intern, Product Management / 2027 Summer Intern - Product Manager）统一重排为职能在前。 */
function normalizeInternFirstTitles(text: string): string {
  return String(text ?? "").split(/\r?\n/).map((line) => {
    const m = line.match(/^(\s*)((?:(?:19|20)\d{2}\s+)?(?:(?:Summer|Winter|Fall|Spring)\s+)?(?:(?:19|20)\d{2}\s+)?Intern(?:ship)?)(?:\s*[,，\-—–/|:]\s*|\s+)([A-Za-z].*)$/i);
    if (!m) return line;
    const [, lead, markerRaw, restRaw] = m;
    const parts = restRaw.split(/\s*[,，]\s*/).map((part) => part.trim()).filter(Boolean);
    if (!parts.length) return line;
    const cleanToken = (rawToken: string) => rawToken.replace(/^[（(“"'\-，,]+|[）)”"'\-，,]+$/g, "");
    const parseRoleWords = (part: string): string[] => {
      const tokens: string[] = [];
      for (const rawToken of part.split(/\s+/).filter(Boolean)) {
        if (tokens.length >= 4) break;
        const token = cleanToken(rawToken);
        if (!token || !/^[A-Za-z][A-Za-z0-9/+#.&'\-]*$/.test(token)) break;
        const lower = token.toLowerCase();
        if (INTERN_FIRST_EXTRA_STOPWORDS.has(lower) || isCityTokenText(token) || isCitySuffixToken(token)) break;
        tokens.push(token);
      }
      return tokens;
    };
    const roleTokens = parseRoleWords(parts[0]);
    if (!roleTokens.length) return line;
    const role = roleTokens.join(" ");
    if (PROSE_START_RE.test(role)) return line;
    const qualifiers: string[] = [];
    for (const part of parts.slice(1, 3)) {
      const rawWords = part.split(/\s+/).filter(Boolean).map(cleanToken).filter(Boolean);
      if (!rawWords.length || rawWords.length > 3) break;
      const words: string[] = [];
      let invalid = false;
      for (const token of rawWords) {
        const lower = token.toLowerCase();
        if (isCityTokenText(token) || isCitySuffixToken(token)) { invalid = true; break; }
        if (!/^[A-Za-z0-9/+#.&'\-]+$/.test(token) || INTERN_FIRST_EXTRA_STOPWORDS.has(lower)) { invalid = true; break; }
        words.push(token);
      }
      if (invalid) break;
      qualifiers.push(words.join(" "));
    }
    const marker = markerRaw.replace(/\s+/g, " ").trim();
    const qualifierText = qualifiers.map((q) => ` (${q})`).join("");
    return `${lead}${role}${qualifierText} ${marker}`;
  }).join("\n");
}

const MULTI_PART_HOST_SUFFIXES = new Set([
  "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "com.hk", "com.tw",
  "com.au", "com.sg", "com.my", "co.uk", "co.jp", "co.kr", "co.in",
]);
const GENERIC_HOST_CORES = new Set([
  "feishu", "larksuite", "greenhouse", "lever", "ashbyhq", "myworkdayjobs", "workday", "mokahr", "zhiye",
  "example", "invalid", "com", "cn", "net", "org", "gov", "edu", "co", "io", "ai", "app", "hk", "jp", "uk", "de", "sg",
]);

function isKnownCityText(raw: string): boolean {
  const value = String(raw ?? "").trim();
  if (!value) return false;
  if (isCityTokenText(value) || isCitySuffixToken(value)) return true;
  const chineseCities = KNOWN_CITIES.filter((city) => /^[\u4e00-\u9fff]{2,4}$/.test(city)).join("|");
  return new RegExp(`^(?:${chineseCities})(?:市)?(?:[\\u4e00-\\u9fff]{1,4}(?:新区|区|县))?$`, "u").test(value);
}

function isLikelyCompanyBracket(rawInner: string): boolean {
  const value = rawInner.trim();
  if (value.length < 2 || STRUCTURAL_BRACKET_RE.test(value) || /^状态[:：]/.test(value)) return false;
  if (/^\d+\s*[-~至到]\s*\d+\s*人?$/.test(value) || /^\d+\s*人(?:以上|以下|左右)?$/.test(value)) return false;
  if (KNOWN_COMPANY_NAMES.some((name) => name.toLowerCase() === value.toLowerCase())) return true;
  if (/^(?:岗位|职位|工作|公司|企业|薪资|薪酬|工资|福利|待遇|学历|经验|地点|要求|职责|状态|联系|简历|投递|上班|招聘人数|招聘岗位|招聘单位|用人单位|所属公司|职位诱惑|岗位亮点|五险一金|岗位类别|公司简介|团队介绍|加分项|备注|地址|电话|邮箱)/.test(value)) return false;
  if (/^(?:19|20)\d{2}/.test(value)) return false;
  if (/(?:暑期|暑期实习|秋招|春招|提前批|校招|社招|实习|招聘|急招|内推)/.test(value)) return false;
  if (isKnownCityText(value)) return false;
  const chineseCities = KNOWN_CITIES.filter((city) => /^[\u4e00-\u9fff]{2,4}$/.test(city)).join("|");
  if (new RegExp(`^(?:${chineseCities})(?:市)?(?:[\\u4e00-\\u9fff]{1,4}(?:新区|区|县))?$`, "u").test(value)) return false;
  if (/^(?:社招|校招|春招|秋招|实习|实习生|暑期|暑期实习|日常|日常实习|全职|兼职|急招|急聘|内推|招聘|热招|诚聘|面议|远程|应届|应届生|留用|转正|双休|高薪)/.test(value)) return false;
  if (/^(?:产品|技术|市场|设计|后端|前端|运营|销售|算法|数据|测试|研发|工程|职能|业务|产品类|技术类|设计类|市场类)(?:方向|类)?$/u.test(value)) return false;
  if (/^(?:六险一金|五险一金|带薪年假|带薪休假|弹性工作|年终奖|绩效奖金|节日福利|餐补|交通补贴|定期体检|团建|扁平管理|周末双休|坐标|地点|base)/i.test(value)) return false;
  if (/^(?:我们|你|您|团队|岗位|职位|任职|工作|福利|薪资|待遇|亮点|收获|期待|要求|条件|职责|描述|介绍|氛围|文化|优势|保障|发展|成长|关于|加入|为什么|面试|流程|地点|地址|时间|人数|学历|经验|技能|加分|备注|机会|环境|其他|补充|说明|提示|须知)/.test(value)) return false;
  if (/(?:希望你|你将获得|你将|将获得|我们提供|团队氛围|任职条件|岗位亮点|职位亮点|工作环境|薪资福利|福利待遇|我们期待|加入我们|关于我们|为什么加入|面试流程|招聘流程|投递方式|工作内容)/.test(value)) return false;
  if (/(?:可转正|转正|长期有效|有效|急招|直招|包吃|包住|补贴|双休|周末|五险一金|base)/i.test(value)) return false;
  if (/(?:精选岗位|热门职位|热门岗位|热门推荐|相关推荐|推荐岗位|相似岗位|招聘岗位|职位|岗位)/.test(value)) return false;
  if (KNOWN_CITIES.some((city) => value.startsWith(city)) && value.length <= 8) return false;
  if (/[\/／]/.test(value)) return false;
  if (/^[A-Za-z]+\s*[\u4e00-\u9fff]/.test(value)) return false;
  if (looksLikeRoleToken(value)) return false;
  if (classifyRoleFamily(value) !== "unknown") return false;
  return true;
}

export function detectCompanySmart(text: string, url: string): string {
  const rawText = String(text ?? "");
  if (url) {
    try {
      const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
      const feishuMatch = host.match(/^([a-z0-9-]+)\.jobs\.feishu\.cn$/i);
      if (feishuMatch) {
        const tenant = feishuMatch[1].toLowerCase();
        if (tenant === "jobs" || tenant === "www") {
          // 继续走后续公司名推断，避免把门户子域当成公司名。
        } else return FEISHU_TENANT_MAP[tenant] ?? tenant.toUpperCase();
      }
      const atsSub = host.match(/^([a-z0-9-]+)\.(?:mokahr\.com|zhiye\.com)$/i);
      if (atsSub) {
        const tenant = atsSub[1].toLowerCase();
        if (tenant !== "app" && tenant !== "www" && tenant !== "campus" && tenant !== "jobs") {
          return FEISHU_TENANT_MAP[tenant] ?? tenant.toUpperCase();
        }
      }
      for (const [re, name] of KNOWN_COMPANY_HOSTS) {
        const source = re.source.replace(/^\\b/, "");
        if (new RegExp(`(?:^|\\.)(?:${source})$`, re.flags).test(host)) return name;
      }
      const isAggregator = [...AGGREGATOR_HOSTS].some((agg) => host === agg || host.endsWith(`.${agg}`));
      if (!isAggregator) {
        const parts = host.split(".");
        if (parts.length >= 2) {
          let coreIndex = parts.length - 2;
          if (parts.length >= 3 && MULTI_PART_HOST_SUFFIXES.has(parts.slice(-2).join("."))) {
            coreIndex = parts.length - 3;
          }
          const core = parts[coreIndex] ?? "";
          if (core && !GENERIC_HOST_CORES.has(core)) return core.toUpperCase();
        }
      }
    } catch { /* ignore */ }
  }
  // 公司名只认首行开头或明确标签；正文里的「熟悉 OpenAI / 服务字节跳动客户」不能覆盖招聘主体。
  const bracketStripped = rawText.replace(/【[^】]*】/g, " ").trim();
  const firstLine = bracketStripped.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
  const lowerFirst = firstLine.toLowerCase();
  for (const name of KNOWN_COMPANY_NAMES) {
    if (lowerFirst.startsWith(name.toLowerCase())) return name;
  }
  const firstLineToken = firstLine.split(/\s+/)[0] ?? "";
  const firstLineHasLegalSuffix = /(?:有限公司|有限责任公司|股份有限公司|集团|公司|研究院|研究所|工作室)$/.test(firstLineToken);
  if (!firstLineHasLegalSuffix) {
    const cityPrefix = CITY_DETECTION_CANDIDATES.find((city) => {
      if (!/^[\u4e00-\u9fff]/.test(city) || !lowerFirst.startsWith(city.toLowerCase())) return false;
      const rest = lowerFirst.slice(city.length).replace(/^市/, "");
      return KNOWN_COMPANY_NAMES.some((name) => rest.startsWith(name.toLowerCase()));
    });
    if (cityPrefix) {
      const rest = lowerFirst.slice(cityPrefix.length).replace(/^市/, "");
      const knownName = KNOWN_COMPANY_NAMES.find((name) => rest.startsWith(name.toLowerCase()));
      if (knownName) return knownName;
    }
  }
  const labeled = rawText.match(/(?:^|[\s\n\r，,；;。|])(?:(?:招聘公司|招聘企业|公司|企业|招聘单位|用人单位|所属公司|雇主|Employer)(?:名称)?|company(?:\s+name)?)\s*[:：]\s*([^\n，,；;。|]{2,24})/i);
  if (labeled) {
    const labeledRaw = labeled[1].trim();
    const fieldCut = labeledRaw.search(/\s+(?=(?:工作地点|地点|城市|薪资|薪酬|岗位|职位|职责|任职|要求|学历|经验|地址|电话|邮箱|招聘|公司|企业|福利|待遇)[:：]?)/);
    let candidateRaw = fieldCut > 0 ? labeledRaw.slice(0, fieldCut) : labeledRaw;
    const tokens = candidateRaw.split(/\s+/).filter(Boolean);
    const roleCut = tokens.findIndex((tok, idx) => idx > 0 && (looksLikeRoleToken(tok) || PROSE_START_RE.test(tok)));
    if (roleCut > 0) candidateRaw = tokens.slice(0, roleCut).join(" ");
    const name = candidateRaw.trim().replace(/^[【\[]+|[】\]]+$/g, "").trim();
    if (name && !/^(?:介绍|简介|规模|福利|地址|官网)/.test(name)
      && !/^\d/.test(name)
      && !/(?:\d+\s*(?:家|人|年|元)|经验|要求|负责|熟悉|优先|以上|以下)/.test(name)) return name;
  }
  for (const m of rawText.matchAll(/【([^【】]{2,18})】/g)) {
    const rawInner = m[1].trim();
    if (isLikelyCompanyBracket(rawInner)) return rawInner;
  }
  const cleaned = rawText.replace(/https?:\/\/\S+/g, " ").replace(/【[^】]*】/g, " ").trim();
  const leadingCity = CITY_DETECTION_CANDIDATES.find((city) => (
    cleaned.toLowerCase().startsWith(city.toLowerCase()) && /^[\s,，、\/·]/.test(cleaned.slice(city.length))
  ));
  const companySource = leadingCity ? cleaned.slice(leadingCity.length).replace(/^[\s,，、\/·]+/, "") : cleaned;
  if (!companySource) return "待确认公司";
  const titleProbeSource = normalizeInternFirstTitles(companySource);
  const titleProbe = detectTitleSmart(titleProbeSource, "");
  if (titleProbe && titleProbe !== "校招 / 实习目标岗位") {
    const firstWord = titleProbeSource.split(/\s+/)[0] ?? "";
    const companyClueText = titleProbeSource.slice(0, 240);
    const hasCompanyMarker = /(?:有限公司|有限责任公司|股份有限公司|集团|科技|公司|企业|工作室|研究所|银行|大学|医院|招聘单位|用人单位|雇主)/.test(companyClueText)
      || /(?:^|[\s(（])[\u4e00-\u9fff]{2,12}(?:科技|公司|集团|工作室|实验室|研究院)$/m.test(companyClueText)
      || /(?:^|\s)(?:inc|ltd|llc|corp|corporation|company|studio|labs?)\.?(?=\s|$)/i.test(companyClueText)
      || /(?:有限公司|有限责任公司|股份有限公司|集团|公司|inc\.?|ltd\.?|llc\.?|corp\.?|corporation|company|studio|labs?)$/i.test(firstWord)
      || /\b(?:at|@)\s+[A-Za-z]/.test(titleProbeSource.slice(0, 80));
    const startsWithTitle = titleProbeSource.toLowerCase().startsWith(titleProbe.toLowerCase())
      || companySource.toLowerCase().startsWith(titleProbe.toLowerCase());
    if (startsWithTitle && !hasCompanyMarker) return "待确认公司";
  }
  const firstToken = companySource.split(/[\s\-·|/：:，,。；;\n、]+/).find((s) => {
    const legalCompanyName = /(?:有限公司|有限责任公司|股份有限公司|集团|公司|研究院|研究所|工作室)$/.test(s)
      && !/^(?:有限|有限责任|股份有限)?公司$/.test(s)
      && s.length >= 4 && s.length <= 24
      && !looksLikeRoleToken(s)
      && !PROSE_START_RE.test(s)
      && !/^\d/.test(s);
    if (legalCompanyName) return true;
    return (
    s.length >= 2 && s.length <= 14
    && !looksLikeRoleToken(s)
    && !isKnownCityText(s)
    && !NON_CITY_PLACES.has(s)
    && !/(?:区|县|镇|街道|新区|开发区)$/u.test(s)
    && !/^(?:招聘公司|招聘企业)$/.test(s)
    && !ROLE_CN_PART_RE.test(s)
    && !/(?:实习生|实习|工程师|产品经理|开发|研发|岗|招聘|北京|上海|深圳|杭州|广州|成都|AI|LLM|AIGC|Agent|Intern|Engineer|Developer|Manager|PM)$/i.test(s)
    && (!/[（(]/.test(s) || /(?:有限公司|有限责任公司|股份有限公司|集团|公司)$/.test(s))
    && !PROSE_START_RE.test(s)
    && !/(?:经验|优先|负责|参与|要求|熟悉|掌握|福利|薪资|任职|职责|餐饮|服务|部署|开发|研发|模型|系统|平台|技术|项目|业务|产品|测试|运营|数据)/.test(s)
    && !/^(?:岗位名称|职位名称|工作名称|公司名称|公司简介|团队介绍|工作地点|岗位职责|职位描述|岗位要求|任职要求|学历要求|经验要求|薪资|薪酬|工资|福利|待遇|地点|职责|要求|状态|公司福利|团队福利|岗位亮点|团队氛围|招聘岗位|招聘单位|用人单位|所属公司|职位诱惑|五险一金)/.test(s)
    && !/^(?:公司|企业|招聘岗位|招聘单位|用人单位|所属公司)$/.test(s)
    && !/^(?:regional|global|senior|junior|lead|principal|staff|chief|head|director|manager|vp|svp|evp|cto|ceo|cfo|coo|vice|president|product|marketing|sales|engineering|software|data|business|project|program|assistant|administrative|administrator|associate|executive|office|founder['’]?s?|apac|emea|us|uk|eu|na|latam|anz|apj|mea|asean|international|greater|china|chinese|india|japan|korea|europe|americas|deputy|managing|information|officer|design|technology|technical|support|customer|success|content|creative|growth|brand|communications|strategy|strategic|digital)$/i.test(s)
    && !/^(?:we|our|you|your|the|a|an|about|join|hiring|looking|for|role|position|at|in|on|with|is|are|to|as|and|or|of|company|name|job|now|seeking|wanted|need|needs|apply|applicants?|candidates?|team|description|responsibilities|requirements|qualifications|location|salary|benefits)$/i.test(s)
    && !/^(?:go|java|python|sql|react|vue|c\+\+|cpp|js|ts|ai|llm|aigc|agent|prd|api|anthropic|openai|claude|gpt|gemini|aws|gcp|azure|docker|k8s|kubernetes|linux|mysql|redis|rust|typescript|javascript|node|next|mongodb|spark|hadoop|pytorch|tensorflow|figma|excel|word|office|bachelor|master|doctor|phd|degree|required|preferred|gpa|major|university|college|语言|框架|工具|技术|能力|相关|经验|要求|本科|硕士|博士|大专|专科|应届|在校)/i.test(s)
    && !/(?:成立于|位于|是一家|主营|旗下|专注|致力|提供|服务|分析|撰写|负责|熟悉|掌握|优先|及以上)/.test(s)
    && !/^\d+(?:\.\d+)?\s*(?:[kKwW万]|人|名|位|元|年|届|天|个|月|次|分|%|岁)?$/.test(s)
    && !/^\d+(?:\.\d+)?\s*(?:人|名|位|元|年|届|天|个|月|次|分|%|岁)/.test(s)
    && !/^\d{4}(?:届|年)?/.test(s)
    );
  });
  return firstToken || "待确认公司";
}

const EN_TITLE_STOPWORDS = new Set([
  "we", "our", "you", "your", "are", "is", "am", "looking", "for", "a", "an", "the", "to", "join", "about",
  "role", "as", "at", "in", "on", "with", "hiring", "hire", "seeking", "need", "needs", "now", "team", "us",
  "will", "be", "responsible", "job", "position", "title", "and", "or", "of",
]);
function stripRecruitLead(value: string): string {
  return value.replace(/^(?:(?:我们|本公司|公司|团队|这里)\s*(?:正在|现|火热|诚|急)?\s*(?:招聘|诚聘|急聘|招募|寻找|求|需要)\s*[:：]?\s*|(?:正在|现|火热|诚|急)\s*(?:招聘|诚聘|急聘|招募|寻找)\s*[:：]?\s*|(?:诚聘|急聘|招募|招聘)\s*[:：]?\s*)/u, "").trim();
}

export function detectTitleSmart(text: string, company: string): string {
  const rawInput = normalizeCommaTitleMarkers(String(text ?? ""));
  const raw = rawInput
    .replace(/(Chief\s+of\s+Staff|Founder['’]?s?\s+Office)\s*[,，\-—–/]?\s*[（(]\s*(Intern(?:ship)?|实习生?|实习)\s*[）)]/gi, "$1 $2")
    .replace(/(Chief\s+of\s+Staff|Founder['’]?s?\s+Office)\s*[,，\-—–/]\s*(Intern(?:ship)?|实习生?|实习)/gi, "$1 $2")
    // 「Director, Marketing」「VP, Engineering」「Director - Marketing」的函数限定要并回同一标题。
    .replace(/\b((?:Senior\s+)?(?:VP|SVP|EVP|Director|Head|President|CTO|CEO|CFO|COO|CIO))\s*[,，\-—–]\s*([A-Za-z][A-Za-z/&.-]*(?:\s+[A-Za-z][A-Za-z/&.-]*){0,2})\b/gi, "$1 $2");
  const trimTitle = (value: string) => value.trim().replace(/\s+/g, " ").replace(/^[\s\-—–/|·,，:：]+|[\s\-—–/|·,，:：]+$/g, "").trim().slice(0, 64).trim();
  const cohortRe = /^(?:(?:19|20)\d{2}(?:届|年)?(?:实习|校招|应届)?|实习|实习生|校招|应届|社招|暑期实习|暑期|日常实习|日常|全职|兼职)$/;
  const cnRole = /((?:(?:资深|高级|首席)\s*)?(?:(?<![A-Za-z])(?:AIGC|AI|LLM|Agent)(?![A-Za-z])|大模型|后端|前端|全栈|服务端|客户端|算法|数据|产品|研发|测试|运维|安全|商业化|运营|市场|销售|设计|项目|游戏|视觉|交互|服务)[\u4e00-\u9fffA-Za-z0-9/+\- ]{0,18}?(?:实习生|实习|工程师|开发(?!实习|工程师|生|岗)|研发(?!实习|工程师|生|岗)|产品经理|产品助理|管培生|培训生|储备干部|专家|总监|经理|助理|专员|设计师|架构师|分析师|顾问|代表|负责人|厨师长|厨师|服务员))(?![A-Za-z\u4e00-\u9fff])/i;
  const enRole = /((?:[A-Za-z][A-Za-z0-9/+#.&-]*\s+){0,4}(?:Intern(?:ship)?|Trainee|Engineer|Developer|Manager|Designer|Director|Analyst|Architect|Scientist|Specialist|Associate|Assistant|Executive|Consultant|Builder|Creator|Recruiter|Coordinator|Hacker|Head|Chief|VP|CTO|CEO|President|Founder|Partner|Officer))\b/i;
  const enExecRole = /\b((?:(?:Senior|Staff|Principal|Deputy|Associate|Assistant|Global|Regional|Group|Division|Department|Managing|General|APAC|EMEA|US|UK|EU|NA|LATAM|ANZ|APJ|MEA|ASEAN|International|Greater\s+China|China|North\s+America|South\s+East\s+Asia|SEA|Japan|Korea|India|Europe|Americas)\s+)*(?:(?:Vice\s+)?President|CTO|CEO|CFO|COO|CPO|CIO|SVP|EVP|VP|Chief\s+of\s+Staff|Chief\s+[A-Za-z][A-Za-z/&.-]*(?:\s+[A-Za-z][A-Za-z/&.-]*){0,3}|Head|Director|Founder)(?:\s+(?:of\s+)?[A-Za-z][A-Za-z/&.-]*(?:\s+[A-Za-z][A-Za-z/&.-]*){0,3})?(?:\s*[-—–,，]?\s*(?:Intern(?:ship)?|实习生?|实习))?)(?![A-Za-z])/i;
  const isCityToken = isCityTokenText;
  const isCityList = (part: string): boolean => {
    const segs = part.split(/[\/、,，]/).map((p) => p.trim()).filter(Boolean);
    return segs.length > 0 && segs.every((seg) => isCitySuffixToken(seg));
  };
  const trimCityCohortSuffix = (value: string): string => {
    const withoutDashCity = value.trim().replace(/\s*[-—–|]\s*([^\s]+)\s*$/, (all, token: string) =>
      isCityToken(token) ? "" : all);
    const parts = withoutDashCity.split(/\s+/).filter(Boolean);
    if (!parts.length) return "";
    if (/^(?:19|20)\d{2}/.test(parts[0]) || cohortRe.test(parts[0])) return "";
    const cut = parts.findIndex((part, index) => index > 0 && (
      /^(?:19|20)\d{2}/.test(part)
      || cohortRe.test(part)
      || isCityList(part)
      || isCityToken(part)
    ));
    return cut > 0 ? parts.slice(0, cut).join(" ") : withoutDashCity.trim();
  };
  const trimTitleBase = (value: string): string => {
    let out = String(value ?? "").trim();
    const leadingCity = CITY_DETECTION_CANDIDATES.find((city) => {
      if (!city || out.length <= city.length) return false;
      if (out.slice(0, city.length).toLowerCase() !== city.toLowerCase()) return false;
      const rest = out.slice(city.length);
      if (/^[\u4e00-\u9fff]/.test(city)) return /^[\u4e00-\u9fff]/.test(rest);
      return /^[\s,，、/\-·]/.test(rest);
    });
    if (leadingCity) {
      const rest = out.slice(leadingCity.length).replace(/^[\s,，、/\-·]+/, "").trim();
      if (rest && (looksLikeRoleToken(rest) || /[\u4e00-\u9fff]/.test(rest) || /\b(?:intern|engineer|developer|manager|designer|director|analyst|architect|scientist|specialist|associate|assistant|executive|consultant|coordinator|hacker|officer|recruiter|builder|creator|head|chief|vp|cto|ceo|president|founder|partner)\b/i.test(rest))) {
        out = rest;
      }
    }
    const words = out.split(/\s+/).filter(Boolean);
    const cityCut = words.findIndex((word, index) => index > 0 && (isCityList(word) || isCityToken(word) || isCitySuffixToken(word)));
    if (cityCut > 0) out = words.slice(0, cityCut).join(" ");
    out = out.replace(/\s*[（(]\s*([^（）()]{1,24})\s*[）)]\s*$/, (all, inner: string) => {
      const text = String(inner).trim();
      return isCityList(text) || isCitySuffixToken(text) ? "" : all;
    });
    for (let i = 0; i < 3; i += 1) {
      const m = out.match(/^(.*?)(?:\s*[-—–|]\s*|\s+)([^\s\-—–|]+)$/);
      if (!m || !m[1].trim()) break;
      const tail = m[2].replace(/^[（(]|[）)]$/g, "");
      if (isCitySuffixToken(tail) || isCityList(tail)) {
        out = m[1].trim();
        continue;
      }
      break;
    }
    return out.trim().replace(/^[\s\-—–/|·,，:：]+|[\s\-—–/|·,，:：]+$/g, "").trim();
  };
  const stripListNumber = (value: string): string => value.replace(/^\s*(?:\d+[.、)）]|[①-⑩]|[-*•])\s*/, "").trim();

  const bracketTitle = [...raw.matchAll(/【([^【】]{2,18})】/g)]
    .map((m) => normalizeInternFirstTitles(normalizeCommaTitleMarkers(m[1].trim())).trim())
    .find((value) => value
      && !STRUCTURAL_BRACKET_RE.test(value)
      && !cohortRe.test(value)
      && !/^(?:19|20)\d{2}/.test(value)
      && (looksLikeRoleToken(value) || cnRole.test(value) || enRole.test(value)));
  if (bracketTitle) return trimTitle(bracketTitle);

  const clean = raw.replace(/https?:\/\/\S+/g, " ").replace(/【[^】]*】/g, " ").trim();
  const withoutCompany = company && company !== "待确认公司"
    ? clean.replace(new RegExp(escapeRegExp(company), "gi"), " ").trim()
    : clean;

  const labeled = clean.match(/(?:(?:岗位|职位)(?:名称)?|招聘岗位|工作名称)\s*[:：]\s*([^\n；;。|]{2,60})/);
  if (labeled) {
    const rawLabeled = normalizeInternFirstTitles(normalizeCommaTitleMarkers(labeled[1].trim())).trim();
    const fieldCut = rawLabeled.search(/(?:\s+|[，,])(?=(?:工作地点|地点|城市|薪资|薪酬|岗位|职位|职责|任职|要求|学历|经验|公司|企业|招聘单位|用人单位|招聘岗位|福利|待遇)[:：]?)/);
    const candidate = trimTitle(trimTitleBase(fieldCut > 0 ? rawLabeled.slice(0, fieldCut) : rawLabeled));
    if (candidate && candidate.length >= 2 && !PROSE_START_RE.test(candidate) && !cohortRe.test(candidate)
      && !/^(?:19|20)\d{2}/.test(candidate) && !/(?:职责|描述|负责|参与|薪资|地点|福利|要求|招聘单位|公司)/.test(candidate)) {
      return candidate;
    }
  }

  const trimEnTitle = (value: string): string => {
    const words = value.trim().split(/\s+/).filter(Boolean);
    while (words.length > 1 && EN_TITLE_STOPWORDS.has(words[0].toLowerCase()) && !/^(?:US|UK|EU|NA|APAC|EMEA|ANZ|APJ|MEA|ASEAN)$/i.test(words[0])) words.shift();
    return words.join(" ");
  };
  const appendTitleTail = (base: string, segment: string, endIndex: number): string => {
    const cleanBase = trimTitleBase(base);
    if (!cleanBase) return "";
    let rest = segment.slice(endIndex);
    let suffix = "";
    let droppedCity = false;
    let appended = false;
    const enMarkerRe = /^(?:['’]s\s+)?(?:(?:Office|20\d{2}|Summer|Winter|Fall|Spring)\s+)*(?:Intern(?:ship)?(?![A-Za-z])|Assistant(?![A-Za-z]))/i;
    const cnMarkerRe = /^(?:Office\s+)?(?:20\d{2}\s*届?\s*(?:(?:暑期|寒假|日常)\s*)?(?:实习生?|实习|校招)?|(?:暑期|寒假|日常)实习|实习生?|实习|校招|助理实习生?|助理)(?=$|[\s,，。；;）)\-—–/|（(])/;
    const appendMarkerChunk = (rawChunk: string, sep: string) => {
      const chunk = !appended && droppedCity && !/[\s\-—–/|]/.test(sep)
        ? ` ${rawChunk.trimStart()}`
        : rawChunk;
      suffix += chunk;
      appended = true;
      droppedCity = false;
    };
    for (let step = 0; step < 8 && rest.length > 0; step += 1) {
      const sepMatch = rest.match(/^(\s*(?:[-—–/|]\s*)?)/);
      const sep = sepMatch?.[1] ?? "";
      const body = rest.slice(sep.length);
      if (!body) break;
      const paren = body.match(/^([（(]\s*[^（）()]{1,24}?\s*[）)])/);
      if (paren) {
        const inner = paren[1].replace(/^[（(]|[）)]$/g, "").trim();
        const cityParen = isCityList(inner) || isCitySuffixToken(inner);
        if (cityParen) {
          rest = rest.slice(sep.length + paren[1].length);
          droppedCity = true;
          continue;
        }
        // 括号里的方向/届别/实习等限定应保留（如「AI产品经理（AI方向）2027届实习」「Marketing Director助理（北京）」先剔除城市）。
        appendMarkerChunk(rest.slice(0, sep.length + paren[1].length), sep);
        rest = rest.slice(sep.length + paren[1].length);
        continue;
      }
      const enMarker = body.match(enMarkerRe);
      if (enMarker) {
        appendMarkerChunk(rest.slice(0, sep.length + enMarker[0].length), sep);
        rest = rest.slice(sep.length + enMarker[0].length);
        continue;
      }
      const cnMarker = body.match(cnMarkerRe);
      if (cnMarker) {
        appendMarkerChunk(rest.slice(0, sep.length + cnMarker[0].length), sep);
        rest = rest.slice(sep.length + cnMarker[0].length);
        continue;
      }
      const tokenMatch = body.match(/^([^\s,，。；;|（(]+)/);
      const token = tokenMatch?.[1] ?? "";
      if (token && (isCityToken(token) || isCitySuffixToken(token) || isCityList(token))) {
        rest = rest.slice(sep.length + token.length);
        droppedCity = true;
        break;
      }
      break;
    }
    return `${cleanBase}${suffix}`;
  };
  for (const sourceRaw of [withoutCompany, clean]) {
    const source = normalizeInternFirstTitles(sourceRaw);
    const segments = source.split(/[\n。；;，,|·]+/).map((s) => s.trim()).filter(Boolean);
    for (const rawSegment of segments) {
      const segment = stripRecruitLead(stripListNumber(rawSegment).replace(/^(?:岗位名称|职位名称|招聘岗位|工作名称)\s*[:：]\s*/, ""));
      if (!segment || PROSE_START_RE.test(segment)) continue;
      if (/Founder['’]?s?\s+Office/i.test(segment)) {
        const founderOffice = segment.match(/Founder['’]?s?\s+Office(?:[\s,，\-—–/（(]*(?:Summer|Winter|Fall|Spring|Program|Associate|Intern(?:ship)?|实习生?|实习|20\d{2}\s*届?(?:\s*暑期|\s*寒假|\s*日常)?(?:\s*实习生?|\s*实习)?|暑期实习|寒假实习|日常实习|届(?:实习生?|实习)?))*[）)]*/i);
        if (founderOffice) return trimTitle(founderOffice[0].trim());
      }
      if (/Chief\s+of\s+Staff/i.test(segment)) {
        const chiefOffice = segment.match(/Chief\s+of\s+Staff(?:[\s,，\-—–/（(]*(?:Summer|Winter|Fall|Spring|Program|Associate|Intern(?:ship)?|实习生?|实习|20\d{2}\s*届?(?:\s*暑期|\s*寒假|\s*日常)?(?:\s*实习生?|\s*实习)?|暑期实习|寒假实习|日常实习|届(?:实习生?|实习)?))*[）)]*/i);
        if (chiefOffice) return trimTitle(chiefOffice[0].trim());
      }
      const candidates: Array<{ index: number; text: string }> = [];
      const addEn = (match: RegExpMatchArray | null, trimStop = true) => {
        if (!match) return;
        const end = (match.index ?? 0) + match[0].length;
        let text = appendTitleTail(match[1], segment, end);
        if (trimStop) text = trimEnTitle(text);
        if (text && !PROSE_START_RE.test(text)) candidates.push({ index: match.index ?? 0, text });
      };
      const en = segment.match(enRole);
      const enExec = segment.match(enExecRole);
      const assistantPhrase = segment.match(/(?:^|\s)((?:(?:CEO|CFO|COO|CIO|CTO|VP|SVP|EVP|总监|总裁|合伙人|Director|Manager|Head|首席(?:[A-Za-z\u4e00-\u9fff]{1,8})?)(?:['’]s)?\s*的?\s*(?:(?:Executive\s+)?(?:助理实习生?|助理|assistant)|(?:办公室|办)\s*(?:助理|实习生|assistant)?)))/i);
      const enAssistant = segment.match(/(?:^|\s)((?:Assistant\s+to\s+(?:the\s+)?(?:[A-Za-z]+\s+){0,2}(?:CEO|CTO|CFO|COO|CIO|VP|President|Director|Manager|Head)(?:\s+of\s+[A-Za-z][A-Za-z/&.-]*(?:\s+[A-Za-z][A-Za-z/&.-]*){0,3})?|(?:(?:Senior|Executive|Personal|Administrative|Office)\s+){1,2}Assistant(?:\s+to\s+(?:the\s+)?(?:[A-Za-z]+\s+){0,2}(?:CEO|CTO|CFO|COO|CIO|VP|President|Director|Manager|Head))?))/i);
      if (assistantPhrase) candidates.push({ index: assistantPhrase.index ?? 0, text: assistantPhrase[1] });
      if (enAssistant) candidates.push({ index: enAssistant.index ?? 0, text: enAssistant[1] });
      addEn(en);
      addEn(enExec);
      const cnSimpleToken = segment.split(/\s+/).find((token) => (
        /[\u4e00-\u9fff]/.test(token)
        && token.length >= 2 && token.length <= 32
        && !/[（(]/.test(token)
        && !cohortRe.test(token) && !/^(?:19|20)\d{2}/.test(token)
        && looksLikeRoleToken(token) && !PROSE_START_RE.test(token)
      ));
      const cn = segment.match(cnRole);
      if (cn) {
        const end = (cn.index ?? 0) + cn[0].length;
        const base = trimTitleBase(cn[1]);
        const text = appendTitleTail(base, segment, end);
        if (text.length >= 2 && !cohortRe.test(text)) candidates.push({ index: cn.index ?? 0, text });
      }
      if (cnSimpleToken) {
        const index = segment.indexOf(cnSimpleToken);
        const base = trimTitleBase(cnSimpleToken);
        const text = appendTitleTail(base, segment, index + cnSimpleToken.length);
        if (text.length >= 2) candidates.push({ index, text });
      }
      if (candidates.length) {
        candidates.sort((a, b) => a.index - b.index || b.text.length - a.text.length);
        return trimTitle(candidates[0].text);
      }
      for (const token of segment.split(/\s+/).filter(Boolean)) {
        if (token.length <= 32 && !cohortRe.test(token) && !/^(?:19|20)\d{2}/.test(token)
          && !EN_TITLE_STOPWORDS.has(token.toLowerCase())
          && looksLikeRoleToken(token) && !PROSE_START_RE.test(token)) return trimTitle(trimTitleBase(token));
      }
      if (segment.length <= 32 && !cohortRe.test(segment) && looksLikeRoleToken(segment)) return trimTitle(trimTitleBase(segment));
    }
  }
  const fallbackSegments = withoutCompany.split(/[\n。；;，,|·]+/)
    .map((s) => stripRecruitLead(trimCityCohortSuffix(stripListNumber(s).replace(/^(?:岗位名称|职位名称|招聘岗位|工作名称)\s*[:：]\s*/, ""))))
    .filter((s) => s.length >= 3 && !PROSE_START_RE.test(s) && !cohortRe.test(s) && !/^(?:19|20)\d{2}/.test(s)
      && !/[Rr]eports?\s+to\b|[Rr]eporting\s+to\b/.test(s)
      && !/^(?:本科|硕士|博士|大专|专科|学历|经验|要求|负责|参与|熟悉|掌握)/.test(s));
  const roleSegment = fallbackSegments.find((s) => looksLikeRoleToken(s)
    || s.split(/\s+/).some((token) => !EN_TITLE_STOPWORDS.has(token.toLowerCase()) && looksLikeRoleToken(token) && !cohortRe.test(token)));
  return roleSegment ? trimTitle(roleSegment) : "校招 / 实习目标岗位";
}

const TRACKING_PARAM_RE = /^(?:utm_|ref$|from$|share_id$|source$|spm$|channel$|fbclid$|gclid$|lid$|securityid$|ka$|sessionid$)/i;

export function canonicalJobUrlKey(url: unknown): string {
  const raw = String(url ?? "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    const kept = [...parsed.searchParams.entries()]
      .filter(([k]) => !TRACKING_PARAM_RE.test(k))
      .sort(([a], [b]) => a.localeCompare(b));
    parsed.search = "";
    for (const [k, v] of kept) parsed.searchParams.append(k, v);
    return jobUrlKey(parsed.toString()) || parsed.toString().toLowerCase().replace(/\/+$/, "");
  } catch {
    return jobUrlKey(raw);
  }
}

export interface JobSignatureInput {
  company?: unknown;
  title?: unknown;
  city?: unknown;
  recruit_batch?: unknown;
  posting?: unknown;
}

const PLACEHOLDER_COMPANY_RE = /^(?:待确认公司|待确认|未知公司|未知|未填公司|未填|待定|某公司)$/;

export function normalizedJobSignature(job: JobSignatureInput | Record<string, unknown>): string {
  const rec = job as JobSignatureInput;
  const clean = (v: unknown) =>
    String(v ?? "").toLowerCase().replace(/[\s\-_/·・.,，。()（）【】\[\]]+/g, "");
  const rawCompany = String(rec.company ?? "").trim();
  const c = PLACEHOLDER_COMPANY_RE.test(rawCompany) ? "" : clean(rawCompany);
  const t = clean(rec.title);
  const city = normalizeCity(rec.city).toLowerCase();
  const postingBatch = rec.posting && typeof rec.posting === "object" && !Array.isArray(rec.posting)
    ? (rec.posting as Record<string, unknown>).recruit_batch
    : "";
  const batch = clean(rec.recruit_batch ?? postingBatch);
  return c && t ? `${c}::${t}::${city}::${batch}` : "";
}

// ---------------------------------------------------------------------------
// 4. Negation-Aware Exclusions & Chinese Recruitment Hard Parsers (C08)
// ---------------------------------------------------------------------------

function clausePrefixBefore(text: string, index: number): string {
  const head = text.slice(0, index);
  const cut = Math.max(
    head.lastIndexOf("\n"), head.lastIndexOf("。"), head.lastIndexOf("；"), head.lastIndexOf(";"),
    head.lastIndexOf("，"), head.lastIndexOf(","), head.lastIndexOf("！"), head.lastIndexOf("!"),
  );
  return head.slice(cut + 1).slice(-24);
}

export function matchesExcludedTermNonNegated(text: string, term: string): boolean {
  const raw = String(text ?? "").toLowerCase();
  const target = String(term ?? "").trim().toLowerCase();
  if (!target) return false;
  const isAscii = /^[a-z0-9+#._-]+$/i.test(target);
  const pat = isAscii
    ? `(?<![a-z0-9])${escapeRegExp(target)}(?![a-z0-9-])`
    : escapeRegExp(target);
  const re = new RegExp(pat, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const before = clausePrefixBefore(raw, m.index);
    // 否定必须贴着被排除词（或隔着「任何/劳务」等有限修饰），不能因为前 24 字里出现别的「不」就吞掉真命中。
    const negated = /(?:(?:非|无需|不需要|不是|不做|不含|不属于|不接受|不接收|不招|不限制|不考虑|不投递|不找|不碰|不看|不要|不拒绝|不排斥|不排除|不抵触|禁止|严禁|谢绝|拒绝|杜绝|没有|无|不(?:是|做|含|属于|接受|收|招|限|算|要|想|去|投|看|碰|会|需|得|打算|准备|计划|考虑|从事|提供|包括|包含|涉及|面向|针对|为|有)?)|(?<![a-z])(?:not|without|no|non[-\s]?))\s*(?:(?:任何|所有|一切|纯|再|any|劳务|驻场|派遣|外包|的)\s*)*$/i.test(before);
    if (negated) continue;
    return true;
  }
  return false;
}

export function extractExcludedTerms(memories: readonly StoredRecord[], rules?: TriageScreeningRules): string[] {
  const out: string[] = [];
  const cleanTerm = (raw: string): string => {
    let term = raw.trim().toLowerCase();
    term = term.replace(/^(?:所有|任何|一切|纯|那些|这种|这类|那种|该类)/, "");
    term = term.replace(/(?:相关)?(?:类)?(?:岗位|职位|工作|公司|行业|方向|业务|领域)?$/, "").replace(/[的地得]$/, "");
    term = term.replace(/类$/, "");
    term = term.replace(/^(?:所有|任何|一切|纯|那些|这种|这类|那种|该类)/, "");
    return term.trim();
  };
  for (const m of memories) {
    if (m.confirmed === false || m.kind !== "preference") continue;
    const text = `${String(m.title ?? "")} ${String(m.body ?? "")}`;
    const trigger = "(?<!不)(?:不要投递|不投递|不考虑|不想去|不倾向|不接受|不投|不去|不找|不碰|不看|不要|避免|拒绝|排除)";
    const cleanCapture = (raw: string): string => cleanTerm(raw.replace(/^(?:去|再)?(?:投递|投|考虑|选择|接受|找|碰|看|要|做|进|入)/, ""));
    for (const match of text.matchAll(new RegExp(`${trigger}\\s*([^\\s，,。；;！!？?]+)`, "g"))) {
      const pieces = match[1].split(/(?:和|与|及|、|\/|或者?)/).map(cleanCapture).filter((term) => term.length >= 2);
      for (const term of pieces) out.push(term);
    }
  }
  if (Array.isArray(rules?.excluded_terms)) {
    for (const t of rules.excluded_terms) {
      const clean = String(t ?? "").trim().toLowerCase();
      if (clean.length >= 2) out.push(clean);
    }
  }
  return [...new Set(out)];
}

export interface ParsedSalary {
  currency: "CNY" | "USD" | "HKD" | "GBP" | "EUR" | "OTHER" | "UNKNOWN";
  unit: "monthly" | "annual" | "daily" | "unknown";
  minMonthly: number | null;
  maxMonthly: number | null;
  minDaily: number | null;
  maxDaily: number | null;
  monthsPerYear: number;
  bonusNote: string | null;
  ambiguous: boolean;
  raw: string;
}

const SALARY_LABEL_LINE_RE = /(?:薪资|月薪|日薪|年薪|薪酬|工资|底薪|待遇|税前|税后|报酬|实习补贴|薪资待遇|salary|compensation|\bpay\b)/i;
const STRONG_SALARY_LABEL_RE = /(?:薪资|月薪|日薪|年薪|薪酬|工资|底薪|待遇|税前|税后|实习补贴|薪资福利|薪资待遇|福利待遇|薪酬待遇|工资待遇|月薪待遇|薪酬福利|工资福利|薪资范围|salary|compensation|\bpay\b)/i;
const ALLOWANCE_ONLY_LINE_RE = /(?:餐补|交通补|通讯补|话补|房补|员工福利|福利待遇|五险一金|六险一金)/;
const WELFARE_HEADING_RE = /^(?:(?:薪资|薪酬|工资)(?:福利|待遇)|福利待遇|员工福利|福利)\s*[:：]?/;
const WELFARE_ALLOWANCE_CONTENT_RE = /(?:住房补贴|住宿补贴|租房补贴|餐补|餐费补贴|交通补贴|交通补助|通讯补贴|通讯补助|话费补贴|话费补助|话补|房补|车补|五险一金|六险一金|年终奖|年度奖金|绩效奖金|季度奖金|全勤奖|期权|股权|福利|补贴|补助)/;
const ALLOWANCE_START_RE = /^(?:住房补贴|住宿补贴|租房补贴|餐补|餐费补贴|交通补贴|交通补助|通讯补贴|通讯补助|话费补贴|话费补助|话补|房补|车补|全勤奖|全勤补贴|季度奖金|年度奖金|年终奖|绩效奖金|期权|股权|福利|补贴|补助|六险一金|五险一金|带薪年假)/;
const EXPLICIT_SALARY_WORD_RE = /(?:月薪|日薪|年薪|薪资|工资|薪酬|基本工资|固定工资|底薪|税前|税后|面议|negotiable|salary|compensation)/i;

const SALARY_NUM_SRC = "\\d[\\d,.]*(?:\\s*[-~至到]\\s*\\d[\\d,.]*)?\\s*(?:(?:[kKwW万]|千)\\s*元?|元)\\s*(?:\\/\\s*(?:月|年|天|日))?";
const ALLOWANCE_NOUN_SRC = "(?:住房补贴|住宿补贴|租房补贴|餐补|餐费补贴|交通补贴|交通补助|通讯补贴|通讯补助|话费补贴|话费补助|话补|房补|车补|全勤奖|全勤补贴|团建经费|团建|经费|带薪年假|(?<!实习)补贴|(?<!实习)补助)";
const BONUS_NOUN_SRC = "(?:季度奖金?|年度奖金|绩效(?:(?:工资|薪资|薪酬)|奖金?|考核)?|项目奖金|奖金池|年终奖|期权(?:价值|估值)?|股权(?:价值)?|股票|融资|估值|奖金|提成|调薪|佣金|分红)";
const PERK_NOUN_SRC = "(?:年度体检|体检|年度旅游|旅游|节日礼金|礼金|节日福利|生日福利|过节费|安家费|结婚礼金|生育礼金|慰问金|加班费|培训基金|基金)";
const INSURANCE_NOUN_SRC = "(?:六险一金|五险一金)";
const BASE_SALARY_CHAIN_RE = /(?:底薪|基本工资|固定工资|基础工资|月薪|工资|薪酬)(?:\s*(?:加上|以及|提成|佣金|[+＋加和及与]|各类|各种|福利|绩效|全勤|岗位|岗级|交通|餐饮|住房|租房|通讯|话费|餐补|补贴|补助|奖金))*\s*$/;

/** 只精准抹掉福利/奖金/期权短语本身（含紧邻金额），不吞掉同一句里后面的主薪资。 */
function stripSalaryNoise(text: string): string {
  const clausePrefixAt = (whole: string, offset: number) => {
    const before = whole.slice(0, offset);
    const clauseStart = Math.max(
      before.lastIndexOf("\n"), before.lastIndexOf("；"), before.lastIndexOf(";"),
      before.lastIndexOf("。"), before.lastIndexOf("，"), before.lastIndexOf(","),
    );
    return before.slice(clauseStart + 1);
  };
  let out = String(text ?? "");
  // 「提供 1500元/月租房补贴」：金额在补贴名词前面；但若补贴名词后面还跟着金额（「薪资：20000元/月 餐补 1000元/月」），前者是主薪资不能动。
  out = out.replace(new RegExp(`(?:提供\\s*)?${SALARY_NUM_SRC}\\s*${ALLOWANCE_NOUN_SRC}(?!\\s*[:：]?\\s*${SALARY_NUM_SRC})`, "g"), (match, offset, whole) => {
    if (/^\s*提供/.test(match)) return " ";
    const prefix = clausePrefixAt(whole, offset);
    if (/(?:薪资福利|薪资待遇|薪酬待遇|工资待遇|福利待遇|月薪待遇|实习补贴|薪资|月薪|年薪|日薪|工资|薪酬|底薪|基本工资|固定工资|基础工资|待遇|税前|税后)\s*[:：]?\s*(?:税前|税后)?\s*$/.test(prefix)) {
      return match.replace(new RegExp(`\\s*${ALLOWANCE_NOUN_SRC}$`), " ");
    }
    return " ";
  });
  // 「餐补 1000元/月」「租房补贴 1500元/月」：补贴名词在金额前面；但「底薪+补贴 8-12K」「底薪+各类补贴」里补贴后的数字是主薪资，要保留。
  out = out.replace(new RegExp(`(?:[+＋]\\s*)?${ALLOWANCE_NOUN_SRC}(?:\\s*(?:提供\\s*)?[:：]?\\s*${SALARY_NUM_SRC})?`, "g"), (match, offset, whole) => {
    const leadingPlus = match.match(/^[+＋]/)?.[0] ?? "";
    const prefix = clausePrefixAt(whole, offset) + leadingPlus;
    if (BASE_SALARY_CHAIN_RE.test(prefix)) {
      const amount = match.match(new RegExp(SALARY_NUM_SRC));
      return amount ? amount[0] : " ";
    }
    return " ";
  });
  out = out.replace(new RegExp(INSURANCE_NOUN_SRC, "g"), " ");
  // 奖金/期权：只有底薪+奖金 15-25K / 基本工资+绩效奖金 15000-25000元/月 这种主薪资链后才保留金额；
  // 月薪 25000元/月 年终奖 10-15K 的奖金不能覆盖主薪资。
  out = out.replace(new RegExp(`(?:[+＋]\\s*)?${BONUS_NOUN_SRC}(?:\\s*[:：]?\\s*${SALARY_NUM_SRC})?`, "g"), (match, offset, whole) => {
    const leadingPlus = match.match(/^[+＋]/)?.[0] ?? "";
    return BASE_SALARY_CHAIN_RE.test(clausePrefixAt(whole, offset) + leadingPlus) ? match : " ";
  });
  out = out.replace(new RegExp(`(?:[+＋]\\s*)?${PERK_NOUN_SRC}(?:\\s*[:：]?\\s*${SALARY_NUM_SRC})?`, "g"), " ");
  // 「实习补贴：提供 200元/天」→ 去掉标签后的“提供”，让日薪/月薪解析器直接读数字。
  out = out.replace(/((?:实习补贴|薪资|月薪|日薪|年薪|薪酬|工资|底薪|待遇)\s*[:：]\s*)提供\s*/g, "$1");
  return out.replace(/\s+/g, " ").trim();
}

function hasConcreteSalaryExpression(text: string): boolean {
  const value = text.trim();
  if (!value) return false;
  if (/面议|negotiable|competitive/i.test(value)) return true;
  if (/\d+(?:\.\d+)?\s*(?:[kKwW]|万|千)/.test(value)) return true;
  if (/有竞争力|优厚|competitive/i.test(value)) return true;
  if (/\d{4,6}\s*元?\s*[-~至到]\s*\d{4,6}\s*元?(?:\s*\/?\s*(?:月|年))?(?!\s*(?:家|名|个|条|次|位|届|岁|人|台|套|所|项|余|份|股|户|笔))/.test(value)) return true;
  if (/\d{4,6}\s*元?(?:\s*\/?\s*(?:月|年))?(?!\s*(?:[-~至到]|家|名|个|条|次|位|届|岁|人|台|套|所|项|余|份|股|户|笔))/.test(value)) return true;
  if (/\d{2,4}\s*(?:[-~至到]\s*\d{2,4})?\s*元?\s*\/\s*(?:天|日)/.test(value)) return true;
  return false;
}

export function extractLabeledSalaryText(postingSalary: unknown, jdText: string): string {
  const parts: string[] = [];
  const ps = String(postingSalary ?? "").trim();
  if (ps) parts.push(ps);
  const clauses = String(jdText ?? "").split(/[\r\n；;。]+/);
  for (const line of clauses) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (SALARY_LABEL_LINE_RE.test(trimmed)) {
      // 福利/餐补等单独一行不是主薪资（除非同行明确写了薪资/月薪等），避免覆盖 posting.salary。
      const welfareHeading = trimmed.match(WELFARE_HEADING_RE);
      if (welfareHeading) {
        const rest = trimmed.slice(welfareHeading[0].length).trim();
        const explicitSalary = EXPLICIT_SALARY_WORD_RE.test(rest) || /^\s*(?:税前|税后)?\s*\d/.test(rest);
        const restWithoutAllowance = stripSalaryNoise(rest).trim();
        if (!explicitSalary && !hasConcreteSalaryExpression(restWithoutAllowance)) continue;
      } else if (ALLOWANCE_ONLY_LINE_RE.test(trimmed) && !STRONG_SALARY_LABEL_RE.test(trimmed)) {
        continue;
      }
      parts.push(stripSalaryNoise(trimmed));
    }
  }
  return parts.join("\n");
}

export function parseSalaryMonthlyRange(text: string): ParsedSalary {
  const raw = stripSalaryNoise(String(text ?? "")
    .replace(/(\d),(?=\d{3}(?:\D|$))/g, "$1")
    .replace(/[—–−－～]/g, "-")
    .replace(/(\d+(?:\.\d+)?)\s*([kK])\s*\/\s*(?:月|年)\s*[-~至到]\s*(\d+(?:\.\d+)?)\s*([kK])\s*\/\s*(月|年)/g, "$1$2-$3$4/$5")
    .replace(/(\d{4,6})\s*元?\s*\/\s*(月|年)\s*[-~至到]\s*(\d{4,6})\s*元?(?:\s*\/\s*(?:月|年))?/g, "$1-$3元/$2"))
    .trim();
  const base: ParsedSalary = {

    currency: "UNKNOWN", unit: "unknown", minMonthly: null, maxMonthly: null,
    minDaily: null, maxDaily: null, monthsPerYear: 12, bonusNote: null, ambiguous: false, raw: "",
  };
  if (!raw) return base;
  if (/面议|negotiable|competitive|有竞争力|优厚/i.test(raw)) {
    return { ...base, ambiguous: true, raw: "面议" };
  }

  if (/(?:港元|港币|HKD|HK\$)/i.test(raw)) {
    return { ...base, currency: "HKD", unit: /\/\s*年|annual|year/i.test(raw) ? "annual" : "unknown", ambiguous: true, raw: raw.slice(0, 48) };
  }
  if (/(?:欧元|EUR|€)/i.test(raw)) {
    return { ...base, currency: "EUR", unit: /\/\s*年|annual|year/i.test(raw) ? "annual" : "unknown", ambiguous: true, raw: raw.slice(0, 48) };
  }
  if (/(?:英镑|GBP|£)/i.test(raw)) {
    return { ...base, currency: "GBP", unit: /\/\s*年|annual|year/i.test(raw) ? "annual" : "unknown", ambiguous: true, raw: raw.slice(0, 48) };
  }
  if (/(?:万美元|美元|USD|\$(?!HK))/i.test(raw)) {
    return { ...base, currency: "USD", unit: /\/\s*年|annual|year|\d+k/i.test(raw) ? "annual" : "unknown", ambiguous: true, raw: raw.slice(0, 48) };
  }

  const multMatch = raw.match(/[·・\s*x×]?\s*(1[2-9]|2[0-4])\s*薪/i);
  const monthsPerYear = multMatch ? Number(multMatch[1]) : 12;
  const bonusNote = multMatch && monthsPerYear > 12 ? `${monthsPerYear}薪` : null;

  const hasLowerBoundQualifier = (index: number | undefined, length: number): boolean => {
    if (index === undefined) return false;
    const before = raw.slice(0, index);
    const after = raw.slice(index + length);
    return /^\s*(?:\/\s*(?:月|年))?\s*(?:起|起步|起薪|以上|及以上|\+)/.test(after)
      || /(?:不低于|至少|最低|不少于|起薪|>=|≥|>|＞)\s*[:：]?\s*$/.test(before);
  };

  const annualLabel = /(?:年薪|年包|annual|per\s+year)/i.test(raw);

  const kRange = raw.match(/(\d+(?:\.\d+)?)\s*[kK]\s*元?\s*[-~至到]\s*(\d+(?:\.\d+)?)\s*[kK]\s*元?\s*(?:\/\s*(月|年))?/);
  const kMatch = kRange ?? raw.match(/(\d+(?:\.\d+)?)\s*(?:[-~至到]\s*(\d+(?:\.\d+)?))?\s*[kK]\s*元?\s*(?:\/\s*(月|年))?/);
  if (kMatch) {
    const lo = Math.round(Number(kMatch[1]) * 1000);
    const hi = Math.round((kMatch[2] ? Number(kMatch[2]) : Number(kMatch[1])) * 1000);
    const isAnnual = kMatch[3] === "年" || (!kMatch[3] && annualLabel);
    const divisor = isAnnual ? 12 : 1;
    const lowerBoundOnly = !kMatch[2] && hasLowerBoundQualifier(kMatch.index, kMatch[0].length);
    const beforeK = raw.slice(0, kMatch.index ?? 0);
    const afterK = raw.slice((kMatch.index ?? 0) + kMatch[0].length);
    const kDaily = kMatch[3] !== "年" && kMatch[3] !== "月"
      && (/(?:日薪|日结|每天|按天)\s*[:：]?\s*$/.test(beforeK) || /^\s*元?\s*\/\s*(?:天|日)/.test(afterK));
    if (kDaily) {
      return {
        ...base, currency: "CNY", unit: "daily", minDaily: lo, maxDaily: lowerBoundOnly ? null : hi,
        ambiguous: false, raw: multMatch ? `${kMatch[0]}·${monthsPerYear}薪` : kMatch[0],
      };
    }
    return {
      ...base, currency: "CNY", unit: isAnnual ? "annual" : "monthly",
      minMonthly: Math.round(lo / divisor), maxMonthly: lowerBoundOnly ? null : Math.round(hi / divisor),
      monthsPerYear, bonusNote, ambiguous: false, raw: multMatch ? `${kMatch[0]}·${monthsPerYear}薪` : kMatch[0],
    };
  }

  const wanRange = raw.match(/(\d+(?:\.\d+)?)\s*(?:万|[wW])\s*元?\s*[-~至到]\s*(\d+(?:\.\d+)?)\s*(?:万|[wW])\s*元?\s*(?:\/\s*(月|年))?/);
  const wanMatch = wanRange ?? raw.match(/(\d+(?:\.\d+)?)\s*(?:[-~至到]\s*(\d+(?:\.\d+)?))?\s*(?:万|[wW])\s*元?\s*(?:\/\s*(月|年))?/);
  if (wanMatch) {
    const lo = Number(wanMatch[1]) * 10000;
    const hi = (wanMatch[2] ? Number(wanMatch[2]) : Number(wanMatch[1])) * 10000;
    const explicitMonthly = /(?:月薪|每月|月度)/.test(raw) && !annualLabel;
    const isAnnual = wanMatch[3] === "年" || (!wanMatch[3] && !explicitMonthly && (annualLabel || lo >= 100000));
    const divisor = isAnnual ? 12 : 1;
    const lowerBoundOnly = !wanMatch[2] && hasLowerBoundQualifier(wanMatch.index, wanMatch[0].length);
    return {
      ...base, currency: "CNY", unit: isAnnual ? "annual" : "monthly",
      minMonthly: Math.round(lo / divisor), maxMonthly: lowerBoundOnly ? null : Math.round(hi / divisor),
      monthsPerYear, bonusNote, ambiguous: false, raw: wanMatch[0],
    };
  }

  const rmbMatch = raw.match(/(\d{4,6})\s*元?\s*(?:[-~至到]\s*(\d{4,6})\s*元?)?\s*元(?:\s*\/\s*(月|年))?(?!\s*\/?\s*(?:天|日))/);
  if (rmbMatch) {
    const lo = Number(rmbMatch[1]);
    const hi = rmbMatch[2] ? Number(rmbMatch[2]) : lo;
    const isAnnual = rmbMatch[3] === "年" || (!rmbMatch[3] && annualLabel);
    const divisor = isAnnual ? 12 : 1;
    const lowerBoundOnly = !rmbMatch[2] && hasLowerBoundQualifier(rmbMatch.index, rmbMatch[0].length);
    return {
      ...base, currency: "CNY", unit: isAnnual ? "annual" : "monthly",
      minMonthly: Math.round(lo / divisor), maxMonthly: lowerBoundOnly ? null : Math.round(hi / divisor),
      monthsPerYear, bonusNote, ambiguous: false, raw: rmbMatch[0],
    };
  }

  const bareRange = raw.match(/(?<![\d.])(\d{4,6})\s*[-~至到]\s*(\d{4,6})(?![\d.])(?!\s*(?:人|元|万|天|年|%|k|w|月|薪|家|名|个|条|次|位|届|岁|台|套|所|项|余|份|股|户|笔))(?!\s*\/\s*(?:天|日))\s*(?:\/\s*(月|年))?/i);
  if (bareRange) {
    const lo = Number(bareRange[1]);
    const hi = Number(bareRange[2]);
    const isAnnual = bareRange[3] === "年" || (!bareRange[3] && annualLabel);
    const divisor = isAnnual ? 12 : 1;
    const looksLikeYearRange = lo >= 1990 && lo <= 2035 && hi >= 1990 && hi <= 2035;
    if (!looksLikeYearRange && lo >= 1000 && hi >= lo && hi <= 200_000) {
      return {
        ...base, currency: "CNY", unit: isAnnual ? "annual" : "monthly",
        minMonthly: Math.round(lo / divisor), maxMonthly: Math.round(hi / divisor),
        monthsPerYear, bonusNote, ambiguous: false, raw: bareRange[0],
      };
    }
  }

  const labeledSingle = raw.match(/(?:月薪|薪资|工资|薪酬|税前|税后|salary|pay)\s*[:：]?\s*(?<![\d.])(\d{4,6})(?![\d.])(?!\s*(?:元\s*)?\/\s*(?:天|日))/i);
  if (labeledSingle) {
    const value = Number(labeledSingle[1]);
    const afterSingle = raw.slice((labeledSingle.index ?? 0) + labeledSingle[0].length);
    const isAnnual = annualLabel || /^\s*元?\s*\/\s*年/.test(afterSingle);
    const divisor = isAnnual ? 12 : 1;
    const lowerBoundOnly = hasLowerBoundQualifier(labeledSingle.index, labeledSingle[0].length);
    return {
      ...base, currency: "CNY", unit: isAnnual ? "annual" : "monthly",
      minMonthly: Math.round(value / divisor), maxMonthly: lowerBoundOnly ? null : Math.round(value / divisor),
      monthsPerYear, bonusNote, ambiguous: false, raw: labeledSingle[0],
    };
  }

  const dailyMatch = raw.match(/(?:日薪|实习补贴|补贴)?[:：\s]*(?<![\d.])(\d{1,6})(?!\d)(?:\s*[-~至到]\s*(?<![\d.])(\d{1,6})(?!\d))?\s*元?\s*\/\s*(?:天|日)/i)
    ?? raw.match(/日薪[:：\s]*(?<![\d.])(\d{1,6})(?!\d)(?:\s*[-~至到]\s*(?<![\d.])(\d{1,6})(?!\d))?/);
  if (dailyMatch) {
    const lo = Number(dailyMatch[1]);
    const hi = dailyMatch[2] ? Number(dailyMatch[2]) : lo;
    const lowerBoundOnly = !dailyMatch[2] && hasLowerBoundQualifier(dailyMatch.index, dailyMatch[0].length);
    return {
      ...base, currency: "CNY", unit: "daily", minDaily: lo, maxDaily: lowerBoundOnly ? null : hi,
      ambiguous: false, raw: dailyMatch[0].trim(),
    };
  }

  return base;
}

export interface ParsedSchedule {
  status: "double_rest" | "single_rest" | "alternate_rest" | "shift_uncertain" | "unknown";
  evidence: string | null;
  conflict?: boolean;
}

export function parseWorkSchedule(text: string): ParsedSchedule {
  const prepared = String(text ?? "")
    .replace(/单休?\s*[/、]\s*双休/g, "单双休")
    // 「双休（不保证）」「双休（偶尔大小周）」「双休但不保证」「双休，无法保证」都不是双休承诺，先整段剔掉再分句。
    .replace(/(?<!单)(?:周末)?双休\s*[（(][^（）()]*(?:不(?:一定|保证|承诺|固定|确保|保障|支持)|无法|不能|偶尔|有时|轮换|大小周|单休)[^（）()]*[）)]/g, " ")
    .replace(/(?<!单)(?:周末)?双休\s*[（(][^（）()]*(轮班|排班|倒班|轮休)[^（）()]*[）)]/g, "$1")
    .replace(/(?<!单)(?:周末)?双休\s*(?:(?:[，,]\s*(?:(?:但|但是|不过|却)\s*)?|\s*(?:但|但是|不过|却)\s*)?)(?:无法|不能|不)\s*(?:一定|保证|承诺|固定|确保|保障|支持|能|会)?\s*(?:(?:每?周|周末)?\s*双休)?\s*(?=$|[，,。；;!！\n])/g, " ")
    .replace(/(?:没办法|没法|无法)\s*(?:保证|确保|承诺)?\s*(?:周末)?双休/g, " ");
  const clauses = prepared.split(/[，,；;。!！\n]+/).map((c) => c.trim()).filter(Boolean);
  let singleEvidence: string | null = null;
  let altEvidence: string | null = null;
  let doubleEvidence: string | null = null;
  let shiftEvidence: string | null = null;

  for (const rawClause of clauses) {
    const withoutParen = rawClause.replace(/[（(][^（）()]*[）)]/g, " ");
    const outerHasSchedule = /(?:单休|双休|大小周|单双休|做六休一|做五休二|月休|轮班|倒班|排班|轮休|五天工作制|5\.5\s*天)/.test(withoutParen);
    const clauseBase = outerHasSchedule ? withoutParen : rawClause;
    const clause = clauseBase
      .replace(/7\s*[x×*]\s*24\s*小时(?:系统|监控|告警|服务|值守|响应|保障|运维|线上)?/gi, " ")
      .replace(/(?:周末)?双休\s*(?:时间|也|并|都)?\s*(?:无法|不)\s*(?:一定|保证|承诺|固定|确保|保障|支持)/g, " ")
      .replace(/(?:非|无|不是|无需|不需要|不实行|拒绝|取消|告别|没有|不)(?:(?:能|会|可|要|接受|喜欢|支持|允许)|(?:保证|承诺|提供|固定|确保|保障|享受|享有|包|支持|法)|一定|每周|每星期|都|长期|再|\s)*(?:周末)?\s*(?:周末双休|双休|做五休二|月休\s*8\s*天|五天工作制|轮休|轮班|排班|倒班)/g, " ")
      .replace(/(?:非|无|不是|无需|不需要|不实行|拒绝|取消|告别|没有|不)(?:(?:能|会|可|要|接受|喜欢|支持|允许)|(?:保证|承诺|提供|固定|确保|保障|享受|享有|包|支持|法)|一定|每周|每星期|都|长期|再|\s)*(?:周末)?\s*(?:单休|大小周|单双休|做六休一|加班)/g, " ");
    const singleHit = clause.match(/(单休|做六休一|上六休一|月休\s*[2-4]\s*天|每周工作\s*6\s*天)/);
    if (singleHit && !singleEvidence) singleEvidence = singleHit[1];
    const altHit = clause.match(/(大小周|单双休|月休\s*6\s*天|5\.5\s*天)/);
    if (altHit && !altEvidence) altEvidence = altHit[1];
    const clauseNoAlt = clause.replace(/单双休/g, " ");
    const doubleHit = clauseNoAlt.match(/(周末双休|双休|做五休二|上五休二|月休\s*8\s*天|每周休\s*[2两二]\s*天|五天工作制)/);
    if (doubleHit && !doubleEvidence) doubleEvidence = doubleHit[1];
    const shiftHit = clause.match(/(7\s*[x×*]\s*24\s*(?:轮班|倒班|排班)|轮休|轮班|排班|倒班)/i);
    if (shiftHit && !shiftEvidence) shiftEvidence = shiftHit[1];
  }

  if (doubleEvidence && (singleEvidence || altEvidence)) {
    return { status: "unknown", evidence: `${doubleEvidence} / ${singleEvidence ?? altEvidence}`, conflict: true };
  }
  if (singleEvidence) return { status: "single_rest", evidence: singleEvidence };
  if (altEvidence) return { status: "alternate_rest", evidence: altEvidence };
  if (shiftEvidence) return { status: "shift_uncertain", evidence: shiftEvidence };
  if (doubleEvidence) return { status: "double_rest", evidence: doubleEvidence };
  return { status: "unknown", evidence: null };
}

const DEGREE_RANK: Record<EducationLevel, number> = { none: 0, associate: 1, bachelor: 2, master: 3, doctor: 4 };

export function parseRequiredDegree(text: string): { required: EducationLevel; preferred: EducationLevel | null } {
  // 括号里只写「优先/加分/更佳」时修饰前面的学历条件（硕士及以上（优先）→ 硕士优先），先并回同一句。
  const raw = String(text ?? "")
    .replace(/[（(]\s*(?:优先|加分|更佳|preferred|plus)\s*[）)]/gi, " 优先")
    // 无标点「本科及以上学历硕士优先」：拆成硬门槛「本科及以上」与偏好「硕士优先」。
    .replace(/(本科|大专|硕士|博士)(?:及以上|以上)(?:学历|学位)?\s*(?=(?:硕士|博士|本科|大专)(?:优先|加分|更佳))/g, "$1及以上，");
  // 中文 JD 常把补充条件放在括号里：本科及以上（硕士优先）应拆成「本科及以上」+「硕士优先」。
  const clauses = raw.split(/[，,；;。!！\n（）()]+/).map((c) => c.trim()).filter(Boolean);
  let required: EducationLevel = "none";
  let preferred: EducationLevel | null = null;
  const promoteReq = (lvl: EducationLevel) => { if (DEGREE_RANK[lvl] > DEGREE_RANK[required]) required = lvl; };
  const promotePref = (lvl: EducationLevel) => { if (!preferred || DEGREE_RANK[lvl] > DEGREE_RANK[preferred]) preferred = lvl; };

  for (const clause of clauses) {
    const teamProse = /(?:团队|成员|同事|导师|负责人|创始人|领导|老板|员工|部门|公司|核心成员|我们团队)/.test(clause)
      && /(?:来自|毕业|组成|现有|都是|多为|均有|均为|拥有|里有|设有|配备|有|占比|氛围|背景|介绍|领衔|平均|遍布)/.test(clause);
    const legacyTeamProse = /(?:(?:团队|成员).{0,12}(?:来自|毕业)|团队成员|团队均|团队都|团队全部|我们团队|核心成员|团队负责人|负责人|导师|创始人|占比|团队介绍|公司介绍)/.test(clause);
    if ((teamProse || legacyTeamProse) && !/(?:要求|需|须|应|必须)/.test(clause)) continue;
    const prefRe = /(?:优先|加分|更佳|preferred|a\s+plus)/i;
    const isPrefClause = prefRe.test(clause);
    const degreeImmediatelyPref = /(?:博士|硕士|本科|大专|bachelor|master|doctor|associate)[^，,；;。\n]{0,8}?(?:优先|加分|更佳|preferred|a\s+plus)/i.test(clause);
    const prefOnDegree = isPrefClause && (degreeImmediatelyPref || !/(?:经验|能力|技能|项目|实习|背景|成果|作品)[^，,；;。\n]{0,12}(?:优先|加分|更佳|preferred|a\s+plus)/i.test(clause));
    const isAltClause = /(?:亦可|均可|也可|皆可|可投|可放宽|放宽至|另议|^(?:含|包括|包含)|欢迎[^，,；;。\n]{0,12}(?:投递|申请|加入)|or\s+(?:equivalent|related)\s+experience)/i.test(clause);
    const compactClause = clause.toLowerCase().replace(/\./g, "")
      // MS Office / MS SQL Server / MA 等软件与工具名不是硕士（MS/MA）学历缩写。
      .replace(/\b(?:ms|ma|mba|msc|bs|ba|bsc|meng|mfa|mph)\s+(?:office|word|excel|powerpoint|sql|teams|access|project|azure|server|windows|visio|outlook)\b/g, " ");
    const withoutDoctor = compactClause.replace(/博士(?:研究生)?|\bphd\b|\bdoctor(?:ate)?\b|\bmd\b/g, " ");
    const matches: EducationLevel[] = [];
    if (/博士(?:研究生)?|\bdoctor(?:ate)?\b|\bphd\b|\bmd\b/.test(compactClause)) matches.push("doctor");
    if (/硕士(?:研究生)?|研究生(?![院])|\bmaster(?:'?s)?\b|\b(?:msc|ms|ma|mba|meng|mfa|mph)\b/.test(withoutDoctor)) matches.push("master");
    if (/本科|统招本科|学士|\bbachelor\b|\b(?:bsc|bs|ba|beng|bfa)\b/.test(compactClause)) matches.push("bachelor");
    if (/大专|专科|\bassociate\b/.test(compactClause)) matches.push("associate");
    if (!matches.length) continue;
    const clauseFloor = matches.reduce((lowest, level) => (DEGREE_RANK[level] < DEGREE_RANK[lowest] ? level : lowest), matches[0]);
    if (prefOnDegree) { promotePref(matches[0]); continue; }
    if (isPrefClause) { promoteReq(clauseFloor); continue; }
    if (isAltClause) {
      // 「特别优秀者可放宽至本科」：放宽到更低学历时降低硬门槛；「硕士亦可」高于当前门槛则不变。
      if (required !== "none" && DEGREE_RANK[clauseFloor] < DEGREE_RANK[required]) required = clauseFloor;
      continue;
    }
    // 非「优先」/非「亦可」的条件里并列多个学历（本科/硕士、Bachelor/Master）表示任一满足，取最低可接受学历。
    promoteReq(clauseFloor);
  }
  return { required, preferred };
}

export function degreeMeetsRequirement(candidate: EducationLevel | null | undefined, required: EducationLevel): boolean {
  if (!candidate || candidate === "none" || required === "none") return true;
  return DEGREE_RANK[candidate] >= DEGREE_RANK[required];
}

export function parseInternDaysPerWeek(text: string): number | null {
  const raw = String(text ?? "");
  const clauses = raw.split(/[，,；;。!！\n]+/).map((c) => c.trim()).filter(Boolean);
  const cnDay = (v: string) => ({ 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7 } as Record<string, number>)[v];
  const dayNum = (v: string | undefined) => (v ? (cnDay(v) ?? Number(v)) : null);
  const daysRe = /(?:每周|一周)\s*(?:(?:至少|最少|不少于|不低于|需要|需|要|可|能|出勤(?:天数|时间)?|到岗|工作(?:时间)?|实习|坐班|天数|时间)\s*[:：]?\s*)*([1-7一二三四五六七])(?:\s*[-~至到]\s*([1-7一二三四五六七]))?\s*天/;
  for (let index = 0; index < clauses.length; index += 1) {
    const clause = clauses[index];
    const match = clause.match(daysRe)
      ?? clause.match(/([1-7一二三四五六七])(?:\s*[-~至到]\s*([1-7一二三四五六七]))?\s*天\s*\/\s*周/);
    if (!match) continue;
    const before = clause.slice(0, match.index ?? 0).replace(/[（(][^（）()]*[）)]/g, " ");
    const after = clause.slice((match.index ?? 0) + match[0].length);
    // 「支持每周 3 天远程办公」是远程办公福利/安排；但显式「每周到岗 N 天」即使前面提远程办公仍是到岗要求。
    const explicitAttendance = /(?:到岗|出勤|坐班|工作(?:时间)?)/.test(match[0]);
    const remoteBefore = /(?:远程|居家|线上|在家)/.test(before);
    const remoteAfter = /^\s*(?:可|支持|允许|能|可以)?\s*(?:远程|居家|线上|在家)/.test(after);
    if (!explicitAttendance && (remoteAfter || remoteBefore)) continue;
    // 否定/偏好只在本句或紧邻天数短语时生效，不能因为同句「不限专业」「（5天优先）」丢掉真正要求。
    const negBefore = /(?:不要求|无需|不需要|不用|不强制|无须|不强求|不必须|非必须|不需|不必|可不|不一定|不限制|优先考虑|优先|加分|更佳|最佳|尤佳|最好能|最好)\s*[:：]?\s*$/.test(before);
    const prefAfter = /^\s*(?:(?:(?:及)?以上)?\s*[（(]\s*(?![^（）()]*\d\s*天)[^（）()]*(?:优先|加分|更佳|最佳|尤佳|为佳|非必须|不强制|可议|可协商|可谈|可面议|面议)[^（）()]*\s*(?:[）)]|$)|(?:(?:及)?以上|到岗|出勤|工作|实习|者|的|同学|\s)*\s*(?:(?:但|但是|不过|却)\s*)?(?:优先考虑|优先|加分项?|更佳|最佳|尤佳|为佳|非必须|不强制|可谈|可议|可面议|面议|最好)|(?:为佳|最佳|尤佳))/.test(after);
    const nextClausePref = Boolean(clauses[index + 1] && /^(?:优先考虑|优先|加分项?|更佳|最佳|尤佳|为佳|非必须|不强制|可谈|可议|可面议|面议|最好)/.test(clauses[index + 1]));
    const upperBound = /^\s*(?:以下|以内|之内)/.test(after);
    if (negBefore || prefAfter || nextClausePref || upperBound) continue;
    return dayNum(match[1]);
  }
  if (/(?:无需|不需要|不要求|不用|不强制|无须|不强求|不必须|非必须|不需|不必|可不|不一定)\s*(?:每周)?\s*全勤/.test(raw)) return null;
  if (/(?:可|能)?全勤\s*(?:实习|出勤|到岗|坐班)?\s*者?\s*[（(]?\s*(?:优先|加分|更佳|最佳|尤佳|非必须|不强制|不做要求)/.test(raw)) return null;
  if (/(?:优先考虑|优先)\s*(?:能|可)?\s*全勤/.test(raw)) return null;
  if (/全勤(?:实习|出勤|到岗|坐班)?\s*(?:为佳|最佳|尤佳)/.test(raw)) return null;
  if (/全勤(?:实习|出勤|到岗|坐班)?(?!奖|补贴|工资|津贴|福利|制度|奖金)/.test(raw)) return 5;
  return null;
}

export function parseCompanyMaxSize(text: string, options: { allowBare?: boolean } = {}): number | null {
  const raw = String(text ?? "");
  const allowBare = options.allowBare !== false;
  const forbiddenBefore = /(?:面向|服务|帮助|提供|针对|合作|客户|企业|团队|部门|为|子|分|母)[^，,；;。\n]{0,4}$/;
  const firstValid = (re: RegExp): RegExpExecArray | null => {
    const global = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    let m: RegExpExecArray | null;
    while ((m = global.exec(raw)) !== null) {
      if (forbiddenBefore.test(raw.slice(0, m.index))) continue;
      return m;
    }
    return null;
  };
  // 只认明确指向公司整体的标注；「团队规模 / 部门人数 / 服务 N 人客户 / 子公司规模」不是公司总规模，不能触发硬拒。
  const labeledUpper = firstValid(/(?:公司|企业|雇主)(?:规模|人数|总人数|员工人数|总员工数|员工总数|大小)\s*[:：]?\s*(\d{1,6})\s*人?\s*(?:以下|以内|及以下)/);
  if (labeledUpper) return Number(labeledUpper[1]);
  const labeled = firstValid(/(?:公司|企业|雇主)(?:规模|人数|总人数|员工人数|总员工数|员工总数|大小)\s*[:：]?\s*(\d{1,6})\s*人?\s*[-~至到]\s*(\d{1,6})\s*人/);
  if (labeled) return Number(labeled[2]);
  const labeledSingle = firstValid(/(?:公司|企业|雇主)(?:规模|人数|总人数|员工人数|总员工数|员工总数|大小)\s*[:：]?\s*(\d{1,6})\s*人\s*(?:左右|上下)?(?!\s*(?:以上|及以上|\+|起))/);
  if (labeledSingle) return Number(labeledSingle[1]);
  const less = firstValid(/(?:公司|企业)(?:规模|人数|总人数|员工人数|总员工数|员工总数|大小)?\s*[:：]?\s*(?:少于|小于|不足)\s*(\d{1,6})\s*人/);
  if (less) return Number(less[1]) - 1;
  if (!allowBare) return null;
  const bareUpper = raw.match(/^\s*(\d{1,6})\s*人\s*(?:以下|以内|及以下)\s*$/);
  if (bareUpper) return Number(bareUpper[1]);
  // 仅用于 job.posting.company_size / size 这类已经是公司规模字段的裸区间值。
  const bare = raw.match(/^\s*(\d{1,6})\s*[-~至到]\s*(\d{1,6})\s*人\s*$/);
  if (bare) {
    const lo = Number(bare[1]);
    const hi = Number(bare[2]);
    if (hi > lo && hi <= 1_000_000) return hi;
  }
  return null;
}

// 具体技能/领域信号：极短 JD 只有同时命中多个具体信号（如官方实习 JD 列出 Go/Python/AI Agent）
// 才不视为低信息；纯标题/职责复述仍按 short_jd 保留待确认。
const JD_CONCRETE_SIGNAL_RES: RegExp[] = [
  /\bgo(?:lang)?\b/i, /\bpython\b/i, /\bjava\b/i, /\btypescript\b|\bjavascript\b|\bts\b/i, /\breact\b|\bvue\b/i,
  /\bc\+\+\b|\bcpp\b|\brust\b/i, /agent|智能体/i, /llm|大模型/i, /\brag\b|检索增强/i, /\bmcp\b|tool\s*call|工具链/i,
  /高并发|分布式|微服务/i, /评测|eval|benchmark/i, /sql|mysql|postgres|redis|消息队列|kafka/i,
  /需求分析|增长|商业化|产品设计|产品规划/i, /算法|pytorch|rlhf|微调|推理优化|kv\s*cache/i,
  /数据分析|数据挖掘|数据科学/i, /prd|原型|axure/i, /后端|前端|服务端|客户端/i,
];
const URL_IN_TEXT_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/g;

export function isLowInformationJd(text: string): boolean {
  const value = String(text ?? "");
  const stripped = value.replace(URL_IN_TEXT_RE, " ");
  // 有明确的任职/岗位要求段（且后面有实际内容），不按低信息 JD 处理；只有标题没有内容仍算低信息。
  if (/(?:任职要求|任职资格|岗位要求|职位要求|招聘要求|任职条件|基本要求)\s*[:：]?\s*[^\s:：]{2,}/.test(stripped)) return false;
  const meaningful = stripped.replace(/\s+/g, "").length;
  if (meaningful >= 40) return false;
  const signals = JD_CONCRETE_SIGNAL_RES.reduce((count, re) => count + (re.test(stripped) ? 1 : 0), 0);
  return signals < 2;
}

// ---------------------------------------------------------------------------
// 5. Role-Family Head-Noun, Seniority & Unrelated Classifiers (C03, C05)
// ---------------------------------------------------------------------------

export type RoleFamily =
  | "pm"
  | "engineering"
  | "data_algo"
  | "design"
  | "operations"
  | "sales"
  | "customer_service"
  | "hospitality"
  | "labor"
  | "broad"
  | "unknown";

const UNRELATED_FAMILIES = new Set<RoleFamily>(["sales", "customer_service", "hospitality", "labor"]);

export function classifyRoleFamily(title: string): RoleFamily {
  const raw = String(title ?? "").trim();
  if (!raw) return "unknown";
  const core = raw.replace(/[（(][^（）()]*[）)]/g, " ").replace(/\s+/g, " ").trim() || raw;
  const salesHeadRe = /(?:account\s+executive|business\s+development|\bsales\b|\bbd\b|电话销售|电销|销售代表|销售专员|销售经理|销售总监|销售副总|销售副总裁|销售工程师|销售顾问|销售主管|销售助理|销售实习生|销售支持|销售文员|销售内勤|大客户销售|区域销售|渠道销售|课程顾问|房产经纪|置业顾问|商务代表|商务拓展|业务拓展|业务开发|渠道拓展|市场拓展)/i;
  const bareSalesRe = /^销售(?=$|[\s,，、/·\-—–]|(?:助理|实习生|代表|专员|经理|顾问|主管|支持|文员|内勤|管培生|培训生|储备干部))/;
  const customerServiceRe = /(?:客服|客户服务|话务员|customer\s*service|customer\s*support|travel\s+agent|insurance\s+agent|real[- ]?estate\s+agent|booking\s+agent)/i;
  const hospitalityRe = /(?:厨师长|厨师|后厨|服务员|前台接待|客房|餐饮管理|酒店管理|餐饮服务|酒店服务|民宿)/;
  const laborRe = /(?:保洁|收银|仓管|保安|司机|骑手|外卖员|主播|美容师|搬运)/;
  const stripLevelSuffix = (text: string): string => {
    let out = text.trim();
    for (let i = 0; i < 3; i += 1) {
      const next = out.replace(/(?:\s+(?:manager|specialist|director|analyst|coordinator|executive|consultant|associate|assistant|officer|head|vp|president|partner|engineer|developer|designer)|实习生|实习|校招|应届生|专员|经理|主管|总监|助理|代表|顾问|文员|内勤|岗|管培生|培训生|储备干部|负责人|leader|lead|intern)$/i, "").trim();
      if (!next || next === out) break;
      out = next;
    }
    return out;
  };
  const familyOf = (text: string): RoleFamily => {
    const headEn = text.split(/[,，—–\-|/]/)[0]?.trim() || text;
    if (/(?:产品经理|产品助理|产品实习|产品策划|product\s+manager|\bpm\b)/i.test(text.replace(NON_PRODUCT_PM_RE, " "))) return "pm";
    // CN 复合职能词以最右侧中心词为准：销售运营 / 客服运营 的 head 是「运营」，不是修饰语销售/客服。
    if (/(?:运营|增长|operations)\s*$/i.test(stripLevelSuffix(headEn))) return "operations";
    if (salesHeadRe.test(headEn) || bareSalesRe.test(headEn) || /(?:销售|销售员|销售岗|销售管培生|销售培训生)$/.test(headEn)) return "sales";
    if (/(?:工程师|架构师|developer|engineer|architect)/i.test(headEn)) return "engineering";
    if (customerServiceRe.test(headEn)) return "customer_service";
    if (hospitalityRe.test(headEn)) return "hospitality";
    if (/(?:运营|增长|operations)/i.test(headEn)) return "operations";
    if (laborRe.test(headEn)) return "labor";
    if (/(?:开发|研发|测试|运维|sre|devops)/i.test(headEn)) return "engineering";
    if (/(?:算法|机器学习|深度学习|数据分析|数据科学|data\s+scientist|data\s+analyst|ml\s+engineer)/i.test(text)) return "data_algo";
    if (/(?:设计师|交互设计|视觉设计|\bui\b|\bux\b|designer)/i.test(text)) return "design";
    if (/(?:管培|管理培训|培训生|储备干部|综合岗|专项|星火|青云|trainee|rotational)/i.test(text)) return "broad";
    return "unknown";
  };
  const primary = familyOf(core);
  if (primary !== "unknown" || core === raw) return primary;
  return familyOf(raw);
}

export function isUnrelatedRoleFamily(title: string, targetRoles: readonly string[]): boolean {
  const family = classifyRoleFamily(title);
  if (!UNRELATED_FAMILIES.has(family)) return false;
  const targetInputs = targetRoles
    .flatMap((role) => [String(role), ...String(role).split(/[\n/、,，;；|]+/)])
    .map((s) => s.trim())
    .filter(Boolean);
  if (targetInputs.some((role) => classifyRoleFamily(role) === family)) return false;
  if (family === "sales" && targetInputs.some((role) => /^(?:ae|bd|sales|account\s+executive|销售|销售代表|销售经理|商务拓展)$/i.test(role))) return false;
  if (family === "customer_service" && targetInputs.some((role) => /^(?:客服|客户服务|support|customer\s*service)$/i.test(role))) return false;
  if (family === "hospitality" && targetInputs.some((role) => /^(?:厨师|餐饮|酒店|后厨|服务员)$/i.test(role))) return false;
  if (family === "labor" && targetInputs.some((role) => /^(?:仓管|司机|主播|美容|搬运|保洁|收银)$/i.test(role))) return false;
  return true;
}

export const INTERN_OR_GRAD_RE = /实习|校招|应届|202[5-8]届|\bintern(?:ship)?\b|\bnew\s+grad\b|\bcampus\b/i;

export function isJuniorCandidateProfile(params: {
  target?: unknown;
  targetRoles?: readonly string[];
  degree?: unknown;
  stage?: unknown;
  gradYear?: unknown;
  goalTitle?: unknown;
  today?: string;
}): boolean {
  const gradRaw = String(params.gradYear ?? "");
  const gradMatch = gradRaw.match(/(?:19|20)\d{2}/);
  const gradYearNum = gradMatch ? Number(gradMatch[0]) : Number(gradRaw);
  const currentYear = Number(String(params.today ?? "").slice(0, 4)) || 2026;
  const hint = `${String(params.target ?? "")} ${String(params.degree ?? "")} ${String(params.stage ?? "")} ${String(params.goalTitle ?? "")} ${(params.targetRoles ?? []).join(" ")} ${gradRaw}`;
  return INTERN_OR_GRAD_RE.test(hint)
    || /在读/.test(String(params.degree ?? ""))
    || (Number.isFinite(gradYearNum) && gradYearNum >= currentYear - 1 && gradYearNum <= currentYear + 4);
}
export const RANK_UNCERTAIN_RE = /管培|管理培训|培训生|储备干部|综合岗|专项|星火|青云|方向待定|职级面议|level\s+tbd|open\s+level|trainee|rotational/i;
export const SENIOR_TITLE_RE = /(?:(?:资深|高级|首席)?(?:AI|产品|技术|研发|工程|架构|算法|运营|市场)?(?:总监|总裁(?!办)|合伙人)|(?<![a-z])(?:vp|svp|evp|cto|ceo|cfo|coo|cpo|cio)(?![a-z])|首席|资深专家|\b(?:staff|principal|chief|president|founder)\b(?![a-z])|principal\s+(?:engineer|pm|product)|staff\s+engineer|\bdirector\b|\bhead\b|\b(?:global|regional|group|division|department|country)\s+head\b|(?<![a-z0-9])p[89](?![a-z0-9]))/i;
export const EXECUTIVE_TITLE_RE = /(?:总监|总裁(?!办)|合伙人|首席|(?<![a-z])(?:vp|svp|evp|cto|ceo|cfo|coo|cpo|cio)(?![a-z])|\b(?:director|staff|principal|chief|president|founder)\b|\bhead\b|\b(?:global|regional|group|division|department|country)\s+head\b)/i;
const HARD_EXEC_FOR_INTERN_RE = /(?<![a-z])(?:director|vp|svp|evp|cto|ceo|cfo|coo|cpo|cio|president)(?![a-z])|\bhead\b|总监|总裁(?!办)/i;
export const PURE_NON_TECH_SALES_TITLE_RE = /(?:account\s+executive|\bsales\b|电话销售|电销|销售代表|销售专员|课程顾问|房产经纪|客服|customer\s*service|travel\s+agent|insurance\s+agent|厨师长|厨师|服务员|保洁|收银|仓管|保安|司机|骑手|外卖员|主播|美容师)/i;

const CSUITE_INTERN_RE = new RegExp(
  "(?<![A-Za-z])(?:CEO|CFO|COO|CIO|CTO|VP|SVP|EVP|总监|总裁(?!办))(?:['’]s)?(?:[\\s\\-—–/（(,，]|Office|办公室|的|暑期|寒假|日常|Summer|Winter|Fall|Spring|Program(?:me)?|20\\d{2}\\s*届?)*(?:Intern(?:ship)?(?![A-Za-z])|实习生?|实习)",
  "i",
);

function isAssistantToSenior(title: string): boolean {
  return (/(?:助理|assistant|办公室)/i.test(title) || CSUITE_INTERN_RE.test(title))
    && /(?:首席|总监|总裁|合伙人|负责人|director|vp|cto|cpo|ceo|cfo|coo|cio|svp|evp|head|principal|staff|chief|manager)/i.test(title);
}

function stripOfficeTitle(title: string): string {
  return String(title ?? "").replace(/founder['’]?s?\s+office(?:\s+(?:summer|winter|fall|spring))?/gi, " ").trim();
}

export function isExecutiveTitle(title: string): boolean {
  const value = stripOfficeTitle(title);
  if (!value || isAssistantToSenior(value)) return false;
  if (/chief\s+of\s+staff/i.test(value) && /(?:intern|实习|20\d{2}届)/i.test(String(title ?? ""))) return false;
  return EXECUTIVE_TITLE_RE.test(value);
}

export function isSeniorMismatch(title: string, jd: string, candidateIsJunior: boolean): boolean {
  if (!candidateIsJunior) return false;
  const effectiveTitle = stripOfficeTitle(title);
  const internTitle = INTERN_OR_GRAD_RE.test(effectiveTitle) || INTERN_OR_GRAD_RE.test(String(title ?? ""));
  if (!isAssistantToSenior(effectiveTitle)) {
    // 带实习/校招字样时只有明确高管头衔（Director/VP/Head/总监/总裁）才按高级岗处理；
    // 「项目负责人/总裁办/Founder's Office/Chief of Staff」等学生岗位不误杀。
    if (internTitle) {
      if (HARD_EXEC_FOR_INTERN_RE.test(effectiveTitle) && !/chief\s+of\s+staff/i.test(effectiveTitle)) return true;
    } else if (SENIOR_TITLE_RE.test(effectiveTitle)) return true;
  }

  const stripped = String(jd ?? "")
    .replace(/(?:公司|团队|部门)?成立\s*\d+\s*年以上/g, " ")
    .replace(/(?:直接|需)?汇报给?\s*(?:VP|总监|CEO|CTO|副总裁|总裁|负责人)/gi, " ")
    .replace(/report(?:ing|s)?\s+to\s+(?:the\s+)?(?:vp|director|head\s+of|cto|ceo)/gi, " ")
    // 「团队平均 5 年以上经验 / 导师均有 5 年以上经验」是团队介绍，不是对候选人的门槛；含要求字样时保留。
    .replace(/(?:团队|成员|同事|导师|负责人|创始人|领导|老板|公司|部门|大家|平均)(?![^。；;，,\n]{0,12}(?:要求|需要|需|须|应))[^。；;，,\n]{0,16}?(?:[5-9]|1\d)\s*年(?:以上|及以上)[^。；;，,\n]{0,20}?经验/g, " ");

  const yearPatterns: RegExp[] = [
    /(?:要求|需要|需|具备|至少|拥有|须有)\s*[:：]?\s*(?:具备|有|具有|拥有|至少)?\s*(?:[5-9]|1\d)\s*年(?:以上|及以上)?[^。；;，,\n]{0,24}?经验/g,
    /(?<![\d.])(?:[5-9]|1\d)\s*年(?:以上|及以上)[^。；;，,\n]{0,20}?(?:工作)?经验/g,
    /至少\s*(?:[5-9]|1\d)\s*年(?:以上|及以上)?[^。；;，,\n]{0,16}?经验/g,
    /\b(?:5|6|7|8|10|15)\+\s*years?\s+(?:of\s+)?experience\b/gi,
  ];
  const clauseBounds = (start: number, end: number) => {
    const before = stripped.slice(0, start);
    const clauseStart = Math.max(
      before.lastIndexOf("\n"), before.lastIndexOf("。"), before.lastIndexOf("；"), before.lastIndexOf(";"),
      before.lastIndexOf("，"), before.lastIndexOf(","),
    ) + 1;
    const after = stripped.slice(end);
    const candidates = ["\n", "。", "；", ";", "，", ","]
      .map((sep) => after.indexOf(sep))
      .filter((idx) => idx >= 0);
    const clauseEnd = end + (candidates.length ? Math.min(...candidates) : after.length);
    return {
      beforeInClause: stripped.slice(clauseStart, start),
      afterInClause: stripped.slice(end, clauseEnd),
    };
  };
  for (const pattern of yearPatterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(stripped)) !== null) {
      const matchEnd = match.index + match[0].length;
      const { beforeInClause, afterInClause } = clauseBounds(match.index, matchEnd);
      // 偏好措辞不是硬门槛：「有5年以上经验者优先」「5年以上工作经验（优先）」「，优先考虑」「5+ years of experience preferred/is a plus」。
      const prefTail = "(?:将|会|可|可以)?\\s*(?:优先|加分|更佳|最佳|尤佳|为佳|preferred|is\\s+preferred|preferred\\s+qualification|is\\s+a\\s+plus|a\\s+plus|nice\\s+to\\s+have|desired|is\\s+desired|bonus)";
      if (new RegExp(`^\\s*[（(]?\\s*(?:者|的|人员|候选人|同学)?\\s*${prefTail}`, "i").test(afterInClause)) continue;
      if (new RegExp(`^\\s*[,，]?\\s*(?:者|的|人员|候选人|同学)?\\s*${prefTail}`, "i").test(stripped.slice(matchEnd, matchEnd + 48))) continue;
      if (/(?:优先考虑|优先|加分项?|更佳|preferred|a\s+plus)\s*[:：]?\s*(?:有|具有|具备|拥有)?\s*$/i.test(beforeInClause)) continue;
      // 面向客户/企业提供的服务或产品受众描述不是对候选人的年限要求。
      const describesCustomer = /^\s*的?\s*(?:企业|公司|客户|用户|商家|品牌|机构|团队|开发者|管理者|从业者)/.test(afterInClause);
      const strongDescriptiveLead = /(?:面向|服务|帮助|针对|专注|主营|提供|助力|赋能)[^，,；;。\n]{0,12}$/.test(beforeInClause);
      const weiDescriptiveLead = /为[^，,；;。\n]{0,12}$/.test(beforeInClause) && /^\s*的/.test(afterInClause);
      if (describesCustomer && (strongDescriptiveLead || weiDescriptiveLead || /(?:客户|企业|用户|商家|品牌)/.test(afterInClause))) continue;
      if (strongDescriptiveLead || weiDescriptiveLead) continue;
      return true;
    }
  }
  return false;
}
