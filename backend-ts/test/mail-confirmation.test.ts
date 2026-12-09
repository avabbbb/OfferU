import { describe, expect, it } from "vitest";
import { mailConfirmationFromMessages } from "@offeru/core";

describe("mailConfirmationFromMessages", () => {
  it("turns a needs_confirmation mail tool result into the chat card payload", () => {
    const messages = [{
      role: "tool",
      name: "mail",
      tool_call_id: "call_1",
      content: JSON.stringify({
        status: "needs_confirmation",
        sent: false,
        doc_id: 23,
        job_id: 22,
        account: "me@qq.com",
        to: ["hr@example.com"],
        cc: [],
        subject: "测试邮件",
        attachments: ["简历.pdf"],
      }),
    }] as any;
    expect(mailConfirmationFromMessages(messages)).toEqual({
      doc_id: 23,
      job_id: 22,
      account: "me@qq.com",
      to: ["hr@example.com"],
      cc: [],
      subject: "测试邮件",
      attachments: ["简历.pdf"],
    });
  });

  it("ignores sent mail and non-mail tool results", () => {
    const sent = [{ role: "tool", name: "mail", tool_call_id: "1", content: JSON.stringify({ status: "sent", doc_id: 23 }) }] as any;
    expect(mailConfirmationFromMessages(sent)).toBeNull();
    const other = [{ role: "tool", name: "get", tool_call_id: "2", content: JSON.stringify({ status: "needs_confirmation", doc_id: 23 }) }] as any;
    expect(mailConfirmationFromMessages(other)).toBeNull();
    expect(mailConfirmationFromMessages([])).toBeNull();
  });
});
