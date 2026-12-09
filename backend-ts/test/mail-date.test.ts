import { afterEach, describe, expect, it } from "vitest";
import {
  classifyEmailDeterministically,
  formatUtcOffset,
  mailLocalDate,
  mailZoneOffsetMinutes,
  setUserTimeZone,
  validateEventAt,
} from "@offeru/core";

afterEach(() => setUserTimeZone(null));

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

  it("defaults to the user's zone (profile.timezone → setUserTimeZone), not Asia/Shanghai", () => {
    setUserTimeZone("Europe/London");
    expect(mailLocalDate("2026-11-25T02:00:00.000Z")?.iso).toBe("2026-11-25T02:00");
    setUserTimeZone("Asia/Shanghai");
    expect(mailLocalDate("2026-11-25T02:00:00.000Z")?.iso).toBe("2026-11-25T10:00");
  });

  it("returns null for missing or invalid dates", () => {
    expect(mailLocalDate(null)).toBeNull();
    expect(mailLocalDate("not-a-date")).toBeNull();
  });
});

describe("event time zones follow profile.timezone", () => {
  it("parses offsets and the abbreviations recruiting mail writes", () => {
    expect(mailZoneOffsetMinutes("UTC+8")).toBe(480);
    expect(mailZoneOffsetMinutes("GMT-05:30")).toBe(-330);
    expect(mailZoneOffsetMinutes("北京时间")).toBe(480);
    expect(mailZoneOffsetMinutes("pst")).toBe(-480);
    expect(mailZoneOffsetMinutes("Asia/Tokyo")).toBeNull();
    expect(formatUtcOffset(480)).toBe("UTC+08:00");
    expect(formatUtcOffset(-330)).toBe("UTC-05:30");
  });

  it("a bare time in the mail stays the user's wall clock (no hidden UTC+8 assumption)", () => {
    setUserTimeZone("America/Los_Angeles");
    const parsed = classifyEmailDeterministically({
      id: "1", from: "DemoCo 招聘 <hr@democo.com>", subject: "【DemoCo】产品实习生一面邀约",
      date: "2026-12-01T02:00:00.000Z", text: "邀请您于 2026年12月12日 下午3:00 参加视频面试", html: null,
    }, "2026");
    expect(parsed.event_at).toBe("2026-12-12T15:00");
    expect(parsed.event_timezone).toBeNull();
    expect(validateEventAt(parsed.event_at, "2026-12-01T02:00:00.000Z", parsed.event_timezone).value).toBe("2026-12-12T15:00");
  });

  it("a named zone is converted into the user's zone, whichever it is", () => {
    const email = {
      id: "2", from: "Stripe Recruiting <recruiting@stripe.com>", subject: "Interview Invitation - SWE Intern",
      date: "2026-12-01T02:00:00.000Z", text: "We invite you to a technical interview on Dec 6, 2026 at 10:00 AM PST.", html: null,
    };
    const parsed = classifyEmailDeterministically(email, "2026");
    expect(parsed.event_at).toBe("2026-12-06T10:00");
    expect(parsed.event_timezone).toBe("UTC-08:00");
    setUserTimeZone("Asia/Shanghai");
    expect(validateEventAt(parsed.event_at, email.date, parsed.event_timezone).value).toBe("2026-12-07T02:00");
    setUserTimeZone("America/Los_Angeles");
    expect(validateEventAt(parsed.event_at, email.date, parsed.event_timezone).value).toBe("2026-12-06T10:00");
    setUserTimeZone("Europe/London");
    expect(validateEventAt(parsed.event_at, email.date, parsed.event_timezone).value).toBe("2026-12-06T18:00");
    // The model may answer with an abbreviation or an IANA name; both convert.
    setUserTimeZone("Asia/Shanghai");
    expect(validateEventAt("2026-12-06T10:00", email.date, "PST").value).toBe("2026-12-07T02:00");
    expect(validateEventAt("2026-12-06T10:00", email.date, "America/Los_Angeles").value).toBe("2026-12-07T02:00");
  });
});
