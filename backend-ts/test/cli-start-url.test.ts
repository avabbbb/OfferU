import { describe, expect, it } from "vitest";

import { formatStartWebUrl } from "../src/cli";

describe("formatStartWebUrl (P1-03 / P2-A1-06)", () => {
  it("omits ?port= for the default companion port 8766", () => {
    expect(formatStartWebUrl("https://offeru.avabbbb.com/", 8766, "ABC123")).toBe(
      "https://offeru.avabbbb.com/#/pair/ABC123",
    );
  });

  it("appends ?port=<port> for custom companion ports", () => {
    expect(formatStartWebUrl("https://offeru.avabbbb.com", 18768, "XYZ789")).toBe(
      "https://offeru.avabbbb.com/#/pair/XYZ789?port=18768",
    );
  });

  it("returns base URL with trailing slash when no pairing code is present", () => {
    expect(formatStartWebUrl("https://offeru.avabbbb.com///", 18768)).toBe(
      "https://offeru.avabbbb.com/",
    );
  });
});
