"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Cpu, Layers, Play, RotateCcw, Square, Zap } from "lucide-react";

import { Button, Input, Pill, SegmentedProgress, type Tone } from "@/components/ui";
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

export default function AgentCanvasPage() {
  const [nodes, setNodes] = useState<CanvasNodeState[]>(() => build100RealUserTraces());
  const [concurrency, setConcurrency] = useState("100");
  const [running, setRunning] = useState(false);
  const [summary, setSummary] = useState<CanvasSummary | null>(null);
  const [selectedId, setSelectedId] = useState<string>("trace_001");
  const [filterStatus, setFilterStatus] = useState<"all" | "completed" | "running" | "failed">("all");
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

  const progressDoneSegments = Math.round((counts.completed / Math.max(1, counts.total)) * 20);

  return (
    <div className="ou-page ou-page-wide flex flex-col gap-4 pb-8" data-testid="agent-canvas-page">
      <header className="ou-sheet flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <Link href="/chat" className="ou-button ou-button-secondary ou-button-sm no-underline">
            <ArrowLeft size={14} aria-hidden />
            <span>返回助手</span>
          </Link>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Layers size={16} aria-hidden className="text-[var(--ou-color-purple)]" />
              <h1 className="m-0 text-base font-semibold text-[var(--ou-text-primary)]">100-Agent 高并发画布</h1>
              <Pill tone="purple">DRR + Vegas/AIMD + SingleFlight</Pill>
            </div>
            <p className="m-0 mt-0.5 text-xs text-[var(--ou-text-secondary)]">
              单画布同时调度 100 个独立 Agent 节点 · 多级 Prompt Cache 共享静态前缀 · 结构共享低内存内核
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs text-[var(--ou-text-secondary)]" htmlFor="canvas-concurrency-input">
            <span>并发上限</span>
            <Input
              id="canvas-concurrency-input"
              type="number"
              min={1}
              max={128}
              value={concurrency}
              onChange={(e) => setConcurrency(e.target.value)}
              className="w-20"
              data-testid="canvas-concurrency-input"
            />
          </label>
          <Button variant="secondary" size="sm" onClick={resetCanvas} disabled={running} data-testid="canvas-reset">
            <RotateCcw size={13} aria-hidden />
            <span>重置 100 Trace</span>
          </Button>
          {running ? (
            <Button variant="secondary" size="sm" onClick={() => void stopAll()} data-testid="canvas-stop">
              <Square size={13} aria-hidden />
              <span>中止全部</span>
            </Button>
          ) : (
            <Button variant="primary" size="sm" onClick={() => void runCanvas100()} data-testid="canvas-run-100">
              <Play size={13} aria-hidden />
              <span>启动 100 并发 Agent</span>
            </Button>
          )}
        </div>
      </header>

      {/* Live Progress & Telemetry Strip */}
      <section className="ou-sheet flex flex-col gap-3 px-4 py-3" data-testid="canvas-telemetry">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--ou-text-secondary)]">
          <div className="flex flex-wrap items-center gap-2">
            <Pill tone={counts.completed === 100 ? "green" : running ? "purple" : "gray"} data-testid="canvas-progress-pill">
              进度 {counts.completed} / {counts.total}
            </Pill>
            {summary && (
              <>
                <Pill tone="blue" data-testid="canvas-wallclock-pill">
                  <Zap size={11} aria-hidden />
                  总耗时 {summary.wall_clock_ms.toFixed(1)} ms
                </Pill>
                <Pill tone="purple" data-testid="canvas-peak-pill">
                  <Cpu size={11} aria-hidden />
                  峰值并发 {summary.scheduler?.peakConcurrency ?? 0}
                </Pill>
                <Pill tone="green" data-testid="canvas-cache-pill">
                  Prompt Cache 命中 {Math.round((summary.prompt_cache?.hitRate ?? 0) * 100)}% · KV 前缀复用 {Math.round((summary.prompt_cache?.providerCacheHitRate ?? 0) * 100)}%
                </Pill>
                <Pill tone="gray" data-testid="canvas-latency-pill">
                  单 Agent P50 {summary.scheduler?.latency.p50Ms.toFixed(1) ?? "0"} ms / P95 {summary.scheduler?.latency.p95Ms.toFixed(1) ?? "0"} ms
                </Pill>
              </>
            )}
          </div>

          <div className="flex items-center gap-1">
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
        </div>
        <SegmentedProgress total={20} done={progressDoneSegments} label={`100 并发 Agent 进度 ${counts.completed}/${counts.total}`} />
        {errorMsg && <p role="alert" className="m-0 text-xs text-[var(--ou-color-danger)]">{errorMsg}</p>}
      </section>

      {/* Main Split: 100-Agent Canvas Grid + Selected Node Inspector */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-4">
        <section className="ou-sheet lg:col-span-3 p-3">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 md:grid-cols-5" data-testid="canvas-grid">
            {visibleNodes.map((node) => {
              const isSelected = node.id === selectedNode?.id;
              return (
                <button
                  key={node.id}
                  type="button"
                  onClick={() => setSelectedId(node.id)}
                  data-testid={`canvas-node-${node.id}`}
                  aria-pressed={isSelected}
                  className={`flex flex-col items-start gap-1 rounded-[var(--ou-radius-md)] p-2.5 text-left transition-colors ${
                    isSelected
                      ? "bg-[var(--ou-bg-surface-solid)] ring-1 ring-[var(--ou-line-strong)]"
                      : "bg-[var(--ou-bg-control)] hover:bg-[var(--ou-bg-hover)]"
                  }`}
                >
                  <div className="flex w-full items-center justify-between gap-1">
                    <span className="whitespace-nowrap font-mono text-xs font-medium text-[var(--ou-text-primary)]">#{node.id.slice(-3)}</span>
                    <Pill tone={statusTone(node.status)}>{statusLabel(node.status)}</Pill>
                  </div>
                  <span className="line-clamp-1 text-xs text-[var(--ou-text-secondary)]">{node.category}</span>
                  <div className="flex w-full items-center justify-between text-xs text-[var(--ou-text-tertiary)]">
                    <span className="truncate">{node.priority}</span>
                    {node.duration_ms !== undefined && <span className="font-mono">{node.duration_ms.toFixed(1)}ms</span>}
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        <aside className="ou-sheet flex flex-col gap-3 p-4 lg:sticky lg:top-4 lg:self-start" data-testid="canvas-inspector">
          <div className="flex items-center justify-between gap-2">
            <h2 className="m-0 text-sm font-semibold text-[var(--ou-text-primary)]">{selectedNode?.label ?? "节点详情"}</h2>
            {selectedNode && <Pill tone={statusTone(selectedNode.status)}>{statusLabel(selectedNode.status)}</Pill>}
          </div>
          {selectedNode && (
            <div className="flex flex-col gap-2.5 text-xs">
              <div>
                <div className="text-[var(--ou-text-tertiary)]">模拟用户画像</div>
                <div className="mt-0.5 text-[var(--ou-text-primary)]">{selectedNode.persona}</div>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <Pill tone="blue">{selectedNode.category}</Pill>
                <Pill tone="gray">优先级: {selectedNode.priority}</Pill>
                {selectedNode.duration_ms !== undefined && (
                  <Pill tone="green">{selectedNode.duration_ms.toFixed(1)} ms</Pill>
                )}
              </div>
              <div>
                <div className="text-[var(--ou-text-tertiary)]">用户 Trace 指令</div>
                <p className="m-0 mt-1 rounded-[var(--ou-radius-sm)] bg-[var(--ou-bg-field)] p-2 text-[var(--ou-text-primary)]">
                  {selectedNode.message}
                </p>
              </div>
              {selectedNode.assistant_message && (
                <div>
                  <div className="text-[var(--ou-text-tertiary)]">Agent 执行结果</div>
                  <p className="m-0 mt-1 rounded-[var(--ou-radius-sm)] bg-[var(--ou-bg-surface-solid)] p-2 text-[var(--ou-text-primary)]" data-testid="canvas-inspector-reply">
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
