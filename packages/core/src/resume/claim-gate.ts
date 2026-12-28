// 简历定制的确定性事实门（不调模型，不猜改法）：起草 + 审稿之后、落库之前，对所有定制都执行，有没有用户技能都一样。
//
// 逐行看终稿里「原简历没有原样出现」的行：
//   - 拔高（主导 / 独立 / 负责 / 推动 / 精通…，或把档案写「入门 / 基础」的工具写成「熟练」）：
//     换回档案里讲同一件事的原话（≥40% 的特征词对得上）；找不到原话就删掉拔高的分句。
//   - 数字在档案和原简历里找不到（checkResumeFacts 的 number 类）：删掉所在分句。
//   - 用了岗位 JD 的关键词而档案和原简历都找不到（unsourcedKeywords）：删掉所在分句，堆关键词不进简历。
// 整行只剩空壳就删行。原样出现在 keep（原简历）里的行不动：用户自己写的不归这道门管。
// 2026-12-14 真实评测（合成人物「林测试」）：不挂技能时「提升 25%」「500+ 名、满意度 90%」落库、
// 「主导 / 独立完成 / 精通」只 warn，「Context Engineering」「工具调用」档案里没有也照写。

import { claimOverlap, levelConflicts, ungroundedClaims, unsourcedKeywords } from "../research/fact-guard";
import { checkResumeFacts } from "./verify";

export type ClaimGateItem = {
  line: string;
  kind: "number" | "keyword" | "inflation";
  detail: string;
  action: "removed" | "reverted";
  /** 删掉的分句（removed）或换回的档案原话（reverted）。 */
  text: string;
};
export type ClaimGateResult = {
  text: string;
  items: ClaimGateItem[];
  /** 被删掉的分句（兼容 skill_gate.removed 的形状）。 */
  removed: string[];
  /**
   * 换回档案原话的行。dropped：同一行里一起没了的无出处数字分句 / 岗位关键词（界面要一并列出，
   * 2026-12-14 录屏：只说改了「主导」，「知识检索命中率提升 25%」也一起没了，用户不知道）。
   */
  reverted: Array<{ from: string; to: string; detail: string; dropped: ClaimGateDrop[] }>;
};
export type ClaimGateDrop = { kind: "number" | "keyword"; text: string };

/** 岗位解析出的 JD 关键词（posting.keywords），事实门用它找「档案里没有、只是照抄 JD」的说法。 */
export function jobKeywords(job: Record<string, unknown>): string[] {
  const posting = job.posting && typeof job.posting === "object" ? job.posting as Record<string, unknown> : null;
  return Array.isArray(posting?.keywords) ? posting.keywords.map((k) => String(k ?? "").trim()).filter(Boolean) : [];
}

const LIST_PREFIX = /^(\s*(?:[-+*•·]|\d+[、.)）])\s*)/u;
const CONTENT = /[\p{L}\p{Nd}]/u;
const CLAUSE = /(?<=[，,；;。！!？?])/u;
/** 同一分句里的并列小句（「460 人、满意度 4.6/5.0」「…且…」「…并…」「…与…」）；词内的「且/并/与」不算分隔。 */
const MIXED_SPLIT = /([、]|并且|(?<![而暂况尚苟姑权过并])(?<=\S)且|(?<![合兼吞归裁一])(?<=\S)并(?!(?:[行入列购网肩排举存重称非未不无进论蒂轨案线拢驾流口力表]|发(?!布)|茂|蓄|吞|立(?!即)|包(?![括含])|联(?!系|络)))|(?<![参给赋授赠相])(?<=\S)与(?!(?:其(?!他|余|它)|会(?!议)|共(?!享|建)|众(?!多)|世(?!界)|日俱|时俱|生俱|人为善|虎|狼|闻|赛|伦|媲)))/u;
const TRAILING_CLAUSE_PUNCT = /[，,；;。！!？?]+$/u;
const MIN_KEPT_SEGMENT_CHARS = 4;
/** 单字连词可能只是词内字；只有紧邻这些分隔符的短中文段才按误拆残片处理（`、`/`并且` 是明确分隔）。 */
const AMBIGUOUS_SPLIT = new Set(["并", "与", "且"]);
const REVERT_MIN_OVERLAP = 0.4;

const norm = (text: string) => text.replace(LIST_PREFIX, "").replace(/\*\*/g, "").replace(/\s+/g, "").trim();

function inflation(fragment: string, sources: string): string {
  const terms = ungroundedClaims(fragment, sources, { resume: true }).inflated;
  const levels = levelConflicts(fragment, sources);
  return [
    terms.length ? `档案里这件事没有这个说法：${terms.join("、")}` : "",
    levels.length ? `档案写的是入门 / 基础：${levels.join("、")}` : "",
  ].filter(Boolean).join("；");
}

type Unsupported = { kind: "number" | "keyword"; detail: string };

function unsupported(fragment: string, sources: string, keywords: readonly string[]): Unsupported | null {
  const number = checkResumeFacts(fragment, sources).block.find((item) => item.kind === "number");
  if (number) return { kind: "number", detail: number.detail };
  const keys = unsourcedKeywords(fragment, keywords, sources);
  return keys.length ? { kind: "keyword", detail: `岗位关键词在档案和原简历里找不到出处：${keys.join("、")}` } : null;
}

/** 无出处的分句里混着有据和无据的小句时，只删无据的部分（保留「满意度 4.6/5.0」）。 */
function pruneMixedClause(
  piece: string,
  sources: string,
  keywords: readonly string[],
  whole: Unsupported,
  record: (why: Unsupported, text: string) => void,
): string {
  const trailing = piece.match(TRAILING_CLAUSE_PUNCT)?.[0] ?? "";
  const tokens = piece.split(MIXED_SPLIT);
  const segs: string[] = [];
  const delims: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (i % 2 === 0) segs.push(tokens[i]);
    else delims.push(tokens[i]);
  }
  if (segs.length < 2) {
    record(whole, piece.trim());
    return "";
  }
  const checked = segs.map((seg) => {
    if (!CONTENT.test(seg)) return { content: false, keep: false, why: null as Unsupported | null };
    const why = unsupported(seg, sources, keywords);
    return { content: true, keep: !why, why };
  });
  const contentIdx = checked.map((item, index) => (item.content ? index : -1)).filter((index) => index >= 0);
  if (!contentIdx.length || contentIdx.every((index) => checked[index].keep)) {
    record(whole, piece.trim());
    return "";
  }
  // 拆分只用于有把握的中文并列小句；若单字连词拆出的短中文段（如「协助」「参与兼」）像词内残片，就整体删掉，
  // 但不误伤「Go」「SQL」等合法短技术词或 `、` 列表里的短项。
  const cutFragment = segs.some((seg, index) => {
    if (!checked[index].keep) return false;
    const visible = [...seg.replace(/[\s\p{P}\p{S}]/gu, "")];
    if (visible.length >= MIN_KEPT_SEGMENT_CHARS || !/\p{Script=Han}/u.test(seg)) return false;
    const before = delims[index - 1];
    const after = delims[index];
    return (before !== undefined && AMBIGUOUS_SPLIT.has(before)) || (after !== undefined && AMBIGUOUS_SPLIT.has(after));
  });
  if (cutFragment) {
    record(whole, piece.trim());
    return "";
  }
  for (let i = 0; i < segs.length; i += 1) {
    const item = checked[i];
    if (item.content && !item.keep && item.why) record(item.why, segs[i].trim());
  }
  let out = "";
  let last = -1;
  for (let i = 0; i < segs.length; i += 1) {
    if (!checked[i].keep) continue;
    if (last >= 0) out += delims[i - 1];
    out += segs[i].trim();
    last = i;
  }
  // 末尾被删的小句可能连同分句标点（，。；）一起被删；补回标点，避免和下一分句黏在一起。
  if (out && trailing && !TRAILING_CLAUSE_PUNCT.test(out)) out += trailing;
  return out;
}

/** 档案 / 原简历里和这句讲同一件事的原话（去掉列表符号），对不上返回 null。 */
export function profileWording(claim: string, sources: string): string | null {
  let best: string | null = null;
  let score = 0;
  for (const raw of sources.split("\n")) {
    const line = raw.replace(LIST_PREFIX, "").trim();
    if ([...line].length < 6 || /^#{1,6}\s/.test(line)) continue;
    const s = claimOverlap(claim, line);
    if (s > score) { score = s; best = line; }
  }
  return score >= REVERT_MIN_OVERLAP ? best : null;
}

/** 换回原话时，原句里有、原话里没有的无出处数字分句和 JD 关键词。 */
function droppedWith(from: string, to: string, sources: string, keywords: readonly string[]): ClaimGateDrop[] {
  const out: ClaimGateDrop[] = [];
  const toFlat = norm(to);
  for (const piece of from.split(CLAUSE)) {
    if (!CONTENT.test(piece) || toFlat.includes(norm(piece).replace(/[，,；;。！!？?、]+$/u, ""))) continue;
    if (checkResumeFacts(piece, sources).block.some((item) => item.kind === "number")) {
      out.push({ kind: "number", text: piece.trim().replace(/[，,；;。！!？?、]+$/u, "") });
      continue;
    }
    for (const key of unsourcedKeywords(piece, keywords, sources)) {
      if (!unsourcedKeywords(to, [key], sources).length && !out.some((d) => d.text === key)) out.push({ kind: "keyword", text: key });
    }
  }
  return out;
}

export function gateResumeClaims(
  text: string,
  options: { sources: string; keep?: string; keywords?: readonly string[] },
): ClaimGateResult {
  const { sources } = options;
  const keywords = options.keywords ?? [];
  const result: ClaimGateResult = { text, items: [], removed: [], reverted: [] };
  if (!sources.trim()) return result;
  const keepLines = new Set((options.keep ?? "").split("\n").map((line) => line.trim()).filter(Boolean));
  const used = new Set(text.split("\n").map(norm).filter(Boolean));
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || keepLines.has(trimmed) || /^#{1,6}\s/.test(trimmed) || !CONTENT.test(trimmed)) {
      out.push(line);
      continue;
    }
    const prefix = LIST_PREFIX.exec(line)?.[1] ?? "";
    let rest = line.slice(prefix.length);

    // 1) 拔高：换回档案原话；没有原话就删拔高的分句。
    const louder = inflation(rest, sources);
    if (louder) {
      const original = profileWording(rest, sources);
      if (original && !used.has(norm(original))) {
        used.add(norm(original));
        result.items.push({ line: trimmed, kind: "inflation", detail: louder, action: "reverted", text: original });
        const dropped = droppedWith(rest, original, sources, keywords);
        for (const drop of dropped) {
          result.items.push({ line: trimmed, kind: drop.kind, detail: drop.kind === "number" ? "数字在档案和原简历里找不到出处" : `岗位关键词在档案和原简历里找不到出处：${drop.text}`, action: "removed", text: drop.text });
        }
        result.reverted.push({ from: rest.trim(), to: original, detail: louder, dropped });
        rest = original;
      } else {
        rest = rest.split(CLAUSE).filter((piece) => {
          const why = inflation(piece, sources);
          if (!why || !CONTENT.test(piece)) return true;
          result.items.push({ line: trimmed, kind: "inflation", detail: why, action: "removed", text: piece.trim() });
          result.removed.push(piece.trim());
          return false;
        }).join("");
      }
    }

    // 2) 无出处数字 / JD 关键词：删所在分句。关键词只是括号里的标签（「（Vibe Coding）」）就只删括号。
    const tagged = unsourcedKeywords(rest, keywords, sources);
    for (const key of tagged) {
      const paren = new RegExp(`\\s*[（(]\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[）)]`, "iu");
      if (!paren.test(rest)) continue;
      result.items.push({ line: trimmed, kind: "keyword", detail: `岗位关键词在档案和原简历里找不到出处：${key}`, action: "removed", text: `（${key}）` });
      result.removed.push(`（${key}）`);
      rest = rest.replace(paren, "");
    }
    if (unsupported(rest, sources, keywords)) {
      const pieces = rest.split(CLAUSE);
      const record = (why: Unsupported, text: string) => {
        result.items.push({ line: trimmed, kind: why.kind, detail: why.detail, action: "removed", text });
        result.removed.push(text);
      };
      const kept = pieces.map((piece) => {
        if (!CONTENT.test(piece)) return piece;
        const why = unsupported(piece, sources, keywords);
        if (!why) return piece;
        return pruneMixedClause(piece, sources, keywords, why, record);
      });
      rest = kept.join("");
    }
    let joined = rest.trim().replace(/[，,；;、]+$/u, "");
    if (joined && !/[。！!？?]$/u.test(joined) && /[。！!？?]$/u.test(line.trim())) joined += "。";
    if (!CONTENT.test(joined)) continue; // 整行都没出处：删掉这一行
    out.push(joined === line.slice(prefix.length).trim() ? line : prefix + joined);
  }
  result.text = result.items.length ? out.join("\n").replace(/\n{3,}/g, "\n\n") : text;
  return result;
}
