import { dirname, join } from "node:path";

import { AgentConversations, createSearchClient, type AgentRunStore, type CoreStore, type FileStore, type PageRenderer, type SearchClient } from "@offeru/core";

import type { MailRuntime } from "./app-context";
import { llmFromEnv } from "./llm-env";
import { ConfigRuntime } from "./routes/config";
import { nodeConfigFile } from "./routes/companion/config-file";
import { dbPath } from "./paths";
import { createLocalFiles } from "./routes/companion/files";
import { nodeMail } from "./routes/companion/mail";
import { exportResumePdf, exportsDirFor, filesDirFor, nodeFileStore, nodeSchoolLogos, playwrightRenderer } from "./routes/companion/resume";
import type { ToolRuntime } from "./tools";
import { SqliteAgentRunStore } from "./agent-store";
import type { DataBundleDeps } from "./data-bundle";
import { nodeAttachmentFiles } from "./routes/companion/attachments";
import { nodeBackupFiles } from "./routes/companion/backups";
import { nodeConsentFile } from "./routes/companion/consent-file";
import { createCompanionSpaRenderer } from "./routes/companion/spa-fetcher";
import type { SqliteCoreStore } from "./store";
import { CompanionSync } from "./sync";

/**
 * Dev fallback for web search keys when config is not yet loaded:
 * BOCHA_API_KEY / TAVILY_API_KEY / SERPER_API_KEY / EXA_API_KEY / BRAVE_API_KEY.
 */
export function searchFromEnv(env: NodeJS.ProcessEnv = process.env): SearchClient | null {
  const keys = {
    bochaApiKey: env.BOCHA_API_KEY?.trim(),
    tavilyApiKey: env.TAVILY_API_KEY?.trim(),
    serperApiKey: env.SERPER_API_KEY?.trim(),
    exaApiKey: env.EXA_API_KEY?.trim(),
    braveApiKey: env.BRAVE_API_KEY?.trim(),
  };
  if (!keys.bochaApiKey && !keys.tavilyApiKey && !keys.serperApiKey && !keys.exaApiKey && !keys.braveApiKey) return null;
  return createSearchClient(keys, (input, init) => globalThis.fetch(input, init));
}

/**
 * The user's saved settings on this machine (the workbench's 设置 → 模型), shared by
 * the companion server and the CLI so an external Agent's `offeru tool` call uses the
 * same model the workbench does. OFFERU_LLM_* env vars stay a dev fallback.
 */
export function nodeConfigRuntime(): ConfigRuntime {
  return new ConfigRuntime(
    nodeConfigFile(join(dirname(dbPath()), "offeru-ts-config.json"), join(dirname(dbPath()), "config.json")),
    (input, init) => globalThis.fetch(input, init),
    (name) => process.env[name],
  );
}

/** 设置 › 邮箱 account (address + 授权码 + servers), next to the database, owner-only. */
export function mailAccountPath(): string {
  return join(dirname(dbPath()), "offeru-mail.json");
}

export interface NodeToolRuntimeOptions {
  files?: FileStore | null;
  renderer?: PageRenderer | null;
  mailRuntime?: MailRuntime | null;
  agentRuns?: AgentRunStore | null;
  schoolLogos?: ToolRuntime["schoolLogos"];
  runCanvasBatch?: ToolRuntime["runCanvasBatch"];
  spaRender?: ToolRuntime["spaRender"];
}

/** Everything the shared tools get on the Node companion: model, search, network, local files, mailbox. */
export function nodeToolRuntime(
  store: CoreStore,
  config?: ConfigRuntime,
  options: NodeToolRuntimeOptions = {},
): Required<Pick<ToolRuntime, "store" | "llm" | "search" | "fetch" | "spaRender" | "companion">> & Pick<ToolRuntime, "files" | "schoolLogos" | "measure" | "conversations" | "runCanvasBatch" | "exportResumePdf" | "mail"> {
  const uploadsDir = filesDirFor(dbPath());
  const files = createLocalFiles(uploadsDir);
  const uploads = "files" in options ? options.files : nodeFileStore(uploadsDir);
  const renderer = "renderer" in options ? options.renderer : playwrightRenderer();
  const mailRuntime = "mailRuntime" in options ? options.mailRuntime : nodeMail(mailAccountPath());
  const schoolLogos = "schoolLogos" in options ? options.schoolLogos : nodeSchoolLogos();
  const spaRender = ("spaRender" in options ? options.spaRender : createCompanionSpaRenderer()) ?? null;
  return {
    files: uploads,
    schoolLogos,
    measure: renderer ? (html) => renderer.pageCount(html) : null,
    conversations: options.agentRuns ? new AgentConversations(options.agentRuns) : null,
    runCanvasBatch: options.runCanvasBatch ?? null,
    exportResumePdf: (docId, name) => exportResumePdf({ store, files: uploads, renderer }, exportsDirFor(dbPath()), docId, name),
    store,
    llm: () => config?.llm() ?? llmFromEnv(),
    search: () => config?.search() ?? searchFromEnv(),
    fetch: (input, init) => globalThis.fetch(input, init),
    spaRender,
    companion: { handlers: files.handlers, readFile: files.readFile },
    mail: () => mailRuntime?.client() ?? null,
  };
}

/**
 * What 「导出全部数据」 reads and restores on this machine (the CLI's `offeru data export|import`);
 * the same adapters server.ts gives the companion, all under the data directory.
 */
export function nodeDataDeps(store: SqliteCoreStore, config: ConfigRuntime = nodeConfigRuntime()): DataBundleDeps {
  const dir = dirname(dbPath());
  return {
    store,
    config,
    consent: nodeConsentFile(join(dir, "platform-consent.json")),
    files: nodeFileStore(filesDirFor(dbPath())),
    attachmentFiles: nodeAttachmentFiles(dbPath()),
    exportFiles: nodeFileStore(exportsDirFor(dbPath())),
    backups: nodeBackupFiles(dbPath()),
    agentRuns: new SqliteAgentRunStore(store),
    sync: new CompanionSync(store, dir),
    mail: nodeMail(mailAccountPath()),
  };
}
