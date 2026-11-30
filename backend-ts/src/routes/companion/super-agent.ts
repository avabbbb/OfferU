// Companion-only External Super Agent Executor (Hark+):
// Inherits already-logged-in local Super Agents (agy / claude / codex / omp / opencode)
// so OfferU can perform real-model proactive reasoning, Generative Panel synthesis,
// and Skill Distillation even when no BYOK API key is configured.
// Never imported by browser local-web or Cloudflare Worker.

import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { CoreError, type ReasoningEngine, type ReasoningRequest, type ReasoningResponse } from "@offeru/core";
import type { SuperAgentDescriptor, SuperAgentService } from "../career-os";
import { which } from "./agent-board";

export type { SuperAgentDescriptor, SuperAgentService };

const KNOWN_WINDOWS_CANDIDATES: Record<SuperAgentDescriptor["id"], string[]> = {
  agy: ["D:\\Antigravity\\bin\\agy.exe", join(homedir(), "AppData", "Local", "Programs", "Antigravity", "bin", "agy.exe")],
  claude: [join(homedir(), ".local", "bin", "claude.exe"), join(homedir(), "AppData", "Roaming", "npm", "claude.cmd")],
  codex: [join(homedir(), "AppData", "Roaming", "npm", "codex.cmd"), join(homedir(), ".bun", "bin", "codex.exe")],
  omp: [join(homedir(), ".bun", "bin", "omp.exe")],
  opencode: [join(homedir(), ".local", "bin", "opencode.exe"), join(homedir(), "AppData", "Roaming", "npm", "opencode.cmd")],
};

const DISPLAY_NAME: Record<SuperAgentDescriptor["id"], string> = {
  agy: "Antigravity CLI (agy)",
  claude: "Claude Code",
  codex: "OpenAI Codex CLI",
  omp: "Oh My Pi (omp)",
  opencode: "OpenCode",
};

const PROBE_ORDER: SuperAgentDescriptor["id"][] = ["agy", "claude", "codex", "opencode", "omp"];

function resolveExecutable(id: SuperAgentDescriptor["id"], env: NodeJS.ProcessEnv): string | null {
  const override = env[`OFFERU_SUPER_AGENT_${id.toUpperCase()}_BIN`];
  if (override && existsSync(override)) return override;
  const fromPath = which(id, env);
  if (fromPath) return fromPath;
  if (process.platform === "win32") {
    for (const candidate of KNOWN_WINDOWS_CANDIDATES[id]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function estimateTokens(input: string, output: string): number {
  return Math.max(1, Math.round((input.length + output.length) / 3));
}

function runCommandWithPrompt(
  executable: string,
  args: string[],
  options: { stdinText?: string; timeoutMs: number; cwd?: string },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const needsShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(executable);
    if (options.stdinText !== undefined) {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const child = spawn(executable, args, {
        cwd: options.cwd,
        windowsHide: true,
        shell: needsShell,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* best-effort */ }
        finish(() => reject(new CoreError(`外部 Agent 执行超时（>${Math.round(options.timeoutMs / 1000)}s）`, "upstream")));
      }, options.timeoutMs);
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("error", (err) => finish(() => reject(err)));
      child.on("close", (code) => {
        finish(() => {
          if (code !== 0) return reject(new CoreError(`外部 Agent 退出码 ${code}: ${(stderr || stdout).trim().slice(0, 260)}`, "upstream"));
          resolve(stdout.trim());
        });
      });
      child.stdin.write(options.stdinText, "utf8");
      child.stdin.end();
      return;
    }

    // SECURITY (C1): NEVER execute a Windows .cmd/.bat shell with untrusted prompt text in argv!
    // execFile without shell avoids cmd.exe metacharacter injection (&, |, %VAR%, ^).
    if (needsShell) {
      reject(new CoreError("出于命令注入防护，禁止通过 cmd.exe shell 以命令行参数传递不可信提示词；请改用支持标准输入的原生可执行文件。", "forbidden"));
      return;
    }

    execFile(executable, args, {
      cwd: options.cwd,
      timeout: options.timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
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

function createCliEngine(desc: SuperAgentDescriptor, cwd: string): ReasoningEngine {
  const exe = desc.executable!;
  return {
    origin: "external_agent",
    name: desc.id,
    model: desc.name,
    async complete(request: ReasoningRequest): Promise<ReasoningResponse> {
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
      let text = "";
      const isolatedCwd = tmpdir();
      if (desc.id === "agy") {
        // agy.exe headless --print in an empty temp cwd with --effort low (direct execFile, no shell!).
        text = await runCommandWithPrompt(exe, [
          "--disable-slash-commands",
          "--effort", "low",
          "--print-timeout", `${timeoutSec}s`,
          "--output-format", "text",
          `-p=${combined}`,
        ], { timeoutMs: timeoutMs + 5000, cwd: isolatedCwd });
      } else if (desc.id === "claude") {
        // Pass prompt via stdin + disable local tools + run in isolated tmpdir
        text = await runCommandWithPrompt(exe, ["-p", "--tools", "", "--output-format", "text"], { stdinText: combined, timeoutMs, cwd: isolatedCwd });
      } else if (desc.id === "codex") {
        // Pass prompt via stdin + read-only sandbox + isolated tmpdir
        text = await runCommandWithPrompt(exe, ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "-"], { stdinText: combined, timeoutMs, cwd: isolatedCwd });
      } else if (desc.id === "omp") {
        text = await runCommandWithPrompt(exe, ["-p", "--no-session"], { stdinText: combined, timeoutMs, cwd: isolatedCwd });
      } else {
        // OpenCode: pass via stdin instead of argv to prevent any shell/argv injection, in isolated tmpdir
        text = await runCommandWithPrompt(exe, ["run"], { stdinText: combined, timeoutMs, cwd: isolatedCwd });
      }

      const durationMs = Date.now() - t0;
      return {
        text,
        executor: desc.id,
        origin: "external_agent",
        model: desc.name,
        tokens_used: estimateTokens(combined, text),
        duration_ms: durationMs,
      };
    },
  };
}

export class NodeSuperAgentRuntime implements SuperAgentService {
  constructor(
    private readonly options: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
  ) {}

  listExecutors(): SuperAgentDescriptor[] {
    const env = this.options.env ?? process.env;
    return PROBE_ORDER.map((id) => {
      const executable = resolveExecutable(id, env);
      return {
        id,
        name: DISPLAY_NAME[id],
        executable,
        available: Boolean(executable),
        headless_supported: true,
      };
    });
  }

  engine(preferredId?: string): ReasoningEngine | null {
    const list = this.listExecutors();
    const picked = (preferredId ? list.find((item) => item.id === preferredId && item.available) : null)
      ?? list.find((item) => item.available)
      ?? null;
    if (!picked || !picked.executable) return null;
    return createCliEngine(picked, this.options.cwd ?? process.cwd());
  }
}
