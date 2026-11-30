// Lightweight docs link & authority checker (V3 §6 Documentation Gardening)
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "..");

function collectMd(dirRel) {
  const full = join(ROOT, dirRel);
  if (!existsSync(full)) return [];
  return readdirSync(full).filter((f) => f.endsWith(".md")).map((f) => `${dirRel}/${f}`);
}

const activeDocs = [
  "README.md",
  "README_ZH.md",
  "AGENTS.md",
  ...collectMd("docs"),
  ...collectMd("docs/design"),
  ...collectMd("docs/eval"),
];

const broken = [];
for (const rel of activeDocs) {
  const full = join(ROOT, rel);
  if (!existsSync(full)) continue;
  const text = readFileSync(full, "utf8");
  for (const m of text.matchAll(/\[[^\]]+\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
    const target = m[1];
    if (/^(https?:|mailto:|file:|#)/.test(target)) continue;
    const targetPath = resolve(dirname(full), target);
    if (!existsSync(targetPath)) {
      broken.push({ file: rel, link: target });
    }
  }
}

console.log(JSON.stringify({
  checked_files: activeDocs.length,
  broken_links_count: broken.length,
  broken,
}, null, 2));
if (broken.length > 0) process.exit(1);
