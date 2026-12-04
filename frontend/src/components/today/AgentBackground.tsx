"use client";

// 右栏 Agent 卡里的两块：Dreaming（整理职业记忆，真的跑一次档案巡检）与后台在做（已开启的定时任务）。
import { useState } from "react";
import Link from "next/link";
import useSWR from "swr";
import { MoonStar } from "lucide-react";

import { formatCadence } from "@/components/settings/SchedulesPanel";
import { careerOsApi, type CareerScheduleView, type ProductDreamPreviewView } from "@/lib/api";
import { beginAgentWork } from "@/lib/agentStatus";

/** Dreaming：点一下就整理一次职业记忆（合并重复、纠正时间、收入档案），结果去档案页确认。 */
export function DreamingBlock() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ProductDreamPreviewView | null>(null);
  const [error, setError] = useState("");
  const dream = async () => {
    setBusy(true);
    setError("");
    const end = beginAgentWork("dreaming", "Dreaming · 正在整理你的职业记忆");
    try {
      setResult(await careerOsApi.profileDreamPreview());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "这次没整理成");
    } finally {
      end();
      setBusy(false);
    }
  };
  const count = result?.actions.length ?? 0;
  return (
    <div className="ou-agent-sub" data-testid="dreaming-block">
      <div className="ou-agent-sub-row">
        <MoonStar size={16} strokeWidth={1.75} aria-hidden />
        <span className="ou-agent-sub-title">Dreaming</span>
        <button type="button" className="ou-today-link" disabled={busy} onClick={() => void dream()}>
          {busy ? "整理中…" : "整理记忆"}
        </button>
      </div>
      {result && (
        <p className="ou-agent-sub-note">
          {count ? <>{result.headline} <Link href="/profile">去档案看 {count} 条</Link></> : "记忆很干净，没有要整理的。"}
        </p>
      )}
      {error && <p className="ou-agent-sub-note" role="alert">{error}</p>}
    </div>
  );
}

/** 后台在做：已开启的定时任务；一个都没有就不显示。 */
export function BackgroundTasks() {
  const { data } = useSWR<{ schedules: CareerScheduleView[] }>("career-os-schedules", () => careerOsApi.schedules(), { revalidateOnFocus: false });
  const enabled = (data?.schedules ?? []).filter((item) => item.spec.enabled);
  if (!enabled.length) return null;
  return (
    <div className="ou-agent-sub" data-testid="background-tasks">
      <h3 className="ou-agent-sub-title">后台在做</h3>
      <ul className="ou-agent-auto">
        {enabled.map((item) => (
          <li key={item.id}><span className="ou-agent-auto-dot" aria-hidden />{item.title || formatCadence(item.spec)}</li>
        ))}
      </ul>
    </div>
  );
}
