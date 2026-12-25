// Multi-source acquisition service. Pure core: adapters are injected, state is
// persisted through AcquisitionStateStore, and every write goes through
// records(type='job'). One source's failure never aborts the others.

import {
  type CoreContext,
  type CoreStore,
  type Json,
  type StoredRecord,
} from "../../types";
import { newBatchId } from "../../job-identity";
import { jobConflicts, jobUrlKey, mergeSavedJob, saveRecordInTx } from "../../operations";
import type { BackgroundTask } from "../background-tasks";
import { safeRedact } from "../safe-redact";
import { batchTag, canonicalJobKey, isPlaceholderCompany, isPlaceholderTitle, normalizeCompanyName, normalizeJob } from "./normalizer";
import { AcquisitionResilienceGuard } from "./resilience";
import { sourceLabel } from "./registry";
import type { AcquisitionSourceRegistry } from "./registry";
import { timestampAfter } from "./state-store";
import { validateAcquisitionInput } from "./validation";
import type {
  AcquisitionInput,
  AcquisitionRunContext,
  AcquisitionSourceId,
  AcquisitionStateStore,
  ActionRequired,
  AdapterFetchResult,
  BoardTrafficStore,
  JobAcquisitionResult,
  JobSourceAdapter,
  NormalizedJob,
  RawJob,
  SourceRunSummary,
  TenantHealthStore,
} from "./types";

export interface AcquisitionServiceOptions {
  store: CoreStore;
  registry: AcquisitionSourceRegistry;
  state: AcquisitionStateStore;
  /** Consent covers every login-gated source (the four board sites). */
  consent: () => boolean | Promise<boolean>;
  /** Per-source user/runtime switch; login sources default to off. */
  sourceEnabled: (id: AcquisitionSourceId) => boolean;
  now?: () => string;
  /** Per-source wall clock; a hung adapter must not block later sources. */
  sourceTimeoutMs?: number;
}

/** Minimum cleaned JD length for a job to be persisted without `list_summary_only`. */
export const MIN_FULL_JD_LENGTH = 15;
/** Minimum trimmed JD length before cross-company body fingerprints are compared. */
export const SPAM_JD_MIN_LENGTH = 80;

const JD_BOILERPLATE_LINE = /^(?:岗位职责|职位描述|工作职责|岗位要求|任职要求|任职资格|工作内容|职位要求)\s*[:：]?$/u;
const SPAM_TAG = "疑似模板JD";
const TEXT_ENCODER = new TextEncoder();

/** Trim and drop lines that are only boilerplate section labels. */
export function cleanJdForGate(rawJd: unknown): string {
  if (typeof rawJd !== "string") return "";
  return rawJd
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !JD_BOILERPLATE_LINE.test(line))
    .join("\n")
    .trim();
}

async function jdFingerprint(rawJd: unknown): Promise<string | null> {
  if (typeof rawJd !== "string") return null;
  const body = rawJd.trim();
  if (body.length < SPAM_JD_MIN_LENGTH) return null;
  const normalized = body.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  if (!normalized) return null;
  const digest = await globalThis.crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(normalized));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function spamCompanyKey(company: unknown): string {
  const normalized = normalizeCompanyName(company);
  if (normalized) return normalized;
  return String(company ?? "").trim().toLowerCase();
}

interface PersistStats {
  created: number;
  updated: number;
  skipped: number;
  skipped_missing_jd: number;
  skipped_closed: number;
  warnings: string[];
}

function toArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function uniqueActions(actions: ActionRequired[]): ActionRequired[] {
  const seen = new Set<string>();
  return actions.filter((action) => {
    const key = `${action.source}:${action.kind}:${action.locked_until ?? ""}:${action.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function warning(message: string): string {
  return safeRedact(message).slice(0, 400);
}

export class AcquisitionService {
  private readonly now: () => string;
  private readonly guard: AcquisitionResilienceGuard;
  private readonly sourceTimeoutMs: number;

  constructor(private readonly options: AcquisitionServiceOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.guard = new AcquisitionResilienceGuard(options.state, this.now);
    this.sourceTimeoutMs = Math.max(1_000, options.sourceTimeoutMs ?? 180_000);
  }

  async executeTask(task: BackgroundTask, ctx: CoreContext): Promise<JobAcquisitionResult> {
    const payload = task.payload && typeof task.payload === "object" && !Array.isArray(task.payload)
      ? task.payload as Json
      : {};
    const input = validateAcquisitionInput({
      source_ids: payload.source_ids ?? ["shixiseng"],
      query: payload.query ?? (Array.isArray(payload.keywords) ? payload.keywords.join("、") : ""),
      location: payload.location,
      max_results: payload.max_results,
      hire_type: payload.hire_type,
      include_login_sources: payload.include_login_sources,
      include_boss: payload.include_boss,
    });
    return this.executeInput(input, ctx, { taskId: task.id });
  }

  async executeInput(
    input: AcquisitionInput,
    ctx: CoreContext,
    options: { taskId?: string } = {},
  ): Promise<JobAcquisitionResult> {
    const tag = batchTag(options.taskId ?? "manual", ctx.today);
    const runCtx: AcquisitionRunContext = { actor: ctx.actor, now: ctx.now, today: ctx.today };
    const results: SourceRunSummary[] = [];

    for (const source of input.source_ids) {
      try {
        results.push(await this.runSource(source, input, runCtx, tag, ctx));
      } catch (cause) {
        const label = this.options.registry.definition(source)?.label ?? sourceLabel(source);
        const message = warning(cause instanceof Error ? cause.message : String(cause));
        results.push({
          source,
          label,
          status: "failed",
          total_fetched: 0,
          created_count: 0,
          updated_count: 0,
          skipped_count: 0,
          skipped_missing_jd: 0,
          skipped_closed: 0,
          warnings: [`${label}运行状态异常，已隔离：${message}`],
          error: message,
          actions_required: [],
        });
      }
    }

    const actions = uniqueActions(results.flatMap((result) => result.actions_required));
    const totalFetched = results.reduce((sum, result) => sum + result.total_fetched, 0);
    const warnings = [...new Set(results.flatMap((result) => result.warnings))]
      .filter((item) => !(totalFetched > 0 && item.startsWith("没有找到匹配岗位")));
    const failed = results.filter((result) => result.status === "failed");
    const waiting = results.some((result) => result.status === "waiting_user_action");
    const anyPartial = results.some((result) => result.status === "partial");
    const anyCompleted = results.some((result) => result.status === "completed");
    const outcome = waiting
      ? "waiting_user_action"
      : failed.length === results.length
        ? "failed"
        : failed.length > 0 || anyPartial
          ? "partial"
          : anyCompleted
            ? "completed"
            : "failed";

    return {
      outcome_status: outcome,
      total_fetched: results.reduce((sum, result) => sum + result.total_fetched, 0),
      created_count: results.reduce((sum, result) => sum + result.created_count, 0),
      updated_count: results.reduce((sum, result) => sum + result.updated_count, 0),
      skipped_count: results.reduce((sum, result) => sum + result.skipped_count, 0),
      skipped_missing_jd: results.reduce((sum, result) => sum + (result.skipped_missing_jd ?? 0), 0),
      skipped_closed: results.reduce((sum, result) => sum + (result.skipped_closed ?? 0), 0),
      batch_tag: tag,
      warnings,
      error: failed.map((result) => result.error).filter(Boolean).join("；").slice(0, 400),
      source_results: results,
      actions_required: actions,
    };
  }

  private async runSource(
    source: AcquisitionSourceId,
    input: AcquisitionInput,
    runCtx: AcquisitionRunContext,
    tag: string,
    writeCtx: CoreContext,
  ): Promise<SourceRunSummary> {
    const definition = this.options.registry.definition(source);
    const adapter = this.options.registry.get(source);
    const label = definition?.label ?? sourceLabel(source);
    const base = (): SourceRunSummary => ({
      source,
      label,
      status: "failed",
      total_fetched: 0,
      created_count: 0,
      updated_count: 0,
      skipped_count: 0,
      skipped_missing_jd: 0,
      skipped_closed: 0,
      warnings: [],
      error: "",
      actions_required: [],
    });

    if (!definition) {
      return { ...base(), error: `未知来源：${source}` };
    }

    if (!this.options.sourceEnabled(source)) {
      return {
        ...base(),
        status: "waiting_user_action",
        warnings: [`${label}当前未开启，没有发起任何请求。`],
        actions_required: [{
          source,
          kind: "source_enable_required",
          message: definition.requires_login
            ? `请先同意新版风险条款，并在 设置 → 岗位来源 中开启${label}采集。`
            : `请在 设置 → 岗位来源 中开启${label}采集。`,
        }],
      };
    }

    if (definition.requires_login) {
      let agreed = false;
      try {
        agreed = await this.options.consent();
      } catch {
        agreed = false;
      }
      if (!agreed) {
        return {
          ...base(),
          status: "waiting_user_action",
          warnings: [`${label}需要先同意登录态平台采集条款，没有发起任何请求。`],
          actions_required: [{
            source,
            kind: "consent_required",
            message: `采集${label}需要先到 设置 → 登录态采集 阅读风险说明并同意；登录源默认关闭。`,
          }],
        };
      }
    }

    if (!adapter) {
      return { ...base(), error: `${label}还没有接入采集适配器，已跳过。` };
    }

    const before = await this.guard.beforeRun(source, runCtx.now);
    if (!before.allowed) {
      if (before.action) {
        return {
          ...base(),
          status: "waiting_user_action",
          warnings: [before.reason],
          actions_required: [before.action],
        };
      }
      return {
        ...base(),
        warnings: [before.reason],
        error: before.reason,
      };
    }

    if (typeof adapter.ready === "function") {
      try {
        if (!(await this.withSourceTimeout(label, () => Promise.resolve(adapter.ready!())))) {
          return { ...base(), error: `${label}适配器当前不可用（未登录、缺少 CLI 或浏览器未就绪）。` };
        }
      } catch (cause) {
        return { ...base(), error: warning(cause instanceof Error ? cause.message : String(cause)) };
      }
    }

    let fetched: AdapterFetchResult;
    try {
      const knownKeys = new Set<string>();
      for (const job of await this.options.store.all("job")) {
        const urlKey = jobUrlKey(job.url);
        if (urlKey) knownKeys.add(urlKey);
        if (typeof job.source === "string" && job.source.length > 0
          && typeof job.source_job_id === "string" && job.source_job_id.length > 0) {
          knownKeys.add(`${job.source}:${job.source_job_id}`);
        }
        const rawId = job.source_job_id === undefined || job.source_job_id === null
          ? ""
          : String(job.source_job_id);
        if (rawId) knownKeys.add(rawId);
      }
      const deadlineAt = Date.now() + Math.max(0, this.sourceTimeoutMs - 30_000);
      const tenantHealth = this.tenantHealthStore();
      const boardTraffic = this.boardTrafficStore();
      const adapterCtx: AcquisitionRunContext = {
        ...runCtx,
        known_keys: knownKeys,
        deadline_at: deadlineAt,
        source_state: before.state ?? null,
        ...(tenantHealth ? { tenant_health: tenantHealth } : {}),
        ...(boardTraffic ? { board_traffic: boardTraffic } : {}),
      };
      fetched = await this.withSourceTimeout(label, (signal) => adapter.fetch({
        keywords: input.keywords,
        location: input.location,
        max_results: input.max_results,
        hire_type: input.hire_type,
        cursor: before.state?.cursor ?? null,
        signal,
      }, { ...adapterCtx, signal }));
    } catch (cause) {
      const message = warning(cause instanceof Error ? cause.message : String(cause));
      await this.guard.recordFailure(source, message, { now: runCtx.now });
      return { ...base(), error: message };
    }

    if (!fetched || !Array.isArray(fetched.items)) {
      const message = `${label}适配器返回了无效结果`;
      await this.guard.recordFailure(source, message, { now: runCtx.now });
      return { ...base(), error: message };
    }

    let actions = uniqueActions(toArray(fetched.action_required).map((action) => ({
      ...action,
      message: warning(action.message),
    })));
    const warnings = [...(fetched.warnings ?? [])].map(warning).filter(Boolean);
    const status = fetched.status;
    const cooldown = Math.max(0, ...actions.map((action) => action.cooldown_minutes ?? 0));
    const risky = actions.some((action) => action.kind === "verification_required" || action.kind === "risk_locked");

    if (status === "failed") {
      const message = warning(fetched.error || `${label}采集失败`);
      const state = await this.guard.recordFailure(source, message, {
        cooldownMinutes: risky && cooldown ? cooldown : undefined,
        now: runCtx.now,
      });
      actions = this.applyRiskLock(actions, state.risk_locked_until);
      return { ...base(), status, warnings, error: message, actions_required: actions };
    }

    let persisted: PersistStats;
    try {
      persisted = await this.persistItems(fetched.items, input, runCtx, tag, writeCtx);
    } catch (cause) {
      const message = warning(cause instanceof Error ? cause.message : String(cause));
      const state = await this.guard.recordFailure(source, message, {
        cooldownMinutes: risky && cooldown ? cooldown : undefined,
        now: runCtx.now,
      });
      actions = this.applyRiskLock(actions, state.risk_locked_until);
      return { ...base(), status: "failed", warnings, error: message, actions_required: actions };
    }

    if (risky) {
      const state = await this.guard.recordFailure(
        source,
        actions.map((action) => action.message).join("；") || fetched.error || "等待用户操作",
        { cooldownMinutes: cooldown || undefined, now: runCtx.now },
      );
      actions = this.applyRiskLock(actions, state.risk_locked_until);
    } else if (status === "completed" || status === "partial") {
      await this.guard.recordSuccess(source, runCtx.now);
    }
    await this.guard.saveCursor(source, fetched.cursor, runCtx.now);
    if (fetched.items.length === 0 && (status === "completed" || status === "partial")
      && !warnings.some((item) => item.includes("没有找到"))) {
      warnings.push("没有找到匹配岗位：可能是关键词/城市无结果，或平台暂时限制；可调整条件后重试。");
    }

    return {
      ...base(),
      status,
      total_fetched: fetched.items.length,
      created_count: persisted.created,
      updated_count: persisted.updated,
      skipped_count: persisted.skipped,
      skipped_missing_jd: persisted.skipped_missing_jd,
      skipped_closed: persisted.skipped_closed,
      warnings: [...warnings, ...persisted.warnings],
      error: fetched.error ? warning(fetched.error) : "",
      actions_required: actions,
      cursor: fetched.cursor ?? before.state?.cursor ?? null,
    };
  }

  private async persistItems(
    items: RawJob[],
    input: AcquisitionInput,
    runCtx: AcquisitionRunContext,
    tag: string,
    writeCtx: CoreContext,
  ): Promise<PersistStats> {
    const stats: PersistStats = {
      created: 0,
      updated: 0,
      skipped: 0,
      skipped_missing_jd: 0,
      skipped_closed: 0,
      warnings: [],
    };
    if (!items.length) return stats;

    return this.options.store.transaction(async () => {
      const existing = await this.options.store.all("job");
      const byUrl = new Map<string, StoredRecord>();
      const bySourceJob = new Map<string, StoredRecord>();
      const byCanonical = new Map<string, StoredRecord[]>();
      const spamIndex = new Map<string, Set<string>>();
      for (const job of existing) {
        const urlKey = jobUrlKey(job.url);
        if (urlKey) byUrl.set(urlKey, job);
        const sourceJobKey = this.sourceJobKey(job);
        if (sourceJobKey) bySourceJob.set(sourceJobKey, job);
        const canonical = typeof job.canonical_key === "string" ? job.canonical_key : "";
        if (canonical) {
          const list = byCanonical.get(canonical) ?? [];
          list.push(job);
          byCanonical.set(canonical, list);
        }
        const fingerprint = await jdFingerprint(job.jd);
        if (fingerprint) {
          const companies = spamIndex.get(fingerprint) ?? new Set<string>();
          companies.add(spamCompanyKey(job.company));
          spamIndex.set(fingerprint, companies);
        }
      }

      let spamClones = 0;
      for (const raw of items) {
        if (raw?.closed === true) {
          stats.skipped_closed += 1;
          continue;
        }
        const url = typeof raw?.url === "string" ? raw.url.trim() : "";
        if (!url) {
          stats.skipped += 1;
          continue;
        }
        const rawJd = typeof raw.jd === "string" ? raw.jd : "";
        const effectiveJd = cleanJdForGate(rawJd);
        if (effectiveJd.length < MIN_FULL_JD_LENGTH && raw?.list_summary_only !== true) {
          stats.skipped_missing_jd += 1;
          continue;
        }
        const data = normalizeJob({ ...raw, url }, {
          fallbackLocation: input.location,
          batchTag: tag,
          now: runCtx.now,
          sourceLabel: sourceLabel(raw.source),
        });
        const fingerprint = await jdFingerprint(rawJd);
        if (fingerprint) {
          const companyKey = spamCompanyKey(data.company);
          const priorCompanies = spamIndex.get(fingerprint);
          if (priorCompanies && [...priorCompanies].some((prior) => prior !== companyKey)) {
            if (!data.tags.includes(SPAM_TAG)) {
              data.tags = [...new Set([SPAM_TAG, ...data.tags])].slice(0, 12);
            }
            spamClones += 1;
          }
          if (priorCompanies) priorCompanies.add(companyKey);
          else spamIndex.set(fingerprint, new Set([companyKey]));
        }
        const urlKey = jobUrlKey(url);
        // A synthetic ID (derived from the URL) is not authoritative enough to
        // merge by itself; only explicit adapter IDs get that power.
        const explicitSourceJobId = typeof raw.source_job_id === "string" && raw.source_job_id.trim().length > 0;
        const sourceJobKey = explicitSourceJobId && data.source_job_id ? `${data.source}:${data.source_job_id}` : "";
        const urlMatch = urlKey ? byUrl.get(urlKey) : undefined;
        const manualRecord = Boolean(urlMatch) && (
          !urlMatch!.source || this.isHostLikeSource(urlMatch!.source)
        );
        const sourceIdsDiffer = Boolean(
          urlMatch
          && urlMatch.source_job_id
          && data.source_job_id
          && String(urlMatch.source_job_id) !== data.source_job_id,
        );
        const placeholderIdentity = Boolean(
          urlMatch
          && (isPlaceholderCompany(urlMatch.company) || isPlaceholderTitle(urlMatch.title)),
        );
        const urlSame = urlMatch
          && (urlMatch.source === data.source || manualRecord)
          && !sourceIdsDiffer
          && (placeholderIdentity || !jobConflicts(urlMatch, data));
        const same = (sourceJobKey && bySourceJob.get(sourceJobKey))
          || (urlSame ? urlMatch : undefined)
          || null;

        if (same) {
          const previousCanonical = typeof same.canonical_key === "string" ? same.canonical_key : "";
          const refresh = this.refreshJobData(same, data);
          const saved = Object.keys(refresh).length
            ? await saveRecordInTx(this.options.store, {
              type: "job",
              id: same.id,
              data: refresh,
            }, writeCtx)
            : { record: same, change_id: null };
          if (saved.change_id === null) {
            stats.skipped += 1;
          } else {
            stats.updated += 1;
          }
          let next = saved.record;
          if (urlKey) byUrl.set(urlKey, next);
          if (sourceJobKey) bySourceJob.set(sourceJobKey, next);
          const canonical = typeof next.canonical_key === "string" ? next.canonical_key : "";
          if (previousCanonical && previousCanonical !== canonical) {
            const old = (byCanonical.get(previousCanonical) ?? []).filter((job) => job.id !== next.id);
            if (old.length) byCanonical.set(previousCanonical, old);
            else byCanonical.delete(previousCanonical);
          }
          if (canonical) {
            const peers = (byCanonical.get(canonical) ?? [])
              .filter((job) => job.id !== next.id && job.source !== next.source);
            if (peers.length) {
              const selfLinks = [...new Set([
                ...(Array.isArray(next.also_seen_on) ? next.also_seen_on as number[] : []),
                ...peers.map((peer) => peer.id),
              ])];
              const linked = await saveRecordInTx(this.options.store, {
                type: "job",
                id: next.id,
                data: { also_seen_on: selfLinks },
              }, writeCtx);
              next = linked.record;
              for (const peer of peers) {
                const peerLinks = [...new Set([
                  ...(Array.isArray(peer.also_seen_on) ? peer.also_seen_on as number[] : []),
                  next.id,
                ])];
                const peerSaved = await saveRecordInTx(this.options.store, {
                  type: "job",
                  id: peer.id,
                  data: { also_seen_on: peerLinks },
                }, writeCtx);
                const peerCanonical = typeof peerSaved.record.canonical_key === "string" ? peerSaved.record.canonical_key : canonical;
                if (peerCanonical) {
                  const peerList = (byCanonical.get(peerCanonical) ?? [])
                    .map((job) => job.id === peer.id ? peerSaved.record : job);
                  byCanonical.set(peerCanonical, peerList);
                }
              }
            }
            const list = (byCanonical.get(canonical) ?? []).filter((job) => job.id !== next.id);
            list.push(next);
            byCanonical.set(canonical, list);
          }
          continue;
        }

        const canonical = data.canonical_key;
        const crossMatches = canonical
          ? (byCanonical.get(canonical) ?? []).filter((job) => job.source !== data.source)
          : [];
        const alsoSeenOn = [...new Set(crossMatches.map((job) => job.id))];
        // 新建岗位和它改写的对端 also_seen_on 是一次动作：同一批次，撤销新建时对端链接一起撤（W2-2）。
        const itemCtx = writeCtx.op || !crossMatches.length ? writeCtx : { ...writeCtx, op: newBatchId("acquire") };
        const created = await saveRecordInTx(this.options.store, {
          type: "job",
          data: { ...data, ...(alsoSeenOn.length ? { also_seen_on: alsoSeenOn } : {}) } as Json,
        }, itemCtx, { skipUrlDedup: true });
        if (created.existed) {
          // A concurrent writer already stored this row; treat it as a refresh, never self-link.
          stats.updated += 1;
          const next = created.record;
          if (urlKey) byUrl.set(urlKey, next);
          if (sourceJobKey) bySourceJob.set(sourceJobKey, next);
          continue;
        }
        stats.created += 1;

        if (urlKey) byUrl.set(urlKey, created.record);
        if (sourceJobKey) bySourceJob.set(sourceJobKey, created.record);
        if (canonical) {
          const list = byCanonical.get(canonical) ?? [];
          list.push(created.record);
          byCanonical.set(canonical, list);
        }

        for (const match of crossMatches) {
          const linked = await saveRecordInTx(this.options.store, {
            type: "job",
            id: match.id,
            data: { also_seen_on: [...new Set([...(Array.isArray(match.also_seen_on) ? match.also_seen_on as number[] : []), created.record.id])] },
          }, itemCtx);
          const list = byCanonical.get(canonical) ?? [];
          byCanonical.set(canonical, list.map((job) => job.id === linked.record.id ? linked.record : job));
        }
      }

      if (stats.skipped > 0) {
        stats.warnings.push(`有 ${stats.skipped} 条岗位缺少链接或与已有记录完全相同，已跳过。`);
      }
      if (stats.skipped_missing_jd > 0) {
        stats.warnings.push(`有 ${stats.skipped_missing_jd} 条岗位正文缺失或过短（<${MIN_FULL_JD_LENGTH} 字），已跳过未入库。`);
      }
      if (stats.skipped_closed > 0) {
        stats.warnings.push(`已跳过 ${stats.skipped_closed} 条已关闭岗位。`);
      }
      if (spamClones > 0) {
        stats.warnings.push(`发现 ${spamClones} 条跨公司相同正文（正文指纹一致）的疑似模板/刷屏岗位，已标记「${SPAM_TAG}」。`);
      }
      return stats;
    });
  }

  private tenantHealthStore(): TenantHealthStore | undefined {
    const store = this.options.state;
    if (typeof store.getTenantHealth !== "function" || typeof store.putTenantHealth !== "function") {
      return undefined;
    }
    return {
      get: (key) => store.getTenantHealth!(key),
      put: (health) => store.putTenantHealth!(health),
    };
  }

  private boardTrafficStore(): BoardTrafficStore | undefined {
    const store = this.options.state;
    if (typeof store.getBoardTraffic !== "function" || typeof store.putBoardTraffic !== "function") {
      return undefined;
    }
    return {
      get: (source) => store.getBoardTraffic!(source),
      put: (record) => store.putBoardTraffic!(record),
    };
  }

  private applyRiskLock(actions: ActionRequired[], lockedUntil: string | null): ActionRequired[] {
    if (!lockedUntil) return actions;
    return actions.map((action) => action.locked_until || !action.cooldown_minutes
      ? action
      : { ...action, locked_until: lockedUntil });
  }

  private async withSourceTimeout<T>(label: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        run(controller.signal),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error(`${label}采集超过 ${Math.round(this.sourceTimeoutMs / 1000)} 秒，已跳过该来源`));
          }, this.sourceTimeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private isHostLikeSource(value: unknown): boolean {
    return typeof value === "string" && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(value);
  }

  /** Same-source refresh: never roll back status, never replace user content with fallbacks. */
  private refreshJobData(existing: StoredRecord, incoming: NormalizedJob): Json {
    const mutedTags = new Set(
      Array.isArray(existing.tags_muted)
        ? existing.tags_muted.filter((tag): tag is string => typeof tag === "string")
        : [],
    );
    const existingTags = Array.isArray(existing.tags)
      ? existing.tags.filter((tag): tag is string => typeof tag === "string"
        && tag.length >= 1 && tag.length <= 20 && tag.trim() === tag && !mutedTags.has(tag))
      : [];
    const incomingTags = incoming.tags.filter((tag) => !mutedTags.has(tag));
    const tags = [...new Set([...existingTags, ...incomingTags])].slice(0, 12);
    const merged = mergeSavedJob(existing, { ...incoming, tags });
    // Placeholders from an earlier failed detail fetch must not win over real data.
    for (const key of ["company", "title", "city"] as const) {
      const old = existing[key];
      const placeholder = key === "company"
        ? isPlaceholderCompany(old)
        : key === "title"
          ? isPlaceholderTitle(old)
          : false;
      if ((typeof old !== "string" || !old || placeholder) && incoming[key]) {
        merged[key] = incoming[key];
      }
    }
    if (!existing.source || this.isHostLikeSource(existing.source)) {
      merged.source = incoming.source;
    }
    const identity = {
      title: typeof merged.title === "string" ? merged.title : existing.title,
      company: typeof merged.company === "string" ? merged.company : existing.company,
      location: typeof merged.city === "string" ? merged.city : existing.city,
    };
    const canonical = canonicalJobKey(identity);
    if (canonical !== (typeof existing.canonical_key === "string" ? existing.canonical_key : "")) {
      merged.canonical_key = canonical;
    }
    if (timestampAfter(incoming.last_seen_at, typeof existing.last_seen_at === "string" ? existing.last_seen_at : "")) {
      merged.last_seen_at = incoming.last_seen_at;
    }
    return merged;
  }

  private sourceJobKey(job: StoredRecord): string {
    const source = typeof job.source === "string" ? job.source : "";
    const sourceJobId = typeof job.source_job_id === "string" ? job.source_job_id.trim() : "";
    return source && sourceJobId ? `${source}:${sourceJobId}` : "";
  }
}

/** Convenience: a v1 fetcher as a single-source adapter (legacy callers). */
export function legacyFetcherAdapter(
  fetcher: { fetch(input: { keywords: string[]; location: string; max_results: number }): Promise<RawJob[]> },
  id: AcquisitionSourceId = "shixiseng",
): JobSourceAdapter {
  return {
    id,
    label: sourceLabel(id),
    capabilities: {
      hires: ["any"],
      coverage: "national",
      supports_keywords: true,
      supports_pagination: false,
      max_pages: 1,
      requests_per_minute: 10,
    },
    async fetch(input) {
      return { items: await fetcher.fetch(input), status: "completed" };
    },
  };
}
