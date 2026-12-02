import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";

import { NaiwaThinking } from "@/components/brand/NaiwaThinking";
import { OfferULogo } from "@/components/brand/OfferULogo";
import { Button } from "@/components/ui";
import { LOCAL_BRIDGE_BASE, bridgeActive, pairLocalBridgeWithCode } from "@/lib/bridge";
import { refreshAll } from "@/lib/core";
import { exchangeLitePairCode, liteToken, saveLiteToken } from "@/lib/liteSession";
import { LOCAL_WEB } from "@/lib/local/mode";

/** `offeru start` / `offeru start --web` opens #/pair/<code>; trade the one-time code for the token. */
export default function PairPage() {
  const { code = "" } = useParams();
  const navigate = useNavigate();
  const [error, setError] = useState("");
  const crossOriginWebBridge = LOCAL_WEB && typeof window !== "undefined" && window.location.origin !== LOCAL_BRIDGE_BASE;

  useEffect(() => {
    let active = true;
    if (crossOriginWebBridge) {
      pairLocalBridgeWithCode(code)
        .then(async () => {
          if (!active) return;
          await refreshAll();
          navigate("/settings?section=agent", { replace: true });
        })
        .catch((cause) => {
          if (!active) return;
          if (bridgeActive()) {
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
  }, [code, crossOriginWebBridge, navigate]);

  return (
    <main
      className="grid min-h-screen place-items-center bg-[var(--ou-bg-canvas)] px-4 py-10"
      style={{ backgroundImage: "var(--ou-bg-wash)", backgroundSize: "var(--ou-grid-size)" }}
    >
      <section className="ou-sheet relative flex w-full max-w-sm flex-col items-center gap-3.5 px-8 py-7 text-center">
        <span
          aria-hidden="true"
          className="absolute -top-2 h-3.5 w-12 -rotate-2 rounded-sm border border-[var(--ou-nb-butter-border)] bg-[var(--ou-nb-butter-bg)]"
        />
        {!error && <NaiwaThinking size={68} />}
        <OfferULogo compact />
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
      </section>
    </main>
  );
}
