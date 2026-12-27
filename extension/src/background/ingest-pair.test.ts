import { describe, expect, it, vi } from "vitest";
import { checkIngestToken, handleIngestPair, isLocalOfferUOrigin, NEEDS_PAIRING_MESSAGE, needsPairingMessage } from "./ingest-pair.js";
import { DEFAULT_OFFERU_SERVER_URL } from "./server-url.js";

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

  it("uses the default pairing copy verbatim for the default backend URL", () => {
    expect(needsPairingMessage(DEFAULT_OFFERU_SERVER_URL)).toBe(NEEDS_PAIRING_MESSAGE);
    expect(needsPairingMessage("http://127.0.0.1:18818")).toContain("http://127.0.0.1:18818");
  });

  it("accepts and persists a verified local dynamic-port serverUrl during the handshake", async () => {
    const saveToken = vi.fn().mockResolvedValue(undefined);
    const saveServerUrl = vi.fn().mockResolvedValue(undefined);
    const fetchMock = reply(200);
    const deps = { serverUrl: async () => SERVER, saveToken, saveServerUrl, fetch: fetchMock };

    expect(await handleIngestPair({ token: TOKEN, serverUrl: "http://localhost:18818/" }, "http://localhost:18818", deps)).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:18818/api/companion/ingest/check", { headers: { "x-offeru-ingest-token": TOKEN } });
    expect(saveServerUrl).toHaveBeenCalledWith("http://127.0.0.1:18818");
    expect(saveToken).toHaveBeenCalledWith(TOKEN);
    expect(saveToken.mock.calls[0]).toHaveLength(1);

    const remoteFetch = reply(200);
    expect(await handleIngestPair(
      { token: TOKEN, serverUrl: "https://offeru.avabbbb.com" },
      "http://localhost:18818",
      { ...deps, fetch: remoteFetch, saveServerUrl: vi.fn(), saveToken: vi.fn() },
    )).toMatchObject({ ok: false });
    expect(remoteFetch).not.toHaveBeenCalled();
  });

  it("honors the default backend when no serverUrl is supplied and still checks it", async () => {
    const fetchMock = reply(200);
    const saveServerUrl = vi.fn();
    const saveToken = vi.fn().mockResolvedValue(undefined);
    expect(await handleIngestPair({ token: TOKEN }, "http://127.0.0.1:8766", {
      serverUrl: async () => "http://127.0.0.1:8766",
      saveToken,
      saveServerUrl,
      fetch: fetchMock,
    })).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:8766/api/companion/ingest/check", { headers: { "x-offeru-ingest-token": TOKEN } });
    expect(saveServerUrl).not.toHaveBeenCalled();
  });
});
