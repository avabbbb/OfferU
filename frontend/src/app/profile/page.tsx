"use client";

import { useEffect, useRef, useState } from "react";

import { isConfirmableFactMemory } from "@offeru/core";
import { ProductDreamingCard } from "@/components/profile/ProductDreamingCard";
import { Select } from "@/components/ui";
import { apiUrl, MEMORY_KIND, MEMORY_MODE, refreshAll, type Memory, type MemoryKind, type Profile, tool, upload, useTool, write } from "@/lib/core";
import { careerOsApi } from "@/lib/api";
import { ApiImg } from "@/lib/apiAsset";
import { saveErrorText, useFieldDraft } from "@/lib/saveGuard";

const FIELDS: Array<[Exclude<keyof Profile, "id">, string, string]> = [
  ["name", "姓名", "张三"], ["phone", "电话", "138 0000 0000"], ["email", "邮箱", "you@example.com"], ["city", "城市", "上海"],
  ["school", "学校", "复旦大学"], ["major", "专业", "计算机科学与技术"], ["degree", "学历", "本科"], ["grad_year", "毕业年份", "2026"],
  ["target", "求职方向", "后端开发 / 产品经理"],
];
const input = "w-full rounded-md bg-transparent px-2 py-1 text-[length:var(--ou-type-body)] text-[var(--ou-text-primary)] outline-none placeholder:text-[var(--ou-text-secondary)] placeholder:opacity-50 hover:bg-[var(--ou-bg-surface)] focus:bg-[var(--ou-bg-surface)]";
const pendingTitleInput = "min-w-0 flex-1 basis-48 rounded-md bg-transparent px-2 py-1 text-[length:var(--ou-type-body)] font-medium text-[var(--ou-text-primary)] outline-none hover:bg-[var(--ou-bg-surface)] focus:bg-[var(--ou-bg-surface)]";

type Save = (v: string | null) => Promise<unknown>;

/** 没存上：留住输入，说清楚，给重试。 */
function SaveError({ error, onRetry }: { error: string | null; onRetry: () => void }) {
  if (!error) return null;
  return (
    <span role="alert" className="shrink-0 text-[length:var(--ou-type-xs)] text-[var(--ou-tone-red-text)]">
      {error} <button type="button" className="underline" onClick={onRetry}>重试</button>
    </span>
  );
}

/** 失焦就存；空字符串等于删掉这个字段。正在输入时外面的新值不覆盖，没存上会提示并可重试。 */
function Field({ value, onSave, ...rest }: { value?: string; onSave: Save } & Omit<React.InputHTMLAttributes<HTMLInputElement>, "value">) {
  const f = useFieldDraft(value, onSave);
  return (
    <>
      <input {...rest} value={f.draft} onChange={(e) => f.setDraft(e.target.value)} style={{ fontSize: 13.5 }}
        onFocus={f.onFocus} onBlur={f.onBlur} aria-invalid={f.error ? true : undefined} className={`${input} ${rest.className ?? ""}`} />
      <SaveError error={f.error} onRetry={f.retry} />
    </>
  );
}

function Body({ value, onSave }: { value?: string; onSave: Save }) {
  const f = useFieldDraft(value, onSave);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { const el = ref.current; if (el) { el.style.height = "auto"; el.style.height = `${el.scrollHeight}px`; } }, [f.draft]);
  return (
    <>
      <textarea ref={ref} value={f.draft} rows={1} onChange={(e) => f.setDraft(e.target.value)} placeholder="做了什么、结果是多少、用了什么。越具体，简历和网申越好写。"
        aria-label="经历内容" style={{ fontSize: 13 }} onFocus={f.onFocus} onBlur={f.onBlur} aria-invalid={f.error ? true : undefined}
        className={`${input} resize-none overflow-hidden leading-6 text-[var(--foreground-muted)] focus:text-[var(--foreground)]`} />
      <SaveError error={f.error} onRetry={f.retry} />
    </>
  );
}

// Radix Select 不接受空字符串作值，用一个占位值表示「未填」。
const NO_MODE = "__none";

function MemoryItem({ memory }: { memory: Memory }) {
  const save = (data: Record<string, unknown>) => write("save", { type: "memory", id: memory.id, data });
  // 选择框、删除这类一次性操作失败也要说出来。
  const [actionError, setActionError] = useState<string | null>(null);
  const act = (run: () => Promise<unknown>) => { setActionError(null); void run().catch((e) => setActionError(saveErrorText(e))); };
  return (
    <li className="group py-2">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1 basis-48">
          <Field value={memory.title} placeholder="标题，比如：字节跳动 | 后端开发实习生" aria-label="经历标题" className="font-medium" onSave={(title) => save({ title })} />
        </div>
        {MEMORY_MODE[memory.kind] && (
          <Select size="sm" className="shrink-0" aria-label="性质" value={memory.mode || NO_MODE}
            onValueChange={(mode) => act(() => save({ mode: mode === NO_MODE ? null : mode }))}
            options={[{ value: NO_MODE, label: "性质未填" }, ...(MEMORY_MODE[memory.kind] ?? []).map((m) => ({ value: m, label: m }))]} />
        )}
        <Field value={memory.start} placeholder="开始" aria-label="开始时间" className="!w-20 text-right text-[12.5px] text-[var(--foreground-muted)]" onSave={(start) => save({ start })} />
        <span className="text-[var(--foreground-muted)]">–</span>
        <Field value={memory.end} placeholder="结束" aria-label="结束时间" className="!w-20 text-[12.5px] text-[var(--foreground-muted)]" onSave={(end) => save({ end })} />
        {actionError && <span role="alert" className="shrink-0 text-[length:var(--ou-type-xs)] text-[var(--ou-tone-red-text)]">{actionError}</span>}
        <button type="button" onClick={() => act(() => write("delete", { type: "memory", id: memory.id }))}
          className="shrink-0 text-[12px] text-[var(--foreground-muted)] opacity-0 hover:text-[var(--foreground)] group-hover:opacity-100 focus:opacity-100">删除</button>
      </div>
      <Body value={memory.body} onSave={(body) => save({ body })} />
    </li>
  );
}

type Finding = {
  kind: "conflict" | "status_drift" | "duplicate" | "stale_gap"; key: string; memory_ids: number[]; suggestion: string;
  evidence: Array<{ source: string; field?: string; text: string }>;
  proposed: { type: "memory"; id: number; data: Record<string, unknown> } | null;
};
const FINDING_KIND: Record<Finding["kind"], string> = { conflict: "说法冲突", status_drift: "进度对不上", duplicate: "可能重复", stale_gap: "待补太久" };
const small = "shrink-0 ou-button ou-button-secondary ou-button-sm";

/** 待核对：reconcile_memory 找出的前后对不上的地方。采纳走 save（进最近改动，可撤销）；忽略只在本页隐藏。 */
function Reconcile() {
  const { data } = useTool<{ items: Finding[] }>("reconcile_memory", {}, 30000);
  const [dismissed, setDismissed] = useState<string[]>([]);
  const dismiss = (key: string) => setDismissed((d) => [...d, key]);
  const items = (data?.items ?? []).filter((f) => !dismissed.includes(f.key));
  if (!items.length) return null;
  return (
    <section>
      <div className="border-b border-[var(--ou-line-separator)] pb-1.5"><h2 className="text-[length:var(--ou-type-sm)] font-medium text-[var(--ou-text-primary)]">待核对</h2></div>
      <ul className="divide-y divide-[var(--ou-line-separator)]">
        {items.map((f) => (
          <li key={f.key} className="space-y-1 py-2">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="shrink-0 text-[length:var(--ou-type-xs)] text-[var(--ou-tone-yellow-text)]">{FINDING_KIND[f.kind]}</span>
              <span className="min-w-0 flex-1 text-[var(--foreground)]">{f.suggestion}</span>
              {f.proposed && (
                <button type="button" className={small} title={String(f.proposed.data.body ?? "")}
                  onClick={() => { if (f.proposed) void write("save", f.proposed).then(() => dismiss(f.key)); }}>采纳</button>
              )}
              <button type="button" className={small} onClick={() => dismiss(f.key)}>忽略</button>
            </div>
            <ul className="space-y-0.5 text-xs text-[var(--foreground-muted)]">
              {f.evidence.map((e, i) => (
                <li key={i}><span className="mr-2 text-xs">{e.source === "profile" ? "档案" : e.source}{e.field === "quote" ? " 原话" : ""}</span>{e.text}</li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** 统一待确认记忆队列：事实类可一键确认（保留本岗位 / 升格全局），偏好/练习只作参考不会误触 403。 */
function PendingMemoryQueue({ pending, onRefresh }: { pending: Memory[]; onRefresh: () => Promise<void> }) {
  const [titles, setTitles] = useState<Record<number, string>>({});
  const [promote, setPromote] = useState<Record<number, boolean>>({});
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const confirmable = pending.filter((item) => isConfirmableFactMemory(item));
  if (!pending.length) return null;

  const titleOf = (item: Memory) => titles[item.id] ?? item.title ?? "";
  const confirmOne = async (item: Memory) => {
    if (!isConfirmableFactMemory(item)) {
      setError("偏好、练习或推断记录不能直接确认为职业事实。");
      return;
    }
    setBusy(`confirm:${item.id}`);
    setError("");
    setFeedback("");
    try {
      const trimmed = titleOf(item).trim();
      const input: { title?: string; promote_global?: boolean } = {};
      if (trimmed && trimmed !== (item.title ?? "")) input.title = trimmed;
      if (promote[item.id]) input.promote_global = true;
      await careerOsApi.confirmMemory(item.id, input);
      setFeedback("已确认事实写入档案（可在「最近改动」撤销）。");
      await onRefresh();
    } catch (cause) {
      setError(saveErrorText(cause));
    } finally {
      setBusy("");
    }
  };

  const confirmAllFacts = async () => {
    if (!confirmable.length) return;
    setBusy("all");
    setError("");
    setFeedback("");
    let done = 0;
    try {
      for (const item of confirmable) {
        const trimmed = titleOf(item).trim();
        const input: { title?: string; promote_global?: boolean } = {};
        if (trimmed && trimmed !== (item.title ?? "")) input.title = trimmed;
        if (promote[item.id]) input.promote_global = true;
        await careerOsApi.confirmMemory(item.id, input);
        done += 1;
      }
      setFeedback(`已全部确认 ${done} 条事实记忆并刷新档案。`);
      await onRefresh();
    } catch (cause) {
      setError((done ? `已确认 ${done} 条，` : "") + saveErrorText(cause));
      if (done) await onRefresh();
    } finally {
      setBusy("");
    }
  };

  const forgetOne = async (item: Memory) => {
    setBusy(`delete:${item.id}`);
    setError("");
    try {
      await write("delete", { type: "memory", id: item.id });
      setFeedback("已删除这条待确认记忆（可在最近改动撤销）。");
      await onRefresh();
    } catch (cause) {
      setError(saveErrorText(cause));
    } finally {
      setBusy("");
    }
  };

  return (
    <section className="ou-sheet space-y-3 p-4" aria-label="待确认记忆队列" data-testid="pending-memory-queue">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-[var(--ou-text-primary)]">待确认记忆队列</h2>
          <p className="mt-0.5 text-xs text-[var(--ou-text-secondary)]">共 {pending.length} 条待确认，其中{confirmable.length} 条可确认为事实；未确认前不进简历、面试与网申证据。</p>
        </div>
        <button type="button" disabled={Boolean(busy) || !confirmable.length} onClick={() => void confirmAllFacts()}
          className="ou-button ou-button-primary ou-button-sm shrink-0" data-testid="pending-confirm-all">
          {busy === "all" ? "确认中…" : `全部确认（事实类${confirmable.length ? ` ${confirmable.length}` : ""}）`}
        </button>
      </div>
      {error && <p role="alert" className="text-xs text-[var(--ou-tone-red-text)]">{error}</p>}
      {feedback && <p role="status" className="text-xs text-[var(--ou-tone-green-text)]">{feedback}</p>}
      <ul className="space-y-2" aria-label="待确认记忆列表">
        {pending.map((item) => {
          const canConfirm = isConfirmableFactMemory(item);
          return (
            <li key={item.id} className="ou-sheet space-y-2 p-3" data-testid={`pending-memory-${item.id}`}>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  aria-label={`待确认标题 ${item.id}`}
                  value={titleOf(item)}
                  onChange={(event) => setTitles((prev) => ({ ...prev, [item.id]: event.target.value }))}
                  className={pendingTitleInput}
                  data-testid={`pending-title-${item.id}`}
                />
                <span className="shrink-0"><span className="ou-tag text-[length:var(--ou-type-xs)] text-[var(--ou-text-tertiary)]">{MEMORY_KIND[item.kind as MemoryKind] ?? "其他"}</span></span>
              </div>
              {item.body && <p className="text-xs leading-relaxed text-[var(--ou-text-secondary)]">{item.body}</p>}
              <div className="flex flex-wrap items-center gap-1.5">
                {canConfirm ? (
                  typeof item.job_id === "number" ? (
                    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={`确认范围 ${item.id}`}>
                      <button type="button" aria-pressed={!promote[item.id]} disabled={Boolean(busy)}
                        onClick={() => setPromote((prev) => ({ ...prev, [item.id]: false }))}
                        className={`ou-button ou-button-sm ${!promote[item.id] ? "ou-button-secondary" : "ou-button-ghost"}`}
                        data-testid={`pending-keep-scoped-${item.id}`}>保留本岗位</button>
                      <button type="button" aria-pressed={Boolean(promote[item.id])} disabled={Boolean(busy)}
                        onClick={() => setPromote((prev) => ({ ...prev, [item.id]: true }))}
                        className={`ou-button ou-button-sm ${promote[item.id] ? "ou-button-secondary" : "ou-button-ghost"}`}
                        data-testid={`pending-promote-${item.id}`}>升格全局</button>
                    </div>
                  ) : (
                    <span className="text-[length:var(--ou-type-xs)] text-[var(--ou-text-tertiary)]">全局记忆</span>
                  )
                ) : (
                  <span className="text-[length:var(--ou-type-xs)] text-[var(--ou-tone-yellow-text)]">偏好 / 练习，仅作参考，不可确认为事实</span>
                )}
                <div className="ml-auto flex flex-wrap items-center gap-1.5">
                  {canConfirm && (
                    <button type="button" disabled={Boolean(busy)} onClick={() => void confirmOne(item)}
                      className="ou-button ou-button-primary ou-button-sm" data-testid={`pending-confirm-${item.id}`}>
                      {busy === `confirm:${item.id}` ? "确认中…" : "确认"}
                    </button>
                  )}
                  <button type="button" disabled={Boolean(busy)} onClick={() => void forgetOne(item)}
                    className="ou-button ou-button-ghost ou-button-sm" data-testid={`pending-delete-${item.id}`}>删除</button>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** 档案：基本信息一份，经历一条一件事。简历、网申、面试都从这里取。 */
export default function ProfilePage() {
  const { data: profileData, mutate: mutateProfile } = useTool<{ record: Profile | null }>("get", { type: "profile" });
  const { data: memoryData, mutate: mutateMemories } = useTool<{ items: Memory[] }>("list", { type: "memory", full: true, limit: 500 }, 5000);
  const [importing, setImporting] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const photoRef = useRef<HTMLInputElement>(null);
  const profile = profileData?.record ?? {};
  const memories = [...(memoryData?.items ?? [])].sort((a, b) => a.id - b.id);
  const pendingMemories = memories.filter((m) => m.confirmed === false);
  const confirmedMemories = memories.filter((m) => m.confirmed !== false);
  const saveProfile = (data: Record<string, unknown>) => write("save", { type: "profile", data });
  const refreshProfile = async () => {
    await Promise.all([mutateProfile(), mutateMemories()]);
    await refreshAll();
  };
  const profileEducationText = [profile.school, profile.major, profile.degree, profile.grad_year].filter((value) => String(value ?? "").trim()).join(" · ");

  const [lastImport, setLastImport] = useState<number[]>([]);
  const importResume = async (file: File) => {
    setImporting("正在读取...");
    setLastImport([]);
    try {
      const { name, original } = await upload(file);
      try {
        setImporting("正在拆成一条条经历，可能要一两分钟...");
        const { count, change_ids } = await write<{ count: number; change_ids: number[] }>("split_resume", { path: name });
        setLastImport(change_ids);
        setImporting(`已从「${original}」拆出 ${count} 条经历，写进档案。`);
      } catch (e) {
        const { text } = await tool<{ text: string }>("read_file", { path: name });
        await write("save", { type: "memory", data: { kind: "note", title: `旧简历原文：${original}`, body: text } });
        setImporting(`没能自动拆分（${e instanceof Error ? e.message : "未知原因"}），原文已存进「其他」。可以在你的 Agent 里说「把档案里的旧简历拆成一条条经历」。`);
      }
    } catch (e) {
      setImporting(e instanceof Error ? e.message : "读取失败");
    }
  };
  const undoImport = async () => {
    for (const id of [...lastImport].reverse()) await write("undo", { change_id: id });
    setLastImport([]);
    setImporting("已撤销这次导入。");
  };

  return (
    <div className="ou-page ou-page-reading space-y-10">
      <header className="flex items-start justify-between gap-6">
        <div>
          <h1 className="text-[24px] font-semibold tracking-tight text-[var(--foreground)]">档案</h1>
          <p className="mt-1 text-[13.5px] text-[var(--foreground-muted)]">简历、网申、面试都从这里取。Agent 听到你的新经历，也会直接记在这里。</p>
        </div>
        <button type="button" onClick={() => fileRef.current?.click()} style={{ fontSize: 13 }}
          className="shrink-0 ou-button ou-button-secondary ou-button-sm">导入旧简历</button>
        <input ref={fileRef} type="file" accept=".pdf,.docx,.txt,.md" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void importResume(f); e.target.value = ""; }} />
      </header>
      {importing && <p className="-mt-6 flex flex-wrap items-center gap-3 text-sm text-[var(--foreground-muted)]">{importing}{lastImport.length > 0 && <button type="button" onClick={() => void undoImport()} className="underline">撤销这次导入</button>}</p>}

      <PendingMemoryQueue pending={pendingMemories} onRefresh={refreshProfile} />

      <ProductDreamingCard />

      <section className="flex gap-8">
        <dl className="grid flex-1 grid-cols-[88px_1fr] items-center gap-x-2 gap-y-0.5">
          {FIELDS.map(([key, name, hint]) => (
            <div key={key} className="contents">
              <dt className="text-sm text-[var(--foreground-muted)]">{name}</dt>
              <dd><Field value={profile[key]} placeholder={hint} aria-label={name} onSave={(v) => saveProfile({ [key]: v })} /></dd>
            </div>
          ))}
        </dl>
        <button type="button" onClick={() => photoRef.current?.click()} aria-label="证件照"
          className={`flex h-[112px] w-[84px] shrink-0 items-center justify-center overflow-hidden rounded-md ${profile.photo ? "" : "border border-dashed border-[var(--ou-line-separator)]"} text-[length:var(--ou-type-xs)] text-[var(--ou-text-secondary)] hover:border-[var(--foreground-muted)]`}>
          {profile.photo ? <ApiImg src={apiUrl(`/api/files/${profile.photo}`)} alt="证件照" className="h-full w-full object-cover" /> : "证件照"}
        </button>
        <input ref={photoRef} type="file" accept="image/png,image/jpeg,image/webp" hidden
          onChange={async (e) => { const f = e.target.files?.[0]; e.target.value = ""; if (!f) return; try { await saveProfile({ photo: (await upload(f)).name }); } catch (err) { setImporting(saveErrorText(err)); } }} />
      </section>

      <Reconcile />

      {(Object.keys(MEMORY_KIND) as MemoryKind[]).map((kind) => {
        const items = confirmedMemories.filter((m) => m.kind === kind);
        const showProfileEducation = kind === "education" && Boolean(profileEducationText);
        if (!items.length && !showProfileEducation && (kind === "preference" || kind === "note")) return null;
        return (
          <section key={kind}>
            <div className="flex items-baseline justify-between border-b border-[var(--ou-line-separator)] pb-1.5">
              <h2 className="text-sm font-medium text-[var(--foreground)]">{MEMORY_KIND[kind]}</h2>
              <button type="button" className="text-[length:var(--ou-type-xs)] text-[var(--foreground-muted)] hover:text-[var(--foreground)]"
                onClick={() => void write("save", { type: "memory", data: { kind, title: `新的${MEMORY_KIND[kind]}` } })}>添加</button>
            </div>
            {showProfileEducation && (
              <div className="flex flex-wrap items-center gap-2 py-2" data-testid="profile-education-sync">
                <span className="min-w-0 flex-1 text-[length:var(--ou-type-body)] font-medium text-[var(--ou-text-primary)]">{profileEducationText}</span>
                <span className="shrink-0 text-[length:var(--ou-type-xs)] text-[var(--ou-text-tertiary)]">来自档案基本信息</span>
              </div>
            )}
            {items.length ? <ul className="divide-y divide-[var(--ou-line-separator)]">{items.map((m) => <MemoryItem key={m.id} memory={m} />)}</ul>
              : !showProfileEducation && <p className="py-2 text-sm text-[var(--foreground-muted)]">还没有。</p>}
          </section>
        );
      })}
    </div>
  );
}
