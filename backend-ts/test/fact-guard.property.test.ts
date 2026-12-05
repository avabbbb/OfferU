// Property tests for the shared fact guard (resume bullets, HR greetings, application answers).
// Bug history: 057cd19 / 2026-12-04 — a bare "35" in "35 个客户" licensed "GMV 提升 35%";
// 1ef15f4 / fda8535 — "主导" in another project or under negation licensed an inflated claim.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { ungroundedClaims } from "@offeru/core";

const num = fc.integer({ min: 2, max: 9999 }).map(String);
const UNITS = ["%", "倍", "万", "个", "人", "次", "家", "条", "项", "篇"] as const;
const SAME: Record<string, string> = { 名: "人", 位: "人", 场: "次" };
const canon = (u: string) => SAME[u] ?? u;
const name = fc.stringMatching(/^[a-z][a-z]{3,7}$/);
const flags = (claim: string, evidence: string) => {
  const r = ungroundedClaims(claim, evidence);
  return [...r.metrics, ...r.inflated];
};

describe("fact guard invariants", () => {
  it("a claim is always grounded by itself", () => {
    fc.assert(fc.property(num, fc.constantFrom(...UNITS), name, (n, unit, project) => {
      const claim = `${project} 项目上线后提升 ${n}${unit}`;
      expect(flags(claim, claim)).toEqual([]);
    }), { numRuns: 300 });
  });

  it("the same number with a different unit never counts as evidence", () => {
    fc.assert(fc.property(num, fc.constantFrom(...UNITS), fc.constantFrom(...UNITS), (n, claimUnit, evUnit) => {
      fc.pre(canon(claimUnit) !== canon(evUnit));
      expect(ungroundedClaims(`效果提升 ${n}${claimUnit}`, `服务了 ${n}${evUnit}`).metrics).not.toEqual([]);
    }), { numRuns: 300 });
  });

  it("classifier synonyms (名/位/人, 场/次) are interchangeable", () => {
    const pair = fc.constantFrom(["名", "人"], ["位", "人"], ["名", "位"], ["场", "次"]);
    fc.assert(fc.property(num, pair, fc.boolean(), (n, [a, b], flip) => {
      const [c, e] = flip ? [b, a] : [a, b];
      expect(ungroundedClaims(`覆盖 ${n} ${c}`, `覆盖 ${n} ${e}`).metrics).toEqual([]);
    }), { numRuns: 200 });
  });

  it("an ownership word under negation never licenses it", () => {
    fc.assert(fc.property(name, fc.constantFrom("没有", "未", "并未", "不曾"), (project, neg) => {
      expect(ungroundedClaims(`主导 ${project} 重构`, `${neg}主导 ${project} 重构`).inflated).toContain("主导");
    }), { numRuns: 200 });
  });

  it("an ownership word from a different project never licenses it", () => {
    fc.assert(fc.property(name, name, (mine, other) => {
      fc.pre(mine !== other && !mine.includes(other) && !other.includes(mine));
      expect(ungroundedClaims(`主导 ${mine}`, `主导 ${other}`).inflated).toContain("主导");
    }), { numRuns: 200 });
  });

  it("more evidence never creates a new flag", () => {
    const text = fc.tuple(num, fc.constantFrom(...UNITS), name, fc.constantFrom("主导", "独立", "参与", "带领"))
      .map(([n, u, p, verb]) => `${verb} ${p}，提升 ${n}${u}`);
    fc.assert(fc.property(text, text, text, (claim, e1, e2) => {
      const narrow = new Set(flags(claim, e1));
      for (const f of flags(claim, `${e1}\n${e2}`)) expect(narrow.has(f)).toBe(true);
    }), { numRuns: 300 });
  });
});
