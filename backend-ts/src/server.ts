import type { Server } from "node:http";

import { createAdaptorServer } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { ingestToken, pairingToken } from "./pairing";
import { dbPath, defaultDataRoot } from "./paths";
import { createApp, isAllowedLoopbackHost, type AppDeps } from "./app";
import type { StartupRecovery } from "./app-context";
import { SqliteAgentRunStore } from "./agent-store";
import { SqliteExtensionStore } from "./extension-store";
import { mailAccountPath, nodeConfigRuntime, nodeToolRuntime } from "./node-runtime";
import { agentHost } from "./routes/agent";
import { toolRuntime } from "./routes/tools";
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
import { ShixisengFetcher } from "./routes/companion/shixiseng";
import { createAcquisitionRuntime } from "./routes/companion/acquisition";
import { createAcquisitionConfigService, effectiveSourceEnabled, SqliteAcquisitionConfigStore } from "./routes/companion/acquisition/config-store";
import { createNodeAcquisitionCatalogProvider, readNodeTenantRoutingConfig } from "./routes/companion/acquisition/node-wiring";
import { sharedBrowserPool } from "./routes/companion/acquisition/browser/pool";
import { createBossActivitySync } from "./routes/companion/board-followup";
import { resolveReasoningEngine } from "./routes/career-os";
import { CoreError, TaskNotifier, consentStatus, defaultAutonomyPolicy, isRiskLocked, normalizeAutonomyPolicy, routeAcquisitionSources, syncUserTimeZoneFromStore, withHotCache, type AcquisitionInput, type AcquisitionSourceId } from "@offeru/core";
import { llmFromEnv } from "./llm-env";
import { openStore } from "./store";
import { createMcpHttpHandler } from "./mcpHttp";
import { nodeRuntimeInfo } from "./runtime-identity";
import { CompanionSync, SyncNotifyingStore } from "./sync";
import type { SqliteCoreStore } from "./store";

export interface ServerOptions {
  /** Serve this built workbench (frontend/dist) at / with an index.html fallback (lite `offeru-ts start`). */
  webDir?: string | null;
}

export function createAppServer(store: SqliteCoreStore, overrides: Partial<AppDeps> = {}, options: ServerOptions = {}): Server {
  // Notify companion auto-sync only AFTER committed mutations; never while a sync itself is running.
  let companionSync: CompanionSync | null = null;
  let activeSync: AppDeps["sync"] = undefined;
  const notifyingStore = new SyncNotifyingStore(store, () => {
    const controller = activeSync ?? companionSync;
    if (!controller) return;
    if (controller.isSyncing?.()) return;
    controller.notifyRecordChange?.();
  });
  // Wrap in L1 HotCachedCoreStore BEFORE passing to sync / scheduler / PDF export / tools so
  // every subsystem shares the exact same cache & invalidation epoch (zero stale reads after sync!).
  const hotStore = withHotCache(notifyingStore);
  // Start with the profile timezone; every request/background tick re-syncs it.
  void syncUserTimeZoneFromStore(hotStore);
  const config = nodeConfigRuntime();
  const files = "files" in overrides ? overrides.files : nodeFileStore(filesDirFor(dbPath()));
  const renderer = "renderer" in overrides ? overrides.renderer : playwrightRenderer();
  const mail = "mail" in overrides ? overrides.mail : nodeMail(mailAccountPath());
  const { search, fetch, spaRender, companion } = nodeToolRuntime(hotStore, config, { files, renderer, mailRuntime: mail });
  void config.get().catch(() => undefined);
  const deps: AppDeps = {
    store: hotStore,
    pairingToken,
    ingestToken,
    runtime: "node",
    storage: "sqlite",
    // The model comes from the user's saved settings (/api/config); OFFERU_LLM_* env vars are a dev fallback only.
    llm: (choice) => config.llm(choice) ?? llmFromEnv(),
    config,
    search,
    fetch,
    spaRender,
    jobAcquisitionFetcher: new ShixisengFetcher(),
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
    extensionStore: "extensionStore" in overrides ? overrides.extensionStore : new SqliteExtensionStore(store),
    sync: (companionSync = new CompanionSync(hotStore, dirname(dbPath()))),
    consent: nodeConsentFile(join(dirname(dbPath()), "platform-consent.json")),
    mail,
    runtimeInfo: nodeRuntimeInfo(process.env, () => process.env.OFFERU_APPROVAL_TOKEN || pairingToken()),
    approvalToken: process.env.OFFERU_APPROVAL_TOKEN ? () => process.env.OFFERU_APPROVAL_TOKEN! : null,
    superAgent: "superAgent" in overrides ? overrides.superAgent : new NodeSuperAgentRuntime(),
    startupRecovery: { status: "ok", checks: {}, failed_checks: [] },
    ...overrides,
  };
  const configStore = new SqliteAcquisitionConfigStore(store.db);
  const sourceEnabled = (id: AcquisitionSourceId) => effectiveSourceEnabled(id, configStore);
  const consentAgreed = async () => {
    const record = deps.consent ? await deps.consent.load().catch(() => null) : null;
    return consentStatus(record).agreed === true;
  };
  const acquisitionOptions = () => ({
    store: hotStore,
    db: store.db,
    fetcher: deps.jobAcquisitionFetcher,
    sourceEnabled,
    sourceTimeoutMs: 15 * 60_000,
    dataDir: dirname(dbPath()),
    consent: consentAgreed,
    // Re-read persisted preferences/tenant overrides on each run so Settings
    // toggles and subscriptions take effect immediately without restart.
    tenantRouting: () => readNodeTenantRoutingConfig(configStore),
  });
  let acquisition: ReturnType<typeof createAcquisitionRuntime> | null = null;
  activeSync = deps.sync ?? undefined;
  if (!("autonomyScheduler" in overrides)) {
    const runtime = createAcquisitionRuntime(acquisitionOptions());
    acquisition = runtime;
    if (!("acquisitionConfig" in overrides)) {
      deps.acquisitionConfig = createAcquisitionConfigService({
        db: store.db,
        store: configStore,
        consent: consentAgreed,
        state: runtime.state,
        sourceEnabled,
        sourceList: () => runtime.sources(),
        catalog: createNodeAcquisitionCatalogProvider(),
      });
    }
    deps.boardLogin = async (source) => {
      const profile = runtime.boardProfile(source);
      if (!profile) throw new CoreError(`未知登录态来源：${source}`, "not_found");
      return {
        view: () => runtime.sidecar.status(profile),
        start: () => runtime.sidecar.startLogin(profile),
        cancel: async () => {
          await runtime.sidecar.cancelLogin(source);
          return runtime.sidecar.status(profile);
        },
        logout: async () => {
          await runtime.sidecar.logout(source);
          return runtime.sidecar.status(profile);
        },
      };
    };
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
      jobAcquisition: async (task, ctx) => {
        const result = await runtime.service.executeTask(task, ctx);
        return {
          result,
          tokens_used: 0,
          needs_user_action: result.outcome_status === "waiting_user_action",
        };
      },
      autoStart: true,
    });
    deps.autonomyScheduler = scheduler;
    if (deps.agentRuns) {
      const notifier = new TaskNotifier({
        ledger: scheduler.ledger,
        runs: deps.agentRuns,
        isConversationBusy: (conversationId) => agentHost(deps).isConversationBusy(conversationId),
      });
      scheduler.setNotifier(notifier);
      deps.taskNotifier = notifier;
    }
    const ledgers = scheduler.ledger;
    deps.jobAcquisition = {
      sources: () => runtime.sources(),
      route: async (input) => {
        const byId = new Map(runtime.sources().map((source) => [source.id, source]));
        const states = await runtime.state.list();
        const now = new Date().toISOString();
        const locked = new Set(states.filter((state) => isRiskLocked(state, now)).map((state) => state.source));
        const consentRecord = deps.consent ? await deps.consent.load().catch(() => null) : null;
        return routeAcquisitionSources(input, {
          enabled: (id) => Boolean(byId.get(id)?.enabled),
          ready: (id) => Boolean(byId.get(id)?.ready),
          consent: consentStatus(consentRecord).agreed === true,
          riskLocked: (id) => locked.has(id),
        });
      },
      consent: async () => {
        const record = deps.consent ? await deps.consent.load().catch(() => null) : null;
        return consentStatus(record).agreed === true;
      },
      control: async ({ task_id, action, conversationId }) => {
        const current = await ledgers.store.getTask(task_id);
        if (!current || current.kind !== "job_acquisition") throw new CoreError("找不到这个采集任务", "not_found");
        if (conversationId && current.conversation_id !== conversationId) throw new CoreError("找不到这个采集任务", "not_found");
        const task = action === "resume" ? await ledgers.resume(task_id) : await ledgers.cancel(task_id);
        if (action === "resume") void scheduler.tick({ manualTrigger: true }).catch(() => undefined);
        return { task_id: task.id, status: task.status, error: task.error };
      },
      enqueue: async (input: AcquisitionInput & { conversationId?: string; runId?: string }) => {
        const labels = input.source_ids.map((id) => runtime.registry.definition(id)?.label ?? id).join("、");
        const { task } = await ledgers.enqueue({
          kind: "job_acquisition",
          title: `${labels}岗位采集：${input.keywords.join("、")}`,
          trigger: "manual",
          dedup_key: [
            "job",
            input.conversationId || "",
            [...input.source_ids].sort().join("+"),
            input.keywords.join(","),
            input.location,
            input.max_results,
            input.hire_type,
          ].join(":"),
          conversation_id: input.conversationId,
          origin_run_id: input.runId,
          payload: {
            source_ids: input.source_ids,
            query: input.keywords.join("、"),
            keywords: input.keywords,
            location: input.location,
            max_results: input.max_results,
            hire_type: input.hire_type,
            include_login_sources: input.include_login_sources,
            include_boss: input.include_boss,
          },
        });
        void scheduler.tick({ manualTrigger: true }).catch(() => undefined);
        return task;
      },
      status: async (filter: { task_id?: string; conversationId?: string; limit?: number }) => {
        const task = filter.task_id ? await ledgers.store.getTask(filter.task_id) : null;
        const owned = task && (!filter.conversationId || task.conversation_id === filter.conversationId);
        const tasks = filter.task_id
          ? [owned ? task : null]
          : filter.conversationId
            ? await ledgers.store.listTasksByConversation(filter.conversationId, filter.limit ?? 5)
            : await ledgers.store.listTasksByStatus(["queued", "running", "waiting_user_action", "completed", "failed"], filter.limit ?? 5);
        const jobTasks = tasks.filter((task): task is NonNullable<typeof task> => Boolean(task) && task!.kind === "job_acquisition");
        const summaries = jobTasks.map((task) => ({
          task_id: task.id,
          status: task.status,
          outcome_status: task.result?.outcome_status ?? null,
          total_fetched: task.result?.total_fetched ?? 0,
          created_count: task.result?.created_count ?? 0,
          updated_count: task.result?.updated_count ?? 0,
          skipped_count: task.result?.skipped_count ?? 0,
          batch_tag: task.result?.batch_tag ?? "",
          warnings: Array.isArray(task.result?.warnings) ? task.result.warnings : [],
          actions_required: Array.isArray(task.result?.actions_required) ? task.result.actions_required : [],
          source_results: Array.isArray(task.result?.source_results) ? task.result.source_results : [],
          error: task.error,
          notification_status: task.notify?.status ?? "none",
          notification_phase: task.notify?.phase ?? null,
          updated_at: task.updated_at,
        }));
        const failed = jobTasks.find((task) => task.notify?.status === "failed_permanent");
        if (filter.task_id && !jobTasks.length) throw new CoreError("找不到这个采集任务", "not_found");
        const consentRecord = deps.consent ? await deps.consent.load().catch(() => null) : null;
        return {
          sources: deps.jobAcquisition!.sources(),
          login_consent: consentStatus(consentRecord).agreed === true,
          tasks: summaries,
          latest_notification_failure: failed
            ? { task_id: failed.id, error: failed.notify?.last_error || "通知投递失败" }
            : null,
          summary: summaries.length ? `最近 ${summaries.length} 条采集任务` : "还没有采集任务",
        };
      },
    };
    void trackStartupRecovery(deps.startupRecovery!, "career_tasks", scheduler.recoverOnStartup());
  }
  // Companion-only verified BOSS read-only pull; reuses the single acquisition sidecar/state
  // (a fallback runtime is only created when a test overrode autonomyScheduler).
  if (!("boardActivitySync" in overrides)) {
    const runtime = acquisition ?? createAcquisitionRuntime(acquisitionOptions());
    deps.boardActivitySync = createBossActivitySync({
      store: hotStore,
      sidecar: runtime.sidecar,
      state: runtime.state,
      consent: deps.consent ?? null,
      sourceEnabled: () => sourceEnabled("boss"),
    });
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
  void trackStartupRecovery(deps.startupRecovery!, "agent_runs", agentHost(deps).state.recoverInterrupted());
  const mcp = createMcpHttpHandler(toolRuntime(deps), {
    pairingToken: deps.pairingToken,
    token: () => process.env.OFFERU_MCP_TOKEN,
  });
  const server = createAdaptorServer({ fetch: app.fetch }) as Server & { offeruRuntime?: AppDeps["runtimeInfo"] };
  const honoListeners = server.listeners("request").slice();
  server.removeAllListeners("request");
  server.on("request", (req, res) => {
    void mcp.handle(req, res).then((handled) => {
      if (handled) return;
      if (!isAllowedLoopbackHost(req.headers.host)) {
        if (!res.headersSent && !res.writableEnded) {
          const body = JSON.stringify({ detail: "Forbidden Host", code: "forbidden" });
          res.writeHead(403, {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(body)),
            "Cache-Control": "no-store",
          });
          res.end(body);
        }
        return;
      }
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
    deps.sync?.stop?.();
    deps.autonomyScheduler?.stop();
    void mcp.close();
    void sharedBrowserPool().close();
  });
  return server;
}

/**
 * Records one startup recovery in what /api/health reports, instead of only a console line:
 * a failure turns the status degraded (the workbench shows 「部分后台恢复未完成」). No error text leaves
 * the process, only the error's class name.
 */
export async function trackStartupRecovery(record: StartupRecovery | null | undefined, name: string, work: Promise<unknown>): Promise<void> {
  const view = record ?? { status: "ok", checks: {}, failed_checks: [] };
  const refresh = () => {
    view.failed_checks = Object.entries(view.checks).filter(([, check]) => check.status === "failed").map(([key]) => key);
    view.status = view.failed_checks.length ? "degraded" : Object.values(view.checks).some((check) => check.status === "running") ? "running" : "ok";
  };
  view.checks[name] = { status: "running" };
  refresh();
  try {
    await work;
    view.checks[name] = { status: "ok" };
  } catch (cause) {
    console.error(`${name} recovery failed`, cause);
    view.checks[name] = { status: "failed", error_id: cause instanceof Error ? cause.name : "Error" };
  }
  refresh();
}

/** Exit code when the port is taken (EADDRINUSE on Linux); the desktop shell also matches the stderr marker. */
export { SyncNotifyingStore } from "./sync";

export const EXIT_PORT_IN_USE = 98;

/**
 * Default port 8766: the only one the workbench talks to (frontend/src/lib/apiBase.ts). A second
 * companion on the same port fails with a clear reason instead of a bare crash.
 */
export function startHttpServer(store: SqliteCoreStore, port = Number(process.env.OFFERU_TS_PORT || process.env.OFFERU_PORT || 8766), options: ServerOptions = {}): Server {
  const server = createAppServer(store, {}, options);
  server.on("error", (cause: NodeJS.ErrnoException) => {
    if (cause.code === "EADDRINUSE") {
      // "Address already in use" is the marker frontend/src-tauri/src/process_lifecycle.rs looks for.
      process.stderr.write(`Address already in use: 127.0.0.1:${port} 已被占用（桌面版、offeru start 或另一个本机后端正在运行）。先关掉占用它的进程，或用 OFFERU_TS_PORT 换一个端口。\n`);
      process.exit(EXIT_PORT_IN_USE);
    }
    process.stderr.write(`OfferU 本机后端无法监听 127.0.0.1:${port}：${cause.code ?? cause.message}\n`);
    process.exit(1);
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`OfferU TS backend on http://127.0.0.1:${port} (${dbPath()})`);
  });
  return server;
}

export function main(): void {
  // Same default as the CLI (paths.ts): never the cwd; the desktop shell always sets it.
  if (!process.env.OFFERU_DATA_DIR && !process.env.OFFERU_DB_PATH) process.env.OFFERU_DATA_DIR = defaultDataRoot();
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
