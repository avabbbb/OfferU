// High-Concurrency Primitives for OfferU (Pure TypeScript, zero node:*/DOM deps):
//   1. RingDeque<T>               — O(1) circular-buffer queue (eliminates O(N) Array.shift under 100+ agents)
//   2. Singleflight               — coalesces N simultaneous identical reads into 1 execution
//   3. StoreEpochCache            — WeakMap-scoped O(1) write-epoch read cache (zero stale reads, automatic GC)
//   4. AdaptivePriorityBulkhead   — per-provider Bulkhead + 3-lane Priority Aging + AIMD congestion control (429/503)

export type ConcurrencyPriority = "interactive" | "normal" | "background";

// ---- 1. O(1) Circular Ring Buffer Deque ----

export class RingDeque<T> {
  private buf: Array<T | undefined>;
  private head = 0;
  private tail = 0;
  private count = 0;
  private readonly maxCapacity: number;

  constructor(initialCapacity = 16, maxCapacity = Number.POSITIVE_INFINITY) {
    this.maxCapacity = maxCapacity;
    const target = Number.isFinite(maxCapacity) ? Math.min(initialCapacity, Math.max(1, maxCapacity)) : initialCapacity;
    let cap = 8;
    while (cap < target) cap <<= 1;
    this.buf = new Array<T | undefined>(cap);
  }

  get size(): number {
    return this.count;
  }

  push(item: T): boolean {
    if (this.count >= this.maxCapacity) return false;
    if (this.count === this.buf.length) this.grow();
    this.buf[this.tail] = item;
    this.tail = (this.tail + 1) & (this.buf.length - 1);
    this.count += 1;
    return true;
  }

  peek(): T | undefined {
    return this.count > 0 ? this.buf[this.head] : undefined;
  }

  shift(): T | undefined {
    if (this.count === 0) return undefined;
    const item = this.buf[this.head];
    this.buf[this.head] = undefined;
    this.head = (this.head + 1) & (this.buf.length - 1);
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
    const oldLen = this.buf.length;
    const next = new Array<T | undefined>(oldLen << 1);
    for (let i = 0; i < this.count; i += 1) {
      next[i] = this.buf[(this.head + i) & (oldLen - 1)];
    }
    this.buf = next;
    this.head = 0;
    this.tail = this.count;
  }
}

// ---- 2. Singleflight Coalescer ----

export interface SingleflightStats {
  calls: number;
  executions: number;
  coalesced: number;
  inFlight: number;
}

/**
 * Collapses N concurrent async operations with the same key into 1 underlying execution.
 * All N callers receive the same resolved value (or rejection); slot clears on settle.
 */
export class Singleflight {
  private readonly pending = new Map<string, Promise<unknown>>();
  private calls = 0;
  private executions = 0;
  private coalesced = 0;

  do<T>(key: string, fn: () => Promise<T>): Promise<T> {
    this.calls += 1;
    const existing = this.pending.get(key) as Promise<T> | undefined;
    if (existing) {
      this.coalesced += 1;
      return existing;
    }
    this.executions += 1;
    const promise = Promise.resolve()
      .then(fn)
      .finally(() => {
        if (this.pending.get(key) === promise) this.pending.delete(key);
      });
    this.pending.set(key, promise);
    return promise;
  }

  stats(): SingleflightStats {
    return {
      calls: this.calls,
      executions: this.executions,
      coalesced: this.coalesced,
      inFlight: this.pending.size,
    };
  }
}

// ---- 3. Store-Epoch Linearizable Read Cache (WeakMap -> zero leaks) ----

interface EpochEntry {
  epoch: number;
  value: unknown;
}

interface StoreCacheBucket {
  epoch: number;
  entries: Map<string, EpochEntry>;
  flight: Singleflight;
  hits: number;
  misses: number;
}

const MAX_ENTRIES_PER_STORE = 128;
const storeBuckets = new WeakMap<object, StoreCacheBucket>();

function bucketFor(store: object): StoreCacheBucket {
  let bucket = storeBuckets.get(store);
  if (!bucket) {
    bucket = { epoch: 1, entries: new Map(), flight: new Singleflight(), hits: 0, misses: 0 };
    storeBuckets.set(store, bucket);
  }
  return bucket;
}

/** Current monotonic write epoch of a CoreStore (starts at 1, bumps on every mutation). */
export function getStoreEpoch(store: object): number {
  return bucketFor(store).epoch;
}

/** O(1) epoch invalidation invoked on every write (save / delete / undo / import). */
export function bumpStoreEpoch(store: object): number {
  const bucket = bucketFor(store);
  bucket.epoch += 1;
  bucket.entries.clear();
  return bucket.epoch;
}

/**
 * Epoch-validated, singleflight-coalesced read cache scoped to one CoreStore instance.
 * Guarantees linearizability: if a write bumps the store epoch mid-flight, stale results
 * are NEVER written into the cache!
 */
export async function epochCached<T>(
  store: object,
  key: string,
  compute: () => Promise<T>,
): Promise<T> {
  // Synchronize external/cross-process store version (e.g. HotCachedCoreStore -> SQLite PRAGMA data_version)
  // before checking epoch so derived caches (overview / search / vault / BYOA context) NEVER serve stale reads!
  const syncable = store as { syncEpoch?: () => void };
  if (typeof syncable.syncEpoch === "function") syncable.syncEpoch();
  const bucket = bucketFor(store);
  const startEpoch = bucket.epoch;
  const hit = bucket.entries.get(key);
  if (hit && hit.epoch === startEpoch) {
    bucket.hits += 1;
    return hit.value as T;
  }
  bucket.misses += 1;
  const flightKey = `${startEpoch}:${key}`;
  return bucket.flight.do(flightKey, async () => {
    const value = await compute();
    if (bucket.epoch === startEpoch) {
      if (bucket.entries.size >= MAX_ENTRIES_PER_STORE) {
        const oldest = bucket.entries.keys().next().value;
        if (oldest !== undefined) bucket.entries.delete(oldest);
      }
      bucket.entries.set(key, { epoch: startEpoch, value });
    }
    return value;
  });
}

export interface EpochCacheStats {
  epoch: number;
  size: number;
  hits: number;
  misses: number;
  hitRate: number;
  singleflight: SingleflightStats;
}

export function storeCacheStats(store: object): EpochCacheStats {
  const bucket = bucketFor(store);
  const total = bucket.hits + bucket.misses;
  return {
    epoch: bucket.epoch,
    size: bucket.entries.size,
    hits: bucket.hits,
    misses: bucket.misses,
    hitRate: total > 0 ? +(bucket.hits / total).toFixed(4) : 0,
    singleflight: bucket.flight.stats(),
  };
}

// ---- 4. Adaptive Priority Bulkhead (AIMD + Anti-Starvation Aging + Per-Provider Isolation) ----

export interface BulkheadOptions {
  /** Base / maximum concurrency limit per provider key (read dynamically if function). */
  maxLimit?: number | (() => number);
  /** Minimum AIMD floor under heavy upstream 429/503 throttling (default 1). */
  minLimit?: number;
  /** Anti-starvation aging threshold in ms: waiting lower-priority items promote after this delay (default 1500ms). */
  agingMs?: number;
  /** Clock source for deterministic testing (default Date.now). */
  now?: () => number;
}

interface Waiter {
  priority: ConcurrencyPriority;
  enqueuedAt: number;
  cancelled: boolean;
  wake: () => void;
  cleanup: () => void;
}

interface ProviderLane {
  active: number;
  /** Effective AIMD window (fractional so +1/window ramps smoothly per RTT). */
  aimdWindow: number;
  /** Last observed configured maxLimit so config increases take effect immediately. */
  lastConfiguredMax: number;
  lanes: Record<ConcurrencyPriority, RingDeque<Waiter>>;
  waitingCount: number;
  admitted: number;
  throttled: number;
  aborted: number;
  totalWaitMs: number;
  waitSamples: number;
}

export interface BulkheadProviderSnapshot {
  active: number;
  waiting: number;
  window: number;
  maxLimit: number;
  admitted: number;
  throttled: number;
  aborted: number;
  avgWaitMs: number;
}

export interface BulkheadPermit {
  /** Release the concurrency slot (idempotent). */
  release(): void;
  /** Inform AIMD that the upstream call succeeded cleanly (additive window increase). */
  reportSuccess(): void;
  /** Inform AIMD that the upstream call hit 429/503 backpressure (multiplicative decrease x0.5). */
  reportThrottle(): void;
}

const LANE_ORDER: readonly ConcurrencyPriority[] = ["interactive", "normal", "background"];

export class AdaptivePriorityBulkhead {
  private readonly providers = new Map<string, ProviderLane>();
  private readonly maxLimitFn: () => number;
  private readonly minLimit: number;
  private readonly agingMs: number;
  private readonly now: () => number;

  constructor(options: BulkheadOptions = {}) {
    const rawMax = options.maxLimit ?? 16;
    this.maxLimitFn = typeof rawMax === "function" ? rawMax : () => rawMax;
    this.minLimit = Math.max(1, Math.trunc(options.minLimit ?? 1));
    this.agingMs = Math.max(10, Math.trunc(options.agingMs ?? 1500));
    this.now = options.now ?? (() => Date.now());
  }

  private configuredMax(): number {
    const val = Math.trunc(Number(this.maxLimitFn()));
    return Number.isFinite(val) && val >= 1 ? val : 16;
  }

  private laneFor(key: string): ProviderLane {
    let lane = this.providers.get(key);
    const max = this.configuredMax();
    if (!lane) {
      lane = {
        active: 0,
        aimdWindow: max,
        lastConfiguredMax: max,
        lanes: {
          interactive: new RingDeque<Waiter>(16),
          normal: new RingDeque<Waiter>(32),
          background: new RingDeque<Waiter>(32),
        },
        waitingCount: 0,
        admitted: 0,
        throttled: 0,
        aborted: 0,
        totalWaitMs: 0,
        waitSamples: 0,
      };
      this.providers.set(key, lane);
    } else if (max !== lane.lastConfiguredMax) {
      // Dynamic config change: sync window immediately without overriding active backpressure downward unnecessarily.
      const raised = max > lane.lastConfiguredMax;
      lane.aimdWindow = raised ? max : Math.min(lane.aimdWindow, max);
      lane.lastConfiguredMax = max;
      if (raised && lane.waitingCount > 0) this.pump(lane);
    }
    return lane;
  }

  private effectiveWindow(lane: ProviderLane): number {
    const max = this.configuredMax();
    return Math.max(this.minLimit, Math.min(max, Math.floor(lane.aimdWindow)));
  }

  private drainCancelledHead(deque: RingDeque<Waiter>): void {
    while (deque.size > 0 && deque.peek()?.cancelled) deque.shift();
  }

  /**
   * Pick next waiter with priority + anti-starvation aging:
   *  - If any lower-priority head waiter has waited >= agingMs, promote the oldest aged waiter first!
   *  - Otherwise strictly serve interactive -> normal -> background in O(1).
   */
  private popNextWaiter(lane: ProviderLane): Waiter | undefined {
    const currentNow = this.now();
    let agedBest: { priority: ConcurrencyPriority; enqueuedAt: number } | null = null;
    for (const p of LANE_ORDER) {
      const dq = lane.lanes[p];
      this.drainCancelledHead(dq);
      const head = dq.peek();
      if (head && currentNow - head.enqueuedAt >= this.agingMs) {
        if (!agedBest || head.enqueuedAt < agedBest.enqueuedAt) {
          agedBest = { priority: p, enqueuedAt: head.enqueuedAt };
        }
      }
    }
    if (agedBest) {
      const picked = lane.lanes[agedBest.priority].shift();
      if (picked) lane.waitingCount = Math.max(0, lane.waitingCount - 1);
      return picked;
    }
    for (const p of LANE_ORDER) {
      const dq = lane.lanes[p];
      this.drainCancelledHead(dq);
      if (dq.size > 0) {
        const picked = dq.shift();
        if (picked) lane.waitingCount = Math.max(0, lane.waitingCount - 1);
        return picked;
      }
    }
    return undefined;
  }

  private pump(lane: ProviderLane): void {
    while (lane.active < this.effectiveWindow(lane)) {
      const next = this.popNextWaiter(lane);
      if (!next) break;
      if (next.cancelled) continue;
      // Reserve slot synchronously before waking waiter so concurrent calls cannot oversubscribe!
      lane.active += 1;
      lane.admitted += 1;
      lane.totalWaitMs += Math.max(0, this.now() - next.enqueuedAt);
      lane.waitSamples += 1;
      next.cleanup();
      next.wake();
    }
  }

  /** Acquire a bulkhead permit for `key` at `priority` (abortable in O(1)). */
  async acquire(
    key: string,
    options: { priority?: ConcurrencyPriority; signal?: AbortSignal } = {},
  ): Promise<BulkheadPermit> {
    const lane = this.laneFor(key);
    const priority: ConcurrencyPriority = options.priority === "interactive" || options.priority === "background"
      ? options.priority
      : "normal";
    const signal = options.signal;

    if (signal?.aborted) {
      lane.aborted += 1;
      throw signal.reason ?? new Error("aborted");
    }

    if (lane.active < this.effectiveWindow(lane) && lane.waitingCount === 0) {
      lane.active += 1;
      lane.admitted += 1;
    } else {
      await new Promise<void>((resolve, reject) => {
        const waiter: Waiter = {
          priority,
          enqueuedAt: this.now(),
          cancelled: false,
          wake: resolve,
          cleanup: () => {
            signal?.removeEventListener("abort", onAbort);
          },
        };
        const onAbort = () => {
          if (waiter.cancelled) return;
          waiter.cancelled = true;
          lane.waitingCount = Math.max(0, lane.waitingCount - 1);
          lane.aborted += 1;
          waiter.cleanup();
          reject(signal?.reason ?? new Error("aborted"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        lane.lanes[priority].push(waiter);
        lane.waitingCount += 1;
      });
    }

    let released = false;
    let feedbackGiven = false;
    return {
      reportSuccess: () => {
        if (feedbackGiven) return;
        feedbackGiven = true;
        const max = this.configuredMax();
        if (lane.aimdWindow < max) {
          lane.aimdWindow = Math.min(max, lane.aimdWindow + 1 / Math.max(1, lane.aimdWindow));
          this.pump(lane);
        }
      },
      reportThrottle: () => {
        if (feedbackGiven) return;
        feedbackGiven = true;
        lane.throttled += 1;
        lane.aimdWindow = Math.max(this.minLimit, Math.floor(lane.aimdWindow * 0.5));
      },
      release: () => {
        if (released) return;
        released = true;
        lane.active = Math.max(0, lane.active - 1);
        this.pump(lane);
      },
    };
  }

  /** Rich telemetry snapshot per provider. */
  metrics(): Record<string, BulkheadProviderSnapshot> {
    const max = this.configuredMax();
    return Object.fromEntries(
      [...this.providers.entries()].map(([key, lane]) => [
        key,
        {
          active: lane.active,
          waiting: lane.waitingCount,
          window: this.effectiveWindow(lane),
          maxLimit: max,
          admitted: lane.admitted,
          throttled: lane.throttled,
          aborted: lane.aborted,
          avgWaitMs: lane.waitSamples > 0 ? +(lane.totalWaitMs / lane.waitSamples).toFixed(2) : 0,
        },
      ]),
    );
  }
}

// ---- 5. O(1) Bounded LRU Cache with TTL & Memory Budget Telemetry ----

export interface LruCacheOptions<V> {
  maxEntries: number;
  /** Optional entry TTL in milliseconds (0 / omitted = no TTL). */
  ttlMs?: number;
  /** Optional byte-size estimator per value for memory budgeting. */
  estimateBytes?: (value: V) => number;
  /** Optional max total byte budget (evicts oldest entries until within budget). */
  maxBytes?: number;
  now?: () => number;
}

export interface LruCacheStats {
  size: number;
  maxEntries: number;
  bytes: number;
  hits: number;
  misses: number;
  evictions: number;
  hitRate: number;
}

interface LruNode<V> {
  value: V;
  expiresAt: number;
  bytes: number;
}

/**
 * O(1) LRU cache built on JS Map insertion order (zero dependencies, zero GC churn).
 * Supports entry count limits, optional TTL, and optional byte-size memory ceilings.
 */
export class LruCache<K, V> {
  private readonly map = new Map<K, LruNode<V>>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly maxBytes: number;
  private readonly estimateBytes: (value: V) => number;
  private readonly now: () => number;
  private totalBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(options: LruCacheOptions<V>) {
    this.maxEntries = Math.max(1, Math.trunc(options.maxEntries));
    this.ttlMs = Math.max(0, Math.trunc(options.ttlMs ?? 0));
    this.maxBytes = Math.max(0, Math.trunc(options.maxBytes ?? 0));
    this.estimateBytes = options.estimateBytes ?? (() => 64);
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.map.size;
  }

  get(key: K): V | undefined {
    const node = this.map.get(key);
    if (!node) {
      this.misses += 1;
      return undefined;
    }
    if (node.expiresAt > 0 && this.now() >= node.expiresAt) {
      this.map.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - node.bytes);
      this.misses += 1;
      return undefined;
    }
    // Promote to most-recently-used in O(1)
    this.map.delete(key);
    this.map.set(key, node);
    this.hits += 1;
    return node.value;
  }

  set(key: K, value: V): void {
    const prev = this.map.get(key);
    if (prev) {
      this.map.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - prev.bytes);
    }
    const bytes = Math.max(8, Math.trunc(this.estimateBytes(value)));
    const expiresAt = this.ttlMs > 0 ? this.now() + this.ttlMs : 0;
    this.map.set(key, { value, expiresAt, bytes });
    this.totalBytes += bytes;

    while (
      this.map.size > this.maxEntries
      || (this.maxBytes > 0 && this.totalBytes > this.maxBytes && this.map.size > 1)
    ) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      this.map.delete(oldestKey);
      if (oldest) this.totalBytes = Math.max(0, this.totalBytes - oldest.bytes);
      this.evictions += 1;
    }
  }

  delete(key: K): boolean {
    const prev = this.map.get(key);
    if (!prev) return false;
    this.map.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - prev.bytes);
    return true;
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }

  stats(): LruCacheStats {
    const total = this.hits + this.misses;
    return {
      size: this.map.size,
      maxEntries: this.maxEntries,
      bytes: this.totalBytes,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      hitRate: total > 0 ? +(this.hits / total).toFixed(4) : 0,
    };
  }
}
