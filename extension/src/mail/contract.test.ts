import { describe, expect, it } from "vitest";
import { parseComposeRequest } from "./contract";

describe("confirmation card → webmail recipients", () => {
  const draft = { provider: "gmail", to: "hr@example.com", subject: "申请", body: "附件见简历" };
  it("keeps private recipients out of visible fields", () => {
    const result = parseComposeRequest({ ...draft, cc: [" team@example.com "], bcc: [" hidden@example.com "] });
    expect(result).toEqual({ ok: true, value: { ...draft, cc: ["team@example.com"], bcc: ["hidden@example.com"], attachment: null } });
  });
  it("blocks the whole compose request when a private address is invalid", () => {
    expect(parseComposeRequest({ ...draft, bcc: ["valid@example.com", "invalid"] })).toMatchObject({ ok: false });
  });
});
