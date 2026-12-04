"use client";

// 「等你决定」：只在真有待你点头的事时出现——Agent 写下但你还没确认的经历、排队等确认的操作、Run 里等你回答的问题。
import { useState } from "react";
import Link from "next/link";

import { Button, Pill } from "@/components/ui";
import { useAgentStatus } from "@/lib/agentStatus";
import { openAgentRail } from "@/lib/agentCompose";
import { MEMORY_KIND, useTool, write, type Memory } from "@/lib/core";

export function DecisionCard() {
  const { pending, asking } = useAgentStatus();
  const { data } = useTool<{ items: Memory[] }>("list", { type: "memory", full: true, limit: 500 });
  const [busy, setBusy] = useState(false);
  const unconfirmed = (data?.items ?? []).filter((m) => m.confirmed === false);
  const memory = unconfirmed[0];
  const total = unconfirmed.length + (pending.length ? 1 : 0) + (asking ? 1 : 0);
  if (!total) return null;

  const decide = async (keep: boolean) => {
    if (!memory) return;
    setBusy(true);
    try {
      if (keep) await write("save", { type: "memory", id: memory.id, data: { confirmed: true } });
      else await write("delete", { type: "memory", id: memory.id });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="ou-today-sec" aria-labelledby="decide-title" data-testid="decision-card">
      <div className="ou-today-sec-head">
        <h2 id="decide-title" className="ou-today-h2">等你决定 <small>{total} 件</small></h2>
      </div>
      <div className="ou-decide">
        {memory && (
          <div className="ou-decide-item">
            <p className="ou-decide-q"><Pill tone="yellow">{MEMORY_KIND[memory.kind] ?? "经历"}</Pill><b>把这段经历写进档案？</b></p>
            <p className="ou-decide-quote">「{memory.body || memory.title}」</p>
            <p className="ou-decide-why">Agent 从你的记录里整理出来的。写进档案后，改简历和准备面试会用到它；随时可以撤回。</p>
            <div className="ou-decide-actions">
              <Button variant="primary" size="sm" disabled={busy} onClick={() => void decide(true)}>写进档案</Button>
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => void decide(false)}>先不要</Button>
              {unconfirmed.length > 1 && <Link className="ou-today-link" href="/profile">还有 {unconfirmed.length - 1} 条</Link>}
            </div>
          </div>
        )}
        {pending.length > 0 && (
          <div className="ou-decide-item">
            <p className="ou-decide-q"><b>{pending.length} 个操作等你确认</b></p>
            <p className="ou-decide-why">{pending.slice(0, 2).map((item) => item.summary || item.operation).join("；")}</p>
            <div className="ou-decide-actions">
              <Button variant={memory ? "secondary" : "primary"} size="sm" onClick={() => window.dispatchEvent(new Event("offeru-open-agent-actions"))}>去确认</Button>
            </div>
          </div>
        )}
        {asking && (
          <div className="ou-decide-item">
            <p className="ou-decide-q"><b>Agent 有个问题等你回答</b></p>
            <div className="ou-decide-actions">
              <button type="button" className="ou-button ou-button-secondary ou-button-sm" onClick={openAgentRail}>去回答</button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
