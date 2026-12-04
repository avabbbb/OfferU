"use client";

// 右栏的两块独立区块：「这一周」（周历 + 接下来的事）与「本周进展」（本周新投递 / 笔面试 / Offer）。
// 都只读真实记录；没有右栏时可以整块不放。
import Link from "next/link";

import { useTool, type Event, type Job, type Overview } from "@/lib/core";

const WEEKDAY = ["日", "一", "二", "三", "四", "五", "六"] as const;
const KIND_TONE: Record<string, string> = { interview: "pink", test: "blue", deadline: "orange" };

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const parseDay = (value: string) => {
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date();
};

/** 本周一到周日（按 overview.today）。 */
export function weekRange(todayIso: string): string[] {
  const base = parseDay(todayIso);
  const monday = new Date(base);
  monday.setDate(base.getDate() - ((base.getDay() + 6) % 7));
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    return iso(d);
  });
}

function relDay(day: string, today: string): string {
  const diff = Math.round((parseDay(day).getTime() - parseDay(today).getTime()) / 86400000);
  if (diff === 0) return "今天";
  if (diff === 1) return "明天";
  if (diff === 2) return "后天";
  if (diff < 0) return `${-diff} 天前`;
  return `${diff} 天后`;
}

export function WeekAgenda({ overview }: { overview: Overview }) {
  const days = weekRange(overview.today);
  const upcoming = [...overview.todos.overdue, ...overview.todos.today, ...overview.todos.week].filter((ev) => ev.at && !ev.done);
  const kindsByDay = new Map<string, string[]>();
  for (const ev of upcoming) {
    const day = String(ev.at).slice(0, 10);
    kindsByDay.set(day, [...(kindsByDay.get(day) ?? []), String(ev.kind || "todo")].slice(0, 3));
  }
  return (
    <section className="ou-week" aria-labelledby="week-title" data-testid="week-agenda">
      <h2 id="week-title" className="ou-today-h2">这一周</h2>
      <div className="ou-week-days">
        {days.map((day) => {
          const d = parseDay(day);
          return (
            <div key={day} className="ou-week-day" data-today={day === overview.today || undefined} data-past={day < overview.today || undefined}>
              <span className="ou-week-w">{WEEKDAY[d.getDay()]}</span>
              <b className="ou-week-d">{d.getDate()}</b>
              <span className="ou-week-dots" aria-hidden>
                {(kindsByDay.get(day) ?? []).map((kind, i) => <i key={i} data-tone={KIND_TONE[kind] ?? "gray"} />)}
              </span>
            </div>
          );
        })}
      </div>
      {upcoming.length ? (
        <ul className="ou-agenda">
          {upcoming.slice(0, 5).map((ev) => {
            const day = String(ev.at).slice(0, 10);
            const d = parseDay(day);
            const time = String(ev.at).slice(11, 16);
            return (
              <li key={ev.id}>
                <span className="ou-agenda-date"><b>{d.getDate()}日</b><small>周{WEEKDAY[d.getDay()]}</small></span>
                <span className="ou-agenda-bar" data-tone={KIND_TONE[String(ev.kind)] ?? "gray"} aria-hidden />
                <span className="ou-agenda-body">
                  {ev.job_id ? <Link href={`/jobs/${ev.job_id}`} className="ou-agenda-title">{ev.title}</Link> : <span className="ou-agenda-title">{ev.title}</span>}
                  <small>{[time, relDay(day, overview.today), ev.notes].filter(Boolean).join(" · ")}</small>
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="ou-today-quiet">这周没有排上的笔试、面试或截止。</p>
      )}
    </section>
  );
}

export function WeekProgress({ today }: { today: string }) {
  const { data: jobs } = useTool<{ items: Job[] }>("list", { type: "job", full: true, limit: 500 });
  const { data: events } = useTool<{ items: Event[] }>("list", { type: "event", full: true, limit: 500 });
  if (!jobs || !events) return null;
  const days = new Set(weekRange(today));
  const inWeek = (value?: string) => Boolean(value) && days.has(String(value).slice(0, 10));
  const applied = jobs.items.filter((job) => inWeek(job.applied_at)).length;
  const rounds = events.items.filter((ev) => (ev.kind === "interview" || ev.kind === "test") && inWeek(ev.at)).length;
  const offers = jobs.items.filter((job) => job.status === "offer" && inWeek(job.updated_at)).length;
  return (
    <section className="ou-progress" aria-labelledby="progress-title" data-testid="week-progress">
      <h2 id="progress-title" className="ou-today-h2">本周进展</h2>
      <dl className="ou-progress-nums">
        <div><dt>新投递</dt><dd>{applied}</dd></div>
        <div><dt>笔试 / 面试</dt><dd>{rounds}</dd></div>
        <div><dt>Offer</dt><dd>{offers}</dd></div>
      </dl>
    </section>
  );
}
