import { describe, expect, it } from "vitest";

import { routeAcquisitionSources } from "@offeru/core";

function availability(overrides: Partial<{ enabled: (id: string) => boolean; ready: (id: string) => boolean; consent: boolean; riskLocked: (id: string) => boolean }> = {}) {
  return {
    enabled: () => true,
    ready: () => true,
    consent: true,
    riskLocked: () => false,
    ...overrides,
  } as never;
}

describe("SourceRouter", () => {
  it("keeps explicit sources unchanged", () => {
    expect(routeAcquisitionSources({ source_ids: ["boss", "beisen"], hire_type: "any", include_login_sources: false }, availability())).toEqual(["boss", "beisen"]);
  });

  it("auto-selects public sources and only ready login sources with consent", () => {
    const routes = routeAcquisitionSources(
      { hire_type: "experienced", include_login_sources: true },
      availability({
        enabled: (id) => id !== "job51",
        ready: (id) => id !== "liepin",
        riskLocked: (id) => id === "boss",
      }),
    );
    expect(routes).not.toContain("shixiseng");
    expect(routes).toContain("beisen");
    expect(routes).toContain("ats_greenhouse");
    expect(routes).not.toContain("boss");
    expect(routes).not.toContain("job51");
    expect(routes).not.toContain("liepin");
    expect(routes).toContain("zhilian");
  });

  it("does not auto-add login sources without consent or the include flag", () => {
    const noConsent = routeAcquisitionSources({ hire_type: "any", include_login_sources: true }, availability({ consent: false }));
    expect(noConsent).not.toContain("boss");
    const noFlag = routeAcquisitionSources({ hire_type: "any", include_login_sources: false }, availability());
    expect(noFlag).toEqual(noFlag.filter((id) => !["boss", "zhilian", "job51", "liepin"].includes(id)));
  });

  it("uses the per-intent public mapping and skips Liepin for internships", () => {
    const auto = routeAcquisitionSources({ hire_type: "intern", include_login_sources: true }, availability());
    expect(auto).toContain("shixiseng");
    expect(auto).not.toContain("ats_greenhouse");
    expect(auto).not.toContain("job51");
    expect(auto).not.toContain("liepin");
    const explicit = routeAcquisitionSources({ source_ids: ["liepin"], hire_type: "intern", include_login_sources: true }, availability());
    expect(explicit).toEqual(["liepin"]);
  });
});
