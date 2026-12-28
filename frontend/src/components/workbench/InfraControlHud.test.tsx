import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

import { InfraControlHud } from "./InfraControlHud";
import type { InfraTelemetryView } from "@/lib/api";

function telemetry(overrides: Partial<InfraTelemetryView> = {}): InfraTelemetryView {
  return {
    generated_at: "2026-12-26T10:00:00",
    runtime: "node",
    storage: "sqlite",
    is_sample_workspace: false,
    data_sovereignty: { local_only: true, cloud_upload_bytes: 0, record_count: 1, confirmed_evidence_count: 1, undoable_changes_count: 1 },
    kv_cache: {
      measured: false,
      prefix_hit_rate_pct: null,
      system_prefix_immutable: true,
      cache_aware_clears: 0,
      tokens_saved: 0,
      speedup_factor: 1,
      provider_cached_tokens: 0,
    },
    recap: {
      shielded_evidence_count: 1,
      reversible_handles_count: 0,
      compression_ratio: 1,
      estimated_savings_pct: 0,
      sample_graph: { totalTokens: 0, retainedTokens: 0, effectiveBilledTokens: 0, compressionRatio: 1, estimatedSavingsPct: 0 },
    },
    gepa_rsi: { active_specialties: 0, verified_skills: 0, feedback_count: 0, noise_rejection_pct: 0, best_factuality_score: null },
    protocols: { ag_ui_version: "1.0", a2ui_enabled: true, mcp_http_ready: true, mcp_endpoint: "/mcp" },
    capability_layers: { local_free: [], agentic_accelerator: [] },
    ...overrides,
  };
}

afterEach(cleanup);

describe("InfraControlHud honest telemetry", () => {
  it("shows 待采样 / 待评测 / 0% instead of fabricated 91% / 100% on a cold workspace", () => {
    render(<InfraControlHud telemetryOverride={telemetry()} />);
    const trigger = screen.getByTestId("infra-control-hud-trigger");
    expect(trigger.textContent).toContain("KV 待采样");
    expect(trigger.textContent).toContain("省 0%");
    expect(trigger.textContent).not.toContain("91%");
    fireEvent.click(trigger);
    const kvCard = screen.getByTestId("infra-kv-cache-card");
    expect(kvCard.textContent).toContain("待采样");
    expect(kvCard.textContent).not.toContain("91");
    const factuality = screen.getByTestId("infra-factuality-card");
    expect(factuality.textContent).toContain("待评测");
    expect(factuality.textContent).not.toContain("100%");
  });

  it("shows real measured KV hit rate, savings and factuality when observations exist", () => {
    render(<InfraControlHud telemetryOverride={telemetry({
      kv_cache: { measured: true, prefix_hit_rate_pct: 64, system_prefix_immutable: true, cache_aware_clears: 1, tokens_saved: 800, speedup_factor: 2.5, provider_cached_tokens: 600 },
      recap: { shielded_evidence_count: 2, reversible_handles_count: 2, compression_ratio: 3, estimated_savings_pct: 67, sample_graph: { totalTokens: 1200, retainedTokens: 400, effectiveBilledTokens: 400, compressionRatio: 3, estimatedSavingsPct: 67 } },
      gepa_rsi: { active_specialties: 1, verified_skills: 1, feedback_count: 0, noise_rejection_pct: 0, best_factuality_score: 92 },
    })} />);
    const trigger = screen.getByTestId("infra-control-hud-trigger");
    expect(trigger.textContent).toContain("KV 命中 64%");
    expect(trigger.textContent).toContain("省 67%");
    fireEvent.click(trigger);
    expect(screen.getByTestId("infra-kv-cache-card").textContent).toContain("64%");
    expect(screen.getByTestId("infra-factuality-card").textContent).toContain("92%");
  });
});
