// Layered ATS site detection engine
// Replaces the current detectAtsSystemByDocument (full outerHTML scan)
// Uses multi-signal detection: URL > meta > CSS > DOM fingerprint (budget-limited)
import type { DetectionResult, DetectionSignal } from "../core/types.js";
import { ATS } from "../shared/constants.js";
import { atsRegistry } from "./registry.js";
import type { AtsAdapter } from "./adapters/adapter.interface.js";
import { BUILTIN_RULE_PACKS } from "../../../rule-packs/builtin.js";
import { resolveSite } from "../../../rule-packs/resolver.js";
import { validatePack } from "../../../rule-packs/validator.js";
import { createSnapshotFromDom } from "../../../framework/page-snapshot.js";
import type { SiteRulePackV1 } from "../../../rule-packs/contracts.js";

// Overseas adapters self-register on import (so detectSite works standalone).
import "./adapters/greenhouse.adapter.js";
import "./adapters/lever.adapter.js";
import "./adapters/workday.adapter.js";

const validatedRulePacks: SiteRulePackV1[] = BUILTIN_RULE_PACKS.filter((pack) => validatePack(pack).ok);

function adapterIdFromPackId(packId: string): string {
  return packId.startsWith("ats.") ? packId.slice(4) : packId;
}

function detectRulePackBest(document: Document, url: string): {
  adapterId: string;
  adapterName: string;
  confidence: number;
  matchedSignals: DetectionSignal[];
} | null {
  if (validatedRulePacks.length === 0) return null;
  try {
    const snapshot = createSnapshotFromDom(url, document);
    const outcome = resolveSite(validatedRulePacks, snapshot);
    if (outcome.status !== "verified" && outcome.status !== "diagnostic-only") return null;
    if (outcome.status === "diagnostic-only" && outcome.reason !== "experimental") return null;
    const evidence = outcome.evidence;
    const rawScore = Math.min(evidence.score / 100, 1);
    const confidence = outcome.status === "verified" ? rawScore : rawScore * 0.9;
    if (confidence <= 0) return null;
    const matchedSignals: DetectionSignal[] = evidence.matchedSignals.map((signal) => ({
      type: signal.type === "path-glob"
        ? "url-pattern"
        : signal.type === "css-exists"
          ? "css-class"
          : signal.type === "script-host"
            ? "script-src"
            : "dom-signature",
      value: evidence.packId,
      weight: signal.polarity === "positive" ? signal.weight / 100 : -signal.weight / 100,
    }));
    return {
      adapterId: adapterIdFromPackId(evidence.packId),
      adapterName: outcome.adapter.pack.displayName,
      confidence,
      matchedSignals,
    };
  } catch {
    // Malformed/experimental rule packs degrade cleanly without throwing.
    return null;
  }
}

export function detectSite(document: Document, url: string): DetectionResult {
  const adapters = atsRegistry.getAll();
  const signals: DetectionSignal[] = [];

  // Layer 1: URL pattern matching (free, most reliable)
  for (const adapter of adapters) {
    const urlSignals = adapter.getDetectionSignals().filter((s) => s.type === "url-pattern");
    for (const sig of urlSignals) {
      try {
        if (new RegExp(sig.value).test(url)) {
          signals.push({ type: "url-pattern", value: adapter.id, weight: sig.weight });
        }
      } catch { /* invalid regex */ }
    }
  }

  // Layer 2: Meta tag inspection (free)
  try {
    const metaGenerator = document.querySelector('meta[name="generator"]')?.getAttribute("content") || "";
    const metaAuthor = document.querySelector('meta[name="author"]')?.getAttribute("content") || "";
    const combined = metaGenerator + metaAuthor;
    for (const adapter of adapters) {
      const metaSignals = adapter.getDetectionSignals().filter(
        (s) => s.type === "meta-content" || s.type === "script-src",
      );
      for (const sig of metaSignals) {
        try {
          if (new RegExp(sig.value, "i").test(combined)) {
            signals.push({ type: "meta-tag", value: adapter.id, weight: sig.weight });
          }
        } catch { /* invalid regex */ }
      }
    }
  } catch { /* DOM not ready */ }

  // Layer 3: Page title (free)
  try {
    const title = document.title || "";
    for (const adapter of adapters) {
      const titleSignals = adapter.getDetectionSignals().filter((s) => s.type === "page-title");
      for (const sig of titleSignals) {
        try {
          if (new RegExp(sig.value, "i").test(title)) {
            signals.push({ type: "meta-tag", value: adapter.id, weight: sig.weight });
          }
        } catch { /* invalid regex */ }
      }
    }
  } catch { /* DOM not ready */ }

  // Layer 4: CSS class signatures (cheap - single querySelectorAll)
  try {
    for (const adapter of adapters) {
      const cssSignals = adapter.getDetectionSignals().filter((s) => s.type === "css-class" || s.type === "dom-signature");
      for (const sig of cssSignals) {
        try {
          const elements = document.querySelectorAll(sig.value);
          if (elements.length > 0) {
            signals.push({ type: "css-class", value: adapter.id, weight: sig.weight });
          }
        } catch { /* invalid selector */ }
      }
    }
  } catch { /* DOM not ready */ }

  // Layer 5: DOM signature scan (expensive, budget-limited)
  if (signals.length === 0) {
    try {
      const htmlSample = document.documentElement.outerHTML.slice(0, ATS.htmlScanMaxBytes);
      for (const adapter of adapters) {
        const domSignals = adapter.getDetectionSignals().filter(
          (s) => s.type === "dom-signature" || s.type === "script-src",
        );
        for (const sig of domSignals) {
          try {
            if (new RegExp(sig.value, "i").test(htmlSample)) {
              signals.push({ type: "dom-signature", value: adapter.id, weight: sig.weight * 0.5 });
            }
          } catch { /* invalid regex */ }
        }
      }
    } catch { /* DOM not available */ }
  }

  // Aggregate scores per adapter
  const scores = new Map<string, { total: number; count: number; name: string }>();
  for (const sig of signals) {
    const existing = scores.get(sig.value);
    if (existing) {
      existing.total += sig.weight;
      existing.count++;
    } else {
      const adapter = adapters.find((a) => a.id === sig.value);
      scores.set(sig.value, { total: sig.weight, count: 1, name: adapter?.displayName || sig.value });
    }
  }

  // Find best matching adapter
  let bestId = "unknown";
  let bestName = "通用";
  let bestConfidence = 0;
  let bestSignals: DetectionSignal[] = [];

  for (const [id, score] of scores) {
    const confidence = Math.min(score.total, 1.0);
    if (confidence > bestConfidence) {
      bestConfidence = confidence;
      bestId = id;
      bestName = score.name;
      bestSignals = signals.filter((s) => s.value === id);
    }
  }

  // Layer 6: Built-in rule packs (degrade cleanly; only boost when stronger or unmatched)
  const rulePackBest = detectRulePackBest(document, url);
  if (rulePackBest && rulePackBest.confidence > bestConfidence) {
    bestId = rulePackBest.adapterId;
    bestName = rulePackBest.adapterName;
    bestConfidence = rulePackBest.confidence;
    bestSignals = rulePackBest.matchedSignals;
  }

  // Get capabilities for best adapter
  const adapter = atsRegistry.get(bestId);
  const capabilities = adapter?.getCapabilities() || getDefaultCapabilities();

  return {
    adapterId: bestId,
    adapterName: bestName,
    confidence: bestConfidence,
    matchedSignals: bestSignals.slice(0, 10),
    capabilities,
  };
}

function getDefaultCapabilities() {
  return {
    enableCssPathRecovery: true,
    enableMetadataRefind: true,
    enableEditScopeRecovery: false,
    enableSpecializedControlRetry: true,
    supportedFrameworks: [] as import("../core/types.js").FrameworkHint[],
    datePickerInteraction: false,
    cascaderInteraction: false,
    fileUploadAutomation: false,
    enableDynamicSectionExpansion: false,
    sectionExpandSelectors: {},
    forceNativeWrite: false,
    prototypeWritePreferred: true,
    verificationDelayMs: 30,
    useCustomVerifier: false,
  };
}

export const __DetectorInternals = {
  getDefaultCapabilities,
  detectRulePackBest,
  validatedRulePacks,
};
