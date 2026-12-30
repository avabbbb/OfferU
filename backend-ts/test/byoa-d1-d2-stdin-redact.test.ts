// D1 / D2 (BYOA 复核 2026-12-10)：
// D1 — agy 的提示词走命令行参数，spawn 时 stdin 必须是 "ignore"，否则会读 stdin 的 CLI 挂到超时。
// D2 — 外部 Agent 失败时，健康度 last_error（/api/agent/byoa/status、/api/agent/autonomy）
//      和抛给调用方的错误都不能带提示词原文。用哨兵字符串验证。
// 这里的 agy / claude 都是测试里临时写的假 CLI（stub），不是真 CLI。

import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createApp } from "../src/app";
import { NodeSuperAgentRuntime, PROMPT_REDACTED, redactPromptText } from "../src/routes/companion/super-agent";
import { SqliteCoreStore } from "../src/store";

const SENTINEL = "SENTINEL-简历原文-7f3a9c-私密手机号13800001111";
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function fakeBin(scripts: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "offeru-d1d2-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  for (const [id, body] of Object.entries(scripts)) {
    const file = join(dir, process.platform === "win32" ? id + ".exe" : id);
    writeFileSync(file, `#!/usr/bin/env node\n${body}\n`);
    chmodSync(file, 0o755);
  }
  return dir;
}

// Reports how its stdin was wired (/dev/null = spawn stdio "ignore" → character device; "pipe" → FIFO/socket),
// whether the prompt came in argv, then reads stdin to EOF: with an open, never-closed pipe it would hang until the timeout.
const READS_STDIN_THEN_OK = `const st=require("fs").fstatSync(0);const kind=st.isCharacterDevice()?"devnull":(st.isFIFO()||st.isSocket())?"pipe":"other";const argvPrompt=process.argv.slice(2).some(a=>a.startsWith("-p="));let n=0;process.stdin.on("data",d=>n+=d.length);process.stdin.on("end",()=>{process.stdout.write("OK-"+require("path").basename(process.argv[1])+" stdin="+kind+" bytes="+n+" argvPrompt="+argvPrompt);});`;
// Fails and echoes its whole argv (agy gets the prompt as -p=<prompt>) to stderr.
const ECHO_ARGV_FAIL = `process.stderr.write("agy: bad request, argv="+process.argv.slice(2).join(" "));process.exit(3);`;
// Reads the prompt from stdin, echoes a prefixed, truncated piece of it to stderr and fails.
const ECHO_STDIN_FAIL = `let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const i=s.indexOf("SENTINEL");process.stderr.write("claude: could not parse prompt near: "+s.slice(Math.max(0,i-20),i+30)+"\\nnot logged in");process.exit(3);});`;

const posix = process.platform !== "win32";

describe("D1: agy spawns with stdin ignored", () => {
  it.runIf(posix)("agy gets stdin 'ignore' (EOF at once, no timeout); stdin CLIs keep a written-and-closed pipe", async () => {
    const bin = fakeBin({ agy: READS_STDIN_THEN_OK, claude: READS_STDIN_THEN_OK });
    const runtime = new NodeSuperAgentRuntime({ env: { PATH: bin } });

    const t0 = Date.now();
    const agy = await runtime.engine("agy")!.complete({ systemPrompt: "SYS", userPrompt: "回答 OK", timeoutMs: 15_000 });
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(agy.executor).toBe("agy");
    // stdio[0] === "ignore": Node wires the child's fd 0 to /dev/null.
    expect(agy.text).toBe("OK-agy stdin=devnull bytes=0 argvPrompt=true");

    const claude = await runtime.engine("claude")!.complete({ systemPrompt: "SYS", userPrompt: "回答 OK", timeoutMs: 15_000 });
    expect(claude.executor).toBe("claude");
    expect(claude.text).toMatch(/^OK-claude stdin=pipe bytes=[1-9]\d* argvPrompt=false$/);
  }, 20_000);
});

describe("D2: prompt text never reaches health or the caller's error", () => {
  it.runIf(posix)("status and autonomy responses carry no prompt text after agy (argv echo) and claude (stdin echo) both fail", async () => {
    const bin = fakeBin({ agy: ECHO_ARGV_FAIL, claude: ECHO_STDIN_FAIL });
    const superAgent = new NodeSuperAgentRuntime({ env: { PATH: bin } });
    const store = new SqliteCoreStore(":memory:");
    cleanups.push(() => store.close());
    const app = createApp({ store, runtime: "node", storage: "sqlite", superAgent });

    let thrown: Error | null = null;
    try {
      await superAgent.engine("agy")!.complete({ systemPrompt: "你是求职助手。", userPrompt: `候选人简历：${SENTINEL}\n请生成面板`, timeoutMs: 15_000 });
    } catch (err) {
      thrown = err as Error;
    }
    expect(thrown).not.toBeNull();
    expect(thrown!.message).not.toContain("SENTINEL");
    expect(thrown!.message).not.toContain("13800001111");
    expect(thrown!.message).toContain("退出码 3");
    expect(thrown!.message).toContain("not logged in");

    for (const path of ["/api/agent/byoa/status", "/api/agent/autonomy"]) {
      const res = await app.request(path);
      expect(res.status).toBe(200);
      const raw = await res.text();
      expect(raw).not.toContain("SENTINEL");
      expect(raw).not.toContain("13800001111");
      expect(raw).not.toContain("重要执行约束");
      const body = JSON.parse(raw) as { super_agents: Array<{ id: string; health?: { failures: number; last_error: string | null } }> };
      const agy = body.super_agents.find((a) => a.id === "agy")!;
      const claude = body.super_agents.find((a) => a.id === "claude")!;
      expect(agy.health?.failures).toBe(1);
      expect(agy.health?.last_error).toContain("退出码 3");
      expect(agy.health?.last_error).toContain(PROMPT_REDACTED);
      expect(claude.health?.last_error).toContain("not logged in");
    }
  }, 30_000);

  it("an injected executor's error is redacted before health and the rethrow", async () => {
    const bin = fakeBin({ agy: "" });
    const runtime = new NodeSuperAgentRuntime({
      env: { PATH: bin },
      invoke: async () => { throw new Error(`Command failed: agy -p=SYS\n候选人简历：${SENTINEL}`); },
    });
    await expect(runtime.engine("agy")!.complete({ systemPrompt: "SYS", userPrompt: `候选人简历：${SENTINEL}` }))
      .rejects.toThrow(/^Command failed: agy -p=\[prompt redacted\]/);
    const health = runtime.listExecutors().find((e) => e.id === "agy")!.health!;
    expect(health.last_error).not.toContain("SENTINEL");
  });

  it("redactPromptText removes argv prompts and prefixed / truncated echoes, keeps unrelated stderr", () => {
    const prompt = `你是求职助手。\n候选人简历：${SENTINEL}\n请生成面板`;
    const echoed = `error near: ${prompt.slice(10, 40)}\nauthentication required`;
    const out = redactPromptText(`agy --effort low -p=${prompt}\n${echoed}`, [prompt]);
    expect(out).not.toContain("SENTINEL");
    expect(out).not.toContain("候选人简历");
    expect(out).toContain("authentication required");
    expect(out).toContain(PROMPT_REDACTED);
  });
});
