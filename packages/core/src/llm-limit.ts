// A shared adaptive concurrency bulkhead for model requests per provider.
//
// Backed by AdaptivePriorityBulkhead (packages/core/src/concurrency.ts):
//   - Per-provider Bulkhead isolation (one slow/throttled provider never blocks another)
//   - O(1) RingDeque Priority Lanes (interactive > normal > background) + Anti-Starvation Aging
//   - AIMD congestion control: smoothly increases concurrency on healthy responses and
//     multiplicatively backs off (x0.5) on upstream HTTP 429 / 503 throttling.
//   - A run waiting on a tool holds no slot.

import { AdaptivePriorityBulkhead, type BulkheadProviderSnapshot, type ConcurrencyPriority } from "./concurrency";
import { LlmHttpError, type ChatRequest, type ChatResult, type LlmChatOptions, type LlmClient, type LlmMessage, type LlmStreamEvent } from "./llm";

/** Concurrent model requests per provider when nothing else is configured. */
export const MODEL_CALLS_PER_PROVIDER = 16;

function isThrottleError(cause: unknown): boolean {
  if (cause instanceof LlmHttpError) return cause.status === 429 || cause.status === 503;
  const msg = cause instanceof Error ? cause.message : String(cause ?? "");
  return /\b(?:429|503)\b|rate[_ -]?limit|too many requests|overloaded/i.test(msg);
}

export class ModelCallLimiter {
  private readonly bulkhead: AdaptivePriorityBulkhead;

  constructor(limit: () => number = () => MODEL_CALLS_PER_PROVIDER, options: { minLimit?: number; agingMs?: number } = {}) {
    this.bulkhead = new AdaptivePriorityBulkhead({
      maxLimit: () => Math.max(1, Math.trunc(limit()) || MODEL_CALLS_PER_PROVIDER),
      minLimit: options.minLimit ?? 1,
      agingMs: options.agingMs ?? 1500,
    });
  }

  /** Wait for a slot (abortable, priority-aware); resolves to the release function (backwards-compatible). */
  async acquire(key: string, signal?: AbortSignal, priority: ConcurrencyPriority = "normal"): Promise<() => void> {
    const permit = await this.bulkhead.acquire(key, { priority, signal });
    return () => permit.release();
  }

  /** Full permit API exposing AIMD success/throttle feedback hooks for adaptive backpressure. */
  acquirePermit(key: string, options: { priority?: ConcurrencyPriority; signal?: AbortSignal } = {}) {
    return this.bulkhead.acquire(key, options);
  }

  /** In flight / waiting, per provider (backwards-compatible status display & tests). */
  snapshot(): Record<string, { active: number; waiting: number }> {
    const raw = this.bulkhead.metrics();
    return Object.fromEntries(Object.entries(raw).map(([key, item]) => [key, { active: item.active, waiting: item.waiting }]));
  }

  /** Extended AIMD & priority queue metrics per provider. */
  metrics(): Record<string, BulkheadProviderSnapshot> {
    return this.bulkhead.metrics();
  }
}

const wrapped = new WeakMap<LlmClient, WeakMap<ModelCallLimiter, Map<ConcurrencyPriority, LlmClient>>>();
/** Clients this module produced, with their limiter: wrapping one again would take two slots per call. */
const limitedBy = new WeakMap<LlmClient, ModelCallLimiter>();

/** The same client, every request going through `limiter` under the provider's key. Stable identity per (client, limiter, priority). */
export function limitLlm(client: LlmClient, limiter: ModelCallLimiter, priority: ConcurrencyPriority = "normal"): LlmClient {
  if (limitedBy.get(client) === limiter) return client;
  let byLimiter = wrapped.get(client);
  if (!byLimiter) wrapped.set(client, (byLimiter = new WeakMap()));
  let byPriority = byLimiter.get(limiter);
  if (!byPriority) byLimiter.set(limiter, (byPriority = new Map()));
  const cached = byPriority.get(priority);
  if (cached) return cached;
  const key = client.provider || "custom";
  // Inherit every other property (metadata, capabilities a client may carry) from the original.
  const limited = Object.create(client) as LlmClient & { chat: LlmClient["chat"] };
  const chat = client.chat.bind(client);
  limited.chat = async (messages: LlmMessage[], options?: LlmChatOptions) => {
    const permit = await limiter.acquirePermit(key, { priority, signal: options?.signal });
    try {
      const result = await chat(messages, options);
      permit.reportSuccess();
      return result;
    } catch (cause) {
      if (isThrottleError(cause)) permit.reportThrottle();
      throw cause;
    } finally {
      permit.release();
    }
  };
  if (client.chatStream) {
    const stream = client.chatStream.bind(client);
    limited.chatStream = async function* (messages: LlmMessage[], options?: LlmChatOptions) {
      const permit = await limiter.acquirePermit(key, { priority, signal: options?.signal });
      try {
        yield* stream(messages, options);
        permit.reportSuccess();
      } catch (cause) {
        if (isThrottleError(cause)) permit.reportThrottle();
        throw cause;
      } finally {
        permit.release();
      }
    };
  }
  if (client.complete) {
    const complete = client.complete.bind(client);
    limited.complete = async (request: ChatRequest): Promise<ChatResult> => {
      const permit = await limiter.acquirePermit(key, { priority, signal: request.signal });
      try {
        const result = await complete(request);
        if (result.errorStatus === 429 || result.errorStatus === 503 || (result.finishReason === "error" && isThrottleError(result.error))) {
          permit.reportThrottle();
        } else {
          permit.reportSuccess();
        }
        return result;
      } catch (cause) {
        if (isThrottleError(cause)) permit.reportThrottle();
        throw cause;
      } finally {
        permit.release();
      }
    };
  }
  if (client.completeStream) {
    const completeStream = client.completeStream.bind(client);
    limited.completeStream = async function* (request: ChatRequest): AsyncIterable<LlmStreamEvent> {
      const permit = await limiter.acquirePermit(key, { priority, signal: request.signal });
      let throttled = false;
      try {
        for await (const ev of completeStream(request)) {
          if (ev.type === "done" && (ev.result.errorStatus === 429 || ev.result.errorStatus === 503 || (ev.result.finishReason === "error" && isThrottleError(ev.result.error)))) {
            throttled = true;
          }
          yield ev;
        }
        if (throttled) permit.reportThrottle();
        else permit.reportSuccess();
      } catch (cause) {
        if (isThrottleError(cause)) permit.reportThrottle();
        throw cause;
      } finally {
        permit.release();
      }
    };
  }
  byPriority.set(priority, limited);
  limitedBy.set(limited, limiter);
  return limited;
}
