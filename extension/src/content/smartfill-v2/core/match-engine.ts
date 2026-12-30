// Text-based field-entry matching engine
// score each field x entry pair using text matching + semantic gating + occurrence tracking
import type { ScannedField, NormalizedProfile, MatchCandidate, AiFieldMapping, ProfileEntry, ProfileCatalogItem } from "./types.js";
import { resolveCatalogItem } from "./catalog.js";
import { applyTransform, isCatalogCompatibleWithField, isProfileEntryCompatibleWithField, normalizeTransform } from "./value-gates.js";
import { textMatchScore, normalizeText, compactText, expandMatchVariants, isJsonStringValue } from "../shared/text-utils.js";
import { classifyFieldBucket, isBucketCompatible, SemanticBucket } from "./semantic-buckets.js";
import { findGroupByText } from "./equality-groups.js";
import { isHardBlockedField } from "./critical-plan.js";
import { MATCH } from "../shared/constants.js";

// Prohibit cross-category matches that are clearly wrong
const INCOMPATIBLE_CATEGORY_PAIRS: Array<[RegExp, RegExp]> = [
  [/家庭|亲属|family/i, /教育|学校|school/i],
  [/家庭|亲属|family/i, /项目|project/i],
  [/教育|学校|school/i, /家庭|亲属|family/i],
  [/语言|language/i, /项目|project/i],
  [/证书|certif/i, /教育|学校/i],
];

const WEAK_FIELD_LABEL = /^(时间|日期|开始时间|结束时间|起止时间|名称|描述|职责|内容|证明人)$/;

// Adapter aliases are bridged only on an EXACT full-label match (after compacting
// punctuation/whitespace). Ambiguous generic labels (Name / Title / City / ...) are capped
// below the critical-plan threshold (0.82); specific explicit aliases (First Name / Email /
// School / Major / ...) may reach critical-grade confidence. This deliberately has no
// substring/phrase bridge: "Award Name", "Reference First Name", "父亲姓名" and similar
// compound labels must not inherit an unrelated identity match.
const DANGEROUS_EXACT_ALIASES = new Set([
  "name", "title", "position", "company", "employer", "address", "city",
  "location", "summary", "skills", "skill", "coverletter",
]);

function labelKey(value: string): string {
  return compactText(value).toLowerCase();
}

/** Exact target match against the entry's own label/aliases (never a substring of a compound alias like 专业技能). */
function matchesAliasTarget(entry: ProfileEntry, aliasTargets: string[]): boolean {
  if (aliasTargets.length === 0) return false;
  const entryKeys = new Set<string>();
  const labelKeyNorm = labelKey(entry.label);
  if (labelKeyNorm) entryKeys.add(labelKeyNorm);
  for (const alias of entry.aliases) {
    const key = labelKey(alias);
    if (key) entryKeys.add(key);
  }
  return aliasTargets.some((target) => entryKeys.has(labelKey(target)));
}

function areCategoriesCompatible(a: string, b: string): boolean {
  if (!a || !b) return true;
  if (a === b) return true;
  for (const [pa, pb] of INCOMPATIBLE_CATEGORY_PAIRS) {
    if (pa.test(a) && pb.test(b)) return false;
  }
  return true;
}

// Known cross-bucket pairs that still describe the same profile concept (safe to match).
const COMPATIBLE_BUCKET_PAIRS: Array<[SemanticBucket, SemanticBucket]> = [
  [SemanticBucket.DEGREE, SemanticBucket.EDUCATION_LEVEL],
  [SemanticBucket.COMPANY_NAME, SemanticBucket.INTERNSHIP_COMPANY],
  [SemanticBucket.JOB_TITLE, SemanticBucket.INTERNSHIP_TITLE],
  [SemanticBucket.JOB_TITLE, SemanticBucket.PROJECT_ROLE],
  [SemanticBucket.WORK_DATE_RANGE, SemanticBucket.INTERNSHIP_DATE_RANGE],
  [SemanticBucket.WORK_DATE_RANGE, SemanticBucket.EDUCATION_DATE_RANGE],
  [SemanticBucket.WORK_DATE_RANGE, SemanticBucket.PROJECT_DATE_RANGE],
  [SemanticBucket.INTERNSHIP_DATE_RANGE, SemanticBucket.EDUCATION_DATE_RANGE],
  [SemanticBucket.PROJECT_DATE_RANGE, SemanticBucket.INTERNSHIP_DATE_RANGE],
  [SemanticBucket.PROJECT_DATE_RANGE, SemanticBucket.EDUCATION_DATE_RANGE],
];

function areBucketsCompatible(a: SemanticBucket, b: SemanticBucket): boolean {
  if (a === SemanticBucket.CUSTOM || b === SemanticBucket.CUSTOM || a === b) return true;
  return COMPATIBLE_BUCKET_PAIRS.some(([x, y]) => (a === x && b === y) || (a === y && b === x));
}

// Score a single field against a single profile entry
function scoreFieldEntry(
  field: ScannedField,
  entry: ProfileEntry,
): number {
  const fieldLabel = normalizeText(field.semanticLabel || field.label);
  const fieldCombined = compactText([
    fieldLabel, field.placeholder, field.name, field.nearbyText,
    ...field.options.map((o) => o.text.slice(0, 20)),
  ].join(" "));
  const entryCombined = compactText([entry.label, entry.category, ...entry.aliases].join(" "));

  if (!fieldCombined || !entryCombined) return 0;

  if (isWeakFieldLabel(fieldLabel) && !hasReliableStructureContext(field, entry)) {
    return 0;
  }

  // Category incompatibility gate
  const fieldCategory = field.level1Title || field.moduleName || "";
  if (!areCategoriesCompatible(fieldCategory, entry.category)) return 0;

  // Semantic bucket gate: prevents a short label from matching an unrelated compound alias
  // (e.g. 专业 / MAJOR field matching 技能名称 / SKILL via alias 专业技能) while keeping
  // legitimate same-concept containment (公司→公司名称, 电话→联系电话, 技能→技能名称).
  const fieldContext = [
    field.level1Title,
    field.level2Title,
    field.qualifiedLabel,
    field.moduleName,
    field.nearbyText,
  ].filter(Boolean).join(" ").toLowerCase();
  const fieldBucket = classifyFieldBucket(fieldLabel, field.controlType, fieldContext);
  const entryBucket = classifyFieldBucket(entry.label, "input", entry.category);
  // Explicit declared aliases (所在地区→所在城市, 求职意向→目标岗位, 简介/summary→个人简介) and
  // section-scoped weak labels (描述 in 项目经历) must bypass bucket mismatches caused by
  // keyword-priority classification. Only ambiguous containment (专业→专业技能) is gated.
  const fieldLabelKey = compactText(fieldLabel).toLowerCase();
  const exactEntryMatch = [entry.label, ...entry.aliases]
    .some((label) => compactText(label).toLowerCase() === fieldLabelKey);
  const sectionWeakMatch = isWeakFieldLabel(fieldLabel) && hasReliableStructureContext(field, entry);
  if (!exactEntryMatch && !sectionWeakMatch && !areBucketsCompatible(fieldBucket, entryBucket)) return 0;

  // Direct text match (max across multiple comparisons)
  let directScore = 0;
  directScore = Math.max(directScore, textMatchScore(fieldCombined, entry.label));
  directScore = Math.max(directScore, textMatchScore(fieldLabel, entry.label));
  for (const alias of entry.aliases) {
    directScore = Math.max(directScore, textMatchScore(fieldCombined, alias));
    directScore = Math.max(directScore, textMatchScore(fieldLabel, alias));
  }
  if (directScore <= 0) return 0;

  let score = directScore * 10; // base: 10-120

  // === Category context matching (critical for disambiguation) ===
  // Strong bonus when field context matches entry category (e.g., 教育经历 vs 教育经历)
  const entryCategoryLower = entry.category.toLowerCase();

  // Category exact match: field is in "教育经历" section and entry is from "教育经历" category
  score += textMatchScore(fieldContext, entryCategoryLower) * 8; // up to +96

  // Category keyword in field context: field context contains "教育" or entry is education
  const isContextMatch = entryCategoryLower && entryCategoryLower.length > 2
    && fieldContext.includes(entryCategoryLower.slice(0, 2));
  if (isContextMatch) score += 6;

  // Semantic bucket match bonus
  if (fieldBucket !== SemanticBucket.CUSTOM && entryBucket !== SemanticBucket.CUSTOM && fieldBucket === entryBucket) {
    score += 8;
  }

  // Options match bonus - value found in field options
  if (field.options.length > 0) {
    const hasMatch = field.options.some(
      (o) => normalizeText(o.text).includes(normalizeText(entry.value)) || normalizeText(entry.value).includes(normalizeText(o.text)),
    );
    if (hasMatch) score += 5;
  }

  // Required field bonus
  if (field.isRequired) score += 2;

  // === Occurrence match bonus (critical for multi-item disambiguation) ===
  score += getOccurrenceMatchBonus(field, entry);

  // Entry already used penalty (to spread entries across repeated fields)
  // Applied during batch matching, not individual scoring

  return score;
}

function getEntryOccurrenceIndex(entry: ProfileEntry): number {
  if (entry.itemIndex) return entry.itemIndex;
  if (entry.subsection) {
    const subMatch = entry.subsection.match(/第(\d+)条/);
    if (subMatch) return Number(subMatch[1]);
  }
  const text = [entry.subsection, entry.category].filter(Boolean).join(" ");
  const match = text.match(/(?:经历|信息|证书|奖惩|家庭|教育|工作\/实习|实习|项目|社团|学生工作)?\s*(\d+)/);
  return match ? (Number(match[1]) || 0) : 0;
}

function getOccurrenceMatchBonus(field: ScannedField, entry: ProfileEntry): number {
  const fieldIndex = field.repeatGroupIndex || field.occurrenceIndex || 0;
  const fieldTotal = field.occurrenceTotal || 0;
  const entryIndex = getEntryOccurrenceIndex(entry);

  if (!fieldIndex || (!field.repeatGroupIndex && fieldTotal <= 1) || !entryIndex) return 0;

  return fieldIndex === entryIndex ? 18 : -14;
}

function isWeakFieldLabel(label: string): boolean {
  return WEAK_FIELD_LABEL.test(normalizeText(label).replace(/_.+$/, ""));
}

function hasReliableStructureContext(field: ScannedField, entry: ProfileEntry): boolean {
  const fieldCategory = field.level1Title || field.moduleName || "";
  const hasCategory = Boolean(fieldCategory && entry.category && categoryTextMatches(fieldCategory, entry.category));
  const entryIndex = getEntryOccurrenceIndex(entry);
  const hasGroup = !entryIndex || !field.repeatGroupIndex || field.repeatGroupIndex === entryIndex;
  return hasCategory && hasGroup;
}

function categoryTextMatches(fieldCategory: string, entryCategory: string): boolean {
  const a = normalizeText(fieldCategory);
  const b = normalizeText(entryCategory);
  if (!a || !b) return false;
  if (a.includes(b) || b.includes(a)) return true;
  const aCore = a.replace(/经历|经验|背景|信息|档案|情况/g, "");
  const bCore = b.replace(/经历|经验|背景|信息|档案|情况/g, "");
  return Boolean(aCore && bCore && (aCore.includes(bCore) || bCore.includes(aCore)));
}

export function matchFieldsWithRules(
  fields: ScannedField[],
  profile: NormalizedProfile,
  adapterAliases: Record<string, string>,
): Map<string, MatchCandidate> {
  const candidates = new Map<string, MatchCandidate>();
  const usedEntries = new Set<number>();

  // Build reverse alias index: canonical intent → list of ATS-specific labels
  const reverseAliases = new Map<string, string[]>();
  for (const [atsLabel, intent] of Object.entries(adapterAliases)) {
    const list = reverseAliases.get(intent) || [];
    list.push(normalizeText(atsLabel).toLowerCase());
    reverseAliases.set(intent, list);
  }

  // Sort fields: required first, then by quality score
  const sorted = [...fields].sort((a, b) => {
    if (a.isRequired !== b.isRequired) return a.isRequired ? -1 : 1;
    return b.qualityScore - a.qualityScore;
  });

  for (const field of sorted) {
    let bestEntry: ProfileEntry | null = null;
    let bestScore = 0;

    // Adapter alias matching: exact full-label match only. Compound labels ("Reference First
    // Name", "父亲姓名", "Award Name") stay out of the alias bridge entirely.
    const fieldLabelKey = labelKey(field.label || field.semanticLabel || "");
    let aliasMatchedIntent = "";
    let aliasMatchedText = "";
    if (fieldLabelKey) {
      let aliasMatchLength = -1;
      for (const [atsLabel, intent] of Object.entries(adapterAliases)) {
        const aliasKey = labelKey(atsLabel);
        if (!aliasKey || aliasKey !== fieldLabelKey) continue;
        if (aliasKey.length > aliasMatchLength) {
          aliasMatchLength = aliasKey.length;
          aliasMatchedIntent = intent;
          aliasMatchedText = aliasKey;
        }
      }
    }

    for (const entry of profile.entries) {
      if (!entry.value) continue;
      if (isJsonStringValue(entry.value)) continue;
      if (!isProfileEntryCompatibleWithField(field, entry)) continue;

      let score = scoreFieldEntry(field, entry);

      // Strict adapter alias bridge: exact field label + exact target entry label/alias only.
      // Explicit aliases may reach critical-grade confidence; generic exact labels are capped
      // below critical (0.82).
      if (aliasMatchedIntent) {
        const aliasTargets = reverseAliases.get(aliasMatchedIntent) || [];
        if (matchesAliasTarget(entry, aliasTargets)) {
          if (DANGEROUS_EXACT_ALIASES.has(aliasMatchedText)) {
            score = Math.min(Math.max(score, 66) + 12, 96);
          } else {
            score = Math.max(score + 18, 108);
          }
        }
      }

      // Smarter used-entry penalty: don't penalize if occurrence indices match
      // This allows "第2条" entries to match the 2nd occurrence of a field
      // even when "第1条" entries were already used for the 1st occurrence
      let adjustedScore = score;
      if (usedEntries.has(entry.index)) {
        const fieldOccIdx = field.repeatGroupIndex || field.occurrenceIndex || 0;
        const entryOccIdx = getEntryOccurrenceIndex(entry);
        if (fieldOccIdx > 1 && entryOccIdx === fieldOccIdx) {
          adjustedScore = score;
        } else {
          adjustedScore = score * 0.5;
        }
      }

      if (adjustedScore > bestScore) {
        bestScore = adjustedScore;
        bestEntry = entry;
      }
    }

    if (bestEntry && bestScore >= MATCH.minAcceptableConfidence * 10) {
      const candidate: MatchCandidate = {
        fieldId: field.fieldId,
        value: bestEntry.value,
        confidence: Math.min(bestScore / 120, 1.0), // normalize to 0-1
        intent: bestEntry.label,
        source: "rule",
        occurrenceIndex: bestEntry.index,
        profilePath: bestEntry.path || bestEntry.key,
        catalogKey: bestEntry.key,
        valueType: bestEntry.valueType,
      };
      candidates.set(field.fieldId, candidate);
      // A hard-blocked field (身份证 / 父亲姓名 / References section) may still surface as a
      // skipped candidate for UI diagnostics, but must never consume a profile entry:
      // otherwise a sensitive field above the real 姓名/邮箱 halves the real field's score.
      if (!isHardBlockedField(field, candidate)) usedEntries.add(bestEntry.index);
    }
  }

  return candidates;
}

export function mergeAiCandidates(
  ruleCandidates: Map<string, MatchCandidate>,
  aiMappings: AiFieldMapping[],
  minConfidence: number,
  catalog: ProfileCatalogItem[] = [],
  fields: ScannedField[] = [],
): Map<string, MatchCandidate> {
  const merged = new Map(ruleCandidates);
  const fieldById = new Map(fields.map((field) => [field.fieldId, field]));

  for (const ai of aiMappings) {
    if (ai.confidence < minConfidence) continue;
    const profilePath = ai.profilePath || ai.catalogKey || ai.sourcePath || ai.resumePath || "";
    const catalogItem = resolveCatalogItem(catalog, profilePath);
    const field = fieldById.get(ai.fieldId);

    let value = "";
    let intent = ai.intent || catalogItem?.label || "";
    let occurrenceIndex = ai.itemIndex || catalogItem?.itemIndex || 0;
    if (catalogItem) {
      const transform = normalizeTransform(ai.transform);
      if (field && !isCatalogCompatibleWithField(field, catalogItem, transform)) continue;
      value = applyTransform(catalogItem.value, transform);
    } else {
      continue;
    }

    if (!value || isJsonStringValue(value)) continue;

    const existing = merged.get(ai.fieldId);
    if (existing && existing.source === "rule" && existing.confidence >= MATCH.ruleBypassAiThreshold && !isWeakFieldLabel(existing.intent)) {
      continue;
    }
    if (!existing || ai.confidence > existing.confidence) {
      merged.set(ai.fieldId, {
        fieldId: ai.fieldId,
        value,
        confidence: ai.confidence,
        intent,
        source: "ai",
        occurrenceIndex,
        profilePath: catalogItem?.path || ai.profilePath || ai.sourcePath || ai.resumePath,
        catalogKey: catalogItem?.key || ai.catalogKey,
        valueType: catalogItem?.valueType,
        transform: ai.transform ? normalizeTransform(ai.transform) : undefined,
        reason: ai.reason,
      });
    }
  }

  return merged;
}

export const __MatchEngineInternals = {
  scoreFieldEntry,
  areCategoriesCompatible,
  getOccurrenceMatchBonus,
  getEntryOccurrenceIndex,
  isWeakFieldLabel,
  hasReliableStructureContext,
  categoryTextMatches,
};
