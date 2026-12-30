// Evaluate jobs one by one with progress events: start → job_start / job … → done.
// Port of Python app/core/tools.py evaluate_stream / evaluate_jobs / _targets.
// Each job's evaluation doc + job score are written in one transaction.

import type { LlmClient } from "../llm";
import { label, plain, stable, withoutMeta } from "../labels";
import { saveRecord, saveRecordInTx, undoChange } from "../operations";
import type { CoreContext, CoreStore, StoredRecord } from "../types";
import { CoreError } from "../types";
import { describeUngrounded, ungroundedClaims } from "./fact-guard";
import { candidateText, evaluateJob, yearsGate, type JobEvaluation } from "./job-eval";
import { truthy } from "./py";
import { jobTarget, listUserSkills, selectSkills, skillUsage, type SelectedSkill, type SkillOverride, type SkillUsage } from "../agent/user-skills";

export type EvaluateItem = { id: number; label: string; score: number; reasons: string[]; greeting: string; doc_id: number; checks?: string[]; skills_used?: SkillUsage[] };

export type EvaluateEvent =
  | { type: "start"; total: number }
  | { type: "job_start"; id: number; label: string; index: number; total: number }
  | ({ type: "job"; index: number; total: number } & EvaluateItem)
  | { type: "done"; count: number; change_ids: number[]; items: EvaluateItem[]; failed: string[]; remaining: number };

export type EvaluateOptions = {
  ids?: unknown;
  redo?: boolean;
  /** Max jobs this call; undefined = all (the web stream). */
  limit?: number;
  signal?: AbortSignal;
  /**
   * Optional pre-step: split job.posting for jobs that have none (Python enrich_jobs,
   * owned by job intake). Best effort: failures are ignored. Returns change ids.
   */
  enrich?: (ids: number[], signal?: AbortSignal) => Promise<Array<number | null>>;
  /** Fresh context per write (a stream can run for minutes). */
  context: () => CoreContext;
  /** Jobs evaluated at the same time within one call (default EVALUATE_CONCURRENCY). */
  concurrency?: number;
  /** 本次运行的定制技能：null = 每个岗位按公司 / 岗位自动选；[] = 不用；[名字或 id] = 只用这几份。 */
  skills?: SkillOverride;
};

/** Model calls in flight per evaluate call: enough to overlap latency, small enough for free-tier rate limits. */
export const EVALUATE_CONCURRENCY = 2;

type Outcome = { result: JobEvaluation; checks: string[]; docId: number; changeIds: number[]; skills: SelectedSkill[] } | null;

/**
 * Evaluations in flight, per store, keyed by job + the inputs it reads (job version, candidate text).
 * Two tasks that both see「这个岗位还没评估」share one model call and one write instead of running twice.
 */
const inflight = new WeakMap<CoreStore, Map<string, Promise<Outcome>>>();

function inputKey(job: StoredRecord, profileText: string, skills: readonly SelectedSkill[] = []): string {
  let hash = 0;
  for (let index = 0; index < profileText.length; index += 1) hash = (hash * 31 + profileText.charCodeAt(index)) | 0;
  const skillKey = skills.map(({ skill }) => `${skill.id}@${skill.version}`).join(",");
  return `${job.id}:${String(job.updated_at ?? "")}:${profileText.length}:${hash}${skillKey ? `:${skillKey}` : ""}`;
}

export const NO_MODEL_MESSAGE = "没配模型，没法自动评估。去「设置 › 模型服务」填好模型，或在「设置 › 我的 Agent」接上你自己的 Agent 再评估";

const hasJd = (job: StoredRecord): boolean => String(job.jd ?? "").trim() !== "";

/** Pick the jobs to evaluate and validate them up front (ids exist, JD present). */
export async function evaluationTargets(store: CoreStore, ids: unknown, redo: boolean): Promise<StoredRecord[]> {
  if (Array.isArray(ids) && ids.length) {
    const jobs: StoredRecord[] = [];
    for (const raw of ids) {
      const id = typeof raw === "number" ? Math.trunc(raw) : typeof raw === "string" && /^\s*[+-]?\d+\s*$/.test(raw) ? Number(raw) : Number.NaN;
      if (!Number.isInteger(id)) throw new CoreError("ids 要是岗位 id 的数组");
      const job = await store.get("job", id);
      if (!job) throw new CoreError(`岗位 #${id} 不存在`, "not_found");
      if (!hasJd(job)) throw new CoreError(`「${label(job)}」还没有 JD，先贴 JD 再评估`);
      jobs.push(job);
    }
    return jobs;
  }
  if (ids !== undefined && ids !== null && !Array.isArray(ids)) throw new CoreError("ids 要是岗位 id 的数组");
  return (await store.all("job")).filter((job) =>
    job.status !== "rejected" && job.status !== "closed" && hasJd(job) && (redo || job.score === undefined || job.score === null));
}

export type PreparedEvaluation = { jobs: StoredRecord[]; remaining: number };

/**
 * Everything that can fail before the first event: model configured, targets valid.
 * Transports call this first so a bad request is a plain 4xx instead of a broken stream.
 */
export async function prepareEvaluation(store: CoreStore, llm: LlmClient | null | undefined, options: Pick<EvaluateOptions, "ids" | "redo" | "limit">): Promise<PreparedEvaluation> {
  if (!llm) throw new CoreError(NO_MODEL_MESSAGE);
  const eligible = await evaluationTargets(store, options.ids, Boolean(options.redo));
  const limit = options.limit;
  return {
    remaining: limit ? Math.max(0, eligible.length - limit) : 0,
    jobs: limit ? eligible.slice(0, limit) : eligible,
  };
}

async function existingEvaluationDoc(store: CoreStore, jobId: number): Promise<StoredRecord | undefined> {
  return (await store.all("doc", jobId)).find((doc) => doc.kind === "evaluation");
}

/**
 * Write the evaluation doc and the job's score, skipping any record whose stored content is already exactly this.
 * Handoff reruns (CLI without a model: answered prompts replay each round) evaluate the same jobs again with the
 * same answers; without this every round re-wrote every answered job (9 jobs / 5 rounds → 58 changes, not 18).
 */
async function persist(store: CoreStore, job: StoredRecord, result: JobEvaluation, ctx: CoreContext, skills: readonly SelectedSkill[] = []): Promise<{ docId: number; changeIds: number[] }> {
  return store.transaction(async () => {
    const old = await existingEvaluationDoc(store, job.id);
    const title = `岗位评估 · ${label(job)}`;
    const used = skills.length ? skillUsage(skills) : null;
    const sameDoc = old !== undefined && old.body === result.markdown && old.title === title && stable(old.skills_used ?? null) === stable(used);
    const doc = sameDoc
      ? { record: old, change_id: null }
      : await saveRecordInTx(store, {
        type: "doc",
        id: old?.id,
        data: { kind: "evaluation", job_id: job.id, title, body: result.markdown, ...(used || old?.skills_used ? { skills_used: used } : {}) },
      }, ctx);
    const current = (await store.get("job", job.id)) ?? job;
    const scoreData = { score: result.score, reasons: result.reasons, ...(result.greeting ? { greeting: result.greeting } : {}) };
    const sameScore = Object.entries(scoreData).every(([key, value]) => stable(current[key]) === stable(value));
    const scored = sameScore ? { change_id: null } : await saveRecordInTx(store, { type: "job", id: job.id, data: scoreData }, ctx);
    return { docId: doc.record.id, changeIds: [doc.change_id, scored.change_id].filter((id): id is number => id !== null && id !== undefined) };
  });
}

/**
 * The greeting goes out to HR in the candidate's name, so it may only say what the candidate's profile says.
 * A greeting with an unsupported number or an upgraded ownership word is not written; the report says why.
 */
export function guardGreeting(result: JobEvaluation, profileText: string): JobEvaluation {
  return guardEvaluation(result, profileText, "").result;
}

/** A line of the report that speaks for the candidate: tagged as a judgment drawn from the profile. */
const PROFILE_CLAIM_LINE = /\[inference S2\]\s*$/;

/**
 * Everything the evaluation says about the candidate goes through the fact guard (cold BYOA run 2026-12-05:
 * reasons like 「带领 5 名成员团队」 were written to the job card unchecked).
 * - greeting: profile evidence only; blocked whole.
 * - reasons: profile + JD (a reason may quote the JD's 「3 年」); an unsupported reason is replaced, not kept.
 * - report: lines tagged [inference S2] are checked against profile + JD; flagged lines are listed on top, not rewritten.
 * Returns the guarded result plus one line per check for the caller (the CLI Agent sees why, not just an empty field).
 */
export function guardEvaluation(result: JobEvaluation, profileText: string, jobText: string): { result: JobEvaluation; checks: string[] } {
  const checks: string[] = [];
  const notes: string[] = [];
  let greeting = result.greeting;
  if (greeting) {
    const why = describeUngrounded(ungroundedClaims(greeting, profileText));
    if (why) {
      greeting = "";
      notes.push(`> 打招呼语没写入：${why}。补进档案后重新评估，或自己改写。`);
      checks.push(`打招呼语没写入：${why}`);
    }
  }
  const evidence = `${profileText}\n${jobText}`;
  const reasons = result.reasons.map((reason, index) => {
    const why = describeUngrounded(ungroundedClaims(reason, evidence));
    if (!why) return reason;
    checks.push(`第 ${index + 1} 条理由没写入（${why}）：${reason}`);
    return "（这条理由含档案里没有的说法，已拦下）";
  });
  const flaggedLines: string[] = [];
  for (const line of result.markdown.split("\n")) {
    if (!PROFILE_CLAIM_LINE.test(line)) continue;
    const why = describeUngrounded(ungroundedClaims(line.replace(PROFILE_CLAIM_LINE, ""), evidence));
    if (why) flaggedLines.push(`${line.replace(/^[-\s]+/, "").replace(PROFILE_CLAIM_LINE, "").trim()}（${why}）`);
  }
  if (flaggedLines.length) {
    notes.push(`> 报告里这些判断在档案里没有出处，请核对：\n${flaggedLines.map((line) => `> - ${line}`).join("\n")}`);
    checks.push(...flaggedLines.map((line) => `报告里没有出处的判断：${line}`));
  }
  if (!checks.length) return { result, checks };
  return {
    result: { ...result, greeting, reasons, markdown: `${notes.join("\n\n")}\n\n${result.markdown}` },
    checks,
  };
}

/** Run a prepared evaluation. Throws CoreError when no job got a usable evaluation (nothing written). */
export async function* runEvaluation(
  store: CoreStore,
  llm: LlmClient,
  prepared: PreparedEvaluation,
  options: Pick<EvaluateOptions, "signal" | "enrich" | "context" | "concurrency" | "skills">,
): AsyncGenerator<EvaluateEvent> {
  let jobs = prepared.jobs;
  const { remaining } = prepared;
  if (!jobs.length) {
    yield { type: "done", count: 0, change_ids: [], items: [], failed: [], remaining };
    return;
  }
  const memories = await store.all("memory");
  const profileText = candidateText(await store.first("profile"), memories);
  const override = options.skills ?? null;
  const allSkills = override && !override.length ? [] : await listUserSkills(store);
  const skillsFor = (job: StoredRecord): SelectedSkill[] => selectSkills(allSkills, "evaluate_jobs", jobTarget(job), override);
  if (override?.length) skillsFor(jobs[0]); // 手动指定的技能用不了（停用、没挂这一步）就在开始前报错
  const total = jobs.length;
  const changeIds: number[] = [];
  const items: EvaluateItem[] = [];
  const failed: string[] = [];
  yield { type: "start", total };

  const bare = jobs.filter((job) => !truthy(job.posting)).map((job) => job.id);
  const enrichSnapshots = new Map<number, StoredRecord>();
  if (bare.length && options.enrich) {
    for (const id of bare) {
      const original = await store.get("job", id);
      if (original) enrichSnapshots.set(id, structuredClone(original));
    }
    try {
      changeIds.push(...(await options.enrich(bare, options.signal)).filter((id): id is number => typeof id === "number" && id > 0));
      jobs = await Promise.all(jobs.map(async (job) => (await store.get("job", job.id)) ?? job));
    } catch (error) {
      if (options.signal?.aborted) throw error;
      // Splitting the posting is best effort; evaluation runs anyway.
    }
  }

  let running = inflight.get(store);
  if (!running) inflight.set(store, (running = new Map()));
  const shared = running;
  // Owner: the first caller for this job + inputs runs the model and writes; later callers join its promise.
  const evaluateOrJoin = (job: StoredRecord): { outcome: Promise<Outcome>; owner: boolean } => {
    const skills = skillsFor(job);
    const key = inputKey(job, profileText, skills);
    const existing = shared.get(key);
    if (existing) return { outcome: existing, owner: false };
    const outcome = (async (): Promise<Outcome> => {
      const raw = await evaluateJob(llm, profileText, job, options.signal, yearsGate(job, memories, options.context().today), skills);
      if (!raw) return null;
      const jobText = [job.jd, job.notes].filter(truthy).map(String).join("\n");
      const { result, checks } = guardEvaluation(raw, profileText, jobText);
      const { docId, changeIds: written } = await persist(store, job, result, options.context(), skills);
      return { result, checks, docId, changeIds: written, skills };
    })().finally(() => shared.delete(key));
    shared.set(key, outcome);
    return { outcome, owner: true };
  };

  // Bounded concurrency, events in job order: start up to `width` jobs ahead, then await them one by one.
  const width = Math.max(1, Math.min(4, Math.trunc(options.concurrency ?? EVALUATE_CONCURRENCY)));
  const started: Array<{ outcome: Promise<Outcome>; owner: boolean } | undefined> = [];
  const launch = (index: number) => {
    if (index < jobs.length && !started[index] && !options.signal?.aborted) {
      started[index] = evaluateOrJoin(jobs[index]);
      started[index]!.outcome.catch(() => undefined); // awaited in order below
    }
  };
  for (let index = 0; index < Math.min(width, jobs.length); index += 1) launch(index);
  for (const [offset, job] of jobs.entries()) {
    const index = offset + 1;
    options.signal?.throwIfAborted();
    launch(offset);
    yield { type: "job_start", id: job.id, label: label(job), index, total };
    const { outcome, owner } = started[offset]!;
    const done = await outcome;
    launch(offset + width);
    if (!done) {
      failed.push(label(job));
      continue;
    }
    if (owner) changeIds.push(...done.changeIds);
    const item: EvaluateItem = {
      id: job.id, label: label(job), score: done.result.score, reasons: done.result.reasons, greeting: done.result.greeting || "", doc_id: done.docId,
      ...(done.checks.length ? { checks: done.checks } : {}),
      ...(done.skills.length ? { skills_used: skillUsage(done.skills) } : {}),
    };
    items.push(item);
    yield { type: "job", index, total, ...item };
  }
  if (!items.length) {
    // Only undo writes actually returned by this run. Never replay snapshots for untouched jobs.
    const reverted = new Set<number>();
    let conflict = false;
    for (const changeId of [...new Set(changeIds)].reverse()) {
      try {
        const row = await store.getChange(changeId);
        if (!row || row.type !== "job" || !enrichSnapshots.has(row.record_id) || !row.before) {
          conflict = true;
          continue;
        }
        // Rapid saves by the same actor can share a change id. Refuse to undo unrelated edits.
        const original = enrichSnapshots.get(row.record_id)!;
        const fields = new Set(["company", "title", "city", "posting", "tags", "auto_tags"]);
        if (!row.after || stable(row.before) !== stable(plain(original))
          || [...new Set([...Object.keys(row.before), ...Object.keys(row.after)])].some(
            key => !fields.has(key) && stable(row.before![key]) !== stable(row.after![key]),
          )) {
          conflict = true;
          continue;
        }
        await undoChange(store, { change_id: changeId, batch: false }, options.context());
        reverted.add(row.record_id);
      } catch {
        conflict = true;
      }
    }
    if (conflict) throw new CoreError(`模型没返回可用的评估，未能撤销全部前置补全，请检查最近改动：${failed.join("、")}`);
    // Restore the original timestamp only if undo left exactly the original fields in place.
    if (reverted.size) await store.transaction(async () => {
      for (const id of reverted) {
        const original = enrichSnapshots.get(id)!;
        const current = await store.get("job", id);
        if (!current || stable(plain(current)) !== stable(plain(original))) continue;
        await store.put("job", withoutMeta(current)!, {
          id, jobId: current.job_id ?? null, now: original.updated_at,
          createdAt: current.created_at, replace: true, restore: true,
        });
      }
    });
    throw new CoreError(`模型没返回可用的评估，岗位没动：${failed.join("、")}`);
  }
  items.sort((a, b) => b.score - a.score);
  yield { type: "done", count: items.length, change_ids: changeIds, items, failed, remaining };
}

/** prepareEvaluation + runEvaluation. */
export async function* evaluateStream(store: CoreStore, llm: LlmClient | null | undefined, options: EvaluateOptions): AsyncGenerator<EvaluateEvent> {
  const prepared = await prepareEvaluation(store, llm, options);
  yield* runEvaluation(store, llm!, prepared, options);
}

/**
 * Tool form (evaluate_jobs): at most `limit` jobs per call (default 3, 1–20);
 * call again while `remaining` > 0.
 */
export async function evaluateJobs(
  store: CoreStore,
  llm: LlmClient | null | undefined,
  args: Record<string, unknown>,
  options: Pick<EvaluateOptions, "signal" | "enrich" | "context" | "skills">,
): Promise<Omit<Extract<EvaluateEvent, { type: "done" }>, "type">> {
  const limit = args.limit === undefined || args.limit === null ? 3 : args.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 20) throw new CoreError("limit 要是 1–20 的整数");
  for await (const event of evaluateStream(store, llm, { ...options, ids: args.ids, redo: args.redo === true, limit })) {
    if (event.type === "done") {
      const { type: _type, ...rest } = event;
      return rest;
    }
  }
  throw new CoreError("评估没完成");
}
