import type { CSSProperties } from "react";

/**
 * OfferU 笑弧标：字标里的「U」+ 暖金笑弧，取代原来的奶蛙头像（2026-12-03 决定弃用奶蛙）。
 * 「U」用 currentColor（默认 --ou-text-primary），深浅色自动切换；笑弧固定用 --ou-brand-smile。
 * active=true（Agent 运行中 / 加载中）时笑弧来回描一遍，可选三点气泡；其余状态静止。
 * index.html 的启动 splash 只用字标，不内联这个组件。
 */
export function OfferUMark({ size = 72, bubble = true, active = true, className = "" }: { size?: number; bubble?: boolean; active?: boolean; className?: string }) {
  return (
    <span className={`ou-mark ${active ? "is-active" : ""} ${className}`} style={{ "--ou-mark-size": `${size}px` } as CSSProperties} aria-hidden="true">
      <svg className="ou-mark__svg" viewBox="0 0 30 30" fill="none">
        <path className="ou-mark__u" d="M9.5 6.5v8.2a5.5 5.5 0 0 0 11 0V6.5" />
        <path className="ou-mark__smile" d="M8.6 24.2c3.6 2.9 9.2 2.9 12.8 0" pathLength={1} />
      </svg>
      {bubble && active && <span className="ou-mark__bubble"><i /><i /><i /></span>}
    </span>
  );
}
