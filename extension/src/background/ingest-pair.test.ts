import { describe, expect, it, vi } from "vitest";
import { checkIngestToken, handleIngestPair, isLocalOfferUOrigin, NEEDS_PAIRING_MESSAGE } from "./ingest-pair.js";

const SERVER = "http" + "://127.0.0.1:8766";
const TOKEN = "ingest-token-1234567890abcdef";
const reply = (status: number) => vi.fn().mockResolvedValue({ ok: status >= 200 && status < 300, status, json: async () => ({}) });

describe("采集 Token 配对", () => {
  it("「检查连接」带 token 调探针：空的或错的不算连好，并给出配对办法", async () => {
    const denied = reply(403);
    expect(await checkIngestToken(SERVER, "", denied)).toEqual({ ok: false, reason: "needs_pairing", message: NEEDS_PAIRING_MESSAGE });
    expect(denied).toHaveBeenCalledWith(SERVER + "/api/companion/ingest/check", { headers: {} });
    const ok = reply(200);
    expect(await checkIngestToken(SERVER, TOKEN, ok)).toEqual({ ok: true });
    expect(ok.mock.calls[0][1]).toEqual({ headers: { "x-offeru-ingest-token": TOKEN } });
    const offline = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await checkIngestToken(SERVER, TOKEN, offline)).toMatchObject({ ok: false, reason: "unreachable" });
  });
  it("只收本机 OfferU 页面推来的 token（https://127.0.0.1、127.0.0.1.evil.com 都不算本机），校验通过才存", async () => {
    const saveToken = vi.fn().mockResolvedValue(undefined);
    const deps = { serverUrl: async () => SERVER, saveToken, fetch: reply(200) };
    expect(await handleIngestPair({ token: TOKEN }, "https://offeru.avabbbb.com", deps)).toMatchObject({ ok: false });
    for (const origin of ["https://evil.example", "https://127.0.0.1", "http://127.0.0.1.evil.com"]) expect(await handleIngestPair({ token: TOKEN }, origin, deps)).toMatchObject({ ok: false });
    expect(isLocalOfferUOrigin("http://localhost") && isLocalOfferUOrigin("http://127.0.0.1:7410")).toBe(true);
    expect(await handleIngestPair({ token: "short" }, "http://127.0.0.1:8766", deps)).toMatchObject({ ok: false });
    expect(saveToken).not.toHaveBeenCalled();
    expect(await handleIngestPair({ token: TOKEN }, "http://127.0.0.1:8766", { ...deps, fetch: reply(403) })).toMatchObject({ ok: false });
    expect(saveToken).not.toHaveBeenCalled();
    expect(await handleIngestPair({ token: TOKEN }, "http://127.0.0.1:8766", deps)).toEqual({ ok: true });
    expect(saveToken).toHaveBeenCalledWith(TOKEN);
  });

});
