"use client";

// =============================================
// 一级导航：今天 / 岗位 / 投递 / 简历 / 面试 / 设置（定义见 navModel.ts）。
// 子页面以二级标签出现在页面顶部。
// =============================================

import Link from "next/link";
import { usePathname } from "next/navigation";
import { motion } from "framer-motion";
import { Search } from "lucide-react";
import { useWorkbenchOptional } from "@/lib/workbench";
import { modifierLabel } from "@/lib/commandPalette";
import { AgentConnectionStatus } from "@/components/workbench/AgentConnectionPanel";
import { ActivePill } from "@/components/ui";
import { PRIMARY_NAV, activePrimary, type PrimaryNavItem } from "./navModel";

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
      <span className="ou-tile" aria-hidden><Icon size={15} strokeWidth={1.75} /></span>
      <span className={`truncate text-[length:var(--ou-type-body)] ${active ? "font-semibold" : "font-medium"}`}>{item.label}</span>
    </Link>
  );
}

export function Sidebar() {
  const pathname = usePathname() || "/";
  const current = activePrimary(pathname);
  const workbench = useWorkbenchOptional();

  return (
    <>
      <aside className="offeru-sidebar relative hidden h-full w-[var(--ou-sidebar-width)] shrink-0 overflow-hidden md:flex md:flex-col">
        <div className="offeru-sidebar-brand relative z-[var(--ou-layer-sticky)] px-4 pb-2 pt-5">
          <Link href="/" className="flex items-center gap-2.5 rounded-md px-1.5 py-1">
            <img className="offeru-sidebar-mark" src="/mascot/naiwa-thinking.webp" alt="" width={34} height={34} />
            <div className="min-w-0 flex flex-col">
              <p className="text-[length:var(--ou-type-section)] font-bold leading-tight tracking-tight text-[var(--ou-text-primary)]">OfferU</p>
              <span className="truncate text-[length:var(--ou-type-xs)] text-[var(--ou-text-tertiary)]">和奶蛙一起做求职计划</span>
            </div>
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
          className="offeru-sidebar-nav ou-pill-host relative z-[var(--ou-layer-sticky)] flex flex-1 flex-col gap-0.5 overflow-y-auto px-3 py-3"
        >
          {/* 当前页的白胶囊只有一颗：切换时从旧行滑到新行（Bleep）。 */}
          <ActivePill />
          {PRIMARY_NAV.map((item) => (
            <motion.div key={item.href} variants={navItemVariant}>
              <NavLink item={item} active={current?.href === item.href} />
            </motion.div>
          ))}
        </motion.nav>
        <div className="flex items-center gap-2 p-3">
          <div className="min-w-0 flex-1">
            <AgentConnectionStatus />
          </div>
        </div>
      </aside>

      <nav className="offeru-mobile-nav fixed inset-x-0 bottom-0 z-50 border-t border-[var(--border)] bg-[var(--surface)] md:hidden">
        <div className="grid grid-cols-6 gap-0">
          {PRIMARY_NAV.map((item) => {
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
