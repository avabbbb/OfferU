import { OfferUMark } from "@/components/brand/OfferUMark";
// =============================================
// SWR + Motion Provider 包装 + 后端就绪检查
// =============================================

"use client";

import { SWRConfig, useSWRConfig } from "swr";
import { MotionConfig } from "framer-motion";
import { useEffect, useState } from "react";
import Link from "next/link";
import { SHOWCASE } from "@/lib/showcase";
import { APP_VERSION, isLocalWebRuntime } from "@/lib/local/mode";
import { ExtensionInstallPrompt } from "@/components/settings/ExtensionInstallPrompt";
import { ExtensionMailInbox } from "@/components/workbench/ExtensionMailInbox";
import {
  getDesktopRuntimeIdentity,
  getDesktopBackendStatus,
  isDesktopRuntime,
  matchesDesktopRuntimeIdentity,
  probeBackendHealth,
  restartDesktopBackend,
} from "@/lib/runtimeIdentityApi";
import { pairExtensionWithCompanion } from "@/lib/extensionPairing";

const BACKEND_STARTUP_TIMEOUT_MS = 45_000;
const BACKEND_STARTUP_SLOW_HINT_MS = 8_000;
/** 探活退避：250ms 起每次 ×1.5，最长 5 秒一次；超过 45 秒只是先把错误说明亮出来，重试不停。 */
const PROBE_RETRY_MIN_MS = 250;
const PROBE_RETRY_MAX_MS = 5_000;
/** 进入工作台后的断线检测：每 10 秒探一次，连续 2 次失败算断线，之后按退避重连。 */
const CONNECTION_WATCH_MS = 10_000;
const RECONNECT_MAX_MS = 15_000;

export function probeRetryDelay(attempt: number, maxMs = PROBE_RETRY_MAX_MS): number {
  return Math.min(maxMs, Math.round(PROBE_RETRY_MIN_MS * 1.5 ** Math.max(0, attempt)));
}

/** 桌面壳报告的失败原因 → 用户能照着做的说明。 */
export function desktopFailureHint(reason: string | null | undefined): string {
  if (reason === "port_in_use") return "端口 8766 被别的程序占用（可能是 offeru start、另一个开发后端或旧的 OfferU 进程）。关掉它之后点「重新检查」。";
  if (reason === "crashed") return "本地服务反复退出，已暂停自动重启。点「重新检查」再试一次；仍未恢复请更新或重新安装当前版本，本地数据会保留。";
  if (reason === "data_root_failed") return "无法创建或读取 OfferU 数据目录，请检查磁盘空间和权限后重新打开 OfferU。";
  return "点「重新检查」会重新启动本地服务。如果仍未恢复，请更新或重新安装当前版本；保留本地数据与诊断记录。";
}

export function BackendReadyGate({ children }: { children: React.ReactNode }) {
  const localWeb = isLocalWebRuntime();
  // 网页版（local-web）的 /api 在页面内运行，无需等待任何本地服务。
  const [ready, setReady] = useState(SHOWCASE || localWeb);
  const [startupError, setStartupError] = useState(false);
  const [slowHint, setSlowHint] = useState(false);
  const [readinessState, setReadinessState] = useState<"waiting" | "connection" | "identity-mismatch" | "native-identity-unavailable" | "backend-failed">("waiting");
  const [failureReason, setFailureReason] = useState<string | null>(null);
  const [probeNonce, setProbeNonce] = useState(0);
  const [disconnected, setDisconnected] = useState(false);
  const { mutate } = useSWRConfig();
  const [startupRecovery, setStartupRecovery] = useState<{
    status: string;
    failed_checks: string[];
    checks: Record<string, { error_id?: string }>;
  } | null>(null);

  useEffect(() => {
    if (SHOWCASE || localWeb) return; // 展示模式与网页版不依赖本地服务，直接放行
    const desktopRuntime = isDesktopRuntime();
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let slowHintTimer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    setReady(false);
    setStartupError(false);
    setSlowHint(false);
    setReadinessState("waiting");
    setFailureReason(null);
    const deadline = Date.now() + BACKEND_STARTUP_TIMEOUT_MS;
    slowHintTimer = setTimeout(() => {
      if (!cancelled) setSlowHint(true);
    }, BACKEND_STARTUP_SLOW_HINT_MS);
    const retry = () => {
      if (cancelled) return;
      // 到期只亮出错误说明；后端稍后起来（看门狗重启、用户在终端启动）时自动进入，不必手动点。
      if (Date.now() >= deadline) setStartupError(true);
      retryTimer = setTimeout(probe, probeRetryDelay(attempt));
      attempt += 1;
    };
    const probe = async () => {
      if (desktopRuntime) {
        const status = await getDesktopBackendStatus();
        if (cancelled) return;
        if (status?.state === "failed") {
          setReadinessState("backend-failed");
          setFailureReason(status.reason);
          setStartupError(true);
          clearTimeout(slowHintTimer);
          retry();
          return;
        }
      }
      try {
        const payload = await probeBackendHealth(1200);
        const isDev = import.meta.env.DEV;
        const versionOk = payload?.version === APP_VERSION;
        if (desktopRuntime) {
          const expected = await getDesktopRuntimeIdentity();
          if (!expected) {
            if (!cancelled) setReadinessState("native-identity-unavailable");
          } else if (matchesDesktopRuntimeIdentity(expected, payload, isDev ? "source" : "release")) {
            if (!cancelled) {
              setStartupRecovery(payload?.startup_recovery || null);
              setStartupError(false);
              setReadinessState("waiting");
              setReady(true);
            }
            return;
          } else if (!cancelled) {
            setReadinessState("identity-mismatch");
          }
        } else if (
          !cancelled
          && payload?.status === "ok"
          && payload?.service === "OfferU"
          && (payload?.runtime === "python" || payload?.runtime === "node")
          && (versionOk || isDev)
        ) {
          if (!versionOk && isDev) {
            console.warn(`Version mismatch: frontend=${APP_VERSION}, backend=${payload?.version}`);
          }
          setStartupRecovery(payload.startup_recovery || null);
          setStartupError(false);
          setReadinessState("waiting");
          setReady(true);
          return;
        } else if (!cancelled) {
          setReadinessState("connection");
        }
      } catch {
        // Desktop startup is expected to race the backend process once.
        if (!cancelled) setReadinessState("connection");
      }
      retry();
    };

    probe();
    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      clearTimeout(slowHintTimer);
    };
  }, [probeNonce]);

  // 进入工作台后后端断开（崩溃、被关掉、休眠唤醒）：不再一直停在报错上，按退避自动重连，恢复后刷新各页数据。
  useEffect(() => {
    if (!ready || SHOWCASE || localWeb) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let lost = false;
    const check = async () => {
      let ok = false;
      try {
        const payload = await probeBackendHealth(3000);
        ok = payload?.status === "ok" && payload?.service === "OfferU";
        if (ok && payload?.startup_recovery) setStartupRecovery(payload.startup_recovery);
      } catch {
        ok = false;
      }
      if (cancelled) return;
      if (ok) {
        failures = 0;
        if (lost) {
          lost = false;
          setDisconnected(false);
          void mutate(() => true);
        }
      } else {
        failures += 1;
        if (failures >= 2 && !lost) {
          lost = true;
          setDisconnected(true);
        }
      }
      timer = setTimeout(check, lost ? probeRetryDelay(failures + 2, RECONNECT_MAX_MS) : CONNECTION_WATCH_MS);
    };
    timer = setTimeout(check, CONNECTION_WATCH_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [ready, mutate]);

  // 本机工作台打开后把采集 Token 交给浏览器插件（没装插件时静默结束），插件首次存岗就不会 403。
  useEffect(() => {
    if (!ready || SHOWCASE || localWeb || isDesktopRuntime()) return;
    void pairExtensionWithCompanion().catch(() => undefined);
  }, [ready]);

  const recheck = async () => {
    // 桌面版：真正重新拉起本地服务，而不是重读一个永远是 failed 的状态。
    if (isDesktopRuntime()) await restartDesktopBackend();
    setProbeNonce((value) => value + 1);
  };

  if (!ready) {
    return (
      <div className="offeru-viewport-min-height grid w-full place-items-center bg-[var(--background)] px-6">
        <div
          className="bauhaus-panel flex max-w-[520px] items-start gap-4 bg-[var(--surface)] px-6 py-5"
          data-testid="backend-ready-gate"
          data-readiness-state={readinessState}
        >
          {startupError ? (
            <span className="mt-1 h-5 w-5 shrink-0 rounded-full bg-[var(--primary-red)]" aria-hidden="true" />
          ) : (
            <OfferUMark size={44} className="mt-1" />
          )}
          <div className="min-w-0">
            <p className="bauhaus-label text-[var(--foreground-muted)]">OfferU</p>
            {startupError ? (
              <>
                <p className="text-sm font-semibold">
                  {readinessState === "backend-failed" ? "OfferU 后端启动失败" : readinessState === "identity-mismatch" || readinessState === "native-identity-unavailable"
                    ? "无法验证当前桌面运行身份"
                    : "无法连接 OfferU 后端"}
                </p>
                <p className="mt-2 text-xs leading-5 text-[var(--foreground-muted)]" data-testid="backend-ready-hint">
                  {readinessState === "backend-failed" ? (
                    <>{desktopFailureHint(failureReason)}</>
                  ) : isDesktopRuntime() ? (
                    <>请关闭并重新打开 OfferU。如果仍未恢复，请更新或重新安装当前版本；保留本地数据与诊断记录。</>
                  ) : readinessState === "identity-mismatch" || readinessState === "native-identity-unavailable" ? (
                    <>检测到本地服务与当前桌面实例不匹配，或安装包身份资料缺失。请关闭并重新打开 OfferU；如果仍未恢复，请更新或重新安装当前版本。</>
                  ) : (
                    <>请确认本地 API 正在 <code>http://127.0.0.1:8766</code> 运行（端口被占用时后端会提示 Address already in use）。网页入口是 <code>http://127.0.0.1:7410</code>；8080 只是模型接口，不是网页地址。仍在自动重试，后端一起来就会进入。</>
                  )}
                </p>
                <button
                  type="button"
                  className="bauhaus-button bauhaus-button-red mt-3 !px-4 !py-2 !text-[11px]"
                  data-testid="backend-ready-retry"
                  onClick={() => void recheck()}
                >
                  重新检查
                </button>
              </>
            ) : (
              <>
                <p className="text-sm font-semibold">{isDesktopRuntime() ? "正在启动 OfferU…" : "正在连接本地服务…"}</p>
                {slowHint && (
                  <>
                    <p className="mt-2 text-xs leading-5 text-[var(--foreground-muted)]">
                      {isDesktopRuntime() ? "首次启动可能需要较长时间，仍在检查本地服务。" : "连接时间较长，仍在重试。若本地服务未启动，请先在终端启动后端（端口 8766）。"}
                    </p>
                    <button
                      type="button"
                      className="bauhaus-button bauhaus-button-red mt-3 !px-4 !py-2 !text-[11px]"
                      onClick={() => setProbeNonce((value) => value + 1)}
                    >
                      立即重试
                    </button>
                  </>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  const failedChecks = startupRecovery?.failed_checks || [];
  const recoveryLabels: Record<string, string> = {
    agent_runs: "Agent 运行",
    career_tasks: "后台任务",
    automation_events: "自动化事件",
    research_runs: "岗位研究",
    interview_state: "面试状态",
    hosted_executors: "执行器",
    authorized_research: "授权研究",
  };

  return (
    <>
      {disconnected && (
        <div
          className="offeru-connection-banner"
          role="status"
          data-testid="backend-disconnected"
        >
          <div className="mx-auto max-w-[1200px]">本地服务已断开，正在自动重连；恢复后会自动刷新。{isDesktopRuntime() ? "" : "若是手动启动的后端，请在终端重新运行它（端口 8766）。"}</div>
        </div>
      )}
      {startupRecovery?.status === "degraded" && failedChecks.length > 0 && (
        <div
          className="sticky top-0 z-50 border-b border-amber-300 bg-amber-50 px-4 py-2 text-sm font-semibold text-amber-950"
          role="status"
          data-testid="startup-recovery-warning"
        >
          <div className="mx-auto flex max-w-[1200px] flex-wrap items-center justify-between gap-2">
            <span>
              部分后台恢复未完成：{failedChecks.map((name) => recoveryLabels[name] || name).join("、")}。核心数据仍可使用，请稍后重试。
            </span>
            <Link className="font-semibold underline underline-offset-2" href="/settings">
              查看设置与诊断
            </Link>
          </div>
        </div>
      )}
      {children}
    </>
  );
}

export function Providers({ children }: { children: React.ReactNode }) {
  // reducedMotion="user": framer-motion's JS animations follow the OS "reduce motion" setting, like the CSS ones.
  return (
    <MotionConfig reducedMotion="user">
    <SWRConfig
      value={{
        revalidateOnFocus: false,
        revalidateOnReconnect: false,
        dedupingInterval: 5000,
      }}
    >
      <BackendReadyGate>
        {children}
        <ExtensionInstallPrompt />
        <ExtensionMailInbox />
      </BackendReadyGate>
    </SWRConfig>
    </MotionConfig>
  );
}
