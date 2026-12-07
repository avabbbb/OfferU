import { describe, expect, it } from "vitest";
import { consentAgreement, consentStatus, CONSENT_VERSION, safeRedact, safeRedactText } from "@offeru/core";

describe("safeRedactText on board credentials", () => {
  it("hides login cookies and WAF tokens from the four login boards", () => {
    const raw = [
      "Cookie: wt2=secret-boss; zp_stoken=secret-zhilian",
      "lt_auth=secret-liepin; __zp_stoken__=secret-zp",
    ].join("\n");
    const text = safeRedactText(raw);
    expect(text).not.toContain("secret-boss");
    expect(text).not.toContain("secret-zhilian");
    expect(text).not.toContain("secret-liepin");
    expect(text).not.toContain("secret-zp");
  });

  it("redacts standalone cookie objects whose keys normalize with digits", () => {
    const redacted = safeRedact({
      wt2: "secret-wt2",
      UniqueKey: "secret-unique",
      acw_sc__v2: "secret-acw",
      zp_passport: "secret-passport",
      "51job": "secret-51job",
    }) as Record<string, string>;
    expect(Object.values(redacted).join(" ")).not.toContain("secret-");
  });

  it("still leaves ordinary job text alone", () => {
    expect(safeRedactText("字节跳动 上海 AI 算法实习 200-300/天")).toBe("字节跳动 上海 AI 算法实习 200-300/天");
  });

  it("invalidates the old BOSS/小红书-only consent", () => {
    expect(CONSENT_VERSION).toBe("2026-12-05");
    expect(consentStatus({ version: "2026-11-03", agreed_at: "2026-11-20T00:00:00.000Z" }).agreed).toBe(false);
    expect(() => consentAgreement("2026-11-03", "2026-12-06T00:00:00.000Z")).toThrow(/条款已更新/);
  });
});
