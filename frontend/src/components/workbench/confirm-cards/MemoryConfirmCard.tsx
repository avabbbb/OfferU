"use client";

// 候选经历入档卡：暖黄便签、可编辑类型 / 性质 / 标题 / 正文，确认后才写入长期档案。
// 数字在正文里用内联 <mark> 高亮；原话保留在底部，避免把 Agent 的转述当成用户原话。

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FileText, Redo2, Undo2 } from "lucide-react";

import { Button, Input, Select, Textarea } from "@/components/ui";
import { MEMORY_KIND, MEMORY_MODE, refreshAll, useTool, write, type Memory, type MemoryKind } from "@/lib/core";
import { agentSupportApi } from "@/lib/api";
import { useDraftHistory } from "@/lib/draftHistory";

import { ConfirmCardPrimaryButton, ConfirmCardStatusLine, NotebookConfirmCard } from "./NotebookConfirmCard";

type Fields = { kind: MemoryKind; mode: string; title: string; body: string };

const EMPTY: Fields = { kind: "experience", mode: "", title: "", body: "" };
const KIND_OPTIONS = (Object.entries(MEMORY_KIND) as Array<[MemoryKind, string]>)
  .filter(([kind]) => kind !== "preference")
  .map(([value, label]) => ({ value, label }));
const NUMBER_PATTERN = /(\d[\d,.]*(?:\s*(?:%|％|万|亿|k|K|ms|分钟|小时|天|周|个月|年|人|单|次|倍))?)/g;

const isMemoryKind = (value: unknown): value is MemoryKind => typeof value === "string" && value in MEMORY_KIND;

function toFields(record: Memory): Fields {
  return {
    kind: isMemoryKind(record.kind) ? record.kind : "experience",
    mode: record.mode ?? "",
    title: record.title ?? "",
    body: record.body ?? "",
  };
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : "操作没完成，再试一次";
}

function isNotFound(cause: unknown): boolean {
  const error = cause as { status?: number; code?: string; message?: string } | null;
  return error?.status === 404 || error?.code === "not_found" || /不存在/.test(String(error?.message ?? ""));
}

/** Inline highlighter for quantified claims; keeps the user's text 1:1. */
function MarkedText({ text }: { text: string }) {
  return (
    <>
      {text.split(NUMBER_PATTERN).map((part, index) => (
        /\d/.test(part) ? <mark key={`${index}-${part.slice(0, 8)}`} className="ou-confirm-memory-mark">{part}</mark> : part
      ))}
    </>
  );
}

function BodyEditor({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const sync = () => {
      element.style.height = "auto";
      element.style.height = `${element.scrollHeight}px`;
    };
    sync();
    if (typeof ResizeObserver === "undefined" || !element.parentElement) return;
    const wrap = element.parentElement;
    let width = wrap.clientWidth;
    const observer = new ResizeObserver(() => {
      if (wrap.clientWidth === width) return;
      width = wrap.clientWidth;
      sync();
    });
    observer.observe(wrap);
    return () => observer.disconnect();
  }, [value]);
  return (
    <div className="ou-confirm-memory-body-wrap">
      <div className="ou-confirm-memory-body-backdrop" aria-hidden="true">
        <MarkedText text={value} />
      </div>
      <Textarea
        ref={ref}
        aria-label="经历正文"
        className="ou-confirm-memory-body-input"
        value={value}
        disabled={disabled}
        rows={2}
        placeholder="写下这段经历…"
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

export function MemoryConfirmCard({
  memoryId,
  isPrimaryActive = true,
  terminalKey,
  onTerminalChange,
}: {
  memoryId: number;
  isPrimaryActive?: boolean;
  /** Inline-card identity for the thread's single-primary logic. */
  terminalKey?: string;
  onTerminalChange?: (key: string, terminal: boolean) => void;
}) {
  const { data, error } = useTool<{ record: Memory }>("get", { type: "memory", id: memoryId });
  const record = data?.record;
  const history = useDraftHistory<Fields>(EMPTY, { debounceMs: 500 });
  const { value, setValue, reset, undo, redo, canUndo, canRedo } = history;
  const initialized = useRef<string | null>(null);
  const [busy, setBusy] = useState<"" | "confirm" | "ignore">("");
  const [actionError, setActionError] = useState("");
  const [confirmedLocal, setConfirmedLocal] = useState(false);
  const [ignored, setIgnored] = useState(false);

  useEffect(() => {
    if (!record || record.confirmed === true) return;
    const key = `${record.id}:${record.updated_at}`;
    if (initialized.current === key) return;
    initialized.current = key;
    reset(toFields(record));
  }, [record, reset]);

  const notFound = isNotFound(error);
  const terminalConfirmed = confirmedLocal || record?.confirmed === true;
  const terminalIgnored = ignored || notFound;
  const terminal = terminalConfirmed || terminalIgnored;
  const modeOptions = MEMORY_MODE[value.kind] ?? [];
  const kindOptions = KIND_OPTIONS.some((option) => option.value === value.kind)
    ? KIND_OPTIONS
    : [...KIND_OPTIONS, { value: value.kind, label: MEMORY_KIND[value.kind] ?? value.kind }];
  const busyNow = Boolean(busy);
  const canConfirm = Boolean(value.title.trim() && value.body.trim());

  // Confirmed / ignored cards are terminal and must not keep the thread's only primary button.
  useEffect(() => {
    if (!terminalKey) return;
    onTerminalChange?.(terminalKey, terminal);
  }, [terminalKey, onTerminalChange, terminal]);

  if (!record && !terminal) {
    if (error && !notFound) {
      return (
        <NotebookConfirmCard
          icon={FileText}
          title="候选经历"
          variant="note"
          terminal
          isPrimaryActive={isPrimaryActive}
          data-testid="memory-confirm-card"
          statusLine={<ConfirmCardStatusLine state="error" testId="memory-confirm-status">{errorText(error)}</ConfirmCardStatusLine>}
        >
          <p className="ou-confirm-memory-hint">这条候选经历暂时读不到，可以稍后刷新重试。</p>
        </NotebookConfirmCard>
      );
    }
    return null;
  }

  const saveAndConfirm = async () => {
    if (!record || busyNow || !canConfirm) return;
    setBusy("confirm");
    setActionError("");
    try {
      await write("save", {
        type: "memory",
        id: memoryId,
        data: {
          kind: value.kind,
          title: value.title.trim(),
          body: value.body.trim(),
          mode: modeOptions.length ? (value.mode || null) : null,
        },
      });
      await agentSupportApi.confirmMemoryFact(memoryId);
      setConfirmedLocal(true);
      await refreshAll();
    } catch (cause) {
      setActionError(errorText(cause));
    } finally {
      setBusy("");
    }
  };

  const ignore = async () => {
    if (!record || busyNow) return;
    setBusy("ignore");
    setActionError("");
    try {
      await write("delete", { type: "memory", id: memoryId });
      setIgnored(true);
      await refreshAll();
    } catch (cause) {
      if (isNotFound(cause)) {
        setIgnored(true);
        await refreshAll();
      } else {
        setActionError(errorText(cause));
      }
    } finally {
      setBusy("");
    }
  };

  const statusLine = (
    <ConfirmCardStatusLine
      state={actionError ? "error" : terminalIgnored ? "idle" : "done"}
      testId="memory-confirm-status"
    >
      {actionError
        || (terminalConfirmed
          ? "已写入简历与打招呼语证据，刷新后仍然保留。"
          : terminalIgnored
            ? "已忽略，这条候选经历不会写入简历。"
            : "确认后才会写入简历与打招呼语证据。")}
    </ConfirmCardStatusLine>
  );

  if (terminal) {
    const shown = confirmedLocal ? value : record ? toFields(record) : value;
    return (
      <NotebookConfirmCard
        icon={FileText}
        title="候选经历"
        variant="note"
        terminal
        isPrimaryActive={isPrimaryActive}
        status={terminalConfirmed ? { tone: "green", label: "已入档" } : { tone: "gray", label: "已忽略" }}
        data-testid="memory-confirm-card"
        statusLine={statusLine}
      >
        {record && !terminalIgnored ? (
          <div className="ou-confirm-memory-readonly">
            <p className="ou-confirm-memory-kicker">{MEMORY_KIND[shown.kind] ?? shown.kind}{shown.mode ? ` · ${shown.mode}` : ""}</p>
            <p className="ou-confirm-memory-title">{shown.title || "（未命名经历）"}</p>
            <p className="ou-confirm-memory-copy"><MarkedText text={shown.body} /></p>
            {record.quote && <p className="ou-confirm-memory-quote"><FileText size={13} aria-hidden /><span>来自你的原话：「{record.quote}」</span></p>}
          </div>
        ) : (
          <p className="ou-confirm-memory-hint">这条候选经历已被忽略，不会写入简历证据。</p>
        )}
      </NotebookConfirmCard>
    );
  }

  return (
    <NotebookConfirmCard
      icon={FileText}
      title="候选经历"
      variant="note"
      isPrimaryActive={isPrimaryActive}
      data-testid="memory-confirm-card"
      tools={(
        <>
          <button type="button" className="ou-icon-button" aria-label="撤销" title="撤销" disabled={!canUndo || busyNow} onClick={undo}><Undo2 size={15} aria-hidden /></button>
          <button type="button" className="ou-icon-button" aria-label="重做" title="重做" disabled={!canRedo || busyNow} onClick={redo}><Redo2 size={15} aria-hidden /></button>
        </>
      )}
      footer={(
        <div className="flex flex-wrap items-center justify-end gap-2">
          <ConfirmCardPrimaryButton disabled={busyNow || !canConfirm} onClick={() => void saveAndConfirm()} data-testid="memory-confirm-submit">
            {busy === "confirm" ? "正在入档…" : "确认入档"}
          </ConfirmCardPrimaryButton>
          <Button variant="secondary" size="sm" disabled={busyNow} onClick={() => void ignore()} data-testid="memory-ignore">
            忽略
          </Button>
        </div>
      )}
      statusLine={statusLine}
    >
      <div className="ou-confirm-memory-fields">
        <div className="ou-confirm-memory-row">
          <span className="ou-confirm-memory-label">类型</span>
          <Select aria-label="经历类型" value={value.kind} onValueChange={(kind) => setValue((prev) => ({ ...prev, kind: kind as MemoryKind, mode: MEMORY_MODE[kind]?.includes(prev.mode) ? prev.mode : "" }))} options={kindOptions} size="sm" disabled={busyNow} />
        </div>
        {modeOptions.length > 0 && (
          <div className="ou-confirm-memory-row">
            <span className="ou-confirm-memory-label">性质</span>
            <Select aria-label="经历性质" value={value.mode} onValueChange={(mode) => setValue((prev) => ({ ...prev, mode }))} options={modeOptions.map((mode) => ({ value: mode, label: mode }))} placeholder="性质未填" size="sm" disabled={busyNow} />
          </div>
        )}
        <div className="ou-confirm-memory-row">
          <span className="ou-confirm-memory-label">标题</span>
          <Input aria-label="经历标题" className="ou-confirm-memory-title-input" value={value.title} disabled={busyNow} onChange={(event) => setValue((prev) => ({ ...prev, title: event.target.value }))} />
        </div>
      </div>
      <BodyEditor value={value.body} disabled={busyNow} onChange={(body) => setValue((prev) => ({ ...prev, body }))} />
      {record?.quote && <p className="ou-confirm-memory-quote"><FileText size={13} aria-hidden /><span>来自你的原话：「{record.quote}」</span></p>}
    </NotebookConfirmCard>
  );
}
