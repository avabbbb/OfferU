// Companion-only External Super Agent Executor (BYOA — Bring Your Own Agent):
// Inherits already-logged-in local Super Agents (agy / claude / codex / gemini / opencode / omp / pi)
// with:
//   - Automatic self-healing failover chain across healthy installed Agents
//   - Live per-agent health/latency scorecard & 30s circuit-breaker cooldown
//   - Security: isolated tmpdir cwd, zero shell argv injection on Windows .cmd/.bat
// Never imported by browser local-web or Cloudflare Worker.

import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { CoreError, type ReasoningEngine, type ReasoningRequest, type ReasoningResponse } from "@offeru/core";
import type { SuperAgentDescriptor, SuperAgentHealth, SuperAgentService } from "../career-os";
import { which } from "./agent-board";

export type { SuperAgentDescriptor, SuperAgentHealth, SuperAgentService };

const KNOWN_WINDOWS_CANDIDATES: Record<SuperAgentDescriptor["id"], string[]> = {
  agy: [join(homedir(), "AppData", "Local", "Programs", "Antigravity", "bin", "agy.exe")],
  claude: [join(homedir(), ".local", "bin", "claude.exe"), join(homedir(), "AppData", "Roaming", "npm", "claude.cmd")],
  codex: [join(homedir(), "AppData", "Roaming", "npm", "codex.cmd"), join(homedir(), ".bun", "bin", "codex.exe")],
  gemini: [join(homedir(), "AppData", "Roaming", "npm", "gemini.cmd"), join(homedir(), ".bun", "bin", "gemini.exe")],
  opencode: [join(homedir(), ".local", "bin", "opencode.exe"), join(homedir(), "AppData", "Roaming", "npm", "opencode.cmd")],
  omp: [join(homedir(), ".bun", "bin", "omp.exe")],
  pi: [join(homedir(), ".bun", "bin", "pi.exe"), join(homedir(), "AppData", "Roaming", "npm", "pi.cmd")],
};

const DISPLAY_NAME: Record<SuperAgentDescriptor["id"], string> = {
  agy: "Antigravity CLI (agy)",
  claude: "Claude Code",
  codex: "OpenAI Codex CLI",
  gemini: "Gemini CLI",
  opencode: "OpenCode",
  omp: "Oh My Pi (omp)",
  pi: "Pi Coding Agent",
};

const PROBE_ORDER: SuperAgentDescriptor["id"][] = ["agy", "claude", "codex", "gemini", "opencode", "omp", "pi"];
const CIRCUIT_COOLDOWN_MS = 30_000;

function resolveExecutable(id: SuperAgentDescriptor["id"], env: NodeJS.ProcessEnv, probeKnownWindows = true): string | null {
  const override = env[`OFFERU_SUPER_AGENT_${id.toUpperCase()}_BIN`];
  if (override && existsSync(override)) return override;
  const fromPath = which(id, env);
  if (fromPath) return fromPath;
  if (probeKnownWindows && process.platform === "win32") {
    for (const candidate of KNOWN_WINDOWS_CANDIDATES[id]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function estimateTokens(input: string, output: string): number {
  return Math.max(1, Math.round((input.length + output.length) / 3));
}

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const CMD_METACHARS = /[&|<>^%\r\n"]/;

function quoteCmdToken(token: string): string {
  if (CMD_METACHARS.test(token)) {
    throw new CoreError("出于命令注入防护，拒绝包含特殊 Shell 控制符的外部 Agent 路径或参数。", "forbidden");
  }
  return token === "" || /\s/.test(token) ? `"${token}"` : token;
}

function killProcessTree(child: ReturnType<typeof spawn>): void {
  try {
    if (process.platform === "win32" && child.pid) {
      execFile("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true }, () => {});
    }
    child.kill();
  } catch {
    // best-effort cleanup
  }
}

function runCommandWithPrompt(
  executable: string,
  args: string[],
  options: { stdinText?: string; timeoutMs: number; cwd?: string },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(executable);
    if (options.stdinText !== undefined) {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      let child: ReturnType<typeof spawn>;
      try {
        if (isWinBatch) {
          // Safe Windows .cmd/.bat invocation without `shell: true` (avoids DEP0190, quoting bugs on "", and cmd metachar injection).
          const commandLine = `"${[quoteCmdToken(executable), ...args.map(quoteCmdToken)].join(" ")}"`;
          child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", commandLine], {
            cwd: options.cwd,
            windowsHide: true,
            windowsVerbatimArguments: true,
            stdio: ["pipe", "pipe", "pipe"],
          });
        } else {
          child = spawn(executable, args, {
            cwd: options.cwd,
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"],
          });
        }
      } catch (err) {
        return reject(err);
      }
      let stdout = "";
      let stderr = "";
      let outBytes = 0;
      const timer = setTimeout(() => {
        killProcessTree(child);
        finish(() => reject(new CoreError(`外部 Agent 执行超时（>${Math.round(options.timeoutMs / 1000)}s）`, "upstream")));
      }, options.timeoutMs);
      const append = (whichStream: "out" | "err", chunk: Buffer | string) => {
        const text = String(chunk);
        outBytes += Buffer.byteLength(text, "utf8");
        if (outBytes > MAX_OUTPUT_BYTES) {
          killProcessTree(child);
          finish(() => reject(new CoreError("外部 Agent 输出超过 4 MB 上限，已中止。", "upstream")));
          return;
        }
        if (whichStream === "out") stdout += text;
        else stderr += text;
      };
      child.stdout?.on("data", (chunk) => append("out", chunk));
      child.stderr?.on("data", (chunk) => append("err", chunk));
      child.stdin?.on("error", () => { /* Ignore EPIPE if child exits before consuming stdin */ });
      child.on("error", (err) => finish(() => reject(err)));
      child.on("close", (code) => {
        finish(() => {
          if (code !== 0) return reject(new CoreError(`外部 Agent 退出码 ${code}: ${(stderr || stdout).trim().slice(0, 260)}`, "upstream"));
          resolve(stdout.trim());
        });
      });
      child.stdin?.write(options.stdinText, "utf8");
      child.stdin?.end();
      return;
    }

    // SECURITY (C1): NEVER execute a Windows .cmd/.bat shell with untrusted prompt text in argv!
    if (isWinBatch) {
      reject(new CoreError("出于命令注入防护，禁止通过 cmd.exe shell 以命令行参数传递不可信提示词；请改用支持标准输入的原生可执行文件。", "forbidden"));
      return;
    }

    execFile(executable, args, {
      cwd: options.cwd,
      timeout: options.timeoutMs,
      maxBuffer: MAX_OUTPUT_BYTES,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) {
        const msg = String(stderr || stdout || error.message || "外部 Agent 调用失败").trim().slice(0, 260);
        reject(new CoreError(`外部 Agent 调用失败：${msg}`, "upstream"));
        return;
      }
      resolve(String(stdout ?? "").trim());
    });
  });
}

interface HealthEntry {
  calls: number;
  successes: number;
  failures: number;
  totalLatencyMs: number;
  lastError: string | null;
  lastOkAt: string | null;
  circuitOpenUntil: number;
}

function invokeDescriptor(
  desc: SuperAgentDescriptor,
  request: ReasoningRequest,
): Promise<ReasoningResponse> {
  const exe = desc.executable!;
  const timeoutMs = Math.max(15_000, Math.min(300_000, request.timeoutMs ?? 90_000));
  const timeoutSec = Math.max(15, Math.round(timeoutMs / 1000));
  const combined = [
    request.systemPrompt,
    "",
    "重要执行约束：不要调用任何本地文件、搜索或终端工具，仅基于以下上下文直接输出最终答案。",
    "---",
    request.userPrompt,
    ...(request.expectJson ? ["", "重要：只输出严格合法的 JSON，不要添加解释、寒暄或多余文本。"] : []),
  ].join("\n");

  const t0 = Date.now();
  const isolatedCwd = tmpdir();
  let runPromise: Promise<string>;

  if (desc.id === "agy") {
    // Guard against Windows CreateProcess 32KB command-line ceiling
    const safeArgPrompt = combined.length > 26_000
      ? `${combined.slice(0, 25_900)}\n[提示词已按 Windows 命令行上限截断]`
      : combined;
    runPromise = runCommandWithPrompt(exe, [
      "--disable-slash-commands",
      "--effort", "low",
      "--print-timeout", `${timeoutSec}s`,
      "--output-format", "text",
      `-p=${safeArgPrompt}`,
    ], { timeoutMs: timeoutMs + 5000, cwd: isolatedCwd });
  } else if (desc.id === "claude") {
    runPromise = runCommandWithPrompt(exe, ["-p", "--tools", "", "--output-format", "text"], { stdinText: combined, timeoutMs, cwd: isolatedCwd });
  } else if (desc.id === "codex") {
    runPromise = runCommandWithPrompt(exe, ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "-"], { stdinText: combined, timeoutMs, cwd: isolatedCwd });
  } else if (desc.id === "gemini") {
    runPromise = runCommandWithPrompt(exe, ["-p", "-"], { stdinText: combined, timeoutMs, cwd: isolatedCwd });
  } else if (desc.id === "omp" || desc.id === "pi") {
    runPromise = runCommandWithPrompt(exe, ["-p", "--no-session"], { stdinText: combined, timeoutMs, cwd: isolatedCwd });
  } else {
    runPromise = runCommandWithPrompt(exe, ["run"], { stdinText: combined, timeoutMs, cwd: isolatedCwd });
  }

  return runPromise.then((text) => ({
    text,
    executor: desc.id,
    origin: "external_agent",
    model: desc.name,
    tokens_used: estimateTokens(combined, text),
    duration_ms: Date.now() - t0,
  }));
}

export class NodeSuperAgentRuntime implements SuperAgentService {
  private readonly health = new Map<SuperAgentDescriptor["id"], HealthEntry>();

  constructor(
    private readonly options: {
      env?: NodeJS.ProcessEnv;
      cwd?: string;
      /** Injectable executor for deterministic failover unit testing. */
      invoke?: (desc: SuperAgentDescriptor, req: ReasoningRequest) => Promise<ReasoningResponse>;
      now?: () => number;
    } = {},
  ) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private healthEntry(id: SuperAgentDescriptor["id"]): HealthEntry {
    let entry = this.health.get(id);
    if (!entry) {
      entry = { calls: 0, successes: 0, failures: 0, totalLatencyMs: 0, lastError: null, lastOkAt: null, circuitOpenUntil: 0 };
      this.health.set(id, entry);
    }
    return entry;
  }

  private healthView(id: SuperAgentDescriptor["id"]): SuperAgentHealth {
    const entry = this.health.get(id);
    const now = this.now();
    if (!entry) {
      return { calls: 0, successes: 0, failures: 0, avg_latency_ms: 0, last_error: null, last_ok_at: null, circuit_open: false };
    }
    return {
      calls: entry.calls,
      successes: entry.successes,
      failures: entry.failures,
      avg_latency_ms: entry.successes > 0 ? Math.round(entry.totalLatencyMs / entry.successes) : 0,
      last_error: entry.lastError,
      last_ok_at: entry.lastOkAt,
      circuit_open: entry.circuitOpenUntil > now,
    };
  }

  listExecutors(): SuperAgentDescriptor[] {
    const env = this.options.env ?? process.env;
    const probeKnownWindows = this.options.env === undefined;
    return PROBE_ORDER.map((id) => {
      const executable = resolveExecutable(id, env, probeKnownWindows);
      return {
        id,
        name: DISPLAY_NAME[id],
        executable,
        available: Boolean(executable),
        headless_supported: true,
        health: this.healthView(id),
      };
    });
  }

  /**
   * Returns a self-healing failover ReasoningEngine across all installed BYOA Super Agents:
   * tries preferredId first (if available), skips circuit-broken agents unless all are open,
   * and automatically fails over to the next healthy installed Agent on transient failure.
   */
  engine(preferredId?: string): ReasoningEngine | null {
    const available = this.listExecutors().filter((item) => item.available && item.executable);
    if (!available.length) return null;

    const ordered = preferredId
      ? [
        ...available.filter((item) => item.id === preferredId),
        ...available.filter((item) => item.id !== preferredId),
      ]
      : available;

    const primary = ordered[0];
    const runImpl = this.options.invoke ?? invokeDescriptor;

    return {
      origin: "external_agent",
      name: primary.id,
      model: primary.name,
      complete: async (request: ReasoningRequest): Promise<ReasoningResponse> => {
        const now = this.now();
        const healthy = ordered.filter((item) => this.healthEntry(item.id).circuitOpenUntil <= now);
        const candidates = healthy.length ? healthy : ordered;
        let lastError: unknown = null;

        for (const candidate of candidates) {
          const stats = this.healthEntry(candidate.id);
          stats.calls += 1;
          const t0 = this.now();
          try {
            const response = await runImpl(candidate, request);
            stats.successes += 1;
            stats.totalLatencyMs += Math.max(1, response.duration_ms || (this.now() - t0));
            stats.lastError = null;
            stats.lastOkAt = new Date(this.now()).toISOString();
            stats.circuitOpenUntil = 0;
            return response;
          } catch (cause) {
            lastError = cause;
            stats.failures += 1;
            stats.lastError = (cause instanceof Error ? cause.message : String(cause)).slice(0, 240);
            stats.circuitOpenUntil = this.now() + CIRCUIT_COOLDOWN_MS;
          }
        }
        throw lastError instanceof Error
          ? lastError
          : new CoreError("所有已安装的外部 Agent 均调用失败，请检查登录状态或稍后重试。", "upstream");
      },
    };
  }
}
