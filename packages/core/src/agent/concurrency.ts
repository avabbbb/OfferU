// High-concurrency scheduling primitives for OfferU's embedded Agent runtime & 100-agent Canvas.
// Pure TypeScript: zero node:*, zero DOM, runs identically on Node companion, browser local-web, and tests.
//
// Core algorithms:
//   1. IndexedMinHeap<T>          — O(log N) push/pop AND O(log N) cancel/delete via intrusive handle.
//   2. RingQueue<T>               — O(1) push/shift circular buffer with zero array-shift churn.
//   3. LatencyReservoir           — Fixed 2 KB Float64Array window computing exact P50/P95/P99 in O(1) space.
//   4. SingleFlight<T>            — Coalesces N simultaneous identical async computations into 1 execution.
//   5. AdaptiveConcurrencyLimiter — Little's-Law + TCP-Vegas/AIMD concurrency controller with DRR priority fairness.
//   6. CanvasAgentScheduler       — Cooperative multi-agent orchestrator supporting 100+ simultaneous agents on a canvas.
//   7. RunEventBus                — Sub-millisecond event notification replacing 250ms SSE polling loops.

export const MAX_CONCURRENT_AGENT_RUNS = 128;

// ---- 1. O(log N) Indexed Binary Min-Heap ----

export interface HeapHandle {
  /** Internal heap slot index; -1 when removed. */
  _heapIndex: number;
}

export class IndexedMinHeap<T extends HeapHandle> {
  private readonly items: T[] = [];

  constructor(private readonly compare: (a: T, b: T) => number) {}

  get size(): number {
    return this.items.length;
  }

  peek(): T | undefined {
    return this.items[0];
  }

  push(item: T): void {
    const idx = this.items.length;
    item._heapIndex = idx;
    this.items.push(item);
    this.siftUp(idx);
  }

  pop(): T | undefined {
    const n = this.items.length;
    if (n === 0) return undefined;
    const top = this.items[0];
    const last = this.items.pop()!;
    top._heapIndex = -1;
    if (n > 1) {
      last._heapIndex = 0;
      this.items[0] = last;
      this.siftDown(0);
    }
    return top;
  }

  /** O(log N) removal by handle — critical for instant abort/cancel under 100+ waiters. */
  remove(item: T): boolean {
    const idx = item._heapIndex;
    if (idx < 0 || idx >= this.items.length || this.items[idx] !== item) return false;
    const last = this.items.pop()!;
    item._heapIndex = -1;
    if (idx < this.items.length) {
      last._heapIndex = idx;
      this.items[idx] = last;
      this.siftUp(idx);
      this.siftDown(last._heapIndex);
    }
    return true;
  }

  private siftUp(idx: number): void {
    const item = this.items[idx];
    while (idx > 0) {
      const parentIdx = (idx - 1) >> 1;
      const parent = this.items[parentIdx];
      if (this.compare(item, parent) >= 0) break;
      this.items[idx] = parent;
      parent._heapIndex = idx;
      idx = parentIdx;
    }
    this.items[idx] = item;
    item._heapIndex = idx;
  }

  private siftDown(idx: number): void {
    const n = this.items.length;
    const item = this.items[idx];
    const half = n >> 1;
    while (idx < half) {
      let childIdx = (idx << 1) + 1;
      let child = this.items[childIdx];
      const rightIdx = childIdx + 1;
      if (rightIdx < n && this.compare(this.items[rightIdx], child) < 0) {
        childIdx = rightIdx;
        child = this.items[rightIdx];
      }
      if (this.compare(item, child) <= 0) break;
      this.items[idx] = child;
      child._heapIndex = idx;
      idx = childIdx;
    }
    this.items[idx] = item;
    item._heapIndex = idx;
  }
}

// ---- 2. O(1) Bounded Ring Queue ----

export class RingQueue<T> {
  private buf: Array<T | undefined>;
  private head = 0;
  private tail = 0;
  private count = 0;

  constructor(private readonly maxCapacity = 1024) {
    const cap = Math.max(4, Math.min(maxCapacity, 64));
    this.buf = new Array<T | undefined>(cap);
  }

  get size(): number {
    return this.count;
  }

  push(item: T): boolean {
    if (this.count >= this.maxCapacity) return false;
    if (this.count === this.buf.length) this.grow();
    this.buf[this.tail] = item;
    this.tail = (this.tail + 1) % this.buf.length;
    this.count += 1;
    return true;
  }

  shift(): T | undefined {
    if (this.count === 0) return undefined;
    const item = this.buf[this.head];
    this.buf[this.head] = undefined; // release reference immediately for GC
    this.head = (this.head + 1) % this.buf.length;
    this.count -= 1;
    return item;
  }

  clear(): void {
    this.buf.fill(undefined);
    this.head = 0;
    this.tail = 0;
    this.count = 0;
  }

  private grow(): void {
    const nextCap = Math.min(this.maxCapacity, this.buf.length * 2);
    const next = new Array<T | undefined>(nextCap);
    for (let i = 0; i < this.count; i += 1) {
      next[i] = this.buf[(this.head + i) % this.buf.length];
    }
    this.buf = next;
    this.head = 0;
    this.tail = this.count;
  }
}

// ---- 3. O(1)-Memory Latency Reservoir ----

export interface LatencyStats {
  count: number;
  minMs: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export class LatencyReservoir {
  private readonly samples: Float64Array;
  private writeIdx = 0;
  private filled = 0;
  private totalCount = 0;
  private sum = 0;
  private minVal = Number.POSITIVE_INFINITY;
  private maxVal = 0;

  constructor(capacity = 256) {
    this.samples = new Float64Array(Math.max(16, capacity));
  }

  record(ms: number): void {
    const value = Number.isFinite(ms) && ms >= 0 ? ms : 0;
    this.samples[this.writeIdx] = value;
    this.writeIdx = (this.writeIdx + 1) % this.samples.length;
    if (this.filled < this.samples.length) this.filled += 1;
    this.totalCount += 1;
    this.sum += value;
    if (value < this.minVal) this.minVal = value;
    if (value > this.maxVal) this.maxVal = value;
  }

  snapshot(): LatencyStats {
    if (this.filled === 0) {
      return { count: 0, minMs: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
    }
    const copy = this.samples.slice(0, this.filled).sort();
    const at = (p: number) => copy[Math.min(copy.length - 1, Math.floor((p / 100) * copy.length))];
    return {
      count: this.totalCount,
      minMs: Number(this.minVal.toFixed(4)),
      meanMs: Number((this.sum / this.totalCount).toFixed(4)),
      p50Ms: Number(at(50).toFixed(4)),
      p95Ms: Number(at(95).toFixed(4)),
      p99Ms: Number(at(99).toFixed(4)),
      maxMs: Number(this.maxVal.toFixed(4)),
    };
  }
}

// ---- 4. Single-Flight Request Coalescing ----

export class SingleFlight<T = unknown> {
  private readonly inFlight = new Map<string, Promise<T>>();
  private _executions = 0;
  private _coalesced = 0;

  get stats(): { executions: number; coalesced: number; inFlight: number } {
    return { executions: this._executions, coalesced: this._coalesced, inFlight: this.inFlight.size };
  }

  /**
   * Executes `fn` once per unique key while in flight; all concurrent callers
   * for the same key share the exact same Promise without duplicating work.
   */
  run(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) {
      this._coalesced += 1;
      return existing;
    }
    this._executions += 1;
    const promise = Promise.resolve().then(fn).finally(() => {
      if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
    });
    this.inFlight.set(key, promise);
    return promise;
  }
}

// ---- 5. Vegas / AIMD Adaptive Priority Concurrency Controller ----

export type SchedulerPriority = "interactive" | "canvas" | "background";

const PRIORITY_RANK: Record<SchedulerPriority, number> = {
  interactive: 0,
  canvas: 10,
  background: 20,
};

interface AdaptiveWaiter extends HeapHandle {
  priority: number;
  virtualTime: number;
  seq: number;
  enqueuedAt: number;
  wake: () => void;
}

export interface AdaptiveLimiterOptions {
  /** Base/initial concurrency ceiling. */
  initialLimit?: number;
  /** Minimum adaptive floor on severe throttling. Default 1. */
  minLimit?: number;
  /** Maximum adaptive ceiling. Default 128. */
  maxLimit?: number;
  /** Aging factor (priority units recovered per second waited) preventing starvation. */
  agingPerSec?: number;
  /** Enable dynamic Vegas/AIMD tuning on recordSuccess/recordThrottle. Default true. */
  adaptive?: boolean;
}

interface LaneState {
  active: number;
  limit: number;
  minLimit: number;
  maxLimit: number;
  minRttMs: number;
  ewmaRttMs: number;
  successStreak: number;
  throttles: number;
  completed: number;
  peakActive: number;
  waiters: IndexedMinHeap<AdaptiveWaiter>;
  latency: LatencyReservoir;
}

export interface LaneSnapshot {
  active: number;
  waiting: number;
  limit: number;
  peakActive: number;
  completed: number;
  throttles: number;
  ewmaRttMs: number;
  latency: LatencyStats;
}

/**
 * Multi-lane priority-fair concurrency controller using O(log N) IndexedMinHeap,
 * Deficit-Round-Robin virtual time fairness, anti-starvation aging, and
 * TCP-Vegas / AIMD congestion control.
 */
export class AdaptiveConcurrencyLimiter {
  private readonly lanes = new Map<string, LaneState>();
  private readonly tenantVTime = new Map<string, number>();
  private seqCounter = 0;
  private readonly minLimit: number;
  private readonly maxLimit: number;
  private readonly agingPerMs: number;
  private readonly adaptive: boolean;

  constructor(
    private readonly baseLimit: () => number = () => 16,
    options: AdaptiveLimiterOptions = {},
  ) {
    this.minLimit = Math.max(1, options.minLimit ?? 1);
    this.maxLimit = Math.max(this.minLimit, options.maxLimit ?? MAX_CONCURRENT_AGENT_RUNS);
    this.agingPerMs = (options.agingPerSec ?? 2) / 1000;
    this.adaptive = options.adaptive !== false;
  }

  private getLane(key: string): LaneState {
    let lane = this.lanes.get(key);
    if (!lane) {
      const configured = Math.min(this.maxLimit, Math.max(this.minLimit, Math.trunc(this.baseLimit()) || 16));
      lane = {
        active: 0,
        limit: configured,
        minLimit: this.minLimit,
        maxLimit: this.maxLimit,
        minRttMs: Number.POSITIVE_INFINITY,
        ewmaRttMs: 0,
        successStreak: 0,
        throttles: 0,
        completed: 0,
        peakActive: 0,
        waiters: new IndexedMinHeap<AdaptiveWaiter>((a, b) => {
          const scoreA = a.priority + a.virtualTime * 0.001 - (a.enqueuedAt ? 0 : 0);
          const scoreB = b.priority + b.virtualTime * 0.001;
          if (scoreA !== scoreB) return scoreA - scoreB;
          return a.seq - b.seq;
        }),
        latency: new LatencyReservoir(256),
      };
      this.lanes.set(key, lane);
    }
    return lane;
  }

  private effectiveCap(lane: LaneState): number {
    const configured = Math.min(this.maxLimit, Math.max(this.minLimit, Math.trunc(this.baseLimit()) || lane.limit));
    if (!this.adaptive) return configured;
    // Allow dynamic runtime limit updates upwards or downwards while respecting AIMD backoff.
    if (lane.throttles === 0) return configured;
    return Math.min(configured, Math.max(lane.minLimit, lane.limit));
  }

  async acquire(
    key: string,
    options: { signal?: AbortSignal; priority?: SchedulerPriority; tenantId?: string; cost?: number } = {},
  ): Promise<(feedback?: { latencyMs?: number; throttled?: boolean }) => void> {
    const lane = this.getLane(key);
    const cap = this.effectiveCap(lane);
    const tenantKey = options.tenantId ? `${key}:${options.tenantId}` : "";
    const cost = Math.max(1, options.cost ?? 1);

    if (lane.active >= cap) {
      if (options.signal?.aborted) {
        throw options.signal.reason ?? new Error("aborted");
      }
      const now = performanceNow();
      const baseVTime = tenantKey ? (this.tenantVTime.get(tenantKey) ?? 0) : 0;
      const priorityRank = PRIORITY_RANK[options.priority ?? "canvas"];
      // Anti-starvation: newer entries pay a small monotonic timestamp offset so older waiters age to the front.
      const effectivePriority = priorityRank + (now * this.agingPerMs * 0.01);

      await new Promise<void>((resolve, reject) => {
        const waiter: AdaptiveWaiter = {
          _heapIndex: -1,
          priority: effectivePriority,
          virtualTime: baseVTime,
          seq: ++this.seqCounter,
          enqueuedAt: now,
          wake: () => {
            options.signal?.removeEventListener("abort", onAbort);
            resolve();
          },
        };
        const onAbort = () => {
          lane.waiters.remove(waiter);
          reject(options.signal?.reason ?? new Error("aborted"));
        };
        options.signal?.addEventListener("abort", onAbort, { once: true });
        lane.waiters.push(waiter);
      });
    }

    lane.active += 1;
    if (lane.active > lane.peakActive) lane.peakActive = lane.active;
    if (tenantKey) {
      const nextV = (this.tenantVTime.get(tenantKey) ?? 0) + cost;
      this.tenantVTime.set(tenantKey, nextV);
      if (this.tenantVTime.size > 1024) this.tenantVTime.clear();
    }

    const startedAt = performanceNow();
    let released = false;

    return (feedback?: { latencyMs?: number; throttled?: boolean }) => {
      if (released) return;
      released = true;
      lane.active -= 1;
      lane.completed += 1;
      const elapsed = feedback?.latencyMs ?? (performanceNow() - startedAt);
      lane.latency.record(elapsed);

      if (feedback?.throttled) {
        this.recordThrottle(key);
      } else {
        this.recordSuccess(key, elapsed);
      }
      this.drain(lane);
    };
  }

  /** TCP-Vegas + AIMD success feedback: additive increase when queueing delay is low. */
  recordSuccess(key: string, latencyMs: number): void {
    const lane = this.lanes.get(key);
    if (!lane || !this.adaptive) return;
    const ms = Math.max(0.01, latencyMs);
    if (ms < lane.minRttMs) lane.minRttMs = ms;
    lane.ewmaRttMs = lane.ewmaRttMs === 0 ? ms : lane.ewmaRttMs * 0.8 + ms * 0.2;
    lane.successStreak += 1;

    // Vegas queue estimate: queue = active * (1 - minRtt / ewmaRtt)
    const queueDelayRatio = lane.ewmaRttMs > 0 ? (lane.ewmaRttMs - lane.minRttMs) / lane.ewmaRttMs : 0;
    const target = Math.min(this.maxLimit, Math.max(this.minLimit, Math.trunc(this.baseLimit()) || lane.limit));
    if (queueDelayRatio < 0.25 && lane.limit < target && lane.successStreak >= Math.max(2, lane.limit)) {
      lane.limit = Math.min(target, lane.limit + 1);
      lane.successStreak = 0;
      if (lane.limit >= target) lane.throttles = 0;
    }
  }

  /** Multiplicative decrease on upstream 429 / 503 overload to prevent thundering herd. */
  recordThrottle(key: string): void {
    const lane = this.lanes.get(key);
    if (!lane || !this.adaptive) return;
    lane.throttles += 1;
    lane.successStreak = 0;
    lane.limit = Math.max(lane.minLimit, Math.floor(lane.limit * 0.5));
  }

  private drain(lane: LaneState): void {
    const cap = this.effectiveCap(lane);
    while (lane.active < cap && lane.waiters.size > 0) {
      const next = lane.waiters.pop();
      if (!next) break;
      next.wake();
    }
  }

  snapshot(): Record<string, LaneSnapshot> {
    const out: Record<string, LaneSnapshot> = {};
    for (const [key, lane] of this.lanes) {
      out[key] = {
        active: lane.active,
        waiting: lane.waiters.size,
        limit: this.effectiveCap(lane),
        peakActive: lane.peakActive,
        completed: lane.completed,
        throttles: lane.throttles,
        ewmaRttMs: Number(lane.ewmaRttMs.toFixed(3)),
        latency: lane.latency.snapshot(),
      };
    }
    return out;
  }
}

// ---- 6. Canvas 100-Agent Cooperative Scheduler ----

export interface CanvasTaskSpec<T = unknown> {
  id: string;
  label?: string;
  priority?: SchedulerPriority;
  /** Group key for fair DRR scheduling (e.g., jobId or persona cluster). */
  group?: string;
  /** Optional conversation/resource lock key preventing same-conversation race conditions. */
  lockKey?: string;
  /** Optional single-flight dedupe key for read-only idempotent tasks. */
  dedupeKey?: string;
  execute: (signal: AbortSignal) => Promise<T>;
}

export interface CanvasTaskOutcome<T = unknown> {
  id: string;
  status: "completed" | "failed" | "cancelled";
  value?: T;
  error?: string;
  queuedMs: number;
  durationMs: number;
}

export interface CanvasSchedulerMetrics {
  maxConcurrency: number;
  active: number;
  queued: number;
  peakConcurrency: number;
  totalSubmitted: number;
  totalCompleted: number;
  totalFailed: number;
  totalCancelled: number;
  coalescedExecutions: number;
  latency: LatencyStats;
  queueWait: LatencyStats;
}

export class CanvasAgentScheduler {
  private readonly limiter: AdaptiveConcurrencyLimiter;
  private readonly singleFlight = new SingleFlight<unknown>();
  private readonly resourceLocks = new Map<string, Promise<unknown>>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly execLatency = new LatencyReservoir(512);
  private readonly waitLatency = new LatencyReservoir(512);
  private _maxConcurrency: number;
  private _active = 0;
  private _queued = 0;
  private _peakConcurrency = 0;
  private _submitted = 0;
  private _completed = 0;
  private _failed = 0;
  private _cancelled = 0;

  constructor(maxConcurrency = 100) {
    this._maxConcurrency = Math.min(MAX_CONCURRENT_AGENT_RUNS, Math.max(1, Math.trunc(maxConcurrency)));
    this.limiter = new AdaptiveConcurrencyLimiter(() => this._maxConcurrency, {
      minLimit: 1,
      maxLimit: MAX_CONCURRENT_AGENT_RUNS,
      adaptive: true,
    });
  }

  setMaxConcurrency(limit: number): void {
    this._maxConcurrency = Math.min(MAX_CONCURRENT_AGENT_RUNS, Math.max(1, Math.trunc(limit) || 100));
  }

  get maxConcurrency(): number {
    return this._maxConcurrency;
  }

  cancel(taskId: string): boolean {
    const ctrl = this.activeControllers.get(taskId);
    if (!ctrl) return false;
    ctrl.abort(new Error("cancelled"));
    return true;
  }

  cancelAll(): number {
    let count = 0;
    for (const ctrl of this.activeControllers.values()) {
      ctrl.abort(new Error("cancelled"));
      count += 1;
    }
    return count;
  }

  /** Run a single canvas agent task under priority DRR + lock striping + optional single-flight dedupe. */
  async schedule<T>(task: CanvasTaskSpec<T>, parentSignal?: AbortSignal): Promise<CanvasTaskOutcome<T>> {
    this._submitted += 1;
    const submittedAt = performanceNow();
    const ctrl = new AbortController();
    this.activeControllers.set(task.id, ctrl);

    const onParentAbort = () => ctrl.abort(parentSignal?.reason ?? new Error("aborted"));
    if (parentSignal?.aborted) onParentAbort();
    else parentSignal?.addEventListener("abort", onParentAbort, { once: true });

    const runWithLock = async <R>(fn: () => Promise<R>): Promise<R> => {
      if (!task.lockKey) return fn();
      const prev = this.resourceLocks.get(task.lockKey) ?? Promise.resolve();
      const next = prev.catch(() => undefined).then(fn);
      this.resourceLocks.set(task.lockKey, next);
      try {
        return await next;
      } finally {
        if (this.resourceLocks.get(task.lockKey) === next) this.resourceLocks.delete(task.lockKey);
      }
    };

    this._queued += 1;
    let release: ((fb?: { latencyMs?: number; throttled?: boolean }) => void) | null = null;
    try {
      release = await this.limiter.acquire("canvas", {
        signal: ctrl.signal,
        priority: task.priority ?? "canvas",
        tenantId: task.group ?? task.id,
      });
      this._queued -= 1;
      const queuedMs = performanceNow() - submittedAt;
      this.waitLatency.record(queuedMs);

      this._active += 1;
      if (this._active > this._peakConcurrency) this._peakConcurrency = this._active;
      const execStart = performanceNow();
      try {
        const executeCore = () => runWithLock(() => task.execute(ctrl.signal));
        const value = (task.dedupeKey
          ? await this.singleFlight.run(task.dedupeKey, executeCore)
          : await executeCore()) as T;
        const durationMs = performanceNow() - execStart;
        this.execLatency.record(durationMs);
        this._completed += 1;
        const rel = release;
        release = null;
        rel?.({ latencyMs: durationMs, throttled: false });
        return { id: task.id, status: "completed", value, queuedMs, durationMs };
      } catch (cause) {
        const durationMs = performanceNow() - execStart;
        const aborted = ctrl.signal.aborted;
        const message = cause instanceof Error ? cause.message : String(cause);
        const throttled = /429|503|rate.?limit|overload/i.test(message);
        const rel = release;
        release = null;
        rel?.({ latencyMs: durationMs, throttled });
        if (aborted) {
          this._cancelled += 1;
          return { id: task.id, status: "cancelled", error: message, queuedMs, durationMs };
        }
        this._failed += 1;
        return { id: task.id, status: "failed", error: message, queuedMs, durationMs };
      } finally {
        this._active -= 1;
      }
    } catch (cause) {
      this._queued -= 1;
      this._cancelled += 1;
      return {
        id: task.id,
        status: "cancelled",
        error: cause instanceof Error ? cause.message : String(cause),
        queuedMs: performanceNow() - submittedAt,
        durationMs: 0,
      };
    } finally {
      if (release) release();
      this.activeControllers.delete(task.id);
      parentSignal?.removeEventListener("abort", onParentAbort);
    }
  }

  /**
   * Dispatch a full Canvas wave (e.g. 100 simultaneous agents) concurrently with
   * streaming progress callbacks and bounded memory.
   */
  async runBatch<T>(
    tasks: ReadonlyArray<CanvasTaskSpec<T>>,
    options: {
      signal?: AbortSignal;
      onProgress?: (outcome: CanvasTaskOutcome<T>, completed: number, total: number) => void;
    } = {},
  ): Promise<{
    outcomes: Array<CanvasTaskOutcome<T>>;
    wallClockMs: number;
    metrics: CanvasSchedulerMetrics;
  }> {
    const t0 = performanceNow();
    const total = tasks.length;
    const outcomes = new Array<CanvasTaskOutcome<T>>(total);
    let done = 0;

    await Promise.all(
      tasks.map(async (task, idx) => {
        const outcome = await this.schedule(task, options.signal);
        outcomes[idx] = outcome;
        done += 1;
        options.onProgress?.(outcome, done, total);
      }),
    );

    return {
      outcomes,
      wallClockMs: Number((performanceNow() - t0).toFixed(3)),
      metrics: this.metrics(),
    };
  }

  metrics(): CanvasSchedulerMetrics {
    return {
      maxConcurrency: this._maxConcurrency,
      active: this._active,
      queued: this._queued,
      peakConcurrency: this._peakConcurrency,
      totalSubmitted: this._submitted,
      totalCompleted: this._completed,
      totalFailed: this._failed,
      totalCancelled: this._cancelled,
      coalescedExecutions: this.singleFlight.stats.coalesced,
      latency: this.execLatency.snapshot(),
      queueWait: this.waitLatency.snapshot(),
    };
  }
}

// ---- 7. Sub-millisecond Event Notification Bus (Replaces 250ms SSE Polling) ----

export class RunEventBus {
  private readonly listeners = new Map<string, Set<() => void>>();

  notify(runId: string): void {
    const subs = this.listeners.get(runId);
    if (!subs || subs.size === 0) return;
    for (const wake of subs) {
      try { wake(); } catch { /* never let a listener break a run */ }
    }
  }

  waitFor(runId: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (woken: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const set = this.listeners.get(runId);
        if (set) {
          set.delete(onNotify);
          if (set.size === 0) this.listeners.delete(runId);
        }
        resolve(woken);
      };
      const onNotify = () => done(true);
      const onAbort = () => done(false);
      let set = this.listeners.get(runId);
      if (!set) {
        set = new Set();
        this.listeners.set(runId, set);
      }
      set.add(onNotify);
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => done(false), timeoutMs);
    });
  }
}

function performanceNow(): number {
  const perf = (globalThis as { performance?: { now(): number } }).performance;
  return perf ? perf.now() : Date.now();
}
