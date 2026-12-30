// Module G Part G-3 (G13): agy never silently truncates; async auth liveness probe feeds failover_chain.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NodeSuperAgentRuntime, type SuperAgentAuthProbeResult } from "../src/routes/companion/super-agent";
import type { SuperAgentDescriptor } from "../src/routes/career-os";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "offeru-wave-g-g13-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeCmdStub(dir: string, name: string, body = "@echo off\r\nexit /b 0\r\n"): string {
  const file = join(dir, `${name}.cmd`);
  writeFileSync(file, body);
  return file;
}

function writeStdinEchoCmd(dir: string, name: string): string {
  const script = join(dir, `${name}-stub.cjs`);
  writeFileSync(script, [
    "let input = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => { input += chunk; });",
    "process.stdin.on('end', () => { process.stdout.write('RECEIVED:' + input.length); });",
  ].join("\n"));
  if (process.platform !== "win32") {
    const executable = join(dir, name);
    writeFileSync(executable, `#!${process.execPath}\n` + readFileSync(script, "utf8"), { mode: 0o755 });
    return executable;
  }
  const body = `@echo off\r\n"${process.execPath}" "${script}"\r\n`;
  return writeCmdStub(dir, name, body);
}

describe("G13 super-agent agy long-prompt safety", () => {
  it("rejects agy prompts > 26,000 chars explicitly instead of silently truncating", async () => {
    const dir = tempDir();
    const agy = writeCmdStub(dir, "agy");
    const runtime = new NodeSuperAgentRuntime({
      env: { PATH: dir, PATHEXT: ".CMD;.EXE", OFFERU_SUPER_AGENT_AGY_BIN: agy },
    });
    const engine = runtime.engine("agy");
    expect(engine).not.toBeNull();
    await expect(engine!.complete({ systemPrompt: "SYS", userPrompt: "L".repeat(30_000) }))
      .rejects.toThrow(/超出 Windows 命令行长度限制.*拒绝静默截断/);
  });

  it("fails over a > 30,000-char prompt to a stdin-streaming agent with zero truncation", async () => {
    const dir = tempDir();
    const agy = writeCmdStub(dir, "agy");
    const claude = writeStdinEchoCmd(dir, "claude");
    const runtime = new NodeSuperAgentRuntime({
      env: {
        PATH: dir,
        PATHEXT: ".CMD;.EXE",
        OFFERU_SUPER_AGENT_AGY_BIN: agy,
        OFFERU_SUPER_AGENT_CLAUDE_BIN: claude,
      },
    });
    const userPrompt = "你".repeat(30_000);
    const response = await runtime.engine("agy")!.complete({ systemPrompt: "你是求职助手。", userPrompt });
    expect(response.executor).toBe("claude");
    const expected = [
      "你是求职助手。",
      "",
      "重要执行约束：不要调用任何本地文件、搜索或终端工具，仅基于以下上下文直接输出最终答案。",
      "---",
      userPrompt,
    ].join("\n");
    expect(response.text).toBe(`RECEIVED:${expected.length}`);
    expect(Number(response.text.split(":")[1])).toBeGreaterThan(30_000);
  }, 25_000);
});

describe("G13 async auth liveness probe", () => {
  it("classifies ready/unknown/unauthenticated honestly, caches TTL, and excludes unauth/non-headless from failover", async () => {
    const dir = tempDir();
    const ids = ["agy", "claude", "codex", "gemini", "opencode", "omp", "pi"] as const;
    const env: NodeJS.ProcessEnv = { PATH: dir, PATHEXT: ".CMD;.EXE" };
    for (const id of ids) {
      env[`OFFERU_SUPER_AGENT_${id.toUpperCase()}_BIN`] = writeCmdStub(dir, id);
    }
    const probeResults: Record<string, SuperAgentAuthProbeResult> = {
      agy: "401 Unauthorized: token expired",
      claude: "window title: inconclusive output",
      codex: "not logged in",
      gemini: "authenticated as user@example.com",
      opencode: { status: "ready" },
      omp: { status: "ready", headless_supported: false },
      pi: { output: "login required" },
    };
    let probeCalls = 0;
    let now = 100_000;
    const runtime = new NodeSuperAgentRuntime({
      env,
      now: () => now,
      probeTtlMs: 30_000,
      probeAuth: async (desc: SuperAgentDescriptor) => {
        probeCalls += 1;
        return probeResults[desc.id];
      },
      invoke: async (desc) => ({
        text: `ok-${desc.id}`,
        executor: desc.id,
        origin: "external_agent",
        model: desc.name,
        tokens_used: 1,
        duration_ms: 1,
      }),
    });

    const probed = await runtime.probeExecutors();
    const status = Object.fromEntries(probed.map((item) => [item.id, item.auth_status]));
    expect(status).toMatchObject({
      agy: "unauthenticated",
      claude: "unknown",
      codex: "unauthenticated",
      gemini: "ready",
      opencode: "ready",
      omp: "ready",
      pi: "unauthenticated",
    });
    expect(probed.find((item) => item.id === "omp")?.headless_supported).toBe(false);
    expect(probeCalls).toBe(ids.length);

    // Cached within TTL
    await runtime.probeExecutors();
    expect(probeCalls).toBe(ids.length);
    now += 31_000;
    await runtime.probeExecutors();
    expect(probeCalls).toBe(ids.length * 2);

    // Failover excludes unauthenticated + non-headless hosts while keeping ready/unknown.
    const failover = probed
      .filter((item) => item.available && item.headless_supported !== false && item.auth_status !== "unauthenticated")
      .map((item) => item.id);
    expect(failover).toEqual(["claude", "gemini", "opencode"]);
    const engine = runtime.engine("agy");
    expect(engine).not.toBeNull();
    const response = await engine!.complete({ systemPrompt: "SYS", userPrompt: "hi" });
    expect(response.executor).toBe("claude");
    const codexPreferred = runtime.engine("codex")!.complete({ systemPrompt: "SYS", userPrompt: "hi" });
    expect((await codexPreferred).executor).toBe("claude");
    // omp is ready but not headless_supported → never selected even when preferred.
    expect((await runtime.engine("omp")!.complete({ systemPrompt: "SYS", userPrompt: "hi" })).executor).toBe("claude");
  });
});
