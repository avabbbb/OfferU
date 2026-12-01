"use client";

import Link from "next/link";
import { Cpu, FolderOpen, Globe, Mail } from "lucide-react";

import { Button, Pill } from "@/components/ui";
import { SettingsGroup } from "@/components/settings/SettingsLayout";
import { useConfig } from "@/lib/configApi";
import { useExtensionMail } from "@/lib/local/extensionMail";

/**
 * Hark-style Human-Friendly Data Connections Overview:
 * Single-column hairline-divided rows inside ONE SettingsGroup (zero card-inside-card nesting,
 * zero truncated status pills at any container width, zero IMAP/SMTP/MV3/IndexedDB/BYOK jargon).
 */
export function ConnectionsOverview({
  onSelectSection,
}: {
  onSelectSection?: (section: "mail" | "models" | "data") => void;
}) {
  const { data: config } = useConfig();
  const [extState] = useExtensionMail(true);
  const extReady = extState.status === "ready";
  const hasModel = Boolean(config?.active_llm_summary?.model);

  const rows = [
    {
      id: "gmail",
      name: "Gmail",
      icon: <Mail size={15} aria-hidden />,
      connected: extReady && extState.caps.provider === "gmail",
      statusText: extReady ? "插件已就绪 · 自动跟踪求职进度" : "连接后可自动整理面试与笔试邀约",
      actionLabel: extReady ? "管理" : "连接",
      section: "mail" as const,
    },
    {
      id: "qq-163",
      name: "QQ 邮箱 / 163 邮箱",
      icon: <Mail size={15} aria-hidden />,
      connected: extReady && (extState.caps.provider === "qq" || extState.caps.provider === "163"),
      statusText: extReady ? "支持自动识别邀约、时间与会议链接" : "连接后可自动整理邀约邮件",
      actionLabel: extReady ? "管理" : "连接",
      section: "mail" as const,
    },
    {
      id: "extension",
      name: "招聘网站助手",
      icon: <Globe size={15} aria-hidden />,
      connected: extReady,
      statusText: extReady ? "浏览器插件已就绪 · 网页一键存岗与填表" : "安装浏览器插件后支持网页收岗与提醒",
      actionLabel: extReady ? "已就绪" : "查看接入",
      section: "mail" as const,
    },
    {
      id: "files",
      name: "个人文件库与档案",
      icon: <FolderOpen size={15} aria-hidden />,
      connected: true,
      statusText: "简历、经历与复盘均留在你自己的设备里",
      actionLabel: "管理",
      section: "data" as const,
    },
    {
      id: "ai-engine",
      name: "AI 助手服务",
      icon: <Cpu size={15} aria-hidden />,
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
            data-testid={`connection-card-${row.id}`}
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
