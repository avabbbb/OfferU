"use client";

// 按岗位改写：简历没绑岗位时先选一个有 JD 的岗位。Agent 先起草（边写边报字数），再由独立的审稿调用给出修改，
// 按原文精确替换，审一轮；随时可取消。跑完先给你看终稿和核对结果（这时简历还没动），你点「确认写入」才存成一条
// 「Agent」改动（最近改动里可撤销）；核对出找不到出处的数字时这一版不能写入。取消、超时、出错简历都不动。
// 审稿因为找不到出处而改掉的内容逐条列出：确实是真的就存进档案，下次改写就有出处了。
// 追问成果：审稿挑出只写了动作、没写结果的句子（最多 3 句），先出一版之后才问；每句可以先不答。
// 回答由模型整理成记忆草稿，一次给你看完，点一次「存进档案」全部写入；再用新成果只跑审稿改一下（不重新起草）。
import { useEffect, useRef, useState } from "react";
import useSWR from "swr";

import { tool, type Job } from "@/lib/core";
import { renderResumeHtml } from "@/lib/resumeExport";
import { type ResumeStyle, resolveStyle } from "@/lib/resumeStyle";
import { Sparkles } from "lucide-react";

import { Button, Select } from "@/components/ui";
import { captureImpact, commitTailor, revertedChanges, tailorNotes, tailorResume, type ImpactDraft, type TailorPreview, type ImpactDropped, type TailorAsk, type TailorChecks, type TailorEdit, type TailorRoleIntelligenceSummary } from "@/lib/tailor";
import { describeSkillsUsed, userSkillsApi, type SkillUsage } from "@/lib/userSkills";

type Props = {
  docId: number; jobId: number | null; jobs: Job[]; disabled: boolean; onDone: (docId: number) => Promise<unknown>;
  /** 改写预览按当前简历的排版渲染（缺省用默认排版）。 */
  style?: ResumeStyle;
  // 改写开始 / 结束时告诉上层，让左侧表单只读：否则写完那一刻你这边的自动保存会盖掉改写结果。
  onRunning?: (running: boolean) => void;
};

// 主简历改写完会跳到定制简历：Editor 按 doc id 重挂，TailorBar 跟着重挂，组件状态会丢。
// 结果按写入的 doc id 暂存在模块里，新挂载的 TailorBar 取回。
type Result = {
  message: string;
  grounding: TailorEdit[];
  asks: TailorAsk[];
  job: number | null;
  checks?: TailorChecks | null;
  roleIntelligence?: TailorRoleIntelligenceSummary | null;
  skillsUsed?: SkillUsage[];
};
const results = new Map<number, Result>();

/** 改写终稿的 A4 预览：和导出的 PDF 同一份 HTML；渲染失败时退回纯文本，至少还能核对内容。 */
function TailorPreviewBody({ body, style }: { body: string; style: ResumeStyle }) {
  const [html, setHtml] = useState("");
  const [failed, setFailed] = useState(false);
  const key = JSON.stringify([body, style]);
  useEffect(() => {
    let live = true;
    setHtml("");
    setFailed(false);
    void (async () => {
      try {
        const rendered = await renderResumeHtml({ resume: null, body, style });
        if (!live) return;
        setHtml(rendered);
      } catch {
        if (live) setFailed(true);
      }
    })();
    return () => { live = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="tb-preview" data-testid="tailor-preview-body">
      {html && !failed ? (
        <iframe className="tb-preview-frame" title="改写后的简历预览（和导出的 PDF 一致）" srcDoc={html} sandbox="" />
      ) : (
        <pre className="tb-preview-fallback">{body}</pre>
      )}
    </div>
  );
}

export function TailorBar({ docId, jobId, jobs, disabled, onDone, onRunning, style }: Props) {
  const withJd = jobs.filter((job) => job.jd?.trim());
  const previewStyle = style ?? resolveStyle();
  const saved = results.get(docId);
  const [picked, setPicked] = useState<number | null>(withJd[0]?.id ?? null);
  const [running, setRunning] = useState(false);
  const [chars, setChars] = useState(0);
  const [phase, setPhase] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(() => saved?.message ?? null);
  const [grounding, setGrounding] = useState<TailorEdit[]>(() => saved?.grounding ?? []);
  const [checks, setChecks] = useState<TailorChecks | null>(() => saved?.checks ?? null);
  const [roleIntelligence, setRoleIntelligence] = useState<TailorRoleIntelligenceSummary | null>(() => saved?.roleIntelligence ?? null);
  const [skillsUsed, setSkillsUsed] = useState<SkillUsage[]>(() => saved?.skillsUsed ?? []);
  // 本次用哪些技能：auto = 按岗位自动选；none = 这次不用；数字 = 只用这一份。
  const [skillChoice, setSkillChoice] = useState<string>("auto");
  const [kept, setKept] = useState<Set<number>>(new Set());
  // 追问：asks → 你回答 → drafts（给你看）→ 存进档案 → 可以再改一下
  const [asks, setAsks] = useState<TailorAsk[]>(() => saved?.asks ?? []);
  const [answers, setAnswers] = useState<string[]>(() => (saved?.asks ?? []).map(() => ""));
  const [drafts, setDrafts] = useState<ImpactDraft[] | null>(null);
  const [dropped, setDropped] = useState<ImpactDropped[]>([]);
  const [busy, setBusy] = useState(false);
  const [stored, setStored] = useState(false);
  // 跑完、还没写入的这一版：等你确认或放弃。
  const [pending, setPending] = useState<{ preview: TailorPreview; job: number } | null>(null);
  const [committing, setCommitting] = useState(false);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  // 岗位列表晚于本组件到达时 picked 还是 null：退回第一个有 JD 的岗位（修「下拉是空的」）。
  const target = jobId ?? saved?.job ?? picked ?? withJd[0]?.id ?? null;
  // 这个岗位会自动用哪几份技能、还有哪些已启用的可以换（设置 › 技能）。没有技能时不显示选择。
  const { data: skillPreview } = useSWR(target ? ["user-skills-preview", "tailor_resume", target] : null,
    () => userSkillsApi.preview("tailor_resume", target!), { revalidateOnFocus: false, shouldRetryOnError: false });
  const skillCandidates = (skillPreview?.candidates ?? []).filter((c) => c.enabled);
  const autoLabel = skillPreview?.selected?.length
    ? skillPreview.selected.map((s) => `${s.name} v${s.version}`).join("、")
    : "这个岗位没有匹配的";
  useEffect(() => { setSkillChoice("auto"); }, [target]);

  const resetAsks = (next: TailorAsk[]) => {
    setAsks(next);
    setAnswers(next.map(() => ""));
    setDrafts(null);
    setDropped([]);
    setStored(false);
  };

  // 问完（存了或先不答）就清掉简历上挂着的 pending_asks，下次打开不再问。
  const clearPending = (id: number) => tool("save", { type: "doc", id, data: { pending_asks: null } }).catch(() => undefined);

  const start = async (reviewOnly = false) => {
    if (!target) return;
    const controller = new AbortController();
    abort.current = controller;
    setRunning(true);
    onRunning?.(true);
    setChars(0);
    setPhase(reviewOnly ? "用新成果再审一遍…" : null);
    setMessage(null);
    setGrounding([]);
    setChecks(null);
    setRoleIntelligence(null);
    setSkillsUsed([]);
    setKept(new Set());
    setPending(null);
    resetAsks([]);
    results.delete(docId);
    let outcome = null as string | null; // 在回调里赋值，别让 TS 收窄成 null
    let written = null as number | null;
    let edits: TailorEdit[] = [];
    let verified = null as TailorChecks | null;
    let riSummary = null as TailorRoleIntelligenceSummary | null;
    let usedSkills: SkillUsage[] = [];
    let questions: TailorAsk[] = [];
    try {
      await tailorResume(docId, target, controller.signal, (event) => {
        if (event.type === "research") setPhase(event.message);
        else if (event.type === "delta") { setPhase(null); setChars((n) => n + event.text.length); }
        else if (event.type === "review") {
          setPhase("审稿第 " + event.round + " 轮" + (event.pages ? "（预计 " + event.pages.toFixed(1) + " 页）" : "") + "…");
        } else if (event.type === "error") {
          outcome = event.message;
          if (event.checks) { verified = event.checks; setChecks(event.checks); }
        } else if (event.type === "preview") {
          // 先预览：简历还没动，等你确认
          const head = event.blocked
            ? "这一版有找不到出处的数字，事实守卫拦下了，不能写入；简历没动。改掉这些说法或把真实数据补进档案后再改写"
            : "改好了，简历还没动：看一眼下面的终稿和核对结果，确认后才写入" + (event.target_doc_id === docId ? "这份简历" : "这个岗位的定制简历");
          outcome = [head, ...tailorNotes(event)].join("\n");
          setGrounding(event.grounding ?? []);
          setChecks(event.checks ?? null);
          setRoleIntelligence(event.role_intelligence ?? null);
          setSkillsUsed(event.skills_used ?? []);
          setPending({ preview: event, job: target });
        } else if (event.type === "done") {
          written = event.doc_id;
          const head = event.doc_id === docId ? "已按岗位改好，可在最近改动里撤销" : "已存成这个岗位的定制简历，主简历没动";
          outcome = [head, ...tailorNotes(event)].join("\n");
          edits = event.grounding ?? [];
          questions = reviewOnly ? [] : (event.asks ?? []).slice(0, 3);
          setGrounding(edits);
          verified = event.checks ?? null;
          setChecks(verified);
          riSummary = event.role_intelligence ?? null;
          setRoleIntelligence(riSummary);
          usedSkills = event.skills_used ?? [];
          setSkillsUsed(usedSkills);
          resetAsks(questions);
        }
      }, skillChoice === "auto" ? { reviewOnly } : { reviewOnly, skills: skillChoice === "none" ? [] : [Number(skillChoice)] });
      if (written != null) {
        results.set(written, { message: outcome ?? "", grounding: edits, asks: questions, job: target, checks: verified, roleIntelligence: riSummary, skillsUsed: usedSkills });
        await onDone(written);
      }
      setMessage(outcome ?? "连接断了，简历没动");
    } catch (error) {
      setMessage(controller.signal.aborted ? "已取消，简历没动" : error instanceof Error ? error.message : "改写失败，简历没动");
    } finally {
      abort.current = null;
      setRunning(false);
      setPhase(null);
      onRunning?.(false);
    }
  };

  // 确认写入：后端再核一遍事实、比对预览时的原文，才写一条可撤销的改动；写完和以前一样跳到写入的那份。
  const confirm = async () => {
    if (!pending || pending.preview.blocked) return;
    setCommitting(true);
    try {
      const { preview, job } = pending;
      const out = await commitTailor(docId, job, preview);
      const questions = preview.review_only ? [] : (preview.asks ?? []).slice(0, 3);
      const head = out.doc_id === docId ? "已写入，可在最近改动里撤销" : "已存成这个岗位的定制简历，主简历没动，可在最近改动里撤销";
      const text = [head, ...tailorNotes(preview)].join("\n");
      setPending(null);
      setMessage(text);
      resetAsks(questions);
      results.set(out.doc_id, { message: text, grounding: preview.grounding ?? [], asks: questions, job, checks: preview.checks ?? null,
        roleIntelligence: preview.role_intelligence ?? null, skillsUsed: preview.skills_used ?? [] });
      await onDone(out.doc_id);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "写入失败，简历没动");
    } finally {
      setCommitting(false);
    }
  };

  const discard = () => {
    setPending(null);
    setMessage("已放弃这一版，简历没动");
  };

  const keep = async (index: number, edit: TailorEdit) => {
    try {
      await tool("save", { type: "memory", data: { kind: "note", title: "改写审稿时确认的事实", body: edit.old } });
      setKept((prev) => new Set(prev).add(index));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "没存进档案");
    }
  };

  const forget = () => {
    results.set(docId, { ...(results.get(docId) ?? { message: message ?? "", grounding, job: target }), asks: [] });
    resetAsks([]);
    void clearPending(docId);
  };

  const organize = async () => {
    const given = asks.map((ask, i) => ({ old: ask.old, question: ask.question, answer: answers[i].trim() })).filter((a) => a.answer);
    if (!given.length) return;
    setBusy(true);
    try {
      const out = await captureImpact(given, target);
      setDrafts(out.drafts);
      setDropped(out.dropped);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "整理失败，档案没动");
    } finally {
      setBusy(false);
    }
  };

  // 一次确认，全部草稿写进档案（每条一条可撤销的改动）。
  const storeAll = async () => {
    if (!drafts?.length) return;
    setBusy(true);
    try {
      for (const draft of drafts) {
        await tool("save", draft.memory_id ? { type: "memory", id: draft.memory_id, data: draft.data } : { type: "memory", data: draft.data });
      }
      setStored(true);
      setAsks([]);
      results.set(docId, { ...(results.get(docId) ?? { message: message ?? "", grounding, job: target }), asks: [] });
      void clearPending(docId);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "没存进档案");
    } finally {
      setBusy(false);
    }
  };

  const answered = answers.some((a) => a.trim());
  const pickedValue = picked ?? withJd[0]?.id ?? null;

  return (
    <div className="tb" data-running={running || undefined}>
      <div className="tb-run">
        {jobId == null && (withJd.length ? (
          <Select aria-label="按哪个岗位改" className="tb-select" disabled={running}
            value={pickedValue != null ? String(pickedValue) : undefined} onValueChange={(v) => setPicked(Number(v))}
            options={withJd.map((job) => ({ value: String(job.id), label: job.label ?? [job.company, job.title].filter(Boolean).join(" · ") }))} />
        ) : <span className="tb-muted">先在岗位页贴上 JD，才能按岗位改</span>)}
        {skillCandidates.length > 0 && (
          <Select aria-label="这次用哪些技能" className="tb-select tb-skill-select" disabled={running} value={skillChoice} onValueChange={setSkillChoice}
            options={[
              { value: "auto", label: "技能：自动", description: autoLabel },
              { value: "none", label: "技能：这次不用" },
              ...skillCandidates.map((c) => ({ value: String(c.id), label: `技能：只用 ${c.name}`, description: `v${c.version}` })),
            ]} />
        )}
        {running ? (
          <>
            <span className="tb-progress ou-shimmer" role="status">{phase ?? "Agent 在写… " + chars + " 字"}</span>
            <Button variant="ghost" className="tb-action" onClick={() => abort.current?.abort()}>取消</Button>
          </>
        ) : (
          <Button variant="secondary" className="tb-action tb-go" disabled={disabled || !target}
            title={disabled ? "等当前修改存好再改写" : undefined} onClick={() => void start()}>
            <Sparkles size={15} aria-hidden />按岗位改写
          </Button>
        )}
      </div>
      {message && <p className="tb-message" role="status">{message}</p>}
      {!running && pending && (
        <div className="tb-asks" aria-label="改写预览">
          <TailorPreviewBody body={pending.preview.body} style={previewStyle} />
          <div className="tb-foot">
            <Button variant="secondary" className="tb-action" disabled={committing || disabled || pending.preview.blocked}
              title={pending.preview.blocked ? "有找不到出处的数字，不能写入" : disabled ? "等当前修改存好再写入" : undefined} onClick={() => void confirm()}>
              {committing ? "写入中…" : "确认写入"}
            </Button>
            <Button variant="ghost" className="tb-action" disabled={committing} onClick={discard}>不要这一版</Button>
          </div>
        </div>
      )}
      {skillsUsed.length > 0 && <p className="tb-message tb-skills-used" role="status" data-testid="tailor-skills-used">{describeSkillsUsed(skillsUsed)}</p>}
      {roleIntelligence && (
        <p className="tb-message" role="status" data-testid="tailor-role-intel-summary">
          岗位对标（原汤化原食）：参考 {roleIntelligence.sample_count} 份样本（有效完整 JD {roleIntelligence.valid_full_jd_count} 份 · 置信度 {roleIntelligence.confidence}
          {roleIntelligence.senior_benchmark_mode === "grounded"
            ? ` · 高阶实证 +1 ${roleIntelligence.plus1_count ?? 0} / +2 ${roleIntelligence.plus2_count ?? 0}`
            : roleIntelligence.senior_benchmark_mode === "snippet_only"
              ? " · 高阶仅摘要参考"
              : roleIntelligence.senior_benchmark_mode === "inferred_without_samples"
                ? " · 无实证高阶样本 · 行业常规推断"
                : ""}）
          {roleIntelligence.common_ground.length > 0 ? ` · 核心共性：${roleIntelligence.common_ground.join(" / ")}` : ""}
        </p>
      )}
      {grounding.length > 0 && (
        <ul className="tb-list">
          {grounding.map((edit, index) => (
            <li key={index} className="tb-line">
              <span>审稿找不到出处，改掉了「{edit.old}」{edit.reason ? "：" + edit.reason : ""}</span>
              {kept.has(index) ? <span className="tb-done">已存进档案，再改写一次就能用上</span> : (
                <button type="button" className="tb-link" onClick={() => void keep(index, edit)}>是真的，存进档案</button>
              )}
            </li>
          ))}
        </ul>
      )}
      {checks && ((checks.skill_gate?.removed.length ?? 0) > 0 || (checks.fact_gate?.removed.length ?? 0) + (checks.fact_gate?.reverted.length ?? 0) > 0 || checks.block.length > 0 || checks.warn.length > 0 || checks.unchecked || (checks.dropped?.length ?? 0) > 0 || (checks.rubric?.ai_fluff_hits?.length ?? 0) > 0) && (
        <ul className="tb-list tb-checks" aria-label="改写结果核对">
          <li className="tb-lead">{checks.block.length > 0
            ? "程序把改好的简历逐行对了一遍档案和原简历，下面红字的数字找不到出处，这一版不能写入："
            : "程序把改好的简历逐行对了一遍档案和原简历："}</li>
          {checks.unchecked && <li>{checks.unchecked}</li>}
          {(checks.fact_gate?.removed.length ?? 0) > 0 && (
            <li className="tb-flag" data-tone="warn" data-testid="tailor-fact-gate-removed">档案和原简历里找不到出处，已删掉、没写进简历（真有其事就补进档案再改写）：{checks.fact_gate!.removed.join("；")}</li>
          )}
          {(checks.fact_gate?.reverted ?? []).map((item, i) => (
            <li key={"r" + i} className="tb-flag" data-tone="warn" data-testid="tailor-fact-gate-reverted" title={item.from}>
              已换回档案原话：「{item.to}」。这一行换掉 / 删掉的：{revertedChanges(item).join("；") || item.detail}
            </li>
          ))}
          {!checks.fact_gate && (checks.skill_gate?.removed.length ?? 0) > 0 && (
            <li className="tb-flag" data-tone="warn" data-testid="tailor-skill-gate">技能参与时，这些没有出处的数字说法已被删掉，没写进简历：{checks.skill_gate!.removed.join("；")}</li>
          )}
          {checks.block.map((check, i) => (
            <li key={"b" + i} className="tb-flag" data-tone="block">「{check.line}」{check.detail}，请改掉或补进档案</li>
          ))}
          {checks.warn.map((check, i) => (
            <li key={"w" + i} className="tb-flag" data-tone="warn">留意：「{check.line}」{check.detail}</li>
          ))}
          {(checks.rubric?.ai_fluff_hits?.length ?? 0) > 0 && (
            <li className="tb-flag" data-tone="warn">检测到空泛 AI 套话：{checks.rubric!.ai_fluff_hits.join("、")}，建议改为具体动作和真实结果</li>
          )}
          {(checks.dropped ?? []).map((item) => (
            <li key={"d" + item.memory_id} className="tb-flag" data-tone="warn">「{item.title}」留在简历里，但档案里的 {item.missing.join("、")} 没写进去，确认是有意删的再投</li>
          ))}
        </ul>
      )}
      {!running && asks.length > 0 && !drafts && (
        <div className="tb-asks" aria-label="追问成果">
          <p className="tb-lead">这几句只写了做了什么，补一句结果会更有说服力。记不清数字就写「大概……」或「没有数据，但结果是……」，不想答就空着。</p>
          {asks.map((ask, i) => (
            <label key={i} className="tb-ask">
              <span className="tb-quote">「{ask.old.replace(/^[-\u002a·•]\s{0,3}/, "")}」</span>
              <span className="tb-question">{ask.question}</span>
              <textarea aria-label={ask.question} rows={2} value={answers[i]} disabled={busy}
                onChange={(e) => setAnswers((prev) => prev.map((v, j) => (j === i ? e.target.value : v)))}
                className="tb-answer" />
            </label>
          ))}
          <div className="tb-foot">
            <Button variant="secondary" className="tb-action" disabled={busy || !answered} onClick={() => void organize()}>
              {busy ? "整理中…" : "整理一下"}
            </Button>
            <Button variant="ghost" className="tb-action" disabled={busy} onClick={forget}>先不答</Button>
          </div>
        </div>
      )}
      {!running && drafts && !stored && (
        <div className="tb-asks" aria-label="记忆草稿">
          {drafts.length > 0 && <p className="tb-lead">我会这样记进档案（带上你的原话和今天的日期），标了「留意」的请看一眼再存：</p>}
          {drafts.map((draft, i) => (
            <div key={i} className="tb-draft">
              <span className="tb-question">{draft.title}{draft.memory_id ? "（补到已有经历）" : "（新建一条）"}</span>
              {draft.answers.map((a, j) => (
                <span key={j} className="tb-add">+ {a.add}
                  {a.flags?.length ? <span className="tb-flag" data-tone="warn">（留意：{a.flags.join("；")}）</span> : null}
                </span>
              ))}
            </div>
          ))}
          {dropped.map((d, i) => (
            <span key={i} className="tb-add tb-muted">没记：「{d.quote}」，{d.why}</span>
          ))}
          <div className="tb-foot">
            {drafts.length > 0 && (
              <Button variant="secondary" className="tb-action" disabled={busy} onClick={() => void storeAll()}>
                {busy ? "存入中…" : "存进档案"}
              </Button>
            )}
            <Button variant="ghost" className="tb-action" disabled={busy} onClick={() => { setDrafts(null); setDropped([]); }}>改一下</Button>
          </div>
        </div>
      )}
      {!running && stored && (
        <div className="tb-foot tb-stored">
          <span>已存进档案，可在最近改动里撤销。</span>
          <Button variant="ghost" className="tb-action" disabled={disabled || !target} onClick={() => void start(true)}>用新成果再改一下</Button>
        </div>
      )}
    </div>
  );
}

/** 这份简历有没有刚跑完、还没看完的改写结果（换到定制简历后重挂时用来默认展开）。 */
export const hasTailorResult = (docId: number) => results.has(docId);
