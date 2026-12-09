import { describe, expect, it } from "vitest";
import { inboxTriageNote } from "./api";

describe("inboxTriageNote", () => {
  it("says no model was used for pure rules sync", () => {
    expect(inboxTriageNote({ triage_mode: "deterministic_fallback" })).toContain("未调用模型");
  });
  it("counts the emails the model filled in rules-first mode", () => {
    expect(inboxTriageNote({ triage_mode: "rules_first_ai_fill", progress: { window_days: 90, ai_calls: 2, tokens_used: 20, ai_filled_count: 2 } })).toContain("2 封");
    expect(inboxTriageNote({ triage_mode: "rules_first_ai_fill", progress: { window_days: 90, ai_calls: 0, tokens_used: 0, ai_filled_count: 0 } })).toContain("规则已全部识别");
  });
  it("adds nothing when the backend did not report a mode", () => {
    expect(inboxTriageNote({})).toBe("");
  });
});
