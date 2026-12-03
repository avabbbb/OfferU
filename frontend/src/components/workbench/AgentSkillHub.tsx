"use client";

// Skill Hub & RSI Skill Distillation Workbench (Hark+):
// Lists both built-in skills and user-distilled personal skills (draft / verified / active / rolled_back),
// supports recording user corrections, distilling new skills, running A/B Eval verification,
// activating verified skills into Agent prompts, and 1-click rollback.

import { CheckCircle2, ChevronRight, FlaskConical, Lock, PencilLine, RotateCcw, Search, ShieldAlert, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Dialog, Field, Input, Pill, type Tone } from "@/components/ui";
import { agentSupportApi, careerOsApi, type AgentSkillCatalog, type AgentSkillEntry, type DistilledSkillView } from "@/lib/api";
import { FullPermissionConfirmDialog, PERMISSION_MODE_META, type PermissionMode } from "./AgentComposerControls";

const DISTILLED_STATUS_META: Record<DistilledSkillView["spec"]["status"], { label: string; tone: Tone }> = {
  draft: { label: "草案", tone: "gray" },
  verified: { label: "A/B 已验证", tone: "blue" },
  active: { label: "已生效", tone: "green" },
  rolled_back: { label: "已回滚", tone: "orange" },
};

/** 按标题、说明、触发词、正文筛技能。 */
export function filterSkills(skills: readonly AgentSkillEntry[], query: string): AgentSkillEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...skills];
  return skills.filter((skill) => [skill.id, skill.title, skill.when, skill.body, ...skill.keywords].some((text) => text.toLowerCase().includes(needle)));
}

export function AgentSkillHub({ open, onOpenChange, permissionMode, onPermissionModeChange, onTry, load = agentSupportApi.skills }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  permissionMode: PermissionMode;
  onPermissionModeChange: (mode: PermissionMode) => void | Promise<void>;
  /** 「试一下」：把示例说法填进输入框（不直接发）。 */
  onTry: (prompt: string) => void;
  load?: () => Promise<AgentSkillCatalog>;
}) {
  const [catalog, setCatalog] = useState<AgentSkillCatalog | null>(null);
  const [failed, setFailed] = useState("");
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [rsiOpen, setRsiOpen] = useState(false);
  const [feedbackQuote, setFeedbackQuote] = useState("");
  const [taskType, setTaskType] = useState("interview-prep");
  const [busyKey, setBusyKey] = useState("");
  const [statusMsg, setStatusMsg] = useState("");
  const [confirmFullOpen, setConfirmFullOpen] = useState(false);

  const reload = useCallback(() => {
    setFailed("");
    load().then((result) => setCatalog(result)).catch((err: unknown) => {
      setFailed(err instanceof Error ? err.message : "读不到技能列表");
    });
  }, [load]);

  useEffect(() => {
    if (!open) return;
    reload();
  }, [open, reload]);

  const skills = useMemo(() => filterSkills(catalog?.skills ?? [], query), [catalog, query]);
  const distilled = catalog?.distilled ?? [];
  const feedbacks = catalog?.feedbacks ?? [];

  const handleSelectPermission = (nextMode: PermissionMode) => {
    if (nextMode === permissionMode) return;
    if (nextMode === "full") {
      setConfirmFullOpen(true);
      return;
    }
    void onPermissionModeChange(nextMode);
  };

  const submitFeedback = async () => {
    if (!feedbackQuote.trim()) return;
    setBusyKey("feedback");
    setFailed("");
    setStatusMsg("");
    try {
      await careerOsApi.recordFeedback({ task_type: taskType.trim() || "interview-prep", feedback_quote: feedbackQuote.trim() });
      setFeedbackQuote("");
      setStatusMsg("已记录纠正反馈，积累后可点击「提炼个人技能」生成可验证的专属 Skill。");
      reload();
    } catch (cause) {
      setFailed(cause instanceof Error ? cause.message : "记录反馈失败");
    } finally {
      setBusyKey("");
    }
  };

  const runDistill = async () => {
    setBusyKey("distill");
    setFailed("");
    setStatusMsg("");
    try {
      const res = await careerOsApi.distillSkill({ task_type: taskType.trim() || "interview-prep" });
      setStatusMsg(`已由 ${res.reasoning.executor} 提炼技能草案「${res.skill.title}」，建议先执行 A/B 验证再启用。`);
      reload();
    } catch (cause) {
      setFailed(cause instanceof Error ? cause.message : "提炼技能失败");
    } finally {
      setBusyKey("");
    }
  };

  const runVerify = async (id: number) => {
    setBusyKey(`verify:${id}`);
    setFailed("");
    setStatusMsg("");
    try {
      const res = await careerOsApi.verifySkill(id);
      setStatusMsg(`A/B 验证完成：Baseline ${res.report.baseline_score} → Candidate ${res.report.candidate_score}（变化 ${res.report.delta >= 0 ? "+" : ""}${res.report.delta}）。`);
      reload();
    } catch (cause) {
      setFailed(cause instanceof Error ? cause.message : "A/B 验证失败");
    } finally {
      setBusyKey("");
    }
  };

  const toggleSkillStatus = async (id: number, action: "activate" | "rollback") => {
    setBusyKey(`${action}:${id}`);
    setFailed("");
    setStatusMsg("");
    try {
      if (action === "activate") {
        await careerOsApi.activateSkill(id);
        setStatusMsg("个人技能已启用，之后每轮对话命中触发词时将自动加载。");
      } else {
        await careerOsApi.rollbackSkill(id);
        setStatusMsg("已回滚该个人技能，不再自动加载。");
      }
      reload();
    } catch (cause) {
      setFailed(cause instanceof Error ? cause.message : "更新技能状态失败");
    } finally {
      setBusyKey("");
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Skill Hub · 个人技能与自我进化" className="ou-dialog-skill-hub"
      description="查看内置方法与你从真实纠正中沉淀的专属 Skill；支持 A/B 验证、一键启用与随时回滚。">
      <div className="ou-skill-hub" data-testid="agent-skill-hub">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="ou-skill-hub__search flex-1">
            <Search size={14} aria-hidden />
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜技能、触发词" aria-label="搜技能" />
          </label>
          <Button variant="secondary" size="sm" onClick={() => setRsiOpen((v) => !v)}>
            <Sparkles size={13} aria-hidden />
            {rsiOpen ? "收起技能提炼" : `从反馈提炼技能（${feedbacks.length}）`}
          </Button>
        </div>

        {statusMsg && <p role="status" className="text-xs text-[var(--ou-tone-green-text)]">{statusMsg}</p>}
        {failed && <p className="ou-skill-hub__empty" role="alert">{failed}</p>}

        {/* RSI Skill Distillation composer */}
        {rsiOpen && (
          <div className="ou-sheet space-y-2.5 p-3" data-testid="rsi-distill-panel">
            <Field label="记录一条纠正或方法要求" hint="例：准备面试前先对比 3 个同类 JD 差异，并附 3 道针对性反问">
              {(id) => (
                <Input
                  id={id}
                  value={feedbackQuote}
                  onChange={(e) => setFeedbackQuote(e.target.value)}
                  placeholder="输入你希望 Agent 以后始终遵守的方法或纠正"
                />
              )}
            </Field>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Input
                value={taskType}
                onChange={(e) => setTaskType(e.target.value)}
                aria-label="适用任务类型"
                placeholder="任务类型（如 interview-prep）"
                className="w-44"
              />
              <div className="flex items-center gap-2">
                <Button variant="secondary" size="sm" disabled={Boolean(busyKey) || !feedbackQuote.trim()} onClick={() => void submitFeedback()}>
                  {busyKey === "feedback" ? "记录中…" : "记入反馈集"}
                </Button>
                <Button variant="primary" size="sm" disabled={Boolean(busyKey)} onClick={() => void runDistill()}>
                  <Sparkles size={13} aria-hidden />
                  {busyKey === "distill" ? "提炼中…" : "提炼个人技能"}
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* User-distilled Skills (RSI lifecycle) */}
        {distilled.length > 0 && (
          <section className="space-y-2" aria-label="个人沉淀技能">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-[var(--ou-text-secondary)]">个人沉淀技能（RSI）</span>
              <Pill tone="purple">{distilled.length} 个</Pill>
            </div>
            <ul className="space-y-2">
              {distilled.map((item) => {
                const meta = DISTILLED_STATUS_META[item.spec.status];
                const report = item.spec.eval_report;
                return (
                  <li key={item.id} className="ou-sheet space-y-2 p-3" data-testid={`distilled-skill-${item.id}`}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold text-[var(--ou-text-primary)]">{item.title}</span>
                        <Pill tone={meta.tone}>{meta.label} · v{item.spec.version}</Pill>
                        {report && (
                          <Pill tone={report.delta >= 0 ? "green" : "orange"}>
                            A/B {report.baseline_score}→{report.candidate_score} ({report.delta >= 0 ? "+" : ""}{report.delta})
                          </Pill>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button variant="secondary" size="sm" disabled={Boolean(busyKey)} onClick={() => void runVerify(item.id)}>
                          <FlaskConical size={12} aria-hidden />
                          {busyKey === `verify:${item.id}` ? "验证中…" : "A/B 验证"}
                        </Button>
                        {item.spec.status !== "active" ? (
                          <Button variant="primary" size="sm" disabled={Boolean(busyKey)} onClick={() => void toggleSkillStatus(item.id, "activate")}>
                            <CheckCircle2 size={12} aria-hidden />
                            启用生效
                          </Button>
                        ) : (
                          <Button variant="ghost" size="sm" disabled={Boolean(busyKey)} onClick={() => void toggleSkillStatus(item.id, "rollback")}>
                            <RotateCcw size={12} aria-hidden />
                            回滚
                          </Button>
                        )}
                      </div>
                    </div>
                    <p className="text-xs text-[var(--ou-text-secondary)]">{item.spec.when}</p>
                    <pre className="ou-skill-hub__body custom-scrollbar">{item.body}</pre>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {!failed && !catalog && <p className="ou-skill-hub__empty">正在读取…</p>}
        {catalog && skills.length === 0 && <p className="ou-skill-hub__empty">没有匹配的技能</p>}
        <ul className="ou-skill-hub__list" aria-label="技能">
          {skills.map((skill) => {
            const isOpen = expanded === skill.id;
            return (
              <li key={skill.id} className="ou-skill-hub__item" data-testid="agent-skill-item" data-open={isOpen || undefined}>
                <button type="button" className="ou-skill-hub__head" aria-expanded={isOpen} onClick={() => setExpanded(isOpen ? null : skill.id)}>
                  <span className="ou-skill-hub__title">{skill.title}</span>
                  <span className="ou-skill-hub__when">{skill.when}</span>
                  <ChevronRight size={14} aria-hidden className="ou-skill-hub__chevron" />
                </button>
                {skill.keywords.length > 0 && (
                  <p className="ou-skill-hub__keywords" aria-label="自动加载的触发词">
                    {skill.keywords.map((keyword) => <span key={keyword} className="ou-skill-hub__keyword">{keyword}</span>)}
                  </p>
                )}
                {isOpen && <pre className="ou-skill-hub__body custom-scrollbar" data-testid="agent-skill-body">{skill.body.trim()}</pre>}
                {skill.example && (
                  <button type="button" className="ou-skill-hub__try" data-testid="agent-skill-try"
                    onClick={() => { onTry(skill.example); onOpenChange(false); }}>
                    试一下：{skill.example}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        <div className="ou-skill-hub__sandbox" role="radiogroup" aria-label="权限">
          <span className="ou-skill-hub__sandbox-label">权限</span>
          <button
            type="button"
            role="radio"
            aria-checked={permissionMode === "read_only"}
            className="ou-skill-hub__seg"
            data-testid="agent-permission-read_only"
            onClick={() => handleSelectPermission("read_only")}
          >
            <Lock size={13} aria-hidden />只读
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={permissionMode === "edit"}
            className="ou-skill-hub__seg"
            data-testid="agent-permission-edit"
            onClick={() => handleSelectPermission("edit")}
          >
            <PencilLine size={13} aria-hidden />可修改
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={permissionMode === "full"}
            data-danger="true"
            className="ou-skill-hub__seg"
            data-testid="agent-permission-full"
            onClick={() => handleSelectPermission("full")}
          >
            <ShieldAlert size={13} aria-hidden />完全权限
          </button>
          <span
            className={
              permissionMode === "full"
                ? "ou-skill-hub__sandbox-hint text-[var(--ou-tone-red-text)]"
                : "ou-skill-hub__sandbox-hint"
            }
          >
            {PERMISSION_MODE_META[permissionMode].hint}
          </span>
        </div>
      </div>
      <FullPermissionConfirmDialog
        open={confirmFullOpen}
        onCancel={() => setConfirmFullOpen(false)}
        onConfirm={() => {
          setConfirmFullOpen(false);
          void onPermissionModeChange("full");
        }}
      />
    </Dialog>
  );
}
