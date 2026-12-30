/**
 * 页面把一段意图交给 OfferU Agent 的唯一通道（例如简历画布上攒好的修改意见、今天页的 Hark 式一键动作按钮）。
 *
 * Agent 面板是按需挂载的：事件发出时它可能还不存在。所以消息先进邮箱，
 * 面板挂载时取走，已挂载的面板通过事件立即收到。面板按 D-1 规则发送：
 * 正在运行就引导或排队，绝不丢、绝不锁。
 */

export interface AgentComposeRequest {
  message: string;
  /** Optional Job Project id: AgentPanel scopes the run into a dedicated project thread when set. */
  jobId?: number | null;
}

export const AGENT_COMPOSE_EVENT = "offeru-agent-compose";

const mailbox: AgentComposeRequest[] = [];

export function composeToAgent(request: AgentComposeRequest) {
  const message = request.message.trim();
  if (!message) return;
  mailbox.push({ ...request, message });
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(AGENT_COMPOSE_EVENT));
  }
}

export function drainAgentCompose(): AgentComposeRequest[] {
  return mailbox.splice(0, mailbox.length);
}

/** 打开右侧 Agent 栏（不带消息）：侧栏 Agent 状态、手机底栏「Agent」、「去回答」以及 /memory、/skills 路由都走这里。 */
export const AGENT_OPEN_EVENT = "offeru-agent-open";
let pendingAgentRailOpen = false;
export function openAgentRail() {
  pendingAgentRailOpen = true;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(AGENT_OPEN_EVENT));
  }
}
export function consumePendingAgentRailOpen(): boolean {
  const next = pendingAgentRailOpen;
  pendingAgentRailOpen = false;
  return next;
}

/** 用这个事件开关 Agent 栏 / 专注页的 Agent 抽屉。 */
export const AGENT_TOGGLE_EVENT = "offeru-agent-toggle";
export function toggleAgentDrawer() {
  window.dispatchEvent(new Event(AGENT_TOGGLE_EVENT));
}
