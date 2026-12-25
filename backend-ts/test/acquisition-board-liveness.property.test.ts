// Liveness, cancellation and credential lifetime for login-state boards (PR #243 review).
// - Every in-flight CDP command settles when the browser goes away or a deadline passes.
// - Cancelling a run closes the browser and frees the per-source lock promptly.
// - Login cookies never touch disk, are limited to the board's own domain, and end on logout.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import { CdpConnection, type CdpSocket } from "../src/routes/companion/acquisition/board/native-cdp-driver";
import { BoardBrowserSidecar, isPersistableBoardCookie, LEGACY_COOKIE_FILE } from "../src/routes/companion/acquisition/board/sidecar";
import { ensureBoardProfileDir } from "../src/routes/companion/acquisition/board/profile-dir";
import type { BoardDriver, BoardPage } from "../src/routes/companion/acquisition/board/driver-types";
import {
  LOGIN_ACTIVE_HOURS,
  LOGIN_DAILY_OP_LIMIT,
  LOGIN_FAILURE_BACKOFF_MINUTES,
  LOGIN_PER_RUN_OP_LIMIT,
  loginFailureBackoffMinutes,
} from "../src/routes/companion/acquisition/board/login-state-adapter";
import type { BoardSourceId } from "../src/routes/companion/acquisition/board/types";

class FakeSocket implements CdpSocket {
  readyState = 1;
  onopen: CdpSocket["onopen"] = null;
  onmessage: CdpSocket["onmessage"] = null;
  onerror: CdpSocket["onerror"] = null;
  onclose: CdpSocket["onclose"] = null;
  sent: Array<{ id: number; method: string }> = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.die(); }
  reply(id: number) { this.onmessage?.({ data: JSON.stringify({ id, result: { ok: id } }) }); }
  die() { this.readyState = 3; this.onclose?.({}); }
}

async function connected(timeoutMs = 60_000) {
  const socket = new FakeSocket();
  const conn = new CdpConnection("ws://fake", { socket: () => socket, commandTimeoutMs: timeoutMs });
  await conn.ready();
  return { socket, conn };
}

function settled(promise: Promise<unknown>) {
  const state = { done: false };
  promise.then(() => { state.done = true; }, () => { state.done = true; });
  return state;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("CDP connection liveness", () => {
  it("settles every pending command for any interleaving of replies before the browser dies", async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1, max: 12 }),
      fc.array(fc.nat(), { maxLength: 12 }),
      async (count, replyPicks) => {
        const { socket, conn } = await connected();
        const states = Array.from({ length: count }, (_, i) => settled(conn.send(`M.${i}`)));
        for (const pick of replyPicks) socket.reply(socket.sent[pick % socket.sent.length].id);
        socket.die();
        await flush();
        expect(conn.pendingCount).toBe(0);
        expect(states.every((s) => s.done)).toBe(true);
        await expect(conn.send("After.close")).rejects.toThrow(/closed/);
      },
    ), { numRuns: 100 });
  });

  it("fails a command the browser never answers instead of hanging on it", async () => {
    const { conn } = await connected(20);
    await expect(conn.send("Network.getResponseBody")).rejects.toThrow(/timed out/);
    expect(conn.pendingCount).toBe(0);
  });

  it("rejects ready() when the socket closes before it opens", async () => {
    const socket = new FakeSocket();
    socket.readyState = 0;
    const conn = new CdpConnection("ws://fake", { socket: () => socket });
    const ready = conn.ready();
    socket.die();
    await expect(ready).rejects.toThrow(/closed/);
  });
});

function hangingDriver(closed: { count: number }): BoardDriver {
  return {
    openPersistent: async () => ({
      newPage: async () => ({}) as BoardPage,
      cookies: async () => [],
      addCookies: async () => undefined,
      close: async () => { closed.count += 1; },
    }),
  };
}

describe("cancellation frees the source", () => {
  it("an aborted run closes the browser and the next run on that source proceeds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "offeru-board-cancel-"));
    try {
      const closed = { count: 0 };
      const sidecar = new BoardBrowserSidecar(dir, { driver: hangingDriver(closed) });
      const controller = new AbortController();
      const stuck = sidecar.withPage("boss", () => new Promise<never>(() => undefined), { signal: controller.signal });
      await flush();
      controller.abort();
      await expect(stuck).rejects.toThrow("采集已取消");
      expect(closed.count).toBeGreaterThan(0);
      // The lock is free: a fresh run is not queued behind the abandoned one.
      await expect(sidecar.withPage("boss", async () => "next")).resolves.toBe("next");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an already-aborted signal never opens a browser", async () => {
    const dir = mkdtempSync(join(tmpdir(), "offeru-board-cancel-"));
    try {
      const open = vi.fn();
      const sidecar = new BoardBrowserSidecar(dir, { driver: { openPersistent: open } as unknown as BoardDriver });
      const controller = new AbortController();
      controller.abort();
      await expect(sidecar.withPage("boss", async () => 1, { signal: controller.signal })).rejects.toThrow("采集已取消");
      expect(open).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("login cookie lifetime", () => {
  const SITES: Record<BoardSourceId, string> = { boss: "zhipin.com", zhilian: "zhaopin.com", job51: "51job.com", liepin: "liepin.com" };

  it("keeps a cookie only for the board's own domain and never a dynamic anti-bot token", () => {
    fc.assert(fc.property(
      fc.constantFrom<BoardSourceId>("boss", "zhilian", "job51", "liepin"),
      fc.constantFrom("wt2", "at", "51job", "lt_auth", "__zp_stoken__", "acw_tc", "Hm_lvt_x", "sid"),
      fc.oneof(
        fc.constantFrom("", ".", "evil.com", "notzhipin.com", "zhipin.com.evil.com", "google.com"),
        fc.constantFrom("", ".", "www.", "login.", "passport.").map((p) => `${p}SITE`),
      ),
      (source, name, rawDomain) => {
        const domain = rawDomain.replace("SITE", SITES[source]);
        const keep = isPersistableBoardCookie(source, { name, value: "v", domain });
        const own = domain.replace(/^\./, "") === SITES[source] || domain.endsWith(`.${SITES[source]}`);
        const dynamic = /^(?:__zp_|acw_tc|Hm_)/.test(name);
        expect(keep).toBe(own && !dynamic);
      },
    ));
  });

  it("removes a legacy plaintext snapshot on start and forgets the session on logout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "offeru-board-legacy-"));
    try {
      const legacy = join(ensureBoardProfileDir(dir, "job51"), LEGACY_COOKIE_FILE);
      writeFileSync(legacy, JSON.stringify([{ name: "51job", value: "secret" }]));
      const sidecar = new BoardBrowserSidecar(dir, { driver: hangingDriver({ count: 0 }) });
      expect(existsSync(legacy)).toBe(false);
      sidecar.rememberCookies("job51", [{ name: "51job", value: "s", domain: ".51job.com" }, { name: "x", value: "y", domain: ".google.com" }]);
      expect(sidecar.rememberedCookieNames("job51")).toEqual(["51job"]);
      await sidecar.logout("job51");
      expect(sidecar.rememberedCookieNames("job51")).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("login-board traffic guard invariants", () => {
  it("uses 120/day, <=16/run, 08:00–22:00 and a monotonic 15m -> 30m -> >=120m backoff ladder", () => {
    expect(LOGIN_DAILY_OP_LIMIT).toBe(120);
    expect(LOGIN_PER_RUN_OP_LIMIT).toBe(16);
    expect(LOGIN_ACTIVE_HOURS).toEqual([8, 22]);
    expect(LOGIN_FAILURE_BACKOFF_MINUTES).toEqual([15, 30, 120]);
    fc.assert(fc.property(fc.nat({ max: 100 }), (failures) => {
      const minutes = loginFailureBackoffMinutes(failures);
      if (failures === 0) expect(minutes).toBe(15);
      else if (failures === 1) expect(minutes).toBe(30);
      else {
        expect(minutes).toBeGreaterThanOrEqual(120);
        expect(minutes).toBeGreaterThanOrEqual(loginFailureBackoffMinutes(failures - 1));
      }
    }), { numRuns: 50 });
  });
});
