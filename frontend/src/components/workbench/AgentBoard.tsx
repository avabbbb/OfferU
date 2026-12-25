"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AlertCircle, Check, Copy, Eye, EyeOff, Loader2, Pencil, Plus, RefreshCw, Terminal, Trash2 } from "lucide-react";
import { Button } from "@/components/ui";
import { agentBoardApi, type AgentBoardRow, type AgentBoardSnapshot, type CustomAgentInput } from "@/lib/api";
import { OFFERU_AGENT_CONNECT_PROMPT } from "@/lib/agentConnectionPrompt";
import { connectionTime } from "@/lib/agentConnection";
import { getBridgeState, subscribeBridge } from "@/lib/bridge";
import { isLocalWebRuntime } from "@/lib/local/mode";
import { safeClientErrorMessage } from "@/lib/safe-error";

const SKILL_TEXT: Record<string, string> = { INSTALLED: "Skill 已安装", OUTDATED: "需更新", NOT_INSTALLED: "未安装", ERROR: "异常", NOT_SUPPORTED: "不支持" };
const EMPTY_FORM: CustomAgentInput = { id: "", display_name: "", executable: "", skill_root: "" };
const INPUT_CLASS = "w-full rounded-lg border border-[var(--border)] bg-[var(--surface-muted)] px-2.5 py-1.5 text-xs text-[var(--foreground)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2";

function connectAction(row: AgentBoardRow): "install" | "update" | "repair" {
  if (row.skill_status === "ERROR") return "repair";
  return row.skill_status === "OUTDATED" ? "update" : "install";
}

const CONNECT_LABEL = { install: "连接", update: "更新", repair: "修复" } as const;

/** 在线 = the Agent runs now and one of its conversations called OfferU recently; never a Skill file on disk. */
function statusText(row: AgentBoardRow): string {
  if (row.connected) return "在线";
  if (row.running) return "运行中 · 未调用 OfferU";
  return SKILL_TEXT[row.skill_status] || row.skill_status;
}

/** When and from which conversation this Agent last called OfferU. */
function lastCallText(row: AgentBoardRow): string {
  const call = row.last_call;
  if (!call?.at) return "还没有对话调用过 OfferU";
  const who = [call.client, call.session_hint, call.thread_id ? "对话 " + call.thread_id.slice(0, 8) : ""].filter(Boolean).join(" · ");
  return connectionTime(call.at) + (who ? " · " + who : "");
}

/** Counts come from the rows on screen, so the summary always matches what the user sees. */
function summaryText(rows: AgentBoardRow[]): string {
  const count = (test: (row: AgentBoardRow) => boolean) => rows.filter(test).length;
  return "在线 " + count((row) => row.connected)
    + " · 运行中 " + count((row) => row.running)
    + " · Skill 已安装 " + count((row) => row.skill_status === "INSTALLED")
    + " · 需处理 " + count((row) => row.skill_status === "OUTDATED" || row.skill_status === "ERROR");
}

/**
 * The single self-routing prompt: paste it into any Agent and it picks setup or reconnect.
 * The web build passes its own prompt (sync + `offeru sync pair`), since a local `offeru start` never sees the browser's data.
 */
export function AgentConnectPrompt({ prompt = OFFERU_AGENT_CONNECT_PROMPT, description = "粘贴到 Claude Code、Codex、WorkBuddy 等任意 Agent。它会自己判断是首次安装还是重新连接，读 OfferU Skill 后把能做的做完，只在投递、发信、登录这类事上停下来问你。在末尾写上这次的目标效果最好。" }: { prompt?: string; description?: string } = {}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const copy = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard API unavailable");
      await navigator.clipboard.writeText(prompt);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  };
  return <div className="space-y-2 rounded-[var(--ou-radius-card)] border border-[var(--border)] p-4" data-testid="agent-connect-prompt">
    <p className="text-sm font-semibold">一键复制接入提示词</p>
    <p className="text-xs leading-relaxed text-[var(--foreground-muted)]">{description}</p>
    <Button size="sm" variant="primary" onClick={() => void copy()}>
      {copyState === "copied" ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
      {copyState === "copied" ? "已复制，去 Agent 里粘贴" : "复制提示词"}
    </Button>
    {copyState === "failed" && <p role="alert" className="text-xs text-amber-800">自动复制失败，请展开下方原文手动复制。</p>}
    <details>
      <summary className="cursor-pointer text-[11px] text-[var(--foreground-muted)]">查看提示词原文</summary>
      <textarea readOnly aria-label="OfferU 接入提示词" value={prompt} rows={10} onFocus={(event) => event.currentTarget.select()}
        className="mt-2 w-full resize-y rounded-[var(--ou-radius-card)] border border-[var(--border)] bg-[var(--surface-muted)] p-3 text-xs leading-6 text-[var(--foreground)]" />
    </details>
  </div>;
}

function AgentForm({ initial, editing, busy, onCancel, onSave }: {
  initial: CustomAgentInput; editing: boolean; busy: boolean;
  onCancel: () => void; onSave: (value: CustomAgentInput) => void;
}) {
  const [value, setValue] = useState(initial);
  const field = (key: keyof CustomAgentInput, label: string, placeholder: string, disabled = false) => <label className="block space-y-1 text-[11px] text-[var(--foreground-muted)]">
    <span>{label}</span>
    <input className={INPUT_CLASS} value={value[key] || ""} placeholder={placeholder} disabled={disabled}
      onChange={(event) => setValue((previous) => ({ ...previous, [key]: event.target.value }))} />
  </label>;
  return <form className="space-y-2 rounded-[var(--ou-radius-card)] border border-[var(--border)] p-4" data-testid="agent-board-form"
    onSubmit={(event) => { event.preventDefault(); onSave(value); }}>
    <p className="text-xs font-semibold">{editing ? "编辑 Agent" : "添加一个 Agent"}</p>
    <div className="grid gap-2 sm:grid-cols-2">
      {field("id", "ID（小写字母、数字、- 或 _）", "workbuddy", editing)}
      {field("display_name", "名称", "WorkBuddy")}
      {field("skill_root", "Skill 目录（用户目录下的绝对路径）", "~/.workbuddy/skills")}
      {field("executable", "启动命令名（用于检测和打开对话）", "workbuddy")}
    </div>
    <div className="flex gap-2">
      <Button size="sm" variant="primary" type="submit" disabled={busy}>{editing ? "保存" : "添加"}</Button>
      <Button size="sm" variant="ghost" onClick={onCancel} disabled={busy}>取消</Button>
    </div>
  </form>;
}

/** Board of built-in and user-added Agents: live connection, opening a conversation and Skill install. */
export function AgentBoard({ onChange }: { onChange?: (snapshot: AgentBoardSnapshot) => void } = {}) {
  const bridge = useSyncExternalStore(subscribeBridge, getBridgeState, getBridgeState);
  const needsLocalBridge = isLocalWebRuntime() && !bridge.active;
  const [board, setBoard] = useState<AgentBoardSnapshot | null>(null);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");
  const [errorId, setErrorId] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [form, setForm] = useState<{ initial: CustomAgentInput; editing: string } | null>(null);

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const load = useCallback(async () => {
    if (needsLocalBridge) {
      setBoard(null);
      setError("");
      return;
    }
    try {
      const snapshot = await agentBoardApi.list();
      setBoard(snapshot);
      onChangeRef.current?.(snapshot);
      setError("");
    } catch (cause) { setError(safeClientErrorMessage(cause, "读取 Agent 看板失败，请重试。")); }
  }, [needsLocalBridge]);
  useEffect(() => { void load(); }, [load, bridge.active]);

  const run = async (id: string, action: () => Promise<unknown>, after?: () => void) => {
    setBusyId(id); setError(""); setErrorId("");
    try {
      await action();
      after?.();
      await load();
    } catch (cause) { setErrorId(id); setError(safeClientErrorMessage(cause, "操作未完成，请重试。")); }
    finally { setBusyId(""); }
  };

  const save = (value: CustomAgentInput) => {
    const editing = form?.editing || "";
    const { id, ...rest } = value;
    void run(editing || "__form", () => editing ? agentBoardApi.edit(editing, rest) : agentBoardApi.add({ ...rest, id }), () => setForm(null));
  };

  const rows = board?.agents.filter((row) => showHidden || !row.hidden) || [];
  const hiddenCount = board?.agents.filter((row) => row.hidden).length || 0;

  if (needsLocalBridge) {
    return <div className="space-y-2" data-testid="agent-board">
      <p className="text-sm font-semibold">Agent 看板</p>
      <p role="status" className="text-xs leading-relaxed text-[var(--ou-text-secondary)]">
        在上方点「连接本机 OfferU」（或终端运行 <code>offeru start --web</code>）配对后，这里会显示本机 Agent 的在线状态和 Skill 安装情况。
      </p>
    </div>;
  }

  return <div className="space-y-3" data-testid="agent-board">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-sm font-semibold">Agent 看板</p>
      {board && <span role="status" className="text-[11px] text-[var(--foreground-muted)]">{summaryText(rows)}</span>}
    </div>
    {!board && !error && <p role="status" className="flex items-center gap-2 text-xs text-[var(--foreground-muted)]"><Loader2 size={14} className="motion-safe:animate-spin" />读取中…</p>}
    {rows.length > 0 && <ul className="divide-y divide-[var(--border)] rounded-[var(--ou-radius-card)] border border-[var(--border)]" aria-label="Agent 看板">
      {rows.map((row) => {
        const busy = busyId === row.id;
        const action = connectAction(row);
        return <li key={row.id} className={"space-y-2 p-4" + (row.hidden ? " opacity-60" : "")} data-testid={"agent-board-row-" + row.id}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-semibold">
              {row.display_name}
              {row.custom && <span className="ml-2 text-[11px] font-normal text-[var(--foreground-muted)]">自定义</span>}
              {row.hidden && <span className="ml-2 text-[11px] font-normal text-[var(--foreground-muted)]">已隐藏</span>}
            </p>
            <span role="status" className={"text-xs " + (row.connected ? "font-semibold text-[var(--foreground)]" : row.skill_status === "ERROR" ? "text-amber-800" : "text-[var(--foreground-muted)]")}>
              {busy ? "处理中…" : statusText(row)}
            </span>
          </div>
          <dl className="grid grid-cols-[4.5rem_1fr] gap-x-3 gap-y-1 text-[11px] text-[var(--foreground-muted)]">
            <dt>程序</dt><dd>{row.running ? "正在运行" : row.executable_found ? "本机已安装，未运行" : "未检测到"}</dd>
            <dt>Skill</dt><dd className="break-all">{row.skill_path}</dd>
            <dt>最后检查</dt><dd>{connectionTime(row.last_check.at)}</dd>
            <dt>最近调用</dt><dd className="break-all" data-testid={"agent-board-call-" + row.id}>{lastCallText(row)}</dd>
          </dl>
          {row.error && <p className="break-words text-[11px] text-amber-800">{row.error}</p>}
          {error && errorId === row.id && <p role="alert" className="flex gap-2 text-xs text-amber-800"><AlertCircle size={14} />{error}</p>}
          <div className="flex flex-wrap gap-1.5">
            <Button size="sm" variant="secondary" disabled={Boolean(busyId)}
              onClick={() => void run(row.id, () => agentBoardApi.launch(row.id))}>
              <Terminal size={12} aria-hidden />打开对话
            </Button>
            {row.skill_status !== "INSTALLED" && row.skill_status !== "NOT_SUPPORTED" && <Button size="sm" variant="secondary" disabled={Boolean(busyId)}
              onClick={() => void run(row.id, () => agentBoardApi.connect(row.id, action))}>{CONNECT_LABEL[action]}</Button>}
            <Button size="sm" variant="ghost" disabled={Boolean(busyId)}
              onClick={() => void run(row.id, () => agentBoardApi.check(row.id))}>
              <RefreshCw size={12} aria-hidden />检查
            </Button>
            {row.custom && <Button size="sm" variant="ghost" disabled={Boolean(busyId)}
              onClick={() => setForm({ editing: row.id, initial: { id: row.id, display_name: row.display_name, executable: row.executable, skill_root: row.skill_path.replace(/[\\/]offeru$/, "") } })}>
              <Pencil size={12} aria-hidden />编辑
            </Button>}
            <Button size="sm" variant="ghost" disabled={Boolean(busyId)}
              onClick={() => void run(row.id, () => agentBoardApi.setHidden(row.id, !row.hidden))}>
              {row.hidden ? <Eye size={12} aria-hidden /> : <EyeOff size={12} aria-hidden />}
              {row.hidden ? "显示" : "隐藏"}
            </Button>
            {row.custom && <Button size="sm" variant="ghost" className="text-[var(--ou-tone-red-text)]" disabled={Boolean(busyId)}
              onClick={() => { if (window.confirm("从看板移除 " + row.display_name + "？已装进它的 OfferU Skill 不会被删除。")) void run(row.id, () => agentBoardApi.remove(row.id)); }}>
              <Trash2 size={12} aria-hidden />移除
            </Button>}
          </div>
        </li>;
      })}
    </ul>}
    {error && !rows.some((row) => row.id === errorId) && <p role="alert" className="flex gap-2 text-xs text-amber-800"><AlertCircle size={14} />{error}</p>}
    {form ? <AgentForm key={form.editing || "new"} initial={form.initial} editing={Boolean(form.editing)} busy={Boolean(busyId)}
      onCancel={() => setForm(null)} onSave={save} />
      : <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" onClick={() => setForm({ editing: "", initial: EMPTY_FORM })}><Plus size={14} aria-hidden />添加 Agent</Button>
        <Button size="sm" variant="ghost" onClick={() => void load()} disabled={Boolean(busyId)}><RefreshCw size={14} aria-hidden />刷新</Button>
        {hiddenCount > 0 && <Button size="sm" variant="ghost" onClick={() => setShowHidden((value) => !value)}>
          {showHidden ? "收起已隐藏" : "显示已隐藏（" + hiddenCount + "）"}
        </Button>}
      </div>}
    <p className="text-[11px] leading-relaxed text-[var(--foreground-muted)]">在线表示 Agent 正在运行，而且它的对话最近 {Math.round((board?.live_window_seconds || 600) / 60)} 分钟内调用过 OfferU。看板可以安装、更新或修复 OfferU Skill，并在你点「打开对话」时在新终端窗口里启动 Agent；不会改它的设置。</p>
  </div>;
}
