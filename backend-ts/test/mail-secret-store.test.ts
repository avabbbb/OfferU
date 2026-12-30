// Windows DPAPI secret store + cached mailbox account file:
// fail-closed CoreError, pure-ASCII base64 DPAPI round-trip, legacy plaintext one-way migration,
// (mtimeMs, size) cache and zero-spawn loadView for status polling.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CoreError, type MailAccount } from "@offeru/core";

import {
  createSecretProtector,
  DPAPI_SCHEME,
  isEncryptedSecret,
  protectSecret,
  unprotectSecret,
  type SecretProtector,
} from "../src/routes/companion/secret-store";
import { nodeMailAccountFile } from "../src/routes/companion/mail";

const ACCOUNT: MailAccount = {
  provider: "163",
  address: "me@163.com",
  password: "ABCDEFGHIJKLMNOP",
  imap: { host: "imap.163.com", port: 993, secure: true },
  smtp: { host: "smtp.163.com", port: 465, secure: true },
};

function fakeProtector(options: { failProtect?: boolean } = {}) {
  let protects = 0;
  let unprotects = 0;
  const protector: SecretProtector = {
    protect(plain) {
      protects += 1;
      if (options.failProtect) throw new CoreError("DPAPI 加密失败", "upstream");
      return { scheme: DPAPI_SCHEME, value: Buffer.from(`v1:${plain}`, "utf8").toString("base64") };
    },
    unprotect(secret) {
      unprotects += 1;
      const decoded = Buffer.from(secret.value, "base64").toString("utf8");
      if (!decoded.startsWith("v1:")) throw new CoreError("bad ciphertext", "invalid");
      return decoded.slice(3);
    },
  };
  return { protector, counts: () => ({ protects, unprotects }) };
}

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "offeru-mail-secret-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("secret-store fail-closed + base64 transport", () => {
  it("rejects unsupported platforms, malformed ciphertext and runner failures with CoreError", () => {
    expect(() => protectSecret("secret", { platform: "linux" })).toThrow(CoreError);
    expect(() => unprotectSecret({ scheme: DPAPI_SCHEME, value: "AAAA" }, { platform: "linux" })).toThrow(CoreError);
    expect(() => protectSecret("secret", { platform: "win32", runDpapi: () => "not base64!!" })).toThrow(CoreError);
    expect(() => protectSecret("secret", { platform: "win32", runDpapi: () => { throw new Error("boom"); } })).toThrow(CoreError);
    expect(() => unprotectSecret({ scheme: DPAPI_SCHEME, value: "not base64!!" }, { platform: "win32" })).toThrow(CoreError);
    expect(() => unprotectSecret({ scheme: "plain" as never, value: "AAAA" }, { platform: "win32" })).toThrow(CoreError);
    expect(isEncryptedSecret({ scheme: DPAPI_SCHEME, value: "not base64!!" })).toBe(false);
    expect(isEncryptedSecret({ scheme: DPAPI_SCHEME, value: "QUJD" })).toBe(true);
  });

  it("passes UTF-8 secrets as pure-ASCII base64 over the DPAPI runner boundary", () => {
    const seen: Array<{ op: string; payload: string }> = [];
    const runner = (op: "protect" | "unprotect", payload: string): string => {
      seen.push({ op, payload });
      const plain = Buffer.from(payload, "base64").toString("utf8");
      if (op === "protect") return Buffer.from(`ENC:${plain}`, "utf8").toString("base64");
      const inner = plain.replace(/^ENC:/, "");
      return Buffer.from(inner, "utf8").toString("base64");
    };
    const secretText = "授权码-李明-🔑-A1b2C3";
    const encrypted = protectSecret(secretText, { platform: "win32", runDpapi: runner });
    expect(encrypted.scheme).toBe(DPAPI_SCHEME);
    expect(/^[A-Za-z0-9+/=]+$/.test(encrypted.value)).toBe(true);
    expect(unprotectSecret(encrypted, { platform: "win32", runDpapi: runner })).toBe(secretText);
    expect(seen.map((item) => item.op)).toEqual(["protect", "unprotect"]);
    expect(/^[A-Za-z0-9+/=]+$/.test(seen[0].payload)).toBe(true);
    expect(Buffer.from(seen[0].payload, "base64").toString("utf8")).toBe(secretText);
    expect(Buffer.from(seen[1].payload, "base64").toString("utf8")).toBe(`ENC:${secretText}`);
  });

  it.skipIf(process.platform !== "win32")("round-trips Unicode through real Windows DPAPI and fails closed on tampered ciphertext", () => {
    const secretText = "授权码-李明-🔑-A1b2C3";
    const encrypted = protectSecret(secretText);
    expect(encrypted.scheme).toBe(DPAPI_SCHEME);
    expect(/^[A-Za-z0-9+/=]+$/.test(encrypted.value)).toBe(true);
    expect(Buffer.from(encrypted.value, "base64").toString("utf8")).not.toContain(secretText);
    expect(unprotectSecret(encrypted)).toBe(secretText);
    // Valid base64 but not DPAPI ciphertext → PowerShell/DPAPI error → CoreError (never plaintext fallback).
    expect(() => unprotectSecret({ scheme: DPAPI_SCHEME, value: Buffer.from("tampered").toString("base64") })).toThrow(CoreError);
  }, 90_000);

  it("non-Windows protector is rejected before touching a runner", () => {
    let calls = 0;
    const protector = createSecretProtector({ platform: "darwin", runDpapi: () => { calls += 1; return ""; } });
    expect(() => protector.protect("x")).toThrow(CoreError);
    expect(() => protector.unprotect({ scheme: DPAPI_SCHEME, value: "QUJD" })).toThrow(CoreError);
    expect(calls).toBe(0);
  });
});

describe("nodeMailAccountFile on Windows", () => {
  it("stores password_enc with zero plaintext, migrates legacy files atomically, caches by (mtimeMs,size) and never decrypts in loadView", () => {
    const path = join(tmp, "offeru-mail.json");
    const fake = fakeProtector();
    const file = nodeMailAccountFile(path, { platform: "win32", protector: fake.protector });

    file.save(ACCOUNT);
    const encryptedText = readFileSync(path, "utf8");
    const encryptedJson = JSON.parse(encryptedText) as Record<string, any>;
    expect(encryptedJson.password).toBeUndefined();
    expect(encryptedJson.password_enc).toMatchObject({ scheme: DPAPI_SCHEME });
    expect(encryptedText).not.toContain("ABCDEFGHIJKLMNOP");

    // loadView is pure metadata: zero protect/unprotect calls.
    expect(file.loadView()).toEqual({
      provider: "163",
      address: "me@163.com",
      imap: { host: "imap.163.com", port: 993, secure: true },
      smtp: { host: "smtp.163.com", port: 465, secure: true },
    });
    expect(fake.counts()).toEqual({ protects: 1, unprotects: 0 });

    // First load decrypts once; the (mtimeMs, size) cache serves repeats.
    expect(file.load()).toEqual(ACCOUNT);
    expect(fake.counts()).toEqual({ protects: 1, unprotects: 1 });
    expect(file.load()).toEqual(ACCOUNT);
    expect(file.load()).toEqual(ACCOUNT);
    expect(file.loadView()).not.toHaveProperty("password");
    expect(fake.counts()).toEqual({ protects: 1, unprotects: 1 });

    // Legacy plaintext file (e.g. written by an older companion or another OS) migrates one-way on load().
    writeFileSync(path, JSON.stringify(ACCOUNT, null, 2), "utf8");
    const migrated = file.load();
    expect(migrated).toEqual(ACCOUNT);
    // Migration reads the legacy plaintext and only encrypts it (no decrypt round-trip needed).
    expect(fake.counts()).toEqual({ protects: 2, unprotects: 1 });
    const migratedText = readFileSync(path, "utf8");
    const migratedJson = JSON.parse(migratedText) as Record<string, any>;
    expect(migratedJson.password).toBeUndefined();
    expect(migratedJson.password_enc).toMatchObject({ scheme: DPAPI_SCHEME });
    expect(migratedText).not.toContain("ABCDEFGHIJKLMNOP");
    // Migrated file + cache: no extra protect/unprotect for repeats.
    expect(file.load()).toEqual(ACCOUNT);
    expect(fake.counts()).toEqual({ protects: 2, unprotects: 1 });

    file.clear();
    expect(existsSync(path)).toBe(false);
    expect(file.load()).toBeNull();
    expect(file.loadView()).toBeNull();
  });

  it("fails closed without overwriting the legacy plaintext file when DPAPI protect() fails", () => {
    const path = join(tmp, "offeru-mail.json");
    writeFileSync(path, JSON.stringify(ACCOUNT, null, 2), "utf8");
    const fake = fakeProtector({ failProtect: true });
    const file = nodeMailAccountFile(path, { platform: "win32", protector: fake.protector });

    expect(() => file.load()).toThrow(CoreError);
    // The old file is left untouched when protect() fails (no corrupt / half-migrated file).
    expect(JSON.parse(readFileSync(path, "utf8")).password).toBe("ABCDEFGHIJKLMNOP");
    expect(file.loadView()?.address).toBe("me@163.com");
    expect(fake.counts()).toEqual({ protects: 1, unprotects: 0 });
  });

  it.skipIf(process.platform !== "win32")("real DPAPI save → load round-trip keeps the password off disk", () => {
    const path = join(tmp, "offeru-mail.json");
    const file = nodeMailAccountFile(path);
    file.save({ ...ACCOUNT, password: "授权码-中文-ABCDEFGH" });
    const disk = readFileSync(path, "utf8");
    expect(disk).not.toContain("ABCDEFGH");
    expect(disk).not.toContain("授权码");
    expect(JSON.parse(disk).password_enc.scheme).toBe(DPAPI_SCHEME);
    expect(file.load()).toMatchObject({ provider: "163", address: "me@163.com", password: "授权码-中文-ABCDEFGH" });
    expect(file.loadView()).toEqual({
      provider: "163",
      address: "me@163.com",
      imap: { host: "imap.163.com", port: 993, secure: true },
      smtp: { host: "smtp.163.com", port: 465, secure: true },
    });
  }, 90_000);
});
