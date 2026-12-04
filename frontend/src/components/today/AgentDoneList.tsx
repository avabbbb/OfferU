"use client";

// 「Agent 已经替你做了」：改动记录里不是你本人做的（内置 Agent、外部 Agent、邮箱同步），最近两天、没撤销的，每条都能撤销。
import { useState } from "react";
import { Check } from "lucide-react";

import { useTool, write, type Change } from "@/lib/core";

const USER_ACTOR = "你";
const AGENT_ACTOR = "助手";
const WINDOW_MS = 48 * 60 * 60 * 1000;
const SHOWN = 4;

function timeLabel(at: string, now: Date): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const dayDiff = Math.round((new Date(now.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86400000);
  if (dayDiff === 0) return `${d.getHours() < 11 ? "今早" : "今天"} ${hm}`;
  if (dayDiff === 1) return `${d.getHours() >= 18 ? "昨晚" : "昨天"} ${hm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

export function agentChanges(items: Change[], now = new Date()): Change[] {
  return items.filter((c) => c.actor !== USER_ACTOR && !c.undone_at && now.getTime() - new Date(c.at).getTime() < WINDOW_MS);
}

export function AgentDoneList() {
  const { data } = useTool<{ items: Change[] }>("changes", { limit: 80 });
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState<number | null>(null);
  const now = new Date();
  const items = agentChanges(data?.items ?? [], now);
  if (!items.length) return null;
  const shown = all ? items : items.slice(0, SHOWN);

  const undo = async (change: Change) => {
    setBusy(change.id);
    try {
      await write("undo", { change_id: change.id });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="ou-today-sec" aria-labelledby="done-title" data-testid="agent-done">
      <div className="ou-today-sec-head">
        <h2 id="done-title" className="ou-today-h2">Agent 已经替你做了 <small>{items.length} 件 · 都可以撤销</small></h2>
      </div>
      <ul className="ou-done-list">
        {shown.map((change) => (
          <li key={change.id} className="ou-done">
            <span className="ou-done-ic" aria-hidden><Check size={13} strokeWidth={2.6} /></span>
            <span className="ou-done-t">{change.summary}</span>
            <span className="ou-done-time">{[change.actor !== AGENT_ACTOR ? change.actor : "", timeLabel(change.at, now)].filter(Boolean).join(" · ")}</span>
            <button type="button" className="ou-today-link" disabled={busy === change.id} onClick={() => void undo(change)}>撤销</button>
          </li>
        ))}
      </ul>
      {items.length > SHOWN && (
        <button type="button" className="ou-today-link" onClick={() => setAll((v) => !v)}>{all ? "收起" : `还有 ${items.length - SHOWN} 件`}</button>
      )}
    </section>
  );
}
