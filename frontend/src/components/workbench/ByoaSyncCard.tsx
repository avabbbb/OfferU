"use client";

import { useState } from "react";
import useSWR from "swr";
import { Check, Copy, RefreshCw, Sparkles } from "lucide-react";

import { Button, Pill } from "@/components/ui";
import { careerOsApi } from "@/lib/api";

/**
 * BYOA (Bring Your Own Agent) 面板：告诉用户外置 Agent 怎么用 OfferU（与 backend-ts/skill/SKILL.md 一致：
 * 开场 `offeru context`、只读查询合并进 `offeru batch`、没配模型时由 Agent 自己作答、对外动作只写草稿），
 * 展示本机已发现的外置 Agent 与接力顺序，一键复制 `offeru context` 命令，一键把个人求职专长同步给外置 Agent。
 */
export function ByoaSyncCard() {
  const { data, mutate } = useSWR("offeru-byoa-status", () => careerOsApi.byoaStatus(), { revalidateOnFocus: false });
  const [syncing, setSyncing] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [statusMsg, setStatusMsg] = useState("");
  const [error, setError] = useState("");

  if (!data) return null;

  const available = data.super_agents.filter((item) => item.available);

  const handleSyncSpecialties = async () => {
    setSyncing(true);
    setError("");
    setStatusMsg("");
    try {
      const res = await careerOsApi.byoaSyncSpecialties();
      setStatusMsg(
        res.synced_agents.length > 0
          ? `已将 ${res.specialty_count} 个个人求职专长同步到 ${res.synced_agents.join("、")}（写入 ${res.files_written.length} 个 SKILL.md）。`
          : "暂未发现已安装 OfferU Skill 的外部 Agent，请先在上方看板点「连接」。",
      );
      await mutate();
    } catch (err) {
      setError(err instanceof Error ? err.message : "同步个人专长失败");
    } finally {
      setSyncing(false);
    }
  };

  const handleCopyContextCmd = async () => {
    try {
      await navigator.clipboard?.writeText(data.quick_commands.context);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 2000);
    } catch {
      setError("复制失败，请手动运行 offeru context --pretty");
    }
  };

  return (
    <div className="ou-sheet space-y-2.5 p-4" data-testid="byoa-sync-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs font-semibold text-[var(--ou-text-primary)]">外置 Agent 怎么用 OfferU</span>
          <Pill tone="purple">
            {available.length > 0 ? `已发现 ${available.length} 个本机 Agent` : "命令行模式"}
          </Pill>
          {data.syncable_specialties > 0 && (
            <Pill tone="green">可同步专长 {data.syncable_specialties} 个</Pill>
          )}
        </div>
        <Button variant="ghost" size="sm" onClick={() => void mutate()} aria-label="刷新 BYOA 状态">
          <RefreshCw size={12} aria-hidden />
          刷新
        </Button>
      </div>

      {data.failover_chain.length > 0 && (
        <p className="text-xs text-[var(--ou-text-secondary)]">
          接力顺序：{data.failover_chain.join(" → ")}（某个 Agent 超时或限流，就自动换下一个）
        </p>
      )}

      <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-[var(--ou-text-secondary)]" aria-label="外置 Agent 工作约定">
        <li>开场一条 <code>offeru context</code> 拿齐阶段、待办、档案和相关记忆；多个只读查询合并进一次 <code>offeru batch</code>。</li>
        <li>没配模型时，评估、改简历这类步骤会交给你的 Agent 自己作答，答完同一条命令重跑到结束。</li>
        <li>存岗位、写评估、改简历直接生效，都能在「最近改动」撤销；网申、邮件、联系 HR 只写草稿，由你本人发出。</li>
      </ul>

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" size="sm" onClick={() => void handleCopyContextCmd()}>
          {copiedCmd ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
          {copiedCmd ? "已复制速取命令" : "复制 offeru context 命令"}
        </Button>
        {data.can_sync_specialties && (
          <Button variant="primary" size="sm" disabled={syncing} onClick={() => void handleSyncSpecialties()}>
            <Sparkles size={12} aria-hidden />
            {syncing ? "正在同步…" : "同步个人专长到外部 Agent"}
          </Button>
        )}
      </div>

      {statusMsg && <p role="status" className="text-xs text-[var(--ou-tone-green-text)]">{statusMsg}</p>}
      {error && <p role="alert" className="text-xs text-[var(--ou-tone-red-text)]">{error}</p>}
    </div>
  );
}
