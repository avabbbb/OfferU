// Draft MIME regression: nodemailer strips Bcc unless keepBcc is set.
// Drafts are stored in the IMAP Drafts folder and must still show every recipient.

import type { MailAccount, OutgoingMail } from "@offeru/core";
import { describe, expect, it } from "vitest";

import { composeDraftMessage } from "../src/routes/companion/mail";

const ACCOUNT: MailAccount = {
  provider: "custom",
  address: "me@example.com",
  password: "secret",
  imap: { host: "imap.example.com", port: 993, secure: true },
  smtp: { host: "smtp.example.com", port: 465, secure: true },
};

describe("desktop mail draft MIME", () => {
  it("keeps Bcc (and Cc) in the raw message written to the Drafts folder", async () => {
    const mail: OutgoingMail = {
      to: ["hr@example.com"],
      cc: ["mentor@example.com"],
      bcc: ["hidden@example.com"],
      subject: "王小明-产品经理实习生",
      text: "您好，附件是我的简历。",
      attachments: [],
    };
    const { raw } = await composeDraftMessage(ACCOUNT, mail);
    const mime = raw.toString("utf8");
    expect(mime).toMatch(/^Bcc: hidden@example\.com\s*$/mi);
    expect(mime).toMatch(/^Cc: mentor@example\.com\s*$/mi);
    expect(mime).toMatch(/^To: hr@example\.com\s*$/mi);
    expect(mime).not.toContain("Bcc: hidden@example.com\r\nBcc:");
  });
});
