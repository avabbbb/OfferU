// Vault paths and file names (docs/vault.md §2). Names are for people and Obsidian;
// identity is the frontmatter uid, so a rename never breaks anything.

import type { DocKind, MemoryKind, RecordType } from "../types";

export const VAULT_DIRS = { memory: "记忆", job: "岗位", event: "事项", resume: "简历", note: "笔记" } as const;
export const PROFILE_FILE = "档案.md";
export const JOB_NOTE = "岗位.md";
export const SYSTEM_DIR = ".offeru";
export const VAULT_META = ".offeru/vault.json";
/** Root files written for people and Agents; never parsed as records. */
export const ROOT_GUIDES = ["OFFERU.md", "AGENTS.md"];

export const MEMORY_KIND_FILE: Record<MemoryKind, string> = {
  experience: "经历",
  project: "项目",
  education: "教育",
  skill: "技能",
  award: "奖项",
  preference: "偏好",
  note: "其他",
};

/** File name (without .md) of a doc inside its job folder; review / note add their title. */
export const DOC_KIND_FILE: Record<DocKind, string> = {
  resume: "定制简历",
  apply_chat: "网申问答",
  email: "投递邮件",
  review: "面试",
  research: "调研",
  evaluation: "评估",
  note: "笔记",
  goal: "职业目标",
  panel: "动态面板",
  skill: "个人技能",
  user_skill: "定制技能",
  insight: "主动洞察",
};

export const UID_PREFIX: Record<RecordType, string> = { profile: "profile", memory: "mem", job: "job", event: "evt", doc: "doc" };

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i;
const MAX_NAME = 80;

/**
 * One path segment that is safe on Windows, macOS, Linux, iCloud and in Obsidian links:
 * NFC, no / \ : * ? " < > | # ^ [ ] or control characters, no leading dot, no trailing dot / space,
 * not a Windows reserved name, at most 80 characters. Empty → 未命名.
 */
export function safeName(value: unknown, fallback = "未命名"): string {
  let name = String(value ?? "").normalize("NFC")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[/\\:*?"<>|#^[\]]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "");
  const chars = Array.from(name);
  if (chars.length > MAX_NAME) name = chars.slice(0, MAX_NAME).join("").replace(/[.\s]+$/, "");
  if (!name) name = fallback;
  if (WINDOWS_RESERVED.test(name)) name = `${name}_`;
  return name;
}

/** Joins non-empty parts with "-", each sanitized, then sanitizes the result. */
export function joinName(parts: unknown[], fallback: string): string {
  const kept = parts.map((part) => String(part ?? "").trim()).filter(Boolean);
  return safeName(kept.join("-"), fallback);
}

/**
 * Hands out unique paths. Comparison ignores case and Unicode normalization (macOS / Windows
 * file systems do), duplicates get " 2", " 3"… before the extension, like Obsidian and Finder.
 */
export class PathAllocator {
  private readonly taken = new Set<string>();

  private key(path: string): string {
    return path.normalize("NFC").toLowerCase();
  }

  reserve(path: string): void {
    this.taken.add(this.key(path));
  }

  has(path: string): boolean {
    return this.taken.has(this.key(path));
  }

  /** `dir/name.md` (or `dir/name` for folders when ext is ""), unique. */
  take(dir: string, name: string, ext = ".md"): string {
    const prefix = dir ? `${dir}/` : "";
    let candidate = `${prefix}${name}${ext}`;
    for (let n = 2; this.has(candidate); n += 1) candidate = `${prefix}${name} ${n}${ext}`;
    this.reserve(candidate);
    return candidate;
  }
}
