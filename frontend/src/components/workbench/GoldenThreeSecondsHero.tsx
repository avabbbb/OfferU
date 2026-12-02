"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { mutate as globalMutate } from "swr";
import {
  ArrowRight,
  CheckCircle2,
  FileUp,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Upload,
  Zap,
} from "lucide-react";

import { Button, Input, Pill } from "@/components/ui";
import {
  careerOsApi,
  type InfraTelemetryView,
  type InstantTriageView,
} from "@/lib/api";
import { refreshAll, tool, upload, write } from "@/lib/core";

const LOOP_STEPS = [
  {
    id: "triage",
    tapeClass: "ou-nb-tape ou-nb-tape-butter",
    badge: "① 收岗初筛",
    title: "0 Token 秒排优先",
    subtitle: "识别官网直招 · 拦截外包/截止",
    tip: "贴入任何招聘链接或 JD 文本，10ms 内完成 0 Token 确定性初筛，模糊岗位进入待确认绝不静默淘汰。",
  },
  {
    id: "intel",
    tapeClass: "ou-nb-tape ou-nb-tape-sky",
    badge: "② 岗位情报",
    title: "同级 / +1 对标",
    subtitle: "看穿面试官真正标尺",
    tip: "自动穿透 JD 表面关键词，对齐同级共性与 +1 资深能力标尺，明确指出你的真实证据优势与缺口。",
  },
  {
    id: "resume",
    tapeClass: "ou-nb-tape ou-nb-tape-lavender",
    badge: "③ 原汤改简历",
    title: "零编造事实门控",
    subtitle: "红绿 Diff · 一键导 PDF",
    tip: "只改写你档案里已确认的真实经历，无出处数字自动拦截，逐条红绿 Diff 支持 1 秒撤销。",
  },
  {
    id: "inbox",
    tapeClass: "ou-nb-tape ou-nb-tape-coral",
    badge: "④ 盯邮箱复盘",
    title: "自动更新 + 撤销",
    subtitle: "笔面试自动上日历",
    tip: "邮箱收到笔试/面试邀约自动建日程、抓会议链接并附原邮件依据，面完四维复盘自动反哺下次求职。",
  },
] as const;

const QUICK_JD_PRESETS = [
  {
    label: "字节后端 · AI 平台（杭州）",
    text: "字节跳动 后端开发实习生（AI 平台 · 杭州）https://jobs.bytedance.com/campus/7421 熟悉 Go / Python，有高并发检索、KV 缓存或 AI Agent 工具链经验优先。",
  },
  {
    label: "米哈游 AI 生态工具链",
    text: "米哈游 AI 生态工具链研发实习生（上海）https://jobs.mihoyo.com/campus/ai-agent 熟悉 TypeScript / Python / LLM 评测体系与上下文压缩。",
  },
  {
    label: "测试外包/风险拦截",
    text: "某科技公司 Java 外包驻场开发，要求 5 年以上工作经验，岗位已关闭。",
  },
] as const;

const INITIAL_PREVIEW: InstantTriageView = {
  company: "字节跳动",
  title: "后端开发实习生（AI 平台 · 杭州）",
  city: "杭州",
  url: "https://jobs.bytedance.com/campus/7421",
  is_official_source: true,
  triage_score: 88,
  bucket: "focus_today",
  bucket_label: "今日精修优先",
  confidence: "high",
  tokens_used: 0,
  elapsed_ms: 8,
  extracted_skills: ["Go", "Python", "AI Agent", "高并发/分布式"],
  matched_signals: ["核心技术栈：Go / Python / AI Agent", "工作地点：杭州", "校招 / 实习通道明确", "官方招聘直投来源"],
  risk_flags: [],
  role_delta_preview: {
    common_ground: ["扎实掌握 Go 并在真实项目里闭环交付", "扎实掌握 Python 并在真实项目里闭环交付"],
    senior_plus_one: [
      "+1 标尺：不仅写“做过 Go / Agent”，需说清架构取舍与可量化指标（延迟/吞吐/成本）",
      "面试深挖高频：边界故障兜底、评测基准与真实业务收益",
    ],
    evidence_gap: "拖入 PDF 简历或点「1 键实战样板间」，立刻对齐你的真实项目数字并生成红绿改写 Diff。",
  },
  resume_diff_preview: {
    before_line: "参与 Go 服务端模块开发，完成了日常接口需求。",
    after_line: "围绕「后端开发实习生」提炼 Go / Python / AI Agent 核心闭环（仅引用已确认真实指标，不编造数字）。",
    evidence_badge: "事实门控：0 虚构数字 · 改完 1 秒可撤销",
  },
  duplicate_job_id: null,
  saved_job_id: null,
  ag_ui_events: [
    { type: "STEP_FINISHED", stepId: "parse", label: "零 Token 解析岗位与技能信号", elapsedMs: 3, timestamp: "" },
    { type: "TOOL_CALL_RESULT", toolName: "zero_token_jd_extract", tokensUsed: 0, summary: "识别 4 项核心技能 · 官网直招", timestamp: "" },
    { type: "A2UI_SURFACE_UPDATE", label: "生成声明式岗位对标与简历 Diff 预览", timestamp: "" },
  ],
};

interface Props {
  telemetry: InfraTelemetryView | null;
  onWorkspaceActivated: () => Promise<void>;
}

/**
 * Golden 3 Seconds Living Workbench Hero (Decision #1 Option A + Decision #2 Option A):
 * Replaces the empty "早上好 + 先去填档案表" dead-end for brand-new users with:
 *   0.5s: Plain-Chinese outcome headline + local-first 0-upload sovereignty badges
 *   1.2s: Interactive 4-step value loop strip
 *   2.2s: 3-in-1 Zero-Friction Console (Instant 0-Token JD Triage / Local PDF Resume Parse / 1-Click Sample Workspace)
 *         paired with a live AG-UI / A2UI outcome preview card
 *   3.0s: Calm Apple-style Two-Tier Value Transparency Card (Local Free vs Deep Agentic Accelerator, zero hardcoded pricing).
 */
export function GoldenThreeSecondsHero({ telemetry, onWorkspaceActivated }: Props) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [activeStep, setActiveStep] = useState<string>("triage");
  const [jdInput, setJdInput] = useState<string>(QUICK_JD_PRESETS[0].text);
  const [triage, setTriage] = useState<InstantTriageView>(INITIAL_PREVIEW);
  const [hasRunLive, setHasRunLive] = useState(false);
  const [busyMode, setBusyMode] = useState<"" | "triage" | "save" | "seed" | "pdf">("");
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const [diffUndone, setDiffUndone] = useState(false);

  const currentStepMeta = LOOP_STEPS.find((s) => s.id === activeStep) ?? LOOP_STEPS[0];

  const runInstantTriage = async (overrideText?: string, save = false) => {
    const clean = (overrideText ?? jdInput).trim();
    if (!clean) return;
    setBusyMode(save ? "save" : "triage");
    setError("");
    setFeedback("");
    setDiffUndone(false);
    try {
      const res = await careerOsApi.instantTriage({ text: clean, save });
      setTriage(res);
      setHasRunLive(true);
      if (save && res.saved_job_id) {
        setFeedback(`已存入岗位工作台（#${res.saved_job_id} · ${res.company}），正在展开完整工作台…`);
        await onWorkspaceActivated();
      } else {
        setFeedback(`0 Token 初筛完成（耗时 ${res.elapsed_ms}ms · 识别 ${res.extracted_skills.length} 项技能），可一键存入岗位开始精修。`);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "初筛失败，请稍后重试。");
    } finally {
      setBusyMode("");
    }
  };

  const handleLoadSample = async () => {
    setBusyMode("seed");
    setError("");
    setFeedback("");
    try {
      await careerOsApi.seedSampleWorkspace();
      await onWorkspaceActivated();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "加载样板间失败，请重试。");
    } finally {
      setBusyMode("");
    }
  };

  const handlePdfResume = async (file: File) => {
    setBusyMode("pdf");
    setError("");
    setFeedback("正在纯本地解析简历文件（绝不上传云端）…");
    try {
      const { name, original } = await upload(file);
      const parsed = await tool<{ text?: string }>("read_file", { path: name }).catch(() => ({ text: "" }));
      const rawText = String(parsed?.text ?? "").trim();
      const firstLine = rawText.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length >= 2 && l.length <= 24) || original.replace(/\.[^.]+$/, "");
      await write("save", {
        type: "profile",
        data: {
          name: firstLine,
          stage: "preparing",
          about: rawText ? rawText.slice(0, 260) : `已导入本地简历：${original}`,
        },
      });
      await write("save", {
        type: "doc",
        data: {
          kind: "resume",
          title: `${original.replace(/\.[^.]+$/, "")}（本地导入）`,
          body: rawText || `已本地归档附件：${original}`,
        },
      });
      setFeedback(`已在纯本地解析「${original}」并建立你的初始档案，正在展开工作台…`);
      await globalMutate("career-os-infra-telemetry");
      void refreshAll();
      await onWorkspaceActivated();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "本地解析简历失败，可先体验样板间或前往档案页导入。");
    } finally {
      setBusyMode("");
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const localFree = telemetry?.capability_layers.local_free ?? [
    { id: "local_vault", title: "100% 本机隐私库 + Obsidian Vault", detail: "简历、经历、投递记录永不上传服务器，随时无损导出。", badge: "0 上传", active: true },
    { id: "zero_token_triage", title: "0 Token 确定性初筛与去重", detail: "贴入 JD 秒出匹配分、官网识别与外包/截止风险提示。", badge: "0 Token", active: true },
    { id: "notebook_kanban", title: "手账工作台 · 周历 · 全改动一键撤销", detail: "看板、甘特、周历与完整改动日志，任何修改 1 秒可回滚。", badge: "随时撤销", active: true },
    { id: "byok", title: "BYOK 自带任意模型 Key", detail: "不绑死任何厂商，OpenAI / Anthropic / DeepSeek 自由切换。", badge: "不绑模型", active: true },
  ];

  const agenticAccel = telemetry?.capability_layers.agentic_accelerator ?? [
    { id: "role_intel", title: "同级 / +1 / +2 岗位情报对标", detail: "自动对齐同级共性与 +1 资深面试标尺、标出证据缺口。", badge: "深度对标", active: false },
    { id: "grounded_tailor", title: "原汤化原食简历定制 + 零编造门控", detail: "硬规则拦截无出处数字，生成红绿 Diff 与单页 PDF。", badge: "事实门控", active: false },
    { id: "auto_inbox_fill", title: "7×24 邮箱自动盯盘 + 官网填表预览", detail: "自动抓取笔面试时间与会议链接，公开官网逐字段预览填入。", badge: "自动协同", active: true },
    { id: "gepa_kv", title: "GEPA 专长自进化 + KV/ReCAP 省算力引擎", detail: "从复盘自动蒸馏个人专长，前缀锁死与可逆折叠省 80%+ 算力。", badge: "越用越懂你", active: true },
  ];

  return (
    <div className="space-y-6" data-testid="golden-3s-hero">
      {/* 0.5s Headline & Local-First Sovereignty Badges */}
      <header className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="ou-mascot-badge" aria-hidden>
            <img src="/mascot/naiwa-thinking.webp" alt="" width={40} height={40} className="h-10 w-10 object-contain" />
          </div>
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="ou-nb-tape ou-nb-tape-butter">OfferU · 本地优先 AI 求职代理</span>
              <span className="ou-nb-tape ou-nb-tape-mint">数据仅存本机 · 0 上传</span>
              <span className="ou-nb-tape ou-nb-tape-lavender">AG-UI 流式 · 0-Token 初筛就绪</span>
            </div>
            <h1 className="text-[length:var(--ou-type-page)] font-bold leading-tight tracking-[var(--ou-tracking-display)] text-[var(--ou-text-primary)]">
              丢一个 JD 或简历进来，3 秒看清该不该投、简历怎么改
            </h1>
            <p className="text-sm text-[var(--ou-text-secondary)]">
              不是泛泛空聊的聊天框：0-Token 确定性初筛 → 同级/+1 岗位情报对标 → 原汤化原食改简历（硬事实零编造）→ 盯邮箱与一键撤销。
            </p>
          </div>
        </div>
      </header>

      {/* 1.2s Interactive 4-Step Value Loop Strip */}
      <section aria-label="四步求职闭环" className="space-y-2" data-testid="golden-3s-loop">
        <div className="ou-g3s-step-grid">
          {LOOP_STEPS.map((step) => (
            <button
              key={step.id}
              type="button"
              className="ou-g3s-step"
              data-active={activeStep === step.id ? "true" : undefined}
              onClick={() => setActiveStep(step.id)}
              data-testid={`g3s-step-${step.id}`}
            >
              <span className={step.tapeClass}>{step.badge}</span>
              <span className="text-sm font-bold text-[var(--ou-text-primary)]">{step.title}</span>
              <span className="text-xs text-[var(--ou-text-secondary)]">{step.subtitle}</span>
            </button>
          ))}
        </div>
        <p className="text-xs text-[var(--ou-text-secondary)]" data-testid="g3s-step-tip">
          <strong className="text-[var(--ou-text-primary)]">{currentStepMeta.badge}说明：</strong>
          {currentStepMeta.tip}
        </p>
      </section>

      {/* 2.2s 3-in-1 Zero-Friction Action Console + Live AG-UI/A2UI Result Surface */}
      <section className="ou-sheet ou-spiral-card p-5" aria-label="三合一零阻力行动台" data-testid="golden-3s-console">
        <div className="ou-spiral-rings" aria-hidden>
          <span className="ou-spiral-ring" />
          <span className="ou-spiral-ring" />
          <span className="ou-spiral-ring" />
        </div>

        <div className="ou-g3s-console">
          {/* Left: 3-in-1 Instant Input & Actions */}
          <div className="flex flex-col justify-between gap-4">
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Zap size={14} aria-hidden className="text-[var(--ou-color-purple)]" />
                  <h2 className="text-sm font-bold text-[var(--ou-text-primary)]">
                    不用先填长表单，挑一种方式 3 秒见效
                  </h2>
                </div>
                <Pill tone="green">无需 API Key 即可试算</Pill>
              </div>

              {/* Quick preset JD chips */}
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-[var(--ou-text-tertiary)]">示例 JD：</span>
                {QUICK_JD_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => {
                      setJdInput(preset.text);
                      void runInstantTriage(preset.text, false);
                    }}
                    className="ou-tag"
                    data-testid={`g3s-preset-${preset.label}`}
                  >
                    <span className="ou-tag-dot" aria-hidden />
                    <span>{preset.label}</span>
                  </button>
                ))}
              </div>

              {/* Primary instant triage bar (THE single ink-black primary CTA on the screen) */}
              <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                <Input
                  value={jdInput}
                  onChange={(e) => setJdInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) void runInstantTriage();
                  }}
                  placeholder="粘贴招聘官网链接或岗位 JD 文本，0 Token 秒测匹配度与风险…"
                  aria-label="粘贴 JD 或招聘链接"
                  className="min-w-0 flex-1"
                  data-testid="g3s-jd-input"
                />
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busyMode !== "" || !jdInput.trim()}
                  onClick={() => void runInstantTriage()}
                  data-testid="g3s-triage-btn"
                >
                  <Zap size={13} aria-hidden />
                  {busyMode === "triage" ? "试算中…" : "0-Token 秒测初筛"}
                </Button>
              </div>

              {/* Action 2 (Local PDF Parse) & Action 3 (1-Click Desanitized Sample Workspace) */}
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <input
                  ref={fileRef}
                  type="file"
                  accept=".pdf,.docx,.txt,.md"
                  hidden
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handlePdfResume(f);
                  }}
                />
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busyMode !== ""}
                  onClick={() => fileRef.current?.click()}
                  data-testid="g3s-upload-pdf-btn"
                >
                  {busyMode === "pdf" ? <Upload size={13} aria-hidden /> : <FileUp size={13} aria-hidden />}
                  {busyMode === "pdf" ? "本地解析中…" : "导入 PDF 简历（本地秒解）"}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busyMode !== ""}
                  onClick={() => void handleLoadSample()}
                  data-testid="g3s-load-sample-btn"
                >
                  <Sparkles size={13} aria-hidden />
                  {busyMode === "seed" ? "正在装入实战样板…" : "1 键体验脱敏校招实战样板间"}
                </Button>
              </div>

              {feedback && (
                <p role="status" className="text-xs font-medium text-[var(--ou-tone-green-text)]" data-testid="g3s-feedback">
                  {feedback}
                </p>
              )}
              {error && (
                <p role="alert" className="text-xs font-medium text-[var(--ou-tone-red-text)]">
                  {error}
                </p>
              )}

              {/* Calm trust guarantees filling vertical balance cleanly */}
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-[var(--ou-line-separator)] pt-3 text-xs text-[var(--ou-text-secondary)]">
                <span>✓ 公开招聘直链 / 文本粘贴皆可</span>
                <span>✓ 浏览器本地解析 PDF 零上传</span>
                <span>✓ 样板间可随时 1 键清空</span>
              </div>
            </div>

            {/* Live AG-UI Event Trace Strip */}
            <div className="ou-canvas-well space-y-1.5 p-3" data-testid="g3s-agui-trace">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-bold text-[var(--ou-color-purple)]">AG-UI 实时执行流</span>
                <span className="tabular-nums text-[var(--ou-text-tertiary)]">
                  {hasRunLive ? "刚刚真实执行" : "就绪预览"} · {triage.tokens_used} Token · {triage.elapsed_ms}ms
                </span>
              </div>
              {triage.ag_ui_events
                .filter((ev) => ev.type === "STEP_FINISHED" || ev.type === "TOOL_CALL_RESULT" || ev.type === "A2UI_SURFACE_UPDATE")
                .slice(0, 3)
                .map((ev, idx) => (
                  <div key={`${ev.type}-${idx}`} className="ou-agui-step-row">
                    <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-[var(--ou-text-primary)]">
                      <CheckCircle2 size={12} aria-hidden className="shrink-0 text-[var(--ou-tone-green-text)]" />
                      <span className="truncate">{ev.label || ev.summary || ev.type}</span>
                    </span>
                    <span className="shrink-0 tabular-nums text-[var(--ou-text-tertiary)]">
                      {typeof ev.elapsedMs === "number" ? `${ev.elapsedMs}ms` : ev.type === "TOOL_CALL_RESULT" ? "0 Token" : "A2UI"}
                    </span>
                  </div>
                ))}
            </div>
          </div>

          {/* Right: Live A2UI Declarative Outcome Surface (Score + Role Delta + Grounded Resume Diff + 1-Click Undo) */}
          <div className="ou-canvas-well flex flex-col justify-between gap-3 p-4" data-testid="g3s-result-card">
            <div className="space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Pill tone={triage.bucket === "focus_today" ? "yellow" : triage.bucket === "low_priority" ? "red" : "blue"}>
                      {triage.bucket_label}
                    </Pill>
                    {triage.is_official_source && <Pill tone="green">官网直招</Pill>}
                  </div>
                  <p className="truncate text-sm font-bold text-[var(--ou-text-primary)]">
                    {triage.company} · {triage.title}
                  </p>
                  <p className="text-xs text-[var(--ou-text-secondary)]">
                    {triage.city}
                    {triage.extracted_skills.length > 0 ? ` · ${triage.extracted_skills.slice(0, 4).join(" / ")}` : ""}
                  </p>
                </div>
                <div className="ou-g3s-score-stamp shrink-0" aria-label={`初筛匹配分 ${triage.triage_score} 分`}>
                  <span className="text-sm font-bold leading-none text-[var(--ou-text-primary)]">{triage.triage_score}</span>
                  <span className="text-xs leading-none text-[var(--ou-nb-butter-text)]">初筛分</span>
                </div>
              </div>

              {/* Matched signals & risk flags */}
              <div className="space-y-1 text-xs">
                {triage.matched_signals.slice(0, 2).map((sig) => (
                  <p key={sig} className="text-[var(--ou-tone-green-text)]">✓ {sig}</p>
                ))}
                {triage.risk_flags.map((risk) => (
                  <p key={risk} className="font-medium text-[var(--ou-tone-red-text)]">! 风险拦截：{risk}</p>
                ))}
              </div>

              {/* Role Intelligence (+1 Benchmark) preview */}
              <div className="space-y-1 border-t border-[var(--ou-line-separator)] pt-2 text-xs">
                <p className="font-bold text-[var(--ou-text-primary)]">同级 / +1 岗位情报预览</p>
                <p className="text-[var(--ou-text-secondary)]">{triage.role_delta_preview.senior_plus_one[0]}</p>
              </div>

              {/* Grounded Resume Red/Green Diff Preview + Interactive Undo */}
              <div className="space-y-1.5 border-t border-[var(--ou-line-separator)] pt-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-[var(--ou-text-primary)]">原汤简历改写 Diff 预览</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setDiffUndone((v) => !v)}
                    data-testid="g3s-diff-undo-btn"
                  >
                    <RotateCcw size={12} aria-hidden />
                    {diffUndone ? "恢复预览" : "试撤销"}
                  </Button>
                </div>
                <div className="ou-diff-del">- {triage.resume_diff_preview.before_line}</div>
                <div className="ou-diff-add">
                  {diffUndone
                    ? "↩ 已 1 秒撤销本次预览改写，原简历毫发无损。"
                    : `+ ${triage.resume_diff_preview.after_line}`}
                </div>
                <p className="text-xs text-[var(--ou-color-purple)]">{triage.resume_diff_preview.evidence_badge}</p>
              </div>
            </div>

            <div className="ou-nb-card-foot flex flex-wrap items-center justify-between gap-2">
              <Link href="/profile" className="text-xs text-[var(--ou-text-secondary)] hover:text-[var(--ou-text-primary)] hover:underline">
                想手动建档？去档案页 →
              </Link>
              <Button
                variant="secondary"
                size="sm"
                disabled={busyMode !== "" || !jdInput.trim()}
                onClick={() => void runInstantTriage(jdInput, true)}
                data-testid="g3s-save-job-btn"
              >
                <ArrowRight size={13} aria-hidden />
                {busyMode === "save" ? "存入中…" : "存进岗位并开始精修"}
              </Button>
            </div>
          </div>
        </div>
      </section>

      {/* 3.0s Decision #2 Option A: Calm Two-Tier Value Transparency Card (Day-1 clarity, zero hardcoded prices) */}
      <section aria-label="能力边界与价值透明说明" className="space-y-2.5" data-testid="golden-3s-value-tiers">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <ShieldCheck size={14} aria-hidden className="text-[var(--ou-tone-green-text)]" />
            <h2 className="text-xs font-semibold text-[var(--ou-text-secondary)]">
              透明能力分层 · 开始使用后自动收敛为右上角控制胶囊
            </h2>
          </div>
          <span className="text-xs text-[var(--ou-text-tertiary)]">
            隐私零上传 · 可随时导出全部数据
          </span>
        </div>

        <div className="ou-tier-grid">
          <div className="ou-canvas-well space-y-3 p-4" data-testid="tier-local-free">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-[var(--ou-text-primary)]">本地零成本 · 永久可用</h3>
              <Pill tone="green">0 上传 · BYOK</Pill>
            </div>
            <ul className="space-y-2">
              {localFree.map((item) => (
                <li key={item.id} className="flex items-start justify-between gap-2 text-xs">
                  <div className="min-w-0 space-y-0.5">
                    <p className="font-semibold text-[var(--ou-text-primary)]">{item.title}</p>
                    <p className="text-[var(--ou-text-secondary)]">{item.detail}</p>
                  </div>
                  <span className="ou-nb-tape ou-nb-tape-mint shrink-0">{item.badge}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="ou-sheet ou-tier-highlight space-y-3 p-4" data-testid="tier-agentic-accel">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-[var(--ou-text-primary)]">深度代理与自动化加速层</h3>
              <Pill tone="purple">高杠杆省时能力</Pill>
            </div>
            <ul className="space-y-2">
              {agenticAccel.map((item) => (
                <li key={item.id} className="flex items-start justify-between gap-2 text-xs">
                  <div className="min-w-0 space-y-0.5">
                    <p className="font-semibold text-[var(--ou-text-primary)]">{item.title}</p>
                    <p className="text-[var(--ou-text-secondary)]">{item.detail}</p>
                  </div>
                  <span className="ou-nb-tape ou-nb-tape-lavender shrink-0">{item.badge}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>
    </div>
  );
}
