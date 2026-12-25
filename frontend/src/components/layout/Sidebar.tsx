"use client";

// =============================================
// 一级导航：今天 / 对话 / 岗位 / 简历 / 面试，设置放在侧栏最底下（定义见 navModel.ts）。
// 子页面以二级标签出现在页面顶部。侧栏底部是 Agent 的状态（头像 + 文字标签，只在真在跑时动）。
// =============================================

import Link from "next/link";
import { usePathname } from "next/navigation";
import { motion } from "framer-motion";
import { Bot, Search } from "lucide-react";
import { toggleAgentDrawer } from "@/lib/agentCompose";
import { useWorkbenchOptional } from "@/lib/workbench";
import { modifierLabel } from "@/lib/commandPalette";
import { AgentConnectionStatus } from "@/components/workbench/AgentConnectionPanel";
import { AgentMini } from "@/components/today/AgentPresence";
import { OfferULogo } from "@/components/brand/OfferULogo";
import { ActivePill } from "@/components/ui";
import { PRIMARY_NAV, SETTINGS_HREF, activePrimary, type PrimaryNavItem } from "./navModel";

type NavItem = PrimaryNavItem;

const navContainer = {
  hidden: { opacity: 0 },
  show: {
    opacity: 1,
    transition: { staggerChildren: 0.04, delayChildren: 0.05 },
  },
};

const navItemVariant = {
  hidden: { opacity: 0, x: -14 },
  show: {
    opacity: 1,
    x: 0,
    transition: { type: "spring", stiffness: 420, damping: 32 },
  },
};

function NavLink({ item, active }: { item: NavItem; active: boolean }) {
  const Icon = item.icon;
  return (
    <Link
      href={item.href}
      aria-current={active ? "page" : undefined}
      className="offeru-nav-link ou-capsule-row group relative"
    >
      {/* v3：图标放进磨砂小方块；悬停是半透明白底，当前页的白胶囊由 ActivePill 共享并滑动过来。 */}
      <span className="ou-tile" aria-hidden><Icon size={18} strokeWidth={1.75} /></span>
      <span className={`truncate text-[length:var(--ou-type-body)] ${active ? "font-semibold" : "font-medium"}`}>{item.label}</span>
    </Link>
  );
}

export function Sidebar() {
  const pathname = usePathname() || "/";
  const current = activePrimary(pathname);
  const workbench = useWorkbenchOptional();
  const main = PRIMARY_NAV.filter((item) => item.href !== SETTINGS_HREF);
  const settings = PRIMARY_NAV.find((item) => item.href === SETTINGS_HREF);

  return (
    <>
      <aside className="offeru-sidebar relative hidden h-full w-[var(--ou-sidebar-width)] shrink-0 overflow-hidden md:flex md:flex-col">
        <div className="offeru-sidebar-brand relative z-[var(--ou-layer-sticky)] px-4 pb-3 pt-6">
          <Link href="/" className="flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1" aria-label="OfferU 首页">
            <OfferULogo subtitle="求职计划，Agent 帮你做" />
          </Link>
        </div>

        {/* ⌘K / Ctrl+K 入口 — 与命令面板联动：搜索 + 让 OfferU 办事 */}
        <div className="offeru-sidebar-search px-3 pt-1">
          <button
            type="button"
            onClick={() => workbench?.setPaletteOpen(true)}
            className="offeru-sidebar-searchbox"
          >
            <Search size={14} strokeWidth={1.75} />
            <span className="min-w-0 flex-1 truncate whitespace-nowrap text-left">搜索或问 OfferU</span>
            <kbd className="shrink-0 font-sans text-[length:var(--ou-type-xs)] text-[var(--foreground-faint)]">
              {modifierLabel(typeof navigator === "undefined" ? "" : navigator.platform || navigator.userAgent)} K
            </kbd>
          </button>
        </div>

        <motion.nav
          variants={navContainer}
          initial="hidden"
          animate="show"
          aria-label="主导航"
          className="offeru-sidebar-nav ou-pill-host relative z-[var(--ou-layer-sticky)] flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-3 py-3"
        >
          {/* 当前页的胶囊只有一颗：切换时从旧行滑到新行（Bleep）。设置在底部，同一颗胶囊滑过去。 */}
          <ActivePill />
          {main.map((item) => (
            <motion.div key={item.href} variants={navItemVariant}>
              <NavLink item={item} active={current?.href === item.href} />
            </motion.div>
          ))}
          <div className="offeru-sidebar-foot">
            <button type="button" className="offeru-sidebar-agent" aria-label="Agent 状态，打开 Agent 栏" onClick={toggleAgentDrawer}>
              <AgentMini />
            </button>
            <AgentConnectionStatus compact />
            {settings && (
              <motion.div variants={navItemVariant}>
                <NavLink item={settings} active={current?.href === settings.href} />
              </motion.div>
            )}
          </div>
        </motion.nav>
      </aside>

      <nav className="offeru-mobile-nav fixed inset-x-0 bottom-0 z-50 border-t border-[var(--border)] bg-[var(--surface)] md:hidden">
        <div className="grid grid-cols-6 gap-0">
          {PRIMARY_NAV.flatMap((item) => (item.href === SETTINGS_HREF ? ["agent" as const, item] : [item])).map((item) => {
            if (item === "agent") {
              return (
                <button key="agent" type="button" onClick={toggleAgentDrawer} aria-label="打开 Agent"
                  className="relative flex min-h-[3.75rem] flex-col items-center justify-center gap-1 border-r border-[var(--border)] px-1 py-2 text-[length:var(--ou-type-xs)] font-medium text-[var(--foreground-muted)]">
                  <Bot size={18} strokeWidth={1.75} />
                  <span className="truncate">Agent</span>
                </button>
              );
            }
            const Icon = item.icon;
            const active = current?.href === item.href;

            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={`relative flex min-h-[3.75rem] flex-col items-center justify-center gap-1 border-r border-[var(--border)] px-1 py-2 text-[length:var(--ou-type-xs)] font-medium last:border-r-0 ${
                  active ? "text-[var(--foreground)]" : "text-[var(--foreground-muted)]"
                }`}
              >
                {active && (
                  <motion.span
                    layoutId="mobile-active-indicator"
                    className="absolute top-0 h-[2px] w-8 rounded-full bg-[var(--foreground)]"
                    transition={{ type: "spring", stiffness: 480, damping: 38 }}
                  />
                )}
                <Icon size={18} strokeWidth={1.75} />
                <span className="truncate">{item.label}</span>
              </Link>
            );
          })}
        </div>
      </nav>
    </>
  );
}
