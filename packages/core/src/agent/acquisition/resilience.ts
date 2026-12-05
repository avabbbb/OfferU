// Per-source resilience: persistent risk cooldown + a small consecutive-
// failure circuit breaker. The service calls this before/after every adapter.

import { actionRequired, type AcquisitionSourceId, type AcquisitionState, type AcquisitionStateStore, type ActionRequired } from "./types";
import { emptyAcquisitionState, isRiskLocked, timestampAfter } from "./state-store";
import { sourceLabel } from "./registry";

const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_BACKOFF_MINUTES = 5;

export interface ResilienceBlock {
  allowed: false;
  action?: ActionRequired;
  reason: string;
}

export interface ResilienceAllowed {
  allowed: true;
  state: AcquisitionState | null;
}

export type ResilienceDecision = ResilienceBlock | ResilienceAllowed;

export class AcquisitionResilienceGuard {
  constructor(
    private readonly state: AcquisitionStateStore,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  async beforeRun(source: AcquisitionSourceId, now = this.now()): Promise<ResilienceDecision> {
    const state = await this.state.get(source);
    if (isRiskLocked(state, now)) {
      return {
        allowed: false,
        reason: `${sourceLabel(source)}仍在风险冷却期，暂不采集`,
        action: actionRequired({
          source,
          kind: "risk_locked",
          message: `${sourceLabel(source)}上次触发风控/验证，冷却到 ${state!.risk_locked_until} 后再试。`,
          locked_until: state!.risk_locked_until ?? undefined,
        }),
      };
    }
    if (state && state.consecutive_failures >= CIRCUIT_FAILURE_THRESHOLD && state.last_attempt_at) {
      const lastAttemptMs = Date.parse(state.last_attempt_at);
      const nowMs = Date.parse(now);
      const retryAt = Number.isFinite(lastAttemptMs)
        ? new Date(lastAttemptMs + CIRCUIT_BACKOFF_MINUTES * 60_000).toISOString()
        : "";
      const stillOpen = Number.isFinite(lastAttemptMs) && Number.isFinite(nowMs)
        ? nowMs < lastAttemptMs + CIRCUIT_BACKOFF_MINUTES * 60_000
        : timestampAfter(retryAt, now);
      if (stillOpen) {
        return {
          allowed: false,
          reason: `${sourceLabel(source)}连续失败 ${state.consecutive_failures} 次，稍后自动重试（${retryAt}）`,
        };
      }
    }
    return { allowed: true, state };
  }

  async recordSuccess(source: AcquisitionSourceId, now = this.now()): Promise<AcquisitionState> {
    const previous = await this.state.get(source) ?? emptyAcquisitionState(source, now);
    const next: AcquisitionState = {
      ...previous,
      consecutive_failures: 0,
      risk_locked_until: null,
      last_error: "",
      last_success_at: now,
      updated_at: now,
    };
    await this.state.put(next);
    return next;
  }

  async recordFailure(
    source: AcquisitionSourceId,
    error: string,
    options: { cooldownMinutes?: number; now?: string } = {},
  ): Promise<AcquisitionState> {
    const now = options.now ?? this.now();
    const previous = await this.state.get(source) ?? emptyAcquisitionState(source, now);
    const cooldown = options.cooldownMinutes;
    const nowMs = Date.parse(now);
    const cooldownUntil = typeof cooldown === "number" && cooldown > 0 && Number.isFinite(nowMs)
      ? new Date(nowMs + cooldown * 60_000).toISOString()
      : null;
    const next: AcquisitionState = {
      ...previous,
      consecutive_failures: previous.consecutive_failures + 1,
      risk_locked_until: cooldownUntil
        ?? (isRiskLocked(previous, now) ? previous.risk_locked_until : null),
      last_error: String(error).slice(0, 400),
      last_attempt_at: now,
      updated_at: now,
    };
    await this.state.put(next);
    return next;
  }

  async saveCursor(source: AcquisitionSourceId, cursor: string | null | undefined, now = this.now()): Promise<void> {
    if (cursor === undefined) return;
    const previous = await this.state.get(source) ?? emptyAcquisitionState(source, now);
    await this.state.put({ ...previous, cursor: cursor || null, updated_at: now });
  }
}
