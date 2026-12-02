import type { Server } from "node:http";

import { createAdaptorServer } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { pairingToken } from "./pairing";
import { dbPath } from "./paths";
import { createApp, type AppDeps } from "./app";
import { SqliteAgentRunStore } from "./agent-store";
import { mailAccountPath, nodeConfigRuntime, nodeToolRuntime } from "./node-runtime";
import { agentHost } from "./routes/agent";
import { registerCompanionRoutes } from "./routes/companion";
import { nodeAttachmentFiles, popplerPdfText } from "./routes/companion/attachments";
import { NodeAgentBoard } from "./routes/companion/agent-board";
import { nodeBackupFiles } from "./routes/companion/backups";
import { nodeBossLogin } from "./routes/companion/boss-cli";
import { exportResumePdf, exportsDirFor, filesDirFor, nodeFileStore, nodeSchoolLogos, playwrightRenderer } from "./routes/companion/resume";
import { nodeConsentFile } from "./routes/companion/consent-file";
import { nodeMail } from "./routes/companion/mail";
import { NodeSuperAgentRuntime } from "./routes/companion/super-agent";
import { SqliteBackgroundTaskStore } from "./routes/companion/background-store";
import { CompanionAutonomyScheduler } from "./routes/companion/scheduler";
import { resolveReasoningEngine } from "./routes/career-os";
import { defaultAutonomyPolicy, normalizeAutonomyPolicy, withHotCache } from "@offeru/core";
import { llmFromEnv } from "./llm-env";
import { openStore } from "./store";
import { createMcpHttpHandler } from "./mcpHttp";
import { nodeRuntimeInfo } from "./runtime-identity";
import { CompanionSync } from "./sync";
import type { SqliteCoreStore } from "./store";

export interface ServerOptions {
  /** Serve this built workbench (frontend/dist) at / with an index.html fallback (lite `offeru-ts start`). */
  webDir?: string | null;
}

export function createAppServer(store: SqliteCoreStore, overrides: Partial<AppDeps> = {}, options: ServerOptions = {}): Server {
  // Wrap in L1 HotCachedCoreStore BEFORE passing to sync / scheduler / PDF export / tools so
  // every subsystem shares the exact same cache & invalidation epoch (zero stale reads after sync!).
  const hotStore = withHotCache(store);
  const config = nodeConfigRuntime();
  const files = "files" in overrides ? overrides.files : nodeFileStore(filesDirFor(dbPath()));
  const renderer = "renderer" in overrides ? overrides.renderer : playwrightRenderer();
  const mail = "mail" in overrides ? overrides.mail : nodeMail(mailAccountPath());
  const { search, fetch, companion } = nodeToolRuntime(hotStore, config, { files, renderer, mailRuntime: mail });
  void config.get().catch(() => undefined);
  const deps: AppDeps = {
    store: hotStore,
    pairingToken,
    runtime: "node",
    storage: "sqlite",
    // The model comes from the user's saved settings (/api/config); OFFERU_LLM_* env vars are a dev fallback only.
    llm: (choice) => config.llm(choice) ?? llmFromEnv(),
    config,
    search,
    fetch,
    companion,
    files,
    renderer,
    // Reads deps.files / deps.renderer at call time, so test overrides of either apply here too.
    exportFiles: nodeFileStore(exportsDirFor(dbPath())),
    exportResumePdf: (docId, name) => exportResumePdf({ store: hotStore, files: deps.files, renderer: deps.renderer }, exportsDirFor(dbPath()), docId, name),
    schoolLogos: "schoolLogos" in overrides ? overrides.schoolLogos : nodeSchoolLogos(),
    bossLogin: nodeBossLogin(),
    attachmentFiles: nodeAttachmentFiles(dbPath()),
    pdfText: popplerPdfText(),
    backups: nodeBackupFiles(dbPath()),
    agentBoard: new NodeAgentBoard({ dataDir: dirname(dbPath()) }),
    agentRuns: new SqliteAgentRunStore(store),
    sync: new CompanionSync(hotStore, dirname(dbPath())),
    consent: nodeConsentFile(join(dirname(dbPath()), "platform-consent.json")),
    mail,
    runtimeInfo: nodeRuntimeInfo(process.env, () => process.env.OFFERU_APPROVAL_TOKEN || pairingToken()),
    approvalToken: process.env.OFFERU_APPROVAL_TOKEN ? () => process.env.OFFERU_APPROVAL_TOKEN! : null,
    superAgent: "superAgent" in overrides ? overrides.superAgent : new NodeSuperAgentRuntime(),
    ...overrides,
  };
  if (!("autonomyScheduler" in overrides)) {
    const taskStore = new SqliteBackgroundTaskStore(store);
    const scheduler = new CompanionAutonomyScheduler({
      store: hotStore,
      taskStore,
      getPolicy: async () => {
        const cfg = await config.get().catch(() => null);
        return normalizeAutonomyPolicy(cfg?.autonomy_policy ?? defaultAutonomyPolicy());
      },
      resolveEngine: (policy) => resolveReasoningEngine(deps, policy),
      search,
      mail: () => deps.mail?.client() ?? null,
      autoStart: true,
    });
    deps.autonomyScheduler = scheduler;
    void scheduler.recoverOnStartup().catch((cause) => console.error("background task recovery failed", cause));
  }
  const app = createApp(deps);
  registerCompanionRoutes(app);
  if (options.webDir) {
    const root = options.webDir;
    app.use("/*", serveStatic({ root }));
    // Client-side routes (#/pair/... is a hash, but /jobs etc. may be deep-linked): index.html.
    app.get("*", async (c, next) => (c.req.path.startsWith("/api/") ? next() : serveStatic({ root, path: "index.html" })(c, next)));
  }
  // Runs that were executing when the last process died become resumable.
  void agentHost(deps).state.recoverInterrupted().catch((cause) => console.error("agent recovery failed", cause));
  const mcp = createMcpHttpHandler({
    store: hotStore,
    llm: deps.llm,
    search: deps.search,
    fetch: deps.fetch,
    companion: deps.companion,
    files: deps.files,
    exportResumePdf: deps.exportResumePdf,
    mail: () => deps.mail?.client() ?? null,
  });
  const server = createAdaptorServer({ fetch: app.fetch }) as Server & { offeruRuntime?: AppDeps["runtimeInfo"] };
  const honoListeners = server.listeners("request").slice();
  server.removeAllListeners("request");
  server.on("request", (req, res) => {
    void mcp.handle(req, res).then((handled) => {
      if (handled) return;
      for (const listener of honoListeners) {
        (listener as (r: typeof req, s: typeof res) => void)(req, res);
      }
    }).catch((cause) => {
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: cause instanceof Error ? cause.message : "MCP error" }));
      }
    });
  });
  server.offeruRuntime = deps.runtimeInfo;
  server.on("close", () => {
    deps.autonomyScheduler?.stop();
    void mcp.close();
  });
  return server;
}

export function startHttpServer(store: SqliteCoreStore, port = Number(process.env.OFFERU_TS_PORT || process.env.OFFERU_PORT || 8767), options: ServerOptions = {}): Server {
  const server = createAppServer(store, {}, options);
  server.listen(port, "127.0.0.1", () => {
    console.log(`OfferU TS backend on http://127.0.0.1:${port} (${dbPath()})`);
  });
  return server;
}

export function main(): void {
  const store = openStore(dbPath());
  const server = startHttpServer(store);
  const shutdown = () => {
    server.close(() => {
      store.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && !/cli[^/\\]*\.m?[jt]s$/i.test(process.argv[1])) {
  main();
}
