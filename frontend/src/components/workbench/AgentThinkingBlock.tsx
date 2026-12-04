"use client";

// 思考块：模型的思考过程（reasoning.delta，只在线推送、不落盘）。
// 照 Tapnow：和工具步骤同一种灰色细行——「◌ 思考中… · 3s」「(i) 已思考 5s ›」；点开在下面露出灰色小字。
// 思考时展开并跟住最新一行；正文一开始（endedAt 有值）就自动收起，用户手动展开 / 收起后不再自动改。

import { Brain, ChevronDown } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { thinkingLabel } from "@/lib/agentStreaming";

export function AgentThinkingBlock({ text, startedAt, endedAt }: {
  text: string;
  /** 开始时间（ms）。 */
  startedAt: number;
  /** 结束时间（ms）；null = 还在思考。 */
  endedAt: number | null;
}) {
  const thinking = endedAt == null;
  const [open, setOpen] = useState(thinking);
  const userToggled = useRef(false);
  const [now, setNow] = useState(() => Date.now());
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!thinking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [thinking]);

  useEffect(() => {
    if (!thinking && !userToggled.current) setOpen(false);
  }, [thinking]);

  useLayoutEffect(() => {
    if (thinking && open && bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [text, thinking, open]);

  const label = thinkingLabel(startedAt, endedAt, now);
  return (
    <div className="agent-thinking agent-step-item" data-state={thinking ? "active" : "done"} data-testid="agent-thinking">
      <button type="button" className="agent-thinking__head agent-step" data-status={thinking ? "running" : "done"} aria-expanded={open}
        onClick={() => { userToggled.current = true; setOpen((value) => !value); }}>
        {thinking
          ? <span className="agent-step-spin" aria-hidden />
          : <Brain size={13} strokeWidth={1.5} aria-hidden className="agent-step-icon agent-thinking__icon" />}
        <span className="agent-step-text agent-thinking__label">{label}</span>
        <ChevronDown size={12} strokeWidth={1.5} aria-hidden className="agent-step-chevron" data-open={open || undefined} />
      </button>
      {open && text && (
        <div ref={bodyRef} className="agent-thinking__body custom-scrollbar" data-testid="agent-thinking-body">{text}</div>
      )}
    </div>
  );
}
