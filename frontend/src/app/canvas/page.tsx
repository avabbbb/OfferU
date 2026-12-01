"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Cpu, Gauge, Grid2X2, LayoutGrid, Play, RotateCcw, Sparkles, Square, Zap } from "lucide-react";

import { Button, Pill, type Tone } from "@/components/ui";
import { resolveApiBase } from "@/lib/apiBase";
import { bridgeHeaders } from "@/lib/bridge";

interface CanvasTraceItem {
  id: string;
  label: string;
  persona: string;
  category: string;
  priority: "interactive" | "canvas" | "background";
  message: string;
}

interface CanvasNodeState extends CanvasTraceItem {
  status: "idle" | "running" | "completed" | "failed" | "cancelled";
  duration_ms?: number;
  queued_ms?: number;
  steps_used?: number;
  assistant_message?: string;
  error?: string;
}

interface CanvasSummary {
  total: number;
  succeeded: number;
  failed: number;
  wall_clock_ms: number;
  scheduler?: {
    peakConcurrency: number;
    maxConcurrency: number;
    coalescedExecutions: number;
    latency: { p50Ms: number; p95Ms: number; p99Ms: number; meanMs: number };
    queueWait: { p50Ms: number; p95Ms: number };
  };
  prompt_cache?: {
    hitRate: number;
    speedupFactor: number;
    providerCacheHitRate: number;
    l3CompiledHits: number;
    l2Coalesced: number;
    misses: number;
  };
  prompt_cache_delta?: {
    hits: number;
    misses: number;
    provider_cached_tokens: number;
    provider_input_tokens: number;
  };
}

const PERSONAS = [
  "2027届985计算机本科·前端方向",
  "双非转码硕士·Java/Go后端",
  "海外留学生·AI Agent应用研发",
  "大厂日常实习转正·数据分析",
  "跨专业产品经理·B端SaaS",
  "算法竞赛选手·多模态大模型",
  "暑期实习冲刺·客户端/移动端",
  "社招1年跳槽·全栈工程效能",
  "金融量化复合背景·风控数据",
  "设计转交互开发·创意前端",
];

const SCENARIOS: Array<{ category: string; priority: "interactive" | "canvas" | "background"; template: (i: number) => string }> = [
  { category: "岗位初筛", priority: "canvas", template: (i) => `帮我快速筛查当前岗位池中与我最匹配的 Top 3 岗位，给出优先投递顺序（Trace #${i}）` },
  { category: "简历定制", priority: "interactive", template: (i) => `基于我已确认的项目成果，梳理针对 AI Agent 岗位的简历改写要点并标注缺口（Trace #${i}）` },
  { category: "岗位情报", priority: "canvas", template: (i) => `拆解目标公司同级与 +1 职级 JD 的能力矩阵，列出高频加分项（Trace #${i}）` },
  { category: "模拟面试", priority: "interactive", template: (i) => `结合我的高并发改造经历出一道深挖追问题并给评估维度（Trace #${i}）` },
  { category: "日程统筹", priority: "background", template: (i) => `检查本周逾期与即将到来的笔试面试日程，安排今日准备清单（Trace #${i}）` },
  { category: "邮件草稿", priority: "canvas", template: (i) => `草拟一封面向 HR 的投递跟进邮件，只使用我档案中已确认的事实（Trace #${i}）` },
  { category: "记忆冲突", priority: "background", template: (i) => `核查我的偏好记忆与项目经历是否存在口径冲突或缺少量化数据（Trace #${i}）` },
  { category: "面试复盘", priority: "canvas", template: (i) => `针对最近一场技术面的薄弱环节生成 7 天专项补齐计划（Trace #${i}）` },
  { category: "网申问答", priority: "canvas", template: (i) => `基于我的真实经历起草「最具挑战的系统优化项目」网申开放题回答（Trace #${i}）` },
  { category: "Offer对比", priority: "interactive", template: (i) => `汇总我当前所有处于面试与 Offer 阶段的岗位，按成长性与风险排序（Trace #${i}）` },
];

function build100RealUserTraces(): CanvasNodeState[] {
  return Array.from({ length: 100 }, (_, idx) => {
    const n = idx + 1;
    const scenario = SCENARIOS[idx % SCENARIOS.length];
    const persona = PERSONAS[Math.floor(idx / 10) % PERSONAS.length];
    return {
      id: `trace_${String(n).padStart(3, "0")}`,
      label: `Agent #${String(n).padStart(3, "0")}`,
      persona,
      category: scenario.category,
      priority: scenario.priority,
      message: scenario.template(n),
      status: "idle",
    };
  });
}

function statusTone(status: CanvasNodeState["status"]): Tone {
  switch (status) {
    case "completed": return "green";
    case "running": return "purple";
    case "failed": return "red";
    case "cancelled": return "orange";
    default: return "gray";
  }
}

function statusLabel(status: CanvasNodeState["status"]): string {
  switch (status) {
    case "completed": return "完成";
    case "running": return "运行";
    case "failed": return "失败";
    case "cancelled": return "中止";
    default: return "就绪";
  }
}

function priorityLabel(priority: CanvasNodeState["priority"]): string {
  switch (priority) {
    case "interactive": return "交互";
    case "background": return "后台";
    default: return "画布";
  }
}

export default function AgentCanvasPage() {
  const [nodes, setNodes] = useState<CanvasNodeState[]>(() => build100RealUserTraces());
  const [concurrency, setConcurrency] = useState("100");
  const [running, setRunning] = useState(false);
  const [summary, setSummary] = useState<CanvasSummary | null>(null);
  const [selectedId, setSelectedId] = useState<string>("trace_001");
  const [filterStatus, setFilterStatus] = useState<"all" | "completed" | "running" | "failed">("all");
  const [viewMode, setViewMode] = useState<"cards" | "matrix">("cards");
  const [errorMsg, setErrorMsg] = useState<string>("");
  const abortRef = useRef<AbortController | null>(null);

  const counts = useMemo(() => {
    let completed = 0;
    let failed = 0;
    let active = 0;
    for (const node of nodes) {
      if (node.status === "completed") completed += 1;
      else if (node.status === "failed") failed += 1;
      else if (node.status === "running") active += 1;
    }
    return { completed, failed, active, total: nodes.length };
  }, [nodes]);

  const visibleNodes = useMemo(() => {
    if (filterStatus === "all") return nodes;
    return nodes.filter((node) => node.status === filterStatus);
  }, [nodes, filterStatus]);

  const selectedNode = useMemo(
    () => nodes.find((node) => node.id === selectedId) ?? nodes[0],
    [nodes, selectedId],
  );

  const resetCanvas = useCallback(() => {
    abortRef.current?.abort();
    setRunning(false);
    setSummary(null);
    setErrorMsg("");
    setNodes(build100RealUserTraces());
  }, []);

  const stopAll = useCallback(async () => {
    abortRef.current?.abort();
    await fetch(`${resolveApiBase()}/api/agent/canvas/cancel`, { method: "POST", headers: bridgeHeaders() }).catch(() => undefined);
    setRunning(false);
  }, []);

  const runCanvas100 = useCallback(async () => {
    const limit = Math.min(128, Math.max(1, Math.trunc(Number(concurrency)) || 100));
    setErrorMsg("");
    setSummary(null);
    setRunning(true);
    const initial = build100RealUserTraces().map((n) => ({ ...n, status: "running" as const }));
    setNodes(initial);

    const ctrl = new AbortController();
    abortRef.current = ctrl;

    try {
      const response = await fetch(`${resolveApiBase()}/api/agent/canvas/batch`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...bridgeHeaders() },
        signal: ctrl.signal,
        body: JSON.stringify({
          max_concurrency: limit,
          simulation: true,
          tasks: initial.map((item) => ({
            id: item.id,
            label: item.label,
            persona: item.persona,
            category: item.category,
            priority: item.priority,
            group: item.category,
            sandbox: "read_only",
            max_steps: 4,
            message: item.message,
          })),
        }),
      });
      if (!response.ok) {
        const text = await response.text();
        throw new Error(text || `HTTP ${response.status}`);
      }
      const data = await response.json() as CanvasSummary & {
        results: Array<{
          id: string;
          status: "completed" | "failed" | "cancelled";
          duration_ms: number;
          queued_ms: number;
          steps_used?: number;
          assistant_message?: string;
          error?: string;
        }>;
      };
      const byId = new Map(data.results.map((r) => [r.id, r]));
      setNodes((prev) => prev.map((node) => {
        const hit = byId.get(node.id);
        if (!hit) return node;
        return {
          ...node,
          status: hit.status,
          duration_ms: hit.duration_ms,
          queued_ms: hit.queued_ms,
          steps_used: hit.steps_used,
          assistant_message: hit.assistant_message,
          error: hit.error,
        };
      }));
      setSummary(data);
    } catch (cause) {
      if (!ctrl.signal.aborted) {
        setErrorMsg(cause instanceof Error ? cause.message : String(cause));
        setNodes((prev) => prev.map((n) => (n.status === "running" ? { ...n, status: "failed" } : n)));
      } else {
        setNodes((prev) => prev.map((n) => (n.status === "running" ? { ...n, status: "cancelled" } : n)));
      }
    } finally {
      setRunning(false);
    }
  }, [concurrency]);

  const cacheHitPct = summary ? Math.round((summary.prompt_cache?.hitRate ?? 0) * 100) : null;
  const kvReusePct = summary ? Math.round((summary.prompt_cache?.providerCacheHitRate ?? 0) * 100) : null;

  return (
    <div className="ou-page ou-page-wide flex flex-col gap-6 pb-10" data-testid="agent-canvas-page">
      {/* Unboxed Editorial Studio Header (Refero Apple Duo + Inspora restraint) */}
      <header className="ou-canvas-header">
        <div className="min-w-0 space-y-2">
          <Link
            href="/chat"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--ou-text-tertiary)] transition-colors hover:text-[var(--ou-text-primary)]"
          >
            <ArrowLeft size={13} aria-hidden />
            <span>返回对话助手</span>
          </Link>
          <div className="space-y-1">
            <h1 className="ou-canvas-title m-0">100-Agent 并发画布</h1>
            <p className="ou-canvas-sub m-0">
              单画布并行调度 100 个求职 Agent 节点，通过公平轮转、拥塞控制与多级 Prompt Cache 共享静态前缀。
            </p>
          </div>
        </div>

        <div className="ou-canvas-controls">
          <label className="ou-canvas-limit" htmlFor="canvas-concurrency-input">
            <span>并发上限</span>
            <input
              id="canvas-concurrency-input"
              type="number"
              min={1}
              max={128}
              value={concurrency}
              onChange={(e) => setConcurrency(e.target.value)}
              className="ou-canvas-limit-input"
              data-testid="canvas-concurrency-input"
            />
          </label>
          <Button variant="secondary" size="sm" onClick={resetCanvas} disabled={running} data-testid="canvas-reset">
            <RotateCcw size={13} aria-hidden />
            <span>重置</span>
          </Button>
          {running ? (
            <Button variant="secondary" size="sm" onClick={() => void stopAll()} data-testid="canvas-stop">
              <Square size={13} aria-hidden />
              <span>中止全部</span>
            </Button>
          ) : (
            <Button variant="primary" size="sm" onClick={() => void runCanvas100()} data-testid="canvas-run-100">
              <Play size={13} aria-hidden />
              <span>启动 100 并发</span>
            </Button>
          )}
        </div>
      </header>

      {/* Gallery White 5-Column Hairline Telemetry Ribbon + 100-Cell Live Strip */}
      <section className="ou-canvas-telemetry" data-testid="canvas-telemetry">
        <div className="ou-canvas-kpis">
          <div className="ou-canvas-kpi" data-testid="canvas-progress-pill">
            <span className="ou-canvas-kpi-label">完成进度</span>
            <span className="ou-canvas-kpi-value">{counts.completed} / {counts.total}</span>
            <span className="ou-canvas-kpi-foot">
              {counts.failed > 0 ? `${counts.failed} 失败` : running ? `${counts.active} 个运行中` : counts.completed === 100 ? "全部节点已完成" : "100 条真实 Trace 就绪"}
            </span>
          </div>

          <div className="ou-canvas-kpi" data-testid="canvas-wallclock-pill">
            <span className="ou-canvas-kpi-label"><Zap size={12} aria-hidden />端到端总耗时</span>
            <span className="ou-canvas-kpi-value">{summary ? `${summary.wall_clock_ms.toFixed(1)} ms` : "—"}</span>
            <span className="ou-canvas-kpi-foot">{summary ? "单批次并发完成" : "启动后实时统计"}</span>
          </div>

          <div className="ou-canvas-kpi" data-testid="canvas-peak-pill">
            <span className="ou-canvas-kpi-label"><Cpu size={12} aria-hidden />峰值并发</span>
            <span className="ou-canvas-kpi-value">{summary ? `${summary.scheduler?.peakConcurrency ?? 0}` : "—"}</span>
            <span className="ou-canvas-kpi-foot">上限 {concurrency || 100} · DRR 公平调度</span>
          </div>

          <div className="ou-canvas-kpi" data-testid="canvas-cache-pill">
            <span className="ou-canvas-kpi-label"><Sparkles size={12} aria-hidden />Prompt Cache</span>
            <span className="ou-canvas-kpi-value">{cacheHitPct !== null ? `${cacheHitPct}%` : "—"}</span>
            <span className="ou-canvas-kpi-foot">{kvReusePct !== null ? `KV 前缀复用 ${kvReusePct}%` : "L1/L2/L3 多级前缀复用"}</span>
          </div>

          <div className="ou-canvas-kpi" data-testid="canvas-latency-pill">
            <span className="ou-canvas-kpi-label"><Gauge size={12} aria-hidden />单节点 P50 / P95</span>
            <span className="ou-canvas-kpi-value">
              {summary ? `${summary.scheduler?.latency.p50Ms.toFixed(1) ?? "0"} / ${summary.scheduler?.latency.p95Ms.toFixed(1) ?? "0"} ms` : "—"}
            </span>
            <span className="ou-canvas-kpi-foot">
              {summary ? `合并执行 ${summary.scheduler?.coalescedExecutions ?? 0} 次` : "SingleFlight 请求折叠"}
            </span>
          </div>
        </div>

        {/* 100-Cell Live Telemetry Matrix Strip (Inspora dot-bar aesthetic) */}
        <div className="ou-canvas-matrix-strip" role="list" aria-label="100 个 Agent 实时状态分布">
          {nodes.map((node) => (
            <button
              key={node.id}
              type="button"
              role="listitem"
              title={`${node.label} · ${node.category} · ${statusLabel(node.status)}${node.duration_ms !== undefined ? ` (${node.duration_ms.toFixed(1)} ms)` : ""}`}
              aria-label={`定位到 ${node.label}`}
              data-status={node.status}
              data-selected={node.id === selectedNode?.id ? "true" : "false"}
              className="ou-canvas-dot"
              onClick={() => setSelectedId(node.id)}
            />
          ))}
        </div>

        {/* Filter & View Switch Bar */}
        <div className="ou-canvas-strip-bar">
          <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="按节点状态筛选">
            {(["all", "completed", "running", "failed"] as const).map((tab) => (
              <Button
                key={tab}
                size="sm"
                variant={filterStatus === tab ? "secondary" : "ghost"}
                onClick={() => setFilterStatus(tab)}
                data-testid={`canvas-filter-${tab}`}
              >
                {tab === "all" ? `全部 (${counts.total})` : tab === "completed" ? `已完成 (${counts.completed})` : tab === "running" ? `运行中 (${counts.active})` : `失败 (${counts.failed})`}
              </Button>
            ))}
          </div>

          <div className="ou-segment" role="group" aria-label="视图模式">
            <button
              type="button"
              className="ou-segment-item"
              aria-pressed={viewMode === "cards"}
              aria-selected={viewMode === "cards"}
              onClick={() => setViewMode("cards")}
            >
              <LayoutGrid size={13} aria-hidden />
              <span>卡片</span>
            </button>
            <button
              type="button"
              className="ou-segment-item"
              aria-pressed={viewMode === "matrix"}
              aria-selected={viewMode === "matrix"}
              onClick={() => setViewMode("matrix")}
            >
              <Grid2X2 size={13} aria-hidden />
              <span>10×10 矩阵</span>
            </button>
          </div>
        </div>

        {errorMsg && <p role="alert" className="m-0 px-4 pb-3 text-xs text-[var(--ou-color-danger)]">{errorMsg}</p>}
      </section>

      {/* Main Split Stage: Sculpted Agent Grid + Sticky Editorial Inspector */}
      <div className="ou-canvas-stage">
        <section className="ou-canvas-grid-panel">
          <div
            className={viewMode === "matrix" ? "ou-canvas-grid-compact" : "ou-canvas-grid"}
            data-testid="canvas-grid"
          >
            {visibleNodes.map((node) => {
              const isSelected = node.id === selectedNode?.id;
              if (viewMode === "matrix") {
                return (
                  <button
                    key={node.id}
                    type="button"
                    onClick={() => setSelectedId(node.id)}
                    data-testid={`canvas-node-${node.id}`}
                    data-selected={isSelected ? "true" : "false"}
                    aria-pressed={isSelected}
                    title={`${node.label} · ${node.category} · ${statusLabel(node.status)}`}
                    className="ou-canvas-node-compact"
                  >
                    <span className="ou-canvas-status-dot" data-status={node.status} />
                    <span className="font-mono text-xs font-medium text-[var(--ou-text-primary)]">{node.id.slice(-3)}</span>
                  </button>
                );
              }
              return (
                <button
                  key={node.id}
                  type="button"
                  onClick={() => setSelectedId(node.id)}
                  data-testid={`canvas-node-${node.id}`}
                  data-selected={isSelected ? "true" : "false"}
                  aria-pressed={isSelected}
                  className="ou-canvas-node"
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="font-mono text-xs font-medium text-[var(--ou-text-tertiary)]">#{node.id.slice(-3)}</span>
                    <span className="inline-flex items-center gap-1.5 text-xs text-[var(--ou-text-tertiary)]">
                      <span className="ou-canvas-status-dot" data-status={node.status} />
                      <span>{statusLabel(node.status)}</span>
                    </span>
                  </div>
                  <span className="line-clamp-1 text-sm font-medium text-[var(--ou-text-primary)]">{node.category}</span>
                  <div className="mt-1 flex w-full items-center justify-between gap-2 text-xs text-[var(--ou-text-tertiary)]">
                    <span className="truncate">{priorityLabel(node.priority)}</span>
                    <span className="shrink-0 whitespace-nowrap font-mono tabular-nums">
                      {node.duration_ms !== undefined ? `${node.duration_ms.toFixed(1)} ms` : "—"}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        <aside className="ou-canvas-inspector ou-spiral-card" data-testid="canvas-inspector">
          <div className="ou-spiral-rings" aria-hidden>
            <span className="ou-spiral-ring" />
            <span className="ou-spiral-ring" />
            <span className="ou-spiral-ring" />
          </div>
          <div className="flex items-start justify-between gap-2 border-b border-dashed border-[var(--ou-line-separator)] pb-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <img src="/mascot/naiwa-thinking.webp" alt="" width={28} height={28} className="h-7 w-7 shrink-0 object-contain" />
              <div className="min-w-0">
                <p className="m-0 text-xs text-[var(--ou-text-tertiary)]">节点手账详情</p>
                <h2 className="m-0 mt-0.5 text-base font-bold tracking-tight text-[var(--ou-text-primary)]">
                  {selectedNode?.label ?? "节点详情"}
                </h2>
              </div>
            </div>
            {selectedNode && <Pill tone={statusTone(selectedNode.status)}>{statusLabel(selectedNode.status)}</Pill>}
          </div>

          {selectedNode && (
            <div className="flex flex-col gap-3.5 text-xs">
              <div className="space-y-1">
                <div className="text-[var(--ou-text-tertiary)]">模拟用户画像</div>
                <div className="text-sm font-medium text-[var(--ou-text-primary)]">{selectedNode.persona}</div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <Pill tone="blue">{selectedNode.category}</Pill>
                <Pill tone="gray">队列 · {priorityLabel(selectedNode.priority)}</Pill>
                {selectedNode.duration_ms !== undefined && (
                  <Pill tone="green">{selectedNode.duration_ms.toFixed(1)} ms</Pill>
                )}
              </div>

              {kvReusePct !== null && selectedNode.status === "completed" && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[var(--ou-text-secondary)]">
                    <span>Prompt Cache 前缀复用</span>
                    <span className="font-mono font-semibold tabular-nums text-[var(--ou-text-primary)]">{kvReusePct}%</span>
                  </div>
                  <div className="ou-canvas-kv-track">
                    <div className="ou-canvas-kv-fill" style={{ width: `${Math.min(100, Math.max(0, kvReusePct))}%` }} />
                  </div>
                </div>
              )}

              <div className="space-y-1.5">
                <div className="text-[var(--ou-text-tertiary)]">用户 Trace 指令</div>
                <p className="ou-canvas-well m-0">{selectedNode.message}</p>
              </div>

              {selectedNode.assistant_message && (
                <div className="space-y-1.5">
                  <div className="text-[var(--ou-text-tertiary)]">Agent 执行结果</div>
                  <p className="ou-canvas-well m-0 font-mono" data-testid="canvas-inspector-reply">
                    {selectedNode.assistant_message}
                  </p>
                </div>
              )}

              {selectedNode.error && (
                <p role="alert" className="m-0 text-[var(--ou-color-danger)]">{selectedNode.error}</p>
              )}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
