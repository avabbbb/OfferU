// Windows DPAPI secret storage for the desktop companion's local mailbox account file.
// No native addons: PowerShell 5.1 (System.Security.ProtectedData) runs with CurrentUser scope and
// pure-ASCII base64 UTF-8 over stdin/stdout, so Unicode auth codes survive CP936 Windows consoles.
// Any failure fails closed with CoreError — never silently falls back to plaintext.

import { spawnSync } from "node:child_process";

import { CoreError } from "@offeru/core";

export const DPAPI_SCHEME = "win-dpapi-v1" as const;

export type EncryptedSecret = {
  scheme: typeof DPAPI_SCHEME;
  value: string;
};

export type DpapiOp = "protect" | "unprotect";
/** Takes a pure-ASCII base64 payload and returns a pure-ASCII base64 payload; throws on failure. */
export type DpapiRunner = (op: DpapiOp, payloadBase64: string) => string;

export interface SecretProtector {
  protect(plain: string): EncryptedSecret;
  unprotect(secret: EncryptedSecret): string;
}

export interface SecretStoreOptions {
  platform?: string;
  runDpapi?: DpapiRunner;
}

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function isEncryptedSecret(value: unknown): value is EncryptedSecret {
  if (!value || typeof value !== "object") return false;
  const raw = value as Partial<EncryptedSecret>;
  return raw.scheme === DPAPI_SCHEME && typeof raw.value === "string" && raw.value.length > 0 && BASE64_RE.test(raw.value);
}

const PS_PREFIX = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; ";
const PS_READ = "$raw=[Console]::In.ReadToEnd().Trim(); $bytes=[Convert]::FromBase64String($raw); ";
const PS_WRITE = "[Console]::Out.Write([Convert]::ToBase64String($result))";

const PS_SCRIPT: Record<DpapiOp, string> = {
  protect: `${PS_PREFIX}${PS_READ}$result=[System.Security.Cryptography.ProtectedData]::Protect($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); ${PS_WRITE}`,
  unprotect: `${PS_PREFIX}${PS_READ}$result=[System.Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); ${PS_WRITE}`,
};

/** PowerShell 5.1 DPAPI runner. Pure-ASCII base64 in/out, hidden window, 10s timeout, no shell. */
export const runWindowsDpapi: DpapiRunner = (op, payloadBase64) => {
  if (!/^[A-Za-z0-9+/=]*$/.test(payloadBase64)) {
    throw new CoreError("Windows DPAPI 输入不是纯 ASCII base64", "invalid");
  }
  const executable = process.env.OFFERU_POWERSHELL || "powershell.exe";
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", PS_SCRIPT[op]];
  const invoke = () => spawnSync(executable, args, {
    input: payloadBase64,
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  let result = invoke();
  // Cold PowerShell startup under heavy load can hit the timeout once; one bounded retry keeps
  // transient slowness from surfacing as a spurious DPAPI failure while still failing closed.
  if (result.error && (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT") result = invoke();
  if (result.error) {
    throw new CoreError(`Windows DPAPI 不可用：${result.error.message.slice(0, 160)}`, "unsupported");
  }
  if (result.status !== 0) {
    const detail = String(result.stderr ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
    throw new CoreError(`Windows DPAPI ${op === "protect" ? "加密" : "解密"}失败${detail ? `：${detail}` : ""}`, "upstream");
  }
  const output = String(result.stdout ?? "").trim();
  if (!output || !BASE64_RE.test(output)) {
    throw new CoreError(`Windows DPAPI ${op === "protect" ? "加密" : "解密"}返回了无效结果`, "upstream");
  }
  return output;
};

function assertBase64Payload(value: unknown, label: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || !/^[A-Za-z0-9+/=]+$/.test(text)) {
    throw new CoreError(`${label}不是有效的 base64 密文`, "invalid");
  }
  return text;
}

export function protectSecret(plain: string, options: SecretStoreOptions = {}): EncryptedSecret {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") throw new CoreError("Windows DPAPI 加密仅支持 Windows", "unsupported");
  const runner = options.runDpapi ?? runWindowsDpapi;
  const payload = Buffer.from(String(plain ?? ""), "utf8").toString("base64");
  let output: string;
  try {
    output = runner("protect", payload);
  } catch (cause) {
    if (cause instanceof CoreError) throw cause;
    throw new CoreError(`Windows DPAPI 加密失败：${cause instanceof Error ? cause.message.slice(0, 160) : "未知错误"}`, "upstream");
  }
  const value = String(output ?? "").trim();
  if (!value || !BASE64_RE.test(value)) throw new CoreError("Windows DPAPI 加密返回了无效结果", "upstream");
  return { scheme: DPAPI_SCHEME, value };
}

export function unprotectSecret(secret: EncryptedSecret, options: SecretStoreOptions = {}): string {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") throw new CoreError("Windows DPAPI 解密仅支持 Windows", "unsupported");
  if (!isEncryptedSecret(secret)) throw new CoreError("邮箱密码密文格式不对（仅支持 win-dpapi-v1）", "invalid");
  const runner = options.runDpapi ?? runWindowsDpapi;
  let output: string;
  try {
    output = runner("unprotect", assertBase64Payload(secret.value, "邮箱密码密文"));
  } catch (cause) {
    if (cause instanceof CoreError) throw cause;
    throw new CoreError(`Windows DPAPI 解密失败：${cause instanceof Error ? cause.message.slice(0, 160) : "未知错误"}`, "upstream");
  }
  const value = String(output ?? "").trim();
  if (!value || !BASE64_RE.test(value)) throw new CoreError("Windows DPAPI 解密返回了无效结果", "upstream");
  return Buffer.from(value, "base64").toString("utf8");
}

export function createSecretProtector(options: SecretStoreOptions = {}): SecretProtector {
  return {
    protect: (plain) => protectSecret(plain, options),
    unprotect: (secret) => unprotectSecret(secret, options),
  };
}
