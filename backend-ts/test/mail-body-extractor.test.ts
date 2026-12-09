import { describe, expect, it } from "vitest";
import {
  extractMailBody,
  extractMailLinks,
  htmlToText,
  parseCalendarInvite,
  selectMailBody,
  splitQuotedBody,
} from "@offeru/core";

import { pageUids, parseMailSource } from "../src/routes/companion/mail";

describe("mail body extractor", () => {
  it("keeps HTML table key/value rows readable", () => {
    const text = htmlToText(
      '<table><tr><td>面试时间</td><td>2026-10-20 14:00</td></tr>'
      + '<tr><td>会议链接</td><td><a href="https://meeting.tencent.com/dm/x">点击进入</a></td></tr></table>',
    );
    expect(text).toContain("面试时间 | 2026-10-20 14:00");
    expect(text).toContain("会议链接 | 点击进入");
  });

  it("splits the latest author text from a quoted reply chain", () => {
    const split = splitQuotedBody(
      "您好，面试改到 2026-10-25 15:00。\n\nOn 2026-10-20, HR <hr@example.com> wrote:\n> 原面试时间：2026-10-20 14:00\n> 地点：北京",
    );
    expect(split.latest).toContain("2026-10-25");
    expect(split.latest).not.toContain("2026-10-20");
    expect(split.quoted[0]).toContain("2026-10-20 14:00");
  });

  it("keeps a bare multi-line > quote chain intact", () => {
    const text = "您好，面试改到 10 月 25 日 15:00。\n\n> 原面试时间：2026-10-20 14:00\n> 地点：北京\n> 面试官：张老师";
    const split = splitQuotedBody(text);
    expect(split.latest).toContain("10 月 25 日");
    expect(split.quoted).toHaveLength(1);
    expect(split.quoted[0]).toContain("2026-10-20 14:00");
    expect(split.quoted[0]).toContain("地点：北京");
    expect(split.quoted[0]).toContain("面试官：张老师");

    const included = extractMailBody({ text, include_quoted: true });
    expect(included.has_quoted).toBe(true);
    expect(included.quoted_preview).toContain("面试官：张老师");
    expect(included.payload).toContain("--- 历史引用 ---");
    expect(included.payload).toContain("2026-10-20 14:00");
  });

  it("returns author text after an inline > quote to the latest message", () => {
    const text = "您好，感谢回复。\n> 熟悉 TypeScript 和 React\n另外，面试时间改到 2026-10-25 15:00，会议链接 https://meeting.tencent.com/dm/new\n谢谢";
    const split = splitQuotedBody(text);
    expect(split.latest).toContain("另外，面试时间改到");
    expect(split.latest).toContain("谢谢");
    expect(split.latest).not.toContain("熟悉 TypeScript");
    expect(split.quoted[0]).toContain("熟悉 TypeScript");

    const extraction = extractMailBody({ text });
    expect(extraction.payload).toContain("2026-10-25 15:00");
    expect(extraction.links.map((item) => item.url)).toContain("https://meeting.tencent.com/dm/new");
  });

  it("does not promote a quote-only body to the latest message", () => {
    const extraction = extractMailBody({ text: "> 旧面试时间：2026-10-20 14:00\n> 地点：北京" });
    expect(extraction.latest_message).toBe("");
    expect(extraction.payload).toBe("");
    expect(extraction.quoted_preview).toContain("2026-10-20 14:00");
    expect(extraction.body_coverage).toBe("preview_only");
  });

  it("keeps a long message's tail and meeting link, then escalates the omitted middle on demand", () => {
    const head = `您好，这是面试通知。${"请提前准备。".repeat(40)}`;
    const middle = Array.from({ length: 70 }, (_, index) => `公司介绍第 ${index} 段：${"宣传".repeat(60)}`).join("\n\n");
    const marker = `结尾信号：面试时间 2026-10-20 14:00，腾讯会议 https://meeting.tencent.com/dm/abc`;
    const text = `${head}\n\n${middle}\n\n${marker}`;
    expect(text.length).toBeGreaterThan(6_000);

    const smart = extractMailBody({ text, policy: "smart" });
    expect(smart.latest_message).toBe(text);
    expect(smart.body_coverage).toBe("sectioned");
    expect(smart.can_escalate).toBe(true);
    expect(smart.payload.length).toBeLessThanOrEqual(8_000);
    expect(smart.payload).toContain("2026-10-20 14:00");
    expect(smart.payload).toContain("https://meeting.tencent.com/dm/abc");

    const escalated = extractMailBody({ text, policy: "smart", escalated: true });
    expect(escalated.body_coverage).toBe("escalated_full");
    expect(escalated.payload.length).toBeGreaterThan(smart.payload.length);
    expect(escalated.payload).toContain("公司介绍第 35 段");
    expect(escalated.can_escalate).toBe(false);
  });

  it("honours the compact / full budgets", () => {
    const text = "宣传".repeat(20_000);
    expect(selectMailBody(text, "compact").payload.length).toBeLessThanOrEqual(3_600);
    expect(selectMailBody(text, "full").payload.length).toBeLessThanOrEqual(24_000);
    expect(selectMailBody("短邮件", "smart")).toEqual({ payload: "短邮件", coverage: "full", omitted: 0 });
  });

  it("parses .ics method / timezone / meeting URL and CANCEL", () => {
    const invite = parseCalendarInvite([
      "BEGIN:VCALENDAR",
      "METHOD:CANCEL",
      "BEGIN:VEVENT",
      "STATUS:CANCELLED",
      "SUMMARY:二面",
      "DTSTART;TZID=Asia/Shanghai:20261025T150000",
      "DTEND;TZID=Asia/Shanghai:20261025T160000",
      "LOCATION:腾讯会议",
      "DESCRIPTION:会议链接 https://meeting.tencent.com/dm/abc",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n"));
    expect(invite).toMatchObject({
      method: "CANCEL",
      status: "CANCELLED",
      summary: "二面",
      start: "2026-10-25T15:00",
      start_timezone: "Asia/Shanghai",
      end: "2026-10-25T16:00",
      url: "https://meeting.tencent.com/dm/abc",
    });
  });

  it("keeps a real HTML-only MIME body for the table/hidden-preview converter", async () => {
    const source = Buffer.from([
      "MIME-Version: 1.0",
      "Content-Type: text/html; charset=utf-8",
      "Subject: 面试通知",
      "From: HR <hr@example.com>",
      "To: me@example.com",
      "Date: Tue, 20 Oct 2026 10:00:00 +0800",
      "Message-ID: <html-only-1@example.com>",
      "",
      '<html><body><table><tr><td>面试时间</td><td>2026-10-20 14:00</td></tr></table>'
      + '<div style="display:none">隐藏预览：请忽略</div>'
      + '<p>会议链接 <a href="https://meeting.tencent.com/dm/x">点击进入</a></p></body></html>',
    ].join("\r\n"));
    const message = await parseMailSource("1", source);
    expect(message.message_id).toBe("<html-only-1@example.com>");
    expect(message.text).toBe("");
    expect(message.html).toContain("面试时间");

    const extraction = extractMailBody({ text: message.text, html: message.html });
    expect(extraction.payload).toContain("面试时间 | 2026-10-20 14:00");
    expect(extraction.payload).toContain("点击进入");
    expect(extraction.payload).not.toContain("隐藏预览");
    expect(extraction.links.map((item) => item.url)).toContain("https://meeting.tencent.com/dm/x");
  });

  it("records attachment metadata without reading the file body", () => {
    const extraction = extractMailBody({
      text: "请查收附件。",
      attachments: [{ filename: "简历.pdf", content_type: "application/pdf", size_bytes: 123_456 }],
    });
    expect(extraction.attachments).toEqual([{ filename: "简历.pdf", content_type: "application/pdf", size_bytes: 123_456 }]);
    expect(extraction.payload).toBe("请查收附件。");
    expect(JSON.stringify(extraction)).not.toContain("PDF-CONTENT");
  });

  it("drops image / unsubscribe / tracking links and classifies the rest", () => {
    const links = extractMailLinks(
      "退订 https://example.com/unsubscribe 图片 https://example.com/logo.png 会议 https://meeting.tencent.com/dm/1 笔试 https://exam.example.com/t/2",
      '<a href="https://jobs.example.com/apply">投递门户</a>',
    );
    expect(links.map((item) => item.url)).toEqual([
      "https://meeting.tencent.com/dm/1",
      "https://exam.example.com/t/2",
      "https://jobs.example.com/apply",
    ]);
    expect(links.map((item) => item.kind)).toEqual(["meeting", "assessment", "portal"]);
  });
});

describe("UID paging", () => {
  const all = Array.from({ length: 120 }, (_, index) => index + 1);

  it("walks forward with afterUid in ascending order", () => {
    const first = pageUids(all, { afterUid: 100, max: 10 });
    expect(first.page).toEqual([101, 102, 103, 104, 105, 106, 107, 108, 109, 110]);
    expect(first.next_after_uid).toBe(110);
    expect(first.has_more).toBe(true);

    const second = pageUids(all, { afterUid: 110, max: 10 });
    expect(second.page).toEqual([111, 112, 113, 114, 115, 116, 117, 118, 119, 120]);
    expect(second.has_more).toBe(false);
  });

  it("walks backward with beforeUid in descending order", () => {
    const page = pageUids(all, { beforeUid: 11, max: 5 });
    expect(page.page).toEqual([10, 9, 8, 7, 6]);
    expect(page.next_before_uid).toBe(6);
    expect(page.has_more).toBe(true);
  });
});

describe("mail body extractor review regressions", () => {
  it("splits a long bare-quote body in linear time and caps the input", () => {
    const text = "> q\na\n".repeat(20_000);
    const started = performance.now();
    const split = splitQuotedBody(text);
    expect(performance.now() - started).toBeLessThan(200);
    expect(split.quoted).toHaveLength(2);
    expect(split.latest.length).toBeLessThanOrEqual(64 * 1024);
    expect(splitQuotedBody("最新\n> 旧1\n\n> 旧2\n作者补充\n\nOn Mon, HR wrote:\n> 更旧")).toEqual({ latest: "最新\n作者补充", quoted: ["旧1\n\n旧2", "On Mon, HR wrote:\n更旧"] });
  });

  it("keeps htmlToText fast on pathological attributes", () => {
    const started = performance.now();
    htmlToText(`<a ${" style='x'".repeat(20_000)}`);
    htmlToText(`<div style="display:none">${"<div>".repeat(30_000)}`);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("does not glue Chinese text or full-width punctuation to a URL", () => {
    for (const text of ["会议链接：https://meeting.tencent.com/dm/AbCd12请准时参加！", "链接 https://meeting.tencent.com/dm/AbCd12！谢谢", "链接：https://meeting.tencent.com/dm/AbCd12、密码1234", "链接(https://meeting.tencent.com/dm/AbCd12)。"]) {
      expect(extractMailLinks(text, null).map((item) => item.url)).toEqual(["https://meeting.tencent.com/dm/AbCd12"]);
    }
    const invite = parseCalendarInvite("BEGIN:VCALENDAR\nBEGIN:VEVENT\nDESCRIPTION:入会链接：https://meeting.tencent.com/dm/AbCd12请准时\nEND:VEVENT\nEND:VCALENDAR");
    expect(invite?.url).toBe("https://meeting.tencent.com/dm/AbCd12");
  });

  it("keeps author text after a non-reply blockquote, cuts at a reply one", () => {
    const html = "<p>恭喜通过初面！</p><blockquote>温馨提示：请携带身份证</blockquote><p>二面时间：2026-12-10 14:00，腾讯会议 https://meeting.tencent.com/dm/xyz</p>";
    const kept = extractMailBody({ html });
    expect(kept.latest_message).toContain("二面时间：2026-12-10 14:00");
    expect(kept.links.map((item) => item.url)).toEqual(["https://meeting.tencent.com/dm/xyz"]);
    for (const reply of ['<blockquote type="cite">', '<blockquote class="gmail_quote">']) {
      const cut = extractMailBody({ html: `<p>新的安排见附件。</p>${reply}<p>旧时间：2026-12-01 10:00</p></blockquote>` });
      expect(cut.latest_message).not.toContain("旧时间");
      expect(cut.has_quoted).toBe(true);
    }
    const lead = extractMailBody({ html: "<p>好的，收到。</p><div>在 2026年12月1日 HR 写道：</div><blockquote><p>旧时间：2026-12-01 10:00</p></blockquote>" });
    expect(lead.latest_message).not.toContain("旧时间");
  });
});
