// Persistence boundary for per-source acquisition state. The companion backs
// this with SQLite (`acquisition_source_state`); tests/web use memory.

import type { AcquisitionSourceId, AcquisitionState, AcquisitionStateStore } from "./types";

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
}
