import { describe, expect, it } from "vitest";
import type { MailForm, MailProvider } from "@/lib/mailClient";
import { switchMailProvider } from "./MailSettingsPanel";

const qq = { id: "qq", label: "QQ 邮箱", imap: { host: "imap.qq.com", port: 993, secure: true }, smtp: { host: "smtp.qq.com", port: 465, secure: true } } as unknown as MailProvider;
const custom = { id: "custom", label: "其他邮箱", imap: null, smtp: null } as unknown as MailProvider;
const form = (over: Partial<MailForm>): MailForm => ({ provider: "qq", address: "a@example.com", password: "", imap: qq.imap!, smtp: qq.smtp!, ...over } as MailForm);

describe("switchMailProvider", () => {
  it("clears the preset's servers when moving to 其他邮箱", () => {
    const next = switchMailProvider(form({}), custom);
    expect(next.provider).toBe("custom");
    expect(next.imap.host).toBe("");
    expect(next.smtp.host).toBe("");
  });
  it("keeps what the user typed while staying on 其他邮箱, and a preset brings its own", () => {
    const typed = form({ provider: "custom", imap: { host: "mail.corp.test", port: 993, secure: true }, smtp: { host: "smtp.corp.test", port: 465, secure: true } });
    expect(switchMailProvider(typed, custom).imap.host).toBe("mail.corp.test");
    expect(switchMailProvider(typed, qq).imap.host).toBe("imap.qq.com");
  });
});
