// Persistence boundary for per-source acquisition state. The companion backs
// this with SQLite (`acquisition_source_state`); tests/web use memory.

import type {
  AcquisitionSourceId,
  AcquisitionState,
  AcquisitionStateStore,
  BoardTraffic,
  TenantHealth,
} from "./types";

export function emptyAcquisitionState(source: AcquisitionSourceId, now: string): AcquisitionState {
  return {
    source,
    consecutive_failures: 0,
    risk_locked_until: null,
    cursor: null,
    last_error: "",
    last_attempt_at: null,
    last_success_at: null,
    updated_at: now,
  };
}

/**
 * Compare ISO-ish timestamps by epoch when possible. The core clock (`nowIso`)
 * is local wall time while persisted cooldowns are UTC ISO; string comparison
 * across those two formats is wrong on non-UTC hosts.
 */
export function timestampAfter(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return false;
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs)) return leftMs > rightMs;
  return left > right;
}

export function isRiskLocked(state: AcquisitionState | null, now: string): boolean {
  if (!state?.risk_locked_until) return false;
  return timestampAfter(state.risk_locked_until, now);
}

export class MemoryAcquisitionStateStore implements AcquisitionStateStore {
  private readonly states = new Map<AcquisitionSourceId, AcquisitionState>();
  private readonly tenantHealth = new Map<string, TenantHealth>();
  private readonly boardTraffic = new Map<AcquisitionSourceId, BoardTraffic>();

  async get(source: AcquisitionSourceId): Promise<AcquisitionState | null> {
    const state = this.states.get(source);
    return state ? structuredClone(state) : null;
  }

  async put(state: AcquisitionState): Promise<void> {
    this.states.set(state.source, structuredClone(state));
  }

  async list(): Promise<AcquisitionState[]> {
    return [...this.states.values()]
      .sort((a, b) => a.source.localeCompare(b.source))
      .map((state) => structuredClone(state));
  }

  async delete(source: AcquisitionSourceId): Promise<void> {
    this.states.delete(source);
  }

  async getTenantHealth(key: string): Promise<TenantHealth | null> {
    const health = this.tenantHealth.get(key);
    return health ? structuredClone(health) : null;
  }

  async putTenantHealth(health: TenantHealth): Promise<void> {
    this.tenantHealth.set(health.key, structuredClone(health));
  }

  async getBoardTraffic(source: AcquisitionSourceId): Promise<BoardTraffic | null> {
    const traffic = this.boardTraffic.get(source);
    return traffic ? structuredClone(traffic) : null;
  }

  async putBoardTraffic(record: BoardTraffic): Promise<void> {
    this.boardTraffic.set(record.source, structuredClone(record));
  }
}
