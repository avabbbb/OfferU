"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { Plug, RefreshCw } from "lucide-react";
import { Button, Pill, type Tone } from "@/components/ui";
import { boardLoginApi, connectionsApi, type BoardLoginSource, type BoardLoginView, type JobSourceConnection } from "@/lib/api";
import { getBridgeState, subscribeBridge } from "@/lib/bridge";
import { isLocalWebRuntime } from "@/lib/local/mode";
import { SettingsGroup } from "./SettingsLayout";

const STATUS_LABEL: Record<JobSourceConnection["status"], string> = {
  READY: "已连接",
  EXPERIMENTAL: "实验性 · 已连接",
  AUTH_REQUIRED: "需要授权",
  DEGRADED: "部分可用",
  UNAVAILABLE: "不可用",
};

const STATUS_TONE: Record<JobSourceConnection["status"], Tone> = {
  READY: "green",
  EXPERIMENTAL: "green",
  AUTH_REQUIRED: "yellow",
  DEGRADED: "yellow",
  UNAVAILABLE: "red",
};

const CAP_LABELS: Record<string, string> = {
  job_discovery: "岗位发现",
  job_details: "岗位详情",
  recommendations: "推荐",
  application_progress: "投递进展",
  inbox: "收件箱",
};

export function JobSourceConnectionsCard() {
  const bridge = useSyncExternalStore(subscribeBridge, getBridgeState, getBridgeState);
  const unbridgedLocalWeb = isLocalWebRuntime() && !bridge.active;
  const [connections, setConnections] = useState<JobSourceConnection[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [opening, setOpening] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [loginViews, setLoginViews] = useState<Partial<Record<BoardLoginSource, BoardLoginView>>>({});

  const load = async () => {
    setLoading(true);
    setError("");
    try {
      const res = await connectionsApi.list();
      setConnections(res.connections || []);
      const sources: BoardLoginSource[] = unbridgedLocalWeb ? [] : ["boss", "zhilian", "job51", "liepin"];
      const views = await Promise.all(sources.map(async (source) => {
        try {
          return [source, await boardLoginApi.status(source)] as const;
        } catch {
          return [source, null] as const;
        }
      }));
      setLoginViews(Object.fromEntries(views.filter(([, view]) => view)) as Partial<Record<BoardLoginSource, BoardLoginView>>);
    } catch (e) {
      setError(e instanceof Error ? e.message : "连接状态加载失败");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [unbridgedLocalWeb]);

  const loginSource = (id: string): BoardLoginSource | null =>
    id === "boss" || id === "zhilian" || id === "job51" || id === "liepin" ? id : null;

  const endLogin = async (id: string) => {
    const source = loginSource(id);
    if (!source) return;
    setOpening(id);
    setError("");
    try {
      const view = await boardLoginApi.logout(source);
      setNotice(view.message || "已退出该站登录");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "退出登录失败");
    } finally {
      setOpening(null);
    }
  };

  const startLogin = async (id: string) => {
    const source = loginSource(id);
    if (!source) return;
    setOpening(id);
    setError("");
    setNotice("");
    try {
      const view = await boardLoginApi.start(source);
      setNotice(view.message || "已打开登录窗口");
      const label = connections.find((conn) => conn.source_id === id)?.label ?? "该来源";
      // While the normal Chrome window is open, watch the real cookies and flip the card
      // to 已登录 without asking the user to close the window or press refresh.
      for (let attempt = 0; attempt < 60; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        try {
          const status = await boardLoginApi.status(source);
          if (status.logged_in === true) {
            setLoginViews((prev) => ({ ...prev, [source]: status }));
            setNotice(`${label} 已检测到登录`);
            await boardLoginApi.cancel(source).catch(() => undefined);
            await load();
            return;
          }
        } catch {
          // Keep waiting until the window closes or the two minutes run out.
        }
      }
      setNotice(`${label} 登录窗口已打开；登录后点「刷新」`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "打开登录窗口失败");
    } finally {
      setOpening(null);
    }
  };

  return (
    <SettingsGroup
      label="岗位数据来源"
      testId="job-source-connections"
      note="OfferU 从这些来源感知求职世界。来源失败互不影响；BOSS 是实验性只读连接器。"
      action={
        <button type="button" className="ou-text-button" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={12} aria-hidden="true" /> {loading ? "读取中…" : "刷新"}
        </button>
      }
    >
      {error && <p className="ou-settings-item ou-settings-error" role="alert">{error}</p>}
      {notice && <p className="ou-settings-item ou-settings-status" role="status">{notice}</p>}
      {loading && connections.length === 0 ? (
        <p className="ou-settings-item ou-settings-status" role="status">正在读取数据源状态…</p>
      ) : connections.length === 0 ? (
        <p className="ou-settings-item ou-settings-status">暂无已注册的数据源。</p>
      ) : (
        connections.map((conn) => {
          const companionOnly = unbridgedLocalWeb && conn.source_id !== "manual" && conn.source_id !== "web";
          const source = loginSource(conn.source_id);
          const view = source ? loginViews[source] : undefined;
          const loggedIn = !companionOnly && view?.logged_in === true;
          const status = source && loggedIn ? "READY" : conn.status;
          return (
            <div key={conn.source_id} className="ou-settings-item">
              <span className="ou-tile" aria-hidden="true"><Plug size={16} /></span>
              <div className="ou-settings-item-text">
                <span className="ou-settings-item-label flex flex-wrap items-center gap-2">
                  {conn.label}
                  {conn.experimental && <Pill tone="gray">实验性</Pill>}
                </span>
                <span className="ou-settings-item-desc">
                  {[conn.description, conn.capabilities.map((cap) => CAP_LABELS[cap] || cap).join(" · ")].filter(Boolean).join(" — ")}
                </span>
                {conn.last_sync && (
                  <span className="ou-settings-hint">
                    上次同步 {new Date(conn.last_sync).toLocaleString("zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                  </span>
                )}
              </div>
              <div className="ou-settings-item-control">
                {companionOnly ? (
                  <Pill tone="gray">需本机伴侣</Pill>
                ) : (
                  <Pill tone={STATUS_TONE[status] || "gray"}>{loggedIn ? "已登录" : STATUS_LABEL[status] || status}</Pill>
                )}
                {!companionOnly && source && (loggedIn ? (
                  <Button size="sm" variant="ghost" disabled={opening === conn.source_id} onClick={() => void endLogin(conn.source_id)}>
                    {opening === conn.source_id ? "退出中…" : "退出登录"}
                  </Button>
                ) : (
                  <Button size="sm" disabled={opening === conn.source_id} onClick={() => void startLogin(conn.source_id)}>
                    {opening === conn.source_id ? "打开中…" : "去授权"}
                  </Button>
                ))}
              </div>
            </div>
          );
        })
      )}
    </SettingsGroup>
  );
}
