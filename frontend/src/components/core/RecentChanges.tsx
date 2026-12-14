"use client";

import { useState } from "react";

import { type Change, write } from "@/lib/core";

/** 谁改了什么，一键撤销。Agent 直接写，靠这里兜底。 */
export function RecentChanges({ items }: { items: Change[] }) {
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState("");
  if (!items.length) return null;
  // 撤销按批次：同一次操作的改动一起撤；之后又被改过会 409，把原因显示出来，不再悄悄失败。
  const undo = async (id: number) => {
    setBusy(id);
    setError("");
    try {
      await write("undo", { change_id: id });
    } catch (e) {
      setError(`没撤成：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };
  return (
    <section>
      <h2 className="text-[13px] font-medium text-[var(--foreground-muted)]">最近改动</h2>
      <ul className="mt-2 divide-y divide-[var(--border)]">
        {items.map((change) => (
          <li key={change.id} className="flex items-baseline justify-between gap-4 py-2 text-[13px]">
            <span className={change.undone_at ? "text-[var(--foreground-muted)] line-through" : "text-[var(--foreground)]"}>
              {change.summary}
              <span className="ml-2 text-[12px] text-[var(--foreground-muted)]">{change.actor} · {change.at.slice(5, 16).replace("T", " ")}</span>
            </span>
            {!change.undone_at && (
              <button type="button" disabled={busy === change.id} className="shrink-0 text-[12px] text-[var(--foreground-muted)] hover:text-[var(--foreground)]"
                onClick={() => void undo(change.id)}>
                撤销
              </button>
            )}
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="ou-field-error">{error}</p>}
    </section>
  );
}
