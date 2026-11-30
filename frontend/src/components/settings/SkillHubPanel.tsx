"use client";

import { useState } from "react";
import useSWR from "swr";
import { CheckCircle2, Download, FlaskConical, RotateCcw, Sparkles, Upload } from "lucide-react";

import { Button, Dialog, Field, Input, Pill } from "@/components/ui";
import { SettingsGroup } from "@/components/settings/SettingsLayout";
import { careerOsApi, type DistilledSkillView } from "@/lib/api";

const BUILTIN_EXPORTABLE = [
  { id: "role-intelligence", label: "Role Intelligence 岗位对标" },
  { id: "resume-tailoring-grounded", label: "原汤化原食简历定制" },
];

const STATUS_META: Record<string, { label: string; tone: "green" | "orange" | "gray" | "purple" }> = {
  active: { label: "已启用", tone: "green" },
  verified: { label: "已通过评测", tone: "purple" },
  draft: { label: "草稿", tone: "gray" },
  rolled_back: { label: "已回滚", tone: "gray" },
};

/**
 * P2 Skill Hub 产品化面板：
 * 让普通用户在设置页直接浏览、导入/导出 Open Agent Skills Markdown、从成功经验蒸馏新 Skill、
 * 跑 A/B 评测验证、启用或一键回滚（无需 CLI）。
 */
export function SkillHubPanel() {
  const { data, mutate } = useSWR("career-os-skill-hub", () => careerOsApi.rsiOverview(), { revalidateOnFocus: false });
  const skills = data?.skills ?? [];
  const feedbacks = data?.feedbacks ?? [];

  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState("");
  const [error, setError] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [importMd, setImportMd] = useState("");
  const [exportDialog, setExportDialog] = useState<{ title: string; markdown: string; permissions: string[] } | null>(null);
  const [distillOpen, setDistillOpen] = useState(false);
  const [distillFocus, setDistillFocus] = useState("");

  const handleImport = async () => {
    if (!importMd.trim()) return;
    setBusy(true);
    setError("");
    setStatusMsg("");
    try {
      const res = await careerOsApi.importSkill(importMd);
      setImportOpen(false);
      setImportMd("");
      setStatusMsg(`已通过安全权限门控导入 Skill「${res.title}」（状态：${res.status}，待验证后可启用）。`);
      await mutate();
    } catch (err) {
      setError(err instanceof Error ? err.message : "导入失败（高危权限 Skill 会被自动拦截）");
    } finally {
      setBusy(false);
    }
  };

  const handleExport = async (skillId: string) => {
    setBusy(true);
    setError("");
    try {
      const res = await careerOsApi.exportSkill(skillId);
      setExportDialog({ title: res.title, markdown: res.markdown, permissions: res.permissions });
    } catch (err) {
      setError(err instanceof Error ? err.message : "导出 Skill 失败");
    } finally {
      setBusy(false);
    }
  };

  const handleDistill = async () => {
    setBusy(true);
    setError("");
    setStatusMsg("");
    try {
      const res = await careerOsApi.distillSkill({
        task_type: "resume_tailor",
        focus: distillFocus.trim() || undefined,
      });
      setDistillOpen(false);
      setDistillFocus("");
      setStatusMsg(`已蒸馏生成候选 Skill「${res.skill.title}」（v${res.skill.spec.version}），请先点击「A/B 验证」再启用。`);
      await mutate();
    } catch (err) {
      setError(err instanceof Error ? err.message : "蒸馏 Skill 失败（需先配置模型或本机 Agent）");
    } finally {
      setBusy(false);
    }
  };

  const runSkillAction = async (skill: DistilledSkillView, action: "verify" | "activate" | "rollback") => {
    setBusy(true);
    setError("");
    setStatusMsg("");
    try {
      if (action === "verify") {
        const res = await careerOsApi.verifySkill(skill.id);
        setStatusMsg(`「${skill.title}」评测完成：${res.report.passed ? "通过" : "未通过"}（改进 +${res.report.delta}）。`);
      } else if (action === "activate") {
        await careerOsApi.activateSkill(skill.id);
        setStatusMsg(`已启用 Skill「${skill.title}」，后续对话与简历/面试工作流将自动加载。`);
      } else {
        await careerOsApi.rollbackSkill(skill.id);
        setStatusMsg(`已回滚 Skill「${skill.title}」。`);
      }
      await mutate();
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsGroup
      label="Skill Hub · 求职方法论技能中心"
      testId="skill-hub-panel"
      note="把有效的岗位对标、简历定制和面试复盘沉淀成可复用 Skill，支持权限校验导入、Open Agent Skills Markdown 导出、A/B 评测与一键回滚。"
    >
      <div className="space-y-3 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Pill tone="purple">个人 Skill {skills.length} 个</Pill>
            <Pill tone="gray">复盘反馈 {feedbacks.length} 条</Pill>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => setImportOpen(true)}>
              <Upload size={13} aria-hidden />
              导入 Skill
            </Button>
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => setDistillOpen(true)}>
              <Sparkles size={13} aria-hidden />
              蒸馏新 Skill
            </Button>
          </div>
        </div>

        {statusMsg && <p role="status" className="text-xs text-[var(--ou-tone-green-text)]">{statusMsg}</p>}
        {error && <p role="alert" className="text-xs text-[var(--ou-tone-red-text)]">{error}</p>}

        <div className="space-y-1.5">
          <p className="text-xs font-medium text-[var(--ou-text-secondary)]">内置核心 Skill（支持导出给外部 Agent 复用）</p>
          <div className="flex flex-wrap gap-2">
            {BUILTIN_EXPORTABLE.map((item) => (
              <Button key={item.id} variant="ghost" size="sm" disabled={busy} onClick={() => void handleExport(item.id)}>
                <Download size={12} aria-hidden />
                导出 {item.label}
              </Button>
            ))}
          </div>
        </div>

        {skills.length === 0 ? (
          <p className="text-xs leading-relaxed text-[var(--ou-text-secondary)]">
            还没有自定义 Skill。你可以导入一份 Open Agent Skills Markdown，或在完成几次简历定制 / 面试复盘后点「蒸馏新 Skill」沉淀自己的方法论。
          </p>
        ) : (
          <ul className="space-y-2">
            {skills.map((skill) => {
              const meta = STATUS_META[skill.spec.status] ?? { label: skill.spec.status, tone: "gray" as const };
              const evalReport = skill.spec.eval_report;
              return (
                <li key={skill.id} className="ou-sheet flex flex-col gap-2 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-semibold text-[var(--ou-text-primary)]">{skill.title}</span>
                      <Pill tone={meta.tone}>{meta.label}</Pill>
                      <Pill tone="gray">{skill.spec.skill_id} · v{skill.spec.version}</Pill>
                      {evalReport && (
                        <Pill tone={evalReport.passed ? "green" : "orange"}>
                          评测 {evalReport.passed ? "通过" : "待改进"} ({evalReport.delta >= 0 ? `+${evalReport.delta}` : evalReport.delta})
                        </Pill>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button variant="ghost" size="sm" disabled={busy} onClick={() => void runSkillAction(skill, "verify")}>
                        <FlaskConical size={12} aria-hidden />
                        A/B 验证
                      </Button>
                      {skill.spec.status !== "active" ? (
                        <Button variant="secondary" size="sm" disabled={busy} onClick={() => void runSkillAction(skill, "activate")}>
                          <CheckCircle2 size={12} aria-hidden />
                          启用
                        </Button>
                      ) : (
                        <Button variant="ghost" size="sm" disabled={busy} onClick={() => void runSkillAction(skill, "rollback")}>
                          <RotateCcw size={12} aria-hidden />
                          回滚
                        </Button>
                      )}
                    </div>
                  </div>
                  {skill.spec.when && <p className="text-xs text-[var(--ou-text-secondary)]">触发时机：{skill.spec.when}</p>}
                  {skill.body && (
                    <p className="line-clamp-2 text-xs text-[var(--ou-text-tertiary)]">
                      {skill.body.slice(0, 160)}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <Dialog
        open={importOpen}
        onOpenChange={setImportOpen}
        title="导入 Skill（Open Agent Skills Markdown）"
        description="导入前会自动检查权限声明，含 mail:send / shell / delete 等高危权限的 Skill 会被安全门控拦截。"
      >
        <div className="space-y-3">
          <Field label="Skill Markdown 内容">
            {(id) => (
              <textarea
                id={id}
                rows={7}
                value={importMd}
                onChange={(e) => setImportMd(e.target.value)}
                className="ou-input w-full py-2 text-xs"
                placeholder={"---\nname: my-interview-prep\npermissions: [read:records]\n---\n# 我的面试准备清单\n- 每次一面先梳理 3 个 STAR 项目"}
              />
            )}
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setImportOpen(false)}>取消</Button>
            <Button variant="primary" size="sm" disabled={busy || !importMd.trim()} onClick={() => void handleImport()}>
              {busy ? "校验中…" : "安全校验并导入"}
            </Button>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={distillOpen}
        onOpenChange={setDistillOpen}
        title="从历史反馈蒸馏个人 Skill"
        description="把最近的简历定制、岗位评估或面试复盘反馈总结成一条可验证、可回滚的专属 Skill。"
      >
        <div className="space-y-3">
          <Field label="聚焦主题（可选）">
            {(id) => <Input id={id} value={distillFocus} onChange={(e) => setDistillFocus(e.target.value)} placeholder="例：AI Agent 产品岗项目量化写法" />}
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setDistillOpen(false)}>取消</Button>
            <Button variant="primary" size="sm" disabled={busy} onClick={() => void handleDistill()}>
              {busy ? "蒸馏中…" : "开始蒸馏"}
            </Button>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={Boolean(exportDialog)}
        onOpenChange={(open) => { if (!open) setExportDialog(null); }}
        title={exportDialog ? `导出 Skill · ${exportDialog.title}` : "导出 Skill"}
        description="标准 Open Agent Skills Markdown 格式，可直接复用到 Antigravity / Claude Code / Codex。"
      >
        {exportDialog && (
          <div className="space-y-3">
            <div className="flex flex-wrap gap-1.5">
              {exportDialog.permissions.map((perm) => <Pill key={perm} tone="gray">权限：{perm}</Pill>)}
            </div>
            <textarea readOnly rows={10} value={exportDialog.markdown} className="ou-input w-full py-2 text-xs" />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setExportDialog(null)}>关闭</Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  void navigator.clipboard?.writeText(exportDialog.markdown);
                  setStatusMsg(`已复制 Skill「${exportDialog.title}」Markdown。`);
                  setExportDialog(null);
                }}
              >
                复制 Markdown
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </SettingsGroup>
  );
}
