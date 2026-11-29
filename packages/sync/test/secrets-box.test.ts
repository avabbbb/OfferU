import { describe, expect, it } from "vitest";

import { openSecrets, sealSecrets } from "../src";

const SECRET = { model: { a: { api_key: "sk-live-0123456789abcdef" } }, mail: { password: "imap-auth-code-xyz" } };
const PASS = "correct horse battery staple";

describe("export secrets file", () => {
  it("seals with a fresh salt, never shows the plaintext, and opens with the passphrase", async () => {
    const first = await sealSecrets(SECRET, PASS, { iterations: 1000 });
    const second = await sealSecrets(SECRET, PASS, { iterations: 1000 });
    const header = JSON.parse(first);
    expect(header).toMatchObject({ format: "offeru-secrets", version: 1, cipher: "AES-256-GCM", kdf: { alg: "PBKDF2-SHA256", iterations: 1000 } });
    expect(header.kdf.salt).not.toBe(JSON.parse(second).kdf.salt);
    for (const text of [first, second]) {
      expect(text).not.toContain("sk-live");
      expect(text).not.toContain("imap-auth-code");
    }
    expect(await openSecrets(first, PASS)).toEqual(SECRET);
  });

  it("defaults to 600k PBKDF2 iterations", async () => {
    expect(JSON.parse(await sealSecrets({}, PASS)).kdf.iterations).toBe(600_000);
  }, 30_000);

  it("wrong / missing passphrase, short passphrase, tampering and other files each fail clearly", async () => {
    const text = await sealSecrets(SECRET, PASS, { iterations: 1000 });
    await expect(openSecrets(text, "wrong passphrase")).rejects.toMatchObject({ code: "passphrase", message: expect.stringContaining("口令不对") });
    await expect(openSecrets(text, "")).rejects.toMatchObject({ code: "passphrase" });
    await expect(sealSecrets(SECRET, "short")).rejects.toMatchObject({ code: "config" });
    const header = JSON.parse(text);
    // The header is the AAD: changing the iteration count or salt breaks authentication.
    await expect(openSecrets(JSON.stringify({ ...header, kdf: { ...header.kdf, iterations: 1001 } }), PASS)).rejects.toMatchObject({ code: "passphrase" });
    await expect(openSecrets(JSON.stringify({ ...header, kdf: { ...header.kdf, iterations: 10 } }), PASS)).rejects.toMatchObject({ code: "format" });
    await expect(openSecrets(JSON.stringify({ ...header, version: 2 }), PASS)).rejects.toMatchObject({ code: "format" });
    await expect(openSecrets("not json", PASS)).rejects.toMatchObject({ code: "format" });
  });
});
