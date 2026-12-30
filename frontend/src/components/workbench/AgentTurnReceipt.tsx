"use client";

// 每轮末尾的「改动回执 + 撤销」（借 Codex IDE「Edited x +2−2 · Undo · Review」的行为，样式全用 OfferU 的步骤行）：
// 一行「本轮改了 N 处：岗位 ×2、简历 1 · 查看 · 撤销全部」，展开是每处写入（类型 + 对象 + 简短 diff 计数）。
// 撤销走现有 undo-preview / undo 接口：先预览（之后又被改过会提示），确认后才撤；多处一起撤按改动倒序。
// 外发类（邮件等）出了本机就收不回，标「不可撤销」。
import { useEffect, useMemo, useState } from "react";
import { PenLine, Send, Undo2 } from "lucide-react";
import { Button } from "@/components/ui";
import { agentActionsApi } from "@/lib/api";
import { refreshAll } from "@/lib/core";
import type { ToolExecutionState } from "@/lib/embeddedAgentStream";
import { extractTurnChanges, summarizeTurnChanges, type TurnWrite } from "@/lib/agentTurnChanges";
import { safeClientErrorMessage } from "@/lib/safe-error";

/** 别处（出错提示里的「查看改动」）要求展开某一轮的回执。 */
export const AGENT_RECEIPT_OPEN_EVENT = "offeru-agent-receipt-open";

interface PendingUndo {
  rows: TurnWrite[];
  message: string;
  warn: boolean;
}

const actionId = (changeId: number) => `chg_${changeId}`;

/** 预览一组改动的撤销：有被后来改过的就带上提示。 */
export async function previewUndo(changeIds: number[]): Promise<{ warn: boolean; notes: string[] }> {
  const notes: string[] = [];
  for (const id of changeIds) {
    const preview = await agentActionsApi.undoPreview(actionId(id));
    if (preview.changed_after && preview.message) notes.push(preview.message);
  }
  return { warn: notes.length > 0, notes: [...new Set(notes)] };
}

/** 按改动倒序撤销（后面的改动可能依赖前面的）。 */
export async function undoChanges(changeIds: number[]): Promise<void> {
  for (const id of [...changeIds].sort((a, b) => b - a)) {
    const result = await agentActionsApi.undo(actionId(id));
    if (!result.ok) throw new Error(result.errors?.join("；") || "撤销没成功");
  }
  try {
    await refreshAll();
  } catch {
    // 其他视图下次读取时会拿到新数据。
  }
}

export function AgentTurnReceipt({ executions, receiptId }: {
  executions: Record<string, ToolExecutionState>;
  /** 这一轮的标识（消息 id），给「查看改动」定位用。 */
  receiptId?: string;
}) {
  const changes = useMemo(() => extractTurnChanges(Object.values(executions)), [executions]);
  const [open, setOpen] = useState(false);
  const [undone, setUndone] = useState<Record<string, boolean>>({});
  const [pending, setPending] = useState<PendingUndo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!receiptId) return;
    const onOpen = (event: Event) => {
      if ((event as CustomEvent<{ id?: string }>).detail?.id !== receiptId) return;
      setOpen(true);
      document.getElementById(`agent-receipt-${receiptId}`)?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    };
    window.addEventListener(AGENT_RECEIPT_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(AGENT_RECEIPT_OPEN_EVENT, onOpen);
  }, [receiptId]);

  const summary = summarizeTurnChanges(changes);
  if (!summary) return null;
  const undoableRows = changes.writes.filter((row) => row.undoable && !undone[row.id]);

  const askUndo = async (rows: TurnWrite[]) => {
    if (!rows.length) return;
    setBusy(true);
    setError("");
    try {
      const { warn, notes } = await previewUndo(rows.flatMap((row) => row.changeIds));
      const what = rows.length === 1
        ? `${rows[0].typeLabel}${rows[0].name ? `「${rows[0].name}」` : ""}会回到这一轮改之前的样子。`
        : `这一轮的 ${rows.length} 处改动会按倒序撤销，回到改之前的样子。`;
      setPending({ rows, warn, message: [what, ...notes].join(" ") });
    } catch (cause) {
      setError(safeClientErrorMessage(cause, "没能预览撤销"));
    } finally {
      setBusy(false);
    }
  };

  const confirmUndo = async () => {
    if (!pending) return;
    setBusy(true);
    setError("");
    try {
      await undoChanges(pending.rows.flatMap((row) => row.changeIds));
      setUndone((prev) => ({ ...prev, ...Object.fromEntries(pending.rows.map((row) => [row.id, true])) }));
      setPending(null);
    } catch (cause) {
      setError(safeClientErrorMessage(cause, "撤销失败"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div id={receiptId ? `agent-receipt-${receiptId}` : undefined} className="agent-steps agent-receipt" data-testid="agent-turn-receipt">
      <div className="agent-step agent-receipt-head">
        <PenLine size={14} strokeWidth={1.5} className="agent-step-icon" aria-hidden />
        <span className="agent-step-text">{summary}</span>
        <button type="button" className="agent-receipt-link" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          {open ? "收起" : "查看"}
        </button>
        {undoableRows.length > 1 && (
          <button type="button" className="agent-receipt-link" disabled={busy} onClick={() => void askUndo(undoableRows)}>撤销全部</button>
        )}
      </div>
      {open && (
        <div className="agent-step-list" role="list" aria-label="本轮改动">
          {changes.writes.map((row) => (
            <div key={row.id} role="listitem" className="agent-step agent-step-sub agent-receipt-row">
              <span className="agent-step-text">
                {row.typeLabel}{row.name ? `「${row.name}」` : ""} · {row.diff}
              </span>
              {undone[row.id] ? (
                <span className="agent-receipt-note">已撤销</span>
              ) : row.undoable ? (
                <button type="button" className="agent-receipt-link" disabled={busy} onClick={() => void askUndo([row])}>
                  <Undo2 size={12} aria-hidden />
                  撤销
                </button>
              ) : (
                <span className="agent-receipt-note">不可撤销</span>
              )}
            </div>
          ))}
          {changes.outbound.map((row) => (
            <div key={row.id} role="listitem" className="agent-step agent-step-sub agent-receipt-row">
              <Send size={12} strokeWidth={1.5} className="agent-step-icon" aria-hidden />
              <span className="agent-step-text">已发出 · {row.label}</span>
              <span className="agent-receipt-note">外发，不可撤销</span>
            </div>
          ))}
        </div>
      )}
      {pending && (
        <div className="agent-receipt-confirm" role="group" aria-label="确认撤销" data-warn={pending.warn || undefined}>
          <p>{pending.message}</p>
          <div className="agent-receipt-actions">
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => void confirmUndo()}>确认撤销</Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => setPending(null)}>取消</Button>
          </div>
        </div>
      )}
      {error && <p role="alert" className="agent-receipt-error">{error}</p>}
    </div>
  );
}
