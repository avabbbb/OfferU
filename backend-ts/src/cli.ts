#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { NodeAgentBoard } from "./routes/companion/agent-board";
import { NodeSuperAgentRuntime } from "./routes/companion/super-agent";
import { dbPath, defaultDataRoot } from "./paths";
import { startHttpServer } from "./server";
import { AGENT_TOOL_SPECS, ALL_TOOL_SPECS, CAPABILITIES, CoreError, buildByoaContextPack, executeByoaBatch, syncUserTimeZoneFromStore, isCoreError, nowIso, todayIso, TOOL_GROUPS, TOOL_INSTRUCTIONS, toolBrief, toolManual, withHotCache } from "@offeru/core";

import { nodeConfigRuntime, nodeDataDeps, nodeToolRuntime } from "./node-runtime";
import { sharedBrowserPool } from "./routes/companion/acquisition/browser/pool";
import { createCompanionSpaRenderer } from "./routes/companion/spa-fetcher";
import { SqliteAgentRunStore } from "./agent-store";
import { executeCanvasBatch } from "./routes/agent-canvas";
import { CompanionSync } from "./sync";
import { HANDOFF_HOW, HandoffLlm } from "./handoff";
import { callTool, TOOL_NAMES } from "./tools";
import { openStore } from "./store";
import { importBundle, unzipBundle } from "./data-bundle";
import { exportDataToDir, importDataFromDir } from "./data-folder";
import { APP_VERSION } from "./runtime-identity";

const DEFAULT_WEB_ORIGIN = "https://offeru.avabbbb.com";

const HELP = `OfferU TS CLI

usage:
  offeru-ts tool                         tools, grouped, one line each
  offeru-ts tool --json                  the same list as JSON
  offeru-ts tool <name> [<name>…] --help full description and input schema
  offeru-ts tool <name> [json|@file|-]   run a tool; prints JSON, {"error", "code"} + exit 1 on failure
                                         code: invalid | not_found | conflict | forbidden | unsupported |
                                         not_configured (e.g. no search key) | upstream (search provider failed) | internal
      [--answers @answers.json]          no model configured: model calls come back as {"handoff"} for the calling
                                         Agent to answer; rerun with its answers until the tool finishes
  offeru-ts context [--job <id>] [--query <text>]
                                         BYOA 1-shot grounded career context pack (profile, overview, goal, memories, job, vault)
  offeru-ts batch <json_array|@file|->   BYOA parallel read / serial write batch execution in one hot-cached process
  offeru-ts recipe [<id>]                common flows (which tools, in what order, rules)
  offeru-ts sync [status]                end-to-end encrypted S3 / R2 sync: settings, pending changes, last result
  offeru-ts sync now                     pull + push now (same engine and bucket as the workbench, web version included)
  offeru-ts sync configure [json|@file|-] {endpoint, bucket, region, accessKeyId, secretAccessKey, prefix, pathStyle, passphrase} | {"clear":true}
      [--endpoint <url>] [--bucket <name>] [--region <r>] [--prefix <p>] [--access-key-id <id>] [--path-style|--no-path-style]
                                         flags override the JSON; secrets never go on the command line: put them in the
                                         JSON on stdin (-) or in $OFFERU_SYNC_SECRET_ACCESS_KEY / $OFFERU_SYNC_PASSPHRASE
  offeru-ts sync pair [--web-origin <url>] [--json]
                                         a link that connects the web version (default ${DEFAULT_WEB_ORIGIN}) to this
                                         bucket; it opens only with the sync passphrase and expires in 30 minutes.
                                         --json: {url, expires_at}. Not set up yet: {"error", "code":"not_configured"}
  offeru-ts data export <dir> [--zip] [--secrets] [--json]
                                         export everything into a folder of plain files (docs/vault.md): records as
                                         Markdown, settings in .offeru/config/, uploads in 附件/, Agent history; <dir> is
                                         empty, new, or an earlier export (files keep their paths). --zip: also <dir>.zip.
                                         --secrets: also seal model keys, the mail 授权码 and the sync keys + passphrase into
                                         .offeru/secrets.enc with a passphrase from $OFFERU_EXPORT_PASSPHRASE or the first
                                         line of stdin (never a flag). Without it there is no secrets file.
  offeru-ts data import <dir|file.zip> [--dry-run] [--secrets] [--json]
                                         restore an export: records upsert by uid through save (logged, undoable), settings,
                                         attachments, Agent history; the keys only with the export passphrase
                                         ($OFFERU_EXPORT_PASSPHRASE, or stdin with --secrets). A wrong passphrase stops
                                         before anything is written. Bad files are skipped and listed in errors; files
                                         without a uid get one written back (not with --dry-run or a zip)
  offeru-ts serve
  offeru-ts doctor
  offeru-ts start [--web] [--no-browser]
      serve the built workbench (frontend/dist) and the API on 127.0.0.1:8766, open #/pair/<code>.
      --web connects the hosted web app (https://offeru.avabbbb.com) directly to this local API.
global: --data-dir <dir> (else $OFFERU_DATA_DIR)
        --actor <name> (else $OFFERU_ACTOR, else "agent"): who the change log and the Agent board credit
        --pretty

tools: ${TOOL_NAMES.join(", ")}
`;

const here = dirname(fileURLToPath(import.meta.url));

function openBrowser(url: string): void {
  const [cmd, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true, windowsHide: true }).unref();
  } catch {
    // the URL is printed; the user opens it
  }
}

function takeFlag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  args.splice(index, index + 1 < args.length ? 2 : 1);
  return value;
}

function takeSwitch(args: string[], name: string): boolean {
  const index = args.indexOf(name);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}

const AGENT_TOOLS = new Set(AGENT_TOOL_SPECS.map((spec) => spec.name));

/** The built-in Agent's one-line brief, with its tool_manual pointers turned into the CLI's --help. */
function cliBrief(spec: (typeof ALL_TOOL_SPECS)[number]): string {
  return toolBrief(spec)
    .replace(/tool_manual\(names=\["(\w+)"\]\)/g, "offeru tool $1 --help")
    .replace(/tool_manual/g, `offeru tool ${spec.name} --help`);
}

/** `offeru tool`: what an agent reads first. One line per tool, grouped; full schemas only on --help. */
function toolIndex(): string {
  const byName = new Map(ALL_TOOL_SPECS.map((spec) => [spec.name, spec]));
  const seen = new Set<string>();
  const lines = [TOOL_INSTRUCTIONS, ""];
  const line = (name: string) => {
    const spec = byName.get(name);
    if (!spec || seen.has(name)) return;
    seen.add(name);
    lines.push(`  ${name}: ${cliBrief(spec)}${AGENT_TOOLS.has(name) ? "" : "（只给用户本人用）"}`);
  };
  for (const group of TOOL_GROUPS) {
    lines.push(`${group.title}`);
    group.tools.forEach(line);
  }
  const rest = ALL_TOOL_SPECS.filter((spec) => !seen.has(spec.name));
  if (rest.length) {
    lines.push("其他");
    rest.forEach((spec) => line(spec.name));
  }
  lines.push("", `常用流程（offeru recipe <id>）：${CAPABILITIES.filter((cap) => cap.steps.length).map((cap) => `${cap.id} ${cap.title}`).join("；")}`);
  lines.push("参数和字段：offeru tool <name> --help。调用：offeru tool <name> '<json>'，中文或 PowerShell 用 @args.json。");
  return lines.join("\n") + "\n";
}

/**
 * `sync configure` input: JSON (arg, @file or - for stdin) + flags + secrets from env.
 * Secrets have no flags on purpose: argv shows up in `ps` and shell history.
 */
function syncConfigureInput(args: string[], stdinText?: string): Record<string, unknown> {
  const flags: Array<[string, string]> = [
    ["--endpoint", "endpoint"], ["--bucket", "bucket"], ["--region", "region"], ["--prefix", "prefix"], ["--access-key-id", "accessKeyId"],
  ];
  const fromFlags: Record<string, unknown> = {};
  for (const [flag, key] of flags) {
    const value = takeFlag(args, flag);
    if (value !== undefined) fromFlags[key] = value;
  }
  if (takeSwitch(args, "--path-style")) fromFlags.pathStyle = true;
  if (takeSwitch(args, "--no-path-style")) fromFlags.pathStyle = false;
  const input = { ...(args[0] ? payloadOf(args[0], stdinText) as Record<string, unknown> : {}), ...fromFlags };
  if (!input.secretAccessKey && process.env.OFFERU_SYNC_SECRET_ACCESS_KEY) input.secretAccessKey = process.env.OFFERU_SYNC_SECRET_ACCESS_KEY;
  if (!input.passphrase && process.env.OFFERU_SYNC_PASSPHRASE) input.passphrase = process.env.OFFERU_SYNC_PASSPHRASE;
  return input;
}

function payloadOf(raw: string | undefined, stdinText?: string): unknown {
  // utf-8-sig like Python: PowerShell writes a BOM.
  const text = raw === "-"
    ? (stdinText !== undefined ? stdinText : readFileSync(0, "utf8"))
    : raw?.startsWith("@")
      ? readFileSync(raw.slice(1), "utf8")
      : raw || "{}";
  return JSON.parse(text.replace(/^\uFEFF/, "") || "{}");
}

/** Format the hosted pairing link for `offeru start --web`, appending `?port=` for non-default ports. */
export function formatStartWebUrl(webOrigin: string, port: number, webCode?: string): string {
  const base = webOrigin.replace(/\/+$/, "");
  if (!webCode) return `${base}/`;
  const portQuery = port !== 8766 ? `?port=${port}` : "";
  return `${base}/#/pair/${webCode}${portQuery}`;
}

export async function runCli(argv: string[] = process.argv.slice(2), stdinText?: string): Promise<number> {
  const args = [...argv];
  // Python `offeru --data-dir <dir> ...`: the Skill command pins the database of this install.
  const dataDir = takeFlag(args, "--data-dir");
  if (dataDir) process.env.OFFERU_DATA_DIR = dataDir;
  // One default for start / serve / tool / doctor, independent of the cwd (paths.ts), and visible
  // to everything that reads the env (runtime identity data_root, acquisition profiles).
  else if (!process.env.OFFERU_DATA_DIR && !process.env.OFFERU_DB_PATH) process.env.OFFERU_DATA_DIR = defaultDataRoot();
  const actor = takeFlag(args, "--actor") || process.env.OFFERU_ACTOR || "agent";
  const command = args.shift() || "help";
  const pretty = args.includes("--pretty");
  const prettyIndex = args.indexOf("--pretty");
  if (prettyIndex >= 0) args.splice(prettyIndex, 1);

  if (command === "help" || command === "--help" || command === "-h") {
    process.stdout.write(HELP);
    return 0;
  }
  if (command === "doctor") {
    const includeByoa = takeSwitch(args, "--byoa");
    const byoaRuntime = includeByoa ? new NodeSuperAgentRuntime() : null;
    const superAgents = byoaRuntime
      ? (byoaRuntime.probeExecutors ? await byoaRuntime.probeExecutors() : byoaRuntime.listExecutors())
      : undefined;
    process.stdout.write(JSON.stringify({
      ok: true,
      service: "OfferU TS",
      version: process.env.OFFERU_VERSION || APP_VERSION,
      runtime: "node",
      database: dbPath(),
      tools: TOOL_NAMES,
      ...(superAgents
        ? {
          byoa: {
            super_agents: superAgents,
            failover_chain: superAgents
              .filter((item) => item.available && item.headless_supported !== false && item.auth_status !== "unauthenticated")
              .map((item) => item.id),
          },
        }
        : {}),
    }, null, pretty ? 2 : 0) + "\n");
    return 0;
  }

  const answersArg = takeFlag(args, "--answers");
  const asJson = takeSwitch(args, "--json");
  const wantsHelp = takeSwitch(args, "--help") || takeSwitch(args, "-h");
  const print = (value: unknown) => process.stdout.write(JSON.stringify(value, null, pretty || wantsHelp ? 2 : 0) + "\n");

  if (command === "tool" && !args[0]) {
    if (asJson) {
      print(ALL_TOOL_SPECS.map((spec) => ({ name: spec.name, brief: cliBrief(spec), agent: AGENT_TOOLS.has(spec.name) })));
    } else {
      process.stdout.write(toolIndex());
    }
    return 0;
  }

  if (command === "tool" && wantsHelp) {
    const result = toolManual(ALL_TOOL_SPECS, { names: args });
    print(result);
    return result.ok ? 0 : 1;
  }

  if (command === "recipe") {
    const result = toolManual(ALL_TOOL_SPECS, args[0] ? { capability: args[0] } : {});
    print(result.ok && !args[0] ? result.index?.capabilities : result.ok ? result.capability : result);
    return result.ok ? 0 : 1;
  }

  const rawStore = openStore(dbPath());
  const store = withHotCache(rawStore);
  // 用户时区：档案 profile.timezone > OFFERU_TZ > TZ > 系统 > UTC，启动时读一次（之后的 tool 调用也会再同步）。
  await syncUserTimeZoneFromStore(store);
  // The model the workbench saved (设置 → 模型), loaded before the first call; OFFERU_LLM_* env is the fallback.
  const config = nodeConfigRuntime();
  await config.get().catch(() => undefined);
  const agentRuns = new SqliteAgentRunStore(rawStore);
  const spaRender = createCompanionSpaRenderer();
  const runtime = nodeToolRuntime(store, config, {
    agentRuns,
    spaRender,
    runCanvasBatch: (input) => executeCanvasBatch({
      store,
      runtime: "node",
      storage: "sqlite",
      agentRuns,
      llm: () => config.llm(),
      search: () => config.search(),
      fetch: (u, init) => globalThis.fetch(u, init),
      spaRender,
    }, input),
  });
  try {
    if (command === "context") {
      try {
        await new NodeAgentBoard({ dataDir: dirname(dbPath()) }).recordClientCall(actor).catch(() => "");
        const jobRaw = takeFlag(args, "--job");
        const query = takeFlag(args, "--query");
        const jobId = jobRaw ? Number(jobRaw) : null;
        if (jobRaw && (!Number.isSafeInteger(jobId) || (jobId ?? 0) <= 0)) {
          throw new CoreError("--job 需要正整数岗位 id", "invalid");
        }
        const pack = await buildByoaContextPack(store, { actor, now: nowIso(), today: todayIso() }, { jobId, query });
        process.stdout.write(JSON.stringify(pack, null, pretty ? 2 : 0) + "\n");
        return 0;
      } catch (cause) {
        const code = isCoreError(cause) ? cause.code : "internal";
        process.stdout.write(JSON.stringify({ error: cause instanceof Error ? cause.message : String(cause), code }) + "\n");
        return 1;
      }
    }

    if (command === "batch") {
      try {
        await new NodeAgentBoard({ dataDir: dirname(dbPath()) }).recordClientCall(actor).catch(() => "");
        const calls = payloadOf(args[0]);
        const result = await executeByoaBatch(calls, (tool, toolArgs) => callTool(tool, toolArgs, runtime, actor));
        process.stdout.write(JSON.stringify(result, null, pretty ? 2 : 0) + "\n");
        return result.ok ? 0 : 1;
      } catch (cause) {
        const code = isCoreError(cause) ? cause.code : cause instanceof SyntaxError ? "invalid" : "internal";
        const message = cause instanceof SyntaxError ? `参数不是合法 JSON：${cause.message}` : cause instanceof Error ? cause.message : String(cause);
        process.stdout.write(JSON.stringify({ error: message, code }) + "\n");
        return 1;
      }
    }

    if (command === "sync") {
      const sub = args.shift() || "status";
      const sync = new CompanionSync(store, dirname(dbPath()));
      try {
        if (sub === "pair") {
          const origin = takeFlag(args, "--web-origin") || process.env.OFFERU_WEB_ORIGIN || DEFAULT_WEB_ORIGIN;
          if (!/^https?:\/\/[^/\s]+\/?$/.test(origin)) {
            print({ error: `--web-origin 要是网页版的地址（例如 ${DEFAULT_WEB_ORIGIN}），不带路径`, code: "invalid" });
            return 1;
          }
          const link = await sync.pairing(origin);
          if (!link) {
            print({
              error: "还没有设置同步，生成不了配对链接",
              code: "not_configured",
              hint: "先运行 offeru sync configure（--endpoint/--bucket/--region/--access-key-id，Secret 和口令放 $OFFERU_SYNC_SECRET_ACCESS_KEY / $OFFERU_SYNC_PASSPHRASE 或标准输入的 JSON）",
            });
            return 1;
          }
          if (asJson) print(link);
          else {
            process.stdout.write(link.url + "\n");
            process.stderr.write(`把这条链接发给用户：打开后输入同步口令即可连上，${new Date(link.expires_at).toLocaleString("zh-CN", { hour12: false })} 前有效。\n`);
          }
          return 0;
        }
        const result = sub === "status"
          ? await sync.status()
          : sub === "now"
            ? await sync.syncNow()
            : sub === "configure"
              ? await sync.configure(syncConfigureInput(args, stdinText))
              : null;
        if (result === null) {
          process.stderr.write(HELP);
          return 2;
        }
        print(result);
        return 0;
      } catch (cause) {
        const code = (cause as { code?: unknown })?.code;
        process.stdout.write(JSON.stringify({ error: cause instanceof Error ? cause.message : String(cause), ...(typeof code === "string" ? { code: `sync_${code}` } : {}) }) + "\n");
        return 1;
      }
    }

    if (command === "data") {
      const sub = args.shift();
      const dryRun = takeSwitch(args, "--dry-run");
      const zip = takeSwitch(args, "--zip");
      const withSecrets = takeSwitch(args, "--secrets");
      const dir = args[0];
      if ((sub !== "export" && sub !== "import") || !dir) {
        process.stderr.write(HELP);
        return 2;
      }
      // Never a flag: argv shows up in `ps` and shell history.
      const passphrase = process.env.OFFERU_EXPORT_PASSPHRASE
        || (withSecrets ? (stdinText !== undefined ? stdinText : readFileSync(0, "utf8")).split(/\r?\n/)[0] : "")
        || undefined;
      try {
        const deps = nodeDataDeps(rawStore, config);
        if (sub === "export") {
          if (withSecrets && !passphrase) throw new CoreError("--secrets 要一个导出口令：放 $OFFERU_EXPORT_PASSPHRASE 或标准输入第一行");
          const result = await exportDataToDir(deps, dir, { now: nowIso(), passphrase: withSecrets ? passphrase : undefined, zip });
          if (asJson) print(result);
          else {
            const { counts, attachments, config: settings, secrets, secret_items } = result.summary;
            process.stdout.write(`已导出到 ${result.dir}${result.zip ? `（另存 ${result.zip}）` : ""}：档案 ${counts.profile}、记忆 ${counts.memory}、岗位 ${counts.job}、事项 ${counts.event}、文档 ${counts.doc}，附件 ${attachments} 个。\n`);
            if (settings.length) process.stdout.write(`设置：${settings.join("、")}（.offeru/config/）\n`);
            if (secrets) process.stdout.write(`密钥和授权已用口令加密在 .offeru/secrets.enc：${secret_items.join("、")}\n`);
            else if (secret_items.length) process.stdout.write(`没有导出密钥和授权（${secret_items.join("、")}）：要带上就加 --secrets 并给导出口令\n`);
            if (result.orphans.length) process.stdout.write(`这些旧文件对应的记录已经不在了，没有动它们：\n${result.orphans.map((path) => `  ${path}`).join("\n")}\n`);
          }
          return 0;
        }
        const ctx = { actor, now: nowIso(), today: todayIso() };
        const isZip = dir.toLowerCase().endsWith(".zip") && existsSync(dir) && statSync(dir).isFile();
        const report = isZip
          ? await importBundle(deps, await unzipBundle(new Uint8Array(readFileSync(dir))), ctx, { passphrase, dryRun })
          : await importDataFromDir(deps, dir, ctx, { passphrase, dryRun });
        const { writes, ...rest } = report;
        const result = { ...rest, uid_written: isZip || dryRun ? [] : writes.map((file) => file.path) };
        if (asJson) print(result);
        else {
          process.stdout.write(`${dryRun ? "（试运行，没有写入）" : ""}新建 ${report.created.length}、更新 ${report.updated.length}、没变 ${report.unchanged}、冲突 ${report.conflicts.length}、出错 ${report.errors.length}\n`);
          const { restored } = report;
          process.stdout.write(`附件 ${restored.attachments}、导出的简历 ${restored.exported_pdfs}、对话附件 ${restored.agent_attachments}、备份 ${restored.backups}、对话 ${restored.conversations}；设置：${restored.config.join("、") || "无"}\n`);
          if (report.secrets === "restored") process.stdout.write("密钥和授权：已恢复\n");
          else if (report.secrets === "skipped") process.stdout.write(`密钥和授权没有恢复（${report.not_restored.join("、") || "密钥文件"}）：设 $OFFERU_EXPORT_PASSPHRASE 或加 --secrets 从标准输入给导出口令\n`);
          else if (report.not_restored.length) process.stdout.write(`这份导出没有带密钥和授权（${report.not_restored.join("、")}），要在设置里重新填\n`);
          for (const item of [...report.created.map((x) => ({ ...x, verb: "新建" })), ...report.updated.map((x) => ({ ...x, verb: "更新" }))]) process.stdout.write(`  ${item.verb} ${item.type} #${item.id}  ${item.path}\n`);
          for (const conflict of report.conflicts) process.stdout.write(`  冲突 uid ${conflict.uid}：${conflict.paths.join("、")}（都没导入，删掉多余的副本再导入）\n`);
          for (const error of report.errors) process.stdout.write(`  出错 ${error.path}：${error.error}\n`);
          for (const warning of report.warnings) process.stdout.write(`  提醒 ${warning.path}：${warning.warning}\n`);
        }
        return 0;
      } catch (cause) {
        const code = isCoreError(cause) ? cause.code : "internal";
        process.stdout.write(JSON.stringify({ error: cause instanceof Error ? cause.message : String(cause), code }) + "\n");
        return 1;
      }
    }

    if (command === "tool") {
      const name = args.shift()!;
      try {
        // Agent board bookkeeping: --actor is the calling Agent; never fails the call.
        await new NodeAgentBoard({ dataDir: dirname(dbPath()) }).recordClientCall(actor).catch(() => "");
        // No model configured: the calling Agent is the model (see handoff.ts).
        const handoff = runtime.llm() ? null : new HandoffLlm(answersArg ? payloadOf(answersArg, stdinText) as Record<string, string> : {});
        if (handoff) runtime.llm = () => handoff;
        let result: unknown;
        try {
          result = await callTool(name, payloadOf(args[0], stdinText), runtime, actor);
        } catch (cause) {
          if (!handoff?.pending.length) throw cause;
        }
        // A tool may catch a model failure and go on (evaluate marks the job failed); pending prompts still win.
        if (handoff?.pending.length) result = { handoff: { how: HANDOFF_HOW, pending: handoff.pending } };
        process.stdout.write(JSON.stringify(result, null, pretty ? 2 : 0) + "\n");
        return 0;
      } catch (cause) {
        // {"error", "code"} on stdout, exit 1. code is CoreError.code (invalid / not_found / conflict / forbidden /
        // unsupported / not_configured / upstream); bad JSON args are invalid; anything else is internal.
        const code = isCoreError(cause) ? cause.code : cause instanceof SyntaxError ? "invalid" : "internal";
        const message = cause instanceof SyntaxError ? `参数不是合法 JSON：${cause.message}` : cause instanceof Error ? cause.message : String(cause);
        process.stdout.write(JSON.stringify({ error: message, code }) + "\n");
        return 1;
      }
    }

    if (command === "start") {
      // Python `offeru start` (lite): workbench + API on one origin, :8766, one-time pair link.
      // With --web: expose the local API on :8766 and open https://offeru.avabbbb.com/#/pair/<code>
      // so the hosted web app talks straight to this companion without needing frontend/dist or S3/R2.
      process.env.OFFERU_RUNTIME_MODE ||= "lite";
      const webMode = args.includes("--web");
      const noBrowser = args.includes("--no-browser");
      const webDir = process.env.OFFERU_WEB_DIR || [resolve(here, "web"), resolve(here, "../../frontend/dist")].find((dir) => existsSync(join(dir, "index.html")));
      if (!webDir && !webMode) throw new Error("没找到工作台页面（frontend/dist）。先 npm --prefix frontend run build，加 --web 直连网页版，或设置 OFFERU_WEB_DIR");
      const port = Number(process.env.OFFERU_TS_PORT || process.env.OFFERU_PORT || 8766);
      const server = startHttpServer(rawStore, port, { webDir: webDir ?? null });
      const info = (server as unknown as { offeruRuntime?: { mintPairCode?: () => string } }).offeruRuntime;
      const localCode = webDir ? info?.mintPairCode?.() : undefined;
      const webCode = info?.mintPairCode?.();
      const localUrl = `http://127.0.0.1:${port}/${localCode ? `#/pair/${localCode}` : ""}`;
      const webOrigin = (process.env.OFFERU_WEB_ORIGIN || process.env.OFFERU_WEB_URL || "https://offeru.avabbbb.com").replace(/\/+$/, "");
      const webUrl = formatStartWebUrl(webOrigin, port, webCode);
      if (webDir) process.stdout.write(`OfferU: ${localUrl}\n`);
      process.stdout.write(`Web: ${webUrl}\n`);
      if (!noBrowser) openBrowser(webMode ? webUrl : localUrl);
      await new Promise<void>((done) => {
        const close = () => server.close(() => done());
        process.on("SIGINT", close);
        process.on("SIGTERM", close);
      });
      return 0;
    }

    if (command === "serve") {
      const server = startHttpServer(rawStore);
      await new Promise<void>((resolve) => {
        const close = () => server.close(() => resolve());
        process.on("SIGINT", close);
        process.on("SIGTERM", close);
      });
      return 0;
    }

    process.stderr.write(HELP);
    return 2;
  } finally {
    if (command !== "serve" && command !== "start") {
      rawStore.close();
      await sharedBrowserPool().close().catch(() => undefined);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runCli(process.argv.slice(2)).then((code) => {
    if (code !== 0) process.exitCode = code;
  }).catch((cause) => {
    process.stderr.write(`OfferU TS CLI: ${cause instanceof Error ? cause.message : String(cause)}\n`);
    process.exitCode = 1;
  });
}
