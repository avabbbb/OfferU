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

export const PROMPT_REDACTED = "[prompt redacted]";

const PROMPT_FRAGMENT_CHARS = 12;

/**
 * Strip prompt text (resumes, mail bodies…) out of an external Agent's error output before it is
 * stored in health (`last_error`, served by /api/agent/byoa/status and /api/agent/autonomy) or
 * returned to the caller (D2). Removes `-p=` / `--prompt=` argv values and every run of output that
 * shares a ≥12-char fragment with the prompt, so a CLI echoing the prompt — whole, truncated or
 * prefixed with its own text — leaks nothing.
 */
export function redactPromptText(text: string, prompts: readonly string[]): string {
  let out = text.replace(/(^|\s)(-p|--prompt)=[^\n]*/g, `$1$2=${PROMPT_REDACTED}`);
  const k = PROMPT_FRAGMENT_CHARS;
  const grams = new Set<string>();
  for (const prompt of prompts) {
    for (let i = 0; i + k <= prompt.length; i += 1) grams.add(prompt.slice(i, i + k));
  }
  if (!grams.size || out.length < k) return out;
  const covered = new Uint8Array(out.length);
  for (let i = 0; i + k <= out.length; i += 1) {
    if (grams.has(out.slice(i, i + k))) covered.fill(1, i, i + k);
  }
  let result = "";
  for (let i = 0; i < out.length; i += 1) {
    if (!covered[i]) { result += out[i]; continue; }
    result += PROMPT_REDACTED;
    while (i + 1 < out.length && covered[i + 1]) i += 1;
  }
  out = result;
  return out;
}

function runCommandWithPrompt(
  executable: string,
  args: string[],
  options: { stdinText?: string; timeoutMs: number; cwd?: string; redact?: readonly string[] },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(executable);
    const promptInArgv = options.stdinText === undefined;
    // SECURITY (C1): NEVER execute a Windows .cmd/.bat shell with untrusted prompt text in argv!
    if (promptInArgv && isWinBatch) {
      reject(new CoreError("出于命令注入防护，禁止通过 cmd.exe shell 以命令行参数传递不可信提示词；请改用支持标准输入的原生可执行文件。", "forbidden"));
      return;
    }
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    // Prompt in argv (agy): stdin is /dev/null so a CLI that also reads stdin sees EOF instead of
    // hanging until the timeout (D1). Prompt on stdin: pipe, written and closed below.
    const stdio: ["ignore" | "pipe", "pipe", "pipe"] = [promptInArgv ? "ignore" : "pipe", "pipe", "pipe"];
    let child: ReturnType<typeof spawn>;
    try {
      if (isWinBatch) {
        // Safe Windows .cmd/.bat invocation without `shell: true` (avoids DEP0190, quoting bugs on "", and cmd metachar injection).
        const commandLine = `"${[quoteCmdToken(executable), ...args.map(quoteCmdToken)].join(" ")}"`;
        child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", commandLine], {
          cwd: options.cwd,
          windowsHide: true,
          windowsVerbatimArguments: true,
          stdio,
        });
      } else {
        child = spawn(executable, args, {
          cwd: options.cwd,
          windowsHide: true,
          stdio,
        });
      }
    } catch {
      // Node's spawn error text can carry the argv (and with it the prompt): report a fixed message (D2).
      return reject(new CoreError("外部 Agent 启动失败。", "upstream"));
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
    child.on("error", (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      finish(() => reject(new CoreError(`外部 Agent 启动失败${code ? `（${code}）` : ""}。`, "upstream")));
    });
    child.on("close", (code, signal) => {
      finish(() => {
        if (code !== 0) {
          // Only the exit code and a redacted, truncated stderr (or stdout) — never argv or prompt text (D2).
          const detail = redactPromptText((stderr || stdout).trim().slice(0, 4000), options.redact ?? []).slice(0, 260);
          return reject(new CoreError(`外部 Agent 退出码 ${code ?? signal ?? "unknown"}${detail ? `: ${detail}` : ""}`, "upstream"));
        }
        resolve(stdout.trim());
      });
    });
    if (!promptInArgv) {
      child.stdin?.write(options.stdinText, "utf8");
      child.stdin?.end();
    }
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
    // D1: short prompts keep the verified `stdin: ignore` + `-p=<prompt>` path.
    // Long prompts must NEVER be silently truncated: fail explicitly so the engine fails over to a stdin-streaming agent.
    if (combined.length > 26_000) {
      throw new CoreError(`agy 超出 Windows 命令行长度限制（${combined.length} 字符），已拒绝静默截断并自动故障转移至支持 stdin 的外部 Agent`, "invalid");
    }
    runPromise = runCommandWithPrompt(exe, [
      "--disable-slash-commands",
      "--effort", "low",
      "--print-timeout", `${timeoutSec}s`,
      "--output-format", "text",
      `-p=${combined}`,
    ], { timeoutMs: timeoutMs + 5000, cwd: isolatedCwd, redact: [combined] });
  } else if (desc.id === "claude") {
    runPromise = runCommandWithPrompt(exe, ["-p", "--tools", "", "--output-format", "text"], { stdinText: combined, timeoutMs, cwd: isolatedCwd, redact: [combined] });
  } else if (desc.id === "codex") {
    runPromise = runCommandWithPrompt(exe, ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "-"], { stdinText: combined, timeoutMs, cwd: isolatedCwd, redact: [combined] });
  } else if (desc.id === "gemini") {
    runPromise = runCommandWithPrompt(exe, ["-p", "-"], { stdinText: combined, timeoutMs, cwd: isolatedCwd, redact: [combined] });
  } else if (desc.id === "omp" || desc.id === "pi") {
    runPromise = runCommandWithPrompt(exe, ["-p", "--no-session"], { stdinText: combined, timeoutMs, cwd: isolatedCwd, redact: [combined] });
  } else {
    runPromise = runCommandWithPrompt(exe, ["run"], { stdinText: combined, timeoutMs, cwd: isolatedCwd, redact: [combined] });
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

export type SuperAgentAuthProbeResult = string | {
  output?: string;
  error?: string;
  status?: "ready" | "unauthenticated" | "unknown";
  headless_supported?: boolean;
};

const AUTH_FAILURE_RE = /(?:401|unauthenticated|not logged in|login required|not authenticated)/i;
const AUTH_READY_RE = /\b(?:ready|logged in|authenticated|signed in)\b/i;
const CREDENTIAL_PATHS: Partial<Record<SuperAgentDescriptor["id"], string[]>> = {
  claude: [join(homedir(), ".claude", ".credentials.json"), join(homedir(), ".claude.json")],
  codex: [join(homedir(), ".codex", "auth.json")],
  gemini: [join(homedir(), ".gemini", "oauth_creds.json")],
  opencode: [join(homedir(), ".local", "share", "opencode", "auth.json")],
  omp: [join(homedir(), ".omp", "auth.json")],
  pi: [join(homedir(), ".pi", "auth.json")],
};

function classifyAuthProbeText(text: string): "ready" | "unauthenticated" | "unknown" {
  if (AUTH_FAILURE_RE.test(text)) return "unauthenticated";
  if (AUTH_READY_RE.test(text)) return "ready";
  return "unknown";
}

export class NodeSuperAgentRuntime implements SuperAgentService {
  private readonly health = new Map<SuperAgentDescriptor["id"], HealthEntry>();
  private readonly authStatus = new Map<SuperAgentDescriptor["id"], "ready" | "unauthenticated" | "unknown">();
  private readonly headlessSupport = new Map<SuperAgentDescriptor["id"], boolean>();
  private probeCache: { at: number; list: SuperAgentDescriptor[] } | null = null;

  constructor(
    private readonly options: {
      env?: NodeJS.ProcessEnv;
      cwd?: string;
      /** Injectable executor for deterministic failover unit testing. */
      invoke?: (desc: SuperAgentDescriptor, req: ReasoningRequest) => Promise<ReasoningResponse>;
      /** Injectable auth liveness probe for deterministic G13 tests. */
      probeAuth?: (desc: SuperAgentDescriptor) => Promise<SuperAgentAuthProbeResult> | SuperAgentAuthProbeResult;
      probeTtlMs?: number;
      now?: () => number;
    } = {},
  ) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private async probeAuthFor(desc: SuperAgentDescriptor): Promise<{ status: "ready" | "unauthenticated" | "unknown"; headless_supported?: boolean }> {
    if (this.options.probeAuth) {
      try {
        const result = await this.options.probeAuth(desc);
        if (typeof result === "string") return { status: classifyAuthProbeText(result) };
        if (result && typeof result === "object") {
          if (result.status === "ready" || result.status === "unauthenticated" || result.status === "unknown") {
            return { status: result.status, headless_supported: result.headless_supported };
          }
          const text = `${result.output ?? ""}\n${result.error ?? ""}`;
          return { status: classifyAuthProbeText(text), headless_supported: result.headless_supported };
        }
      } catch (cause) {
        return { status: classifyAuthProbeText(cause instanceof Error ? cause.message : String(cause)) };
      }
    }
    // Real companion (no custom env): a missing known credential file is explicit unauthenticated evidence.
    if (this.options.env === undefined) {
      const paths = CREDENTIAL_PATHS[desc.id];
      if (paths && paths.length) return { status: paths.some((file) => existsSync(file)) ? "ready" : "unauthenticated" };
    }
    // Custom env / inconclusive probe output stays "unknown" and remains in failover_chain.
    return { status: "unknown" };
  }

  async probeExecutors(): Promise<SuperAgentDescriptor[]> {
    const now = this.now();
    const ttl = this.options.probeTtlMs ?? 30_000;
    if (this.probeCache && now - this.probeCache.at < ttl) return this.probeCache.list;
    const base = this.listExecutors();
    const probed = await Promise.all(base.map(async (desc) => {
      if (!desc.available || !desc.executable) return { ...desc, auth_status: "unknown" as const };
      const result = await this.probeAuthFor(desc);
      return {
        ...desc,
        auth_status: result.status,
        headless_supported: result.headless_supported ?? desc.headless_supported,
      };
    }));
    this.authStatus.clear();
    this.headlessSupport.clear();
    for (const item of probed) {
      this.authStatus.set(item.id, item.auth_status ?? "unknown");
      this.headlessSupport.set(item.id, item.headless_supported);
    }
    this.probeCache = { at: now, list: probed };
    return probed;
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
        headless_supported: this.headlessSupport.get(id) ?? true,
        auth_status: this.authStatus.get(id) ?? "unknown",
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
    // Exclude unauthenticated / non-headless hosts (auth_status unknown stays eligible).
    const available = this.listExecutors().filter((item) =>
      item.available && item.executable && item.headless_supported !== false && item.auth_status !== "unauthenticated");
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
            // Defense in depth for D2: whatever the executor threw, health and the caller only get prompt-free text.
            const raw = cause instanceof Error ? cause.message : String(cause);
            const safe = redactPromptText(raw, [request.systemPrompt, request.userPrompt]);
            lastError = safe === raw ? cause : new CoreError(safe, cause instanceof CoreError ? cause.code : "upstream");
            stats.failures += 1;
            stats.lastError = safe.slice(0, 240);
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
