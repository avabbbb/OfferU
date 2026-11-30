"use client";

import { useState } from "react";
import useSWR, { mutate as globalMutate } from "swr";
import { CheckCircle2, Circle, Compass, ExternalLink, Plus, Search, Target } from "lucide-react";

import { Button, Dialog, Field, Input, Pill, Select } from "@/components/ui";
import { careerOsApi, type CareerGoalView, type OpportunityDiscoveryResult } from "@/lib/api";
import { write } from "@/lib/core";

const CADENCE_OPTIONS = [
  { value: "daily", label: "每日复盘" },
  { value: "weekly", label: "每周复盘" },
  { value: "biweekly", label: "双周复盘" },
];

/**
 * Hark+ Goal-Driven Career OS Card:
 * Anchors all proactive reasoning, job evaluation, interview prep, learning tasks,
 * and authorized public opportunity discovery around an explicit, editable Career Goal.
 */
export function CareerGoalCard() {
  const { data, mutate } = useSWR<{ active: CareerGoalView | null; goals: CareerGoalView[] }>(
    "career-os-goals",
    () => careerOsApi.goals(),
    { refreshInterval: 10000, revalidateOnFocus: true },
  );

  const [editOpen, setEditOpen] = useState(false);
  const [discoverOpen, setDiscoverOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [rolesText, setRolesText] = useState("");
  const [focusText, setFocusText] = useState("");
  const [strategy, setStrategy] = useState("");
  const [cadence, setCadence] = useState<"daily" | "weekly" | "biweekly">("weekly");
  const [queriesText, setQueriesText] = useState("");
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [newTaskGap, setNewTaskGap] = useState("");
  const [busy, setBusy] = useState(false);
  const [discovery, setDiscovery] = useState<OpportunityDiscoveryResult | null>(null);
  const [discoverError, setDiscoverError] = useState("");
  const [savingUrl, setSavingUrl] = useState("");
  const [feedback, setFeedback] = useState("");

  const active = data?.active ?? null;

  const openEditor = () => {
    setTitle(active?.title ?? "");
    setRolesText((active?.spec.target_roles ?? []).join("、"));
    setFocusText((active?.spec.priority_focus ?? []).join("、"));
    setStrategy(active?.spec.strategy ?? "");
    setCadence(active?.spec.review_cadence ?? "weekly");
    setQueriesText((active?.spec.discovery_queries ?? []).join("\n"));
    setEditOpen(true);
  };

  const splitList = (raw: string) => raw.split(/[\n,，、/]+/).map((s) => s.trim()).filter(Boolean);

  const saveGoal = async () => {
    if (!title.trim()) return;
    setBusy(true);
    setFeedback("");
    try {
      await careerOsApi.saveGoal({
        ...(active ? { id: active.id } : {}),
        title: title.trim(),
        target_roles: splitList(rolesText),
        priority_focus: splitList(focusText),
        strategy: strategy.trim(),
        review_cadence: cadence,
        discovery_queries: queriesText.split("\n").map((s) => s.trim()).filter(Boolean),
        active: true,
      });
      setEditOpen(false);
      await mutate();
      await globalMutate("agent-proactive");
      await globalMutate((key) => Array.isArray(key) && key[0] === "career-os-panels");
      setFeedback("长期职业目标已更新，Agent 后续推理和建议将围绕它展开。");
    } finally {
      setBusy(false);
    }
  };

  const toggleLearningTask = async (itemId: string, current: string) => {
    if (!active) return;
    const next = current === "done" ? "todo" : "done";
    await careerOsApi.updateGoalItem(active.id, "learning_tasks", itemId, next);
    await mutate();
    await globalMutate((key) => Array.isArray(key) && key[0] === "career-os-panels");
  };

  const addLearningTask = async () => {
    if (!active || !newTaskTitle.trim()) return;
    setBusy(true);
    try {
      const nextTasks = [
        ...active.spec.learning_tasks,
        {
          id: `lt_${Date.now().toString(36)}`,
          title: newTaskTitle.trim(),
          skill_gap: newTaskGap.trim(),
          status: "todo" as const,
        },
      ];
      await careerOsApi.saveGoal({ id: active.id, title: active.title, learning_tasks: nextTasks });
      setNewTaskTitle("");
      setNewTaskGap("");
      await mutate();
      await globalMutate((key) => Array.isArray(key) && key[0] === "career-os-panels");
    } finally {
      setBusy(false);
    }
  };

  const runDiscovery = async () => {
    setDiscoverOpen(true);
    setDiscoverError("");
    setBusy(true);
    try {
      const res = await careerOsApi.discoverOpportunities(active?.spec.discovery_queries);
      setDiscovery(res);
    } catch (cause) {
      setDiscoverError(cause instanceof Error ? cause.message : "公开岗位发现失败");
    } finally {
      setBusy(false);
    }
  };

  const saveCandidateJob = async (item: OpportunityDiscoveryResult["candidates"][number]) => {
    setSavingUrl(item.url);
    try {
      await write("save", {
        type: "job",
        data: {
          company: item.domain,
          title: item.title.slice(0, 80),
          url: item.url,
          jd: item.snippet,
          status: "saved",
          source: item.domain,
        },
      });
      setDiscovery((prev) =>
        prev
          ? { ...prev, candidates: prev.candidates.map((c) => (c.url === item.url ? { ...c, already_saved: true } : c)) }
          : prev,
      );
      await globalMutate("agent-proactive");
    } finally {
      setSavingUrl("");
    }
  };

  return (
    <section className="ou-sheet space-y-4 p-5" aria-label="长期职业目标" data-testid="career-goal-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Target size={15} aria-hidden className="text-[var(--ou-color-purple)]" />
            <span className="text-xs font-medium text-[var(--ou-text-secondary)]">长期职业目标 · Career OS</span>
            {active && (
              <Pill tone="purple">
                {active.spec.review_cadence === "daily" ? "每日复盘" : active.spec.review_cadence === "biweekly" ? "双周复盘" : "每周复盘"}
              </Pill>
            )}
          </div>
          {active ? (
            <>
              <h2 className="text-base font-semibold text-[var(--ou-text-primary)]">{active.title}</h2>
              {active.spec.strategy && (
                <p className="text-xs leading-relaxed text-[var(--ou-text-secondary)]">{active.spec.strategy}</p>
              )}
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                {active.spec.target_roles.map((role) => (
                  <Pill key={`role-${role}`} tone="blue">{role}</Pill>
                ))}
                {active.spec.priority_focus.map((focus) => (
                  <Pill key={`focus-${focus}`} tone="orange">重点：{focus}</Pill>
                ))}
              </div>
            </>
          ) : (
            <p className="text-sm text-[var(--ou-text-secondary)]">
              还没有设定长期职业目标。设定目标方向与能力补强重点后，Agent 的主动推理、岗位匹配和学习安排都会围绕它持续运转。
            </p>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" onClick={() => void runDiscovery()} disabled={busy}>
            <Compass size={13} aria-hidden />
            发现公开机会
          </Button>
          <Button variant={active ? "secondary" : "primary"} size="sm" onClick={openEditor}>
            {active ? "编辑目标" : "设定职业目标"}
          </Button>
        </div>
      </div>

      {active && (
        <div className="space-y-2 border-t border-[var(--ou-line-separator)] pt-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-[var(--ou-text-secondary)]">能力补强与学习任务</span>
            <span className="text-xs text-[var(--ou-text-tertiary)]">
              {active.spec.learning_tasks.filter((t) => t.status === "done").length} / {active.spec.learning_tasks.length} 已完成
            </span>
          </div>

          {active.spec.learning_tasks.length > 0 && (
            <ul className="space-y-1.5">
              {active.spec.learning_tasks.map((task) => {
                const done = task.status === "done";
                return (
                  <li key={task.id} className="flex items-center justify-between gap-2 text-xs">
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center gap-2 text-left text-[var(--ou-text-primary)] hover:opacity-80"
                      onClick={() => void toggleLearningTask(task.id, task.status)}
                    >
                      {done
                        ? <CheckCircle2 size={14} aria-hidden className="shrink-0 text-[var(--ou-tone-green-text)]" />
                        : <Circle size={14} aria-hidden className="shrink-0 text-[var(--ou-text-tertiary)]" />}
                      <span className={done ? "line-through text-[var(--ou-text-tertiary)]" : ""}>{task.title}</span>
                    </button>
                    {task.skill_gap && <Pill tone="gray">{task.skill_gap}</Pill>}
                  </li>
                );
              })}
            </ul>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Input
              value={newTaskTitle}
              onChange={(e) => setNewTaskTitle(e.target.value)}
              placeholder="新增一项补强任务（如：完成 50 案例 Eval 基准）"
              aria-label="新增补强任务"
              className="min-w-[200px] flex-1"
            />
            <Input
              value={newTaskGap}
              onChange={(e) => setNewTaskGap(e.target.value)}
              placeholder="对应短板（可选）"
              aria-label="对应短板"
              className="w-40"
            />
            <Button variant="secondary" size="sm" disabled={busy || !newTaskTitle.trim()} onClick={() => void addLearningTask()}>
              <Plus size={13} aria-hidden />
              加入任务
            </Button>
          </div>
        </div>
      )}

      {feedback && <p role="status" className="text-xs text-[var(--ou-tone-green-text)]">{feedback}</p>}

      <Dialog
        open={editOpen}
        onOpenChange={setEditOpen}
        title={active ? "编辑长期职业目标" : "设定长期职业目标"}
        description="OfferU 的主动推理、岗位评估、动态短板面板与学习计划都会围绕这个目标协同工作。"
      >
        <div className="space-y-3">
          <Field label="核心目标">
            {(id) => <Input id={id} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="如：进入一线 AI Agent 产品团队" />}
          </Field>
          <Field label="目标方向" hint="用顿号或逗号分隔">
            {(id) => <Input id={id} value={rolesText} onChange={(e) => setRolesText(e.target.value)} placeholder="Agent 产品、FDE、技术产品" />}
          </Field>
          <Field label="优先补强事项" hint="会同步到能力差距面板与主动推理">
            {(id) => <Input id={id} value={focusText} onChange={(e) => setFocusText(e.target.value)} placeholder="Agent Harness 与 Eval、真实用户数据案例" />}
          </Field>
          <Field label="当前策略">
            {(id) => <Input id={id} value={strategy} onChange={(e) => setStrategy(e.target.value)} placeholder="聚焦高匹配岗位质量，每周补齐 1 个关键证据缺口" />}
          </Field>
          <Field label="策略复盘节奏">
            {() => (
              <Select
                value={cadence}
                onValueChange={(val) => setCadence(val as "daily" | "weekly" | "biweekly")}
                options={CADENCE_OPTIONS}
                aria-label="策略复盘节奏"
              />
            )}
          </Field>
          <Field label="公开岗位发现搜索词（每行一条，仅检索公开官网）">
            {(id) => (
              <textarea
                id={id}
                value={queriesText}
                onChange={(e) => setQueriesText(e.target.value)}
                rows={3}
                className="ou-input w-full py-2 text-xs"
                placeholder={"AI Agent 产品经理 官网招聘\nForward Deployed Engineer 校招 官网"}
              />
            )}
          </Field>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" size="sm" onClick={() => setEditOpen(false)}>取消</Button>
            <Button variant="primary" size="sm" disabled={busy || !title.trim()} onClick={() => void saveGoal()}>
              {busy ? "保存中…" : "保存目标"}
            </Button>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={discoverOpen}
        onOpenChange={setDiscoverOpen}
        title="公开渠道岗位机会发现"
        description="基于你的长期职业目标搜索公开官网招聘信息，自动跳过风控平台与已收藏岗位；入库和投递完全由你确认。"
      >
        <div className="max-h-[60vh] space-y-3 overflow-y-auto pr-1">
          {busy && <p className="text-xs text-[var(--ou-text-secondary)]">正在检索公开招聘渠道并比对目标匹配度…</p>}
          {discoverError && <p role="alert" className="text-xs text-[var(--ou-tone-red-text)]">{discoverError}</p>}
          {discovery && (
            <>
              <p className="text-xs text-[var(--ou-text-secondary)]">{discovery.message}</p>
              {discovery.queries_used.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Search size={12} aria-hidden className="text-[var(--ou-text-tertiary)]" />
                  {discovery.queries_used.map((q) => <Pill key={q} tone="gray">{q}</Pill>)}
                </div>
              )}
              {discovery.candidates.length > 0 && (
                <ul className="space-y-2">
                  {discovery.candidates.map((item) => (
                    <li key={item.url} className="ou-sheet space-y-1.5 p-3">
                      <div className="flex items-start justify-between gap-2">
                        <a href={item.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--ou-text-primary)] hover:underline">
                          <span>{item.title}</span>
                          <ExternalLink size={12} aria-hidden />
                        </a>
                        <Pill tone={item.goal_alignment_score >= 75 ? "green" : "blue"}>目标匹配 {item.goal_alignment_score}</Pill>
                      </div>
                      <p className="text-xs text-[var(--ou-text-secondary)]">{item.snippet}</p>
                      <div className="flex items-center justify-between gap-2 pt-1">
                        <span className="text-xs text-[var(--ou-text-tertiary)]">{item.domain}</span>
                        {item.already_saved ? (
                          <Pill tone="gray">已在岗位库</Pill>
                        ) : (
                          <Button variant="secondary" size="sm" disabled={savingUrl === item.url} onClick={() => void saveCandidateJob(item)}>
                            {savingUrl === item.url ? "保存中…" : "收藏为岗位"}
                          </Button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      </Dialog>
    </section>
  );
}
