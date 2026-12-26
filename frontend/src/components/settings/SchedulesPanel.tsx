"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import useSWR from "swr";
import { CalendarClock, Play, Plus, Trash2 } from "lucide-react";

import { Button, Input, Pill, Switch } from "@/components/ui";
import { SettingsGroup } from "@/components/settings/SettingsLayout";
import { careerOsApi, type CareerScheduleView } from "@/lib/api";
import { bridgeActive } from "@/lib/bridge";
import { refreshAll } from "@/lib/core";
import { LOCAL_WEB } from "@/lib/local/mode";

/** Browser-only local-web (not paired with the companion) cannot run background timers. */
export function browserOnlyScheduleMode(): boolean {
  return LOCAL_WEB && !bridgeActive();
}

/** Catch up overdue 0-LLM schedules when the page opens / becomes visible (throttled >= 60s). */
export function useScheduleCatchUp(enabled: boolean, onCaughtUp?: () => void): void {
  const lastRunRef = useRef(0);
  const callbackRef = useRef(onCaughtUp);
  useEffect(() => { callbackRef.current = onCaughtUp; }, [onCaughtUp]);
  const run = useCallback(async () => {
    if (!enabled) return;
    const now = Date.now();
    if (now - lastRunRef.current < 60_000) return;
    lastRunRef.current = now;
    try {
      const res = await careerOsApi.catchUpSchedules();
      if (res.executed.length > 0) {
        callbackRef.current?.();
        void refreshAll().catch(() => undefined);
      }
    } catch {
      // Best-effort catch-up; explicit manual runs still surface errors.
    }
  }, [enabled]);
  useEffect(() => {
    if (!enabled) return;
    void run();
    const onVisible = () => { if (document.visibilityState === "visible") void run(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [enabled, run]);
}

const SCHEDULE_PRESETS = [
  { label: "每日 09:00 求职简报", instruction: "每天早上 9 点给我做今日求职简报" },
  { label: "工作日 09:30 今日聚焦 2 岗", instruction: "工作日 9:30 初筛并聚焦今天最值得投的 2 个岗位" },
  { label: "每周五 20:00 漏斗与能力复盘", instruction: "每周五晚上 8 点做本周投递漏斗与能力差距复盘" },
];

const ACTION_LABEL: Record<CareerScheduleView["spec"]["action_kind"], string> = {
  daily_briefing: "求职简报",
  triage_focus: "零 Token 岗位聚焦",
  interview_countdown: "笔面试倒计时",
  weekly_review: "周期复盘",
  custom_prompt: "自定义指令",
};

const WEEKDAY_CN = ["", "周一", "周二", "周三", "周四", "周五", "周六", "周日"];

export function formatCadence(spec: CareerScheduleView["spec"]): string {
  if (spec.cadence === "interval_hours") return `每 ${spec.interval_hours ?? 6} 小时`;
  if (spec.cadence === "weekdays") return `工作日 ${spec.time_of_day}`;
  if (spec.cadence === "weekly") {
    const day = WEEKDAY_CN[spec.day_of_week ?? 5] || "周五";
    return `每${day} ${spec.time_of_day}`;
  }
  return `每天 ${spec.time_of_day}`;
}

/**
 * Hark Pro++ 自然语言定时任务面板（Schedules）：
 * 用一句话创建每日简报、零 Token 岗位聚焦、笔面试倒计时或每周投递复盘；
 * 所有定时任务存于本地 Career Vault（doc/note），随时开关、立即试跑或删除（可撤销）。
 */
export function SchedulesPanel() {
  const { data, mutate } = useSWR("career-os-schedules", () => careerOsApi.schedules(), { revalidateOnFocus: false });
  const schedules = data?.schedules ?? [];
  const browserOnly = browserOnlyScheduleMode();
  useScheduleCatchUp(browserOnly, () => { void mutate(); });

  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState(false);
  const [runningId, setRunningId] = useState<number | null>(null);
  const [statusMsg, setStatusMsg] = useState("");
  const [error, setError] = useState("");

  const createFromInstruction = async (raw: string) => {
    const text = raw.trim();
    if (!text) return;
    setBusy(true);
    setError("");
    setStatusMsg("");
    try {
      const res = await careerOsApi.createSchedule({ instruction: text });
      setInstruction("");
      setStatusMsg(`已创建定时任务「${res.schedule.title}」，下次计划：${res.schedule.spec.next_run_at.replace("T", " ")}。`);
      await mutate();
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建定时任务失败");
    } finally {
      setBusy(false);
    }
  };

  const handleToggle = async (item: CareerScheduleView, nextEnabled: boolean) => {
    setBusy(true);
    setError("");
    setStatusMsg("");
    try {
      await careerOsApi.toggleSchedule(item.id, nextEnabled);
      setStatusMsg(`已${nextEnabled ? "启用" : "暂停"}「${item.title}」。`);
      await mutate();
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新定时任务状态失败");
    } finally {
      setBusy(false);
    }
  };

  const handleRunNow = async (item: CareerScheduleView) => {
    setRunningId(item.id);
    setError("");
    setStatusMsg("");
    try {
      const res = await careerOsApi.runSchedule(item.id);
      setStatusMsg(`已执行「${item.title}」：${res.summary}`);
      await mutate();
    } catch (err) {
      setError(err instanceof Error ? err.message : "立即运行失败");
    } finally {
      setRunningId(null);
    }
  };

  const handleDelete = async (item: CareerScheduleView) => {
    setBusy(true);
    setError("");
    setStatusMsg("");
    try {
      await careerOsApi.deleteSchedule(item.id);
      setStatusMsg(`已删除「${item.title}」（可在最近改动中撤销）。`);
      await mutate();
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除定时任务失败");
    } finally {
      setBusy(false);
    }
  };

  const activeCount = schedules.filter((item) => item.spec.enabled).length;

  return (
    <SettingsGroup
      label="周期定时任务（Schedules）"
      testId="schedules-panel"
      note={browserOnly
        ? "网页版：打开页面时自动补跑过期的 0-LLM 定时任务（切回页面也会补跑，每 60 秒最多一次）；需要模型的自定义任务请手动运行或连接伴侣。所有任务保存在本地 Career Vault，不会自动向外发邮件或提交网申。"
        : "像 Hark Pro 一样用自然语言设置周期求职巡检，所有任务保存在本地 Career Vault，伴侣后台会按时执行，不会自动向外发邮件或提交网申。"}
    >
      <div className="space-y-3 p-3">
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void createFromInstruction(instruction);
          }}
        >
          <div className="min-w-0 flex-1">
            <Input
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              placeholder="用一句话设定时任务，例：工作日 9:30 初筛并聚焦今天最值得投的 2 个岗位…"
              aria-label="用自然语言新建周期定时任务"
            />
          </div>
          <Button type="submit" variant="primary" size="sm" disabled={busy || !instruction.trim()}>
            <Plus size={13} aria-hidden />
            新建定时任务
          </Button>
        </form>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Pill tone="purple">已启用 {activeCount} 项</Pill>
            <Pill tone="gray">共 {schedules.length} 项</Pill>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {SCHEDULE_PRESETS.map((preset) => (
              <Button
                key={preset.label}
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => void createFromInstruction(preset.instruction)}
              >
                <CalendarClock size={12} aria-hidden />
                {preset.label}
              </Button>
            ))}
          </div>
        </div>

        {statusMsg && <p role="status" className="text-xs text-[var(--ou-tone-green-text)]">{statusMsg}</p>}
        {error && <p role="alert" className="text-xs text-[var(--ou-tone-red-text)]">{error}</p>}

        {schedules.length === 0 ? (
          <p className="text-xs leading-relaxed text-[var(--ou-text-secondary)]">
            还没有周期定时任务。点击上方快捷预设，或直接输入一句自然语言（如「每天早上 9 点给我做今日求职简报」）即可启用。
          </p>
        ) : (
          <ul className="space-y-2">
            {schedules.map((item) => {
              const isRunning = runningId === item.id;
              return (
                <li key={item.id} className="ou-sheet flex flex-col gap-2 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-semibold text-[var(--ou-text-primary)]">{item.title}</span>
                      <Pill tone={item.spec.enabled ? "green" : "gray"}>
                        {item.spec.enabled ? formatCadence(item.spec) : "已暂停"}
                      </Pill>
                      <Pill tone="purple">{ACTION_LABEL[item.spec.action_kind]}</Pill>
                      {item.spec.run_count > 0 && <Pill tone="gray">已运行 {item.spec.run_count} 次</Pill>}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Switch
                        checked={item.spec.enabled}
                        disabled={busy || isRunning}
                        aria-label={`切换定时任务「${item.title}」开关`}
                        onCheckedChange={(next) => void handleToggle(item, next)}
                      />
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy || isRunning}
                        onClick={() => void handleRunNow(item)}
                      >
                        <Play size={12} aria-hidden />
                        {isRunning ? "运行中…" : "立即运行"}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy || isRunning}
                        aria-label={`删除定时任务「${item.title}」`}
                        onClick={() => void handleDelete(item)}
                      >
                        <Trash2 size={12} aria-hidden />
                        删除
                      </Button>
                    </div>
                  </div>
                  <p className="text-xs text-[var(--ou-text-secondary)]">
                    指令：{item.spec.instruction} · 下次执行：{item.spec.next_run_at.replace("T", " ")}
                  </p>
                  {item.spec.last_run_at && (
                    <p className="text-xs text-[var(--ou-text-tertiary)]" data-testid={`schedule-last-run-${item.id}`}>
                      上次运行：{item.spec.last_run_at.replace("T", " ")}
                      {item.spec.last_run_status === "failed"
                        ? ` · 失败${item.spec.last_run_error ? `：${item.spec.last_run_error}` : ""}`
                        : item.spec.last_run_status === "ok" ? " · 成功" : ""}
                      {item.spec.retry_after ? ` · 将于 ${item.spec.retry_after.replace("T", " ")} 后重试` : ""}
                    </p>
                  )}
                  {item.spec.last_summary && (
                    <p className="text-xs leading-relaxed text-[var(--ou-text-tertiary)]">
                      最近一次结果：{item.spec.last_summary}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </SettingsGroup>
  );
}
