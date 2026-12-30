"use client";

// =============================================
// Built-in Ask（Proposal v2）
// Agent 在需要偏好/策略输入时持久化 AgentInputRequest；
// 这里渲染结构化选项 + 自由文本，回答经普通 POST 提交
// （不是授权，不走桌面审批 token），随后同一 Run 继续。
// =============================================

import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, HelpCircle, Loader2, RefreshCw, ShieldAlert, Trash2 } from "lucide-react";
import { agentRuntimeApi } from "@/lib/api";
import {
  normalizeInputRequest,
  type AgentInputAnswerBody,
  type AgentInputAnswerResult,
  type AgentInputRequestView,
} from "@/lib/agentAsk";
import { Button } from "@/components/ui";
import { safeClientErrorMessage } from "@/lib/safe-error";
import { isComposingEvent } from "@/lib/useListboxKeyboard";
import { ConfirmCardPrimaryButton, ConfirmCardStatusLine, NotebookConfirmCard } from "./confirm-cards/NotebookConfirmCard";
import { MainResumeConfirmCard } from "./confirm-cards/MainResumeConfirmCard";
import { AcquisitionConfirmCard } from "./confirm-cards/AcquisitionConfirmCard";

const REFRESH_INTERVAL_MS = 4000;

/** 推荐项预选；单选只取第一个推荐项，多选不超过上限。 */
export function initialSelection(request: AgentInputRequestView): string[] {
  const recommended = (request.options || [])
    .filter((option) => option.recommended)
    .map((option) => option.option_id);
  if (request.selection_mode !== "multiple") return recommended.slice(0, 1);
  return request.max_selections > 0 ? recommended.slice(0, request.max_selections) : recommended;
}

export function AgentAskCard({
  request,
  runId,
  onAnswered,
  onSubmittingChange,
  busy = false,
}: {
  request: AgentInputRequestView;
  runId: string;
  /** 提交成功后调用；参数为后端回答响应（可能含 continuation）。 */
  onAnswered?: (result: AgentInputAnswerResult) => void;
  /** 提交状态变化通知，用于暂停父级定时轮询避免误清提交中的卡片。 */
  onSubmittingChange?: (active: boolean) => void;
  /** 底部输入栏正在提交时锁住卡内按钮（双向互斥）。 */
  busy?: boolean;
}) {
  const isApproval = request.kind === "approval";
  const [selected, setSelected] = useState<string[]>(() => (isApproval ? [] : initialSelection(request)));
  const [decisions, setDecisions] = useState<Record<string, "allow" | "deny">>(() => {
    if (request.kind !== "approval") return {};
    const initial: Record<string, "allow" | "deny"> = {};
    for (const item of request.approval ?? []) initial[item.tool_call_id] = "allow";
    return initial;
  });
  const [freeText, setFreeText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [answered, setAnswered] = useState(false);
  const [error, setError] = useState("");
  const attemptRef = useRef<{ signature: string; answerId: string } | null>(null);
  const failedAttemptRef = useRef(false);
  const onSubmittingChangeRef = useRef(onSubmittingChange);
  onSubmittingChangeRef.current = onSubmittingChange;
  const submittingActiveRef = useRef(false);

  useEffect(() => () => {
    if (submittingActiveRef.current) {
      submittingActiveRef.current = false;
      onSubmittingChangeRef.current?.(false);
    }
  }, []);

  useEffect(() => {
    attemptRef.current = null;
    failedAttemptRef.current = false;
  }, [request.request_id]);

  const markDirtyIfFailed = () => {
    if (failedAttemptRef.current) {
      attemptRef.current = null;
      failedAttemptRef.current = false;
    }
  };

  const options = request.options || [];
  const approvalItems = request.approval || [];
  const isSingle = request.selection_mode !== "multiple";
  const maxSelections = isSingle ? 1 : request.max_selections || 0;
  const minSelections = Math.max(request.min_selections || 0, 1);
  const trimmedFreeText = freeText.trim();
  const hasFreeText = (isApproval || request.allow_free_text) && trimmedFreeText.length > 0;
  const allDecided = approvalItems.length > 0
    && approvalItems.every((item) => decisions[item.tool_call_id] === "allow" || decisions[item.tool_call_id] === "deny");
  const canSubmit =
    !busy
    && !submitting
    && !answered
    && (isApproval ? (hasFreeText || allDecided) : (selected.length >= minSelections || hasFreeText));
  const atMax = !isSingle && maxSelections > 0 && selected.length >= maxSelections;

  const chooseOption = (optionId: string) => {
    markDirtyIfFailed();
    setSelected((current) => {
      if (isSingle) return [optionId];
      if (current.includes(optionId)) return current.filter((id) => id !== optionId);
      if (maxSelections > 0 && current.length >= maxSelections) return current;
      return [...current, optionId];
    });
  };

  const chooseDecision = (toolCallId: string, decision: "allow" | "deny") => {
    markDirtyIfFailed();
    setDecisions((current) => ({ ...current, [toolCallId]: decision }));
  };

  const handleFreeTextChange = (value: string) => {
    markDirtyIfFailed();
    setFreeText(value);
  };

  const buildPayloadContent = (skip: boolean, override?: Record<string, "allow" | "deny">, actionOverrides?: AgentInputAnswerBody["action_overrides"]): Omit<AgentInputAnswerBody, "answer_id"> => {
    if (isApproval) {
      return {
        selected_option_ids: [],
        free_text: "",
        decisions: { ...(override ?? decisions) },
        ...(actionOverrides ? { action_overrides: actionOverrides } : {}),
      };
    }
    return {
      selected_option_ids: skip ? [] : selected,
      free_text: skip ? "" : trimmedFreeText,
      ...(skip ? { skipped: true } : {}),
    };
  };

  const resolveAnswerId = (payloadContent: Omit<AgentInputAnswerBody, "answer_id">): string => {
    const signature = JSON.stringify(payloadContent);
    if (attemptRef.current && attemptRef.current.signature === signature) {
      return attemptRef.current.answerId;
    }
    const nextId = crypto.randomUUID();
    attemptRef.current = { signature, answerId: nextId };
    return nextId;
  };

  const submit = async (skip = false, override?: Record<string, "allow" | "deny">, actionOverrides?: AgentInputAnswerBody["action_overrides"]) => {
    if (busy || (skip ? submitting || answered || isApproval || !request.allow_skip : !canSubmit)) return;
    const content = buildPayloadContent(skip, override, actionOverrides);
    const answerId = resolveAnswerId(content);
    submittingActiveRef.current = true;
    setSubmitting(true);
    onSubmittingChangeRef.current?.(true);
    setError("");
    try {
      const result = await agentRuntimeApi.answerInputRequest(runId, request.request_id, {
        answer_id: answerId,
        ...content,
      });
      if (result.ok === false || result.errors?.length) {
        throw new Error(result.errors?.join("；") || "回答未能保存");
      }
      failedAttemptRef.current = false;
      submittingActiveRef.current = false;
      setAnswered(true);
      onAnswered?.(result);
    } catch (err) {
      failedAttemptRef.current = true;
      setError(safeClientErrorMessage(err, "提交回答失败"));
    } finally {
      submittingActiveRef.current = false;
      setSubmitting(false);
      onSubmittingChangeRef.current?.(false);
    }
  };

  if (answered) {
    return (
      <section
        aria-label={`已回答：${request.question}`}
        className="agent-card px-3 py-2 text-[length:var(--agent-fs-sm)] text-[var(--foreground-soft)]"
      >
        {isApproval ? "已提交确认；OfferU 正在继续当前任务。" : "已提交回答；OfferU 正在继续当前任务。"}
      </section>
    );
  }

  if (isApproval) {
    const acquisition = approvalItems.find((item) => item.tool === "run_job_acquisition");
    if (acquisition && approvalItems.length === 1) {
      return (
        <AcquisitionConfirmCard
          item={acquisition}
          busy={busy}
          submitting={submitting}
          error={error}
          onSubmit={(editedArgs) => void submit(false, undefined, { [acquisition.tool_call_id]: { edited_args: editedArgs } })}
          onCancel={() => {
            const next: Record<string, "allow" | "deny"> = {};
            for (const item of approvalItems) next[item.tool_call_id] = "deny";
            setDecisions(next);
            void submit(false, next);
          }}
        />
      );
    }
    const mainResume = approvalItems.find((item) => item.rule === "main_resume");
    if (mainResume && approvalItems.length === 1) {
      return (
        <MainResumeConfirmCard
          item={mainResume}
          busy={busy}
          submitting={submitting}
          error={error}
          onChooseCopy={() => void submit(false, undefined, { [mainResume.tool_call_id]: { mode: "save_as_copy" } })}
          onChooseOverwrite={() => void submit()}
        />
      );
    }
    const allDelete = approvalItems.every((item) => item.rule === "delete" || item.tool === "delete");
    const title = allDelete ? `删除 ${approvalItems.length} 条记录` : `确认 ${approvalItems.length} 项操作`;
    const denyAll = () => {
      const next: Record<string, "allow" | "deny"> = {};
      for (const item of approvalItems) next[item.tool_call_id] = "deny";
      setDecisions(next);
      void submit(false, next);
    };
    return (
      <NotebookConfirmCard
        icon={allDelete ? Trash2 : ShieldAlert}
        title={title}
        isPrimaryActive
        data-testid="approval-card"
        footer={(
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button variant="secondary" size="sm" disabled={submitting || busy || answered} onClick={denyAll} data-testid="approval-cancel">取消</Button>
            <ConfirmCardPrimaryButton data-testid="approval-submit" disabled={submitting || busy || answered} onClick={() => void submit()}>
              {submitting ? <><Loader2 size={13} className="animate-spin" aria-hidden />提交中…</> : allDelete ? "确认删除" : "确认执行"}
            </ConfirmCardPrimaryButton>
          </div>
        )}
        statusLine={(
          <ConfirmCardStatusLine state={error ? "error" : "idle"} testId="approval-status">
            {error || (allDelete ? "删除后仍可在变更记录中撤销；关联日程不会一并删除。" : "确认后会立即执行；可在变更记录中撤销。")}
          </ConfirmCardStatusLine>
        )}
      >
        <ul className="space-y-2" aria-label="待确认操作">
          {approvalItems.map((item) => {
            const allow = decisions[item.tool_call_id] !== "deny";
            return (
              <li key={item.tool_call_id} data-testid={`approval-item-${item.tool_call_id}`} className="rounded-[var(--ou-radius-card)] border border-[var(--ou-line-separator)] bg-[var(--ou-bg-control)] px-2.5 py-2">
                <label className="flex cursor-pointer items-start gap-2">
                  <input
                    type="checkbox"
                    className="mt-0.5 accent-[var(--ou-action-primary)]"
                    checked={allow}
                    disabled={submitting || busy || answered}
                    data-testid={`approval-toggle-${item.tool_call_id}`}
                    onChange={() => chooseDecision(item.tool_call_id, allow ? "deny" : "allow")}
                  />
                  <span className="min-w-0">
                    <span className="block text-[length:var(--ou-type-sm)] font-semibold leading-snug text-[var(--ou-text-primary)]">{item.action_label}</span>
                    {allow
                      ? <span className="text-[length:var(--ou-type-xs)] text-[var(--ou-text-tertiary)]">将执行</span>
                      : <span className="text-[length:var(--ou-type-xs)] text-[var(--ou-text-tertiary)]">将跳过</span>}
                  </span>
                </label>
                {item.preview_lines.length > 0 && (
                  <ul className="mt-1 space-y-0.5 pl-6 text-[length:var(--ou-type-xs)] leading-normal text-[var(--ou-text-secondary)]">
                    {item.preview_lines.map((line, idx) => <li key={`${item.tool_call_id}-line-${idx}`}>{line}</li>)}
                  </ul>
                )}
                {item.reason && <p className="mt-1 pl-6 text-[length:var(--ou-type-xs)] leading-normal text-[var(--ou-text-tertiary)]">{item.reason}</p>}
              </li>
            );
          })}
        </ul>
      </NotebookConfirmCard>
    );
  }

  return (
    <section
      aria-label={isApproval ? `确认操作：${request.question || "这一步需要你确认"}` : `助手提问：${request.question}`}
      className="agent-ask space-y-2.5 px-3 py-2.5"
    >
      {isApproval ? (
        <div className="flex items-start gap-1.5">
          <ShieldAlert size={14} className="mt-0.5 shrink-0 text-[var(--ou-tone-red-text)]" />
          <div className="min-w-0">
            <p className="text-[length:var(--agent-fs-xs)] leading-normal text-[var(--foreground-soft)]">
              请逐条确认以下操作；也可以在下方输入其他指示让助手调整方案。
            </p>
          </div>
        </div>
      ) : (
        <div className="flex items-start gap-1.5">
          <HelpCircle size={14} className="mt-0.5 shrink-0 text-[var(--foreground)]" />
          <div className="min-w-0">
            <p className="text-[length:var(--agent-fs)] font-semibold leading-snug text-[var(--foreground)]">
              {request.question}
            </p>
            {request.reason && (
              <p className="mt-0.5 text-[length:var(--agent-fs-xs)] leading-normal text-[var(--foreground-muted)]">
                {request.reason}
              </p>
            )}
          </div>
        </div>
      )}

      {isApproval && (
        <ul className="space-y-2" aria-label="待确认操作">
          {approvalItems.map((item) => {
            const currentDecision = decisions[item.tool_call_id];
            const isAllow = currentDecision === "allow";
            const isDeny = currentDecision === "deny";
            return (
              <li
                key={item.tool_call_id}
                data-testid={`approval-item-${item.tool_call_id}`}
                className="space-y-1.5 rounded-md border border-[var(--border)] bg-[var(--background)] px-2.5 py-2"
              >
                <p className="text-[length:var(--agent-fs-sm)] font-semibold leading-snug text-[var(--foreground)]">
                  {item.action_label}
                </p>
                {item.preview_lines.length > 0 && (
                  <ul className="space-y-0.5 text-[length:var(--agent-fs-xs)] leading-normal text-[var(--foreground-soft)]">
                    {item.preview_lines.map((line, idx) => (
                      <li key={`${item.tool_call_id}-line-${idx}`}>{line}</li>
                    ))}
                  </ul>
                )}
                {item.reason && (
                  <p className="text-[length:var(--agent-fs-xs)] leading-normal text-[var(--foreground-muted)]">
                    {item.reason}
                  </p>
                )}
                <div
                  role="radiogroup"
                  aria-label={`决定：${item.action_label}`}
                  className="flex items-center gap-2 pt-0.5"
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={isAllow}
                    aria-pressed={isAllow}
                    data-testid={`approval-allow-${item.tool_call_id}`}
                    disabled={busy || submitting}
                    onClick={() => chooseDecision(item.tool_call_id, "allow")}
                    className={
                      "inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-[length:var(--agent-fs-xs)] font-medium transition-colors " +
                      (isAllow
                        ? "border-[var(--foreground)] bg-[var(--foreground)] text-[var(--surface)]"
                        : "border-[var(--border)] bg-[var(--surface)] text-[var(--foreground-soft)] hover:bg-[var(--surface-muted)]")
                    }
                  >
                    允许
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={isDeny}
                    aria-pressed={isDeny}
                    data-testid={`approval-deny-${item.tool_call_id}`}
                    disabled={busy || submitting}
                    onClick={() => chooseDecision(item.tool_call_id, "deny")}
                    className={
                      "inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-[length:var(--agent-fs-xs)] font-medium transition-colors " +
                      (isDeny
                        ? "border-[var(--ou-tone-red-border)] bg-[var(--ou-tone-red-bg)] text-[var(--ou-tone-red-text)]"
                        : "border-[var(--border)] bg-[var(--surface)] text-[var(--foreground-soft)] hover:bg-[var(--surface-muted)]")
                    }
                  >
                    拒绝
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {!isApproval && options.length > 0 && (
        <fieldset className="space-y-0.5">
          <legend className="sr-only">
            {isSingle
              ? "单选"
              : maxSelections > 0
                ? `多选，最多 ${maxSelections} 项`
                : "多选"}
          </legend>
          {!isSingle && (
            <p className="text-[length:var(--agent-fs-xs)] leading-normal text-[var(--foreground-muted)]">
              可多选{maxSelections > 0 ? `，最多 ${maxSelections} 项` : ""}
              {request.min_selections > 1 ? `，至少 ${request.min_selections} 项` : ""}
            </p>
          )}
          {options.map((option, index) => {
            const checked = selected.includes(option.option_id);
            const disabled = !checked && atMax;
            return (
              <label
                key={option.option_id}
                className={"agent-ask-option flex cursor-pointer items-start gap-2 rounded-md px-2 py-1 text-[length:var(--agent-fs-sm)] leading-normal transition-colors " + (
                  checked
                    ? "bg-[var(--surface-muted)] text-[var(--foreground)]"
                    : "text-[var(--foreground-soft)] hover:bg-[var(--surface-muted)]"
                )}
              >
                <input
                  type={isSingle ? "radio" : "checkbox"}
                  name={isSingle ? `ask-${request.request_id}` : undefined}
                  className="mt-1 accent-[var(--foreground)]"
                  checked={checked}
                  disabled={busy || submitting || disabled}
                  onChange={() => chooseOption(option.option_id)}
                />
                <span className="min-w-0 flex-1">
                  <span className="font-medium">
                    {option.label}
                  </span>
                  {option.recommended && (
                    <span className="ml-1.5 rounded-sm border border-[var(--border)] px-1 text-[length:var(--agent-fs-xs)] text-[var(--foreground-muted)]">
                      推荐
                    </span>
                  )}
                  {option.description && (
                    <span className="block text-[length:var(--agent-fs-xs)] text-[var(--foreground-muted)]">
                      {option.description}
                    </span>
                  )}
                </span>
                <span className="mt-0.5 shrink-0 rounded border border-[var(--border)] px-1 text-[length:var(--agent-fs-xs)] tabular-nums leading-tight text-[var(--foreground-muted)]">{index + 1}</span>
              </label>
            );
          })}
        </fieldset>
      )}

      {(isApproval || request.allow_free_text) && (
        <textarea
          data-testid={isApproval ? "approval-free-text" : undefined}
          aria-label={isApproval ? "其他 / 补充指示" : `自由回答：${request.question}`}
          value={freeText}
          disabled={busy || submitting}
          onChange={(event) => handleFreeTextChange(event.target.value)}
          onKeyDown={(event) => {
            if (!isApproval) return;
            if (event.key === "Enter" && !event.shiftKey && !isComposingEvent(event)) {
              event.preventDefault();
              if (hasFreeText && !busy && !submitting && !answered) {
                void submit();
              }
            }
          }}
          rows={2}
          placeholder={
            isApproval
              ? "其他 / 补充指示（按 Enter 直接交回助手，将不执行上述操作）"
              : options.length > 0
                ? "其他 / 补充说明（可选）"
                : "输入你的回答…"
          }
          className="w-full rounded-md border border-[var(--border)] bg-[var(--background)] px-2 py-1.5 text-[length:var(--agent-fs-sm)] leading-normal text-[var(--foreground)] focus:outline-none focus:ring-1 focus:ring-[var(--foreground)]"
        />
      )}

      {error && (
        <p role="alert" className="text-[length:var(--agent-fs-xs)] leading-normal text-[var(--primary-red)]">
          {error}
        </p>
      )}

      <div className="flex items-center justify-end gap-2">
        {!isApproval && request.allow_skip && (
          <button
            type="button"
            aria-label={`跳过：${request.question}`}
            disabled={busy || submitting}
            onClick={() => void submit(true)}
            className="text-[length:var(--agent-fs-xs)] text-[var(--foreground-muted)] underline-offset-2 hover:text-[var(--foreground)] hover:underline disabled:opacity-50"
          >
            跳过
          </button>
        )}
        <button
          type="button"
          data-testid={isApproval ? "approval-submit" : undefined}
          aria-label={isApproval ? `提交确认：${request.question || "这一步需要你确认"}` : `提交回答：${request.question}`}
          disabled={!canSubmit}
          onClick={() => void submit()}
          className="inline-flex items-center gap-1 rounded-md bg-[var(--foreground)] px-2.5 py-1 text-[length:var(--agent-fs-xs)] font-medium text-[var(--surface)] disabled:opacity-40"
        >
          {submitting ? <Loader2 size={12} className="animate-spin" /> : null}
          {isApproval ? (hasFreeText ? "发送其他指示" : "提交确认") : "提交回答"}
        </button>
      </div>
    </section>
  );
}

/**
 * 轮询某个 Run 的待答 Ask / 确认卡请求并渲染回答卡片；
 * 回答成功后通过 onAnswered 让父级继续跟踪同一个 Run。
 */
export function AgentAskPanel({
  runId,
  onAnswered,
  onPendingChange,
  onPendingStateChange,
  busy = false,
}: {
  runId: string;
  onAnswered?: (result: AgentInputAnswerResult) => void;
  /** 底部输入栏提交中：锁住卡内按钮。 */
  busy?: boolean;
  /** 待答数量变化时通知父级，用于接管底部输入栏。 */
  onPendingChange?: (pending: number) => void;
  /** 携带 runId、权威确认与提交中标记的待答状态回调，防止切轮/切对话/续跑轮询时产生竞态或误覆盖。 */
  onPendingStateChange?: (state: { pending: number; runId: string; authoritative: boolean; submitting: boolean }) => void;
}) {
  const [requests, setRequests] = useState<AgentInputRequestView[]>([]);
  const [error, setError] = useState("");
  // Notion 式：多个待答问题一次只显示一个，用 1/N 翻页。
  const [page, setPage] = useState(0);
  const loadingRef = useRef(false);
  const reloadQueuedRef = useRef(false);
  const loadSeqRef = useRef(0);
  const answeredIdsRef = useRef<Set<string>>(new Set());
  const submittingIdsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(false);
  const requestsRef = useRef(requests);
  requestsRef.current = requests;
  const onPendingChangeRef = useRef(onPendingChange);
  onPendingChangeRef.current = onPendingChange;
  const onPendingStateChangeRef = useRef(onPendingStateChange);
  onPendingStateChangeRef.current = onPendingStateChange;

  const setPending = useCallback((items: AgentInputRequestView[], authoritative: boolean) => {
    setRequests(items);
    onPendingChangeRef.current?.(items.length);
    onPendingStateChangeRef.current?.({
      pending: items.length,
      runId,
      authoritative,
      submitting: submittingIdsRef.current.size > 0,
    });
  }, [runId]);

  const load = useCallback(async (quiet = true) => {
    if (!mountedRef.current) return;
    if (submittingIdsRef.current.size > 0) return;
    if (loadingRef.current) {
      reloadQueuedRef.current = true;
      return;
    }
    loadingRef.current = true;
    const seq = ++loadSeqRef.current;
    try {
      const result = await agentRuntimeApi.inputRequestsPending(runId);
      if (!mountedRef.current || seq !== loadSeqRef.current || submittingIdsRef.current.size > 0) return;
      const items = (result.requests || [])
        .map(normalizeInputRequest)
        .filter((item) => item.status === "pending" && !answeredIdsRef.current.has(item.request_id));
      const authoritative = items.length > 0 || !reloadQueuedRef.current;
      setPending(items, authoritative);
      setError("");
    } catch (err) {
      if (mountedRef.current && seq === loadSeqRef.current && submittingIdsRef.current.size === 0) {
        setError(safeClientErrorMessage(err, "待回答问题暂时无法读取"));
      }
    } finally {
      loadingRef.current = false;
      if (reloadQueuedRef.current && mountedRef.current && submittingIdsRef.current.size === 0) {
        reloadQueuedRef.current = false;
        void load(true);
      }
    }
    void quiet;
  }, [runId, setPending]);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    const refresh = () => {
      if (document.visibilityState !== "hidden") void load();
    };
    const onRefreshSignal = () => {
      void load(false);
    };
    const timer = window.setInterval(refresh, REFRESH_INTERVAL_MS);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("offeru-ask-refresh", onRefreshSignal);
    return () => {
      mountedRef.current = false;
      submittingIdsRef.current.clear();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("offeru-ask-refresh", onRefreshSignal);
      onPendingChangeRef.current?.(0);
      onPendingStateChangeRef.current?.({ pending: 0, runId, authoritative: false, submitting: false });
    };
  }, [load, runId]);

  const handleCardSubmittingChange = useCallback((requestId: string, active: boolean) => {
    if (active) {
      if (submittingIdsRef.current.has(requestId)) return;
      submittingIdsRef.current.add(requestId);
      loadSeqRef.current += 1;
      reloadQueuedRef.current = false;
      onPendingStateChangeRef.current?.({
        pending: requestsRef.current.length,
        runId,
        authoritative: false,
        submitting: true,
      });
      return;
    }
    if (!submittingIdsRef.current.delete(requestId)) return;
    onPendingStateChangeRef.current?.({
      pending: requestsRef.current.length,
      runId,
      authoritative: false,
      submitting: submittingIdsRef.current.size > 0,
    });
  }, [runId]);

  const handleCardAnswered = useCallback((requestId: string, result: AgentInputAnswerResult) => {
    // 卡片已在提交期间被切走/卸载：不要再把旧 Run 的续跑结果回调给父级，
    // 否则会覆盖当前对话的 activeRun / 消息 / 错误提示。
    if (!mountedRef.current) return;
    submittingIdsRef.current.delete(requestId);
    answeredIdsRef.current.add(requestId);
    loadSeqRef.current += 1;
    const next = requestsRef.current.filter((item) => item.request_id !== requestId);
    setRequests(next);
    onPendingChangeRef.current?.(next.length);
    onPendingStateChangeRef.current?.({
      pending: next.length,
      runId,
      authoritative: false,
      submitting: submittingIdsRef.current.size > 0,
    });
    onAnswered?.(result);
    void load(false);
  }, [load, onAnswered, runId]);

  if (requests.length === 0 && !error) return null;

  const index = Math.min(page, Math.max(requests.length - 1, 0));
  const current = requests[index];
  const headerTitle = current?.kind === "approval" ? "这一步需要你确认" : "助手需要你确认偏好后继续";
  const pagerButton = "rounded-md p-1 text-[var(--foreground-muted)] hover:bg-[var(--surface-muted)] hover:text-[var(--foreground)] disabled:opacity-40 disabled:hover:bg-transparent";

  return (
    <div className="space-y-1.5 py-1">
      <div className="flex items-center justify-between gap-2">
        {current?.kind !== "approval" && (
          <p className="text-[length:var(--agent-fs-xs)] font-semibold text-[var(--foreground)]">
            {headerTitle}
          </p>
        )}
        <div className="flex shrink-0 items-center gap-0.5">
          {requests.length > 1 && (
            <>
              <button
                type="button"
                aria-label="上一个问题"
                disabled={index === 0}
                onClick={() => setPage(index - 1)}
                className={pagerButton}
              >
                <ChevronLeft size={12} />
              </button>
              <span className="min-w-[2.5em] text-center text-[length:var(--agent-fs-xs)] tabular-nums text-[var(--foreground-muted)]">
                {index + 1}/{requests.length}
              </span>
              <button
                type="button"
                aria-label="下一个问题"
                disabled={index >= requests.length - 1}
                onClick={() => setPage(index + 1)}
                className={pagerButton}
              >
                <ChevronRight size={12} />
              </button>
            </>
          )}
          <button
            type="button"
            aria-label="刷新待回答问题"
            onClick={() => void load(false)}
            className={pagerButton}
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>
      {error && (
        <p role="alert" className="rounded-md border border-[var(--status-blush)] bg-[var(--status-blush)]/40 px-2 py-1 text-[length:var(--agent-fs-xs)] text-[var(--primary-red)]">
          {error}
        </p>
      )}
      {current && (
        <AgentAskCard
          key={current.request_id}
          request={current}
          runId={runId}
          busy={busy}
          onAnswered={(result) => handleCardAnswered(current.request_id, result)}
          onSubmittingChange={(active) => handleCardSubmittingChange(current.request_id, active)}
        />
      )}
    </div>
  );
}
