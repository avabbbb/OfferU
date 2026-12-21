"use client";

// 「Agent 最近的改动」：Agent 的写入直接生效、可以撤销，记在这里（每轮的改动回执在聊天里，见 AgentTurnReceipt）。
// 后端早就没有「待确认」的动作了（confirm / reject 只会报「没有待确认的动作」），所以这里不再有「确认执行 / 不做」。
import { useCallback, useEffect, useState } from "react";
import { Undo2, X } from "lucide-react";
import { agentActionsApi, type AgentActionRecord } from "@/lib/api";
import { safeClientErrorMessage } from "@/lib/safe-error";
import { SHOWCASE } from "@/lib/showcase";
import { refreshAll } from "@/lib/core";

const REFRESH_INTERVAL_MS = 5000;
const RECENT_LIMIT = 8;

export function AgentActionsInbox() {
  return SHOWCASE ? null : <Inbox />;
}

function Inbox() {
  const [items, setItems] = useState<AgentActionRecord[]>([]);
  const [open, setOpen] = useState(false);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      setItems((await agentActionsApi.list()).items);
    } catch {
      // Backend not up yet; the next tick retries.
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_INTERVAL_MS);
    const openInbox = () => {
      setOpen(true);
      void load();
    };
    window.addEventListener("offeru-open-agent-actions", openInbox);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("offeru-open-agent-actions", openInbox);
    };
  }, [load]);

  const recent = items.filter((item) => item.status !== "pending").slice(0, RECENT_LIMIT);

  const undo = async (item: AgentActionRecord) => {
    setBusyId(item.id);
    setError("");
    try {
      const preview = await agentActionsApi.undoPreview(item.id);
      if (preview.changed_after && !window.confirm(preview.message)) return;
      const result = await agentActionsApi.undo(item.id);
      if (!result.ok) throw new Error(result.errors?.join("；") || result.result?.errors?.join("；") || "没能完成");
      await refreshAll();
    } catch (cause) {
      setError(safeClientErrorMessage(cause, "操作失败"));
    } finally {
      setBusyId("");
      void load();
    }
  };

  if (!open) return null;

  return (
    <div data-testid="agent-actions-inbox" className="w-[360px] max-w-full rounded-[var(--ou-radius-panel)] border border-[var(--border)] bg-[var(--surface)] shadow-xl">
      <div className="flex items-center justify-between border-b border-[var(--border)] px-4 py-2.5">
        <p className="text-[length:var(--ou-type-sm)] font-semibold text-[var(--foreground)]">Agent 最近的改动</p>
        <button type="button" aria-label="关闭" onClick={() => setOpen(false)}>
          <X size={14} />
        </button>
      </div>
      <div className="max-h-[60vh] space-y-3 overflow-y-auto px-4 py-3 text-[12px]">
        {recent.length === 0 && <p className="text-[var(--foreground-muted)]">最近没有 Agent 的改动。</p>}
        {recent.length > 0 && (
          <section>
            <p className="mb-1.5 font-semibold text-[var(--foreground)]">最近的改动</p>
            {recent.map((item) => (
              <div key={item.id} className="flex items-center gap-2 py-1">
                <span className="min-w-0 flex-1 truncate text-[var(--foreground-soft)]">{item.summary || item.operation}</span>
                {item.undoable ? (
                  <button
                    type="button"
                    disabled={Boolean(busyId)}
                    onClick={() => void undo(item)}
                    className="flex shrink-0 items-center gap-1 text-[11px] text-[var(--primary-blue)]"
                  >
                    <Undo2 size={11} />
                    撤销
                  </button>
                ) : (
                  <span className="shrink-0 text-[11px] text-[var(--foreground-muted)]">{STATUS_LABELS[item.status] || item.status}</span>
                )}
              </div>
            ))}
          </section>
        )}
        {error && <p role="alert" className="text-[var(--primary-red)]">{error}</p>}
      </div>
    </div>
  );
}

const STATUS_LABELS: Record<string, string> = {
  done: "已完成",
  undone: "已撤销",
  failed: "失败",
};
