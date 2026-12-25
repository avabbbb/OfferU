"use client";

// 「Agent 已经替你做了」：改动记录里不是你本人做的（内置 Agent、外部 Agent、邮箱同步），最近两天、没撤销的，每件都能撤销。
// 同一批改动（一次邮件同步的状态 + 元数据 + 事项、一次 Agent 工具调用）算一件，撤销整批回滚；撤不了会显示原因。
// 下面「你刚删除的」：你本人最近两天删掉的岗位（连同它的事项），也能在这里撤销。
import { useState } from "react";
import { Check } from "lucide-react";

import { useTool, write, type Change, type Overview } from "@/lib/core";

const USER_ACTOR = "你";
const AGENT_ACTOR = "助手";
const WINDOW_MS = 48 * 60 * 60 * 1000;
const SHOWN = 4;
const INTERNAL_DOC_TITLE_RE = /^__offeru_[a-z0-9_]+__$/i;
const INTERNAL_DOC_SUMMARY_RE = /「(__offeru_[a-z0-9_]+__)」|(?<![a-z0-9_])(__offeru_[a-z0-9_]+__)(?![a-z0-9_])/i;

/** 过滤内部系统状态文档（如 __offeru_inbox_sync_state__），不展示在用户可见的活动流里。 */
export function isInternalSystemChange(change: Pick<Change, "summary"> & { title?: string }): boolean {
  const title = (change.title ?? "").trim();
  if (title && INTERNAL_DOC_TITLE_RE.test(title)) return true;
  return INTERNAL_DOC_SUMMARY_RE.test(change.summary ?? "");
}

/** change.at 是用户时区的墙钟（不带偏移）；「今天 / 昨天」按后端的 today 判断，和今天页同一个钟。 */
function timeLabel(at: string, today: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(at);
  if (!m) return "";
  const [, y, mo, d, hh, mm] = m;
  const hour = Number(hh);
  const hm = `${hh}:${mm}`;
  const dayDiff = Math.round((Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1, Number(today.slice(8, 10)))
    - Date.UTC(Number(y), Number(mo) - 1, Number(d))) / 86400000);
  if (dayDiff === 0) return `${hour < 11 ? "今早" : "今天"} ${hm}`;
  if (dayDiff === 1) return `${hour >= 18 ? "昨晚" : "昨天"} ${hm}`;
  return `${Number(mo)}月${Number(d)}日 ${hm}`;
}

const recent = (c: Change, now: Date) => !c.undone_at && now.getTime() - new Date(c.at).getTime() < WINDOW_MS;

export function agentChanges(items: Change[], now = new Date()): Change[] {
  return items.filter((c) => c.actor !== USER_ACTOR && recent(c, now) && !isInternalSystemChange(c));
}

/** 你本人最近删掉的岗位（删岗会连带它的事项，撤销一起回来）。 */
export function userDeletions(items: Change[], now = new Date()): Change[] {
  const mine = items.filter((c) => c.actor === USER_ACTOR && recent(c, now) && !isInternalSystemChange(c));
  const jobs = mine.filter((c) => c.deleted && c.type === "job");
  const batches = new Set(jobs.map((c) => c.batch).filter(Boolean));
  return mine.filter((c) => jobs.includes(c) || (c.batch && batches.has(c.batch)));
}

export type ChangeGroup = { lead: Change; count: number };

/** 同一批（batch）的改动并成一件：显示岗位那条（删岗那条、改状态那条），撤销时整批回滚。items 新的在前。 */
export function groupChanges(items: Change[]): ChangeGroup[] {
  const groups = new Map<string, Change[]>();
  for (const c of items) {
    const key = c.batch ? `b:${c.batch}` : `c:${c.id}`;
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  return [...groups.values()].map((rows) => {
    const jobRows = rows.filter((c) => c.type === "job");
    const lead = jobRows.find((c) => c.deleted) ?? jobRows[jobRows.length - 1] ?? rows[0];
    return { lead, count: rows.length };
  });
}

function ChangeRows({ groups, today, busy, onUndo }: { groups: ChangeGroup[]; today: string; busy: number | null; onUndo: (c: Change) => void }) {
  return (
    <ul className="ou-done-list">
      {groups.map(({ lead, count }) => (
        <li key={lead.id} className="ou-done">
          <span className="ou-done-ic" aria-hidden><Check size={13} strokeWidth={2.6} /></span>
          <span className="ou-done-t">{lead.summary}{count > 1 ? `（同一次操作共 ${count} 项改动）` : ""}</span>
          <span className="ou-done-time">{[lead.actor !== AGENT_ACTOR && lead.actor !== USER_ACTOR ? lead.actor : "", timeLabel(lead.at, today)].filter(Boolean).join(" · ")}</span>
          <button type="button" className="ou-today-link" disabled={busy === lead.id} onClick={() => onUndo(lead)}>撤销</button>
        </li>
      ))}
    </ul>
  );
}

export function AgentDoneList() {
  const { data } = useTool<{ items: Change[] }>("changes", { limit: 80 });
  const { data: ov } = useTool<Overview>("overview", {}, 5000);
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState("");
  const now = new Date();
  const items = groupChanges(agentChanges(data?.items ?? [], now));
  const deleted = groupChanges(userDeletions(data?.items ?? [], now));
  if (!items.length && !deleted.length) return null;
  const today = ov?.today ?? `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const shown = all ? items : items.slice(0, SHOWN);

  const undo = async (change: Change) => {
    setBusy(change.id);
    setError("");
    try {
      await write("undo", { change_id: change.id });
    } catch (e) {
      setError(`没撤成：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="ou-today-sec" aria-labelledby="done-title" data-testid="agent-done">
      {items.length > 0 && (
        <>
          <div className="ou-today-sec-head">
            <h2 id="done-title" className="ou-today-h2">Agent 已经替你做了 <small>{items.length} 件 · 都可以撤销</small></h2>
          </div>
          <ChangeRows groups={shown} today={today} busy={busy} onUndo={(c) => void undo(c)} />
          {items.length > SHOWN && (
            <button type="button" className="ou-today-link" onClick={() => setAll((v) => !v)}>{all ? "收起" : `还有 ${items.length - SHOWN} 件`}</button>
          )}
        </>
      )}
      {deleted.length > 0 && (
        <>
          <div className="ou-today-sec-head">
            <h2 id={items.length ? undefined : "done-title"} className="ou-today-h2">你刚删除的 <small>{deleted.length} 个岗位 · 可以撤销</small></h2>
          </div>
          <ChangeRows groups={deleted} today={today} busy={busy} onUndo={(c) => void undo(c)} />
        </>
      )}
      {error && <p className="ou-field-error" role="alert">{error}</p>}
    </section>
  );
}
