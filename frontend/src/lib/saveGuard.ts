// 保存失败要看得见：失焦 / 停顿自动保存失败时留住输入、给「重试」，有没存上的改动时关页面先提醒。
import { useEffect, useRef, useState } from "react";

export const saveErrorText = (error: unknown): string =>
  "没存上：" + (error instanceof Error && error.message ? error.message : "保存失败");

/** 有没存上的改动时，关闭 / 刷新页面前让浏览器先问一句。 */
export function useBeforeUnload(dirty: boolean): void {
  useEffect(() => {
    if (!dirty || typeof window === "undefined") return undefined;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
}

/**
 * 失焦即存的一个字段：
 * - 正在输入（有焦点）或上次没存上时，外面（轮询、Agent）传进来的新值不覆盖你正在写的内容；
 * - 保存失败留住输入、给出错误和 retry；
 * - 有焦点且改过、或没存上时，关页面先提醒。
 */
export function useFieldDraft(value: string | undefined, onSave: (next: string | null) => Promise<unknown>) {
  const [draft, setDraft] = useState(value ?? "");
  const [focused, setFocused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const hold = useRef(false);
  hold.current = focused || error !== null || saving;
  useEffect(() => { if (!hold.current) setDraft(value ?? ""); }, [value]);
  const dirty = draft !== (value ?? "");
  useBeforeUnload(dirty && (focused || error !== null || saving));

  const commit = async () => {
    if (draft === (value ?? "")) { setError(null); return; }
    setSaving(true);
    try {
      await onSave(draft.trim() || null);
      setError(null);
    } catch (cause) {
      setError(saveErrorText(cause));
    } finally {
      setSaving(false);
    }
  };

  return {
    draft, error, saving,
    setDraft,
    onFocus: () => setFocused(true),
    onBlur: () => { setFocused(false); void commit(); },
    retry: () => void commit(),
  };
}
