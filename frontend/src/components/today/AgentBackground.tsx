"use client";

// 右栏 Agent 卡里的两块：Dreaming（整理职业记忆，真的跑一次档案巡检）与后台在做（已开启的定时任务）。
import { useState } from "react";
import Link from "next/link";
import useSWR from "swr";
import { MoonStar } from "lucide-react";

import { browserOnlyScheduleMode, formatCadence, useScheduleCatchUp } from "@/components/settings/SchedulesPanel";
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

/** 已开启的定时任务：本机伴侣后台执行；纯网页版（local-web 未连伴侣）打开/切回页面时自动补跑。 */
export function BackgroundTasks() {
  const { data, mutate } = useSWR<{ schedules: CareerScheduleView[] }>("career-os-schedules", () => careerOsApi.schedules(), { revalidateOnFocus: false });
  const browserOnly = browserOnlyScheduleMode();
  useScheduleCatchUp(browserOnly, () => { void mutate(); });
  const enabled = (data?.schedules ?? []).filter((item) => item.spec.enabled);
  if (!enabled.length) return null;
  return (
    <div className="ou-agent-sub" data-testid="background-tasks">
      <h3 className="ou-agent-sub-title">{browserOnly ? "打开页面时自动补跑" : "后台在做"}</h3>
      {browserOnly && (
        <p className="ou-agent-sub-note" data-testid="background-tasks-browser-note">
          网页版不在后台常驻：打开页面或切回本页时自动补跑过期的 0-LLM 定时任务（每 60 秒最多一次）。
        </p>
      )}
      <ul className="ou-agent-auto">
        {enabled.map((item) => (
          <li key={item.id}>
            <span className="ou-agent-auto-dot" aria-hidden />
            {item.title || formatCadence(item.spec)}
            {item.spec.last_run_at && (
              <span className="ou-agent-sub-note">
                {" "}· 上次 {item.spec.last_run_status === "failed" ? "失败" : "运行"} {item.spec.last_run_at.replace("T", " ")}
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
