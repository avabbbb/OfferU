import { describe, expect, it } from "vitest";
import { mailConfirmationsOf } from "./api";

const card = (doc_id: number) => ({ doc_id, job_id: null, account: "me@qq.com", to: ["hr@x.com"], cc: [], subject: `S${doc_id}`, attachments: [] });

describe("mailConfirmationsOf", () => {
  it("returns every card when the run asked to send several drafts", () => {
    expect(mailConfirmationsOf({ mail_confirmation: card(1), mail_confirmations: [card(1), card(2)] }).map((c) => c.doc_id)).toEqual([1, 2]);
  });
  it("falls back to the single legacy field and drops duplicates / junk", () => {
    expect(mailConfirmationsOf({ mail_confirmation: card(3) }).map((c) => c.doc_id)).toEqual([3]);
    expect(mailConfirmationsOf({ mail_confirmations: [card(4), card(4), null, { doc_id: "x" }] as never }).map((c) => c.doc_id)).toEqual([4]);
    expect(mailConfirmationsOf(null)).toEqual([]);
    expect(mailConfirmationsOf({})).toEqual([]);
  });
});
