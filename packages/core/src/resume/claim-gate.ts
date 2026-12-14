// 简历定制的确定性事实门（不调模型，不猜改法）：起草 + 审稿之后、落库之前，对所有定制都执行，有没有用户技能都一样。
//
// 逐行看终稿里「原简历没有原样出现」的行：
//   - 数字在档案和原简历里找不到（checkResumeFacts 的 number 类）：删掉所在分句。
// 整行只剩空壳就删行。原样出现在 keep（原简历）里的行不动：用户自己写的不归这道门管。
// 2026-12-14 真实评测（合成人物「林测试」）：不挂技能时「提升 25%」「500+ 名、满意度 90%」落库。

import { checkResumeFacts } from "./verify";

export type ClaimGateItem = {
  line: string;
  kind: "number";
  detail: string;
  action: "removed";
  /** 删掉的分句。 */
  text: string;
};
export type ClaimGateResult = {
  text: string;
  items: ClaimGateItem[];
  /** 被删掉的分句（兼容 skill_gate.removed 的形状）。 */
  removed: string[];
  /** 拔高换回档案原话（这一步还没有，始终为空）。 */
  reverted: Array<{ from: string; to: string; detail: string }>;
};

const LIST_PREFIX = /^(\s*(?:[-+*•·]|\d+[、.)）])\s*)/u;
const CONTENT = /[\p{L}\p{Nd}]/u;
const CLAUSE = /(?<=[，,；;。！!？?])/u;

function unsupported(fragment: string, sources: string): { kind: "number"; detail: string } | null {
  const number = checkResumeFacts(fragment, sources).block.find((item) => item.kind === "number");
  return number ? { kind: "number", detail: number.detail } : null;
}

export function gateResumeClaims(
  text: string,
  options: { sources: string; keep?: string },
): ClaimGateResult {
  const { sources } = options;
  const result: ClaimGateResult = { text, items: [], removed: [], reverted: [] };
  if (!sources.trim()) return result;
  const keepLines = new Set((options.keep ?? "").split("\n").map((line) => line.trim()).filter(Boolean));
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || keepLines.has(trimmed) || /^#{1,6}\s/.test(trimmed) || !CONTENT.test(trimmed)) {
      out.push(line);
      continue;
    }
    const prefix = LIST_PREFIX.exec(line)?.[1] ?? "";
    let rest = line.slice(prefix.length);

    // 无出处数字：删所在分句。
    if (unsupported(rest, sources)) {
      const pieces = rest.split(CLAUSE);
      const kept = pieces.filter((piece) => {
        const why = CONTENT.test(piece) ? unsupported(piece, sources) : null;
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
