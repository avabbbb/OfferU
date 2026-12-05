"use client";

import { useEffect, useState } from "react";
import useSWR, { mutate as globalMutate } from "swr";
import { Check, Cpu, Pause, Play, RefreshCw, ShieldCheck, Square } from "lucide-react";

import { Button, Dialog, Field, Input, Pill, Select, Switch, type Tone } from "@/components/ui";
import { careerOsApi, type AutonomyPolicy, type AutonomyStatusResponse, type BackgroundTaskView } from "@/lib/api";

const LEVEL_OPTIONS = [
  { value: "L0", label: "L0 · 被动助手", description: "暂停后台主动推理，仅响应手动触发" },
  { value: "L1", label: "L1 · 主动顾问", description: "发现跨岗位洞察与建议，不自动写入" },
  { value: "L2", label: "L2 · 自主工作（推荐）", description: "自动推理、起草准备与跟进，发信需审批" },
  { value: "L3", label: "L3 · 授权自动化", description: "按预算定时运行已授权周期任务，发信仍需审批" },
];

const EXECUTOR_OPTIONS = [
  { value: "auto", label: "自动继承（优先 BYOK，缺 Key 自动用本机 Super Agent）" },
  { value: "external", label: "优先使用本机已登录 Super Agent（agy / claude / codex / omp）" },
  { value: "builtin", label: "仅使用内置模型（BYOK API Key）" },
];

const TASK_STATUS_META: Record<BackgroundTaskView["status"], { label: string; tone: Tone }> = {
  queued: { label: "排队中", tone: "blue" },
  running: { label: "运行中", tone: "purple" },
  paused: { label: "已暂停", tone: "gray" },
  waiting_approval: { label: "待你审批", tone: "orange" },
  waiting_user_action: { label: "等你处理", tone: "orange" },
  completed: { label: "已完成", tone: "green" },
  failed: { label: "失败", tone: "red" },
  cancelled: { label: "已取消", tone: "gray" },
};

/**
 * Hark+ Autonomy Governance & Always-on Runtime Control Dialog:
 * Configure L0-L3 autonomy level, daily token & run budgets, Super Agent inheritance,
 * inspect durable background task ledger, and pause / resume / approve / cancel tasks.
 */
export function AutonomyControlDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { data, mutate } = useSWR<AutonomyStatusResponse>(
    open ? "career-os-autonomy" : null,
    () => careerOsApi.autonomy(),
    { refreshInterval: open ? 4000 : 0 },
  );

  const [draft, setDraft] = useState<AutonomyPolicy | null>(null);
  const [busyKey, setBusyKey] = useState("");
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (data?.policy && !draft) setDraft(data.policy);
  }, [data?.policy, draft]);

  useEffect(() => {
    if (!open) setDraft(null);
  }, [open]);

  const policy = draft ?? data?.policy;

  const savePolicy = async () => {
    if (!policy) return;
    setBusyKey("save");
    setError("");
    setFeedback("");
    try {
      await careerOsApi.updateAutonomy(policy);
      setFeedback("自主等级与预算策略已保存，立即生效。");
      await mutate();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存策略失败");
    } finally {
      setBusyKey("");
    }
  };

  const triggerTick = async () => {
    setBusyKey("tick");
    setError("");
    setFeedback("");
    try {
      const res = await careerOsApi.runBackgroundTick(true);
      setFeedback(res.skipped_reason || `已触发一轮后台检查（入队 ${res.enqueued.length}，执行 ${res.processed.length}）。`);
      await mutate();
      await globalMutate("agent-proactive");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "后台检查失败");
    } finally {
      setBusyKey("");
    }
  };

  const controlTask = async (id: string, action: "pause" | "resume" | "cancel" | "approve" | "run") => {
    setBusyKey(`${id}:${action}`);
    setError("");
    setFeedback("");
    try {
      await careerOsApi.controlBackgroundTask(id, action);
      await mutate();
      await globalMutate("agent-proactive");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作失败");
    } finally {
      setBusyKey("");
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="后台自主运行与预算治理"
      description="配置 Agent 的自主等级（L0–L3）、每日 Token 与运行次数上限、本机 Super Agent 继承，以及暂停 / 恢复 / 审批后台任务。"
    >
      <div className="max-h-[70vh] space-y-5 overflow-y-auto pr-1" data-testid="autonomy-control-dialog">
        {feedback && <p role="status" className="text-xs text-[var(--ou-tone-green-text)]">{feedback}</p>}
        {error && <p role="alert" className="text-xs text-[var(--ou-tone-red-text)]">{error}</p>}

        {/* Runtime & Super Agent Inheritance status */}
        <section className="ou-sheet space-y-2.5 p-3.5" aria-label="运行环境与 Super Agent 继承">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--ou-text-primary)]">
              <Cpu size={14} aria-hidden className="text-[var(--ou-color-purple)]" />
              <span>当前推理大脑与后台运行状态</span>
            </div>
            <div className="flex items-center gap-1.5">
              <Pill tone={data?.scheduler_running ? "green" : "gray"}>
                {data?.scheduler_running ? "本机伴侣常驻中" : data?.runtime === "browser" ? "纯网页模式（关页暂停）" : "伴侣已暂停"}
              </Pill>
              {data?.active_executor ? (
                <Pill tone="purple">
                  {data.active_executor.origin === "external_agent" ? `继承 ${data.active_executor.name}` : `内置 ${data.active_executor.name}`}
                </Pill>
              ) : (
                <Pill tone="orange">仅确定性规则</Pill>
              )}
            </div>
          </div>

          {data?.super_agents && data.super_agents.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="text-[var(--ou-text-secondary)]">本机 Super Agent：</span>
              {data.super_agents.map((sa) => (
                <Pill key={sa.id} tone={sa.available ? "green" : "gray"}>
                  {sa.id}{sa.available ? " · 可用" : " · 未安装"}
                </Pill>
              ))}
            </div>
          )}

          {data?.usage && policy && (
            <p className="text-xs text-[var(--ou-text-secondary)]">
              今日用量：运行 {data.usage.runs} / {policy.daily_run_limit} 次 · 估算 {data.usage.tokens.toLocaleString()} / {policy.daily_token_budget.toLocaleString()} tokens
            </p>
          )}
        </section>

        {/* Policy Controls */}
        {policy && (
          <section className="space-y-3" aria-label="自主等级与预算策略">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-[var(--ou-text-primary)]">启用后台主动运行</span>
              <Switch
                checked={policy.enabled}
                onCheckedChange={(checked) => setDraft({ ...policy, enabled: checked })}
                aria-label="启用后台主动运行"
              />
            </div>

            <Field label="自主等级（L0–L3）">
              {() => (
                <Select
                  value={policy.level}
                  onValueChange={(val) => setDraft({ ...policy, level: val as AutonomyPolicy["level"] })}
                  options={LEVEL_OPTIONS}
                  aria-label="自主等级"
                />
              )}
            </Field>

            <Field label="推理执行器来源">
              {() => (
                <Select
                  value={policy.preferred_executor}
                  onValueChange={(val) => setDraft({ ...policy, preferred_executor: val as AutonomyPolicy["preferred_executor"] })}
                  options={EXECUTOR_OPTIONS}
                  aria-label="推理执行器来源"
                />
              )}
            </Field>

            <div className="grid grid-cols-2 gap-3">
              <Field label="每日 Token 上限">
                {(id) => (
                  <Input
                    id={id}
                    type="number"
                    value={String(policy.daily_token_budget)}
                    onChange={(e) => setDraft({ ...policy, daily_token_budget: Number(e.target.value) || 120000 })}
                  />
                )}
              </Field>
              <Field label="每日后台运行次数上限">
                {(id) => (
                  <Input
                    id={id}
                    type="number"
                    value={String(policy.daily_run_limit)}
                    onChange={(e) => setDraft({ ...policy, daily_run_limit: Number(e.target.value) || 20 })}
                  />
                )}
              </Field>
            </div>

            <div className="flex items-center justify-between gap-2">
              <Button variant="secondary" size="sm" disabled={Boolean(busyKey)} onClick={() => void triggerTick()}>
                <RefreshCw size={13} aria-hidden />
                {busyKey === "tick" ? "检查中…" : "立即执行一轮后台检查"}
              </Button>
              <Button variant="primary" size="sm" disabled={Boolean(busyKey)} onClick={() => void savePolicy()}>
                <ShieldCheck size={13} aria-hidden />
                {busyKey === "save" ? "保存中…" : "保存策略"}
              </Button>
            </div>
          </section>
        )}

        {/* Background Task Ledger */}
        <section className="space-y-2" aria-label="后台任务台账">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold text-[var(--ou-text-primary)]">后台任务台账</h3>
            <Pill tone="gray">{data?.tasks.length ?? 0} 条</Pill>
          </div>
          {!data?.tasks.length ? (
            <p className="text-xs text-[var(--ou-text-tertiary)]">还没有后台任务记录。点击上方「立即执行一轮后台检查」或等待伴侣定时触发。</p>
          ) : (
            <ul className="space-y-2">
              {data.tasks.slice(0, 12).map((task) => {
                const meta = TASK_STATUS_META[task.status] ?? { label: task.status, tone: "gray" as Tone };
                return (
                  <li key={task.id} className="ou-sheet space-y-1.5 p-3" data-testid={`bg-task-${task.id}`}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-[var(--ou-text-primary)]">{task.title}</span>
                      <div className="flex items-center gap-1.5">
                        {task.recovered_from_crash && <Pill tone="orange">重启已恢复</Pill>}
                        <Pill tone={meta.tone}>{meta.label}</Pill>
                      </div>
                    </div>
                    <p className="text-xs text-[var(--ou-text-secondary)]">
                      触发：{task.trigger} · 执行器：{task.executor || "待分配"} · 尝试 {task.attempts} 次{task.tokens_used > 0 ? ` · ${task.tokens_used} tokens` : ""}
                    </p>
                    {task.error && <p className="text-xs text-[var(--ou-tone-red-text)]">{task.error}</p>}
                    <div className="flex flex-wrap items-center justify-end gap-1.5 pt-1">
                      {task.status === "waiting_approval" && (
                        <Button variant="primary" size="sm" disabled={Boolean(busyKey)} onClick={() => void controlTask(task.id, "approve")}>
                          <Check size={12} aria-hidden />
                          批准继续
                        </Button>
                      )}
                      {task.status === "queued" && (
                        <>
                          <Button variant="secondary" size="sm" disabled={Boolean(busyKey)} onClick={() => void controlTask(task.id, "pause")}>
                            <Pause size={12} aria-hidden />
                            暂停
                          </Button>
                          <Button variant="ghost" size="sm" disabled={Boolean(busyKey)} onClick={() => void controlTask(task.id, "cancel")}>
                            <Square size={12} aria-hidden />
                            取消
                          </Button>
                        </>
                      )}
                      {task.status === "paused" && (
                        <>
                          <Button variant="secondary" size="sm" disabled={Boolean(busyKey)} onClick={() => void controlTask(task.id, "resume")}>
                            <Play size={12} aria-hidden />
                            恢复
                          </Button>
                          <Button variant="ghost" size="sm" disabled={Boolean(busyKey)} onClick={() => void controlTask(task.id, "cancel")}>
                            <Square size={12} aria-hidden />
                            取消
                          </Button>
                        </>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </Dialog>
  );
}
