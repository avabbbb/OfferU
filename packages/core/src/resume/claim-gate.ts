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

function unsupported(fragment: string, sources: string, keywords: readonly string[]): { kind: "number" | "keyword"; detail: string } | null {
  const number = checkResumeFacts(fragment, sources).block.find((item) => item.kind === "number");
  if (number) return { kind: "number", detail: number.detail };
  const keys = unsourcedKeywords(fragment, keywords, sources);
  return keys.length ? { kind: "keyword", detail: `岗位关键词在档案和原简历里找不到出处：${keys.join("、")}` } : null;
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
      const kept = pieces.filter((piece) => {
        const why = CONTENT.test(piece) ? unsupported(piece, sources, keywords) : null;
        if (!why) return true;
        result.items.push({ line: trimmed, kind: why.kind, detail: why.detail, action: "removed", text: piece.trim() });
        result.removed.push(piece.trim());
        return false;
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
