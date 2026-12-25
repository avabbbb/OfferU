// Turn a declarative BoardSiteProfile into a JobSourceAdapter. The service
// already checks consent/enable; this adapter checks login cookies, captures
// the list XHR, applies risk codes/pacing and returns waiting_user_action.
//
// Traffic guard (clean-room implementation of the published board limits):
// - 120 page/detail operations per platform per day, <=16 operations per run
// - active-hours window (default 08:00–22:00)
// - temporary failure backoff ladder 15m -> 30m -> 120m
// - rate-limit / verification hits require an explicit user resume
// - multi-keyword round-robin, deadline-aware partial returns
// - Stage-2 detail enrichment only for verified boards (BOSS), with honest
//   salary_obfuscated = true when obfuscated glyphs (U+E000–U+F8FF) appear.

import {
  jobUrlKey,
  type AcquisitionRunContext,
  type AdapterFetchInput,
  type AdapterFetchResult,
  type ActionRequired,
  type JobSourceAdapter,
  type RawJob,
} from "@offeru/core";

import type { BoardBrowserSidecar, BoardPage, BoardResponse } from "./sidecar";
import {
  BOARD_ACTIVE_HOURS,
  BOARD_FAILURE_BACKOFF_MINUTES,
  BOARD_DAILY_OP_LIMIT,
  BOARD_PER_RUN_OP_LIMIT,
  type BoardSiteProfile,
  type BoardTrafficSpec,
} from "./types";

export const LOGIN_DAILY_OP_LIMIT = BOARD_DAILY_OP_LIMIT;
export const LOGIN_PER_RUN_OP_LIMIT = BOARD_PER_RUN_OP_LIMIT;
export const LOGIN_ACTIVE_HOURS = BOARD_ACTIVE_HOURS;
export const LOGIN_FAILURE_BACKOFF_MINUTES = BOARD_FAILURE_BACKOFF_MINUTES;

const PUA_GLYPHS = /[\uE000-\uF8FF]/u;

export function hasObfuscatedGlyphs(value: unknown): boolean {
  return typeof value === "string" && PUA_GLYPHS.test(value);
}

/** 0 prior failures -> 15m, 1 -> 30m, >=2 -> 120m (2h). */
export function loginFailureBackoffMinutes(priorFailures: number): number {
  if (!Number.isFinite(priorFailures) || priorFailures <= 0) return LOGIN_FAILURE_BACKOFF_MINUTES[0];
  if (priorFailures === 1) return LOGIN_FAILURE_BACKOFF_MINUTES[1];
  return LOGIN_FAILURE_BACKOFF_MINUTES[LOGIN_FAILURE_BACKOFF_MINUTES.length - 1];
}

function hourOf(now: string): number {
  const match = /T(\d{2}):/.exec(now);
  if (match) return Number(match[1]);
  const parsed = new Date(now);
  return Number.isNaN(parsed.getTime()) ? 0 : parsed.getHours();
}

function pad2(value: number): string {
  return String(Math.trunc(value)).padStart(2, "0");
}

export interface LoginStateBoardAdapterOptions {
  sidecar: BoardBrowserSidecar;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  pageTimeoutMs?: number;
  traffic?: BoardTrafficSpec;
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

interface TrafficPolicy {
  dailyLimit: number;
  perRunLimit: number;
  activeHours: [number, number];
}

interface CursorStart {
  page: number;
  keywordIndex: number;
}

interface DetailFetchResult {
  patch?: Partial<RawJob>;
  hasContent?: boolean;
  risk?: boolean;
  action?: ActionRequired;
}

export class LoginStateBoardAdapter implements JobSourceAdapter {
  readonly id;
  readonly label;
  readonly capabilities;

  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly pageTimeoutMs: number;

  constructor(
    private readonly profile: BoardSiteProfile,
    private readonly options: LoginStateBoardAdapterOptions,
  ) {
    this.id = profile.source_id;
    this.label = profile.label;
    this.capabilities = {
      hires: ["intern", "campus", "experienced", "any"] as const,
      coverage: "national" as const,
      supports_keywords: true,
      supports_pagination: true,
      max_pages: profile.max_pages,
      requests_per_minute: 2,
    };
    this.sleep = options.sleep ?? sleepDefault;
    this.random = options.random ?? Math.random;
    this.pageTimeoutMs = Math.max(5_000, options.pageTimeoutMs ?? 45_000);
  }

  ready(): boolean {
    return Boolean(this.profile);
  }

  async fetch(input: AdapterFetchInput, ctx: AcquisitionRunContext): Promise<AdapterFetchResult> {
    const source = this.profile.source_id;
    const label = this.profile.label;
    const policy = this.resolveTrafficPolicy();
    const store = ctx.board_traffic;

    let record: Awaited<ReturnType<NonNullable<typeof store>["get"]>> = null;
    if (store) {
      try {
        record = await store.get(source);
      } catch {
        record = null;
      }
    }

    // 1) Manual user resume after a rate-limit/verification hold: never auto-retry.
    if (record?.manual_resume_required === true) {
      const message = `${label}因触发限流/验证已暂停采集，请在 设置 → 岗位来源 点击「恢复采集」后继续。`;
      return {
        status: "waiting_user_action",
        items: [],
        action_required: [{ source, kind: "risk_locked", message }],
        warnings: [`${label}因触发限流/验证已暂停采集，需要手动恢复采集后才能继续。`],
      };
    }

    // 2) Daily platform-wide operation quota (page + detail operations).
    let dailyOps = record && record.daily_day === ctx.today ? Math.max(0, record.daily_ops || 0) : 0;
    if (dailyOps >= policy.dailyLimit) {
      return {
        status: "partial",
        items: [],
        warnings: [`今日采集配额已用完（${policy.dailyLimit}/天），请明天再试`],
      };
    }

    // 3) Active-hours window (default 08:00–22:00).
    const hour = hourOf(ctx.now);
    const [winStart, winEnd] = policy.activeHours;
    if (hour < winStart || hour >= winEnd) {
      return {
        status: "partial",
        items: [],
        warnings: [`当前不在采集时段（${pad2(winStart)}:00–${pad2(winEnd)}:00），未发起请求`],
      };
    }

    // 4) Deadline guard before opening a browser/page.
    if (ctx.deadline_at !== undefined && Date.now() >= ctx.deadline_at) {
      return {
        status: "partial",
        items: [],
        warnings: ["已接近本次采集时限（截止时间已到），未发起请求"],
        cursor: input.cursor ?? null,
      };
    }

    const warnings: string[] = [];
    const unknownCity = this.unknownCityWarning(input.location);
    if (unknownCity) warnings.push(unknownCity);

    const keywords = input.keywords.length ? input.keywords : [""];
    const pendingOnly = this.profile.verification_status === "pending_verification";

    let finalResult: AdapterFetchResult;
    try {
      finalResult = await this.options.sidecar.withPage(source, async (page) => {
        let runOps = 0;
        let navigations = 0;
        let detailNavigations = 0;

        const deadlineHit = (): boolean => ctx.deadline_at !== undefined && Date.now() >= ctx.deadline_at;

        const budgetBlocked = (): string | null => {
          if (runOps >= policy.perRunLimit) return `本次采集操作已达上限（${policy.perRunLimit} 次/轮），已停止`;
          if (dailyOps >= policy.dailyLimit) return `今日采集配额已用完（${policy.dailyLimit}/天），请明天再试`;
          if (deadlineHit()) return "已接近本次采集时限，提前返回已采集结果";
          return null;
        };

        const putTraffic = async (manualResumeRequired: boolean): Promise<void> => {
          if (!store) return;
          try {
            await store.put({
              source,
              daily_day: ctx.today,
              daily_ops: dailyOps,
              manual_resume_required: manualResumeRequired,
              updated_at: ctx.now,
            });
          } catch {
            // Traffic persistence is best-effort and must not discard fetched jobs.
          }
        };

        const prepareNavigation = async (kind: "list" | "detail" = "list"): Promise<string | null> => {
          const blocked = budgetBlocked();
          if (blocked) return blocked;
          // Pace everything after the first request; the first detail of a run may
          // follow its list immediately, later details and pages are paced.
          const firstDetail = kind === "detail" && detailNavigations === 0;
          if (navigations > 0 && !firstDetail) {
            await this.sleep(this.delay());
            const afterSleep = budgetBlocked();
            if (afterSleep) return afterSleep;
          }
          runOps += 1;
          dailyOps += 1;
          await putTraffic(false);
          navigations += 1;
          if (kind === "detail") detailNavigations += 1;
          return null;
        };

        const login = await this.loginState(page);
        if (login) return { ...login, warnings: [...warnings, ...(login.warnings ?? [])] };

        const riskResult = async (
          kind: "login_required" | "verification_required" | "risk_locked",
          items: RawJob[],
          cursor: string | null,
        ): Promise<AdapterFetchResult> => {
          if (kind === "verification_required" || kind === "risk_locked") await putTraffic(true);
          return {
            status: "waiting_user_action",
            items,
            action_required: [{
              source,
              kind,
              message: kind === "login_required"
                ? `${label}登录已失效，请重新登录后再继续。`
                : `${label}触发了验证/风控，已停止该来源。`,
              login_url: this.profile.login_url,
              ...(kind === "risk_locked"
                ? { cooldown_minutes: this.profile.pacing.risk_cooldown_minutes }
                : {}),
            }],
            warnings: [...warnings],
            cursor,
          };
        };

        const classifiedResult = async (
          classified: AdapterFetchResult | null,
          items: RawJob[],
          cursor: string | null,
        ): Promise<AdapterFetchResult | null> => {
          if (!classified) return null;
          const action = Array.isArray(classified.action_required) ? classified.action_required[0] : classified.action_required;
          if (action && (action.kind === "verification_required" || action.kind === "risk_locked")) {
            await putTraffic(true);
          }
          return {
            ...classified,
            items,
            warnings: [...warnings, ...(classified.warnings ?? [])],
            cursor: cursor ?? classified.cursor,
          };
        };

        // ── Stage 1: list pages, round-robin across ALL keywords ──
        const pools: RawJob[][] = keywords.map(() => []);
        const poolCap = Math.max(1, input.max_results);
        const seen = new Set<string>();
        let pooledCount = 0;
        const active = keywords.map(() => true);
        const start = this.decodeCursor(input);
        const listStartCursor = this.encodeCursor(input, start.page, start.keywordIndex);
        let pageNo = start.page;
        let keywordIndex = start.keywordIndex;
        let listStopped: { page: number; keywordIndex: number; reason: string } | null = null;
        let listCursor: string | null = null;

        // Fair round-robin selection across keyword pools so no keyword is starved.
        const selectCandidates = (): RawJob[] => {
          const selected: RawJob[] = [];
          const offsets = pools.map(() => 0);
          while (selected.length < input.max_results) {
            let progressed = false;
            for (let index = 0; index < pools.length && selected.length < input.max_results; index += 1) {
              const pool = pools[index];
              const offset = offsets[index];
              if (offset >= pool.length) continue;
              selected.push(pool[offset]);
              offsets[index] = offset + 1;
              progressed = true;
            }
            if (!progressed) break;
          }
          return selected;
        };

        const addCandidate = (item: RawJob, keywordSlot: number): boolean => {
          const pool = pools[keywordSlot];
          if (!pool || pool.length >= poolCap) return false;
          const key = item.source_job_id ? `${source}:${item.source_job_id}` : item.url;
          if (!key || seen.has(key)) return false;
          if (this.isKnown(item, ctx)) return false;
          if (!this.matches(item, input)) return false;
          seen.add(key);
          pool.push(pendingOnly ? { ...item, list_summary_only: true } : item);
          pooledCount += 1;
          return true;
        };

        listLoop: while (pageNo <= this.profile.max_pages) {
          if (!active.some(Boolean)) break;
          const fullCycle = keywordIndex === 0;
          for (let i = keywordIndex; i < keywords.length; i += 1) {
            if (!active[i]) continue;
            if (ctx.signal?.aborted) throw new Error("采集已取消");

            const blocked = await prepareNavigation();
            if (blocked) {
              listStopped = { page: pageNo, keywordIndex: i, reason: blocked };
              break listLoop;
            }
            const keyword = keywords[i];
            const url = this.profile.search_url({
              keyword,
              location: input.location,
              page: pageNo,
              hire_type: input.hire_type,
            });
            const responsePromise = page.waitForResponse(
              (response) => this.profile.list_url_pattern.test(response.url()),
              { timeout: this.pageTimeoutMs },
            ).catch(() => null);
            try {
              await page.goto(url, { waitUntil: "domcontentloaded", timeout: this.pageTimeoutMs });
            } catch {
              const collected = selectCandidates();
              const classified = await this.classifyPage(page);
              if (classified) {
                return (await classifiedResult(classified, collected, this.encodeCursor(input, pageNo, i)))!;
              }
              const prior = ctx.source_state?.consecutive_failures ?? 0;
              const minutes = loginFailureBackoffMinutes(prior);
              const message = `${label}页面打开失败，临时退避 ${minutes} 分钟`;
              return {
                status: "failed",
                error: message,
                items: collected,
                action_required: [{ source, kind: "risk_locked", message, cooldown_minutes: minutes }],
                warnings: [...warnings, message],
                cursor: this.encodeCursor(input, pageNo, i),
              };
            }

            const response = this.profile.list_mode === "xhr_json"
              ? await responsePromise
              : await Promise.race([responsePromise, page.waitForTimeout(2_000).then(() => null)]);

            if (!response) {
              const classified = await this.classifyPage(page);
              if (classified) {
                return (await classifiedResult(classified, selectCandidates(), this.encodeCursor(input, pageNo, i)))!;
              }
              if (this.profile.field_map.parse_html) {
                const html = await page.content().catch(() => "");
                try {
                  const parsed = this.profile.field_map.parse_html(html, { pageUrl: page.url(), keyword });
                  for (const item of parsed.items) {
                    addCandidate(item, i);
                  }
                  active[i] = parsed.has_more && parsed.items.length > 0;
                  if (parsed.items.length > 0) {
                    continue;
                  }
                } catch {
                  // Fall through to the partial warning below.
                }
              }
              return {
                status: "partial",
                items: selectCandidates(),
                warnings: [...warnings, "没有等到列表响应，可能被验证页拦截"],
                cursor: this.encodeCursor(input, pageNo, i),
              };
            }

            const risk = await this.risk(response, page);
            if (risk) {
              return await riskResult(risk, selectCandidates(), this.encodeCursor(input, pageNo, i));
            }

            let payload: unknown;
            try {
              payload = await response.json();
            } catch {
              return {
                status: "partial",
                items: selectCandidates(),
                warnings: [...warnings, "列表响应不是 JSON"],
                cursor: this.encodeCursor(input, pageNo, i),
              };
            }
            const parsed = this.profile.field_map.parse_list(payload, { pageUrl: response.url(), keyword });
            for (const item of parsed.items) {
              addCandidate(item, i);
            }
            active[i] = parsed.has_more && parsed.items.length > 0;
          }
          if (!active.some(Boolean)) break;
          if (fullCycle && pooledCount >= input.max_results) {
            // Every keyword got its page-1 share; stop paging once enough candidates are pooled.
            listCursor = this.encodeCursor(input, pageNo + 1, 0);
            break;
          }
          pageNo += 1;
          keywordIndex = 0;
        }

        const candidates = selectCandidates();
        if (!listStopped && listCursor === null && active.some(Boolean) && pooledCount < input.max_results) {
          // Page ceiling reached while some keyword still reports more pages.
          listCursor = this.encodeCursor(input, pageNo, 0);
        }

        // Pending boards: honest list-summary-only mode (no unverified Stage-2).
        if (pendingOnly) {
          await putTraffic(false);
          return {
            status: listStopped ? "partial" : "completed",
            items: candidates.map((item) => this.finalizeSalary(item)),
            warnings: [...warnings, ...(listStopped ? [listStopped.reason] : [])],
            cursor: listStopped
              ? this.encodeCursor(input, listStopped.page, listStopped.keywordIndex)
              : listCursor,
          };
        }

        // Verified detail-capable boards (BOSS): Stage-2 detail enrichment.
        const canDetail = this.profile.verification_status === "verified"
          && this.profile.detail_mode !== "none"
          && (typeof this.profile.field_map.parse_detail === "function"
            || typeof this.profile.field_map.parse_detail_html === "function");

        if (!canDetail) {
          await putTraffic(false);
          return {
            status: listStopped ? "partial" : "completed",
            items: candidates.map((item) => this.finalizeSalary(item)),
            warnings: [...warnings, ...(listStopped ? [listStopped.reason] : [])],
            cursor: listStopped
              ? this.encodeCursor(input, listStopped.page, listStopped.keywordIndex)
              : listCursor,
          };
        }

        const resultItems: RawJob[] = [];
        const detailWarnings: string[] = [];
        let stage2PartialReason: string | null = null;
        let closedCount = 0;
        let failedCount = 0;
        let riskAbort: AdapterFetchResult | null = null;
        const detailState: { lastUrl: string | null } = { lastUrl: null };

        for (let index = 0; index < candidates.length; index += 1) {
          const candidate = candidates[index];
          if (ctx.signal?.aborted) throw new Error("采集已取消");
          const blocked = budgetBlocked();
          if (blocked) {
            stage2PartialReason = blocked;
            for (let rest = index; rest < candidates.length; rest += 1) {
              resultItems.push(this.finalizeSalary(candidates[rest]));
            }
            break;
          }
          const opBlocked = await prepareNavigation("detail");
          if (opBlocked) {
            stage2PartialReason = opBlocked;
            for (let rest = index; rest < candidates.length; rest += 1) {
              resultItems.push(this.finalizeSalary(candidates[rest]));
            }
            break;
          }
          const detail = await this.fetchDetail(page, candidate, detailState);
          if (detail.risk && detail.action) {
            if (detail.action.kind === "verification_required" || detail.action.kind === "risk_locked") {
              await putTraffic(true);
            }
            riskAbort = {
              status: "waiting_user_action",
              items: resultItems,
              action_required: [detail.action],
              warnings: [...warnings],
              cursor: listStartCursor,
            };
            break;
          }
          if (detail.patch && detail.hasContent) {
            const merged = this.mergeDetail(candidate, detail.patch);
            if (merged.closed === true) {
              closedCount += 1;
              continue;
            }
            resultItems.push(this.finalizeSalary(merged));
          } else {
            failedCount += 1;
            resultItems.push(this.finalizeSalary(candidate));
          }
        }

        if (riskAbort) return riskAbort;

        if (closedCount > 0) detailWarnings.push(`已跳过 ${closedCount} 条已关闭岗位`);
        if (failedCount > 0) detailWarnings.push(`detail_fetch_failed：${failedCount} 条岗位详情未取到，保留列表摘要`);

        if (stage2PartialReason) {
          detailWarnings.push(stage2PartialReason);
          // Unprocessed candidates remain: keep the cursor anchored at the list start
          // so the next run re-fetches list pages, skips persisted known_keys, and
          // enriches the remaining candidates instead of skipping them forever.
          return {
            status: "partial",
            items: resultItems,
            warnings: [...warnings, ...detailWarnings],
            cursor: listStartCursor,
          };
        }

        if (store) await putTraffic(false);
        return {
          status: listStopped ? "partial" : "completed",
          items: resultItems,
          warnings: [...warnings, ...(listStopped ? [listStopped.reason] : []), ...detailWarnings],
          cursor: listStopped
            ? this.encodeCursor(input, listStopped.page, listStopped.keywordIndex)
            : listCursor,
        };
      }, { cookieNames: this.profile.login_check.cookie_names, signal: ctx.signal });
    } catch (cause) {
      const message = errorMessage(cause);
      if (this.profile.source_id === "liepin" && /NO_BROWSER|playwright-core|Chromium/i.test(message)) {
        const guidance = "猎聘采集需要 playwright-core：请在 backend-ts 目录执行 npm install playwright-core 后重试";
        return {
          status: "failed",
          items: [],
          error: `${message}；${guidance}`,
          warnings: [guidance],
        };
      }
      throw cause;
    }

    return finalResult;
  }

  private resolveTrafficPolicy(): TrafficPolicy {
    const spec: BoardTrafficSpec = { ...(this.profile.traffic ?? {}), ...(this.options.traffic ?? {}) };
    const dailyLimit = typeof spec.daily_limit === "number" && Number.isFinite(spec.daily_limit) && spec.daily_limit > 0
      ? Math.floor(spec.daily_limit)
      : LOGIN_DAILY_OP_LIMIT;
    const perRunLimit = typeof spec.per_run_limit === "number" && Number.isFinite(spec.per_run_limit) && spec.per_run_limit > 0
      ? Math.floor(spec.per_run_limit)
      : LOGIN_PER_RUN_OP_LIMIT;
    const activeHours = Array.isArray(spec.active_hours)
      && spec.active_hours.length === 2
      && spec.active_hours.every((value) => typeof value === "number" && Number.isFinite(value))
      ? [spec.active_hours[0], spec.active_hours[1]] as [number, number]
      : [LOGIN_ACTIVE_HOURS[0], LOGIN_ACTIVE_HOURS[1]] as [number, number];
    return { dailyLimit, perRunLimit, activeHours };
  }

  private unknownCityWarning(location: string): string | null {
    const raw = typeof location === "string" ? location.trim() : "";
    if (!raw) return null;
    const known = this.profile.known_cities;
    if (!known || known.length === 0) return null;
    const normalize = (value: string): string => value.trim().replace(/(?:市|省)$/u, "");
    const target = normalize(raw);
    if (!target) return null;
    if (known.some((city) => normalize(city) === target)) return null;
    return `未识别城市「${raw}」，已回退全国搜索`;
  }

  private isKnown(item: RawJob, ctx: AcquisitionRunContext): boolean {
    const keys = ctx.known_keys;
    if (!keys || keys.size === 0) return false;
    const urlKey = jobUrlKey(item.url);
    if (urlKey && keys.has(urlKey)) return true;
    if (item.source_job_id) {
      if (keys.has(`${item.source}:${item.source_job_id}`)) return true;
      if (keys.has(item.source_job_id)) return true;
    }
    return false;
  }

  private patchHasContent(patch: Partial<RawJob>): boolean {
    if (patch.closed === true) return true;
    const keys: Array<keyof RawJob> = ["title", "company", "location", "jd", "address", "salary_raw", "salary"];
    return keys.some((key) => typeof patch[key] === "string" && (patch[key] as string).trim().length > 0);
  }

  private mergeDetail(candidate: RawJob, patch: Partial<RawJob>): RawJob {
    const merged: RawJob = { ...candidate };
    if (typeof patch.title === "string" && patch.title.trim()) merged.title = patch.title.trim();
    if (typeof patch.company === "string" && patch.company.trim()) merged.company = patch.company.trim();
    if (typeof patch.location === "string" && patch.location.trim()) merged.location = patch.location.trim();
    if (typeof patch.jd === "string" && patch.jd.trim()) merged.jd = patch.jd.trim();
    if (typeof patch.address === "string" && patch.address.trim()) merged.address = patch.address.trim();
    if (typeof patch.employment_type === "string" && patch.employment_type.trim()) merged.employment_type = patch.employment_type.trim();
    if (typeof patch.apply_url === "string" && patch.apply_url.trim()) merged.apply_url = patch.apply_url.trim();
    if (typeof patch.posted_at === "string" && patch.posted_at.trim()) merged.posted_at = patch.posted_at.trim();
    if (patch.closed === true) {
      merged.closed = true;
      return merged;
    }
    if (patch.closed === false) delete merged.closed;

    const patchSalary = typeof patch.salary_raw === "string" && patch.salary_raw.trim()
      ? patch.salary_raw
      : typeof patch.salary === "string" && patch.salary.trim()
        ? patch.salary
        : "";
    if (patchSalary) {
      const detailText = [
        patch.jd, patch.title, patch.company, patch.address, patchSalary,
        typeof patch.salary === "string" ? patch.salary : "",
      ].filter((value): value is string => typeof value === "string").join("\n");
      if (hasObfuscatedGlyphs(patchSalary) || hasObfuscatedGlyphs(detailText)) {
        merged.salary_raw = patchSalary;
        merged.salary_obfuscated = true;
        delete merged.salary;
      } else {
        merged.salary = patchSalary;
        merged.salary_raw = patchSalary;
        delete merged.salary_obfuscated;
      }
    } else if (patch.salary_obfuscated === true) {
      merged.salary_obfuscated = true;
      delete merged.salary;
    }
    return merged;
  }

  private finalizeSalary(item: RawJob): RawJob {
    const out: RawJob = { ...item };
    if (out.salary_obfuscated === true) {
      if (typeof out.salary === "string" && !out.salary_raw) out.salary_raw = out.salary;
      delete out.salary;
      return out;
    }
    if (typeof out.salary === "string" && hasObfuscatedGlyphs(out.salary)) {
      if (!out.salary_raw) out.salary_raw = out.salary;
      out.salary_obfuscated = true;
      delete out.salary;
      return out;
    }
    if (typeof out.salary_raw === "string" && hasObfuscatedGlyphs(out.salary_raw)) {
      out.salary_obfuscated = true;
      delete out.salary;
    }
    return out;
  }

  private async fetchDetail(
    page: BoardPage,
    candidate: RawJob,
    detailState: { lastUrl: string | null },
  ): Promise<DetailFetchResult> {
    if (!candidate.url) return {};
    const predicate = (response: BoardResponse): boolean => this.profile.detail_url_pattern.test(response.url());
    const responseTimeout = Math.min(this.pageTimeoutMs, 4_000);
    const urlBefore = (() => {
      try { return page.url(); } catch { return ""; }
    })();
    let navigationStarted = false;
    let settledEarly = false;
    let earlyResponse: BoardResponse | null = null;
    const firstPromise = page.waitForResponse(predicate, { timeout: responseTimeout }).catch(() => null);
    firstPromise.then((response) => {
      if (!navigationStarted) {
        settledEarly = true;
        earlyResponse = response;
      }
    });
    await Promise.resolve();
    await Promise.resolve();
    // Some drivers resolve waitForResponse synchronously from the page already
    // loaded before goto. A detail response for the previous detail page must not
    // be attributed to the candidate we are about to open.
    const wasOnPreviousDetail = detailState.lastUrl !== null && urlBefore === detailState.lastUrl;
    const staleBeforeNavigation = settledEarly && earlyResponse !== null && wasOnPreviousDetail;
    try {
      await page.goto(candidate.url, { waitUntil: "domcontentloaded", timeout: this.pageTimeoutMs });
      navigationStarted = true;
      const landed = (() => {
        try { return page.url(); } catch { return ""; }
      })();
      detailState.lastUrl = landed === candidate.url ? landed : null;
    } catch {
      navigationStarted = true;
      return {};
    }
    const response = staleBeforeNavigation
      ? await page.waitForResponse(predicate, { timeout: responseTimeout }).catch(() => null)
      : await firstPromise;
    if (response && this.profile.detail_url_pattern.test(response.url())) {
      const status = typeof response.status === "function" ? response.status() : 200;
      if (this.profile.risk_codes.http_statuses.includes(status)) {
        return this.detailRisk("risk_locked");
      }
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (payload !== null) {
        const detected = this.profile.risk_codes.detect_in_payload?.(payload);
        if (detected?.hit) {
          return this.detailRisk(detected.kind ?? "risk_locked");
        }
        try {
          const patch = this.profile.field_map.parse_detail?.(payload, candidate);
          if (patch && Object.keys(patch).length > 0) {
            const hasContent = this.patchHasContent(patch);
            if (hasContent) return { patch, hasContent };
          }
        } catch {
          // Fall through to the DOM fallback.
        }
      }
    }

    // DOM fallback: wait for the detail body selector, then parse rendered HTML.
    let html = "";
    try {
      if (typeof page.waitForSelector === "function" && this.profile.selectors.detail_body) {
        try {
          await page.waitForSelector(this.profile.selectors.detail_body, Math.min(this.pageTimeoutMs, 4_000));
        } catch {
          // Timeout or missing selector: still try to read rendered HTML for status markers.
        }
      }
      html = await page.content().catch(() => "");
    } catch {
      html = "";
    }
    if (html) {
      try {
        const patch = this.profile.field_map.parse_detail_html?.(html, candidate);
        if (patch && Object.keys(patch).length > 0) {
          const hasContent = this.patchHasContent(patch);
          if (hasContent) return { patch, hasContent };
        }
      } catch {
        // No usable detail.
      }
    }
    return {};
  }

  private detailRisk(kind: "login_required" | "verification_required" | "risk_locked"): DetailFetchResult {
    return {
      risk: true,
      action: {
        source: this.profile.source_id,
        kind,
        message: kind === "login_required"
          ? `${this.profile.label}登录已失效，请重新登录后再继续。`
          : `${this.profile.label}触发了验证/风控，已停止该来源。`,
        login_url: this.profile.login_url,
        ...(kind === "risk_locked" ? { cooldown_minutes: this.profile.pacing.risk_cooldown_minutes } : {}),
      },
    };
  }

  private async loginState(page: BoardPage): Promise<AdapterFetchResult | null> {
    const cookies = await page.cookies();
    const names = new Set(cookies.map((cookie) => cookie.name));
    const loggedIn = this.profile.login_check.cookie_match === "all"
      ? this.profile.login_check.cookie_names.every((name) => names.has(name))
      : this.profile.login_check.cookie_names.some((name) => names.has(name));
    if (loggedIn) return null;
    return {
      status: "waiting_user_action",
      items: [],
      action_required: [{
        source: this.profile.source_id,
        kind: "login_required",
        message: `${this.profile.label}还没有登录：请打开登录入口完成扫码/登录后再继续。`,
        login_url: this.profile.login_url,
      }],
    };
  }

  private async risk(response: { url(): string; status(): number; text(): Promise<string> }, page: BoardPage): Promise<"login_required" | "verification_required" | "risk_locked" | null> {
    if (this.profile.risk_codes.http_statuses.includes(response.status())) return "risk_locked";
    if (this.profile.risk_codes.url_patterns.some((pattern) => pattern.test(response.url()))) return "verification_required";
    const body = await response.text();
    try {
      const detected = this.profile.risk_codes.detect_in_payload?.(JSON.parse(body));
      if (detected?.hit) return detected.kind ?? "risk_locked";
    } catch {
      // Non-JSON body: fall through to string checks.
    }
    for (const code of this.profile.risk_codes.api_codes) {
      if (body.includes(`"code":${code}`) || body.includes(`"code":"${code}"`) || body.includes(`"code": "${code}"`)) {
        return "risk_locked";
      }
    }
    if (this.profile.risk_codes.dom_selectors.length) {
      const html = await page.content().catch(() => "");
      const domHit = (await Promise.all(this.profile.risk_codes.dom_selectors.map(async (selector) => {
        try {
          return page.hasSelector ? await page.hasSelector(selector) : this.htmlHasSelector(html, selector);
        } catch {
          return false;
        }
      }))).some(Boolean);
      if (domHit) return "verification_required";
    }
    return null;
  }

  private htmlHasSelector(html: string, selector: string): boolean {
    const needle = selector.replace(/^[.#]/u, "").trim();
    return Boolean(needle) && html.includes(needle);
  }

  private async classifyPage(page: BoardPage): Promise<AdapterFetchResult | null> {
    const cookies = await page.cookies();
    const names = new Set(cookies.map((cookie) => cookie.name));
    const loggedIn = this.profile.login_check.cookie_match === "all"
      ? this.profile.login_check.cookie_names.every((name) => names.has(name))
      : this.profile.login_check.cookie_names.some((name) => names.has(name));
    const url = page.url();
    const html = await page.content().catch(() => "");
    // A verify/risk page is not a dead login: classify it first so the caller can
    // ask the user to finish the challenge and persists the source cooldown.
    const domHit = (await Promise.all(this.profile.risk_codes.dom_selectors.map(async (selector) => {
      try {
        return page.hasSelector ? await page.hasSelector(selector) : this.htmlHasSelector(html, selector);
      } catch {
        return false;
      }
    }))).some(Boolean);
    const risky = this.profile.risk_codes.url_patterns.some((pattern) => pattern.test(url))
      || domHit
      || this.profile.risk_codes.text_patterns?.some((pattern) => pattern.test(html));
    if (risky) {
      return {
        status: "waiting_user_action",
        items: [],
        action_required: [{
          source: this.profile.source_id,
          kind: "verification_required",
          message: `${this.profile.label}触发了验证/风控，已停止该来源。`,
          login_url: this.profile.login_url,
        }],
      };
    }
    const loggedOut = !loggedIn
      || this.profile.login_check.logged_out_url_patterns.some((pattern) => pattern.test(url))
      || this.profile.login_check.logged_out_selectors.some((selector) => this.htmlHasSelector(html, selector));
    if (loggedOut) {
      return {
        status: "waiting_user_action",
        items: [],
        action_required: [{
          source: this.profile.source_id,
          kind: "login_required",
          message: `${this.profile.label}登录已失效，请重新登录后再继续。`,
          login_url: this.profile.login_url,
        }],
      };
    }
    return null;
  }

  private cursorQuery(input: AdapterFetchInput): { q: string; l: string } {
    return { q: input.keywords.join("\u0000"), l: input.location };
  }

  private encodeCursor(input: AdapterFetchInput, page: number, keywordIndex = 0): string {
    return JSON.stringify({ ...this.cursorQuery(input), p: page, k: keywordIndex });
  }

  private decodeCursor(input: AdapterFetchInput): CursorStart {
    if (!input.cursor) return { page: 1, keywordIndex: 0 };
    const keywordCount = Math.max(1, input.keywords.length);
    try {
      const parsed = JSON.parse(input.cursor) as { q?: string; l?: string; p?: number; k?: number };
      const current = this.cursorQuery(input);
      if (parsed.q === current.q && parsed.l === current.l && Number.isInteger(parsed.p)) {
        const page = Math.max(1, Math.min(this.profile.max_pages, parsed.p!));
        const keywordIndex = Number.isInteger(parsed.k)
          ? Math.max(0, Math.min(keywordCount - 1, parsed.k!))
          : 0;
        return { page, keywordIndex };
      }
    } catch {
      // Legacy plain-number cursor.
      const page = Number(input.cursor);
      if (Number.isInteger(page)) {
        return { page: Math.max(1, Math.min(this.profile.max_pages, page)), keywordIndex: 0 };
      }
    }
    return { page: 1, keywordIndex: 0 };
  }

  private progressCursor(input: AdapterFetchInput, page: number, nextKeywordIndex: number, active: readonly boolean[]): string | null {
    for (let index = nextKeywordIndex; index < active.length; index += 1) {
      if (active[index]) return this.encodeCursor(input, page, index);
    }
    if (active.some(Boolean)) return this.encodeCursor(input, page + 1, 0);
    return null;
  }

  private delay(): number {
    const min = Math.max(1_000, this.profile.pacing.min_delay_ms);
    const max = Math.max(min, this.profile.pacing.max_delay_ms);
    return Math.round(min + this.random() * (max - min));
  }

  private matches(job: RawJob, input: AdapterFetchInput): boolean {
    const keywords = input.keywords.map((keyword) => keyword.toLowerCase().replace(/\s+/g, "")).filter(Boolean);
    if (keywords.length) {
      const haystack = `${job.title}\n${job.jd ?? ""}\n${job.company}`.toLowerCase().replace(/\s+/g, "");
      if (!keywords.some((keyword) => haystack.includes(keyword))) return false;
    }
    if (input.location && job.location) {
      const target = input.location.toLowerCase().replace(/\s+/g, "").replace(/(?:市|省)$/u, "");
      const parts = job.location.toLowerCase().split(/[、,，/|;；]+/u).map((part) => part.replace(/\s+/g, "").replace(/(?:市|省)$/u, ""));
      if (!parts.some((part) => part === target || (part.length > 2 && (part.includes(target) || target.includes(part))))) return false;
    }
    return true;
  }
}
