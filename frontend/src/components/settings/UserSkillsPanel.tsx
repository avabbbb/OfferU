"use client";

// 设置 › 技能：用户自己的写法 / 思路指导（一份 Markdown，frontmatter 说明挂到哪些步骤、对哪些公司 / 岗位生效）。
// 定制简历、岗位评估、网申回答、面试准备、模拟面试出题时按岗位自动选用，结果里标注用了哪份哪个版本。
// 技能只管写法，不是事实来源：事实门控照旧生效，技能里要求编造的内容进不了结果。
import { useRef, useState } from "react";
import useSWR from "swr";
import { Download, FileUp, Pencil, Plus, Trash2 } from "lucide-react";

import { Button, Dialog, Field, Pill, Switch, Textarea } from "@/components/ui";
import { SettingsGroup } from "@/components/settings/SettingsLayout";
import { careerOsApi } from "@/lib/api";
import { SKILL_TEMPLATE, STEP_LABEL, userSkillsApi, type UserSkill } from "@/lib/userSkills";

type Editing = { id?: number; markdown: string; title: string };

function matchText(skill: UserSkill): string {
  const parts = [
    skill.match.company.length ? `公司含 ${skill.match.company.join(" / ")}` : "",
    skill.match.role.length ? `岗位含 ${skill.match.role.join(" / ")}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join("，") : "所有公司和岗位";
}

export function UserSkillsPanel() {
  const { data: unified, mutate: mutateUnified } = useSWR("career-os-skills-unified", () => careerOsApi.unifiedSkills(), { revalidateOnFocus: false });
  const { data: detail, mutate: mutateDetail } = useSWR("user-skills", () => userSkillsApi.list().catch(() => null), { revalidateOnFocus: false });
  const { data: examples } = useSWR("user-skills-examples", () => userSkillsApi.examples(), { revalidateOnFocus: false });
  const detailById = new Map((detail?.skills ?? []).map((skill) => [skill.id, skill]));
  const skills: UserSkill[] = unified
    ? unified.skills
      .filter((item) => item.source === "user_skill")
      .map((item) => {
        const extra = detailById.get(item.doc_id);
        return {
          id: item.doc_id,
          name: item.title,
          description: item.description,
          applies_to: item.applies_to as UserSkill["applies_to"],
          match: item.match,
          version: item.version,
          body: item.body,
          enabled: item.enabled,
          example_id: extra?.example_id ?? null,
          updated_at: item.updated_at,
          markdown: extra?.markdown ?? item.body,
        };
      })
    : (detail?.skills ?? []);
  const mutate = async () => {
    await Promise.all([mutateUnified(), mutateDetail()]);
  };
  const [editing, setEditing] = useState<Editing | null>(null);
  const [editError, setEditError] = useState("");
  const [deleting, setDeleting] = useState<UserSkill | null>(null);
  const [exporting, setExporting] = useState<UserSkill | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const fileRef = useRef<HTMLInputElement | null>(null);

  const run = async (work: () => Promise<string>) => {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      setStatus(await work());
      await mutate();
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败");
    } finally {
      setBusy(false);
    }
  };

  const saveEditing = async () => {
    if (!editing) return;
    setBusy(true);
    setEditError("");
    try {
      const res = await userSkillsApi.save({ ...(editing.id ? { id: editing.id } : {}), markdown: editing.markdown });
      setEditing(null);
      setStatus(`已保存「${res.skill.name}」v${res.skill.version}${res.skill.enabled ? "，已启用" : "（已停用，打开开关后生效）"}。可在最近改动里撤销。`);
      setError("");
      await mutate();
    } catch (err) {
      setEditError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setBusy(false);
    }
  };

  const importFile = async (file: File) => {
    const text = await file.text();
    setEditError("");
    setEditing({ markdown: text, title: `导入 ${file.name}` });
  };

  const added = new Set(skills.map((s) => s.example_id).filter(Boolean));
  const unusedExamples = (examples?.examples ?? []).filter((ex) => !added.has(ex.example_id));

  return (
    <>
      <SettingsGroup
        label="我的技能"
        testId="user-skills-panel"
        action={(
          <div className="flex flex-wrap items-center gap-1.5">
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => fileRef.current?.click()}>
              <FileUp size={13} aria-hidden />导入 .md
            </Button>
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => { setEditError(""); setEditing({ markdown: SKILL_TEMPLATE, title: "新建技能" }); }}>
              <Plus size={13} aria-hidden />新建
            </Button>
          </div>
        )}
        note="技能只管写法和思路，不是事实来源：事实门控照旧生效，技能里要求编造经历或数字的内容不会进到结果里。每次运行最多自动用 2 份，可以在那一次运行里换掉或关掉。"
      >
        <input ref={fileRef} type="file" accept=".md,.markdown,text/markdown,text/plain" hidden
          onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void importFile(f); }} />
        <div className="space-y-3 p-3">
          {status && <p role="status" className="text-xs text-[var(--ou-tone-green-text)]">{status}</p>}
          {error && <p role="alert" className="text-xs text-[var(--ou-tone-red-text)]">{error}</p>}
          {skills.length === 0 ? (
            <p className="text-xs leading-relaxed text-[var(--ou-text-secondary)]">
              还没有技能。点「新建」照模板写一份，或导入别人分享的 .md；也可以先从下面的示例添加一份再改成自己的写法。
            </p>
          ) : (
            <ul className="space-y-2" aria-label="我的技能">
              {skills.map((skill) => (
                <li key={skill.id} className="ou-sheet flex flex-col gap-2 p-3" data-testid="user-skill-item">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="text-xs font-semibold text-[var(--ou-text-primary)]">{skill.name}</span>
                      <Pill tone={skill.enabled ? "green" : "gray"}>{skill.enabled ? "已启用" : "已停用"}</Pill>
                      <Pill tone="gray">v{skill.version}</Pill>
                      {skill.example_id && <Pill tone="gray">来自示例</Pill>}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Switch checked={skill.enabled} disabled={busy} aria-label={`启用技能「${skill.name}」`}
                        onCheckedChange={(next) => void run(async () => {
                          await userSkillsApi.setEnabled(skill.id, next);
                          return `已${next ? "启用" : "停用"}「${skill.name}」。`;
                        })} />
                      <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setEditError(""); setEditing({ id: skill.id, markdown: skill.markdown, title: `编辑 · ${skill.name}` }); }}>
                        <Pencil size={12} aria-hidden />编辑
                      </Button>
                      <Button variant="ghost" size="sm" disabled={busy} onClick={() => setExporting(skill)}>
                        <Download size={12} aria-hidden />导出
                      </Button>
                      <Button variant="ghost" size="sm" disabled={busy} aria-label={`删除技能「${skill.name}」`} onClick={() => setDeleting(skill)}>
                        <Trash2 size={12} aria-hidden />
                      </Button>
                    </div>
                  </div>
                  {skill.description && <p className="text-xs text-[var(--ou-text-secondary)]">{skill.description}</p>}
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--ou-text-tertiary)]">
                    <span>挂到</span>
                    {skill.applies_to.map((step) => <Pill key={step} tone="gray">{STEP_LABEL[step] ?? step}</Pill>)}
                    <span>· {matchText(skill)}</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </SettingsGroup>

      {unusedExamples.length > 0 && (
        <SettingsGroup label="示例技能" testId="user-skills-examples" note="示例只是模板，内容通用、不含个人数据；添加后会出现在「我的技能」里，可以照着改。">
          <ul className="space-y-2 p-3">
            {unusedExamples.map((ex) => (
              <li key={ex.example_id} className="ou-sheet flex flex-wrap items-center justify-between gap-2 p-3">
                <div className="flex min-w-0 flex-col gap-1">
                  <span className="text-xs font-semibold text-[var(--ou-text-primary)]">{ex.name}</span>
                  <span className="text-xs text-[var(--ou-text-secondary)]">{ex.description}</span>
                  <span className="flex flex-wrap gap-1.5">{ex.applies_to.map((step) => <Pill key={step} tone="gray">{STEP_LABEL[step] ?? step}</Pill>)}</span>
                </div>
                <Button variant="secondary" size="sm" disabled={busy}
                  onClick={() => void run(async () => {
                    const res = await userSkillsApi.save({ example_id: ex.example_id });
                    return `已添加示例「${res.skill.name}」，已启用；可以点「编辑」改成自己的写法。`;
                  })}>
                  <Plus size={12} aria-hidden />添加
                </Button>
              </li>
            ))}
          </ul>
        </SettingsGroup>
      )}

      <Dialog
        open={Boolean(editing)}
        onOpenChange={(open) => { if (!open) setEditing(null); }}
        title={editing?.title ?? "技能"}
        description="一份 Markdown：--- 之间写 name、description、applies_to（挂到哪些步骤）、可选 match（公司 / 岗位关键词）、version，下面是正文。"
      >
        {editing && (
          <div className="space-y-3">
            <Field label="技能 Markdown" error={editError || undefined}
              hint={`可挂的步骤：${Object.entries(STEP_LABEL).map(([id, label]) => `${id}（${label}）`).join("、")}`}>
              {(id) => (
                <Textarea id={id} rows={14} value={editing.markdown} spellCheck={false} className="text-xs"
                  onChange={(e) => setEditing({ ...editing, markdown: e.target.value })} />
              )}
            </Field>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setEditing(null)}>取消</Button>
              <Button variant="primary" size="sm" disabled={busy || !editing.markdown.trim()} onClick={() => void saveEditing()}>
                {busy ? "保存中…" : "保存"}
              </Button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog
        open={Boolean(exporting)}
        onOpenChange={(open) => { if (!open) setExporting(null); }}
        title={exporting ? `导出 · ${exporting.name}` : "导出"}
        description="原样的 .md，可以存成文件分享，别人在「导入 .md」里导入。"
      >
        {exporting && (
          <div className="space-y-3">
            <Textarea readOnly rows={12} value={exporting.markdown} className="text-xs" aria-label="技能 Markdown" />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setExporting(null)}>关闭</Button>
              <Button variant="primary" size="sm" onClick={() => {
                const blob = new Blob([exporting.markdown], { type: "text/markdown;charset=utf-8" });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `${exporting.name.replace(/[\\/:*?"<>|\s]+/g, "-")}.md`;
                a.click();
                URL.revokeObjectURL(url);
                setExporting(null);
              }}>下载 .md</Button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog
        open={Boolean(deleting)}
        onOpenChange={(open) => { if (!open) setDeleting(null); }}
        title={deleting ? `删除技能「${deleting.name}」？` : "删除技能"}
        description="删除后不再用于任何步骤，可在最近改动里撤销。"
      >
        {deleting && (
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setDeleting(null)}>取消</Button>
            <Button variant="primary" size="sm" disabled={busy} onClick={() => {
              const target = deleting;
              setDeleting(null);
              void run(async () => {
                await userSkillsApi.remove(target.id);
                return `已删除「${target.name}」（可在最近改动里撤销）。`;
              });
            }}>删除</Button>
          </div>
        )}
      </Dialog>
    </>
  );
}
