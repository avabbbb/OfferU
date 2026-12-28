import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";

import { OfferUMark } from "@/components/brand/OfferUMark";
import { OfferULogo } from "@/components/brand/OfferULogo";
import { Button } from "@/components/ui";
import {
  LOCAL_BRIDGE_BASE,
  bridgeActive,
  bridgeBase,
  bridgeHeaders,
  pairLocalBridgeWithCode,
} from "@/lib/bridge";
import { refreshAll } from "@/lib/core";
import { exchangeLitePairCode, liteToken, saveLiteToken } from "@/lib/liteSession";
import { isLocalWebRuntime } from "@/lib/local/mode";
import {
  classifyLocalRecords,
  createCompanionToolCaller,
  formatLocalCountsSummary,
  mergeUserRecordsToCompanion,
  readLocalIndexedDbState,
  resolvePairBridgeTarget,
  type LocalRecordCounts,
} from "@/lib/local/pairMerge";
import type { StoredRecord } from "@offeru/core";

type MergePrompt = {
  counts: LocalRecordCounts;
  userRecords: StoredRecord[];
};

/** `offeru start` / `offeru start --web` opens #/pair/<code>; trade the one-time code for the token. */
export default function PairPage() {
  const { code = "" } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [statusText, setStatusText] = useState("");
  const [mergePrompt, setMergePrompt] = useState<MergePrompt | null>(null);
  const pairedKeyRef = useRef<string | null>(null);

  const windowSearch = typeof window !== "undefined" ? window.location.search : "";
  const windowHash = typeof window !== "undefined" ? window.location.hash : "";
  const bridgeTarget = useMemo(
    () => resolvePairBridgeTarget(windowSearch, windowHash, location.search),
    [location.search, windowHash, windowSearch],
  );
  const targetBase = bridgeTarget.valid && bridgeTarget.explicit ? bridgeTarget.base : LOCAL_BRIDGE_BASE;
  const pairRequestKey = `${targetBase}\u0000${code}`;
  const crossOriginWebBridge = isLocalWebRuntime()
    && typeof window !== "undefined"
    && (window.location.origin !== targetBase || bridgeTarget.explicit);

  const isPairedForCurrentTarget = () =>
    pairedKeyRef.current === pairRequestKey && bridgeActive() && bridgeBase() === targetBase;

  const ensurePairedForTarget = async () => {
    if (!bridgeTarget.valid) throw new Error(bridgeTarget.error);
    if (isPairedForCurrentTarget()) return;
    const baseOption = bridgeTarget.explicit ? { base: bridgeTarget.base } : {};
    await pairLocalBridgeWithCode(code, baseOption);
    pairedKeyRef.current = pairRequestKey;
  };

  useEffect(() => {
    let active = true;
    setError("");
    setMergePrompt(null);
    setStatusText("");

    if (crossOriginWebBridge) {
      if (!bridgeTarget.valid) {
        setError(bridgeTarget.error);
        return () => { active = false; };
      }

      const baseOption = bridgeTarget.explicit ? { base: bridgeTarget.base } : {};
      void (async () => {
        const localState = await readLocalIndexedDbState("offeru-local");
        if (!active) return;
        const classified = classifyLocalRecords(localState?.records, localState?.changes);
        if (classified.kind === "has_user_data") {
          setMergePrompt({ counts: classified.counts, userRecords: classified.userRecords });
          return;
        }
        await pairLocalBridgeWithCode(code, baseOption);
        pairedKeyRef.current = pairRequestKey;
        if (!active) return;
        await refreshAll();
        navigate("/settings?section=agent", { replace: true });
      })().catch((cause) => {
        if (!active) return;
        if (pairedKeyRef.current === pairRequestKey && bridgeActive() && bridgeBase() === targetBase) {
          navigate("/settings?section=agent", { replace: true });
          return;
        }
        setError(cause instanceof Error ? cause.message : "这个配对链接已失效。请在终端运行 offeru start --web 重新获取。");
      });
      return () => { active = false; };
    }

    exchangeLitePairCode(code)
      .then((token) => {
        if (!active) return;
        saveLiteToken(token);
        navigate("/", { replace: true });
      })
      // An already-paired tab reopening an old link just continues.
      .catch(() => (liteToken() ? navigate("/", { replace: true }) : setError("这个链接已失效。在终端重新运行 offeru start 即可。")));
    return () => { active = false; };
  }, [bridgeTarget, code, crossOriginWebBridge, navigate, pairRequestKey, targetBase]);

  const handleMergeAndSwitch = async () => {
    if (!mergePrompt || !bridgeTarget.valid || busy) return;
    setBusy(true);
    setError("");
    try {
      setStatusText("正在连接本机 OfferU 伴侣…");
      await ensurePairedForTarget();
      setStatusText("正在合并导入浏览器本地记录（去重不覆盖）…");
      const callTool = createCompanionToolCaller(bridgeBase(), bridgeHeaders());
      await mergeUserRecordsToCompanion(mergePrompt.userRecords, callTool);
      await refreshAll();
      navigate("/settings?section=agent", { replace: true });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "合并导入失败，浏览器本地数据已保留，请重试。");
    } finally {
      setBusy(false);
      setStatusText("");
    }
  };

  const handleSkipAndSwitch = async () => {
    if (!bridgeTarget.valid || busy) return;
    setBusy(true);
    setError("");
    try {
      setStatusText("正在连接本机 OfferU 伴侣…");
      await ensurePairedForTarget();
      await refreshAll();
      navigate("/settings?section=agent", { replace: true });
    } catch (cause) {
      if (isPairedForCurrentTarget()) {
        navigate("/settings?section=agent", { replace: true });
        return;
      }
      setError(cause instanceof Error ? cause.message : "这个配对链接已失效。请在终端运行 offeru start --web 重新获取。");
    } finally {
      setBusy(false);
      setStatusText("");
    }
  };

  return (
    <main
      className="grid min-h-screen place-items-center bg-[var(--ou-bg-canvas)] px-4 py-10"
      style={{ backgroundImage: "var(--ou-bg-wash)", backgroundSize: "var(--ou-grid-size)" }}
    >
      <section className="ou-sheet relative flex w-full max-w-md flex-col items-center gap-3.5 px-8 py-7 text-center">
        <span
          aria-hidden="true"
          className="absolute -top-2 h-3.5 w-12 -rotate-2 rounded-sm border border-[var(--ou-nb-butter-border)] bg-[var(--ou-nb-butter-bg)]"
        />
        {!error && <OfferUMark size={68} />}
        <OfferULogo compact />
        {mergePrompt ? (
          <>
            <h1 className="text-[length:var(--ou-type-section)] font-medium text-[var(--ou-text-primary)]">
              检测到浏览器本地已有数据
            </h1>
            <p className="text-[length:var(--ou-type-body)] leading-relaxed text-[var(--ou-text-secondary)]">
              {formatLocalCountsSummary(mergePrompt.counts)}
              <span className="mt-1 block text-[length:var(--ou-type-sm)] text-[var(--ou-text-tertiary)]">
                共 {mergePrompt.counts.total} 条本地记录。合并只会增量写入新记录，不会覆盖本机 SQLite 中已有数据。
              </span>
            </p>
            {(error || statusText) && (
              <p
                role={error ? "alert" : "status"}
                className="text-[length:var(--ou-type-sm)] leading-relaxed text-[var(--ou-text-secondary)]"
              >
                {error || statusText}
              </p>
            )}
            <div className="flex w-full flex-col gap-2 pt-1">
              <Button variant="primary" size="sm" disabled={busy} onClick={() => void handleMergeAndSwitch()}>
                合并导入到本机伴侣（去重不覆盖）
              </Button>
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => void handleSkipAndSwitch()}>
                暂不导入，直接切换
              </Button>
            </div>
          </>
        ) : (
          <>
            <p
              role={error ? "alert" : "status"}
              className="text-[length:var(--ou-type-body)] leading-relaxed text-[var(--ou-text-secondary)]"
            >
              {error || (crossOriginWebBridge ? "正在连接本机 OfferU 伴侣…" : "正在翻开你的求职手账…")}
            </p>
            {error && (
              <div className="pt-1">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => navigate(crossOriginWebBridge ? "/settings?section=agent" : "/", { replace: true })}
                >
                  返回工作台
                </Button>
              </div>
            )}
          </>
        )}
      </section>
    </main>
  );
}
