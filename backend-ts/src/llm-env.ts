import { createLlmClient, type LlmClient } from "@offeru/core";
import { DemoMockLlm } from "./demo/mock-llm";

/**
 * Dev fallback only: the companion's model from env until ts/interview-config
 * resolves it from the user's saved config (AppDeps.llm per request).
 *   OFFERU_LLM_BASE_URL, OFFERU_LLM_API_KEY, OFFERU_LLM_MODEL
 *   OFFERU_LLM_FORMAT=anthropic for the Anthropic Messages API
 *   OFFERU_LLM_JSON_MODE=0 for providers that reject response_format.
 *   OFFERU_DEMO_LLM=mock: demo-only scripted model (backend-ts/src/demo/mock-llm.ts), never a default.
 *   OFFERU_DEMO_PROMPT_LOG=<file>: with the mock only, append each prompt as JSONL (demo / test evidence).
 *   OFFERU_DEMO_MOCK_FABRICATE=1: with the mock only, the draft deliberately inflates / invents numbers / stuffs JD keywords (fact-gate demo).
 */
export function llmFromEnv(env: NodeJS.ProcessEnv = process.env): LlmClient | null {
  // 演示闭环：显式 OFFERU_DEMO_LLM=mock 才用确定性脚本模型（产出都标 mock），永远不是默认。
  if (env.OFFERU_DEMO_LLM === "mock") return new DemoMockLlm(env.OFFERU_DEMO_PROMPT_LOG?.trim() || null, env.OFFERU_DEMO_MOCK_FABRICATE === "1");
  const baseUrl = env.OFFERU_LLM_BASE_URL?.trim();
  const model = env.OFFERU_LLM_MODEL?.trim();
  if (!baseUrl || !model) return null;
  return createLlmClient({
    provider: "custom",
    baseUrl,
    model,
    apiKey: env.OFFERU_LLM_API_KEY?.trim() ?? "",
    apiFormat: env.OFFERU_LLM_FORMAT === "anthropic" ? "anthropic" : "openai",
    supportsJsonMode: env.OFFERU_LLM_JSON_MODE !== "0",
  }, { fetch: globalThis.fetch as never });
}
