import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { bossSchema } from "../src/routes/companion/boss-cli";

const original = process.env.OFFERU_BOSS_BIN;
const dirs: string[] = [];

afterEach(() => {
  if (original === undefined) delete process.env.OFFERU_BOSS_BIN;
  else process.env.OFFERU_BOSS_BIN = original;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("boss CLI capability probe", () => {
  it("returns null when the bundled CLI is absent", async () => {
    delete process.env.OFFERU_BOSS_BIN;
    await expect(bossSchema()).resolves.toBeNull();
  });

  it("reads schema --json without assuming search/detail exist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "offeru-boss-"));
    dirs.push(dir);
    const bin = join(dir, "fake-boss.cjs");
    writeFileSync(bin, 'console.log(JSON.stringify({commands:{login:true,status:true,search:false}}));\n', "utf8");
    process.env.OFFERU_BOSS_BIN = bin;
    await expect(bossSchema()).resolves.toMatchObject({ commands: { login: true, search: false } });
  });
});
