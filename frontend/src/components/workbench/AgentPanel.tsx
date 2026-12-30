"use client";

// =============================================
// OfferU 主 Agent 面板 — Python Run Host → migrated Agent kernel
// 对话仍是交互记录；任务、Run、事件、提案、确认和审计由后端控制。
// =============================================

import { ToolExecutionList } from "./EmbeddedAgentStreamView";
import { AgentToolError } from "./AgentToolErrorCard";
import { isToolFailure } from "@/lib/agentToolError";
import { AgentAskPanel } from "./AgentAskPanel";
import type { AgentInputAnswerResult } from "@/lib/agentAsk";
import { AgentMarkdown } from "./AgentMarkdown";
import { applyRuntimeToolEvent, createInitialAgentStreamState, settleRunningTools, type AgentStreamState } from "@/lib/embeddedAgentStream";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { Button } from "@/components/ui";
import {
  AlertTriangle,
  Brain,
  Briefcase,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CornerDownRight,
  ArrowUp,
  Library,
  Lock,
  History,
  ListTodo,
  Loader2,
  Mail,
  Minimize2,
  MoreHorizontal,
  PanelRight,
  Paperclip,
  PenLine,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { Menu, Pill } from "@/components/ui";
import { useTool, type Job } from "@/lib/core";
import { AgentMemoryDialog } from "./AgentMemoryDialog";
import { AgentOutputPanels } from "./AgentOutputPanels";
import { InlineConfirmCards, cardKey, cardOwnersByKey, managedCardIds } from "./confirm-cards/InlineConfirmCards";
import { AGENT_RECEIPT_OPEN_EVENT, AgentTurnReceipt, previewUndo, undoChanges } from "./AgentTurnReceipt";
import { extractTurnChanges, retryPlanFor, type RetryPlan } from "@/lib/agentTurnChanges";
import {
  agentSupportApi,
  agentRuntimeApi,
  type AgentCareerPath,
  type AgentConversationSummary,
  type AgentJobCard,
  type ConversationCardRef,
  mailConfirmationsOf,
  type AgentResponse,
  type AgentRunRecord,
  type AgentToolCall,
  type AgentRunResponse,
  careerOsApi,
} from "@/lib/api";
import { configApi } from "@/lib/configApi";
import { AGENT_COMPOSE_EVENT, drainAgentCompose } from "@/lib/agentCompose";
import { subscribeAgentDialog } from "@/lib/agentDialogBus";
import type { ToolExecutionState } from "@/lib/embeddedAgentStream";
import { safeClientErrorMessage } from "@/lib/safe-error";
import { AgentConnectionStatus } from "./AgentConnectionPanel";
import { ExternalUrlLink } from "@/components/ExternalUrlLink";
import { SHOWCASE } from "@/lib/showcase";
import { getBridgeState, subscribeBridge } from "@/lib/bridge";
import { DemoAgentPanel } from "./DemoAgentPanel";
import { AgentHistoryList } from "./AgentHistoryList";
import { AgentScrollToLatest, AgentTurnTimeline, smoothScrollTo, type TurnTimelineHandle } from "./AgentConversationNav";
import { AgentCopyButton, AgentImageViewer, AgentQuoteBranchActions, AgentQuoteChip } from "./AgentMessageActions";
import { quotePreview, splitQuote, withQuote } from "@/lib/agentQuote";
import { branchUpto, canBranchFrom, isWelcomeMessage } from "@/lib/agentMessageBranch";
import { isAwayFromBottom, nextStickToBottom, splitConversationTurns, turnIndexByMessage } from "@/lib/agentConversationNav";
import { AgentSlashMenu, useAgentSlash, type SlashAction } from "./AgentSlashMenu";
import { isComposingEvent } from "@/lib/useListboxKeyboard";
import { contextUsageFromEvent, latestContextUsage, type AgentContextUsage } from "@/lib/agentContextUsage";
import { ContextUsageRing } from "@/components/ui/agent/ContextUsageRing";
import Link from "next/link";
import { agentRecovery, MODEL_SETTINGS_ROUTE } from "@/lib/agentRecovery";
import { quickActionsForStage } from "@/lib/quickActions";
import {
  AgentComposerControls,
  FullPermissionConfirmDialog,
  isPermissionMode,
  PERMISSION_MODE_META,
  resolveComposerChoice,
  useComposerOptions,
  useModelCatalog,
  type PermissionMode,
} from "./AgentComposerControls";
import { AnimatedPlaceholder, ComposerGrip, useComposerWidth } from "./AgentComposerChrome";
import { AgentOrbIcon } from "./AgentWorkingOrb";
import { agentOrbState } from "@/lib/agentWorkingOrb";
import { AgentAttachmentTray, AgentMessageAttachments, type SentAttachment } from "./AgentAttachmentTray";
import { useComposerAttachments, type ComposerAttachment } from "./useComposerAttachments";
import { AGENT_ATTACHMENT_ACCEPT, ATTACHMENT_ONLY_MESSAGE, hasDraggedFiles } from "@/lib/agentAttachments";
import { createFrameBatcher, partialReplyFrom } from "@/lib/agentStreaming";
import { AgentThinkingBlock } from "./AgentThinkingBlock";
import { AgentQueueTray } from "./AgentQueueTray";
import { AgentSkillHub } from "./AgentSkillHub";
import {
  composerKeyIntent, enqueue, enqueueFront, loadQueue, nextArmed, queuedFor, rebindConversation, removeQueued, saveQueue,
  type QueuedMessage,
} from "@/lib/agentSteerQueue";

interface TurnErrorCard {
  turnId: string;
  error: string;
  errorKind?: string | null;
  failedTurn?: FailedTurn;
}

interface PanelMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  response?: AgentResponse;
  attachments?: SentAttachment[];
  /** 这一轮的思考过程（只在本次会话里有，不落盘）。 */
  thinking?: { text: string; ms: number };
  /** 这一轮跑过的工具步骤（流里收到的），画在这条回答正文前面。 */
  steps?: Record<string, ToolExecutionState>;
  /** Run 中断 / 失败前已经流出的半截回答：本地保留，不在服务端对话里。 */
  partial?: "cancelled" | "failed";
  /** 挂在这一轮上的失败卡片：后续轮次失败不会覆盖前面轮次的报错。 */
  turnError?: TurnErrorCard;
  /** Run 在跑时用 Enter 插进去的话（服务端也存进了对话）。 */
  steered?: boolean;
  /** Hark 式引用回复摘要（当本条回答响应较早消息或运行中转向时展示）。 */
  replyToPreview?: string;
  /** 后台任务完成通知的稳定身份，用于轮询合并去重。 */
  notificationId?: string;
  /** 内联确认卡（邮件草稿 / 待确认经历），只存实体引用。 */
  cards?: ConversationCardRef[];
}

function appendContinuationFallback(
  messages: PanelMessage[],
  continuationMessage: string,
  runId: string,
): PanelMessage[] {
  const trimmed = continuationMessage.trim();
  if (!trimmed) return messages;
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === "user" && messages[i].content.trim()) {
      lastUserIndex = i;
      break;
    }
  }
  const alreadyPresent = messages
    .slice(lastUserIndex + 1)
    .some((message) => !message.partial && message.role === "assistant" && message.content.trim() === trimmed);
  if (alreadyPresent) return messages;
  return [
    ...messages,
    {
      id: `${runId}-continuation-${messages.length}`,
      role: "assistant",
      content: continuationMessage,
    },
  ];
}

function mergePersistedReviewMessages(
  current: PanelMessage[],
  persisted: Array<{ role: "user" | "assistant"; content: string; cards?: ConversationCardRef[] }>,
  conversationId: string,
  continuationMessage: string,
  runId: string,
): PanelMessage[] {
  let cursor = 0;
  let merged = current;
  const additions: PanelMessage[] = [];
  for (let i = 0; i < persisted.length; i += 1) {
    const item = persisted[i];
    const targetRole = item.role === "user" ? "user" : "assistant";
    const targetContent = String(item.content || "").trim();
    if (!targetContent) continue;
    let found = -1;
    for (let j = cursor; j < merged.length; j += 1) {
      const existing = merged[j];
      if (existing.partial) continue;
      if (existing.role === targetRole && existing.content.trim() === targetContent) {
        found = j;
        break;
      }
    }
    if (found >= 0) {
      const existing = merged[found];
      if (item.cards?.length && !existing.cards?.length) {
        merged = merged.map((message, index) => (index === found ? { ...message, cards: item.cards } : message));
      }
      cursor = found + 1;
    } else {
      additions.push({
        id: `${conversationId}-refresh-${i}-${targetRole}`,
        role: targetRole,
        content: String(item.content),
        ...(item.cards?.length ? { cards: item.cards } : {}),
      });
    }
  }
  const withAdditions = additions.length ? [...merged, ...additions] : merged;
  return appendContinuationFallback(withAdditions, continuationMessage, runId);
}

function browserStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

interface ResumeCandidate {
  conversationId: string;
  conversationTitle: string;
  runId: string;
  status: string;
}

interface OtherConversationNotice {
  conversationId: string;
  title: string;
  kind: "approval" | "ask" | "input";
}

function isBusyConflictError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return typeof err === "string" && (/API Error:\s*409\b/.test(err) || err.includes("还有一轮在运行"));
  }
  const status = (err as { status?: unknown }).status;
  if (status === 409) return true;
  const message = err instanceof Error
    ? err.message
    : typeof (err as { message?: unknown }).message === "string"
      ? String((err as { message?: unknown }).message)
      : "";
  return /API Error:\s*409\b/.test(message) || message.includes("还有一轮在运行");
}

function runRequiresUserInput(run?: AgentRunRecord | null, topLevelInputRequest?: unknown): boolean {
  if (!run) return false;
  const status = String(run.status || "");
  if (status === "cancelled" || status === "failed" || status === "expired") return false;
  const finalResult = (run.final_result || {}) as Record<string, unknown>;
  if (finalResult.approval_cancelled === true) return false;
  if (topLevelInputRequest && typeof topLevelInputRequest === "object") {
    const req = topLevelInputRequest as Record<string, unknown>;
    return !req.status || req.status === "pending";
  }
  if (finalResult.requires_input === false) return false;
  const inputReq = finalResult.input_request as Record<string, unknown> | null | undefined;
  if (inputReq && typeof inputReq === "object") {
    if (inputReq.status && inputReq.status !== "pending") return false;
    return finalResult.requires_input === true || !inputReq.status || inputReq.status === "pending";
  }
  return finalResult.requires_input === true;
}

function isValidOtherPendingRun(run: AgentRunRecord): boolean {
  return runRequiresUserInput(run);
}

function clearRunPendingInputFlag(run: AgentRunRecord | null): AgentRunRecord | null {
  if (!run) return null;
  const finalResult = run.final_result ? { ...run.final_result } : {};
  delete finalResult.requires_input;
  delete finalResult.input_request;
  return { ...run, final_result: finalResult };
}

/** 回放 Run 的历史事件里已经流出的正文（按 delta_index 去重），给「切回运行中的对话」接着跟流用。 */
export function replayAssistantText(events: Array<{ type: string; payload?: Record<string, any> }>): { text: string; nextDeltaIndex: number } {
  let text = "";
  let nextDeltaIndex = 0;
  const take = (delta: unknown, index: unknown) => {
    const deltaIndex = Number(index);
    if (Number.isInteger(deltaIndex)) {
      if (deltaIndex < nextDeltaIndex) return;
      nextDeltaIndex = deltaIndex + 1;
    }
    text += String(delta || "");
  };
  for (const event of events) {
    if (event.type !== "assistant.delta" && event.type !== "message.delta") continue;
    const payload = event.payload || {};
    if (Array.isArray(payload.parts)) for (const part of payload.parts) take(part?.delta, part?.delta_index);
    else take(payload.delta, payload.delta_index);
  }
  return { text, nextDeltaIndex };
}

/** 出错的这一轮：给「重试 / 先撤销再重试 / 从断点继续」用。 */
interface FailedTurn {
  error: string;
  content: string;
  attachments: ComposerAttachment[];
  draft: string;
  restoreQuote: string | null;
  runId: string | null;
  plan: RetryPlan;
  /** 这一轮的写入（先撤销再重试用）。 */
  changeIds: number[];
  /** 界面上属于这一轮的消息（整轮重试时拿掉，免得同一句话出现两遍）。 */
  messageIds: string[];
  /** 回执所在的消息 id（「查看改动」定位用）。 */
  receiptId: string | null;
}

/** 一个正在跑的发送：每轮自己的流式文字、工具进度和进度提示，并发时互不覆盖。 */
interface InFlightTurn {
  id: string;
  progressText: string;
  streamingText: string;
  /** 思考过程（reasoning.delta）；开始 / 结束时间给思考块计时，正文一开始就算结束。 */
  reasoningText?: string;
  reasoningStartedAt?: number;
  reasoningEndedAt?: number;
  toolStream: AgentStreamState;
}

const RESUMABLE_RUN_STATUSES = new Set([
  "queued",
  "running",
]);
const OTHER_RUNNING_STATUSES = new Set(["queued", "running", "planning", "executing"]);

/** Irreversible steps the Agent queued for the user; the Run itself already finished. */
function pendingCountOf(run?: AgentRunRecord | null) {
  return Number(run?.final_result?.pending_action_count || 0);
}

function toPanelResponse(response: AgentRunResponse): AgentResponse {
  const guardian = response.guardian || {};
  return {
    assistant_message: response.assistant_message,
    mode: response.run.mode,
    active_skill: response.active_skill,
    requires_confirmation: pendingCountOf(response.run) > 0,
    tool_calls: [],
    proposed_actions: [],
    user_stage: guardian.user_stage,
    stage_confidence: guardian.stage_confidence,
    stage_signals: guardian.stage_signals,
    alerts: guardian.alerts,
    proactive_suggestions: guardian.proactive_suggestions,
    mail_confirmation: mailConfirmationsOf(response.run.final_result)[0] ?? null,
    mail_confirmations: mailConfirmationsOf(response.run.final_result),
    cards: response.cards,
    conversation_id: response.conversation_id,
    conversation_title: response.conversation_title,
  };
}

/** 流里的事件名是归一后的（runtime.* 多半变成 reasoning.status），原始名在 payload.provider_event：两个都看。 */
function progressForRuntimeEvent(event: string, data: any): string | null {
  const provider = typeof data?.payload?.provider_event === "string" ? data.payload.provider_event : "";
  return (provider && provider !== event ? progressForEvent(provider, data?.payload?.operation) : null)
    ?? progressForEvent(event, data?.payload?.operation);
}

const COMPACTION_WHO: Record<string, string> = { agent: "助手", user: "按你的要求", system: "接近上限，系统自动" };
const kTokens = (value: number) => `${Math.max(1, Math.round(value / 1000))}K`;

/** 压缩完成事件 → 一句提示（谁压的、压了多少）；压不动或不是这个事件时 null。 */
export function compactionNoticeFromEvent(data: any): { text: string; after: number; window: number } | null {
  const payload = data?.payload;
  if (payload?.provider_event !== "runtime.compaction_completed" || payload.compacted === false) return null;
  const before = Number(payload.before_tokens);
  const after = Number(payload.after_tokens);
  if (!Number.isFinite(before) || !Number.isFinite(after)) return null;
  const window = Number(payload.window_tokens) || 0;
  // 主动清理旧工具结果发生在窗口上限以下，不能写成「接近上限」吓人。
  if (payload.mode === "cache_aware_tool_clear") {
    return {
      text: `已自动清理较早的工具结果：约 ${kTokens(before)} → ${kTokens(after)} tokens。你说过的话、已确认的证据和最近几轮原文都还在。`,
      after,
      window,
    };
  }
  const who = COMPACTION_WHO[String(payload.trigger || "system")] || "系统";
  return { text: `${who}压缩了上下文：约 ${kTokens(before)} → ${kTokens(after)} tokens。你说过的话、已确认的证据和最近几轮原文都还在。`, after, window };
}

function progressForEvent(event: string, operation: unknown): string | null {
  switch (event) {
    case "run.started":
    case "run.created":
      return "正在思考...";
    case "executor.started":
    case "runtime.session_started":
      return "助手已就绪，正在处理当前任务...";
    case "tool.started":
    case "runtime.tool_started":
      return "助手正在调用 OfferU 工具...";
    case "operation.started":
      return "正在读取：" + String(operation || "OfferU 数据");
    case "approval.requested":
      return "有一步不可撤销，已放进待确认列表；助手继续做别的...";
    case "input.required":
      return "助手需要你的回答后继续...";
    case "runtime.retry_started":
      return "模型调用正在安全重试...";
    case "runtime.compaction_started":
      return "正在压缩本 Run 的模型上下文...";
    case "runtime.compaction_requested":
      return "下一步之前会先压缩上下文...";
    case "runtime.compaction_completed":
      return "上下文已压缩，继续处理...";
    case "stream.reconnecting":
      return "连接中断，正在按事件游标恢复同一个 Run...";
    default:
      return null;
  }
}

type AgentPanelProps = {
  onClose?: () => void;
  /** 右栏是「贴边」还是「浮动卡片」，以及切换方法；由 ContextRail 传入，不传就不显示这一项。 */
  docked?: boolean;
  onToggleDock?: () => void;
};

function useAgentDialogState() {
  const [skillHubOpen, setSkillHubOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  useEffect(() => {
    return subscribeAgentDialog((kind) => {
      if (kind === "memory") {
        setSkillHubOpen(false);
        setMemoryOpen(true);
      } else {
        setMemoryOpen(false);
        setSkillHubOpen(true);
      }
    });
  }, []);
  return { skillHubOpen, setSkillHubOpen, memoryOpen, setMemoryOpen };
}

function ShowcaseAgentPanel() {
  const { skillHubOpen, setSkillHubOpen, memoryOpen, setMemoryOpen } = useAgentDialogState();
  return (
    <>
      <DemoAgentPanel />
      {skillHubOpen && (
        <AgentSkillHub
          open
          onOpenChange={setSkillHubOpen}
          permissionMode="edit"
          onPermissionModeChange={() => undefined}
          onTry={() => undefined}
        />
      )}
      {memoryOpen && <AgentMemoryDialog open onOpenChange={setMemoryOpen} />}
    </>
  );
}

export function AgentPanel({ onClose, docked, onToggleDock }: AgentPanelProps = {}) {
  const bridge = useSyncExternalStore(subscribeBridge, getBridgeState, getBridgeState);
  return SHOWCASE && !bridge.active ? <ShowcaseAgentPanel /> : <BackendAgentPanel onClose={onClose} docked={docked} onToggleDock={onToggleDock} />;
}

function BackendAgentPanel({ onClose, docked, onToggleDock }: AgentPanelProps) {
  const [messages, setMessages] = useState<PanelMessage[]>([
    {
      id: "welcome",
      role: "assistant",
      content: SHOWCASE
        ? "这是 OfferU 网页演示 Agent。它只使用演示数据，不连接你电脑里的 Coding Agent；真实本地数据与外置 Agent 请在本机安装 OfferU。"
        : "改简历、排待办、读邮件里的邀约都可以直接说。需要接入外部助手时，可在「设置 › 我的 Agent」配置。",
    },
  ]);
  const [input, setInput] = useState("");
  const [turnErrorPaused, setTurnErrorPaused] = useState(false);
  const [retryConfirm, setRetryConfirm] = useState<{ turnId: string; message: string; warn: boolean } | null>(null);
  const [retryBusy, setRetryBusy] = useState(false);
  const [runActionPending, setRunActionPending] = useState(false);
  const [inFlightTurns, setInFlightTurns] = useState<InFlightTurn[]>([]);
  const [toolStream, setToolStream] = useState(createInitialAgentStreamState);
  const [progressText, setProgressText] = useState("");
  const [error, setError] = useState("");
  // 后端给的结构化错误分类，只对产生它的那条错误生效（换了别的错误就按原文分类）。
  const [errorKind, setErrorKind] = useState<{ message: string; kind: string } | null>(null);
  const [backgroundPendingIds, setBackgroundPendingIds] = useState<string[]>([]);
  const [backgroundFailure, setBackgroundFailure] = useState("");
  const [backgroundFailureTaskId, setBackgroundFailureTaskId] = useState("");
  const backgroundHadPendingRef = useRef(false);
  const [conversationId, setConversationId] = useState<string | null>(null);
  // 上下文用量环：只在「换到别的对话 / 新对话」时清空（startNewConversation / loadConversation），
  // 不能跟着 conversationId 变：新对话第一轮结束时 id 从 null 变成真实 id，跟着清就把刚拿到的用量抹掉了。
  const [contextUsage, setContextUsage] = useState<AgentContextUsage | null>(null);
  // 压缩相关的一行提示：已安排 / 谁压了多少。
  const [compactNotice, setCompactNotice] = useState("");
  const [conversationTitle, setConversationTitle] = useState("新对话");
  const [resumeCandidate, setResumeCandidate] = useState<ResumeCandidate | null>(null);
  const [otherPendingRuns, setOtherPendingRuns] = useState<OtherConversationNotice[]>([]);
  const [otherRunningRuns, setOtherRunningRuns] = useState<Array<{ conversationId: string; title: string }>>([]);
  const [pendingRefreshTick, setPendingRefreshTick] = useState(0);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const activeRunIdRef = useRef<string | null>(null);
  activeRunIdRef.current = activeRunId;
  const [activeRun, setActiveRun] = useState<AgentRunRecord | null>(null);
  const [provisionalPendingRunId, setProvisionalPendingRunId] = useState<string | null>(null);
  const [askSubmittingRunId, setAskSubmittingRunId] = useState<string | null>(null);
  const [loadingConversationId, setLoadingConversationId] = useState<string | null>(null);
  const [composerOptions, setComposerOptions] = useComposerOptions();
  const [globalDefaultPermissionMode, setGlobalDefaultPermissionMode] = useState<PermissionMode>("edit");
  const [newConversationPermissionMode, setNewConversationPermissionMode] = useState<PermissionMode>("edit");
  const [conversationPermissionMode, setConversationPermissionMode] = useState<PermissionMode | null>(null);
  const [fullPermissionDialogOpen, setFullPermissionDialogOpen] = useState(false);
  const [permissionNotice, setPermissionNotice] = useState("");
  const newConvPermOverriddenRef = useRef(false);
  const effectivePermissionMode: PermissionMode = conversationId
    ? (conversationPermissionMode ?? "edit")
    : newConversationPermissionMode;
  const effectivePermissionModeRef = useRef(effectivePermissionMode);
  effectivePermissionModeRef.current = effectivePermissionMode;
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const { skillHubOpen, setSkillHubOpen, memoryOpen, setMemoryOpen } = useAgentDialogState();
  const modelCatalog = useModelCatalog(modelMenuOpen);
  const { data: jobsList } = useTool<{ items: Job[] }>("list", { type: "job" });
  const jobLabels = useMemo(() => {
    const map: Record<number, string> = {};
    for (const job of jobsList?.items ?? []) {
      map[job.id] = [job.company, job.title].filter(Boolean).join(" · ") || `岗位 #${job.id}`;
    }
    return map;
  }, [jobsList]);
  const cardOwners = useMemo(() => cardOwnersByKey(messages), [messages]);
  const managedCards = useMemo(() => managedCardIds(messages), [messages]);
  const [terminalCards, setTerminalCards] = useState<Record<string, boolean>>({});
  const handleCardTerminal = useCallback((key: string, terminal: boolean) => {
    setTerminalCards((current) => (current[key] === terminal ? current : { ...current, [key]: terminal }));
  }, []);
  const latestPendingCardKey = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      const owned = (message.cards ?? []).filter((card) => cardOwners.get(cardKey(card)) === message.id);
      for (let cardIndex = owned.length - 1; cardIndex >= 0; cardIndex -= 1) {
        const key = cardKey(owned[cardIndex]);
        if (!terminalCards[key]) return key;
      }
    }
    return null;
  }, [messages, cardOwners, terminalCards]);
  const activeProjectJobId = useMemo(() => {
    const match = /^conv_job_(\d+)_/i.exec(conversationId || "");
    return match ? Number(match[1]) : null;
  }, [conversationId]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [conversations, setConversations] = useState<AgentConversationSummary[]>([]);
  // 输入框附件：拖入、粘贴或点 + 号添加，选中即上传
  const attachmentInputRef = useRef<HTMLInputElement | null>(null);
  const composerWidth = useComposerWidth();
  const composerInputRef = useRef<HTMLTextAreaElement>(null);
  // 引用回复：整条消息或选中的一段，发送时以 Markdown 引用块放在正文前（lib/agentQuote）。
  const [quote, setQuote] = useState<string | null>(null);
  const [branching, setBranching] = useState(false);
  const dragDepthRef = useRef(0);
  const [dragActive, setDragActive] = useState(false);
  const composerAttachments = useComposerAttachments(agentRuntimeApi.uploadAttachment);
  const scrollRef = useRef<HTMLDivElement>(null);
  // 跟随底部：用户往上翻就停，回到底部（或点「回到最新」）再跟；流式输出不会把人拉回去。
  const stickRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const timelineRef = useRef<TurnTimelineHandle>(null);
  const turnControllersRef = useRef<Map<string, AbortController>>(new Map());
  const lastSendRef = useRef<{ content: string; at: number } | null>(null);
  const turnSeqRef = useRef(0);
  const suppressResumePromptRef = useRef(false);
  const currentConvRef = useRef<string | null>(null);
  const deletedConversationIdsRef = useRef<Set<string>>(new Set());
  // D-2：导航只"分离"正在跑的流，不中断它；分离的流结果不再写进当前界面。
  const detachedControllersRef = useRef<Set<AbortController>>(new Set());
  // 切回运行中的对话时接上的实时流：只是旁观，切走就断开（abort），不影响 Run 本身。
  const followControllersRef = useRef<Map<string, AbortController>>(new Map());
  const abortFollowStreams = () => {
    followControllersRef.current.forEach((controller) => controller.abort());
    followControllersRef.current.clear();
  };
  const [reviewPending, setReviewPending] = useState(0);
  const activeRunHasPendingInput = Boolean(
    activeRunId
    && activeRun
    && activeRun.id === activeRunId
    && runRequiresUserInput(activeRun),
  );
  // 当前 Run 在等用户回答 Ask 或确认卡：同步结合已加载卡片数、流中/响应待输入标志、提交中锁与 Run 快照，消除异步竞态空白期。
  const runNeedsUser = reviewPending > 0
    || Boolean(activeRunId && (provisionalPendingRunId === activeRunId || askSubmittingRunId === activeRunId))
    || activeRunHasPendingInput;
  // Any pending approval submission locks the composer only while it belongs to the currently active run.
  const approvalSubmitting = askSubmittingRunId !== null && askSubmittingRunId === activeRunId;
  // 同一时间只跑一个 Run：在跑时 Enter 是插话（/steer），Tab 是排队（托盘，这一轮结束后依次发）。
  const loading = inFlightTurns.length > 0 || runActionPending;
  const busyRef = useRef(loading);
  busyRef.current = loading;
  const approvalSubmittingRef = useRef(approvalSubmitting);
  approvalSubmittingRef.current = approvalSubmitting;
  const runNeedsUserRef = useRef(runNeedsUser);
  runNeedsUserRef.current = runNeedsUser;
  const resetReviewUiForRunSwitch = useCallback((nextRunId: string | null) => {
    setReviewPending(0);
    setAskSubmittingRunId((prev) => (prev && prev !== nextRunId ? null : prev));
  }, []);
  const [queue, setQueue] = useState<QueuedMessage[]>(() => loadQueue(browserStorage()));
  useEffect(() => { saveQueue(browserStorage(), queue); }, [queue]);
  const visibleQueue = queuedFor(queue, conversationId);
  // 输入框：能发就是「发送」胶囊；正在跑又没东西可发时，发送键收成一个小像素格加载（参考 Inspora「composer mockup」）。
  const canSend = (Boolean(input.trim()) || composerAttachments.readyCount > 0) && !composerAttachments.uploading;
  const working = loading;
  // 输入框左侧的点阵球和最新一轮的运行胶囊同一个阶段。
  const latestTurn = inFlightTurns[inFlightTurns.length - 1];
  // 最终回复正在流式输出（正文在出字、没有工具在跑）：这时 Enter 改为排队。
  const answerStreaming = Boolean(latestTurn?.streamingText)
    && !Object.values(latestTurn?.toolStream.toolExecutions ?? {}).some((tool) => tool.status === "running");
  const [sentPulse, setSentPulse] = useState(false);
  const pulseTimer = useRef<number | null>(null);
  useEffect(() => () => { if (pulseTimer.current) window.clearTimeout(pulseTimer.current); }, []);
  const sendFromComposer = () => {
    if (!canSend || approvalSubmitting) return;
    setSentPulse(true);
    if (pulseTimer.current) window.clearTimeout(pulseTimer.current);
    pulseTimer.current = window.setTimeout(() => setSentPulse(false), 520);
    void sendMessage();
  };

  const latestResponse = useMemo(() => {
    return [...messages].reverse().find((message) => message.response)?.response;
  }, [messages]);

  const latestMode = latestResponse?.mode || "ready";
  const latestStage = latestResponse?.user_stage || "unknown";

  // 「/」命令：对话、输入和快捷任务；选中后 "/xx" 从输入框里拿掉再执行。快捷任务只填进输入框，Enter 再发。
  const fillComposer = (text: string) => {
    setInput(text);
    window.requestAnimationFrame(() => composerInputRef.current?.focus());
  };
  const syncGlobalDefaultPermission = useCallback(async () => {
    try {
      const cfg = (await configApi.get()) as { agent_default_permission_mode?: unknown } | null;
      const mode: PermissionMode = isPermissionMode(cfg?.agent_default_permission_mode)
        ? cfg.agent_default_permission_mode
        : "edit";
      setGlobalDefaultPermissionMode(mode);
      if (!currentConvRef.current && !newConvPermOverriddenRef.current) {
        setNewConversationPermissionMode(mode);
      }
    } catch {
      // Keep default "edit" when config endpoint is unavailable.
    }
  }, []);

  const applyPermissionModeChange = useCallback(async (nextMode: PermissionMode) => {
    if (nextMode === effectivePermissionModeRef.current) return;
    const targetConvId = currentConvRef.current;
    setPermissionNotice("");
    setError("");
    if (!targetConvId) {
      newConvPermOverriddenRef.current = true;
      setNewConversationPermissionMode(nextMode);
      return;
    }
    try {
      const res = await agentRuntimeApi.setConversationPermissionMode(targetConvId, nextMode);
      if (currentConvRef.current !== targetConvId) return;
      const savedMode: PermissionMode = isPermissionMode(res?.permission_mode) ? res.permission_mode : nextMode;
      setConversationPermissionMode(savedMode);
      if (busyRef.current) {
        setPermissionNotice(savedMode === "read_only"
          ? `权限已切换为「${PERMISSION_MODE_META[savedMode].label}」：当前运行从下一次工具调用起不再写入。`
          : `权限已切换为「${PERMISSION_MODE_META[savedMode].label}」：当前运行从下一次工具调用起按新权限执行；已在等你确认的操作仍需你在确认卡上处理。`);
      }
    } catch (err: any) {
      setError(safeClientErrorMessage(err, "切换对话权限失败"));
    }
  }, []);

  /** 点用量环 / 「/compact」：请后端用和 compact_context 同一套压缩（下一步之前 / 下一轮开始前）。 */
  const requestCompact = async () => {
    const targetConvId = currentConvRef.current ?? conversationId;
    if (!targetConvId) {
      setError("压缩上下文失败：这个对话还没保存，先发一条消息。");
      return;
    }
    try {
      const result = await agentRuntimeApi.compactConversation(targetConvId, {});
      if (currentConvRef.current !== targetConvId) return;
      setCompactNotice(result.status === "active_run"
        ? "已请求压缩：这一轮的下一步之前会先压缩上下文。"
        : "已安排：下一次发送时先压缩上下文（你说过的话、已确认的证据和最近两轮原文都保留）。");
    } catch (err: any) {
      setError("压缩上下文失败：" + safeClientErrorMessage(err, "请稍后再试"));
    }
  };
  const userTurnCount = messages.filter((message) => message.role === "user").length;
  const compactDisabledReason = !conversationId
    ? "对话还没保存，先发一条消息。"
    : userTurnCount <= 2
      ? "对话还短（不超过两轮），最近两轮本来就原样保留，压缩不会变小。"
      : undefined;

  const slashCommands: SlashAction[] = [
    { id: "new", label: "新对话", description: "清空当前窗格，开一个新对话", group: "对话", hint: "/new", keywords: ["new", "clear", "清空"], icon: <Plus size={15} />, run: () => startNewConversation() },
    { id: "compact", label: "压缩上下文", description: "去掉较早工具结果里的原文；你说过的话、证据和最近两轮都保留", group: "对话", hint: "/compact", keywords: ["compact", "压缩", "上下文", "token"], icon: <Minimize2 size={15} />, run: () => { void requestCompact(); } },
    { id: "history", label: "历史对话", description: "↑↓ 选择，Enter 打开", group: "对话", hint: "/history", keywords: ["history", "切换", "对话"], icon: <History size={15} />, run: () => { void refreshConversations(); setHistoryOpen(true); } },
    { id: "model", label: "切换模型", description: "服务 › 模型 › 思考强度", group: "输入", hint: "/model", keywords: ["model", "模型", "思考", "强度", "effort"], icon: <Sparkles size={15} />, run: () => setModelMenuOpen(true) },
    { id: "readonly", label: "权限 · 只读", description: "只查、只给建议，任何修改数据的操作都会被拦下", group: "输入", hint: "/readonly", keywords: ["permission", "权限", "sandbox", "沙箱", "只读", "read"], icon: <Lock size={15} />, run: () => { void applyPermissionModeChange("read_only"); } },
    { id: "edit", label: "权限 · 可修改", description: "常规写入直接生效并可撤销；高风险操作先弹确认卡", group: "输入", hint: "/edit", keywords: ["permission", "权限", "可修改", "edit", "write"], icon: <PenLine size={15} />, run: () => { void applyPermissionModeChange("edit"); } },
    { id: "full", label: "权限 · 完全权限", description: "改状态与覆盖主简历直接执行，删除记录仍会确认", group: "输入", hint: "/full", keywords: ["permission", "权限", "完全权限", "full"], icon: <ShieldAlert size={15} />, run: () => { if (effectivePermissionModeRef.current !== "full") setFullPermissionDialogOpen(true); } },
    { id: "skills", label: "Skill Hub", description: "看 OfferU 的技能和权限设置", group: "输入", hint: "/skills", keywords: ["skill", "技能", "方法", "hub", "权限", "sandbox"], icon: <Library size={15} />, run: () => setSkillHubOpen(true) },
    { id: "memory", label: "记忆与偏好", description: "查看、确认或忘记 Agent 的长期记忆与偏好", group: "输入", hint: "/memory", keywords: ["memory", "记忆", "偏好", "确认", "忘记"], icon: <Brain size={15} />, run: () => setMemoryOpen(true) },
    { id: "attach", label: "添加附件", description: "图片、PDF 或 PPT", group: "输入", hint: "/attach", keywords: ["file", "image", "附件", "图片", "文件"], icon: <Paperclip size={15} />, run: () => attachmentInputRef.current?.click() },
    ...[...quickActionsForStage(latestStage), ...EMPTY_SUGGESTIONS.map((item) => ({ label: item.label, prompt: item.prompt }))].map((action, index): SlashAction => ({
      id: `quick-${index}`, label: action.label, description: action.prompt, group: "快捷任务", keywords: [action.prompt], icon: <ListTodo size={15} />, run: () => fillComposer(action.prompt),
    })),
  ];
  const slash = useAgentSlash({ input, setInput, inputRef: composerInputRef, commands: slashCommands });


  const quoteIntoComposer = (text: string) => {
    if (!text.trim()) return;
    setQuote(text);
    window.requestAnimationFrame(() => composerInputRef.current?.focus());
  };

  /** 从这条消息分叉：服务端复制前面的消息成新对话（原对话不动），然后打开它接着聊。 */
  const branchFromMessage = async (message: PanelMessage) => {
    if (!conversationId || branching) return;
    setBranching(true);
    setError("");
    try {
      const upto = branchUpto(messages, message.id);
      if (upto < 1) throw new Error("这条消息还没保存，不能分叉");
      const branched = await agentSupportApi.branchConversation(conversationId, {
        upto,
        content: message.content,
        role: message.role,
      });
      await loadConversation(branched.id);
      void refreshConversations();
      window.requestAnimationFrame(() => composerInputRef.current?.focus());
    } catch (err: any) {
      setError(safeClientErrorMessage(err, "分叉失败"));
    } finally {
      setBranching(false);
    }
  };

  const refreshConversations = async () => {
    try {
      const result = await agentSupportApi.conversations();
      setConversations(result.conversations || []);
    } catch {
      setConversations([]);
    }
  };

  useEffect(() => {
    const cleared = () => {
      // Backend reset already ended the old session. Clear its local
      // projection without cancelling or approving any surviving receipt.
      turnControllersRef.current.forEach((controller) => controller.abort());
      turnControllersRef.current.clear();
      abortFollowStreams();
      setTurnErrorPaused(false);
      setRetryConfirm(null);
      lastSendRef.current = null;
      suppressResumePromptRef.current = false;
      currentConvRef.current = null;
      setMessages([]);
      setInput("");
      setContextUsage(null);
      setRunActionPending(false);
      setInFlightTurns([]);
      setToolStream(createInitialAgentStreamState());
      activeRunIdRef.current = null;
      setActiveRun(null);
      setActiveRunId(null);
      setProvisionalPendingRunId(null);
      setAskSubmittingRunId(null);
      setLoadingConversationId(null);
      setReviewPending(0);
      setConversationId(null);
      setConversationTitle("新对话");
      setResumeCandidate(null);
      setOtherPendingRuns([]);
      setOtherRunningRuns([]);
      setConversations([]);
      setError("");
      setPermissionNotice("");
      setFullPermissionDialogOpen(false);
      setConversationPermissionMode(null);
      newConvPermOverriddenRef.current = false;
      setNewConversationPermissionMode(globalDefaultPermissionMode);
    };
    window.addEventListener("offeru-career-reset", cleared);
    return () => window.removeEventListener("offeru-career-reset", cleared);
  }, [globalDefaultPermissionMode]);

  useEffect(() => () => {
    const controllers = [...turnControllersRef.current.values(), ...followControllersRef.current.values()];
    turnControllersRef.current.clear();
    followControllersRef.current.clear();
    controllers.forEach((controller) => controller.abort());
  }, []);

  useEffect(() => {
    refreshConversations();
    void syncGlobalDefaultPermission();
  }, [syncGlobalDefaultPermission]);


  useEffect(() => {
    if (!stickRef.current) return;
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, inFlightTurns, reviewPending, activeRunId]);

  const onThreadScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    const metrics = { scrollTop: element.scrollTop, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight };
    stickRef.current = nextStickToBottom(stickRef.current, metrics, lastScrollTopRef.current);
    lastScrollTopRef.current = element.scrollTop;
    setAwayFromBottom(isAwayFromBottom(metrics));
  };
  const scrollToLatest = () => {
    stickRef.current = true;
    const element = scrollRef.current;
    if (element) smoothScrollTo(element, element.scrollHeight);
  };
  // 每条用户消息是一轮的起点：刻度条据此定位。
  const turns = useMemo(() => splitConversationTurns(messages.map((item) => ({ id: item.id, role: item.role, text: item.content }))), [messages]);
  const turnIndexById = useMemo(() => turnIndexByMessage(messages.map((item) => ({ id: item.id, role: item.role, text: item.content }))), [messages]);
  // 面板里的导航快捷键：Alt+PageUp / Alt+PageDown 逐轮跳，Alt+End 回到最新。
  const onPanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "PageUp" || event.key === "PageDown") {
      event.preventDefault();
      stickRef.current = false;
      timelineRef.current?.step(event.key === "PageUp" ? -1 : 1);
    } else if (event.key === "End") {
      event.preventDefault();
      scrollToLatest();
    }
  };

  /** Run 在跑时把一句话交给它（Enter / 发送键 / 托盘里的「插话」）。没送到就放回队首，不丢。 */
  const steerActiveRun = async (content: string) => {
    const runId = activeRunId;
    const conversationAtSteer = conversationId;
    if (!runId) {
      setQueue((current) => enqueueFront(current, content, conversationAtSteer));
      return;
    }
    const messageId = "user-steer-" + Date.now() + "-" + ++turnSeqRef.current;
    setMessages((prev) => [...prev, { id: messageId, role: "user", content, steered: true }]);
    const putBack = () => {
      setMessages((prev) => prev.filter((message) => message.id !== messageId));
      setQueue((current) => enqueueFront(current, content, conversationAtSteer));
    };
    try {
      if (runId) {
        const result = await agentRuntimeApi.steer(runId, content);
        if (result.disposition !== "steered") putBack();
      } else if (conversationAtSteer) {
        const result = await agentRuntimeApi.steerConversation(conversationAtSteer, content, `steer_${Date.now()}_${turnSeqRef.current}`);
        if (!result.steered && result.ok && result.assistant_message) {
          setMessages((prev) => [
            ...prev,
            {
              id: "assistant-steer-fallback-" + Date.now() + "-" + ++turnSeqRef.current,
              role: "assistant",
              content: result.assistant_message,
              replyToPreview: result.reply_to_preview || undefined,
              response: toPanelResponse(result),
              cards: result.cards,
            },
          ]);
        } else if (!result.steered) {
          putBack();
        }
      }
    } catch (err: any) {
      putBack();
      setError(safeClientErrorMessage(err, "插话没送到，已放回队列"));
    }
  };

  /** Tab：排到这一轮之后。 */
  const queueFromComposer = () => {
    const text = withQuote(input.trim(), quote);
    if (!input.trim()) return;
    setQueue((current) => enqueue(current, text, conversationId));
    setInput("");
    setQuote(null);
  };

  const sendQueued = (id: string) => {
    if (approvalSubmitting) {
      setError("确认卡正在提交，等它完成再发送排队消息。");
      return;
    }
    const item = queue.find((entry) => entry.id === id);
    if (!item) return;
    setQueue((current) => removeQueued(current, id));
    if (busyRef.current) void steerActiveRun(item.text);
    else void startTurn(item.text, [], { fromQueue: true });
  };

  const editQueued = (id: string) => {
    const item = queue.find((entry) => entry.id === id);
    if (!item) return;
    setQueue((current) => removeQueued(current, id));
    setInput((current) => (current.trim() ? current + "\n" + item.text : item.text));
    window.requestAnimationFrame(() => composerInputRef.current?.focus());
  };

  const sendMessage = async (text?: string, jobId?: number | null) => {
    if (approvalSubmitting) {
      setError("确认卡正在提交，等它完成再发送新消息。");
      return;
    }
    const typed = (text ?? input).trim();
    const fromComposer = text === undefined;
    if (busyRef.current) {
      // 不并发第二个 Run：输入框里的话插进正在跑的这一轮，别处来的（建议胶囊等）排队。
      if (!typed) {
        if (fromComposer && composerAttachments.readyCount > 0) setError("这一轮还在跑：附件等它结束再发，文字可以先插话（Enter）或排队（Tab）。");
        return;
      }
      if (!fromComposer) {
        setQueue((current) => enqueue(current, typed, conversationId));
        return;
      }
      if (answerStreaming) {
        // 最终回复正在输出：插话会变成这一轮之外的孤儿消息，改为排队。
        queueFromComposer();
        return;
      }
      const steered = withQuote(typed, quote);
      setInput("");
      setQuote(null);
      await steerActiveRun(steered);
      return;
    }
    // 附件还在上传时不发，免得模型看不到它们
    if (fromComposer && composerAttachments.uploading) return;
    const withAttachments = fromComposer && composerAttachments.readyCount > 0;
    if (!typed && !withAttachments) return;
    const attachments = withAttachments ? composerAttachments.takeForSend() : [];
    const quoted = fromComposer ? quote : null;
    if (fromComposer) { setInput(""); setQuote(null); }
    await startTurn(withQuote(typed || ATTACHMENT_ONLY_MESSAGE, quoted), attachments, {
      jobId,
      draft: fromComposer ? typed : undefined,
      restoreQuote: quoted,
    });
  };

  /** Ctrl+Enter / Cmd+Enter：按对话立即中止当前运行，等待槽位释放完成后发送新消息。 */
  // 照 Tapnow 的停止键：只让服务端结束这一轮，流自己收尾，已经写出的半截回答照常留下（标「Run 已中断」）。
  const stopRun = async () => {
    const targetConvId = currentConvRef.current ?? conversationId;
    const targetRunId = activeRunIdRef.current ?? activeRunId;
    try {
      if (targetConvId) await agentRuntimeApi.abortConversation(targetConvId);
      else if (targetRunId) await agentRuntimeApi.abort(targetRunId);
    } catch (err: any) {
      setError(safeClientErrorMessage(err, "停止失败"));
    }
  };

  const interruptAndSend = async () => {
    if (approvalSubmitting) {
      setError("确认卡正在提交，等它完成再打断。");
      return;
    }
    if (composerAttachments.uploading) return;
    const rawInput = input;
    const typed = rawInput.trim();
    const withAttachments = composerAttachments.readyCount > 0;
    if (!typed && !withAttachments) return;
    const quoted = quote;
    const content = withQuote(typed || ATTACHMENT_ONLY_MESSAGE, quoted);
    const attachments = withAttachments ? composerAttachments.takeForSend() : [];
    const modeAtInterrupt = effectivePermissionModeRef.current;
    const targetConvId = currentConvRef.current ?? conversationId;
    const targetRunId = activeRunIdRef.current ?? activeRunId;

    setInput("");
    setQuote(null);
    setSentPulse(true);
    if (pulseTimer.current) window.clearTimeout(pulseTimer.current);
    pulseTimer.current = window.setTimeout(() => setSentPulse(false), 520);

    setRunActionPending(true);
    setProgressText("正在打断当前运行...");
    setError("");
    setPermissionNotice("");

    turnControllersRef.current.forEach((controller) => {
      detachedControllersRef.current.add(controller);
      if (!controller.signal.aborted) controller.abort();
    });
    turnControllersRef.current.clear();
    lastSendRef.current = null;
    setInFlightTurns([]);

    let abortedConversationId: string | null = null;
    try {
      if (targetConvId) {
        const result = await agentRuntimeApi.abortConversation(targetConvId);
        abortedConversationId = String(result.run?.conversation_id || targetConvId);
      } else if (targetRunId) {
        const result = await agentRuntimeApi.abort(targetRunId);
        // 新对话尚未拿到 conversation_id 时，abort 返回的 Run 仍带着服务端会话 id；
        // 用它续发，避免立即重发落到第二个会话、把第一轮已提交的工具结果孤立。
        abortedConversationId = String(result.run?.conversation_id || "");
      }
    } catch (err: any) {
      setRunActionPending(false);
      setProgressText("");
      setError(safeClientErrorMessage(err, "打断当前运行失败"));
      setInput((current) => current || rawInput);
      if (quoted) setQuote((current) => current ?? quoted);
      composerAttachments.restore(attachments);
      return;
    }

    setRunActionPending(false);
    setProgressText("");
    if (abortedConversationId) {
      currentConvRef.current = abortedConversationId;
      setConversationId(abortedConversationId);
      // 新对话首轮打断：conversationId 一旦变为非空，effectivePermissionMode 会改取
      // conversationPermissionMode；必须同步补上档位，否则 full 的红色安全提示会回退成 edit。
      setConversationPermissionMode((prev) => prev ?? modeAtInterrupt);
      setQueue((current) => rebindConversation(current, null, abortedConversationId));
    }
    activeRunIdRef.current = null;
    setActiveRunId(null);
    setActiveRun(null);
    setProvisionalPendingRunId(null);
    setAskSubmittingRunId(null);
    setReviewPending(0);
    await startTurn(content, attachments, {
      bypassDedup: true,
      draft: typed,
      restoreQuote: quoted,
      conversationIdOverride: abortedConversationId || undefined,
    });
  };

  const patchTurn = (turnId: string, patch: (turn: InFlightTurn) => InFlightTurn) => {
    setInFlightTurns((current) => current.map((turn) => (turn.id === turnId ? patch(turn) : turn)));
  };

  const startTurn = async (
    content: string,
    attachments: ComposerAttachment[] = [],
    options: {
      fromQueue?: boolean;
      bypassDedup?: boolean;
      jobId?: number | null;
      draft?: string;
      restoreQuote?: string | null;
      /** 打断旧 Run 后立即续发时，显式沿用服务端已有会话，避免 setState 尚未生效导致另建会话。 */
      conversationIdOverride?: string | null;
    } = {},
  ) => {
    if (!content) return;
    // 双击 / 连按回车防重：同一段文字 800ms 内只开一轮（队列与立即打断重发不走防重）。
    const now = Date.now();
    const last = lastSendRef.current;
    if (!options.bypassDedup && !options.fromQueue && last && last.content === content && now - last.at < 800) {
      composerAttachments.restore(attachments);
      return;
    }
    const sendToken = { content, at: now };
    lastSendRef.current = sendToken;
    const draft = options.draft ?? (content === ATTACHMENT_ONLY_MESSAGE && attachments.length > 0 ? "" : content);
    let currentConversationId = options.conversationIdOverride ?? conversationId;
    if (options.jobId && (!currentConversationId || !currentConversationId.startsWith(`conv_job_${options.jobId}_`))) {
      const existing = conversations.find((item) => item.job_id === options.jobId);
      currentConversationId = existing?.id || `conv_job_${options.jobId}_${Math.random().toString(16).slice(2, 14)}`;
      setConversationId(currentConversationId);
      if (jobLabels[options.jobId]) setConversationTitle(jobLabels[options.jobId]);
    }
    suppressResumePromptRef.current = true;
    setResumeCandidate(null);
    currentConvRef.current = currentConversationId;
    const turnId = "turn-" + now + "-" + ++turnSeqRef.current;
    const controller = new AbortController();
    turnControllersRef.current.set(turnId, controller);
    // 被导航分离到后台的流：结果只落在它自己的对话里，绝不写进当前界面。
    const isDetached = () => detachedControllersRef.current.has(controller) || controller.signal.aborted;
    let streamState = createInitialAgentStreamState();
    let sawTurnInputRequested = false;
    // 已经流出的正文 / 思考：Run 中断或失败时用它保留半截回答，完成时挂上思考过程。
    const streamed = { text: "", reasoning: "", reasoningStartedAt: 0, reasoningEndedAt: 0 };
    const deltaBatcher = createFrameBatcher<{ text: string; reasoning: string; at: number }>((items) => {
      if (isDetached()) return;
      const text = items.map((item) => item.text).join("");
      const reasoning = items.map((item) => item.reasoning).join("");
      const firstReasoning = items.find((item) => item.reasoning);
      const firstText = items.find((item) => item.text);
      if (firstReasoning && !streamed.reasoningStartedAt) streamed.reasoningStartedAt = firstReasoning.at;
      if (firstText && streamed.reasoningStartedAt && !streamed.reasoningEndedAt) streamed.reasoningEndedAt = firstText.at;
      const { reasoningStartedAt, reasoningEndedAt } = streamed;
      patchTurn(turnId, (turn) => ({
        ...turn,
        streamingText: turn.streamingText + text,
        reasoningText: (turn.reasoningText || "") + reasoning,
        reasoningStartedAt: reasoningStartedAt || undefined,
        reasoningEndedAt: reasoningEndedAt || undefined,
      }));
    });

    const sentAttachments: SentAttachment[] = attachments.map((item) => ({
      id: item.attachmentId,
      name: item.name,
      kind: item.kind,
    }));
    setMessages((prev) => [
      ...prev,
      { id: "user-" + turnId, role: "user", content, attachments: sentAttachments },
    ]);
    setInFlightTurns((current) => [
      ...current,
      { id: turnId, progressText: "正在发送...", streamingText: "", toolStream: streamState },
    ]);
    setError("");
    setTurnErrorPaused(false);
    setRetryConfirm(null);
    setPermissionNotice("");
    setCompactNotice("");
    let turnRunId: string | null = null;

    const modeAtStart = effectivePermissionModeRef.current;
    const choice = resolveComposerChoice(modelCatalog, composerOptions);
    try {
      const runtimeResponse = await agentRuntimeApi.start(
        {
          message: content,
          conversation_id: currentConversationId,
          llm_config_id: choice.service?.config_id ?? composerOptions.llmConfigId,
          model: choice.modelId,
          reasoning_effort: choice.reasoningEffort,
          initial_permission_mode: modeAtStart,
          sandbox: modeAtStart === "read_only" ? "read_only" : "workspace_write",
          attachments: sentAttachments.map((item) => item.id),
        },
        (event, data) => {
          if (isDetached()) return;
          const delta = event === "assistant.delta" || event === "message.delta"
            ? String(data?.payload?.delta || "")
            : "";
          const reasoningDelta = event === "reasoning.delta" ? String(data?.payload?.delta || "") : "";
          if (delta || reasoningDelta) {
            // 正文 / 思考增量每帧合并一次再更新界面。
            streamed.text += delta;
            streamed.reasoning += reasoningDelta;
            deltaBatcher.push({ text: delta, reasoning: reasoningDelta, at: Date.now() });
            return;
          }
          if (event === "assistant.delta" || event === "message.delta" || event === "reasoning.delta") return;
          deltaBatcher.flush();
          streamState = applyRuntimeToolEvent(streamState, event, data || {});
          const nextStream = streamState;
          const eventRunId = String(data?.run_id || "");
          if (eventRunId) {
            if (eventRunId !== activeRunIdRef.current) resetReviewUiForRunSwitch(eventRunId);
            turnRunId = eventRunId;
            activeRunIdRef.current = eventRunId;
            setActiveRunId(eventRunId);
          }
          if (event === "input.required" || event === "approval.requested") {
            sawTurnInputRequested = true;
            const pendingRunId = eventRunId || activeRunIdRef.current;
            if (pendingRunId) setProvisionalPendingRunId(pendingRunId);
            window.dispatchEvent(new Event("offeru-ask-refresh"));
          }
          const progress = progressForRuntimeEvent(event, data);
          const usage = contextUsageFromEvent(data);
          if (usage) setContextUsage(usage);
          const compacted = compactionNoticeFromEvent(data);
          if (compacted) {
            setCompactNotice(compacted.text);
            setContextUsage((prev) => (prev ? { ...prev, used: compacted.after, window: compacted.window || prev.window } : prev));
          }
          // 照 Tapnow：第一步工具开始，这一段思考就算结束（「已思考 1s」），不必等到正文出来。
          if ((event === "tool.started" || event === "runtime.tool_started") && streamed.reasoningStartedAt && !streamed.reasoningEndedAt) {
            streamed.reasoningEndedAt = Date.now();
          }
          const reasoningEndedAt = streamed.reasoningEndedAt || undefined;
          patchTurn(turnId, (turn) => ({
            ...turn,
            toolStream: nextStream,
            progressText: progress ?? turn.progressText,
            reasoningEndedAt: turn.reasoningStartedAt ? reasoningEndedAt : turn.reasoningEndedAt,
          }));
        },
        controller.signal,
      );
      if (isDetached()) return;
      const topLevelInputReq = (runtimeResponse as unknown as Record<string, unknown>).input_request;
      if (!runtimeResponse.ok) {
        const failedRunId = runtimeResponse.run.id;
        if (failedRunId !== activeRunIdRef.current) resetReviewUiForRunSwitch(failedRunId);
        turnRunId = failedRunId;
        activeRunIdRef.current = failedRunId;
        setActiveRunId(failedRunId);
        setActiveRun(runtimeResponse.run);
        if (sawTurnInputRequested || runRequiresUserInput(runtimeResponse.run, topLevelInputReq)) {
          setProvisionalPendingRunId(failedRunId);
        }
        if (runtimeResponse.conversation_id) {
          currentConvRef.current = runtimeResponse.conversation_id;
          setConversationId(runtimeResponse.conversation_id);
          if (!currentConversationId) {
            setConversationPermissionMode((prev) => prev ?? modeAtStart);
          }
        }
        throw Object.assign(new Error(runtimeResponse.errors?.join("；") || "内置助手执行失败"), { errorKind: runtimeResponse.error_kind });
      }
      deltaBatcher.flush();
      const response = toPanelResponse(runtimeResponse);
      const thinkingText = streamed.reasoning.trim();
      const settledStream = settleRunningTools(streamState);
      const assistantMessage: PanelMessage = {
        id: "assistant-" + turnId,
        role: "assistant",
        content: response.assistant_message,
        response,
        replyToPreview: runtimeResponse.reply_to_preview || undefined,
        thinking: thinkingText
          ? { text: thinkingText, ms: Math.max(0, (streamed.reasoningEndedAt || Date.now()) - (streamed.reasoningStartedAt || Date.now())) }
          : undefined,
        steps: Object.keys(settledStream.toolExecutions).length > 0 ? settledStream.toolExecutions : undefined,
        cards: runtimeResponse.cards,
      };
      if (response.conversation_id) {
        currentConvRef.current = response.conversation_id;
        setConversationId(response.conversation_id);
        // 新对话第一次保存：排在「新对话」下的消息跟过去，并保留首轮发送时的权限档位。
        if (!currentConversationId) {
          setConversationPermissionMode((prev) => prev ?? modeAtStart);
          setQueue((current) => rebindConversation(current, null, response.conversation_id!));
        } else if (options.conversationIdOverride) {
          // 打断首轮后立即续发时 override 已是服务端会话，但打断前排在「新对话」下的条目仍绑在 null。
          setQueue((current) => rebindConversation(current, null, response.conversation_id!));
        }
      }
      if (response.conversation_title) setConversationTitle(response.conversation_title);
      const completedRunId = runtimeResponse.run.id;
      const sameRun = activeRunIdRef.current === completedRunId;
      const needsInputFromResponse = sawTurnInputRequested
        || runRequiresUserInput(runtimeResponse.run, topLevelInputReq);
      if (!sameRun) resetReviewUiForRunSwitch(completedRunId);
      activeRunIdRef.current = completedRunId;
      setActiveRunId(completedRunId);
      setActiveRun(runtimeResponse.run);
      if (needsInputFromResponse) {
        setProvisionalPendingRunId(completedRunId);
        if (!sawTurnInputRequested) {
          window.dispatchEvent(new Event("offeru-ask-refresh"));
        }
      } else {
        // No pending input on the new run: a redirect / continuation created a fresh runId,
        // so any provisionally pending id from the previous run must not survive.
        setProvisionalPendingRunId(null);
        if (sameRun) {
          window.dispatchEvent(new Event("offeru-ask-refresh"));
        }
      }
      setMessages((prev) => [...prev, assistantMessage]);
      setToolStream(settledStream);
      refreshConversations();
    } catch (err: any) {
      deltaBatcher.cancel();
      if (isDetached()) return;
      if (err instanceof Error && err.name === "AbortError") return;
      if (isBusyConflictError(err)) {
        if (lastSendRef.current === sendToken) lastSendRef.current = null;
        const userMessageId = "user-" + turnId;
        setMessages((prev) => prev.filter((message) => message.id !== userMessageId));
        setError(safeClientErrorMessage(err, "OfferU 请求失败"));
        if (options.fromQueue) {
          setQueue((current) => enqueueFront(current, content, currentConversationId));
        } else {
          setInput((current) => current || draft);
          if (options.restoreQuote) setQuote((current) => current ?? options.restoreQuote!);
          composerAttachments.restore(attachments);
        }
        return;
      }
      // Run 中断 / 失败：已经流出来的文字和做过的步骤留在对话里（本地，标明没写完），
      // 报错卡片挂在这一轮自己的消息上，后续再有失败轮次也不会抹掉前面轮次的报错。
      const partial = partialReplyFrom(streamed.text, err);
      const settledStream = settleRunningTools(streamState);
      const failedSteps = Object.keys(settledStream.toolExecutions).length > 0 ? settledStream.toolExecutions : undefined;
      const partialId = "assistant-partial-" + turnId;
      const shown = safeClientErrorMessage(err, "OfferU 请求失败");
      const errorKindValue = typeof err?.errorKind === "string" ? err.errorKind : null;
      setTurnErrorPaused(true);
      setInput((current) => current || draft);
      if (options.restoreQuote) setQuote((current) => current ?? options.restoreQuote!);
      composerAttachments.restore(attachments);
      // 重试分流：这一轮有没有写入 / 外发（借 Iris agentErrorRetry 的闸门）。
      const executions = Object.values(streamState.toolExecutions);
      const turnFailure: FailedTurn = {
        error: shown,
        content,
        attachments,
        draft,
        restoreQuote: options.restoreQuote ?? null,
        runId: turnRunId,
        plan: retryPlanFor(executions),
        changeIds: extractTurnChanges(executions).writes.filter((row) => row.undoable).flatMap((row) => row.changeIds),
        messageIds: ["user-" + turnId, partialId],
        receiptId: partialId,
      };
      setMessages((prev) => [...prev, {
        id: partialId,
        role: "assistant",
        content: partial?.content ?? "",
        partial: partial?.partial ?? "failed",
        steps: failedSteps,
        turnError: {
          turnId,
          error: shown,
          errorKind: errorKindValue,
          failedTurn: turnFailure,
        },
      }]);
    } finally {
      deltaBatcher.cancel();
      detachedControllersRef.current.delete(controller);
      turnControllersRef.current.delete(turnId);
      setInFlightTurns((current) => current.filter((turn) => turn.id !== turnId));
    }
  };

  // 其他页面（如简历画布）交来的意图：每条直接开一个新 Run，可与其他 Run 并发。
  const startTurnRef = useRef(startTurn);
  startTurnRef.current = startTurn;
  useEffect(() => {
    const take = () => {
      for (const request of drainAgentCompose()) {
        // 同一时间只跑一个 Run：在跑、审批提交中或等用户确认时排队，等这轮结束后自动发。
        if (busyRef.current || approvalSubmittingRef.current || runNeedsUserRef.current) {
          setQueue((current) => enqueue(current, request.message, currentConvRef.current));
        } else {
          void startTurnRef.current(request.message, [], { jobId: request.jobId });
        }
      }
    };
    take();
    window.addEventListener(AGENT_COMPOSE_EVENT, take);
    return () => window.removeEventListener(AGENT_COMPOSE_EVENT, take);
  }, []);

  // 这一轮结束（且不在切换加载、不在等用户、没有报错）→ 发队列里下一条本次排的消息。
  useEffect(() => {
    if (loading || loadingConversationId !== null || runNeedsUser || error || turnErrorPaused) return;
    const next = nextArmed(queue, conversationId);
    if (!next) return;
    setQueue((current) => removeQueued(current, next.id));
    void startTurnRef.current(next.text, [], { fromQueue: true });
  }, [loading, loadingConversationId, runNeedsUser, error, turnErrorPaused, queue, conversationId]);

  /**
   * D-2：切换或新建对话只把当前流"分离"到后台，不中断 Run，也不取消等用户处理的 Run。
   * 等待中的 Run 已持久化，可在历史对话或切换回原对话继续处理。
   */
  const detachActiveStream = () => {
    turnControllersRef.current.forEach((controller) => {
      if (!controller.signal.aborted) detachedControllersRef.current.add(controller);
    });
    turnControllersRef.current.clear();
    abortFollowStreams();
    setTurnErrorPaused(false);
    setRetryConfirm(null);
    lastSendRef.current = null;
    setInFlightTurns([]);
  };

  const startNewConversation = () => {
    suppressResumePromptRef.current = true;
    setResumeCandidate(null);
    detachActiveStream();
    currentConvRef.current = null;
    setLoadingConversationId(null);
    newConvPermOverriddenRef.current = false;
    setConversationPermissionMode(null);
    setNewConversationPermissionMode(globalDefaultPermissionMode);
    setPermissionNotice("");
    setToolStream(createInitialAgentStreamState());
    setContextUsage(null);
    setCompactNotice("");
    setConversationId(null);
    setConversationTitle("新对话");
    activeRunIdRef.current = null;
    setActiveRunId(null);
    setActiveRun(null);
    setProvisionalPendingRunId(null);
    setAskSubmittingRunId(null);
    setReviewPending(0);
    setTerminalCards({});
    setPendingRefreshTick((n) => n + 1);
    setHistoryOpen(false);
    setMessages([
      {
        id: `welcome-${Date.now()}`,
        role: "assistant",
        content: "新对话已开始，直接描述你的求职任务。",
      },
    ]);
    void syncGlobalDefaultPermission();
  };

  /**
   * 切回运行中的对话（Codex「Rejoining a running thread」）：历史事件回放完后，按最后一个 sequence
   * 跟 GET …/events/stream?after_sequence=（后端 routes/agent.ts followResponse），把实时文字和工具步骤接回来。
   * 只旁观不驱动 Run：切走时 abortFollowStreams() 断开；断开后到的事件一律丢掉，不写进别的对话。
   */
  const followRunningRun = (
    convId: string,
    run: AgentRunRecord,
    replay: { toolStream: AgentStreamState; text: string; nextDeltaIndex: number; lastSequence: number },
  ) => {
    const turnId = "follow-" + run.id + "-" + ++turnSeqRef.current;
    const controller = new AbortController();
    followControllersRef.current.set(turnId, controller);
    const live = () => !controller.signal.aborted && currentConvRef.current === convId;
    let streamState = replay.toolStream;
    let streamedText = replay.text;
    const deltaBatcher = createFrameBatcher<string>((items) => {
      if (!live()) return;
      const text = items.join("");
      patchTurn(turnId, (turn) => ({ ...turn, streamingText: turn.streamingText + text }));
    });
    activeRunIdRef.current = run.id;
    setActiveRunId(run.id);
    setInFlightTurns((current) => [
      ...current,
      { id: turnId, progressText: "正在继续处理...", streamingText: replay.text, toolStream: streamState },
    ]);
    void agentRuntimeApi.follow(run.id, replay.lastSequence, (event, data) => {
      if (!live()) return;
      if (event === "assistant.delta" || event === "message.delta") {
        const delta = String(data?.payload?.delta || "");
        streamedText += delta;
        if (delta) deltaBatcher.push(delta);
        return;
      }
      if (event === "reasoning.delta") return;
      deltaBatcher.flush();
      streamState = applyRuntimeToolEvent(streamState, event, data || {});
      const nextStream = streamState;
      const progress = progressForRuntimeEvent(event, data);
      const usage = contextUsageFromEvent(data);
      if (usage) setContextUsage(usage);
      if (event === "input.required" || event === "approval.requested") {
        setProvisionalPendingRunId(run.id);
        window.dispatchEvent(new Event("offeru-ask-refresh"));
      }
      patchTurn(turnId, (turn) => ({ ...turn, toolStream: nextStream, progressText: progress ?? turn.progressText }));
    }, controller.signal, { nextDeltaIndex: replay.nextDeltaIndex })
      .then((response) => {
        if (!live()) return;
        deltaBatcher.flush();
        setActiveRun(response.run);
        const settledStream = settleRunningTools(streamState, { endedAt: Date.parse(response.run?.updated_at || "") || Date.now() });
        setToolStream(settledStream);
        const steps = Object.keys(settledStream.toolExecutions).length > 0 ? settledStream.toolExecutions : undefined;
        if (response.ok) {
          const panelResponse = toPanelResponse(response);
          setMessages((prev) => [...prev, {
            id: "assistant-" + turnId,
            role: "assistant",
            content: response.assistant_message,
            response: panelResponse,
            steps,
          }]);
          if (runRequiresUserInput(response.run, (response as unknown as Record<string, unknown>).input_request)) {
            setProvisionalPendingRunId(response.run.id);
          }
        } else {
          const cancelled = response.run.status === "cancelled";
          const shown = !cancelled ? (response.errors?.join("；") || "内置助手执行失败") : "";
          if (streamedText.trim() || steps || !cancelled) {
            setMessages((prev) => [...prev, {
              id: "assistant-partial-" + turnId,
              role: "assistant",
              content: streamedText.trim(),
              partial: cancelled ? "cancelled" : "failed",
              steps,
              ...(!cancelled
                ? {
                    turnError: {
                      turnId,
                      error: shown,
                      errorKind: response.error_kind ?? null,
                    },
                  }
                : {}),
            }]);
          }
          if (!cancelled) setTurnErrorPaused(true);
        }
        void refreshConversations();
      })
      .catch((err: unknown) => {
        deltaBatcher.cancel();
        if (!live() || (err instanceof Error && err.name === "AbortError")) return;
        setError(safeClientErrorMessage(err, "接回运行中的对话失败"));
      })
      .finally(() => {
        deltaBatcher.cancel();
        followControllersRef.current.delete(turnId);
        if (!controller.signal.aborted) setInFlightTurns((current) => current.filter((turn) => turn.id !== turnId));
      });
  };

  const loadConversation = async (id: string) => {
    suppressResumePromptRef.current = true;
    setResumeCandidate(null);
    detachActiveStream();
    currentConvRef.current = id;
    setLoadingConversationId(id);
    setError("");
    setPermissionNotice("");
    setConversationPermissionMode(null);
    setHistoryOpen(false);
    setToolStream(createInitialAgentStreamState());
    if (id !== conversationId) { setContextUsage(null); setCompactNotice(""); }
    void agentRuntimeApi
      .getConversationPermissionMode(id)
      .then((perm) => {
        if (currentConvRef.current !== id) return;
        setConversationPermissionMode(isPermissionMode(perm?.permission_mode) ? perm.permission_mode : "edit");
      })
      .catch(() => {
        if (currentConvRef.current === id) setConversationPermissionMode("edit");
      });
    try {
      const conversation = await agentSupportApi.conversation(id);
      if (currentConvRef.current !== id) return;
      setConversationId(conversation.id);
      setConversationTitle(conversation.title || "历史对话");
      activeRunIdRef.current = null;
      setActiveRunId(null);
      setActiveRun(null);
      setProvisionalPendingRunId(null);
      setAskSubmittingRunId(null);
      setReviewPending(0);
      setTerminalCards({});
      setMessages(
        (conversation.messages || []).map((message, index) => ({
          id: `${conversation.id}-${index}`,
          role: message.role,
          content: message.content,
          attachments: message.role === "user" ? message.attachments : undefined,
          replyToPreview: message.role === "assistant" ? message.reply_to_preview : undefined,
          notificationId: message.notification_id,
          cards: message.role === "assistant" ? message.cards : undefined,
        }))
      );
      const runResult = await agentRuntimeApi.runs({
        conversation_id: conversation.id,
        limit: 1,
      });
      if (currentConvRef.current !== id) return;
      const latestRun = runResult.runs[0];
      setActiveRun(latestRun || null);
      const stillRunning = Boolean(latestRun)
        && OTHER_RUNNING_STATUSES.has(String(latestRun!.status || ""))
        && !runRequiresUserInput(latestRun);
      let replay: { toolStream: AgentStreamState; text: string; nextDeltaIndex: number; lastSequence: number } | null = null;
      if (latestRun) {
        try {
          // 回放全部历史事件（分页），最后一个 sequence 是接实时流的游标。
          const events: Awaited<ReturnType<typeof agentRuntimeApi.events>>["events"] = [];
          let after = 0;
          for (let page = 0; page < 10; page += 1) {
            const history = await agentRuntimeApi.events(latestRun.id, after, AbortSignal.timeout(5000));
            events.push(...history.events);
            const nextAfter = Number(history.last_sequence) || after;
            if (history.events.length < 200 || nextAfter <= after) { after = nextAfter; break; }
            after = nextAfter;
          }
          if (currentConvRef.current === id) {
            let replayedTools = events.reduce(
              (state, event) => applyRuntimeToolEvent(state, event.type, event), createInitialAgentStreamState(),
            );
            if (!stillRunning) {
              replayedTools = settleRunningTools(replayedTools, { endedAt: Date.parse(latestRun!.updated_at || "") || Date.now() });
            }
            const replayedText = replayAssistantText(events);
            replay = { toolStream: replayedTools, ...replayedText, lastSequence: after };
            if (!stillRunning) setToolStream(replayedTools);
            // 用量环只在跑的时候从事件里拿；读历史对话时用最近一次 Run 的最后一条用量补上。
            const usage = latestContextUsage(events);
            if (usage) setContextUsage(usage);
          }
        } catch { /* Keep the saved conversation visible if event history is unavailable. */ }
      }
      if (currentConvRef.current !== id) return;
      if (latestRun) {
        activeRunIdRef.current = latestRun.id;
        setActiveRunId(latestRun.id);
        setProvisionalPendingRunId(runRequiresUserInput(latestRun) ? latestRun.id : null);
        if (stillRunning) {
          followRunningRun(id, latestRun, replay ?? { toolStream: createInitialAgentStreamState(), text: "", nextDeltaIndex: 0, lastSequence: Number(latestRun.event_sequence) || 0 });
        }
      }
      setPendingRefreshTick((n) => n + 1);
    } catch (err: any) {
      if (currentConvRef.current === id) {
        setError(safeClientErrorMessage(err, "加载历史对话失败"));
      }
    } finally {
      if (currentConvRef.current === id) {
        setLoadingConversationId((prev) => (prev === id ? null : prev));
      }
    }
  };

  useEffect(() => {
    if (!conversationId) {
      setBackgroundPendingIds([]);
      setBackgroundFailure("");
      setBackgroundFailureTaskId("");
      backgroundHadPendingRef.current = false;
      return;
    }
    let cancelled = false;
    let timer: number | null = null;
    const poll = async () => {
      try {
        const result = await careerOsApi.backgroundTasks({
          conversation_id: conversationId,
          kind: "job_acquisition",
          limit: 10,
        });
        if (cancelled) return;
        setBackgroundPendingIds(result.pending_task_ids);
        setBackgroundFailure(result.latest_notification_failure?.error || "");
        setBackgroundFailureTaskId(result.latest_notification_failure?.task_id || "");
        if (result.has_pending) {
          backgroundHadPendingRef.current = true;
          if (timer === null) {
            timer = window.setInterval(() => { void poll(); }, 2500);
          }
        } else {
          if (timer !== null) {
            window.clearInterval(timer);
            timer = null;
          }
          if (backgroundHadPendingRef.current && !loading && inFlightTurns.length === 0) {
            backgroundHadPendingRef.current = false;
            void loadConversation(conversationId);
          }
        }
      } catch {
        // Keep the current conversation visible; the next tick retries.
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearInterval(timer);
    };
  }, [conversationId, loading, inFlightTurns.length]);

  useEffect(() => {
    let cancelled = false;
    const convSnapshot = conversationId;
    const titleById = new Map(conversations.map((item) => [item.id, item.title || "历史对话"]));
    const refreshOtherConversations = async () => {
      try {
        const result = await agentRuntimeApi.runs({ limit: 50 });
        if (cancelled || currentConvRef.current !== convSnapshot) return;
        const latestByConv = new Map<string, AgentRunRecord>();
        for (const run of result.runs || []) {
          const cid = String(run.conversation_id || "").trim();
          if (!cid || cid === convSnapshot || deletedConversationIdsRef.current.has(cid)) continue;
          const prev = latestByConv.get(cid);
          if (!prev || String(run.updated_at || "") > String(prev.updated_at || "")) {
            latestByConv.set(cid, run);
          }
        }
        const pending: OtherConversationNotice[] = [];
        const running: Array<{ conversationId: string; title: string }> = [];
        for (const [cid, run] of latestByConv) {
          const title = titleById.get(cid) || "其他对话";
          if (isValidOtherPendingRun(run)) {
            const inputReq = (run.final_result?.input_request ?? null) as Record<string, unknown> | null;
            const kind = inputReq?.kind === "approval" ? "approval" : inputReq?.kind === "ask" ? "ask" : "input";
            pending.push({ conversationId: cid, title, kind });
          } else if (OTHER_RUNNING_STATUSES.has(String(run.status || ""))) {
            running.push({ conversationId: cid, title });
          }
        }
        setOtherPendingRuns(pending);
        setOtherRunningRuns(running);
      } catch {
        if (!cancelled) {
          setOtherPendingRuns([]);
          setOtherRunningRuns([]);
        }
      }
    };
    void refreshOtherConversations();
    return () => {
      cancelled = true;
    };
  }, [conversationId, conversations, pendingRefreshTick]);

  useEffect(() => {
    if (conversationId || conversations.length === 0 || suppressResumePromptRef.current) return;
    let cancelled = false;
    const findLatestActiveRun = async () => {
      const latestConversation = conversations[0];
      try {
        const result = await agentRuntimeApi.runs({
          conversation_id: latestConversation.id,
          limit: 1,
        });
        const latestRun = result.runs[0];
        if (!cancelled && !suppressResumePromptRef.current && latestRun
          && RESUMABLE_RUN_STATUSES.has(latestRun.status)) {
          setResumeCandidate({
            conversationId: latestConversation.id,
            conversationTitle: latestConversation.title || "历史对话",
            runId: latestRun.id,
            status: latestRun.status,
          });
        }
      } catch {
        // Keep the new conversation available if persisted Run state cannot be read.
      }
    };
    void findLatestActiveRun();
    return () => {
      cancelled = true;
    };
  }, [conversationId, conversations]);

  useEffect(() => {
    let disposed = false;
    let refreshSequence = 0;
    const handleRunReviewRefresh = (event: Event) => {
      const detail = (event as CustomEvent<{ run_id?: string; continuation_message?: string }>).detail;
      const runId = String(detail?.run_id || "");
      const continuationMessage = String(detail?.continuation_message || "");
      if (!runId || runId !== activeRunIdRef.current) return;
      const targetConversationId = currentConvRef.current;
      if (!targetConversationId) {
        if (continuationMessage.trim()) {
          setMessages((current) => appendContinuationFallback(current, continuationMessage, runId));
        }
        return;
      }
      const sequence = ++refreshSequence;
      void (async () => {
        try {
          const { run } = await agentRuntimeApi.run(runId);
          if (
            disposed
            || sequence !== refreshSequence
            || currentConvRef.current !== targetConversationId
            || run.id !== runId
          ) return;
          setActiveRun(run);
          if (runRequiresUserInput(run)) {
            setProvisionalPendingRunId(run.id);
          }

          const conversation = await agentSupportApi.conversation(targetConversationId);
          if (
            disposed
            || sequence !== refreshSequence
            || currentConvRef.current !== targetConversationId
          ) return;
          setMessages((current) =>
            mergePersistedReviewMessages(
              current,
              conversation.messages || [],
              targetConversationId,
              continuationMessage,
              runId,
            ),
          );
        } catch {
          if (
            !disposed
            && sequence === refreshSequence
            && currentConvRef.current === targetConversationId
            && continuationMessage.trim()
          ) {
            setMessages((current) => appendContinuationFallback(current, continuationMessage, runId));
          }
        }
      })();
    };
    window.addEventListener("offeru-run-review-refresh", handleRunReviewRefresh);
    return () => {
      disposed = true;
      refreshSequence += 1;
      window.removeEventListener("offeru-run-review-refresh", handleRunReviewRefresh);
    };
  }, [activeRunId]);

  /** 整轮重试（这一轮没有写入 / 外发）：拿掉失败的那一轮，原话 + 引用 + 附件原样重发。 */
  const retryFailedTurn = async (turn: FailedTurn, turnId: string) => {
    const dropIds = new Set(turn.messageIds);
    setMessages((prev) => prev.filter((message) => !dropIds.has(message.id)));
    setInput((current) => (current.trim() === turn.draft.trim() ? "" : current));
    if (turn.restoreQuote) setQuote((current) => (current === turn.restoreQuote ? null : current));
    for (const item of turn.attachments) composerAttachments.remove(item.localId);
    setTurnErrorPaused(false);
    setRetryConfirm((current) => (current?.turnId === turnId ? null : current));
    setError("");
    await startTurn(turn.content, turn.attachments, { bypassDedup: true, draft: turn.draft, restoreQuote: turn.restoreQuote });
  };

  /** 先撤销再重试：预览这一轮的写入（之后又被改过会提示），确认后倒序撤销，再整轮重试。 */
  const askUndoThenRetry = async (turn: FailedTurn, turnId: string) => {
    setRetryBusy(true);
    try {
      const { warn, notes } = await previewUndo(turn.changeIds);
      setRetryConfirm({ turnId, warn, message: [`会先撤销这一轮的 ${turn.plan.kind === "guarded" ? turn.plan.writes : 0} 处改动（按倒序），再把这句话重发一遍。`, ...notes].join(" ") });
    } catch (err: any) {
      setError(safeClientErrorMessage(err, "没能预览撤销"));
    } finally {
      setRetryBusy(false);
    }
  };
  const confirmUndoThenRetry = async (turn: FailedTurn, turnId: string) => {
    setRetryBusy(true);
    try {
      await undoChanges(turn.changeIds);
    } catch (err: any) {
      setRetryBusy(false);
      setRetryConfirm((current) => (current?.turnId === turnId ? null : current));
      setError(safeClientErrorMessage(err, "撤销失败，没有重试"));
      return;
    }
    setRetryBusy(false);
    await retryFailedTurn(turn, turnId);
  };

  /** 从断点继续：POST /runs/:id/resume，从持久化的 Agent Session 接着跑，已提交的写入不重放。 */
  const resumeFailedTurn = async (turn: FailedTurn, turnId: string) => {
    if (!turn.runId) return;
    const targetConvId = currentConvRef.current;
    setRetryBusy(true);
    setRunActionPending(true);
    setProgressText("正在从断点继续...");
    setRetryConfirm((current) => (current?.turnId === turnId ? null : current));
    try {
      const result = await agentRuntimeApi.resume(turn.runId);
      if (currentConvRef.current !== targetConvId) return;
      if (!result.ok) throw new Error(result.errors?.join("；") || "从断点继续没成功");
      setTurnErrorPaused(false);
      setError("");
      setInput((current) => (current.trim() === turn.draft.trim() ? "" : current));
      for (const item of turn.attachments) composerAttachments.remove(item.localId);
      setActiveRun(result.run);
      setMessages((prev) => [
        ...prev.map((message) => (message.turnError?.turnId === turnId ? { ...message, turnError: undefined } : message)),
        {
          id: "assistant-resume-" + turn.runId + "-" + ++turnSeqRef.current,
          role: "assistant",
          content: result.assistant_message,
          response: toPanelResponse(result),
        },
      ]);
      void refreshConversations();
    } catch (err: any) {
      const shown = safeClientErrorMessage(err, "从断点继续没成功");
      setTurnErrorPaused(true);
      setMessages((prev) => prev.map((message) => (
        message.turnError?.turnId === turnId
          ? {
              ...message,
              turnError: {
                ...message.turnError,
                error: shown,
                failedTurn: message.turnError.failedTurn ? { ...message.turnError.failedTurn, error: shown } : undefined,
              },
            }
          : message
      )));
    } finally {
      setRetryBusy(false);
      setRunActionPending(false);
      setProgressText("");
    }
  };

  /** 这个对话现在有没有 Run 在跑（删除确认用；当前对话以本地状态为准）。 */
  const conversationIsRunning = useCallback(async (id: string) => {
    if (id === currentConvRef.current && busyRef.current) return true;
    try {
      const latest = (await agentRuntimeApi.runs({ conversation_id: id, limit: 1 })).runs[0];
      return Boolean(latest && OTHER_RUNNING_STATUSES.has(String(latest.status || "")));
    } catch {
      return false;
    }
  }, []);

  /** 删除对话（历史列表里已确认过）：有 Run 在跑先停，停不下来就不删。 */
  const removeConversation = async (id: string) => {
    setError("");
    try {
      if (await conversationIsRunning(id)) await agentRuntimeApi.abortConversation(id);
      await agentSupportApi.deleteConversation(id);
      deletedConversationIdsRef.current.add(id);
      if (conversationId === id) await startNewConversation();
      await refreshConversations();
    } catch (err: any) {
      setError(safeClientErrorMessage(err, "删除历史对话失败"));
    }
  };

  const handleAskPendingStateChange = useCallback(
    (state: { pending: number; runId: string; authoritative: boolean; submitting?: boolean }) => {
      if (state.runId !== activeRunIdRef.current) return;
      setReviewPending(state.pending);
      const isSubmitting = Boolean(state.submitting);
      setAskSubmittingRunId(isSubmitting ? state.runId : null);
      if (state.pending > 0 || isSubmitting) {
        setProvisionalPendingRunId(state.runId);
        return;
      }
      if (state.authoritative) {
        setProvisionalPendingRunId((prev) => (prev === state.runId ? null : prev));
        setActiveRun((prev) => (prev && prev.id === state.runId ? clearRunPendingInputFlag(prev) : prev));
      }
    },
    [],
  );

  // Ask / 确认卡回答落地后刷新同一 Run 并同步对话记录（含 continuation 兜底）。
  const handleReviewChanged = (result: AgentInputAnswerResult) => {
    const runRecord = result.run as AgentRunRecord | undefined;
    const continuation = result.continuation as
      | { assistant_message?: unknown; input_request?: unknown; ok?: unknown; error?: unknown }
      | undefined;
    const continuationInputReq = continuation?.input_request;
    const continuationFailed = continuation?.ok === false || runRecord?.status === "failed";
    const resolvedRunId = runRecord?.id || activeRunIdRef.current || activeRunId;
    const resolvedConversationId = String(runRecord?.conversation_id || "").trim();
    const activeConversationId = String(currentConvRef.current || "").trim();
    const switchedConversation = Boolean(resolvedConversationId && activeConversationId)
      && resolvedConversationId !== activeConversationId;
    // 用户在确认卡提交期间切走（新对话 / 其他对话）后，旧 Run 的 answer 响应不能再写当前界面：
    // 只刷新侧栏的「其他对话待处理」提示，消息、activeRun、错误都留给仍打开该对话的视图。
    if (!resolvedRunId || resolvedRunId !== activeRunIdRef.current || switchedConversation) {
      setPendingRefreshTick((n) => n + 1);
      return;
    }
    const stillNeedsInput = runRequiresUserInput(runRecord ?? null, continuationInputReq);
    if (continuationFailed) {
      const shown = String(
        continuation?.error
        || result.errors?.join("；")
        || runRecord?.failure_reason
        || "操作确认后继续执行失败",
      );
      setError(shown);
      const kind = runRecord?.final_result?.error_kind;
      setErrorKind(typeof kind === "string" ? { message: shown, kind } : null);
    }
    if (runRecord) {
      setActiveRun(runRecord);
    } else if (!stillNeedsInput && resolvedRunId) {
      setActiveRun((prev) => (prev && prev.id === resolvedRunId ? clearRunPendingInputFlag(prev) : prev));
    }
    if (resolvedRunId) {
      if (stillNeedsInput) {
        setProvisionalPendingRunId(resolvedRunId);
      } else if (runRecord && !continuationFailed) {
        setProvisionalPendingRunId((prev) => (prev === resolvedRunId ? null : prev));
      }
    }
    setPendingRefreshTick((n) => n + 1);
    const continuationMessage = String(continuation?.assistant_message || "");
    const runId = resolvedRunId;
    if (!currentConvRef.current || !runId) {
      if (continuationMessage.trim()) {
        setMessages((current) => appendContinuationFallback(current, continuationMessage, runId || "run"));
      }
      return;
    }
    window.dispatchEvent(
      new CustomEvent("offeru-run-review-refresh", {
        detail: { run_id: runId, continuation_message: continuationMessage },
      }),
    );
  };

  // 提醒和「接下来可以」每轮都会重算，只跟在最新一条回复下面，旧回复不重复贴。
  const guidanceMessageId = messages.reduce<string | undefined>((last, item) => (item.response ? item.id : last), undefined);

  const runningConversationIds = new Set([
    ...otherRunningRuns.map((item) => item.conversationId),
    ...(conversationId && loading ? [conversationId] : []),
  ]);

  const lastAssistantIndex = messages.reduce((last, message, index) => (message.role === "assistant" && message.id !== "welcome" ? index : last), -1);
  return (
    <div className="offeru-agent-panel flex h-full min-h-0 flex-col" onKeyDown={onPanelKeyDown}>
      <div className="agent-head">
        <span className="agent-head-mark" aria-hidden><Sparkles size={14} strokeWidth={2} /></span>
        <button
          type="button"
          onClick={() => setHistoryOpen((value) => !value)}
          className="agent-head-title"
          title="历史对话"
          aria-expanded={historyOpen}
        >
          <span className="truncate">{conversationTitle || "新对话"}</span>
          <ChevronDown size={13} className={"agent-head-chevron" + (historyOpen ? " is-open" : "")} />
        </button>
        <div className="agent-head-actions">
          <button
            type="button"
            className="agent-head-button"
            aria-label="记忆与偏好"
            title="记忆与偏好 · 输入 /memory"
            onClick={() => setMemoryOpen(true)}
          >
            <Brain size={15} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="agent-head-button"
            aria-label="技能与进化"
            title="Skill Hub · 输入 /skills"
            onClick={() => setSkillHubOpen(true)}
          >
            <Library size={15} strokeWidth={2} />
          </button>
          <Menu align="end" label="对话操作" items={[
            { label: "新对话", icon: <Plus size={15} />, onSelect: startNewConversation },
            { label: "历史对话", icon: <History size={15} />, onSelect: () => { void refreshConversations(); setHistoryOpen(true); } },
            { label: "记忆与偏好", icon: <Brain size={15} />, onSelect: () => setMemoryOpen(true) },
            { label: "Skill Hub · 技能进化", icon: <Library size={15} />, onSelect: () => setSkillHubOpen(true) },
            ...(onToggleDock ? [{ label: docked ? "改为浮动卡片" : "改为贴边面板", icon: <PanelRight size={15} />, onSelect: onToggleDock }] : []),
          ]} trigger={
            <button type="button" className="agent-head-button" aria-label="更多" title="更多">
              <MoreHorizontal size={16} strokeWidth={2} />
            </button>
          } />
          {onClose && (
            <button type="button" className="agent-head-button" aria-label="收起 OfferU" title="收起" onClick={onClose}>
              <X size={16} strokeWidth={2} />
            </button>
          )}
        </div>
      </div>

      {activeProjectJobId && Boolean(onClose) && (
        <div className="flex items-center justify-between gap-2 px-3.5 pb-1" data-testid="agent-project-bar">
          <Link href={`/jobs/${activeProjectJobId}`} className="inline-flex items-center gap-1.5 hover:opacity-85">
            <Pill tone="purple">项目：{jobLabels[activeProjectJobId] || `岗位 #${activeProjectJobId}`}</Pill>
          </Link>
        </div>
      )}

      {historyOpen && (
        <>
        <div className="fixed inset-0 z-20" aria-hidden onClick={() => setHistoryOpen(false)} />
        <AgentHistoryList
          conversations={conversations}
          currentId={conversationId}
          jobLabels={jobLabels}
          onOpen={(id) => { void loadConversation(id); }}
          onDelete={(id) => { void removeConversation(id); }}
          runningIds={runningConversationIds}
          isRunning={conversationIsRunning}
          onNew={startNewConversation}
          onClose={() => { setHistoryOpen(false); composerInputRef.current?.focus(); }}
        />
        </>
      )}

      {resumeCandidate && !conversationId && (
        <div role="status" className="agent-notice px-3 py-2.5">
          <p className="text-[12px] font-semibold text-[var(--foreground)]">上次任务仍在等待处理</p>
          <p className="mt-0.5 text-[11px] leading-4 text-[var(--foreground-soft)]">
            {resumeCandidate.conversationTitle} · {resumeCandidate.status}。你可以先继续查看，也可以留到稍后。
          </p>
          <div className="mt-2 flex gap-1.5">
            <button
              type="button"
              onClick={() => { void loadConversation(resumeCandidate.conversationId); }}
              className="bauhaus-button bauhaus-button-red !min-h-8 !flex-1 !justify-center !py-1 !text-[11px]"
            >
              继续上次任务
            </button>
            <button
              type="button"
              onClick={() => {
                suppressResumePromptRef.current = true;
                setResumeCandidate(null);
              }}
              className="bauhaus-button bauhaus-button-outline !min-h-8 !flex-1 !justify-center !py-1 !text-[11px]"
            >
              稍后
            </button>
          </div>
        </div>
      )}

      {/* 消息流 */}
      <div className="agent-thread-wrap">
      <div ref={scrollRef} onScroll={onThreadScroll} className="agent-thread custom-scrollbar min-h-0 flex-1 overflow-y-auto px-3 py-4">
        <div className="space-y-4">
          {messages.map((message, index) => (
            <PanelMessageBubble key={message.id} message={message}
              cards={message.cards?.filter((card) => cardOwners.get(cardKey(card)) === message.id)}
              activeCardKey={reviewPending === 0 ? latestPendingCardKey : null}
              onCardTerminalChange={handleCardTerminal}
              fallbackSteps={inFlightTurns.length === 0 && index === lastAssistantIndex && !message.steps && !message.partial && !message.turnError ? toolStream.toolExecutions : undefined} showGuidance={message.id === guidanceMessageId} onSuggestion={sendMessage}
              turnIndex={message.role === "user" ? turnIndexById.get(message.id) : undefined}
              onQuote={quoteIntoComposer}
              onBranch={conversationId && canBranchFrom(message) ? () => { void branchFromMessage(message); } : undefined}
              branchDisabled={branching || inFlightTurns.length > 0}
              alone={messages.length === 1 && inFlightTurns.length === 0}
              loading={loading}
              retryBusy={retryBusy}
              retryConfirm={retryConfirm}
              onRetryTurn={retryFailedTurn}
              onAskUndoThenRetry={askUndoThenRetry}
              onConfirmUndoThenRetry={confirmUndoThenRetry}
              onCancelRetryConfirm={() => setRetryConfirm(null)}
              onResumeTurn={resumeFailedTurn} />
          ))}
          {inFlightTurns.map((turn) => {
            const toolRunning = Object.values(turn.toolStream.toolExecutions).some((tool) => tool.status === "running");
            const thinkingRow = turn.reasoningText && turn.reasoningStartedAt
              ? <AgentThinkingBlock text={turn.reasoningText} startedAt={turn.reasoningStartedAt} endedAt={turn.reasoningEndedAt ?? null} />
              : null;
            return (
              <div key={turn.id} id={"agent-turn-" + turn.id} data-testid="agent-inflight-turn" className="space-y-2">
                {/* 照 Tapnow：思考 + 工具是一组，放在这一轮正文前面；跑的时候展开。 */}
                <ToolExecutionList executions={turn.toolStream.toolExecutions} thinking={thinkingRow} live />
                {turn.streamingText && (
                  <div className="agent-msg agent-msg-assistant">
                    <AgentMarkdown text={turn.streamingText} streaming />
                  </div>
                )}
                {/* 还没思考、没工具、没正文时，只有一行灰色「思考中…」。 */}
                {!toolRunning && !thinkingRow && !turn.streamingText && (
                  <AgentRunPill text={turn.progressText} />
                )}
              </div>
            );
          })}
          {inFlightTurns.length === 0 && (
            <>
              <AgentOutputPanels
                executions={toolStream.toolExecutions}
                managedEntityIds={managedCards}
                onPrompt={(prompt, jobId) => { void sendMessage(prompt, jobId); }}
              />
            </>
          )}
          {runActionPending && (
            <AgentRunPill text={progressText} />
          )}
          {activeRunId && (
            <div data-testid="agent-ask-panel">
              <AgentAskPanel
                key={activeRunId}
                runId={activeRunId}
                busy={loading}
                onAnswered={handleReviewChanged}
                onPendingStateChange={handleAskPendingStateChange}
              />
            </div>
          )}
        </div>
      </div>
      {turns.length >= 3 && (
        <AgentTurnTimeline ref={timelineRef} scrollerRef={scrollRef} turns={turns} onJump={() => { stickRef.current = false; }} />
      )}
      <AgentScrollToLatest visible={awayFromBottom} onClick={scrollToLatest} />
      <AgentImageViewer />
      <AgentSkillHub
        open={skillHubOpen}
        onOpenChange={setSkillHubOpen}
        permissionMode={effectivePermissionMode}
        onPermissionModeChange={applyPermissionModeChange}
        onTry={fillComposer}
      />
      <FullPermissionConfirmDialog
        open={fullPermissionDialogOpen}
        onCancel={() => setFullPermissionDialogOpen(false)}
        onConfirm={() => {
          setFullPermissionDialogOpen(false);
          void applyPermissionModeChange("full");
        }}
      />
      <AgentMemoryDialog open={memoryOpen} onOpenChange={setMemoryOpen} />
      </div>

      {otherPendingRuns.length > 0 && (
        <div
          role="status"
          data-testid="agent-other-pending-notice"
          className="agent-notice px-3 py-2 text-[length:var(--agent-fs-xs)] text-[var(--foreground-soft)]"
        >
          {(() => {
            const hasApproval = otherPendingRuns.some((item) => item.kind === "approval");
            const hasAsk = otherPendingRuns.some((item) => item.kind === "ask");
            const kindLabel = hasApproval && !hasAsk ? "确认卡" : !hasApproval && hasAsk ? "提问" : "确认卡/提问";
            const titles = otherPendingRuns.slice(0, 3).map((item) => `「${item.title}」`).join("、")
              + (otherPendingRuns.length > 3 ? ` 等 ${otherPendingRuns.length} 个对话` : "");
            return `其他对话（${titles}）有待处理的${kindLabel}，切换到对应对话即可处理。`;
          })()}
        </div>
      )}

      {(() => {
        const visibleRunning = !conversationId && resumeCandidate
          ? otherRunningRuns.filter((item) => item.conversationId !== resumeCandidate.conversationId)
          : otherRunningRuns;
        if (visibleRunning.length === 0) return null;
        const titles = visibleRunning.slice(0, 3).map((item) => `「${item.title}」`).join("、")
          + (visibleRunning.length > 3 ? ` 等 ${visibleRunning.length} 个对话` : "");
        return (
          <div
            role="status"
            data-testid="agent-other-running-notice"
            className="agent-notice px-3 py-2 text-[length:var(--agent-fs-xs)] text-[var(--foreground-soft)]"
          >
            其他对话（{titles}）仍在后台运行中。
          </div>
        );
      })()}

      {compactNotice && (
        <div role="status" data-testid="agent-compact-notice" className="agent-notice px-3 py-2 text-[length:var(--agent-fs-xs)] text-[var(--foreground-soft)]">
          {compactNotice}
        </div>
      )}

      {permissionNotice && (
        <div role="status" className="agent-notice px-3 py-2 text-[length:var(--agent-fs-xs)] text-[var(--foreground-soft)]">
          {permissionNotice}
        </div>
      )}

      {backgroundPendingIds.length > 0 && !backgroundFailure && (
        <div role="status" className="agent-notice px-3 py-2 text-[length:var(--agent-fs-xs)] text-[var(--foreground-soft)]">
          后台采集中…完成后会自动在这里显示结果。
        </div>
      )}

      {backgroundFailure && (
        <div role="alert" className="agent-notice agent-notice-warn space-y-2 px-3 py-3 text-[length:var(--ou-type-xs)]">
          <p className="font-semibold text-[var(--foreground)]">后台通知投递失败</p>
          <p className="break-words text-[var(--primary-red)]">{backgroundFailure}</p>
          {backgroundFailureTaskId && (
            <button
              type="button"
              className="ou-button ou-button-primary ou-button-sm"
              onClick={() => {
                void careerOsApi.retryTaskNotify(backgroundFailureTaskId)
                  .then(() => {
                    setBackgroundFailure("");
                    if (conversationId) void loadConversation(conversationId);
                  })
                  .catch((cause: unknown) => setError(safeClientErrorMessage(cause, "重试推送失败")));
              }}
            >
              重试推送
            </button>
          )}
        </div>
      )}

      {error && (
        <div role="alert" className="agent-notice agent-notice-warn space-y-2 px-3 py-3 text-[length:var(--ou-type-xs)]">
          <p className="font-semibold text-[var(--foreground)]">{agentRecovery(error, errorKind?.message === error ? errorKind.kind : null).title}</p>
          <p className="break-words text-[var(--primary-red)]">{error}</p>
          <p className="text-[var(--foreground-muted)]">{agentRecovery(error, errorKind?.message === error ? errorKind.kind : null).hint}</p>
          {agentRecovery(error, errorKind?.message === error ? errorKind.kind : null).configure && <Link href={MODEL_SETTINGS_ROUTE} className="ou-button ou-button-primary ou-button-sm no-underline">去配置模型</Link>}
        </div>
      )}

      {inFlightTurns.length > 1 && (
        <div data-testid="agent-task-strip" className="agent-notice px-3 py-2">
          <p className="mb-1 px-1 text-[length:var(--agent-fs-xs)] font-semibold text-[var(--foreground-muted)]">
            任务 · {inFlightTurns.length}
          </p>
          <div className="space-y-0.5">
            {inFlightTurns.map((turn) => {
              const prompt = messages.find((message) => message.id === "user-" + turn.id)?.content || "新任务";
              return (
                <button
                  key={turn.id}
                  type="button"
                  onClick={() => document.getElementById("agent-turn-" + turn.id)?.scrollIntoView({ behavior: "smooth", block: "nearest" })}
                  className="agent-task-row"
                >
                  <AgentOrbIcon state={agentOrbState(turn.progressText, { streaming: Boolean(turn.streamingText) })} />
                  <span className="min-w-0 flex-1 truncate text-left text-[var(--foreground)]">{prompt}</span>
                  <span className="max-w-[40%] shrink-0 truncate text-[length:var(--agent-fs-xs)] text-[var(--foreground-muted)]">
                    {turn.progressText || "进行中"}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 输入区常驻：待处理 Ask / 确认卡在滚动流末尾，输入框继续承接改口与追问 */}
      <footer className="agent-foot">
        <AgentQueueTray items={visibleQueue} busy={loading} paused={Boolean(error) || turnErrorPaused || runNeedsUser} onSend={sendQueued} onEdit={editQueued}
          onRemove={(id) => setQueue((current) => removeQueued(current, id))} />
        <div
          ref={composerWidth.ref}
          className={dragActive ? "agent-composer is-drag-active" : "agent-composer"}
          style={composerWidth.width === null ? undefined : { width: composerWidth.width }}
          data-testid="agent-composer"
          data-ou-listbox-anchor=""
          data-permission-mode={effectivePermissionMode}
          data-working={working || undefined}
          data-has-input={input ? "" : undefined}
          data-sent={sentPulse || undefined}
          onDragEnter={(event) => {
            if (!hasDraggedFiles(event.dataTransfer.types)) return;
            event.preventDefault();
            dragDepthRef.current += 1;
            setDragActive(true);
          }}
          onDragOver={(event) => {
            if (!hasDraggedFiles(event.dataTransfer.types)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
          }}
          onDragLeave={(event) => {
            if (!hasDraggedFiles(event.dataTransfer.types)) return;
            dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
            if (dragDepthRef.current === 0) setDragActive(false);
          }}
          onDrop={(event) => {
            if (!hasDraggedFiles(event.dataTransfer.types)) return;
            event.preventDefault();
            dragDepthRef.current = 0;
            setDragActive(false);
            composerAttachments.addFiles(event.dataTransfer.files);
          }}
        >
          <ComposerGrip side="left" width={composerWidth.width} onReset={composerWidth.reset}
            onPointerDown={(event) => composerWidth.startDrag("left", event)}
            onKeyDown={(event) => composerWidth.onGripKey("left", event)} />
          <ComposerGrip side="right" width={composerWidth.width} onReset={composerWidth.reset}
            onPointerDown={(event) => composerWidth.startDrag("right", event)}
            onKeyDown={(event) => composerWidth.onGripKey("right", event)} />
          <div className="agent-composer-main">
          {quote && <AgentQuoteChip quote={quote} onClear={() => { setQuote(null); composerInputRef.current?.focus(); }} />}
          {!input && !runNeedsUser && !quote && !working && <AnimatedPlaceholder />}
          <textarea
            value={input}
            onChange={(event) => setInput(event.target.value)}
            rows={2}
            placeholder={
              working
                ? answerStreaming
                  ? "回复输出中：Enter 排队 · Ctrl+Enter 立即打断重发"
                  : "Enter 插话 · Tab 排队 · Ctrl+Enter 立即打断重发"
                : runNeedsUser
                  ? "继续对话或说明如何调整；当前待处理的任务会先保存，随时可回来"
                  : ""
            }
            aria-label="问 OfferU"
            readOnly={askSubmittingRunId !== null && askSubmittingRunId === activeRunId}
            className="w-full resize-none bg-transparent outline-none placeholder:text-[var(--foreground-faint)]"
            onPaste={(event) => {
              const files = Array.from(event.clipboardData.files);
              if (files.length === 0) return;
              event.preventDefault();
              composerAttachments.addFiles(files);
            }}
            ref={composerInputRef}
            onSelect={slash.syncCaret}
            onKeyUp={slash.syncCaret}
            onClick={slash.syncCaret}
            onInput={slash.syncCaret}
            onKeyDown={(event) => {
              if (slash.onKeyDown(event)) return;
              if (event.key === "Escape" && quote && !input && !isComposingEvent(event)) {
                event.preventDefault();
                setQuote(null);
                return;
              }
              const intent = composerKeyIntent(
                { key: event.key, shiftKey: event.shiftKey, altKey: event.altKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey, isComposing: event.nativeEvent.isComposing, keyCode: event.nativeEvent.keyCode },
                { busy: loading, hasText: Boolean(input.trim()), answerStreaming },
              );
              if (intent === "send" || intent === "steer") {
                event.preventDefault();
                sendFromComposer();
              } else if (intent === "interrupt_send") {
                event.preventDefault();
                void interruptAndSend();
              } else if (intent === "queue") {
                event.preventDefault();
                queueFromComposer();
              }
            }}
          />
          </div>
          <AgentAttachmentTray items={composerAttachments.items} onRemove={composerAttachments.remove}
            onExit={() => composerInputRef.current?.focus()} />
          <AgentSlashMenu slash={slash} anchorRef={composerWidth.ref} />
          {dragActive && <span className="agent-drop-hint" aria-hidden>松开即可添加图片、PDF 或 PPT</span>}
          <div className="agent-composer-controls">
            <input
              ref={attachmentInputRef}
              type="file"
              multiple
              accept={AGENT_ATTACHMENT_ACCEPT}
              className="hidden"
              data-testid="agent-attachment-input"
              onChange={(event) => {
                const files = event.target.files;
                if (files) composerAttachments.addFiles(Array.from(files));
                event.target.value = "";
              }}
            />
            <button
              type="button"
              aria-label="添加图片、PDF 或 PPT"
              title="添加图片、PDF 或 PPT（也可以拖入或粘贴）"
              onClick={() => attachmentInputRef.current?.click()}
              className="agent-composer-attach"
            >
              <Plus size={16} strokeWidth={2} />
              {composerAttachments.items.length > 0 && (
                <span key={composerAttachments.items.length} className="agent-composer-badge">{composerAttachments.items.length}</span>
              )}
            </button>
            <AgentComposerControls
              options={composerOptions}
              onChange={setComposerOptions}
              permissionMode={effectivePermissionMode}
              onPermissionModeChange={applyPermissionModeChange}
              services={modelCatalog}
              modelOpen={modelMenuOpen}
              onModelOpenChange={setModelMenuOpen}
            />
            {contextUsage && contextUsage.used > 0 && (
              <ContextUsageRing used={contextUsage.used} limit={contextUsage.window}
                nearAt={Math.round((contextUsage.compactAt / contextUsage.window) * 100)}
                onCompact={() => { void requestCompact(); }}
                compactDisabledReason={compactDisabledReason} />
            )}
            <button
              type="button"
              aria-label={working && !canSend ? "停止" : working ? (answerStreaming ? "排队（Enter）" : "插话（Enter）") : "发送"}
              title={working && !canSend ? "停止这一轮" : undefined}
              onClick={() => (working && !canSend ? void stopRun() : sendFromComposer())}
              disabled={(!canSend && !working) || (askSubmittingRunId !== null && askSubmittingRunId === activeRunId)}
              data-working={working && !canSend ? "" : undefined}
              className="agent-composer-send"
            >
              {working && !canSend ? (
                <span className="agent-composer-stop" aria-hidden />
              ) : (
                <>
                  <span className="agent-composer-send-label">{working ? (answerStreaming ? "排队" : "插话") : "发送"}</span>
                  <ArrowUp size={15} strokeWidth={2.2} aria-hidden />
                </>
              )}
            </button>
          </div>
        </div>
        </footer>
    </div>
  );
}

function PanelMessageBubble({
  message,
  showGuidance,
  onSuggestion,
  turnIndex,
  onQuote,
  onBranch,
  branchDisabled,
  alone = false,
  fallbackSteps,
  loading = false,
  retryBusy = false,
  retryConfirm = null,
  onRetryTurn,
  onAskUndoThenRetry,
  onConfirmUndoThenRetry,
  onCancelRetryConfirm,
  onResumeTurn,
  cards,
  activeCardKey = null,
  onCardTerminalChange,
}: {
  /** 读历史对话时：最后一轮的工具步骤只能从事件流重建，挂到最后一条回答上。 */
  fallbackSteps?: Record<string, ToolExecutionState>;
  message: PanelMessage;
  /** 去重后归属这条消息的内联确认卡。 */
  cards?: ConversationCardRef[];
  /** 这条消息里的哪张卡持有当前线程的墨黑主按钮。 */
  activeCardKey?: string | null;
  /** 内联卡终态上报：已终态的卡不再抢主按钮。 */
  onCardTerminalChange?: (key: string, terminal: boolean) => void;
  showGuidance: boolean;
  onSuggestion: (prompt: string, jobId?: number | null) => void;
  /** 用户消息是第几轮的开头（刻度条定位用）。 */
  turnIndex?: number;
  /** 引用到输入框：有选中文字且选区在这条消息里就引用选中的部分，否则引用整条。 */
  onQuote?: (text: string) => void;
  /** 从这里分叉（新对话，含这条及之前的消息）；没有已保存的对话时不给。 */
  onBranch?: () => void;
  branchDisabled?: boolean;
  /** 对话里只有这条欢迎语：画成完整的空状态（问候 + 建议胶囊）。 */
  alone?: boolean;
  loading?: boolean;
  retryBusy?: boolean;
  retryConfirm?: { turnId: string; message: string; warn: boolean } | null;
  onRetryTurn?: (turn: FailedTurn, turnId: string) => Promise<void>;
  onAskUndoThenRetry?: (turn: FailedTurn, turnId: string) => Promise<void>;
  onConfirmUndoThenRetry?: (turn: FailedTurn, turnId: string) => Promise<void>;
  onCancelRetryConfirm?: () => void;
  onResumeTurn?: (turn: FailedTurn, turnId: string) => Promise<void>;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const quoted = message.role === "user" ? splitQuote(message.content) : { body: message.content };
  const isUser = message.role === "user";
  const response = message.response;

  if (!isUser && isWelcomeMessage(message)) {
    return alone ? <AgentEmptyState note={message.content} onSuggestion={onSuggestion} /> : null;
  }

  return (
    <div ref={rowRef} className={isUser ? "flex justify-end pl-10" : "flex justify-start"} data-message-row="" data-turn-index={turnIndex}>
      <div className={isUser ? "min-w-0 max-w-full" : "w-full min-w-0"}>
        {isUser && message.attachments && message.attachments.length > 0 && (
          <AgentMessageAttachments attachments={message.attachments} imageUrl={agentRuntimeApi.attachmentUrl} />
        )}
        {!isUser && (() => {
          const thinkingRow = message.thinking ? <AgentThinkingBlock text={message.thinking.text} startedAt={0} endedAt={message.thinking.ms} /> : undefined;
          const steps = message.steps ?? fallbackSteps;
          if (steps && Object.keys(steps).length > 0) {
            return <div className="agent-turn-steps"><ToolExecutionList executions={steps} thinking={thinkingRow} /></div>;
          }
          if (thinkingRow || (response?.tool_calls && response.tool_calls.length > 0)) {
            return <div className="agent-turn-steps"><ToolCallList calls={response?.tool_calls ?? []} thinking={thinkingRow} /></div>;
          }
          return null;
        })()}
        {isUser && message.steered && <span className="agent-msg-steer-tag" data-testid="agent-steer-tag">插话</span>}
        {!isUser && message.replyToPreview && (
          <p className="mb-1 flex items-center gap-1 text-xs text-[var(--ou-text-tertiary)]" data-testid="agent-reply-to">
            <CornerDownRight size={12} aria-hidden className="shrink-0" />
            <span className="truncate">回复：{message.replyToPreview}</span>
          </p>
        )}
        {(isUser || !message.partial || message.content.trim()) && (
          <div className={isUser ? "agent-msg agent-msg-user" : "agent-msg agent-msg-assistant"} data-partial={message.partial}>
            {isUser && quoted.quote && <blockquote className="agent-msg-quote">{quotePreview(quoted.quote)}</blockquote>}
            {isUser ? quoted.body : <AgentMarkdown text={message.content} />}
          </div>
        )}
        {message.partial && (!message.turnError || message.content.trim() || message.steps) && (
          <p className="agent-msg-partial-note" data-testid="agent-partial-note">
            {message.partial === "cancelled"
              ? (message.content.trim() ? "Run 已中断，以上是中断前已经写出的部分。" : "Run 已中断。")
              : (message.content.trim() ? "Run 失败，以上是失败前已经完成的部分；可在下方重试或从断点继续。" : "Run 失败了；可在下方重试或从断点继续。")}
          </p>
        )}
        {!isUser && (message.steps ?? fallbackSteps) && (
          <AgentTurnReceipt executions={(message.steps ?? fallbackSteps)!} receiptId={message.id} />
        )}
        {message.turnError && (() => {
          const turnError = message.turnError;
          const recovery = agentRecovery(turnError.error, turnError.errorKind ?? null);
          const turn = turnError.failedTurn;
          return (
            <div role="alert" data-testid="agent-turn-error" className="agent-notice agent-notice-warn mt-2 space-y-2 px-3 py-3 text-[length:var(--ou-type-xs)]">
              <p className="font-semibold text-[var(--foreground)]">{recovery.title}</p>
              <p className="break-words text-[var(--primary-red)]">{turnError.error}</p>
              <p className="text-[var(--foreground-muted)]">{recovery.hint}</p>
              {recovery.configure && <Link href={MODEL_SETTINGS_ROUTE} className="ou-button ou-button-primary ou-button-sm no-underline">去配置模型</Link>}
              {turn && !loading && (
                turn.plan.kind === "retry" ? (
                  <div className="agent-retry-actions" data-testid="agent-retry">
                    <Button variant="secondary" size="sm" disabled={retryBusy} onClick={() => void onRetryTurn?.(turn, turnError.turnId)}>
                      <RefreshCw size={12} aria-hidden />
                      重试
                    </Button>
                  </div>
                ) : (
                  <div className="space-y-2" data-testid="agent-retry-guarded">
                    <p className="text-[var(--foreground-soft)]">
                      {[
                        turn.plan.writes ? `这一轮已改了 ${turn.plan.writes} 处` : "",
                        turn.plan.outbound ? `已外发 ${turn.plan.outbound} 项（不可撤销）` : "",
                        turn.plan.uncertain ? `有 ${turn.plan.uncertain} 步写入没等到结果` : "",
                      ].filter(Boolean).join("，")}，为免重复写入，不整轮重试。
                    </p>
                    <div className="agent-retry-actions">
                      {turn.receiptId && (turn.plan.writes > 0 || turn.plan.outbound > 0) && (
                        <Button variant="ghost" size="sm" onClick={() => window.dispatchEvent(new CustomEvent(AGENT_RECEIPT_OPEN_EVENT, { detail: { id: turn.receiptId } }))}>查看改动</Button>
                      )}
                      {turn.plan.canUndoThenRetry && (
                        <Button variant="ghost" size="sm" disabled={retryBusy} onClick={() => void onAskUndoThenRetry?.(turn, turnError.turnId)}>先撤销再重试</Button>
                      )}
                      {turn.runId && (
                        <Button variant="secondary" size="sm" disabled={retryBusy} onClick={() => void onResumeTurn?.(turn, turnError.turnId)}>从断点继续</Button>
                      )}
                    </div>
                    {retryConfirm?.turnId === turnError.turnId && (
                      <div className="agent-receipt-confirm" role="group" aria-label="确认撤销后重试" data-warn={retryConfirm.warn || undefined}>
                        <p>{retryConfirm.message}</p>
                        <div className="agent-receipt-actions">
                          <Button variant="secondary" size="sm" disabled={retryBusy} onClick={() => void onConfirmUndoThenRetry?.(turn, turnError.turnId)}>确认撤销并重试</Button>
                          <Button variant="ghost" size="sm" disabled={retryBusy} onClick={onCancelRetryConfirm}>取消</Button>
                        </div>
                      </div>
                    )}
                  </div>
                )
              )}
            </div>
          );
        })()}
        {message.content.trim() && (
          <div className="agent-msg-actions" data-align={isUser ? "end" : undefined} role="toolbar" aria-label="消息操作">
            <AgentCopyButton text={message.content} label={isUser ? "复制这条消息" : "复制回答（Markdown）"} />
            <AgentQuoteBranchActions rowRef={rowRef} fallbackText={isUser ? quoted.body : message.content}
              onQuote={onQuote} onBranch={onBranch} branchDisabled={branchDisabled} />
          </div>
        )}
        {response && (
          <div className="mt-2 space-y-2 text-left">
            {showGuidance && response.alerts && response.alerts.length > 0 && <AlertList alerts={response.alerts} />}
            {showGuidance && response.proactive_suggestions && response.proactive_suggestions.length > 0 && (
              <SuggestionList suggestions={response.proactive_suggestions} onSuggestion={onSuggestion} />
            )}
            {response.transferable_skills_summary && (
              <div className="agent-card px-3 py-2 text-[length:var(--agent-fs-sm)] leading-relaxed text-[var(--foreground-soft)]">
                {response.transferable_skills_summary}
              </div>
            )}
            {response.career_paths && response.career_paths.length > 0 && (
              <CareerPathList paths={response.career_paths} />
            )}
            {response.job_cards && response.job_cards.length > 0 && <JobCardList jobs={response.job_cards} />}
            {response.next_steps && response.next_steps.length > 0 && (
              <ul className="space-y-1 pl-1 text-[length:var(--agent-fs-sm)] leading-relaxed text-[var(--foreground-soft)]">
                {response.next_steps.map((step) => (
                  <li key={step}>- {step}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        {!isUser && cards && cards.length > 0 && (
          <InlineConfirmCards cards={cards} activeCardKey={activeCardKey} onTerminalChange={onCardTerminalChange} className="mt-2 text-left" />
        )}
      </div>
    </div>
  );
}

// 空状态：一句问候 + 几颗建议胶囊（「下一步」只在今天页出现，栏里不重复），点一下就发出去（参考 Inspora「composer mockup」）。
const EMPTY_SUGGESTIONS: Array<{ icon: typeof Sparkles; label: string; prompt: string }> = [
  { icon: PenLine, label: "帮我检查简历里值得量化的经历", prompt: "先看我的档案和简历，挑出最值得补数据和结果的 3 条经历，逐条问我细节再帮我改写" },
  { icon: ListTodo, label: "今天有哪些要做的事", prompt: "按截止时间帮我列出今天要做的事，每件说明为什么现在做" },
  { icon: Mail, label: "帮我整理最近的面试邀约", prompt: "帮我整理最近收到的笔试和面试邀约：时间、岗位、要准备什么，并把还没记的加进日程" },
  { icon: Briefcase, label: "我收藏的岗位先投哪个", prompt: "对比我收藏但还没投的岗位，按匹配度排个先后，说明理由" },
];

function AgentEmptyState({ note, onSuggestion }: { note: string; onSuggestion: (prompt: string, jobId?: number | null) => void }) {
  return (
    <div className="agent-empty" data-testid="agent-empty">
      <p className="agent-empty-title">今天想让 OfferU 帮你做什么？</p>
      <p className="agent-empty-note">{note}</p>
      <div className="agent-empty-chips" role="list" aria-label="试试这些">
        {EMPTY_SUGGESTIONS.map(({ icon: Icon, label, prompt }, i) => (
          <button key={label} type="button" role="listitem" className="agent-chip ou-enter" style={{ ["--i" as string]: i }} onClick={() => onSuggestion(prompt)}>
            <Icon size={14} strokeWidth={1.9} aria-hidden />
            <span className="truncate">{label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function AlertList({ alerts }: { alerts: NonNullable<AgentResponse["alerts"]> }) {
  return (
    <div className="space-y-2.5">
      {alerts.map((alert) => (
        <div key={alert.code} className="agent-card agent-card-alert pl-2.5 text-[length:var(--agent-fs-sm)] leading-relaxed">
          <p className="flex items-center gap-1.5 font-medium text-[var(--foreground)]">
            <AlertTriangle size={12} className="shrink-0 text-[var(--primary-red)]" />
            {alert.title}
          </p>
          <p className="text-[var(--foreground-soft)]">{alert.message}</p>
          {alert.action && <p className="text-[var(--foreground)]">→ {alert.action}</p>}
        </div>
      ))}
    </div>
  );
}

function SuggestionList({
  suggestions,
  onSuggestion,
}: {
  suggestions: NonNullable<AgentResponse["proactive_suggestions"]>;
  onSuggestion: (prompt: string) => void;
}) {
  return (
    <div className="pt-1">
      <p className="px-[0.6em] pb-0.5 text-[length:var(--agent-fs-xs)] text-[var(--foreground-muted)]">接下来可以</p>
      {suggestions.map((suggestion) => (
        <button
          key={suggestion.title + "-" + suggestion.prompt}
          type="button"
          onClick={() => onSuggestion(suggestion.prompt)}
          className="agent-suggestion"
        >
          <span className="text-[length:var(--agent-fs-sm)] font-medium text-[var(--foreground)]">{suggestion.title}</span>
          <span className="text-[length:var(--agent-fs-xs)] leading-normal text-[var(--foreground-muted)]">{suggestion.description}</span>
        </button>
      ))}
    </div>
  );
}

function CareerPathList({ paths }: { paths: AgentCareerPath[] }) {
  return (
    <div className="space-y-1.5">
      {paths.map((path) => (
        <div key={path.title} className="agent-card px-3 py-2.5">
          <div className="flex items-start gap-2">
            <Sparkles size={14} className="mt-0.5 shrink-0 text-[var(--primary-yellow)]" />
            <div className="min-w-0">
              <p className="text-[13px] font-semibold text-[var(--foreground)]">{path.title}</p>
              <p className="mt-0.5 text-[11px] text-[var(--foreground-muted)]">{path.industry}</p>
              <p className="mt-1 text-[12px] leading-5 text-[var(--foreground-soft)]">{path.fit_reason}</p>
              <p className="mt-1 text-[12px] font-medium text-[var(--foreground)]">{path.salary_range}</p>
              <div className="mt-1.5 flex flex-wrap gap-1">
                {path.search_keywords.map((keyword) => (
                  <span key={keyword} className="bauhaus-chip !py-0.5 !text-[10.5px]">
                    {keyword}
                  </span>
                ))}
              </div>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

function JobCardList({ jobs }: { jobs: AgentJobCard[] }) {
  return (
    <div className="space-y-1.5">
      {jobs.map((job) => (
        <div key={job.id} className="agent-card px-3 py-2.5">
          <div className="flex items-start gap-2">
            <Briefcase size={14} className="mt-0.5 shrink-0 text-[var(--primary-blue)]" />
            <div className="min-w-0">
              <p className="text-[13px] font-semibold text-[var(--foreground)]">{job.company}</p>
              <p className="mt-0.5 text-[12px] font-medium text-[var(--foreground-soft)]">{job.title}</p>
              <p className="mt-0.5 text-[11px] text-[var(--foreground-muted)]">
                {[job.location, job.salary_text, job.source].filter(Boolean).join(" / ")}
              </p>
              {job.apply_url && (
                <ExternalUrlLink
                  href={job.apply_url}
                  className="mt-1 inline-block text-[12px] font-medium text-[var(--primary-blue)] underline"
                >
                  打开投递链接
                </ExternalUrlLink>
              )}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

/** 运行中、还没有思考 / 工具 / 正文时的一行：照 Tapnow 只是一行灰字「◌ 思考中…」，≥3s 带秒数。 */
function AgentRunPill({ text }: { text: string; steps?: number; streaming?: boolean; toolRunning?: boolean }) {
  const [startedAt] = useState(() => Date.now());
  const [now, setNow] = useState(startedAt);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const label = (text || "思考中").replace(/[.。…]+$/, "");
  return (
    <div className="agent-steps" data-testid="agent-run-pill">
      <div className="agent-step" data-status="running" role="status" aria-live="polite">
        <span className="agent-step-spin" aria-hidden />
        <span className="agent-step-text">{label}…{seconds >= 3 && ` · ${seconds}s`}</span>
      </div>
    </div>
  );
}

// 已结束的一轮：和运行中用同一套步骤行（AgentStep），默认收成「✓ 已完成 N 步」，出错的一步单独露出。
function ToolCallList({ calls, thinking }: { calls: AgentResponse["tool_calls"]; thinking?: ReactNode }) {
  const executions = Object.fromEntries(
    calls.map((call, index) => [
      String(index),
      { id: String(index), toolName: call.tool, args: call.args, result: call.result, status: isToolFailure(call.result) ? "error" : "done" } as ToolExecutionState,
    ]),
  );
  return <ToolExecutionList executions={executions} thinking={thinking} />;
}

