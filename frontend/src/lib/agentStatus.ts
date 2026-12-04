"use client";

// Agent 的五种状态（待机 / 运行中 / 等你确认 / 完成 / 出错）只从真实数据推出来：
// 最近一次 Run 的状态、它有没有待回答的问题、有没有排队等确认的操作，以及本页正在做的 Agent 工作（Dreaming、一键定制）。
// 奶蛙头像只在「运行中」动。
import { useSyncExternalStore } from "react";
import useSWR from "swr";

import { agentActionsApi, agentRuntimeApi, type AgentActionRecord, type AgentRunRecord } from "@/lib/api";

export type AgentState = "idle" | "running" | "ask" | "done" | "error";

export const AGENT_STATE_LABEL: Record<AgentState, string> = {
  idle: "待机",
  running: "运行中",
  ask: "等你确认",
  done: "完成",
  error: "出错",
};

const ACTIVE = new Set(["created", "planning", "executing"]);
const FAILED = new Set(["failed", "interrupted"]);
/** 做完后多久内还算「完成」，之后回到待机。 */
const DONE_WINDOW_MS = 30 * 60 * 1000;

// ---- 本页发起的 Agent 工作（不经过 Run 的工具调用）----
const localWork = new Map<string, string>();
const listeners = new Set<() => void>();
let snapshot: Array<[string, string]> = [];
const emit = () => {
  snapshot = [...localWork.entries()];
  listeners.forEach((fn) => fn());
};

/** 登记一段正在进行的 Agent 工作，返回结束函数。 */
export function beginAgentWork(id: string, label: string): () => void {
  localWork.set(id, label);
  emit();
  return () => {
    localWork.delete(id);
    emit();
  };
}

function useLocalWork() {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => snapshot,
    () => snapshot,
  );
}

interface RemoteStatus {
  run: AgentRunRecord | null;
  asking: boolean;
  pending: AgentActionRecord[];
}

async function loadStatus(): Promise<RemoteStatus> {
  const [{ runs }, { items }] = await Promise.all([
    agentRuntimeApi.runs({ limit: 1 }),
    agentActionsApi.list({ status: "pending" }),
  ]);
  const run = runs[0] ?? null;
  const asking = run?.status === "completed"
    ? (await agentRuntimeApi.inputRequestsPending(run.id)).requests.length > 0
    : false;
  return { run, asking, pending: items };
}

export interface AgentStatus {
  state: AgentState;
  label: string;
  line: string;
  pending: AgentActionRecord[];
  asking: boolean;
}

const clip = (text: string, max = 28) => (text.length > max ? `${text.slice(0, max)}…` : text);

export function useAgentStatus(): AgentStatus {
  const work = useLocalWork();
  const { data } = useSWR<RemoteStatus>("agent-status", loadStatus, {
    refreshInterval: (latest) => (latest?.run && ACTIVE.has(latest.run.status) ? 2500 : 8000),
    revalidateOnFocus: true,
  });
  const run = data?.run ?? null;
  const pending = data?.pending ?? [];
  const asking = data?.asking ?? false;
  const goal = clip(String(run?.goal || "").trim() || "一项任务");

  let state: AgentState = "idle";
  let line = "没有在跑的任务";
  if (work.length) {
    state = "running";
    line = work[work.length - 1][1];
  } else if (run && ACTIVE.has(run.status)) {
    state = "running";
    line = `正在：${goal}`;
  } else if (pending.length || asking) {
    state = "ask";
    line = pending.length ? `${pending.length} 件事等你确认` : "有个问题等你回答";
  } else if (run && FAILED.has(run.status)) {
    state = "error";
    line = `没做完：${goal}`;
  } else if (run?.status === "completed" && Date.now() - Date.parse(run.updated_at || run.created_at || "") < DONE_WINDOW_MS) {
    state = "done";
    line = `做完了：${goal}`;
  }
  return { state, label: AGENT_STATE_LABEL[state], line, pending, asking };
}
