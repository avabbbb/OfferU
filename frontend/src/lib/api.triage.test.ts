import { afterEach, describe, expect, it, vi } from "vitest";

import { triageApi } from "./api";

describe("triageApi 时区请求头", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("GET / preview / PUT 都发送 X-OfferU-TZ", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => "{}",
      } as unknown as Response;
    }));
    await triageApi.get();
    await triageApi.preview({ screening_rules: { preferred_cities: [] } });
    await triageApi.saveRules({ screening_rules: { preferred_cities: [] } });
    expect(calls).toHaveLength(3);
    const expectedTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    for (const call of calls) {
      const headers = new Headers(call.init?.headers);
      expect(call.url).toMatch(/\/api\/agent\/triage/);
      if (expectedTz) expect(headers.get("X-OfferU-TZ")).toBe(expectedTz);
      expect(headers.get("Content-Type")).toBe("application/json");
    }
  });
});
