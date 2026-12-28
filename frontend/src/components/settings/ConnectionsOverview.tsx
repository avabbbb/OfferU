"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Cpu, FolderOpen, Globe, Mail } from "lucide-react";

import { Button, Pill } from "@/components/ui";
import { SettingsGroup } from "@/components/settings/SettingsLayout";
import { useConfig } from "@/lib/configApi";
import { useExtensionMail, type WebmailId } from "@/lib/local/extensionMail";
import { mailApi, type MailProviderId, type MailStatusView } from "@/lib/mailClient";

type MailRow = {
  id: MailProviderId;
  name: string;
  webmail?: WebmailId;
};

const MAIL_ROWS: MailRow[] = [
  { id: "gmail", name: "Gmail", webmail: "gmail" },
  { id: "qq", name: "QQ 邮箱", webmail: "qq" },
  { id: "163", name: "163 邮箱", webmail: "163" },
  { id: "outlook", name: "Outlook", webmail: "outlook" },
  { id: "custom", name: "其他邮箱" },
];

/**
 * Hark-style Human-Friendly Data Connections Overview:
 * merges desktop mailbox status (mailApi.status) with the browser extension state across
 * Gmail / QQ / 163 / Outlook / 其他邮箱. In the web / showcase builds where the mailbox
 * endpoint is unavailable, failures are ignored silently: no red errors, no protocol jargon.
 */
export function ConnectionsOverview({
  onSelectSection,
}: {
  onSelectSection?: (section: "mail" | "models" | "data") => void;
}) {
  const { data: config } = useConfig();
  const [extState] = useExtensionMail(true);
  const [desktopMail, setDesktopMail] = useState<MailStatusView | null>(null);

  useEffect(() => {
    let cancelled = false;
    // Web / showcase builds answer with an unsupported error here; silently fall back to the extension state.
    mailApi.status()
      .then((status) => { if (!cancelled) setDesktopMail(status ?? null); })
      .catch(() => { if (!cancelled) setDesktopMail(null); });
    return () => { cancelled = true; };
  }, []);

  const extReady = extState.status === "ready";
  const extProvider = extReady ? extState.caps.provider : null;
  const desktopConnected = Boolean(desktopMail?.connected && desktopMail.account);
  const desktopProvider = desktopConnected ? desktopMail?.account?.provider ?? null : null;
  const desktopAddress = desktopConnected ? desktopMail?.account?.address ?? "" : "";
  const hasModel = Boolean(config?.active_llm_summary?.model);

  const mailRows = MAIL_ROWS.map((row) => {
    const desktopOn = desktopConnected && desktopProvider === row.id;
    const extOn = Boolean(extReady && row.webmail && extProvider === row.webmail);
    const connected = desktopOn || extOn;
    let statusText = row.id === "custom"
      ? "桌面版可连接其他邮箱，授权码只留在本机"
      : "连接后可整理邀约邮件与投递草稿";
    if (desktopOn) {
      statusText = desktopAddress && row.id === desktopProvider
        ? `桌面版已连接 · ${desktopAddress} · 可整理邀约与投递草稿`
        : "桌面版已连接 · 可整理邀约与投递草稿";
    } else if (extOn && row.webmail) {
      statusText = "浏览器插件已就绪 · 可在已登录的邮箱网页里填写草稿，你确认后手动发送";
    } else if (extReady && row.webmail) {
      statusText = extProvider
        ? "可在邮箱设置里切换为默认邮箱后使用浏览器插件"
        : "在邮箱设置里选为默认邮箱后可用浏览器插件填写草稿";
    }
    return {
      id: `connection-card-${row.id}`,
      icon: <Mail size={15} aria-hidden />,
      name: row.name,
      connected,
      statusText,
      actionLabel: connected ? "管理" : "连接",
      section: "mail" as const,
    };
  });

  const rows = [
    ...mailRows,
    {
      id: "connection-card-extension",
      icon: <Globe size={15} aria-hidden />,
      name: "招聘网站助手",
      connected: extReady,
      statusText: extReady
        ? "浏览器插件已就绪 · 网页一键存岗、填表与站内进度同步"
        : extState.status === "checking"
          ? "正在检查浏览器插件…"
          : "安装浏览器插件后支持网页收岗、填表与提醒",
      actionLabel: extReady ? "已就绪" : "查看接入",
      section: "mail" as const,
    },
    {
      id: "connection-card-files",
      icon: <FolderOpen size={15} aria-hidden />,
      name: "个人文件库与档案",
      connected: true,
      statusText: "简历、经历与复盘均留在你自己的设备里",
      actionLabel: "管理",
      section: "data" as const,
    },
    {
      id: "connection-card-ai-engine",
      icon: <Cpu size={15} aria-hidden />,
      name: "AI 助手服务",
      connected: hasModel,
      statusText: hasModel
        ? `已连接 · ${config?.active_llm_summary?.service_name || "已就绪"}`
        : "配置后即可使用深度定制简历与自由问答",
      actionLabel: hasModel ? "管理" : "连接",
      section: "models" as const,
    },
  ];

  return (
    <SettingsGroup label="数据连接" note="OfferU 会根据你的使用环境自动选择最省心的连接方式，无需理解底层协议。">
      <div className="divide-y divide-[var(--ou-line-separator)]" data-testid="connections-overview">
        {rows.map((row) => (
          <div
            key={row.id}
            className="flex items-center justify-between gap-3 px-4 py-3"
            data-testid={row.id}
          >
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <span className="ou-tile shrink-0">{row.icon}</span>
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm font-medium text-[var(--ou-text-primary)]">{row.name}</p>
                  <Pill tone={row.connected ? "green" : "gray"}>
                    {row.connected ? "已连接" : "未连接"}
                  </Pill>
                </div>
                <p className="text-xs text-[var(--ou-text-secondary)]">{row.statusText}</p>
              </div>
            </div>
            {onSelectSection ? (
              <Button variant="secondary" size="sm" onClick={() => onSelectSection(row.section)}>
                {row.actionLabel}
              </Button>
            ) : (
              <Link
                href={`/settings?section=${row.section}`}
                className="ou-button ou-button-secondary ou-button-sm shrink-0 no-underline"
              >
                {row.actionLabel}
              </Link>
            )}
          </div>
        ))}
      </div>
    </SettingsGroup>
  );
}
