"use client";

import Link from "next/link";
import useSWR from "swr";
import { ChevronDown, Cpu, Layers, ShieldCheck, Sparkles, Zap } from "lucide-react";

import { Pill, Popover } from "@/components/ui";
import { careerOsApi, type InfraTelemetryView } from "@/lib/api";

/**
 * Apple HIG Control Layer Capsule (Decision #2 · Day-7 Active Workspace):
 * Floats calmly above the warm notebook grid paper, converging KV Prefix Cache hit rate,
 * ReCAP reversible compaction savings, GEPA skill evolution, MCP readiness, and the
 * Local Free vs Deep Agentic Accelerator value boundary into a zero-clutter progressive popover.
 */
export function InfraControlHud({ telemetryOverride }: { telemetryOverride?: InfraTelemetryView | null }) {
  const { data } = useSWR<InfraTelemetryView>(
    telemetryOverride ? null : "career-os-infra-telemetry",
    () => careerOsApi.infraTelemetry(),
    { refreshInterval: 15000, revalidateOnFocus: false },
  );

  const tel = telemetryOverride ?? data;
  if (!tel) return null;

  const kvPct = tel.kv_cache.prefix_hit_rate_pct;
  const savePct = tel.recap.estimated_savings_pct;
  const factuality = tel.gepa_rsi.best_factuality_score;
  const kvLabel = kvPct == null ? "KV 待采样" : `KV 命中 ${kvPct}%`;

  return (
    <Popover
      align="end"
      label="Agent 引擎、KV 缓存与能力分层状态"
      className="w-[22rem] max-w-[calc(100vw-2rem)]"
      trigger={
        <button
          type="button"
          className="ou-hud-pill"
          data-testid="infra-control-hud-trigger"
          aria-label="展开 Agent 引擎与 KV 省钱遥测"
        >
          <span className="ou-hud-dot" aria-hidden />
          <Zap size={12} aria-hidden className="text-[var(--ou-color-purple)]" />
          <span>{kvLabel} · 省 {savePct}% 算力</span>
          <ChevronDown size={12} aria-hidden className="text-[var(--ou-text-tertiary)]" />
        </button>
      }
    >
      <div className="space-y-3" data-testid="infra-control-hud-popover">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Cpu size={14} aria-hidden className="text-[var(--ou-color-purple)]" />
            <span className="text-xs font-bold text-[var(--ou-text-primary)]">OfferU Agent 引擎实时遥测</span>
          </div>
          <Pill tone="green">0 B 云端上传</Pill>
        </div>

        {/* Core live telemetry grid */}
        <div className="grid grid-cols-2 gap-2">
          <div className="ou-canvas-well space-y-0.5 p-2.5" data-testid="infra-kv-cache-card">
            <p className="text-xs text-[var(--ou-text-tertiary)]">KV 静态前缀命中</p>
            <p className="text-sm font-bold tabular-nums text-[var(--ou-text-primary)]">{kvPct == null ? "待采样" : `${kvPct}%`}</p>
            <p className="text-xs text-[var(--ou-text-secondary)]">
              {kvPct == null ? "还没有真实缓存请求采样" : tel.kv_cache.system_prefix_immutable ? "前缀锁死不可变" : "自适应前缀"}
            </p>
          </div>
          <div className="ou-canvas-well space-y-0.5 p-2.5">
            <p className="text-xs text-[var(--ou-text-tertiary)]">ReCAP 可逆压缩</p>
            <p className="text-sm font-bold tabular-nums text-[var(--ou-tone-green-text)]">
              {savePct > 0 ? `省 ${savePct}% · ${tel.recap.compression_ratio}×` : "省 0%（暂无真实样本）"}
            </p>
            <p className="text-xs text-[var(--ou-text-secondary)]">
              金盾证据 {tel.recap.shielded_evidence_count} 条
            </p>
          </div>
          <div className="ou-canvas-well space-y-0.5 p-2.5" data-testid="infra-factuality-card">
            <p className="text-xs text-[var(--ou-text-tertiary)]">GEPA 专长进化</p>
            <p className="text-sm font-bold tabular-nums text-[var(--ou-text-primary)]">
              {tel.gepa_rsi.active_specialties} 项激活
            </p>
            <p className="text-xs text-[var(--ou-text-secondary)]">
              {factuality == null ? "事实忠实度 待评测" : `事实忠实度 ${factuality}%`}
            </p>
          </div>
          <div className="ou-canvas-well space-y-0.5 p-2.5">
            <p className="text-xs text-[var(--ou-text-tertiary)]">本地数据主权</p>
            <p className="text-sm font-bold tabular-nums text-[var(--ou-text-primary)]">
              {tel.data_sovereignty.record_count} 条记录
            </p>
            <p className="text-xs text-[var(--ou-text-secondary)]">
              {tel.data_sovereignty.undoable_changes_count} 笔可一键撤销
            </p>
          </div>
        </div>

        {/* Protocol badges */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="ou-nb-tape ou-nb-tape-lavender">AG-UI v{tel.protocols.ag_ui_version}</span>
          <span className="ou-nb-tape ou-nb-tape-sky">A2UI 声明式卡片</span>
          <span className="ou-nb-tape ou-nb-tape-mint">
            {tel.protocols.mcp_http_ready ? "MCP /mcp 已就绪" : "浏览器本地沙箱"}
          </span>
        </div>

        {/* Concise Capability Boundary Reminder */}
        <div className="ou-nb-card-foot space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--ou-text-secondary)]">
            <Layers size={12} aria-hidden />
            <span>能力分层透明一览</span>
          </div>
          <div className="space-y-1.5 text-xs text-[var(--ou-text-secondary)]">
            <div className="flex items-start gap-1.5">
              <ShieldCheck size={13} aria-hidden className="mt-0.5 shrink-0 text-[var(--ou-tone-green-text)]" />
              <span>
                <strong className="text-[var(--ou-text-primary)]">本地零成本：</strong>
                0-Token 初筛、本地隐私库、手账看板、BYOK 自由切模型
              </span>
            </div>
            <div className="flex items-start gap-1.5">
              <Sparkles size={13} aria-hidden className="mt-0.5 shrink-0 text-[var(--ou-color-purple)]" />
              <span>
                <strong className="text-[var(--ou-text-primary)]">深度代理加速：</strong>
                同级/+1 对标、零编造原汤改简历、7×24 盯邮箱与 GEPA 进化
              </span>
            </div>
          </div>
          <div className="flex items-center justify-between pt-1">
            <Link href="/settings" className="text-xs font-semibold text-[var(--ou-color-purple)] hover:underline">
              管理模型、邮箱与外部 Agent →
            </Link>
          </div>
        </div>
      </div>
    </Popover>
  );
}
