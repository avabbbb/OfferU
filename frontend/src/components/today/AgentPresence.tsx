"use client";

// Agent 在界面上的样子：仓库原有的托腮奶蛙头像 + 文字状态标签（待机 / 运行中 / 等你确认 / 完成 / 出错）。
// 头像只在「运行中」动，其余四态是同一颗静态头像。状态全部来自 useAgentStatus（真实 Run / 待确认 / 本页工作）。
import { useState, type ReactNode } from "react";
import { PanelRight } from "lucide-react";

import { NaiwaThinking } from "@/components/brand/NaiwaThinking";
import { Drawer } from "@/components/ui";
import { useAgentStatus, type AgentState, type AgentStatus } from "@/lib/agentStatus";

export function AgentHead({ state, size }: { state: AgentState; size: number }) {
  return <NaiwaThinking size={size} active={state === "running"} bubble={size >= 48} className="ou-agent-head" />;
}

export function AgentStateTag({ status }: { status: Pick<AgentStatus, "state" | "label"> }) {
  return <span className="ou-agent-tag" data-state={status.state}>{status.label}</span>;
}

/** 侧栏底部的一行：头像 · Agent · 状态，下面一句在做什么。 */
export function AgentMini() {
  const status = useAgentStatus();
  return (
    <div className="ou-agent-mini" data-testid="sidebar-agent-status">
      <AgentHead state={status.state} size={36} />
      <div className="ou-agent-mini-text">
        <div className="ou-agent-row"><b className="ou-agent-name">Agent</b><AgentStateTag status={status} /></div>
        <span className="ou-agent-line">{status.line}</span>
      </div>
    </div>
  );
}

/** 右栏顶部的 Agent 卡（独立区块：没有右栏时整块不渲染，主区照样成立）。 */
export function AgentStatusCard({ children }: { children?: ReactNode }) {
  const status = useAgentStatus();
  return (
    <section className="ou-agent-card" aria-label="Agent 状态" data-state={status.state} data-testid="agent-status-card">
      <div className="ou-agent-card-top">
        <AgentHead state={status.state} size={56} />
        <div className="ou-agent-card-text">
          <div className="ou-agent-row"><b className="ou-agent-name">Agent</b><AgentStateTag status={status} /></div>
          <p className="ou-agent-line">{status.line}</p>
        </div>
      </div>
      {children}
    </section>
  );
}

/** 窄屏（右栏放不下时）：主区顶部一条 Agent 状态条，点开是右侧抽屉，内容和宽屏右栏的 Agent 卡一样。 */
export function AgentStatusBar({ drawer }: { drawer: ReactNode }) {
  const status = useAgentStatus();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="ou-agent-bar" data-state={status.state} onClick={() => setOpen(true)} aria-haspopup="dialog" data-testid="agent-status-bar">
        <AgentHead state={status.state} size={32} />
        <span className="ou-agent-bar-text">
          <span className="ou-agent-row"><b className="ou-agent-name">Agent</b><AgentStateTag status={status} /></span>
          <span className="ou-agent-line">{status.line}</span>
        </span>
        <PanelRight size={18} strokeWidth={1.75} aria-hidden className="ou-agent-bar-open" />
      </button>
      <Drawer open={open} onOpenChange={setOpen} title="Agent">
        {drawer}
      </Drawer>
    </>
  );
}
