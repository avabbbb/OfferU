// Zero-spawn in-process CLI runner for fast, low-memory automated CI tests (~100x faster
// than spawning 30+ `node --import tsx src/cli.ts` OS subprocesses, ~1/100th cumulative RAM),
// with optional real-subprocess mode via `OFFERU_TEST_SUBPROCESS=1`.
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { runCli } from "../../src/cli";

const here = dirname(fileURLToPath(import.meta.url));
const backendRoot = join(here, "../..");

let serial: Promise<unknown> = Promise.resolve();

export function ensureBundledCli(): Promise<string> {
  return Promise.resolve(join(backendRoot, "src/cli.ts"));
}

/**
 * Execute OfferU's real CLI entrypoint `runCli` with isolated env, stdin, and captured
 * stdout/stderr (serialized so concurrent test calls never interleave process globals).
 */
export function runBundledCli(
  dir: string,
  args: string[],
  env: Record<string, string> = {},
  stdin?: string,
  stripOfferuLlmEnv = true,
): Promise<{ code: number; out: string; err: string }> {
  if (process.env.OFFERU_TEST_SUBPROCESS === "1") {
    const base = stripOfferuLlmEnv
      ? Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OFFERU_LLM_")))
      : { ...process.env };
    return new Promise((done) => {
      const child = execFile(process.execPath, ["--import", "tsx", join(backendRoot, "src/cli.ts"), ...args], {
        cwd: backendRoot,
        env: { ...base, OFFERU_DATA_DIR: dir, OFFERU_DB_PATH: join(dir, "offeru.db"), ...env },
      }, (error, stdout, stderr) => done({ code: error ? Number(error.code) : 0, out: stdout, err: stderr }));
      if (stdin !== undefined) child.stdin?.end(stdin);
    });
  }

  const work = serial.catch(() => undefined).then(async () => {
    const savedEnv: Record<string, string | undefined> = {};
    const keysToTouch = new Set<string>(["OFFERU_DATA_DIR", "OFFERU_DB_PATH", "OFFERU_ACTOR", "OFFERU_EXPORT_PASSPHRASE", "OFFERU_SYNC_SECRET_ACCESS_KEY", "OFFERU_SYNC_PASSPHRASE", ...Object.keys(env)]);
    if (stripOfferuLlmEnv) {
      for (const key of Object.keys(process.env)) {
        if (key.startsWith("OFFERU_LLM_")) keysToTouch.add(key);
      }
    }
    for (const key of keysToTouch) savedEnv[key] = process.env[key];

    if (stripOfferuLlmEnv) {
      for (const key of Object.keys(process.env)) {
        if (key.startsWith("OFFERU_LLM_")) delete process.env[key];
      }
    }
    delete process.env.OFFERU_EXPORT_PASSPHRASE;
    delete process.env.OFFERU_SYNC_SECRET_ACCESS_KEY;
    delete process.env.OFFERU_SYNC_PASSPHRASE;
    delete process.env.OFFERU_ACTOR;
    process.env.OFFERU_DATA_DIR = dir;
    process.env.OFFERU_DB_PATH = join(dir, "offeru.db");
    for (const [k, v] of Object.entries(env)) process.env[k] = v;

    let out = "";
    let err = "";
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    const captureOut = (chunk: string | Uint8Array) => {
      out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    };
    const captureErr = (chunk: string | Uint8Array) => {
      err += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    };
    process.stdout.write = captureOut as typeof process.stdout.write;
    process.stderr.write = captureErr as typeof process.stderr.write;

    let code = 0;
    try {
      code = await runCli(args, stdin);
    } catch (cause) {
      err += `OfferU TS CLI: ${cause instanceof Error ? cause.message : String(cause)}\n`;
      code = 1;
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    return { code, out, err };
  });

  serial = work;
  return work;
}
