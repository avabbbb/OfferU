// Resume after a crash in the middle of a tool batch.
//
// The loop saves the session after the assistant message that asks for tools and after every
// tool result (loop.ts onSavePoint), so a stored session that ends inside a batch says exactly
// which calls returned. For each call that did not, the change log answers whether its write
// committed (ChangeRow.op = "<run>:<call>"): committed → a synthesized "already done" result
// with its change ids, so the model does not call it again; not committed → an "interrupted,
// not executed" result, so the model checks state before retrying. Nothing is re-executed here.

import type { ChatMessage } from "../llm";
import type { ConversationEntry } from "./run-state";

export type CommittedLookup = (callId: string) => Promise<number[]>;
export type ApprovalCommittedLookup = (runId: string, callId: string) => Promise<number[]>;

export type Reconciled = { messages: ChatMessage[]; committed: string[]; interrupted: string[] };
export type ReconciledApprovalExec = {
  reconciledMessage: ChatMessage | null;
  committed: string[];
  interrupted: string[];
};

/** Index of the assistant message whose tool batch is still open (missing results), or -1. */
function openBatch(messages: ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === "tool") continue;
    if (message.role !== "assistant" || !message.tool_calls?.length) return -1;
    const answered = new Set(messages.slice(index + 1).map((item) => item.tool_call_id));
    return message.tool_calls.some((call) => !answered.has(call.id)) ? index : -1;
  }
  return -1;
}

export async function reconcileToolBatch(messages: ChatMessage[], committedChanges: CommittedLookup): Promise<Reconciled> {
  const index = openBatch(messages);
  if (index < 0) return { messages, committed: [], interrupted: [] };
  const assistant = messages[index];
  const answered = new Set(messages.slice(index + 1).map((item) => item.tool_call_id));
  const out = [...messages];
  const committed: string[] = [];
  const interrupted: string[] = [];
  for (const call of assistant.tool_calls ?? []) {
    if (answered.has(call.id)) continue;
    const name = call.function?.name ?? "";
    const changeIds = await committedChanges(call.id);
    if (changeIds.length) {
      committed.push(call.id);
      out.push({ role: "tool", tool_call_id: call.id, name, content: JSON.stringify({
        ok: true,
        recovered: true,
        change_ids: changeIds,
        message: "进程在这个工具返回结果之前退出了，但它的写入已经提交（见 change_ids）。不要重复调用；需要细节就 get / changes 读回来。",
      }) });
    } else {
      interrupted.push(call.id);
      out.push({ role: "tool", tool_call_id: call.id, name, content: JSON.stringify({
        ok: false,
        error: {
          code: "interrupted",
          message: "进程在这个工具执行完之前退出了，没有找到它提交的写入，可以认为没有执行。",
          retryable: true,
          suggestedAction: "先用 get / list 确认当前状态，确实还需要再调用。",
        },
      }) });
    }
  }
  return { messages: out, committed, interrupted };
}

/**
 * Reconcile an interrupted approval batch execution: scan trailing `approval_exec_start` entries
 * after the last `message` entry, check committed writes by `(run_id, tool_call_id)`, and
 * synthesize one `user` reconciliation message so committed writes are never repeated.
 */
export async function reconcileApprovalExecEntries(
  entries: ConversationEntry[],
  committedChanges: ApprovalCommittedLookup,
): Promise<ReconciledApprovalExec> {
  let lastMessageIndex = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index].kind === "message") {
      lastMessageIndex = index;
      break;
    }
  }
  const seen = new Set<string>();
  const pendingCalls: Array<{ run_id: string; tool_call_id: string; tool: string }> = [];
  for (const entry of entries.slice(lastMessageIndex + 1)) {
    if (entry.kind !== "approval_exec_start") continue;
    const data = entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)
      ? entry.data as Record<string, unknown>
      : {};
    const runId = typeof data.run_id === "string" ? data.run_id.trim() : "";
    const callId = typeof data.tool_call_id === "string" ? data.tool_call_id.trim() : "";
    const tool = typeof data.tool === "string" ? data.tool.trim() : "";
    if (!runId || !callId) continue;
    const dedupKey = `${runId}\0${callId}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    pendingCalls.push({ run_id: runId, tool_call_id: callId, tool });
  }
  if (!pendingCalls.length) {
    return { reconciledMessage: null, committed: [], interrupted: [] };
  }

  const committed: string[] = [];
  const interrupted: string[] = [];
  const items: Array<{ run_id: string; tool_call_id: string; tool: string; status: "committed" | "interrupted"; change_ids: number[] }> = [];
  for (const call of pendingCalls) {
    const changeIds = await committedChanges(call.run_id, call.tool_call_id);
    if (changeIds.length) {
      committed.push(call.tool_call_id);
      items.push({ ...call, status: "committed", change_ids: changeIds });
    } else {
      interrupted.push(call.tool_call_id);
      items.push({ ...call, status: "interrupted", change_ids: [] });
    }
  }

  const lines = items.map((item) => (
    item.status === "committed"
      ? `- ${item.tool_call_id}（${item.tool || "unknown"}）：已提交写入（change_ids=${JSON.stringify(item.change_ids)}），禁止重复执行。`
      : `- ${item.tool_call_id}（${item.tool || "unknown"}）：执行期间中断，未检测到已提交写入（interrupted），请先用 get / list / changes 确认当前状态。`
  ));
  const reconciledMessage: ChatMessage = {
    role: "user",
    content: [
      "【确认卡批执行中断恢复对账】此前进程在执行已确认的操作批次时中断，宿主已核对变更日志：",
      ...lines,
      JSON.stringify({ approval_exec_reconciled: true, committed, interrupted, items }),
    ].join("\n"),
  };
  return { reconciledMessage, committed, interrupted };
}
