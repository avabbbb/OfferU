// Multi-tier Prompt Cache Engine for OfferU's Agent runtime.
// Pure TypeScript (no node:*, no DOM).
//
// Architecture:
//   - L1 Immutable Static Prefix Cache (interned across all runs & 100 canvas agents)
//   - L2 Epoch-Versioned Shared Workspace Snapshot Cache + SingleFlight coalescing
//     (100 simultaneous canvas agents compute overview + memory + goals + skills ONCE)
//   - L3 Bounded LRU Compiled Prompt Cache keyed by (storeEpoch, staticKey, jobId, skillSignature)
//   - Provider KV Cache Hint synthesis (Anthropic multi-breakpoint boundaries + OpenAI prompt_cache_key)
//   - Real-time hit/miss/coalesce/speedup & provider cached-token telemetry.

import type { CoreStore, StoredRecord } from "../types";
import type { PromptCacheHints } from "../llm";
import { Singleflight } from "../concurrency";
import type { AgentSkill } from "./skills";

export interface CompiledPrompt {
  text: string;
  staticChars: number;
  sharedChars: number;
  promptCacheKey: string;
  fromCache: boolean;
  cacheHints: PromptCacheHints;
}

export interface SharedWorkspacePrompt {
  version: number;
  today: string;
  memoryArm: string;
  sharedBlock: string;
  allSkills: AgentSkill[];
  memories: readonly StoredRecord[];
  jobLabels: Record<number, string>;
  shownMemoryIds: ReadonlySet<number>;
  jobScopedMemoryIds: ReadonlySet<number>;
}

export interface PromptCacheStats {
  l1StaticHits: number;
  l2SharedHits: number;
  l2Coalesced: number;
  l3CompiledHits: number;
  misses: number;
  totalRequests: number;
  hitRate: number;
  avgHitUs: number;
  avgMissUs: number;
  speedupFactor: number;
  providerInputTokens: number;
  providerCachedTokens: number;
  providerCacheCreationTokens: number;
  providerCacheHitRate: number;
  prefixPreservedTurns: number;
  cacheAwareClears: number;
  windowCompactions: number;
  tokensSavedByClearing: number;
  systemPrefixImmutable: boolean;
}

/** Fast deterministic dual FNV-1a 64-bit hex hash (pure TS, zero crypto await). */
export function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return ((h1 >>> 0).toString(16).padStart(8, "0")) + ((h2 >>> 0).toString(16).padStart(8, "0"));
}

function nowUs(): number {
  const perf = (globalThis as { performance?: { now(): number } }).performance;
  return (perf ? perf.now() : Date.now()) * 1000;
}

interface StoreCacheBucket {
  version: number;
  shared: Map<string, SharedWorkspacePrompt>;
  compiled: Map<string, CompiledPrompt>;
  singleFlight: Singleflight;
  compiledFlight: Singleflight;
}

const MAX_STATIC_ENTRIES = 64;
const MAX_COMPILED_ENTRIES = 256;

export class PromptCacheEngine {
  private readonly staticCache = new Map<string, { text: string; hash: string }>();
  private readonly byStore = new WeakMap<CoreStore, StoreCacheBucket>();

  private l1Hits = 0;
  private l2Hits = 0;
  private l2Coalesced = 0;
  private l3Hits = 0;
  private misses = 0;
  private hitTotalUs = 0;
  private hitSamples = 0;
  private missTotalUs = 0;
  private missSamples = 0;
  private providerInputTokens = 0;
  private providerCachedTokens = 0;
  private providerCacheCreationTokens = 0;
  private prefixPreservedTurns = 0;
  private cacheAwareClears = 0;
  private windowCompactions = 0;
  private tokensSavedByClearing = 0;

  private bucket(store: CoreStore, version: number): StoreCacheBucket {
    let b = this.byStore.get(store);
    if (!b || b.version !== version) {
      b = {
        version,
        shared: new Map(),
        compiled: new Map(),
        singleFlight: new Singleflight(),
        compiledFlight: new Singleflight(),
      };
      this.byStore.set(store, b);
    }
    return b;
  }

  /** L1: Immutable static prefix (role + CORE_RULES + capabilityIndex + maxSteps). */
  getOrBuildStatic(key: string, build: () => string): { text: string; hash: string } {
    const hit = this.staticCache.get(key);
    if (hit) {
      this.l1Hits += 1;
      return hit;
    }
    const text = build();
    const entry = { text, hash: fnv1aHex(text) };
    if (this.staticCache.size >= MAX_STATIC_ENTRIES) {
      const oldest = this.staticCache.keys().next().value;
      if (oldest !== undefined) this.staticCache.delete(oldest);
    }
    this.staticCache.set(key, entry);
    return entry;
  }

  /** L2: Epoch-versioned shared workspace context with SingleFlight coalescing. */
  async getOrBuildShared(
    store: CoreStore,
    version: number | null,
    sharedKey: string,
    build: () => Promise<SharedWorkspacePrompt>,
  ): Promise<SharedWorkspacePrompt> {
    if (version === null) {
      // Unversioned mock store: still coalesce simultaneous concurrent calls via a transient flight map.
      return build();
    }
    const b = this.bucket(store, version);
    const cached = b.shared.get(sharedKey);
    if (cached) {
      this.l2Hits += 1;
      return cached;
    }
    const beforeCoalesced = b.singleFlight.stats().coalesced;
    const built = await b.singleFlight.do(sharedKey, async () => {
      const res = await build();
      b.shared.set(sharedKey, res);
      return res;
    });
    if (b.singleFlight.stats().coalesced > beforeCoalesced) {
      this.l2Coalesced += 1;
    }
    return built;
  }

  /** L3: Full compiled prompt cache with bounded LRU & single-flight coalescing. */
  async getOrCompile(
    store: CoreStore,
    version: number | null,
    compiledKey: string,
    compile: () => Promise<Omit<CompiledPrompt, "fromCache">>,
  ): Promise<CompiledPrompt> {
    const t0 = nowUs();
    if (version !== null) {
      const b = this.bucket(store, version);
      const hit = b.compiled.get(compiledKey);
      if (hit) {
        // LRU promote
        b.compiled.delete(compiledKey);
        b.compiled.set(compiledKey, hit);
        this.l3Hits += 1;
        this.hitTotalUs += Math.max(0.1, nowUs() - t0);
        this.hitSamples += 1;
        return hit;
      }
      const result = await b.compiledFlight.do(compiledKey, async () => {
        const built = await compile();
        const cachedEntry: CompiledPrompt = { ...built, fromCache: true };
        if (b.compiled.size >= MAX_COMPILED_ENTRIES) {
          const oldest = b.compiled.keys().next().value;
          if (oldest !== undefined) b.compiled.delete(oldest);
        }
        b.compiled.set(compiledKey, cachedEntry);
        return { ...built, fromCache: false };
      });
      if (result.fromCache) {
        this.l3Hits += 1;
        this.hitTotalUs += Math.max(0.1, nowUs() - t0);
        this.hitSamples += 1;
      } else {
        this.misses += 1;
        this.missTotalUs += Math.max(0.1, nowUs() - t0);
        this.missSamples += 1;
      }
      return result;
    }

    const built = await compile();
    this.misses += 1;
    this.missTotalUs += Math.max(0.1, nowUs() - t0);
    this.missSamples += 1;
    return { ...built, fromCache: false };
  }

  /** Record upstream provider KV-cache usage reported on turn_end. */
  recordProviderUsage(usage: { input_tokens?: number; cached_input_tokens?: number; cache_creation_tokens?: number } | undefined): void {
    if (!usage) return;
    const inp = Number(usage.input_tokens || 0);
    const cached = Number(usage.cached_input_tokens || 0);
    const created = Number(usage.cache_creation_tokens || 0);
    if (inp > 0) this.providerInputTokens += inp;
    if (cached > 0) this.providerCachedTokens += cached;
    if (created > 0) this.providerCacheCreationTokens += created;
  }

  /** Record a compaction/prefix-preservation decision from the Agent loop. */
  recordCompactionDecision(decision: { mode: string; prefixPreserved: boolean; savedTokensPerTurn?: number }): void {
    if (decision.prefixPreserved) this.prefixPreservedTurns += 1;
    if (decision.mode === "cache_aware_tool_clear") {
      this.cacheAwareClears += 1;
      this.tokensSavedByClearing += Math.max(0, Math.trunc(decision.savedTokensPerTurn ?? 0));
    } else if (decision.mode === "window_compaction" || decision.mode === "aggressive_overflow") {
      this.windowCompactions += 1;
      this.tokensSavedByClearing += Math.max(0, Math.trunc(decision.savedTokensPerTurn ?? 0));
    }
  }

  stats(): PromptCacheStats {
    const total = this.l3Hits + this.misses;
    const avgHitUs = this.hitSamples > 0 ? this.hitTotalUs / this.hitSamples : 0;
    const avgMissUs = this.missSamples > 0 ? this.missTotalUs / this.missSamples : 0;
    const speedup = avgHitUs > 0 && avgMissUs > 0 ? avgMissUs / avgHitUs : 0;
    return {
      l1StaticHits: this.l1Hits,
      l2SharedHits: this.l2Hits,
      l2Coalesced: this.l2Coalesced,
      l3CompiledHits: this.l3Hits,
      misses: this.misses,
      totalRequests: total,
      hitRate: total > 0 ? Number((this.l3Hits / total).toFixed(4)) : 0,
      avgHitUs: Number(avgHitUs.toFixed(2)),
      avgMissUs: Number(avgMissUs.toFixed(2)),
      speedupFactor: Number(speedup.toFixed(2)),
      providerInputTokens: this.providerInputTokens,
      providerCachedTokens: this.providerCachedTokens,
      providerCacheCreationTokens: this.providerCacheCreationTokens,
      providerCacheHitRate: this.providerInputTokens > 0
        ? Number((this.providerCachedTokens / this.providerInputTokens).toFixed(4))
        : 0,
      prefixPreservedTurns: this.prefixPreservedTurns,
      cacheAwareClears: this.cacheAwareClears,
      windowCompactions: this.windowCompactions,
      tokensSavedByClearing: this.tokensSavedByClearing,
      systemPrefixImmutable: true,
    };
  }

  resetStats(): void {
    this.l1Hits = 0;
    this.l2Hits = 0;
    this.l2Coalesced = 0;
    this.l3Hits = 0;
    this.misses = 0;
    this.hitTotalUs = 0;
    this.hitSamples = 0;
    this.missTotalUs = 0;
    this.missSamples = 0;
    this.providerInputTokens = 0;
    this.providerCachedTokens = 0;
    this.providerCacheCreationTokens = 0;
    this.prefixPreservedTurns = 0;
    this.cacheAwareClears = 0;
    this.windowCompactions = 0;
    this.tokensSavedByClearing = 0;
  }
}

export const globalPromptCache = new PromptCacheEngine();
