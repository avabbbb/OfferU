"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { EducationLevel, TriageScreeningRules, WorkScheduleRule } from "@offeru/core";

import { Button, Drawer, Field, Input, Select } from "@/components/ui";
import { careerOsApi, type DailyTriageReportView, type TriagePreviewView } from "@/lib/api";

const SCHEDULE_OPTIONS: Array<{ value: WorkScheduleRule; label: string }> = [
  { value: "any", label: "不限" },
  { value: "prefer_double_rest", label: "优先双休" },
  { value: "require_double_rest", label: "必须双休（单休/大小周硬拒）" },
  { value: "no_single_rest", label: "不接受单休" },
  { value: "no_alternate_rest", label: "不接受大小周" },
];

const DEGREE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "default", label: "跟随档案学历（自动推导）" },
  { value: "none", label: "不限" },
  { value: "associate", label: "大专" },
  { value: "bachelor", label: "本科" },
  { value: "master", label: "硕士" },
  { value: "doctor", label: "博士" },
];

const LIMIT_OPTIONS = [
  { value: "1", label: "1 个 / 天" },
  { value: "2", label: "2 个 / 天" },
  { value: "3", label: "3 个 / 天" },
];

const BUCKET_LABEL: Record<string, string> = {
  focus_today: "今日精修",
  worth_eval: "待深评",
  uncertain: "待确认",
  low_priority: "低优先",
};

type FormState = {
  targetRoles: string;
  preferredCities: string;
  dailyFocusLimit: "1" | "2" | "3";
  minMonthlySalary: string;
  maxMonthlySalary: string;
  minDailyInternSalary: string;
  workSchedule: WorkScheduleRule;
  candidateDegree: string;
  maxInternDaysPerWeek: string;
  minCompanySize: string;
  excludedTerms: string;
  allowReviewCategories: string;
};

function splitList(raw: string): string[] {
  return [...new Set(raw.split(/[\s,，、/;；\n]+/u).map((item) => item.trim()).filter(Boolean))];
}

/** 目标岗位 / 城市可能包含空格（如 AI PM、New York），只按明确分隔符拆分。 */
function splitPhraseList(raw: string): string[] {
  return [...new Set(raw.split(/[\n/、,，;；]+/u).map((item) => item.trim()).filter(Boolean))];
}

function numberOrNull(raw: string): number | null {
  const text = raw.trim();
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function formFromReport(report: DailyTriageReportView | null | undefined, initialTargetRoles: string[], initialProfileCity = ""): FormState {
  const rules = report?.screening_rules;
  const degree = rules?.candidate_degree ?? null;
  const ruleCities = rules?.preferred_cities ?? [];
  return {
    targetRoles: (initialTargetRoles ?? []).join(" / "),
    preferredCities: (ruleCities.length ? ruleCities : splitPhraseList(initialProfileCity)).join(" / "),
    dailyFocusLimit: String(rules?.daily_focus_limit ?? 3) as "1" | "2" | "3",
    minMonthlySalary: rules?.min_monthly_salary != null ? String(rules.min_monthly_salary) : "",
    maxMonthlySalary: rules?.max_monthly_salary != null ? String(rules.max_monthly_salary) : "",
    minDailyInternSalary: rules?.min_daily_intern_salary != null ? String(rules.min_daily_intern_salary) : "",
    workSchedule: rules?.work_schedule ?? "any",
    candidateDegree: degree ?? "default",
    maxInternDaysPerWeek: rules?.max_intern_days_per_week != null ? String(rules.max_intern_days_per_week) : "",
    minCompanySize: rules?.min_company_size != null ? String(rules.min_company_size) : "",
    excludedTerms: (rules?.excluded_terms ?? []).join("，"),
    allowReviewCategories: (rules?.allow_review_categories ?? []).join("，"),
  };
}

function rulesFromForm(form: FormState): TriageScreeningRules {
  return {
    daily_focus_limit: Number(form.dailyFocusLimit) as 1 | 2 | 3,
    min_monthly_salary: numberOrNull(form.minMonthlySalary),
    max_monthly_salary: numberOrNull(form.maxMonthlySalary),
    min_daily_intern_salary: numberOrNull(form.minDailyInternSalary),
    work_schedule: form.workSchedule,
    candidate_degree: form.candidateDegree === "default" ? null : form.candidateDegree as EducationLevel,
    max_intern_days_per_week: numberOrNull(form.maxInternDaysPerWeek),
    min_company_size: numberOrNull(form.minCompanySize),
    preferred_cities: splitPhraseList(form.preferredCities),
    excluded_terms: splitList(form.excludedTerms).map((term) => term.toLowerCase()),
    allow_review_categories: splitList(form.allowReviewCategories).map((reason) => reason.toLowerCase()),
  };
}

type DraftDirty = { targetRoles: boolean; preferredCities: boolean };

function previewPayload(form: FormState, dirty: DraftDirty, initialRuleCityCount = 0) {
  const rules = rulesFromForm(form);
  // 城市仅从 profile.city 回退展示、用户没改且规则原本没存城市时，不把旧城市偷偷固化进规则。
  if (!dirty.preferredCities && initialRuleCityCount === 0) rules.preferred_cities = [];
  return {
    screening_rules: rules,
    daily_focus_limit: rules.daily_focus_limit,
    // 只有用户改过才发送 patch：保存无关规则不应改写 profile.target / profile.city 的原始格式。
    ...(dirty.targetRoles ? { target_roles: splitPhraseList(form.targetRoles) } : {}),
    ...(dirty.preferredCities ? { preferred_cities: splitPhraseList(form.preferredCities) } : {}),
  };
}

function savePayload(form: FormState, dirty: DraftDirty, initialRuleCityCount = 0) {
  return previewPayload(form, dirty, initialRuleCityCount);
}

function deltaText(delta: number): string {
  return delta > 0 ? `+${delta}` : String(delta);
}

function formatError(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

export function TriageRulesDrawer({ open, onOpenChange, report, reportError = null, onReloadReport, initialTargetRoles = [], initialProfileCity = "", onSaved }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  report: DailyTriageReportView | null;
  reportError?: string | null;
  onReloadReport?: () => void;
  initialTargetRoles?: string[];
  initialProfileCity?: string;
  onSaved?: (triage: DailyTriageReportView) => void;
}) {
  const [form, setForm] = useState<FormState>(() => formFromReport(report, initialTargetRoles, initialProfileCity));
  const [preview, setPreview] = useState<TriagePreviewView | null>(null);
  const [baseline, setBaseline] = useState<DailyTriageReportView | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [previewNonce, setPreviewNonce] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const seqRef = useRef(0);
  const openRef = useRef(false);
  const seededRef = useRef(false);
  const initialRef = useRef({ targetRoles: "", preferredCities: "" });
  const initialRuleCitiesRef = useRef<string[]>([]);
  const touchedRef = useRef({ targetRoles: false, preferredCities: false });

  useEffect(() => {
    const justOpened = open && !openRef.current;
    openRef.current = open;
    if (!open) {
      seededRef.current = false;
      seqRef.current += 1;
      setPreviewing(false);
      return;
    }
    const seed = formFromReport(report, initialTargetRoles, initialProfileCity);
    if (justOpened || (!seededRef.current && report)) {
      setForm(seed);
      initialRef.current = { targetRoles: seed.targetRoles, preferredCities: seed.preferredCities };
      initialRuleCitiesRef.current = report?.screening_rules?.preferred_cities ?? [];
      touchedRef.current = { targetRoles: false, preferredCities: false };
      setPreview(null);
      setBaseline(report);
      setPreviewError("");
      setSaveError("");
      setPreviewing(Boolean(report));
      seededRef.current = Boolean(report);
      return;
    }
    if (!seededRef.current) return;
    // profile 与 triage 独立加载：profile 后到时，只回填用户还没动过的目标岗位 / 城市，不覆盖用户输入。
    const ruleCities = report?.screening_rules?.preferred_cities ?? [];
    const nextTargetText = (initialTargetRoles ?? []).join(" / ");
    const nextCityText = (ruleCities.length ? ruleCities : splitPhraseList(initialProfileCity)).join(" / ");
    let needsRepreview = false;
    if (nextTargetText !== initialRef.current.targetRoles) {
      const untouched = !touchedRef.current.targetRoles;
      initialRef.current.targetRoles = nextTargetText;
      if (untouched) setForm((current) => ({ ...current, targetRoles: nextTargetText }));
      else needsRepreview = true;
    }
    if (nextCityText !== initialRef.current.preferredCities) {
      const untouched = !touchedRef.current.preferredCities;
      initialRef.current.preferredCities = nextCityText;
      if (untouched) setForm((current) => ({ ...current, preferredCities: nextCityText }));
      else needsRepreview = true;
    }
    if (ruleCities.join("\u0000") !== initialRuleCitiesRef.current.join("\u0000")) {
      initialRuleCitiesRef.current = ruleCities;
      // 规则城市数量会影响 payload 是否固化 preferred_cities，即使输入框文字未变也要重算预览。
      needsRepreview = true;
    }
    // 已触碰字段虽然不覆盖输入，但 dirty 基准变了：必须重新试算，保证预览载荷与保存载荷一致。
    if (needsRepreview) {
      seqRef.current += 1;
      setPreview(null);
      setPreviewing(true);
      setPreviewError("");
      setSaveError("");
      setPreviewNonce((n) => n + 1);
    }
  }, [open, report, initialTargetRoles, initialProfileCity]);

  const reportAvailable = report !== null;
  useEffect(() => {
    if (!open) return;
    if (!reportAvailable) {
      seqRef.current += 1;
      setPreviewing(false);
      setPreview(null);
      setBaseline(null);
      setPreviewError("");
      setSaveError("");
      seededRef.current = false;
      return;
    }
    const seq = ++seqRef.current;
    setPreviewing(true);
    setPreviewError("");
    const timer = window.setTimeout(async () => {
      const dirty: DraftDirty = {
        targetRoles: form.targetRoles !== initialRef.current.targetRoles,
        preferredCities: form.preferredCities !== initialRef.current.preferredCities,
      };
      try {
        const result = await careerOsApi.triagePreview(previewPayload(form, dirty, initialRuleCitiesRef.current.length));
        if (seq !== seqRef.current) return;
        setPreview(result);
        setBaseline((current) => current ?? result.current);
      } catch (cause) {
        if (seq === seqRef.current) {
          setPreview(null);
          setPreviewError(formatError(cause, "试算失败，请检查输入后重试"));
        }
      } finally {
        if (seq === seqRef.current) setPreviewing(false);
      }
    }, 280);
    return () => window.clearTimeout(timer);
  }, [open, reportAvailable, form, previewNonce]);

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    if (!report) return;
    if (key === "targetRoles") touchedRef.current.targetRoles = true;
    if (key === "preferredCities") touchedRef.current.preferredCities = true;
    // 立即推进序号：编辑前发出的旧试算请求回来也不会写回过期结果。
    seqRef.current += 1;
    setForm((current) => ({ ...current, [key]: value }));
    // 当前表单已变化：旧试算结果立刻失效，保存按钮在本次试算成功前保持禁用。
    setPreviewing(true);
    setPreview(null);
    setPreviewError("");
    setSaveError("");
  };
  const dirtyNow = (): DraftDirty => ({
    targetRoles: form.targetRoles !== initialRef.current.targetRoles,
    preferredCities: form.preferredCities !== initialRef.current.preferredCities,
  });
  const moved = preview?.diff?.moved ?? [];
  const before = preview?.diff?.counts_before;
  const after = preview?.diff?.counts_after;
  const deltas = preview?.diff?.bucket_deltas;

  const save = async () => {
    if (!report || !preview || previewing || previewError) return;
    setSaving(true);
    setSaveError("");
    try {
      const result = await careerOsApi.saveTriageRules(savePayload(form, dirtyNow(), initialRuleCitiesRef.current.length));
      onSaved?.(result.triage);
      onOpenChange(false);
    } catch (cause) {
      setSaveError(formatError(cause, "保存失败，请稍后重试"));
    } finally {
      setSaving(false);
    }
  };

  const buckets = useMemo(() => ["focus_today", "worth_eval", "uncertain", "low_priority"] as const, []);

  return (
    <Drawer open={open} onOpenChange={onOpenChange} title="筛选条件与试算" className="jb-rules-drawer">
      <div className="jb-rules" data-testid="triage-rules-drawer">
        <p className="jb-rules-hint">修改只在本机试算，不会写入。点「保存并应用」才把筛选规则保存到档案。</p>

        {!report && (
          <div className="jb-rules-section" data-testid="triage-rules-report-missing">
            <p role={reportError ? "alert" : "status"} className="jb-error">{reportError || "分桶基线尚未加载完成，请稍候或重新加载。"}</p>
            {onReloadReport && (
              <Button variant="ghost" size="sm" onClick={onReloadReport}>重新加载基线</Button>
            )}
          </div>
        )}
        {report && reportError && (
          <div className="jb-rules-section" data-testid="triage-rules-refresh-error">
            <p role="alert" className="jb-error">分桶基线刷新失败：{reportError}（当前仍显示上次结果）</p>
            {onReloadReport && (
              <Button variant="ghost" size="sm" onClick={onReloadReport}>重新加载基线</Button>
            )}
          </div>
        )}

        <section className="jb-rules-section" aria-label="目标方向与城市">
          <h3 className="jb-rules-section-title">目标方向与城市</h3>
          <Field label="目标岗位（用 / 或、分隔）">
            {(id) => <Input id={id} disabled={!report} value={form.targetRoles} onChange={(e) => set("targetRoles", e.target.value)} placeholder="AI产品经理 / 后端实习生" />}
          </Field>
          <Field label="意向城市（用 / 或、分隔）">
            {(id) => <Input id={id} disabled={!report} value={form.preferredCities} onChange={(e) => set("preferredCities", e.target.value)} placeholder="北京 / 上海 / 远程" />}
          </Field>
          <Field label="每日精修上限">
            {(id) => <Select id={id} disabled={!report} value={form.dailyFocusLimit} onValueChange={(value) => set("dailyFocusLimit", value as "1" | "2" | "3")} options={LIMIT_OPTIONS} aria-label="每日精修上限" />}
          </Field>
        </section>

        <section className="jb-rules-section" aria-label="硬性门槛">
          <h3 className="jb-rules-section-title">硬性门槛（0-Token 硬筛）</h3>
          <div className="jb-rules-grid">
            <Field label="最低月薪（元/月）">
              {(id) => <Input id={id} disabled={!report} type="number" min={0} inputMode="numeric" value={form.minMonthlySalary} onChange={(e) => set("minMonthlySalary", e.target.value)} placeholder="例如 20000" />}
            </Field>
            <Field label="最高月薪（元/月）">
              {(id) => <Input id={id} disabled={!report} type="number" min={0} inputMode="numeric" value={form.maxMonthlySalary} onChange={(e) => set("maxMonthlySalary", e.target.value)} placeholder="可选" />}
            </Field>
            <Field label="实习日薪底线（元/天）">
              {(id) => <Input id={id} disabled={!report} type="number" min={0} inputMode="numeric" value={form.minDailyInternSalary} onChange={(e) => set("minDailyInternSalary", e.target.value)} placeholder="例如 200" />}
            </Field>
            <Field label="最低公司规模（人）">
              {(id) => <Input id={id} disabled={!report} type="number" min={0} inputMode="numeric" value={form.minCompanySize} onChange={(e) => set("minCompanySize", e.target.value)} placeholder="例如 500" />}
            </Field>
            <Field label="每周最高到岗天数">
              {(id) => <Input id={id} disabled={!report} type="number" min={1} max={7} inputMode="numeric" value={form.maxInternDaysPerWeek} onChange={(e) => set("maxInternDaysPerWeek", e.target.value)} placeholder="例如 3" />}
            </Field>
            <Field label="作息要求">
              {(id) => <Select id={id} disabled={!report} value={form.workSchedule} onValueChange={(value) => set("workSchedule", value as WorkScheduleRule)} options={SCHEDULE_OPTIONS} aria-label="作息要求" />}
            </Field>
            <Field label="候选学历">
              {(id) => <Select id={id} disabled={!report} value={form.candidateDegree} onValueChange={(value) => set("candidateDegree", value)} options={DEGREE_OPTIONS} aria-label="候选学历" />}
            </Field>
          </div>
          <Field label="排除词（用逗号或、分隔）">
            {(id) => <Input id={id} disabled={!report} value={form.excludedTerms} onChange={(e) => set("excludedTerms", e.target.value)} placeholder="外包，驻场，劳务派遣" />}
          </Field>
          <Field label="允许保留待确认的类别（可选）">
            {(id) => <Input id={id} disabled={!report} value={form.allowReviewCategories} onChange={(e) => set("allowReviewCategories", e.target.value)} placeholder="salary_ambiguous，short_jd" />}
          </Field>
        </section>

        <section className="jb-rules-preview" data-testid="triage-preview" aria-label="试算预览（尚未保存）">
          <h3 className="jb-rules-section-title">试算预览（尚未保存）</h3>
          {baseline && (
            <p className="jb-rules-baseline">
              当前基线：今日精修 {baseline.focus_today.length} · 待深评 {baseline.worth_eval.length} · 待确认 {baseline.uncertain.length} · 低优先 {baseline.low_priority.length}
            </p>
          )}
          {previewError && (
            <div className="jb-rules-actions">
              <p role="alert" className="jb-error">{previewError}</p>
              <Button variant="ghost" size="sm" disabled={previewing} onClick={() => setPreviewNonce((n) => n + 1)}>重试试算</Button>
            </div>
          )}
          {previewing && <p role="status" className="jb-rules-status">正在试算…</p>}
          {preview && before && after && deltas && (
            <>
              <ul className="jb-rules-deltas" aria-label="分桶数量变化">
                {buckets.map((bucket) => (
                  <li key={bucket} data-testid={`triage-delta-${bucket}`} data-delta={deltas[bucket]}>
                    <span>{BUCKET_LABEL[bucket]}</span>
                    <span className="jb-rules-counts">{before[bucket]} → {after[bucket]}</span>
                    <span className="jb-rules-delta" data-direction={deltas[bucket] > 0 ? "up" : deltas[bucket] < 0 ? "down" : undefined}>{deltaText(deltas[bucket])}</span>
                  </li>
                ))}
              </ul>
              {moved.length > 0 ? (
                <div className="jb-rules-moved">
                  <p className="jb-rules-subhead">会移动的岗位（{moved.length}）</p>
                  <ul className="jb-rules-moved-list">
                    {moved.slice(0, 12).map((item) => (
                      <li key={item.job_id} data-testid="triage-moved-item">
                        <span className="jb-rules-moved-label">{item.label}</span>
                        <span className="jb-rules-moved-buckets">{BUCKET_LABEL[item.from_bucket]} → {BUCKET_LABEL[item.to_bucket]}</span>
                        {item.reasons.length > 0 && <span className="jb-rules-moved-reason">{item.reasons.join("；")}</span>}
                      </li>
                    ))}
                  </ul>
                  {moved.length > 12 && <p className="jb-rules-hint">另有 {moved.length - 12} 个岗位会调整分桶，保存后可在列表查看。</p>}
                </div>
              ) : <p className="jb-rules-hint">当前筛选与基线相比没有岗位换桶。</p>}
            </>
          )}
          {report && !previewing && !preview && !previewError && <p className="jb-rules-status">等待试算结果…</p>}
        </section>

        {saveError && <p role="alert" className="jb-error">{saveError}</p>}
        <div className="jb-rules-actions">
          <Button variant="primary" disabled={saving || previewing || !report || !preview || Boolean(previewError)} onClick={() => void save()} data-testid="triage-rules-save">
            {saving ? "正在保存…" : "保存并应用"}
          </Button>
          <Button variant="ghost" disabled={saving} onClick={() => onOpenChange(false)}>取消</Button>
        </div>
      </div>
    </Drawer>
  );
}
