import type { ReactNode } from "react";

// 状态 / 标签胶囊：2026 暖纸手账克制色卡（--ou-tone-*）。
// 普通描述性标签（城市、方向、招聘类型等）统一收敛为素纸暖灰（gray），
// 仅在真正的状态变化（面试中/Offer/待确认/已投递）时使用克制语义色，避免彩虹杂色干扰视线。
export type Tone = "gray" | "brown" | "orange" | "yellow" | "green" | "blue" | "purple" | "pink" | "red";
export const TONES: Tone[] = ["gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"];

/** 普通元数据标签统一收敛为素纸暖灰（克制无杂色）；状态类标签请显式传 STATUS_TONE。 */
export function toneOf(_text: string): Tone {
  return "gray";
}

export function Pill({ tone, children, title, "data-testid": testId }: { tone: Tone; children: ReactNode; title?: string; "data-testid"?: string }) {
  return <span className={`ou-pill ou-tone-${tone}`} title={title} data-testid={testId}><span className="truncate">{children}</span></span>;
}
