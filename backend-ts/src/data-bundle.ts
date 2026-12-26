// 「导出全部数据」/ 反向导入 (docs/vault.md §5): everything OfferU keeps, as one folder of plain files.
//
//   records             → Markdown (packages/core/src/vault), restored through save (logged, undoable)
//   uploads             → 附件/<name>, linked from the records that name them
//   exported PDFs       → 附件/导出的简历/<name>            (desktop only)
//   non-secret settings → .offeru/config/*.json
//   Agent history       → .offeru/agent/history.json + .offeru/agent/attachments/
//   named backups       → .offeru/backups/
//   change log          → .offeru/history/changes.json      (kept for reading; not replayed)
//   keys / 授权码 / sync keys + passphrase → .offeru/secrets.enc, sealed with a passphrase picked at
//                         export (packages/sync/src/secrets-box.ts); no passphrase = no secrets file.
//
// Runtime-agnostic (no node:*): the in-page backend of the web build, the companion and the CLI all
// call these with their own AppDeps. The folder / zip side is in vault-fs.ts (Node) and the browser.

import {
  ALL_LEGACY_KEY_FIELDS,
  CoreError,
  exportVault,
  importVault,
  jobIdFromConversationId,
  normalizeConfig,
  recordUid,
  vaultRecords,
  VAULT_META,
  zipEntries,
  zipRead,
  type AgentInputRequest,
  type AgentRun,
  type AgentRunEvent,
  type ChatMessage,
  type Conversation,
  type ConversationEntry,
  type CoreContext,
  type FileStore,
  type MailAccount,
  type RecordType,
  type StoredConfig,
  type VaultImportReport,
} from "@offeru/core";
import { checkExportPassphrase, isSyncError, openSecrets, sealSecrets } from "@offeru/sync";

import type { AppDeps } from "./app-context";

export type BundleFile = { path: string; content: string | Uint8Array };

export type DataBundleDeps = Pick<AppDeps, "store" | "config" | "consent" | "files" | "attachmentFiles" | "exportFiles" | "backups" | "agentRuns" | "sync" | "mail">;

export const BUNDLE_PATHS = {
  attachments: "附件",
  exportedPdfs: "附件/导出的简历",
  config: ".offeru/config",
  agentHistory: ".offeru/agent/history.json",
  agentAttachments: ".offeru/agent/attachments",
  backups: ".offeru/backups",
  changes: ".offeru/history/changes.json",
  secrets: ".offeru/secrets.enc",
} as const;

const CONFIG_FILE = {
  model: `${BUNDLE_PATHS.config}/model.json`,
  mail: `${BUNDLE_PATHS.config}/mail.json`,
  sync: `${BUNDLE_PATHS.config}/sync.json`,
  consent: `${BUNDLE_PATHS.config}/consent.json`,
  ui: `${BUNDLE_PATHS.config}/ui.json`,
} as const;

/** What .offeru/secrets.enc holds once opened. Every part is optional. */
export type BundleSecrets = {
  model?: { configs?: Record<string, { api_key?: string; default_headers?: Record<string, string> }>; legacy?: Record<string, string>; search?: Record<string, string> };
  mail?: { password: string };
  sync?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string; passphrase: string };
};

/** Labels for the report (never the values). */
const SECRET_LABEL = { model: "模型 Key", mail: "邮箱授权码", sync: "同步存储桶密钥和同步口令" } as const;

export type ExportSummary = {
  counts: Record<RecordType, number>;
  files: number;
  attachments: number;
  config: string[];
  /** true: .offeru/secrets.enc was written. */
  secrets: boolean;
  /** What is in the secrets file, or what was left out because no passphrase was given. */
  secret_items: string[];
};

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const text = (content: string | Uint8Array) => (typeof content === "string" ? content : new TextDecoder().decode(content));
const bytes = (content: string | Uint8Array) => (typeof content === "string" ? new TextEncoder().encode(content) : content);

async function storeFiles(store: FileStore | null | undefined, prefix: string): Promise<BundleFile[]> {
  if (!store?.list) return [];
  const out: BundleFile[] = [];
  for (const name of await store.list()) {
    const file = await store.read(name);
    if (file) out.push({ path: `${prefix}/${name}`, content: file.bytes });
  }
  return out;
}

/** The model settings without keys, and the keys (plus custom headers, which often carry a token). */
function splitModel(config: StoredConfig): { plain: StoredConfig; secret: BundleSecrets["model"] | null } {
  const configs: NonNullable<BundleSecrets["model"]>["configs"] = {};
  const legacy: Record<string, string> = {};
  const plain = {
    ...config,
    llm_api_configs: config.llm_api_configs.map((item) => {
      const headers = item.default_headers ?? {};
      if (item.api_key || Object.keys(headers).length) {
        configs[item.id] = { ...(item.api_key ? { api_key: item.api_key } : {}), ...(Object.keys(headers).length ? { default_headers: headers } : {}) };
      }
      return { ...item, api_key: "", default_headers: {} };
    }),
  } as StoredConfig;
  for (const field of ALL_LEGACY_KEY_FIELDS) {
    const value = (config as unknown as Record<string, unknown>)[field];
    if (typeof value === "string" && value) legacy[field] = value;
    (plain as unknown as Record<string, unknown>)[field] = "";
  }
  const search: Record<string, string> = {};
  if (config.search_config && typeof config.search_config === "object") {
    const plainSearch = { ...config.search_config } as unknown as Record<string, unknown>;
    for (const field of ["bocha_api_key", "tavily_api_key", "serper_api_key", "exa_api_key", "brave_api_key"] as const) {
      const val = config.search_config[field];
      if (val) search[field] = val;
      plainSearch[field] = "";
    }
    plain.search_config = plainSearch as unknown as StoredConfig["search_config"];
  }
  const has = Object.keys(configs).length || Object.keys(legacy).length || Object.keys(search).length;
  return { plain, secret: has ? { configs, legacy, ...(Object.keys(search).length ? { search } : {}) } : null };
}

/** Everything, as plain files. passphrase: also seal the keys into .offeru/secrets.enc. */
export async function exportBundle(
  deps: DataBundleDeps,
  options: { now: string; passphrase?: string; ui?: Record<string, string> | null; vaultId?: string; existing?: Record<string, string>; kdfIterations?: number },
): Promise<{ files: BundleFile[]; summary: ExportSummary }> {
  if (options.passphrase) {
    try {
      checkExportPassphrase(options.passphrase);
    } catch (cause) {
      throw new CoreError(cause instanceof Error ? cause.message : String(cause), "invalid");
    }
  }
  // Login-board Chromium profiles (<data>/profiles/*) and the acquisition_source_state table are
  // deliberately outside the bundle: they hold live cookies/WAF tokens and are re-created locally.
  const uploads = await storeFiles(deps.files, BUNDLE_PATHS.attachments);
  const attachments = Object.fromEntries(uploads.map((file) => [file.path.slice(BUNDLE_PATHS.attachments.length + 1), file.path]));
  const vault = exportVault(await vaultRecords(deps.store), { now: options.now, vaultId: options.vaultId, existing: options.existing, attachments });
  const files: BundleFile[] = [...vault.files, ...uploads];
  files.push(...await storeFiles(deps.exportFiles, BUNDLE_PATHS.exportedPdfs));
  files.push(...await storeFiles(deps.attachmentFiles, BUNDLE_PATHS.agentAttachments));
  if (deps.backups) {
    for (const name of await deps.backups.list()) {
      const content = await deps.backups.read(name);
      if (content) files.push({ path: `${BUNDLE_PATHS.backups}/${name}`, content });
    }
  }
  const changes = await deps.store.changes(Number.MAX_SAFE_INTEGER);
  if (changes.length) files.push({ path: BUNDLE_PATHS.changes, content: json(changes.reverse()) });
  if (deps.agentRuns) {
    const runs = deps.agentRuns;
    // Job project threads carry the job's numeric id in their id (conv_job_<id>_…); ids change on a
    // fresh store, so each one also records the job's uid and the import re-points it.
    const jobUids = new Map((await deps.store.all("job")).map((job) => [job.id, recordUid(job)]));
    const conversations = await runs.listConversations();
    const runRows = await runs.listRuns({ limit: Number.MAX_SAFE_INTEGER });
    const entryConvIds = new Set<string>([
      ...conversations.map((c) => c.id),
      ...runRows.map((r) => r.conversation_id).filter(Boolean),
    ]);
    const conversationEntries: Record<string, ConversationEntry[]> = {};
    for (const convId of entryConvIds) {
      const items = await runs.listConversationEntries(convId);
      if (items.length) conversationEntries[convId] = items;
    }
    const history = {
      conversations: conversations.map((conversation) => {
        const jobUid = jobUids.get(conversation.job_id ?? jobIdFromConversationId(conversation.id) ?? 0);
        return jobUid ? { ...conversation, job_uid: jobUid } : conversation;
      }),
      ...(Object.keys(conversationEntries).length ? { conversation_entries: conversationEntries } : {}),
      runs: await Promise.all(runRows.map(async (run) => ({
        run,
        events: await runs.listEvents(run.id, -1, Number.MAX_SAFE_INTEGER),
        input_requests: await runs.listInputRequests(run.id),
        session: await runs.getSession(run.id),
      }))),
    };
    if (history.conversations.length || history.runs.length || Object.keys(conversationEntries).length) files.push({ path: BUNDLE_PATHS.agentHistory, content: json(history) });
  }

  const secrets: BundleSecrets = {};
  const config: string[] = [];
  if (deps.config) {
    const { plain, secret } = splitModel(await deps.config.get());
    files.push({ path: CONFIG_FILE.model, content: json(plain) });
    config.push("模型设置");
    if (secret) secrets.model = secret;
  }
  const account = deps.mail?.exportAccount?.() ?? null;
  if (account) {
    const { password, ...plain } = account;
    files.push({ path: CONFIG_FILE.mail, content: json(plain) });
    config.push("邮箱");
    if (password) secrets.mail = { password };
  }
  const sync = (await deps.sync?.exportSettings?.()) ?? null;
  if (sync) {
    const { accessKeyId, secretAccessKey, sessionToken, passphrase, ...plain } = sync;
    files.push({ path: CONFIG_FILE.sync, content: json(plain) });
    config.push("同步");
    secrets.sync = { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}), passphrase };
  }
  const consent = (await deps.consent?.load()) ?? null;
  if (consent) {
    files.push({ path: CONFIG_FILE.consent, content: json(consent) });
    config.push("登录态采集同意");
  }
  if (options.ui && Object.keys(options.ui).length) {
    files.push({ path: CONFIG_FILE.ui, content: json(options.ui) });
    config.push("界面偏好");
  }

  const secretItems = (Object.keys(secrets) as Array<keyof BundleSecrets>).map((key) => SECRET_LABEL[key]);
  const sealed = Boolean(options.passphrase) && secretItems.length > 0;
  if (sealed) files.push({ path: BUNDLE_PATHS.secrets, content: await sealSecrets(secrets, options.passphrase!, { iterations: options.kdfIterations }) });

  // .offeru/vault.json says what the folder holds, so an import (or a person) knows without guessing.
  const metaAt = files.findIndex((file) => file.path === VAULT_META);
  const meta = JSON.parse(text(files[metaAt].content)) as Record<string, unknown>;
  files[metaAt] = {
    path: VAULT_META,
    content: json({ ...meta, scope: "all", config, secrets: sealed ? { file: BUNDLE_PATHS.secrets, items: secretItems } : null, secrets_left_out: sealed ? [] : secretItems }),
  };

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    files,
    summary: { counts: vault.counts, files: files.length, attachments: uploads.length, config, secrets: sealed, secret_items: secretItems },
  };
}

export type BundleImportReport = Omit<VaultImportReport, "writes"> & {
  restored: {
    config: string[];
    attachments: number;
    exported_pdfs: number;
    agent_attachments: number;
    backups: number;
    conversations: number;
    agent_runs: number;
  };
  /** restored: the keys went back where the app keeps them; skipped: the folder has them but no passphrase was given; none: the folder has none. */
  secrets: "restored" | "skipped" | "none";
  /**
   * Secrets that did not come back (see `secrets` for why: skipped = give the passphrase, none = exported
   * without one). Mail and sync settings are not restored at all without their keys; model keys stay as they are here.
   */
  not_restored: string[];
  /** Interface preferences for the page to put back into localStorage. */
  ui: Record<string, string> | null;
  /** Files without a uid got one: the folder caller writes these back. */
  writes: VaultImportReport["writes"];
};

function parseJson<T>(file: BundleFile | undefined): T | null {
  if (!file) return null;
  try {
    return JSON.parse(text(file.content)) as T;
  } catch {
    return null;
  }
}

const under = (path: string, dir: string) => path.startsWith(`${dir}/`) && !path.slice(dir.length + 1).includes("/");

/**
 * Restore a folder (or unzipped export). Records go through importVault (by uid, logged, undoable).
 * A secrets file is opened first: a wrong passphrase throws before anything at all is written.
 */
export async function importBundle(
  deps: DataBundleDeps,
  files: BundleFile[],
  ctx: CoreContext,
  options: { passphrase?: string; dryRun?: boolean } = {},
): Promise<BundleImportReport> {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const sealedFile = byPath.get(BUNDLE_PATHS.secrets);
  let secrets: BundleSecrets | null = null;
  if (sealedFile && options.passphrase) {
    try {
      secrets = await openSecrets<BundleSecrets>(text(sealedFile.content), options.passphrase);
    } catch (cause) {
      if (isSyncError(cause)) throw new CoreError(`${cause.message}。这次什么都没有导入，换对口令再试，或者不填口令只导入数据`, "invalid");
      throw cause;
    }
  }

  // Full-bundle restore is authoritative over existing records: bypass per-file base_hash conflict guards.
  const records = await importVault(deps.store, files.flatMap((file) => (file.path.endsWith(".md") ? [{ path: file.path, content: text(file.content) }] : [])), ctx, { dryRun: options.dryRun, force: true });
  const report: BundleImportReport = {
    ...records,
    restored: { config: [], attachments: 0, exported_pdfs: 0, agent_attachments: 0, backups: 0, conversations: 0, agent_runs: 0 },
    secrets: sealedFile ? (secrets ? "restored" : "skipped") : "none",
    not_restored: [],
    ui: parseJson<Record<string, string>>(byPath.get(CONFIG_FILE.ui)),
  };
  const write = !options.dryRun;

  const copy = async (dir: string, store: FileStore | null | undefined, key: keyof BundleImportReport["restored"]) => {
    for (const file of files) {
      if (!under(file.path, dir)) continue;
      if (!store) {
        report.warnings.push({ path: file.path, warning: "这个运行环境不保存这类文件，跳过" });
        continue;
      }
      if (write) await store.write(file.path.slice(dir.length + 1), bytes(file.content));
      (report.restored[key] as number) += 1;
    }
  };
  await copy(BUNDLE_PATHS.attachments, deps.files, "attachments");
  await copy(BUNDLE_PATHS.exportedPdfs, deps.exportFiles, "exported_pdfs");
  await copy(BUNDLE_PATHS.agentAttachments, deps.attachmentFiles, "agent_attachments");
  for (const file of files) {
    if (!under(file.path, BUNDLE_PATHS.backups) || !deps.backups) continue;
    try {
      if (write) await deps.backups.write(file.path.slice(BUNDLE_PATHS.backups.length + 1), bytes(file.content));
      report.restored.backups += 1;
    } catch (cause) {
      report.warnings.push({ path: file.path, warning: `备份文件没有恢复：${cause instanceof Error ? cause.message : String(cause)}` });
    }
  }

  type History = { conversations?: Array<Conversation & { job_uid?: string }>; conversation_entries?: Record<string, ConversationEntry[]>; runs?: Array<{ run: AgentRun; events?: AgentRunEvent[]; input_requests?: AgentInputRequest[]; session?: ChatMessage[] | null }> };
  const history = parseJson<History>(byPath.get(BUNDLE_PATHS.agentHistory));
  if (history && deps.agentRuns) {
    const runs = deps.agentRuns;
    if (write) {
      const renamed = await projectThreadIds(deps, history.conversations ?? []);
      await runs.transaction(async () => {
        for (const { job_uid: _jobUid, ...conversation } of history.conversations ?? []) {
          const id = renamed.get(conversation.id);
          await runs.putConversation(id === undefined ? conversation : { ...conversation, id: id.id, job_id: id.job_id });
        }
        for (const [oldConvId, rawEntries] of Object.entries(history.conversation_entries ?? {})) {
          const moved = renamed.get(oldConvId);
          const targetConvId = moved ? moved.id : oldConvId;
          await runs.deleteConversationEntries(targetConvId);
          const sorted = [...(rawEntries ?? [])].sort((a, b) => a.seq - b.seq);
          for (const entry of sorted) {
            await runs.appendConversationEntry(targetConvId, {
              ...(moved ? {} : { id: entry.id }),
              kind: entry.kind,
              created_at: entry.created_at,
              data: entry.data,
            });
          }
        }
        for (const item of history.runs ?? []) {
          const moved = renamed.get(item.run.conversation_id);
          await runs.putRun(moved ? { ...item.run, conversation_id: moved.id } : item.run);
          for (const event of item.events ?? []) await runs.putEvent(event);
          for (const request of item.input_requests ?? []) await runs.putInputRequest(request);
          if (item.session) await runs.putSession(item.run.id, item.session);
        }
      });
    }
    report.restored.conversations = history.conversations?.length ?? 0;
    report.restored.agent_runs = history.runs?.length ?? 0;
  }

  const consent = parseJson<Record<string, unknown>>(byPath.get(CONFIG_FILE.consent));
  if (consent && deps.consent) {
    if (write) await deps.consent.save(consent);
    report.restored.config.push("登录态采集同意");
  }

  const model = parseJson<Partial<StoredConfig>>(byPath.get(CONFIG_FILE.model));
  if (model && deps.config) {
    // Keys: from the secrets file, else whatever this device already has for the same service.
    const current = await deps.config.get();
    const currentById = new Map(current.llm_api_configs.map((item) => [item.id, item]));
    const merged = {
      ...model,
      llm_api_configs: (model.llm_api_configs ?? []).map((item) => {
        const secret = secrets?.model?.configs?.[item.id];
        const here = currentById.get(item.id);
        return { ...item, api_key: secret?.api_key ?? here?.api_key ?? "", default_headers: secret?.default_headers ?? here?.default_headers ?? item.default_headers ?? {} };
      }),
    } as Record<string, unknown>;
    for (const field of ALL_LEGACY_KEY_FIELDS) merged[field] = secrets?.model?.legacy?.[field] ?? (current as unknown as Record<string, unknown>)[field] ?? "";
    if (model.search_config && typeof model.search_config === "object") {
      const nextSearch: Record<string, unknown> = { ...(model.search_config as unknown as Record<string, unknown>) };
      for (const field of ["bocha_api_key", "tavily_api_key", "serper_api_key", "exa_api_key", "brave_api_key"] as const) {
        nextSearch[field] = secrets?.model?.search?.[field] ?? current.search_config[field] ?? "";
      }
      merged.search_config = nextSearch;
    }
    if (write) await deps.config.replace(normalizeConfig(merged as Partial<StoredConfig>));
    report.restored.config.push(secrets?.model ? "模型设置（含 Key）" : "模型设置");
  }

  const mail = parseJson<Omit<MailAccount, "password">>(byPath.get(CONFIG_FILE.mail));
  if (mail) {
    if (!secrets?.mail) report.warnings.push({ path: CONFIG_FILE.mail, warning: "邮箱要连同授权码一起恢复：没有解开密钥文件，跳过" });
    else if (!deps.mail?.importAccount) report.warnings.push({ path: CONFIG_FILE.mail, warning: "这个运行环境不能连邮箱（只有桌面版），跳过" });
    else {
      if (write) deps.mail.importAccount({ ...mail, password: secrets.mail.password });
      report.restored.config.push("邮箱");
    }
  }

  const sync = parseJson<Record<string, unknown>>(byPath.get(CONFIG_FILE.sync));
  if (sync) {
    if (!secrets?.sync) report.warnings.push({ path: CONFIG_FILE.sync, warning: "同步要连同存储桶密钥和同步口令一起恢复：没有解开密钥文件，跳过" });
    else if (!deps.sync?.importSettings) report.warnings.push({ path: CONFIG_FILE.sync, warning: "这个运行环境没有同步，跳过" });
    else {
      if (write) await deps.sync.importSettings({ ...sync, ...secrets.sync });
      report.restored.config.push("同步");
    }
  }
  if (report.ui) report.restored.config.push("界面偏好");
  if (!secrets) {
    const meta = parseJson<{ secrets?: { items?: string[] } | null; secrets_left_out?: string[] }>(byPath.get(VAULT_META));
    report.not_restored = meta?.secrets?.items ?? meta?.secrets_left_out ?? [];
  }
  return report;
}


const TEXT_FILE = /\.(md|json|jsonl|enc|txt)$/i;

/**
 * An export zip → files. The zip usually wraps everything in one folder (「OfferU 数据/…」);
 * that folder is dropped when .offeru/vault.json sits right under it.
 */
export async function unzipBundle(zip: Uint8Array): Promise<BundleFile[]> {
  let entries;
  try {
    entries = zipEntries(zip);
  } catch {
    throw new CoreError("这不是 zip 文件：选「导出全部数据」下载的那个 .zip", "invalid");
  }
  const files = entries.filter((entry) => !entry.name.endsWith("/") && !entry.name.split("/").some((part) => part === "__MACOSX" || part === ".DS_Store"));
  const meta = files.find((entry) => entry.name === VAULT_META || entry.name.endsWith(`/${VAULT_META}`));
  if (!meta) throw new CoreError("zip 里没有 .offeru/vault.json，不是 OfferU 导出的数据", "invalid");
  const prefix = meta.name.slice(0, meta.name.length - VAULT_META.length);
  const out: BundleFile[] = [];
  for (const entry of files) {
    if (!entry.name.startsWith(prefix)) continue;
    const path = entry.name.slice(prefix.length).normalize("NFC");
    const data = await zipRead(zip, entry);
    out.push({ path, content: TEXT_FILE.test(path) ? new TextDecoder().decode(data) : data });
  }
  return out;
}

/**
 * Project threads whose job got another numeric id in this store (or is not here): new conversation
 * id, so the thread stays on its job (or becomes a plain thread) instead of landing on whichever job
 * now has the old number.
 */
async function projectThreadIds(deps: DataBundleDeps, conversations: Array<Conversation & { job_uid?: string }>): Promise<Map<string, { id: string; job_id: number | null }>> {
  const out = new Map<string, { id: string; job_id: number | null }>();
  if (!conversations.some((conversation) => conversation.job_uid)) return out;
  const jobIds = new Map((await deps.store.all("job")).map((job) => [recordUid(job), job.id]));
  for (const conversation of conversations) {
    if (!conversation.job_uid) continue;
    const oldJob = jobIdFromConversationId(conversation.id);
    const job = jobIds.get(conversation.job_uid) ?? null;
    if (job === oldJob && (conversation.job_id ?? oldJob) === job) continue;
    const tail = oldJob === null ? conversation.id.replace(/^conv_/, "") : conversation.id.replace(/^conv_job_\d+_/, "");
    out.set(conversation.id, { id: job ? `conv_job_${job}_${tail}` : `conv_${tail}`, job_id: job });
  }
  return out;
}
