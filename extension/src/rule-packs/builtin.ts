// Built-in validated site rule packs (clean-room, JSON only).
// IMPORTANT: rule-packs/* must never import from smartfill-v2/* (acyclic graph).
import type { SiteRulePackV1 } from "./contracts.js";
import greenhousePack from "./packs/ats.greenhouse.json";
import leverPack from "./packs/ats.lever.json";
import workdayPack from "./packs/ats.workday.json";
import feishuPack from "./packs/ats.feishu.json";
import mokaPack from "./packs/ats.moka.json";
import beisenPack from "./packs/ats.beisen.json";

function asPack(input: unknown): SiteRulePackV1 {
  return input as SiteRulePackV1;
}

export const BUILTIN_RULE_PACKS: readonly SiteRulePackV1[] = Object.freeze([
  asPack(greenhousePack),
  asPack(leverPack),
  asPack(workdayPack),
  asPack(feishuPack),
  asPack(mokaPack),
  asPack(beisenPack),
]);

export const BUILTIN_PACKS = BUILTIN_RULE_PACKS;
export const builtinRulePacks = BUILTIN_RULE_PACKS;

export function getBuiltinRulePacks(): SiteRulePackV1[] {
  return [...BUILTIN_RULE_PACKS];
}

export function loadBuiltinRulePacks(): SiteRulePackV1[] {
  return getBuiltinRulePacks();
}
