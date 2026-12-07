// Node side of 「导出全部数据」(docs/vault.md): the data folder on disk. What goes in it is
// data-bundle.ts (records via @offeru/core's vault mapping, settings, attachments, sealed secrets);
// this file only reads and writes the folder and the zip next to it.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import { CoreError, isRecordPath, splitFrontmatter, VAULT_META, zipStore, type CoreContext } from "@offeru/core";

import { BUNDLE_PATHS, exportBundle, importBundle, type BundleFile, type BundleImportReport, type DataBundleDeps, type ExportSummary } from "./data-bundle";

/** Where 「导出全部数据」 writes when no folder is given: $OFFERU_DATA_FOLDER, else ~/Documents/OfferU 数据. */
export function defaultDataFolder(): string {
  if (process.env.OFFERU_DATA_FOLDER) return resolve(process.env.OFFERU_DATA_FOLDER);
  const documents = join(homedir(), "Documents");
  return join(existsSync(documents) ? documents : homedir(), "OfferU 数据");
}

/** Folders other tools keep inside a data folder (Obsidian, git, trash): never read. */
const FOREIGN_DIRS = new Set([".obsidian", ".trash", ".git", ".stfolder"]);
const TEXT = /\.(md|json|jsonl|enc|txt)$/i;

/** Every file under dir as {path (with "/"), content}: text for Markdown / JSON / the secrets file, bytes for the rest. */
export function readDataFolder(dir: string): BundleFile[] {
  const root = resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new CoreError(`找不到文件夹：${root}`, "not_found");
  const out: BundleFile[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!FOREIGN_DIRS.has(entry.name)) walk(full);
      } else if (entry.isFile() && entry.name !== ".DS_Store" && !entry.name.endsWith(".offeru-tmp")) {
        const path = relative(root, full).split(sep).join("/").normalize("NFC");
        out.push({ path, content: TEXT.test(entry.name) ? readFileSync(full, "utf8") : new Uint8Array(readFileSync(full)) });
      }
    }
  };
  walk(root);
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** Write one file atomically (tmp + rename) so Obsidian / a sync client never sees half a file. */
export function writeFolderFile(dir: string, file: BundleFile, mode?: number): void {
  const target = join(resolve(dir), ...file.path.split("/"));
  const inside = relative(resolve(dir), target);
  if (inside.startsWith("..") || resolve(target) === resolve(dir)) throw new CoreError(`路径越界：${file.path}`);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.offeru-tmp`;
  writeFileSync(tmp, file.content, mode === undefined ? undefined : { mode });
  renameSync(tmp, target);
}

export type FolderExportResult = {
  dir: string;
  /** The zip written next to the folder (same contents), when asked for. */
  zip: string | null;
  summary: ExportSummary;
  /** Files already in the folder whose uid no longer matches a record (deleted in OfferU). Left as they are. */
  orphans: string[];
};

/**
 * Export everything into dir. dir must be empty, missing, or an earlier OfferU export; re-exporting
 * keeps each record at the path it already has (renames made in an editor stick) and the folder id.
 * Without a passphrase an older .offeru/secrets.enc is removed, so the folder never holds stale keys.
 */
export async function exportDataToDir(
  deps: DataBundleDeps,
  dir: string,
  options: { now: string; passphrase?: string; ui?: Record<string, string> | null; zip?: boolean; kdfIterations?: number },
): Promise<FolderExportResult> {
  const root = resolve(dir);
  let vaultId: string | undefined;
  const existing: Record<string, string> = {};
  if (existsSync(root)) {
    if (!statSync(root).isDirectory()) throw new CoreError(`不是文件夹：${root}`);
    const isExport = existsSync(join(root, VAULT_META));
    const entries = readdirSync(root).filter((name) => name !== ".DS_Store");
    if (entries.length && !isExport) throw new CoreError(`文件夹不是空的，也不是 OfferU 导出的数据文件夹：${root}。换一个空文件夹，或者用之前导出过的文件夹`, "conflict");
    if (isExport) {
      try { vaultId = (JSON.parse(readFileSync(join(root, VAULT_META), "utf8")) as { vault_id?: string }).vault_id; } catch { /* rewritten below */ }
      for (const file of readDataFolder(root)) {
        if (!isRecordPath(file.path) || typeof file.content !== "string") continue;
        try {
          const uid = splitFrontmatter(file.content).data?.uid;
          if (typeof uid === "string" && !existing[uid]) existing[uid] = file.path;
        } catch {
          // a broken file keeps its place; the importer reports it
        }
      }
    }
  }
  const { files, summary } = await exportBundle(deps, { ...options, vaultId, existing });
  for (const file of files) writeFolderFile(root, file, file.path === BUNDLE_PATHS.secrets ? 0o600 : undefined);
  if (!summary.secrets) {
    try {
      unlinkSync(join(root, ...BUNDLE_PATHS.secrets.split("/")));
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
  }
  const exported = new Set(files.map((file) => file.path));
  const orphans = Object.values(existing).filter((path) => !exported.has(path)).sort();
  let zip: string | null = null;
  if (options.zip) {
    zip = `${root}.zip`;
    const top = basename(root);
    writeFolderFile(dirname(root), { path: basename(zip), content: zipStore(files.map((file) => ({ path: `${top}/${file.path}`, content: file.content }))) });
  }
  return { dir: root, zip, summary, orphans };
}

/** Restore a data folder; files without a uid get theirs written back (not on a dry run). */
export async function importDataFromDir(
  deps: DataBundleDeps,
  dir: string,
  ctx: CoreContext,
  options: { passphrase?: string; dryRun?: boolean } = {},
): Promise<BundleImportReport> {
  const report = await importBundle(deps, readDataFolder(dir), ctx, options);
  if (!options.dryRun) for (const file of report.writes) writeFolderFile(dir, file);
  return report;
}
