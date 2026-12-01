// Migrated from luyishui/OfferU @ 3a446ff, MIT. Tool reducer cases and view
// remain upstream source; the event adapter binds the existing Career Runtime.
import { useEffect, useState } from "react";
import { CheckCircle2, ChevronRight, XCircle } from "lucide-react";
import type { ToolExecutionState } from "@/lib/embeddedAgentStream";
import { formatToolStep } from "@/lib/agentToolPresentation";
import { AgentOrbIcon } from "./AgentWorkingOrb";
import { AgentToolError } from "./AgentToolErrorCard";

// 一组工具从首个开始到最后结束的秒数；运行中的工具按 now 计。
export function toolGroupSeconds(rows: ToolExecutionState[], now: number): number {
  const starts = rows
    .map((tool) => tool.startedAt)
    .filter((value): value is number => typeof value === "number");
  if (starts.length === 0) return 0;
  const ends = rows.map((tool) => tool.endedAt ?? now);
  return Math.max(0, Math.round((Math.max(...ends) - Math.min(...starts)) / 1000));
}

// Hark 式冷静执行胶囊 + 可审计展开：默认折叠为一行冷静的「工作中 · 当前步骤」，
// 不刷屏原始工具日志；点开可查看每一步依据与状态，出错时折叠态也立刻暴露错误卡。
export function toolGroupSummary(rows: ToolExecutionState[], now: number): { title: string; meta: string } {
  const current = rows.find((tool) => tool.status === "running");
  const seconds = toolGroupSeconds(rows, now);
  if (current) {
    const step = formatToolStep(current.toolName, current.args, "running", current.result);
    return { title: "工作中 · " + step.title, meta: "第 " + rows.length + " 步" + (seconds > 0 ? " · " + seconds + " 秒" : "") };
  }
  const failed = rows.filter((tool) => tool.status === "error").length;
  return {
    title: "已完成 " + rows.length + " 步 · 点击查看依据",
    meta: [seconds > 0 ? "耗时 " + seconds + " 秒" : "", failed > 0 ? failed + " 步出错" : ""].filter(Boolean).join(" · "),
  };
}

export function ToolExecutionList({ executions }: { executions: Record<string, ToolExecutionState> }) {
  const rows = Object.values(executions);
  const running = rows.some((tool) => tool.status === "running");
  const failed = rows.some((tool) => tool.status === "error");
  // Hark-style calm default: collapse noisy step logs into a single calm working/done pill;
  // clicking expands full auditable tool provenance (zero black-box trade-off).
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const open = manualOpen ?? false;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  if (rows.length === 0) return null;
  const summary = toolGroupSummary(rows, now);
  return (
    <div className="agent-tool-group" data-testid="agent-handoff-stream" data-running={running || undefined}>
      <button
        type="button"
        className="agent-tool-summary"
        aria-expanded={open}
        onClick={() => setManualOpen((prev) => !(prev ?? false))}
      >
        {running ? (
          <AgentOrbIcon state="working" />
        ) : failed ? (
          <XCircle size={12} className="shrink-0 text-[var(--primary-red)]" />
        ) : (
          <CheckCircle2 size={12} className="shrink-0 text-[var(--primary-green)]" />
        )}
        <span className="min-w-0 flex-1 truncate text-left" title={summary.title}>{summary.title}</span>
        {summary.meta && (
          <span className="shrink-0 tabular-nums text-[length:var(--agent-fs-xs)] text-[var(--foreground-muted)]">{summary.meta}</span>
        )}
        <ChevronRight
          size={12}
          className={"shrink-0 text-[var(--foreground-muted)] transition-transform duration-[var(--dur-quick)] " + (open ? "rotate-90" : "")}
        />
      </button>
      {/* 出错的工具折叠时也露出错误卡片：用户不必展开就知道哪步失败、要不要自己处理。 */}
      {rows.some((tool) => tool.status === "error") && (
        <div className="agent-tool-errors" data-testid="agent-tool-errors">
          {rows.filter((tool) => tool.status === "error").map((tool) => (
            <AgentToolError key={tool.id} result={tool.result} toolName={tool.toolName} />
          ))}
        </div>
      )}
      {open && (
        <div className="agent-tool-list" role="list" aria-label="工具调用">
          {rows.map((tool) => {
            const label = tool.status === "running" ? "运行中" : tool.status === "error" ? "出错" : "完成";
            const step = formatToolStep(tool.toolName, tool.args, tool.status, tool.result);
            return (
              <div key={tool.id} role="listitem" data-status={tool.status} className="agent-tool-row">
                {tool.status === "running" ? (
                  <AgentOrbIcon state="working" />
                ) : tool.status === "error" ? (
                  <XCircle size={12} className="shrink-0 text-[var(--primary-red)]" />
                ) : (
                  <CheckCircle2 size={12} className="shrink-0 text-[var(--primary-green)]" />
                )}
                <span className="min-w-0 flex-1 truncate text-[length:var(--agent-fs-xs)] text-[var(--foreground)]" title={tool.toolName}>
                  {step.title}
                  {step.detail && (
                    <span className="ml-1.5 text-[var(--foreground-muted)]">· {step.detail}</span>
                  )}
                </span>
                <span className="shrink-0 text-[length:var(--agent-fs-xs)] text-[var(--foreground-muted)]">{label}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
