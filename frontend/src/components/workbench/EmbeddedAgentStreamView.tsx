// Migrated from luyishui/OfferU @ 3a446ff, MIT. Tool reducer cases and view
// remain upstream source; the event adapter binds the existing Career Runtime.
import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown, FileText, Globe, ListChecks, PenLine, Search, SquareTerminal, Trash2, type LucideIcon } from "lucide-react";
import type { ToolExecutionState } from "@/lib/embeddedAgentStream";
import { formatToolStep } from "@/lib/agentToolPresentation";
import { AgentToolError } from "./AgentToolErrorCard";

const toolKey = (tool: ToolExecutionState) => tool.operation || tool.toolName;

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
    const step = formatToolStep(toolKey(current), current.args, "running", current.result);
    return { title: "工作中 · " + step.title, meta: "第 " + rows.length + " 步" + (seconds > 0 ? " · " + seconds + " 秒" : "") };
  }
  const failed = rows.filter((tool) => tool.status === "error").length;
  return {
    title: "已完成 " + rows.length + " 步 · 点击查看依据",
    meta: [seconds > 0 ? "耗时 " + seconds + " 秒" : "", failed > 0 ? failed + " 步出错" : ""].filter(Boolean).join(" · "),
  };
}

// 工具步骤，逐帧对照 Tapnow 录屏：
// · 跑的时候这一组是展开的：标题「查阅了 3 项 ⌄」，下面一条细线，依次是「已思考 1s ›」、做完的每一步、
//   最后一行正在跑的「◌ 正在抓取网页正文 · 17s」。
// · 跑完自动收成一行「完成了 N 个操作 · 11s ›」；点开同一张清单。
// · 全部一种灰，状态不靠颜色：没成功只在行尾写「(没成功)」，原因跟一行更淡的小字。
// · 还没有任何一步做完时，不画标题，思考 / 正在跑的那一行直接露在外面。
export function ToolExecutionList({ executions, thinking, live }: {
  executions: Record<string, ToolExecutionState>;
  /** 这一轮的思考行（AgentThinkingBlock），放进清单第一行。 */
  thinking?: ReactNode;
  /** 这一轮还在跑：清单默认展开；跑完自动收起（除非用户自己动过）。 */
  live?: boolean;
}) {
  const rows = Object.values(executions);
  const running = rows.some((tool) => tool.status === "running");
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const open = manualOpen ?? Boolean(live);
  const [now, setNow] = useState(() => Date.now());
  // 只有正在跑的实时清单才需要秒表；已落地的消息里残留的 running 状态不再每秒刷新。
  const ticking = Boolean(live) && running;
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  if (rows.length === 0 && !thinking) return null;
  const finished = rows.filter((tool) => tool.status !== "running");
  const liveRows = rows.filter((tool) => tool.status === "running");
  const failedRows = rows.filter((tool) => tool.status === "error");
  const seconds = toolGroupSeconds(finished, now);
  const label = (tool: ToolExecutionState) => {
    const failed = tool.status === "error";
    const full = formatToolStep(toolKey(tool), tool.args, failed || tool.status === "running" ? "running" : "done", tool.result).title;
    const name = full.split(/[：·]/)[0].trim();
    return { full, name: tool.status === "running" ? name : failed ? "已" + stripVerb(name) : name };
  };
  // Tapnow：连续同类的做完的步骤合成一行（「读取了 2 项」）；失败的单独一行。
  const groups = mergeSteps(finished);
  const stepRow = (group: StepGroup) => {
    const tool = group.items[0];
    const Icon = toolIcon(toolKey(tool));
    const { full, name } = label(tool);
    const text = group.items.length > 1 ? mergedLabel(group.kind, group.items.length) : name;
    const title = group.items.map((item) => label(item).full).join("\n");
    return (
      <div key={tool.id} role="listitem" data-status={tool.status} className="agent-step-item">
        <div className="agent-step agent-step-sub" title={group.items.length > 1 ? title : full}>
          <Icon size={14} strokeWidth={1.5} className="agent-step-icon" aria-hidden />
          <span className="agent-step-text">{text}{tool.status === "error" && " (没成功)"}</span>
        </div>
        {tool.status === "error" && <div className="agent-step-reason"><AgentToolError result={tool.result} /></div>}
      </div>
    );
  };
  // 正在跑的那行：和别的行一样是动作图标（不是转圈），文字上一道流光，后面跟已用秒数。
  const runningRow = (tool: ToolExecutionState) => {
    const Icon = toolIcon(toolKey(tool));
    const { full, name } = label(tool);
    const elapsed = tool.startedAt ? Math.max(0, Math.round((now - tool.startedAt) / 1000)) : 0;
    return (
      <div key={tool.id} className="agent-step" data-status="running" role="status" aria-live="polite" title={full}>
        <Icon size={14} strokeWidth={1.5} className="agent-step-icon" aria-hidden />
        <span className="agent-step-text">{name}</span>
        {elapsed >= 1 && <span className="agent-step-time">· {elapsed}s</span>}
      </div>
    );
  };
  // 还没有做完的步骤：不画标题，思考 / 正在跑的行直接露出。
  if (finished.length === 0) {
    return (
      <div className="agent-tool-group agent-steps" data-testid="agent-handoff-stream" data-running={running || undefined}>
        {thinking}
        {liveRows.map(runningRow)}
      </div>
    );
  }
  // 标题行 = 最近做完的那一组（Tapnow 跑的时候标题就是「读取了 2 个节点」，图标跟着动作走）；
  // 跑完后同类就说同类，混着来说「完成了 N 个操作」，后面带总用时。
  const last = groups[groups.length - 1];
  const HeadIcon = live ? toolIcon(toolKey(last.items[0])) : headIconFor(finished);
  const headText = live
    ? (last.items.length > 1 ? mergedLabel(last.kind, last.items.length) : label(last.items[0]).name)
    : `${groupVerb(finished)}${seconds > 0 ? ` · ${seconds}s` : ""}`;
  return (
    <div className="agent-tool-group agent-steps" data-testid="agent-handoff-stream" data-running={running || undefined}>
      <button
        type="button"
        className="agent-step agent-step-fold"
        aria-expanded={open}
        onClick={() => setManualOpen(!open)}
      >
        <HeadIcon size={14} strokeWidth={1.5} className="agent-step-icon" aria-hidden />
        <span className="agent-step-text">{headText}</span>
        <ChevronDown size={14} strokeWidth={1.5} className="agent-step-chevron" data-open={open || undefined} aria-hidden />
      </button>
      {open && (
        <div className="agent-step-list" role="list" aria-label="工具调用">
          {thinking}
          {groups.map(stepRow)}
          {liveRows.map(runningRow)}
        </div>
      )}
      {!open && failedRows.length > 0 && (
        <div className="agent-tool-errors" data-testid="agent-tool-errors">
          {failedRows.map((tool) => stepRow({ kind: toolKind(toolKey(tool)), items: [tool] }))}
        </div>
      )}
      {!open && liveRows.map(runningRow)}
    </div>
  );
}

type StepKind = "read" | "web" | "write" | "other";
type StepGroup = { kind: StepKind; items: ToolExecutionState[] };

function mergeSteps(rows: ToolExecutionState[]): StepGroup[] {
  const out: StepGroup[] = [];
  for (const tool of rows) {
    const kind = toolKind(toolKey(tool));
    const prev = out[out.length - 1];
    if (prev && tool.status !== "error" && prev.items[0].status !== "error" && prev.kind === kind && kind !== "other") prev.items.push(tool);
    else out.push({ kind, items: [tool] });
  }
  return out;
}

function mergedLabel(kind: StepKind, n: number): string {
  if (kind === "read") return `读取了 ${n} 项内容`;
  if (kind === "web") return `查看了 ${n} 个网页`;
  if (kind === "write") return `修改了 ${n} 处`;
  return `完成了 ${n} 个操作`;
}

function headIconFor(rows: ToolExecutionState[]): LucideIcon {
  const kinds = new Set(rows.map((tool) => toolKind(toolKey(tool))));
  return kinds.size === 1 ? toolIcon(toolKey(rows[0])) : ListChecks;
}

// 跑的时候标题按动作归类（Tapnow「读取了 2 个节点」「修改画布 3 次」）；混着来就说「完成了 N 个操作」。
function groupVerb(rows: ToolExecutionState[]): string {
  const kinds = new Set(rows.map((tool) => toolKind(toolKey(tool))));
  const n = rows.length;
  if (kinds.size === 1) {
    const [kind] = [...kinds];
    if (kind !== "other") return mergedLabel(kind, n);
  }
  return `完成了 ${n} 个操作`;
}

function toolKind(toolName: string): StepKind {
  const Icon = toolIcon(toolName);
  if (Icon === Globe) return "web";
  if (Icon === Search || Icon === FileText) return "read";
  if (Icon === PenLine || Icon === Trash2) return "write";
  return "other";
}

// 每类动作一枚线描图标：查=放大镜，读=文档，网页=地球，改=笔，删=垃圾桶，其余=终端。
function toolIcon(toolName: string): LucideIcon {
  if (toolName === "web_search" || toolName === "fetch_page" || toolName === "discover_opportunities") return Globe;
  if (/delete/.test(toolName)) return Trash2;
  if (/^(search|find_files|list|overview|changes|career_vault)$/.test(toolName)) return Search;
  if (/^(get|read_file|tool_manual|skill_read)$/.test(toolName)) return FileText;
  if (/^(save|add_|draft_|tailor_|apply_|split_|export_|career_|undo)/.test(toolName)) return PenLine;
  return SquareTerminal;
}

// 「已检索档案与记录：后端实习」→「检索档案与记录：后端实习」。
function stripVerb(title: string): string {
  return title.replace(/^(正在|已完成|已)/, "");
}
