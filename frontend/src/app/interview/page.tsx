"use client";

import Link from "next/link";
import { PageHeader } from "@/components/layout/PageHeader";
import { useState, useEffect } from "react";
import { motion } from "framer-motion";
import { ArrowRight, Building2, ClipboardList, Loader2, PersonStanding, Plus, Search, Sparkles, X } from "lucide-react";
import {
  collectExperience,
  extractQuestions,
  generateAnswer,
  useInterviewExperiences,
  useInterviewQuestions,
} from "@/lib/interviewApi";
import { safeClientErrorMessage } from "@/lib/safe-error";
import { tool, useTool, type Job } from "@/lib/core";
import { Dialog, Field, Input, Pill, Select, Textarea } from "@/components/ui";
import { Disclosure, SPRING, Segmented } from "./kit";

const container = {
  hidden: { opacity: 0 },
  show: { opacity: 1, transition: { staggerChildren: 0.05 } },
};

const item = {
  hidden: { opacity: 0, y: 10 },
  show: { opacity: 1, y: 0, transition: SPRING },
};

const categoryConfig: Record<string, { label: string }> = {
  behavioral: { label: "行为类" },
  technical: { label: "技术类" },
  case: { label: "案例类" },
  motivation: { label: "动机类" },
};

const roundConfig: Record<string, string> = {
  hr: "HR面",
  department: "业务面",
  final: "终面",
};

type ResumeProbeQuestion = { claim: string; kind?: string; question: string; metric_family?: string };

/** 岗位联动「简历深挖题」：从这个岗位会被看到的那份简历里挑最容易被追问的说法。 */
function ResumeProbeSection() {
  const { data: jobData } = useTool<{ items: Job[] }>("list", { type: "job", limit: 100 });
  const jobs = jobData?.items ?? [];
  const [jobId, setJobId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ jobId: number; hasResume: boolean; questions: ResumeProbeQuestion[] } | null>(null);

  useEffect(() => {
    if (!jobId && jobs.length) setJobId(String(jobs[0].id));
  }, [jobId, jobs]);

  const run = async () => {
    const id = Number(jobId);
    if (!id) return;
    setBusy(true);
    setError("");
    try {
      const plan = await tool<{ resume_questions?: ResumeProbeQuestion[]; resume_doc_id?: number | null }>("prepare_interview", { job_id: id });
      setResult({
        jobId: id,
        hasResume: typeof plan.resume_doc_id === "number",
        questions: Array.isArray(plan.resume_questions) ? plan.resume_questions : [],
      });
    } catch (cause) {
      setError(safeClientErrorMessage(cause, "读取简历深挖题失败"));
    } finally {
      setBusy(false);
    }
  };

  const selectedJob = jobs.find((job) => String(job.id) === jobId);
  const current = result && result.jobId === Number(jobId) ? result : null;

  return (
    <motion.section variants={item} className="space-y-3" aria-label="简历深挖题" data-testid="interview-resume-probes">
      <div className="iv-head">
        <div className="min-w-0">
          <h2 className="iv-title">简历深挖题</h2>
          <p className="iv-lede">按岗位读那份会被看到的简历，挑出最容易被面试官追问的数字、职责和术语。</p>
        </div>
      </div>
      {jobs.length === 0 ? (
        <p className="iv-muted text-[length:var(--ou-type-sm)]">还没有岗位。先在「岗位」里保存目标岗位，再按岗位生成简历深挖题。</p>
      ) : (
        <div className="iv-card space-y-3" data-testid="resume-probe-toolbar">
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-0 flex-1 basis-56">
              <Select
                size="sm"
                aria-label="选择岗位生成简历深挖题"
                value={jobId}
                onValueChange={setJobId}
                options={jobs.map((job) => ({ value: String(job.id), label: [job.company, job.title].filter(Boolean).join(" · ") || `岗位 #${job.id}` }))}
              />
            </div>
            <button type="button" className="iv-secondary shrink-0" disabled={busy || !jobId} onClick={() => void run()} data-testid="resume-probe-generate">
              {busy ? "正在生成…" : "生成简历深挖题"}
            </button>
          </div>
          {selectedJob && <p className="iv-meta">当前岗位：{[selectedJob.company, selectedJob.title].filter(Boolean).join(" · ") || `岗位 #${selectedJob.id}`}</p>}
          {error && <p role="alert" className="iv-alert">{error}</p>}
          {current && (
            current.questions.length > 0 ? (
              <ol className="space-y-2" aria-label="简历深挖题列表" data-testid="resume-probe-list">
                {current.questions.map((q, index) => (
                  <li key={`${q.claim}-${index}`} className="iv-card-flat space-y-1 p-3">
                    <p className="text-[length:var(--ou-type-body)] font-medium text-[var(--ou-text-primary)]">{q.question}</p>
                    <p className="iv-meta">简历原句：{q.claim}</p>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="iv-muted text-[length:var(--ou-type-sm)]" data-testid="resume-probe-empty">
                {current.hasResume ? "这份简历里没有可深挖的量化、职责或术语表述。" : "这个岗位还没有可用简历：先上传或定制一份简历再生成深挖题。"}
              </p>
            )
          )}
        </div>
      )}
    </motion.section>
  );
}

export default function InterviewPage() {
  const [companyFilter, setCompanyFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [activeTab, setActiveTab] = useState<string>("questions");

  const { data: questions, mutate: mutateQuestions } = useInterviewQuestions(
    categoryFilter === "all"
      ? companyFilter
        ? { company: companyFilter }
        : undefined
      : { category: categoryFilter, ...(companyFilter ? { company: companyFilter } : {}) }
  );
  const { data: experiences, mutate: mutateExperiences } = useInterviewExperiences(
    companyFilter || undefined
  );

  const [isCollectOpen, setCollectOpen] = useState(false);
  const onCollectOpen = () => setCollectOpen(true);
  const onCollectClose = () => setCollectOpen(false);
  const [newCompany, setNewCompany] = useState("");
  const [newRole, setNewRole] = useState("");
  const [newRawText, setNewRawText] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const [extractingId, setExtractingId] = useState<number | null>(null);
  const [generatingId, setGeneratingId] = useState<number | null>(null);
  const [answerMap, setAnswerMap] = useState<Record<number, string>>({});
  const [interviewError, setInterviewError] = useState("");

  useEffect(() => {
    if (!interviewError) return;
    const t = setTimeout(() => setInterviewError(""), 5500);
    return () => clearTimeout(t);
  }, [interviewError]);

  const handleCollect = async () => {
    if (!newCompany.trim() || !newRole.trim() || !newRawText.trim()) return;
    setSubmitting(true);
    try {
      const result = await collectExperience({
        company: newCompany.trim(),
        role: newRole.trim(),
        raw_text: newRawText.trim(),
      });
      setExtractingId(result.id);
      try {
        await extractQuestions(result.id);
      } catch {}
      setExtractingId(null);
      mutateExperiences();
      mutateQuestions();
      onCollectClose();
      setNewCompany("");
      setNewRole("");
      setNewRawText("");
    } catch (error: any) {
      setInterviewError(safeClientErrorMessage(error, "提交失败"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleExtract = async (experienceId: number) => {
    setExtractingId(experienceId);
    try {
      await extractQuestions(experienceId);
      mutateQuestions();
    } catch (error: any) {
      setInterviewError(safeClientErrorMessage(error, "提炼失败"));
    } finally {
      setExtractingId(null);
    }
  };

  const handleGenerateAnswer = async (questionId: number) => {
    setGeneratingId(questionId);
    try {
      const result = await generateAnswer(questionId);
      setAnswerMap((prev) => ({ ...prev, [questionId]: result.suggested_answer }));
      mutateQuestions();
    } catch (error: any) {
      setInterviewError(safeClientErrorMessage(error, "生成失败"));
    } finally {
      setGeneratingId(null);
    }
  };

  const difficultyStars = (difficulty: number) => "★".repeat(difficulty) + "☆".repeat(5 - difficulty);
  const tab = activeTab as "questions" | "experiences";

  return (
    <motion.div variants={container} initial="hidden" animate="show" className="stage-page stage-page--interview iv-page-wide space-y-8">
      <PageHeader title="准备" description="先来一场模拟面试；题库和面经在下面，随时翻。" />

      <motion.section variants={item} className="iv-hero-actions" aria-label="开始练习">
        <Link href="/interview/ai" className="iv-launch" data-testid="interview-start-mock">
          <span className="iv-launch-soft text-[length:var(--ou-type-sm)] font-medium">约 15–25 分钟 · AI 出题、逐题反馈</span>
          <span className="flex items-end justify-between gap-3">
            <span className="text-[length:var(--ou-type-page)] font-semibold leading-tight">开始模拟面试</span>
            <ArrowRight size={22} aria-hidden="true" className="shrink-0" />
          </span>
        </Link>
        <Link href="/interview/pose" className="iv-tile-link">
          <span className="ou-tile" aria-hidden="true"><PersonStanding size={15} /></span>
          <span>
            <span className="iv-h3 block">姿态训练</span>
            <span className="iv-meta mt-0.5 block">1 分钟坐姿校准练习</span>
          </span>
        </Link>
        <Link href="/interview/review" className="iv-tile-link">
          <span className="ou-tile" aria-hidden="true"><ClipboardList size={15} /></span>
          <span>
            <span className="iv-h3 block">复盘</span>
            <span className="iv-meta mt-0.5 block">记下真实面试被问到的题</span>
          </span>
        </Link>
      </motion.section>

      <ResumeProbeSection />

      <motion.section variants={item} className="space-y-4" aria-label="题库与面经">
        <div className="iv-toolbar">
          <Segmented
            inline
            label="题库或面经"
            value={tab}
            onChange={(key) => setActiveTab(key)}
            options={[
              { value: "questions", label: `题库 ${questions?.length ?? 0}` },
              { value: "experiences", label: `面经 ${experiences?.length ?? 0}` },
            ]}
          />
          <label className="iv-search">
            <Search size={15} aria-hidden="true" />
            <input placeholder="搜索公司…" aria-label="搜索公司" value={companyFilter} onChange={(event) => setCompanyFilter(event.target.value)} />
          </label>
          <button type="button" onClick={onCollectOpen} className="iv-secondary ml-auto"><Plus size={16} aria-hidden="true" /> 粘贴面经</button>
        </div>

        {tab === "questions" && (
          <div className="iv-filter" role="group" aria-label="题目类型">
            <button type="button" className="iv-chip" aria-pressed={categoryFilter === "all"} onClick={() => setCategoryFilter("all")}><span>全部</span></button>
            {Object.entries(categoryConfig).map(([key, cfg]) => (
              <button key={key} type="button" className="iv-chip" aria-pressed={categoryFilter === key} onClick={() => setCategoryFilter(key)}><span>{cfg.label}</span></button>
            ))}
          </div>
        )}

        {interviewError && (
          <div role="alert" className="iv-alert flex items-center justify-between gap-3">
            <span>{interviewError}</span>
            <button type="button" onClick={() => setInterviewError("")} className="iv-icon-btn -my-2 -mr-2" aria-label="关闭错误提示"><X size={15} /></button>
          </div>
        )}
      </motion.section>

      {tab === "questions" && (
        <div className="space-y-3">
          {questions && questions.length > 0 ? (
            questions.map((question) => {
              const cfg = categoryConfig[question.category] || categoryConfig.behavioral;
              const answer = answerMap[question.id] || question.suggested_answer;
              const busy = generatingId === question.id;
              return (
                <motion.article key={question.id} variants={item} className="iv-card">
                  <p className="iv-h3 leading-snug">{question.question_text}</p>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <Pill tone="gray">{cfg.label}</Pill>
                    <Pill tone="gray">{roundConfig[question.round_type] || question.round_type}</Pill>
                    {question.frequency > 1 && <Pill tone="orange">出现 {question.frequency} 次</Pill>}
                    <span className="iv-meta tracking-[0.08em]" aria-label={`难度 ${question.difficulty}/5`}>{difficultyStars(question.difficulty)}</span>
                  </div>
                  <div className="mt-4 space-y-2">
                    {answer && <Disclosure title="推荐回答思路"><p className="whitespace-pre-wrap">{answer}</p></Disclosure>}
                    <button type="button" className="iv-quiet -ml-3" disabled={busy} onClick={() => handleGenerateAnswer(question.id)}>
                      {busy ? <Loader2 size={15} className="motion-safe:animate-spin" aria-hidden="true" /> : <Sparkles size={15} aria-hidden="true" />}
                      {answer ? "重新生成回答" : "生成回答思路"}
                    </button>
                  </div>
                </motion.article>
              );
            })
          ) : (
            <motion.div variants={item} className="iv-card iv-empty">
              <p className="iv-h3">题库还是空的</p>
              <p className="iv-muted max-w-sm">粘贴一篇面经，AI 会把里面的问题提炼出来放进题库。</p>
              <button type="button" onClick={onCollectOpen} className="iv-quiet mt-1"><Plus size={15} aria-hidden="true" /> 粘贴面经</button>
            </motion.div>
          )}
        </div>
      )}

      {tab === "experiences" && (
        <div className="space-y-3">
          {experiences && experiences.length > 0 ? (
            experiences.map((experience) => (
              <motion.article key={experience.id} variants={item} className="iv-card">
                <div className="iv-row">
                  <div className="min-w-0">
                    <p className="iv-h3 flex flex-wrap items-center gap-x-2"><Building2 size={15} className="text-[var(--ou-text-tertiary)]" aria-hidden="true" />{experience.company}<span className="font-medium text-[var(--ou-text-secondary)]">· {experience.role}</span></p>
                    <p className="iv-meta mt-1">
                      来源：{experience.source_platform}
                      {experience.collected_at && ` · ${new Date(experience.collected_at).toLocaleDateString("zh-CN")}`}
                    </p>
                  </div>
                  <button type="button" className="iv-quiet" disabled={extractingId === experience.id} onClick={() => handleExtract(experience.id)}>
                    {extractingId === experience.id ? <Loader2 size={15} className="motion-safe:animate-spin" aria-hidden="true" /> : <Sparkles size={15} aria-hidden="true" />} 提炼问题
                  </button>
                </div>
              </motion.article>
            ))
          ) : (
            <motion.div variants={item} className="iv-card iv-empty">
              <p className="iv-h3">还没有面经</p>
              <p className="iv-muted">把看到的面经原文粘贴进来，就会出现在这里。</p>
              <button type="button" onClick={onCollectOpen} className="iv-quiet mt-1"><Plus size={15} aria-hidden="true" /> 粘贴面经</button>
            </motion.div>
          )}
        </div>
      )}

      <Dialog
        open={isCollectOpen}
        onOpenChange={(open) => { if (!open) onCollectClose(); }}
        title="粘贴面经原文"
        className="ou-dialog-wide"
        footer={
          <>
            <button type="button" onClick={onCollectClose} className="iv-quiet">取消</button>
            <button
              type="button"
              disabled={submitting || !newCompany.trim() || !newRole.trim() || !newRawText.trim()}
              onClick={handleCollect}
              className="iv-primary"
            >
              {submitting && <Loader2 size={15} className="motion-safe:animate-spin" aria-hidden="true" />} 提交并提炼
            </button>
          </>
        }
      >
        <div className="mt-4 space-y-4">
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="公司">
              {(id) => <Input id={id} placeholder="如：字节跳动" value={newCompany} onChange={(e) => setNewCompany(e.target.value)} />}
            </Field>
            <Field label="岗位">
              {(id) => <Input id={id} placeholder="如：前端开发" value={newRole} onChange={(e) => setNewRole(e.target.value)} />}
            </Field>
          </div>
          <Field label="面经原文" hint="提交后 AI 会自动提炼面试问题，通常 10–20 秒。">
            {(id) => (
              <Textarea
                id={id}
                rows={8}
                placeholder="将面经原文粘贴到这里，AI 会自动提炼出面试问题..."
                value={newRawText}
                onChange={(e) => setNewRawText(e.target.value)}
              />
            )}
          </Field>
        </div>
      </Dialog>
    </motion.div>
  );
}
