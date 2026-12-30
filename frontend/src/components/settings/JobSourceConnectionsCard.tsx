"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { Bookmark, Building2, Check, Plug, RefreshCw } from "lucide-react";
import { Button, Pill, Switch, type Tone } from "@/components/ui";
import {
  acquisitionApi,
  boardLoginApi,
  connectionsApi,
  type AcquisitionConfig,
  type AcquisitionConfigSource,
  type AcquisitionPreferences,
  type BoardLoginSource,
  type BoardLoginView,
  type JobSourceConnection,
} from "@/lib/api";
import { getBridgeState, subscribeBridge } from "@/lib/bridge";
import { isLocalWebRuntime, LOCAL_WEB } from "@/lib/local/mode";
import { SHOWCASE } from "@/lib/showcase";
import { safeClientErrorMessage } from "@/lib/safe-error";
import { SettingsGroup, SettingsItem } from "./SettingsLayout";
import { TenantDirectoryDrawer } from "./TenantDirectoryDrawer";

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

const PENDING_BADGE = "仅列表摘要 · 待真机校准";
const PENDING_BADGE_IDS = new Set(["zhilian", "liepin", "job51"]);
const PENDING_BADGE_PATTERN = /仅列表摘要|待真机校准|pending_verification|list_summary/i;

function sourceBadges(source: AcquisitionConfigSource): Array<{ text: string; tone: Tone }> {
  const raw = Array.isArray(source.badges)
    ? source.badges.filter((badge): badge is string => typeof badge === "string" && badge.trim().length > 0)
    : [];
  const pending = PENDING_BADGE_IDS.has(source.id)
    || /pending/i.test(String(source.verification_status ?? ""))
    || raw.some((badge) => PENDING_BADGE_PATTERN.test(badge));
  const badges: Array<{ text: string; tone: Tone }> = [];
  if (pending) badges.push({ text: PENDING_BADGE, tone: "yellow" });
  for (const badge of raw) {
    if (PENDING_BADGE_PATTERN.test(badge)) continue;
    badges.push({ text: badge, tone: "gray" });
  }
  if (source.id === "boss" && !pending && !badges.some((badge) => /验证|校准/.test(badge.text))) {
    badges.push({ text: "已验证", tone: "green" });
  }
  if (!source.ready) badges.push({ text: "当前未接入", tone: "gray" });
  return badges;
}

function isLoginBlocked(source: AcquisitionConfigSource, config: AcquisitionConfig): boolean {
  return source.requires_login && !config.consent?.agreed && !source.consent_agreed;
}

export function JobSourceConnectionsCard() {
  const bridge = useSyncExternalStore(subscribeBridge, getBridgeState, getBridgeState);
  const unbridgedLocalWeb = isLocalWebRuntime() && !bridge.active;
  const companionUnavailable = LOCAL_WEB || SHOWCASE;
  const [connections, setConnections] = useState<JobSourceConnection[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [opening, setOpening] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [loginViews, setLoginViews] = useState<Partial<Record<BoardLoginSource, BoardLoginView>>>({});

  const [config, setConfig] = useState<AcquisitionConfig | null>(null);
  const [configLoading, setConfigLoading] = useState(!companionUnavailable);
  const [configError, setConfigError] = useState("");
  const [configUnavailable, setConfigUnavailable] = useState(false);
  const [acqNotice, setAcqNotice] = useState("");
  const [acqError, setAcqError] = useState("");
  const [busySource, setBusySource] = useState<string | null>(null);
  const [prefsBusy, setPrefsBusy] = useState(false);
  const [directoryOpen, setDirectoryOpen] = useState(false);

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

  const loadConfig = useCallback(async () => {
    if (companionUnavailable) {
      setConfig(null);
      setConfigLoading(false);
      setConfigUnavailable(true);
      return;
    }
    setConfigLoading(true);
    try {
      const next = await acquisitionApi.config();
      setConfig(next);
      setConfigError("");
      setConfigUnavailable(false);
    } catch (e) {
      const status = (e as { status?: number } | null)?.status;
      setConfig(null);
      if (status === 404 || status === 501) {
        setConfigUnavailable(true);
        setConfigError("");
      } else {
        setConfigUnavailable(false);
        setConfigError(safeClientErrorMessage(e, "批量采集配置加载失败"));
      }
    } finally {
      setConfigLoading(false);
    }
  }, [companionUnavailable]);

  useEffect(() => {
    void load();
    void loadConfig();
  }, [unbridgedLocalWeb, loadConfig]);

  const refreshAll = () => {
    void load();
    void loadConfig();
  };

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

  const reportAcqError = (e: unknown, fallback: string) => {
    setAcqNotice("");
    setAcqError(safeClientErrorMessage(e, fallback));
  };

  const toggleSource = async (source: AcquisitionConfigSource, enabled: boolean) => {
    // Consent gates enabling a login board; turning an already-enabled board off must
    // always work (e.g. after consent is withdrawn/expired or enabled via env override).
    if (enabled && config && isLoginBlocked(source, config)) {
      setAcqNotice("");
      setAcqError("需先同意登录态采集条款");
      return;
    }
    setBusySource(source.id);
    setAcqError("");
    setAcqNotice("");
    try {
      await acquisitionApi.setSource(source.id, enabled);
      setAcqNotice(`${source.label}已${enabled ? "开启" : "关闭"}`);
      await loadConfig();
    } catch (e) {
      const status = (e as { status?: number } | null)?.status;
      if (status === 403 || status === 409) {
        setAcqNotice("");
        setAcqError(safeClientErrorMessage(e, "需先同意登录态采集条款后才能开启登录态来源"));
      } else {
        reportAcqError(e, "来源开关保存失败");
      }
      await loadConfig();
    } finally {
      setBusySource(null);
    }
  };

  const resumeSource = async (source: AcquisitionConfigSource) => {
    setBusySource(`resume:${source.id}`);
    setAcqError("");
    setAcqNotice("");
    try {
      await acquisitionApi.resumeBoard(source.id);
      setAcqNotice(`${source.label}已恢复采集`);
      await loadConfig();
    } catch (e) {
      reportAcqError(e, "恢复采集失败");
    } finally {
      setBusySource(null);
    }
  };

  const savePreferences = async (next: AcquisitionPreferences) => {
    setPrefsBusy(true);
    setAcqError("");
    setAcqNotice("");
    try {
      const res = await acquisitionApi.setPreferences(next);
      const saved = res?.preferences ?? next;
      setConfig((prev) => (prev ? { ...prev, preferences: saved } : prev));
      setAcqNotice("偏好已保存");
    } catch (e) {
      reportAcqError(e, "偏好保存失败");
    } finally {
      setPrefsBusy(false);
    }
  };

  const toggleIndustry = (id: string) => {
    if (!config) return;
    const current = config.preferences?.preferred_industries ?? [];
    const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id];
    void savePreferences({
      preferred_industries: next,
      expand_cross_industry: Boolean(config.preferences?.expand_cross_industry),
    });
  };

  const toggleExpand = (expand: boolean) => {
    if (!config) return;
    void savePreferences({
      preferred_industries: config.preferences?.preferred_industries ?? [],
      expand_cross_industry: expand,
    });
  };

  return (
    <SettingsGroup
      label="岗位数据来源"
      testId="job-source-connections"
      note="OfferU 从这些来源感知求职世界。来源失败互不影响；BOSS 是实验性只读连接器。"
      action={
        <button type="button" className="ou-text-button" onClick={refreshAll} disabled={loading || configLoading}>
          <RefreshCw size={12} aria-hidden="true" /> {loading || configLoading ? "读取中…" : "刷新"}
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

      <div
        className="flex flex-col border-t border-[var(--ou-line-separator)] pt-1"
        data-testid="acquisition-sources"
      >
        {companionUnavailable || configUnavailable ? (
          <SettingsItem
            icon={<Building2 size={16} />}
            label="批量采集与来源开关"
            description="批量采集与来源开关只在本机伴侣可用；当前环境不会读取或修改来源配置，也不会在浏览器里代办登录态采集。"
            testId="acq-unavailable-notice"
          />
        ) : (
          <>
            <SettingsItem
              icon={<Building2 size={16} />}
              label="批量采集来源"
              description="按来源开启或关闭自动采集；登录态来源需先同意「登录态采集」条款后按站开启。"
            >
              {config && (
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid="acq-open-directory"
                  onClick={() => setDirectoryOpen(true)}
                >
                  <Building2 size={14} aria-hidden="true" /> 公司目录 / 订阅公司
                </Button>
              )}
            </SettingsItem>

            {acqError && <p role="alert" className="ou-settings-error px-4 pb-2">{acqError}</p>}
            {acqNotice && <p role="status" className="ou-settings-status px-4 pb-2">{acqNotice}</p>}

            {configLoading && !config ? (
              <p role="status" className="ou-settings-status px-4 pb-3">正在读取批量采集配置…</p>
            ) : configError ? (
              <div className="flex flex-wrap items-center gap-2 px-4 pb-3">
                <p role="alert" className="ou-settings-error">{configError}</p>
                <button type="button" className="ou-text-button" onClick={() => void loadConfig()}>重试</button>
              </div>
            ) : config ? (
              <>
                <div className="flex flex-col">
                  <span className="ou-settings-sublabel px-4 pb-1 pt-2">来源开关</span>
                  {config.sources.map((source) => {
                    const loginBlocked = isLoginBlocked(source, config);
                    const badges = sourceBadges(source);
                    const busy = busySource === source.id || busySource === `resume:${source.id}`;
                    const total = source.daily_limit;
                    const showQuota = source.requires_login && typeof total === "number" && Number.isFinite(total) && total > 0;
                    return (
                      <SettingsItem
                        key={source.id}
                        icon={<Plug size={16} />}
                        testId={`acq-source-row-${source.id}`}
                        label={
                          <span className="flex flex-wrap items-center gap-2">
                            <span>{source.label}</span>
                            {badges.map((badge) => (
                              <Pill key={badge.text} tone={badge.tone}>{badge.text}</Pill>
                            ))}
                            {source.manual_resume_required && (
                              <Pill tone="yellow">已暂停 · 待手动恢复</Pill>
                            )}
                          </span>
                        }
                        description={
                          <span className="flex flex-col gap-1">
                            {source.note && <span className="block">{source.note}</span>}
                            {source.manual_resume_required && (
                              <span className="block text-[var(--ou-tone-yellow-text)]">
                                检测到限流或验证，已暂停该来源；在浏览器确认已处理后再恢复采集。
                              </span>
                            )}
                            {loginBlocked && (
                              <span className="block">
                                {source.enabled
                                  ? "登录态采集条款未同意或已失效；可关闭该来源，重新开启前需先同意条款。"
                                  : "需先同意登录态采集条款后才能开启该来源。"}
                              </span>
                            )}
                            {(showQuota || source.manual_resume_required || loginBlocked) && (
                              <span className="flex flex-wrap items-center gap-2 pt-0.5">
                                {showQuota && (
                                  <span className="ou-settings-hint whitespace-nowrap tabular-nums">
                                    今日 {source.daily_ops ?? 0}/{total}
                                  </span>
                                )}
                                {source.manual_resume_required && (
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    data-testid={`acq-resume-${source.id}`}
                                    disabled={busy}
                                    onClick={() => void resumeSource(source)}
                                  >
                                    {busySource === `resume:${source.id}` ? "恢复中…" : "已处理，恢复采集"}
                                  </Button>
                                )}
                                {loginBlocked && (
                                  <Link href="/settings?section=collect" className="ou-text-button">
                                    去同意
                                  </Link>
                                )}
                              </span>
                            )}
                          </span>
                        }
                      >
                        <Switch
                          checked={source.enabled}
                          disabled={busy || !source.ready || (loginBlocked && !source.enabled)}
                          onCheckedChange={(next) => void toggleSource(source, next)}
                          aria-label={`${source.label}采集开关`}
                          data-testid={`acq-source-toggle-${source.id}`}
                        />
                      </SettingsItem>
                    );
                  })}
                </div>

                <div className="flex flex-col gap-2 border-t border-[var(--ou-line-separator)] px-4 py-3">
                  <span className="ou-settings-sublabel">偏好行业（Tier 1 优先）</span>
                  <p className="ou-settings-hint">
                    选中的行业与自定义订阅公司优先采集；未选时按全部已收录行业轮转。偏好不足时可开启跨行业扩招。
                  </p>
                  <div className="flex flex-wrap gap-2" role="group" aria-label="偏好行业">
                    {config.industries.map((industry) => {
                      const selected = (config.preferences?.preferred_industries ?? []).includes(industry.id);
                      return (
                        <button
                          key={industry.id}
                          type="button"
                          className="ou-chip"
                          aria-pressed={selected}
                          disabled={prefsBusy}
                          data-testid={`acq-industry-${industry.id}`}
                          onClick={() => toggleIndustry(industry.id)}
                        >
                          <span className="ou-chip-check" aria-hidden="true">
                            {selected ? <Check size={11} /> : null}
                          </span>
                          {industry.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <SettingsItem
                  label="偏好行业不足时跨行业扩招"
                  description="Tier 1 结果不足时，再按岗位关键词匹配其他行业公司（Tier 2）。"
                  testId="acq-expand-row"
                >
                  <Switch
                    checked={Boolean(config.preferences?.expand_cross_industry)}
                    disabled={prefsBusy}
                    onCheckedChange={(next) => toggleExpand(next)}
                    aria-label="偏好行业不足时跨行业扩招"
                    data-testid="acq-expand-cross-industry"
                  />
                </SettingsItem>
              </>
            ) : null}
          </>
        )}

        <SettingsItem
          icon={<Bookmark size={16} />}
          label="小红书 · 浏览器插件安全手动存岗"
          description="只在你主动点击浏览器插件时保存当前岗位；不做自动采集，也不读取登录态。"
          testId="acq-xhs-note"
        />
      </div>

      {config && !companionUnavailable && (
        <TenantDirectoryDrawer
          open={directoryOpen}
          onOpenChange={setDirectoryOpen}
          config={config}
          onChanged={async () => {
            await loadConfig();
          }}
        />
      )}
    </SettingsGroup>
  );
}
