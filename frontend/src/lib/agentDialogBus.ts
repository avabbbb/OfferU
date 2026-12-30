import { openAgentRail } from "./agentCompose";

export type AgentDialogKind = "memory" | "skills";

type AgentDialogListener = (kind: AgentDialogKind) => void;

const listeners = new Set<AgentDialogListener>();
let pendingDialog: AgentDialogKind | null = null;

/**
 * Request opening an Agent-owned dialog (`AgentMemoryDialog` or `AgentSkillHub`).
 *
 * Also dispatches `openAgentRail()` so a closed or lazy-mounted Agent rail opens
 * first. When no subscriber is currently mounted, the request is queued and
 * drained synchronously as soon as the next subscriber mounts.
 */
export function openAgentDialog(kind: AgentDialogKind): void {
  if (typeof window !== "undefined") {
    openAgentRail();
  }
  if (listeners.size > 0) {
    pendingDialog = null;
    for (const listener of [...listeners]) {
      listener(kind);
    }
    return;
  }
  pendingDialog = kind;
}

/** Read and clear any queued dialog request without invoking listeners. */
export function consumePendingAgentDialog(): AgentDialogKind | null {
  const next = pendingDialog;
  pendingDialog = null;
  return next;
}

/**
 * Subscribe to Agent dialog open requests. Any request queued before mount is
 * delivered immediately on subscribe and cleared.
 */
export function subscribeAgentDialog(listener: AgentDialogListener): () => void {
  listeners.add(listener);
  if (pendingDialog !== null) {
    const next = pendingDialog;
    pendingDialog = null;
    listener(next);
  }
  return () => {
    listeners.delete(listener);
  };
}

/** Clear queued requests and listeners (for test isolation). */
export function resetAgentDialogBus(): void {
  pendingDialog = null;
  listeners.clear();
}
