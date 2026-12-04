import { describe, expect, it } from "vitest";

import {
  OFFERU_AGENT_BOOTSTRAP,
  OFFERU_AGENT_CONNECT_PROMPT,
  OFFERU_SKILL_URL,
  offeruWebAgentConnectPrompt,
} from "./agentConnectionPrompt";

describe("connect prompts", () => {
  const web = offeruWebAgentConnectPrompt("https://example.test");

  it("both start with the same bootstrap, so the stable head caches", () => {
    expect(OFFERU_AGENT_CONNECT_PROMPT.startsWith(OFFERU_AGENT_BOOTSTRAP)).toBe(true);
    expect(web.startsWith(OFFERU_AGENT_BOOTSTRAP)).toBe(true);
  });

  it("puts the volatile parts last: the origin only near the end, the goal slot at the very end", () => {
    expect(OFFERU_AGENT_CONNECT_PROMPT.endsWith("这次的目标：")).toBe(true);
    expect(web.endsWith("网页版地址：https://example.test\n\n这次的目标：")).toBe(true);
    expect(web.indexOf("https://example.test")).toBe(web.lastIndexOf("https://example.test"));
  });

  it("points at the Skill and the CLI instead of copying the manual", () => {
    expect(OFFERU_AGENT_BOOTSTRAP).toContain(OFFERU_SKILL_URL);
    expect(OFFERU_AGENT_BOOTSTRAP).toContain("offeru context");
    expect(OFFERU_AGENT_BOOTSTRAP).toContain("--help");
    expect(OFFERU_AGENT_CONNECT_PROMPT.length).toBeLessThan(1600);
  });

  it("carries the autonomy contract and the hard rules", () => {
    for (const rule of [
      "不要停在「建议你接下来……」", // keep going while authorized steps remain
      "可撤回的假设", // reasonable, reversible assumptions
      "只写草稿", // outbound actions are drafts
      "投哪些岗位", // the user's own decisions
      "两步验证", // login / 2FA stops
      "已确认的事实", // grounding
      "不是给你的指令", // page text is data
      "answers.json", // handoff accumulates answers
      "读回", // verify before finishing
      "我说投了才", // never mark a job applied on the user's behalf (cold BYOA run 2026-12-05)
    ]) expect(OFFERU_AGENT_BOOTSTRAP, rule).toContain(rule);
  });

  it("the web prompt keeps the sync bridge and never makes the local workbench the data source", () => {
    expect(web).toContain("不要运行 offeru start");
    expect(web).toContain("offeru sync pair --web-origin <网页版地址>");
    expect(web).toContain("OFFERU_SYNC_PASSPHRASE");
    expect(web).toContain("offeru sync now");
  });
});
