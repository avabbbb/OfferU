"use client";

import { useState } from "react";
import useSWR from "swr";
import { Check, Copy, RefreshCw, Sparkles } from "lucide-react";

import { Button, Pill } from "@/components/ui";
import { careerOsApi } from "@/lib/api";

/**
 * BYOA (Bring Your Own Agent) 协同加速面板：
 * 展示本机已发现外部 Super Agent 与自动故障转移链、一键将个人求职专长（Specialties）
 * 同步到已接入的外部 Agent，并支持一键复制 1-shot `offeru context` 命令。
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
          <span className="text-xs font-semibold text-[var(--ou-text-primary)]">BYOA 协同与速取协议</span>
          <Pill tone="purple">
            {available.length > 0 ? `已发现 ${available.length} 个本机 Agent` : "通用 CLI / HTTP 模式"}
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
          自动容灾接力链：{data.failover_chain.join(" → ")}（任一外部 Agent 超时或限流自动切下一个）
        </p>
      )}

      <p className="text-xs leading-relaxed text-[var(--ou-text-secondary)]">
        外部 Agent 现可通过单次 <code>offeru context</code> 获取完整求职上下文包，或通过 <code>offeru batch</code> 单进程并行执行多个只读工具。
      </p>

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
