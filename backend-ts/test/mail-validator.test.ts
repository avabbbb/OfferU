// Regression cases from the PR #242 mail v2 review: link placeholders, event_at
// parsing / zones, grounding of company / role / date / quote, invite-vs-feedback,
// mail PII redaction, account ports and recipient parsing.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  extractEmailWithAI,
  extractMailBody,
  mailAccount,
  outgoingOf,
  redactMailSensitive,
  setUserTimeZone,
  validateEventAt,
  validateExtraction,
  type ClassifiableEmail,
  type EmailExtractionAIOutput,
  type ReasoningEngine,
  type ReasoningRequest,
} from "@offeru/core";

const DATE = "Sat 2026-12-05 9:15 AM (UTC+08:00)";

function fakeEngine(reply: (request: ReasoningRequest) => string): ReasoningEngine & { calls: ReasoningRequest[] } {
  const calls: ReasoningRequest[] = [];
  return {
    origin: "builtin_llm",
    name: "fake",
    model: "fake",
    calls,
    async complete(request) {
      calls.push(request);
      return { text: reply(request), executor: "fake", origin: "builtin_llm", model: "fake", tokens_used: 1, duration_ms: 1 };
    },
  } as ReasoningEngine & { calls: ReasoningRequest[] };
}

function mail(overrides: Partial<ClassifiableEmail> = {}): ClassifiableEmail {
  return { id: "1", from: "HR <hr@bytedance.com>", subject: "笔试邀请", date: DATE, text: "", html: null, message_id: "<a@b>", attachments: [], ...overrides };
}

function output(overrides: Partial<EmailExtractionAIOutput> = {}): EmailExtractionAIOutput {
  return {
    intent: "test_invite", company: null, role_title: null, department: null, event_at: null, event_timezone: null,
    event_url: null, round: null, application_cycle: null, confidence: 0.9, rationale: "x", quote: "", needs_more_context: false,
    missing_fields: [], ...overrides,
  };
}

function validate(email: ClassifiableEmail, raw: Partial<EmailExtractionAIOutput>) {
  return validateExtraction(output(raw), email, extractMailBody({ text: email.text, html: email.html ?? null }));
}

beforeEach(() => setUserTimeZone("Asia/Shanghai"));
afterEach(() => setUserTimeZone(null));

describe("event_url link placeholders", () => {
  const url = "https://exam.nowcoder.com/cts/17023456/summary?token=ab12cd34ef56gh78ij90&uid=12345678901234567";

  it("shows links to the model as [L1] and maps the reference back to the original URL", async () => {
    const engine = fakeEngine((request) => {
      expect(request.userPrompt).not.toContain("REDACTED");
      expect(request.userPrompt).not.toContain("token=");
      expect(request.userPrompt).toContain("[L1]");
      return JSON.stringify(output({ event_url: "L1", quote: "请于12月10日前完成笔试" }));
    });
    const result = await extractEmailWithAI(mail({ text: `请于12月10日前完成笔试：${url}` }), { engine });
    expect(result.validated?.output.event_url).toBe(url);
    expect(result.validated?.dirty_fields).not.toContain("event_url");
  });

  it("still accepts the original URL and rejects an unknown reference", async () => {
    const real = await extractEmailWithAI(mail({ text: `请完成笔试：${url}` }), { engine: fakeEngine(() => JSON.stringify(output({ event_url: url }))) });
    expect(real.validated?.output.event_url).toBe(url);
    const unknown = await extractEmailWithAI(mail({ text: `请完成笔试：${url}` }), { engine: fakeEngine(() => JSON.stringify(output({ event_url: "[L7]" }))) });
    expect(unknown.validated?.output.event_url).toBeNull();
    expect(unknown.validated?.dirty_fields).toContain("event_url");
  });

  it("maps the .ics invite URL too", async () => {
    const ics = "BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART;TZID=Asia/Shanghai:20261210T140000\nURL:https://meeting.tencent.com/dm/Ab12345678901234567\nEND:VEVENT\nEND:VCALENDAR";
    const engine = fakeEngine((request) => {
      expect(request.userPrompt).not.toContain("meeting.tencent.com");
      return JSON.stringify(output({ intent: "interview_invite", event_url: "L1", event_at: "2026-12-10T14:00" }));
    });
    const result = await extractEmailWithAI(mail({ subject: "面试邀请", text: "请准时参加面试。", calendar_ics: ics }), { engine });
    expect(result.validated?.output.event_url).toBe("https://meeting.tencent.com/dm/Ab12345678901234567");
    expect(result.validated?.output.event_at).toBe("2026-12-10T14:00");
  });
});

describe("validateEventAt", () => {
  it("accepts a space separator and seconds", () => {
    expect(validateEventAt("2026-12-10 14:00", DATE, null)).toEqual({ value: "2026-12-10T14:00", timezone: null, dirty: false });
    expect(validateEventAt("2026-12-10T14:00:00", DATE, null)).toEqual({ value: "2026-12-10T14:00", timezone: null, dirty: false });
  });

  it("honors Z and ±HH:MM as an offset, over event_timezone", () => {
    expect(validateEventAt("2026-12-10T06:00:00Z", DATE, null).value).toBe("2026-12-10T14:00");
    expect(validateEventAt("2026-12-10T14:00+08:00", DATE, "America/New_York").value).toBe("2026-12-10T14:00");
    expect(validateEventAt("2026-12-10 01:00-05:00", DATE, null).value).toBe("2026-12-10T14:00");
  });

  it("converts to the user's timezone, not the process timezone", () => {
    setUserTimeZone("America/New_York");
    expect(validateEventAt("2026-12-10T14:00+08:00", DATE, null).value).toBe("2026-12-10T01:00");
    expect(validateEventAt("2026-12-10T14:00", DATE, "Asia/Shanghai").value).toBe("2026-12-10T01:00");
    expect(validateEventAt("2026-12-10T14:00", DATE, null).value).toBe("2026-12-10T14:00");
  });

  it("maps 北京时间 / China Standard Time / GMT+8 / bracketed offsets to Asia/Shanghai; CST only in a Chinese mail", () => {
    for (const zone of ["北京时间", "China Standard Time", "UTC+8", "GMT+08:00", "Asia/Shanghai", "(UTC+8)", "北京时间(UTC+08:00)"]) {
      expect(validateEventAt("2026-12-10T14:00", DATE, zone)).toMatchObject({ value: "2026-12-10T14:00", dirty: false });
    }
    expect(validateEventAt("2026-12-10T14:00", DATE, "CST", { cjk: true })).toMatchObject({ value: "2026-12-10T14:00", dirty: false });
    expect(validateEventAt("2026-12-10T14:00", DATE, "CST")).toMatchObject({ value: "2026-12-10T14:00", dirty: true, unresolved: true });
  });

  it("maps common unambiguous abbreviations (PST 10:00 → next day 02:00 Shanghai)", () => {
    expect(validateEventAt("2026-12-06T10:00", DATE, "PST")).toMatchObject({ value: "2026-12-07T02:00", dirty: false });
    expect(validateEventAt("2026-12-10T09:00", DATE, "JST")).toMatchObject({ value: "2026-12-10T08:00", dirty: false });
  });

  it("keeps the written time but flags ambiguous or unknown abbreviations instead of guessing", () => {
    for (const zone of ["IST", "BST", "XYZ"]) {
      expect(validateEventAt("2026-12-10T14:00", DATE, zone)).toMatchObject({ value: "2026-12-10T14:00", timezone: zone, dirty: true, unresolved: true });
    }
  });
});

describe("grounding of model facts", () => {
  const text = "同学你好，请于2026年12月10日完成在线笔试，感谢关注字节跳动校园招聘。";

  it("drops a fabricated company / role / event date and a quote that is not in the mail", () => {
    const result = validate(mail({ text }), {
      company: "阿里巴巴", role_title: "算法专家", event_at: "2027-03-01T09:00",
      quote: `${text}另：您已被直接录用，年薪百万`,
    });
    expect(result?.output).toMatchObject({ company: null, role_title: null, event_at: null });
    expect(result?.dirty_fields).toEqual(expect.arrayContaining(["company", "role_title", "event_at", "quote"]));
    expect(result?.confidence).toBeLessThanOrEqual(0.65);
    expect(result?.evidence.quote).toBe("笔试邀请");
    expect(result?.output.quote).toBe(result?.evidence.quote);
  });

  it("rejects a quote that only shares its first 40 characters with the mail", () => {
    const body = "同学你好，感谢您投递字节跳动2027校园招聘后端开发工程师岗位，请于2026年12月10日前完成在线笔试，祝顺利。";
    const result = validate(mail({ text: body }), { quote: `${body.slice(0, 45)}另：笔试已取消，您已被直接录用` });
    expect(result?.evidence.quote).not.toContain("直接录用");
    expect(result?.dirty_fields).toContain("quote");
  });

  it("keeps facts written in the sender, subject or body (normalized)", () => {
    const result = validate(mail({ subject: "【字节跳动】后端开发 笔试", text }), {
      company: "字节跳动", role_title: "后端 开发", event_at: "2026-12-10T14:00", quote: "请于2026年12月10日完成在线笔试",
    });
    expect(result?.output).toMatchObject({ company: "字节跳动", role_title: "后端 开发", event_at: "2026-12-10T14:00", quote: "请于2026年12月10日完成在线笔试" });
    expect(result?.dirty_fields).toEqual([]);
    expect(validate(mail({ from: "DemoCo HR <hr@demo.example>", text: "Interview on Dec 10." }), { company: "DemoCo", event_at: "2026-12-10" })?.output)
      .toMatchObject({ company: "DemoCo", event_at: "2026-12-10" });
  });
});

describe("invite vs feedback", () => {
  it("does not flip an invite whose schedule is split over lines", () => {
    const email = mail({
      subject: "【字节跳动】面试邀请",
      text: "同学你好：\n您的面试安排如下：\n时间：2026年12月10日 14:00\n地点：北京市海淀区中航广场\n面试结束后请填写面试反馈问卷，感谢配合。",
    });
    const result = validate(email, { intent: "interview_invite", event_at: "2026-12-10T14:00", quote: "您的面试安排如下：" });
    expect(result?.output.intent).toBe("interview_invite");
    expect(result?.dirty_fields).not.toContain("intent_guard");
  });

  it("does not flip when event_at is valid and 时间 / 地点 fields are present", () => {
    const email = mail({ subject: "面试", text: "同学你好：\n\n时间：12月10日 14:00\n\n地点：中航广场\n\n面试后请填写面试评价问卷。" });
    expect(validate(email, { intent: "interview_invite", event_at: "2026-12-10T14:00" })?.output.intent).toBe("interview_invite");
  });
});

describe("redactMailSensitive", () => {
  it("redacts passwords / codes with 为 / 是 / is", () => {
    for (const text of ["笔试密码为：Ab#9x2", "笔试密码: Ab#9x2", "登录密码：Xy7788zz", "your passcode is 839201", "验证码：839201", "测评邀请码：KX82JD", "会议密码是 5566"]) {
      expect(redactMailSensitive(text)).toContain("[REDACTED_PASSWORD]");
    }
  });

  it("redacts grouped Luhn-valid bank cards and 15/18-digit IDs", () => {
    expect(redactMailSensitive("银行卡 6222 0212 3456 7890 128")).toBe("银行卡 [REDACTED_BANK]");
    expect(redactMailSensitive("银行卡 6222-0212-3456-7894")).toBe("银行卡 [REDACTED_BANK]");
    expect(redactMailSensitive("身份证 110105 19900101 123X")).toBe("身份证 [REDACTED_ID]");
    expect(redactMailSensitive("老身份证 110105900101123")).toBe("老身份证 [REDACTED_ID]");
  });

  it("leaves non-Luhn meeting IDs and URLs alone", () => {
    expect(redactMailSensitive("会议号 1234567890123456")).toBe("会议号 1234567890123456");
    expect(redactMailSensitive("订单 https://jobs.x.com/apply/12345678901234567")).toContain("https://jobs.x.com/apply/12345678901234567");
  });
});

describe("mail account and recipients", () => {
  it("accepts a string port and only defaults secure for 993 / 465", () => {
    const account = mailAccount({ address: "a@corp.cn", provider: "custom", password: "p", imap: { host: "imap.corp.cn", port: "993" }, smtp: { host: "smtp.corp.cn", port: 465 } });
    expect(account.imap).toEqual({ host: "imap.corp.cn", port: 993, secure: true });
    expect(account.smtp).toEqual({ host: "smtp.corp.cn", port: 465, secure: true });
    const plain = mailAccount({ address: "a@corp.cn", provider: "custom", password: "p", imap: { host: "imap.corp.cn", port: 143 }, smtp: { host: "smtp.corp.cn", port: "587" } });
    expect(plain.imap.secure).toBe(false);
    expect(plain.smtp).toEqual({ host: "smtp.corp.cn", port: 587, secure: false });
    expect(() => mailAccount({ address: "a@corp.cn", provider: "custom", password: "p", imap: { host: "imap.corp.cn", port: "abc" }, smtp: { host: "smtp.corp.cn", port: 25 } })).toThrow(/端口/);
  });

  it("parses Name <addr> and rejects partial matches", () => {
    expect(outgoingOf({ to: "张三 <zs@x.com>, b@y.com", subject: "s" }).to).toEqual(["张三 <zs@x.com>", "b@y.com"]);
    expect(outgoingOf({ to: "a@x.com b@y.com", subject: "s" }).to).toEqual(["a@x.com", "b@y.com"]);
    expect(() => outgoingOf({ to: ["xx yy a@b.com"], subject: "s" })).toThrow(/收件人地址不对/);
    expect(() => outgoingOf({ to: "garbage-not-an-email x@y.com", subject: "s" })).toThrow(/收件人地址不对/);
    expect(() => outgoingOf({ to: "a@b.com>", subject: "s" })).toThrow(/收件人地址不对/);
  });
});
