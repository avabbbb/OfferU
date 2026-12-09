import { describe, expect, it } from "vitest";
import { mailLocalDate } from "@offeru/core";

describe("mailLocalDate", () => {
  it("crosses midnight correctly in the user's timezone and includes the weekday", () => {
    expect(mailLocalDate("2026-11-24T23:30:00.000Z", "Asia/Shanghai")).toEqual({
      iso: "2026-11-25T07:30",
      label: "2026-11-25 07:30 周三",
      timezone: "Asia/Shanghai",
    });
  });

  it("uses the requested timezone instead of hardcoding UTC+8", () => {
    expect(mailLocalDate("2026-11-24T23:30:00.000Z", "America/Los_Angeles")?.iso).toBe("2026-11-24T15:30");
  });

  it("returns null for missing or invalid dates", () => {
    expect(mailLocalDate(null)).toBeNull();
    expect(mailLocalDate("not-a-date")).toBeNull();
  });
});
