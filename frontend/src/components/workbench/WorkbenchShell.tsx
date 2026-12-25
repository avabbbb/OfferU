"use client";

// =============================================
// 工作台外壳 (ADR 0031)
// 左:五阶段导航;中:阶段页面;右:上下文栏(详情/OfferU)。
// 简历深度编辑与面试房间自动进入专注模式,只保留最小控制条。
// =============================================

import { lazy, Suspense, useEffect, useMemo, useRef, useState, type UIEvent } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { AnimatePresence, motion } from "framer-motion";
import { ArrowLeft, Bot } from "lucide-react";
import { AGENT_COMPOSE_EVENT, AGENT_TOGGLE_EVENT, toggleAgentDrawer } from "@/lib/agentCompose";
import { Sidebar } from "@/components/layout/Sidebar";
import { SectionTabs } from "@/components/layout/SectionTabs";
import { WorkbenchProvider, useWorkbench } from "@/lib/workbench";
import { AgentConnectionProvider } from "@/lib/agentConnection";
import { AgentConnectionDialog, AgentConnectionStatus } from "./AgentConnectionPanel";
import { DemoModeBar } from "./DemoModeBar";
import { ExtensionInstallPrompt } from "@/components/settings/ExtensionInstallPrompt";
import { AgentActionsInbox } from "./AgentActionsInbox";
import { resolveApiBase } from "@/lib/apiBase";

// 主区滚动条只在滚动时出现（停下 0.9 秒后隐去）：常驻时它贴在右侧 Agent 卡片边上，离内容很远，像一条多余的竖线。
const scrollIdle = new WeakMap<HTMLElement, number>();
function revealScrollbar(event: UIEvent<HTMLElement>) {
  const el = event.currentTarget;
  el.dataset.scrolling = "";
  window.clearTimeout(scrollIdle.get(el));
  scrollIdle.set(el, window.setTimeout(() => { delete el.dataset.scrolling; }, 900));
}

// 手机上左下角浮着的「使用我的 Agent」胶囊会盖住正文（2026-12-22 实测 375 宽：盖住岗位详情的关键词标签）。
// 往下滚就收起，往上滚、回到顶部或滚到底时再出现；底部留白（pb 9rem）照旧，滚到底时不挡最后一屏。
export function capsuleVisibleAfterScroll(prev: { top: number; visible: boolean }, el: { scrollTop: number; scrollHeight: number; clientHeight: number }): boolean {
  const top = el.scrollTop;
  if (top < 24) return true;
  if (el.scrollHeight - el.clientHeight - top < 8) return true;
  const delta = top - prev.top;
  if (delta > 4) return false;
  if (delta < -4) return true;
  return prev.visible;
}

const API_BASE = resolveApiBase();

const ContextRail = lazy(() =>
  import("./ContextRail").then((module) => ({ default: module.ContextRail })),
);
const CommandPalette = lazy(() =>
  import("./CommandPalette").then((module) => ({ default: module.CommandPalette })),
);
const AgentPanel = lazy(() =>
  import("./AgentPanel").then((module) => ({ default: module.AgentPanel })),
);

interface FocusRule {
  pattern: RegExp;
  /** 返回入口(专注模式最小控制条) */
  backHref: string;
  backLabel: string;
  /** 完全裸渲染(打印页):连最小控制条也不要 */
  bare?: boolean;
  /** 页面自带顶栏(简历编辑器):不渲染控制条,只保留 Agent 抽屉 */
  ownChrome?: boolean;
}

const FOCUS_RULES: FocusRule[] = [
  { pattern: /^\/interview\/ai(\/|$)/, backHref: "/interview", backLabel: "返回面试" },
  { pattern: /^\/interview\/pose(\/|$)/, backHref: "/interview", backLabel: "返回面试" },
];

function FocusTopBar({ rule, agentOpen }: { rule: FocusRule; agentOpen: boolean }) {
  return (
    <div className="offeru-focus-topbar sticky top-0 z-40 flex items-center justify-between border-b border-[var(--border)] bg-[var(--background)]/95 px-4 py-2 backdrop-blur">
      <Link
        href={rule.backHref}
        className="flex items-center gap-1.5 rounded-md px-2 py-1 text-[13px] font-medium text-[var(--foreground-soft)] transition-colors duration-[var(--dur-quick)] hover:bg-[var(--surface-muted)] hover:text-[var(--foreground)]"
      >
        <ArrowLeft size={14} strokeWidth={1.75} />
        {rule.backLabel}
      </Link>
      <AgentConnectionStatus compact />
      <button
        type="button"
        onClick={toggleAgentDrawer}
        aria-pressed={agentOpen}
        className={`flex items-center gap-1.5 rounded-md px-2 py-1 text-[13px] font-medium transition-colors duration-[var(--dur-quick)] ${
          agentOpen
            ? "bg-[var(--surface-muted)] text-[var(--foreground)]"
            : "text-[var(--foreground-soft)] hover:bg-[var(--surface-muted)] hover:text-[var(--foreground)]"
        }`}
      >
        <Bot size={14} strokeWidth={1.75} />
        OfferU
      </button>
    </div>
  );
}

/** 专注模式下按需召回主 Agent — 浮层形式,默认收起,关闭后完全退出。 */
function useFocusAgentOpen() {
  const [agentOpen, setAgentOpen] = useState(false);
  // 页面把意图交给 Agent 时自动打开面板，消息在面板挂载后从邮箱取走。
  useEffect(() => {
    const open = () => setAgentOpen(true);
    const toggle = () => setAgentOpen((value) => !value);
    window.addEventListener(AGENT_COMPOSE_EVENT, open);
    window.addEventListener(AGENT_TOGGLE_EVENT, toggle);
    return () => {
      window.removeEventListener(AGENT_COMPOSE_EVENT, open);
      window.removeEventListener(AGENT_TOGGLE_EVENT, toggle);
    };
  }, []);
  return agentOpen;
}

function FocusAgentDrawer({ open, belowBar = false }: { open: boolean; belowBar?: boolean }) {
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0, x: 24 }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: 24 }}
          transition={{ type: "spring", stiffness: 400, damping: 34 }}
          className="offeru-focus-agent ou-glass fixed overflow-hidden"
          data-below-bar={belowBar || undefined}
        >
          <Suspense fallback={null}>
            <AgentPanel onClose={toggleAgentDrawer} />
          </Suspense>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/**
 * 右下角：Agent 的待确认操作和最近可撤销的改动。
 */
function ReviewDock() {
  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-[60] max-w-[calc(100vw-2rem)]">
      <div className="pointer-events-auto flex flex-col items-end gap-2">
        <AgentActionsInbox />
      </div>
    </div>
  );
}

function WorkbenchFrame({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { clearSelection, selection } = useWorkbench();

  const agentOpen = useFocusAgentOpen();
  const [capsuleVisible, setCapsuleVisible] = useState(true);
  const lastScroll = useRef({ top: 0, visible: true });
  useEffect(() => { lastScroll.current = { top: 0, visible: true }; setCapsuleVisible(true); }, [pathname]);
  const onMainScroll = (event: UIEvent<HTMLElement>) => {
    revealScrollbar(event);
    const el = event.currentTarget;
    const visible = capsuleVisibleAfterScroll(lastScroll.current, el);
    lastScroll.current = { top: el.scrollTop, visible };
    setCapsuleVisible((current) => (current === visible ? current : visible));
  };
  const focusRule = useMemo(
    () => FOCUS_RULES.find((rule) => rule.pattern.test(pathname)) ?? null,
    [pathname]
  );

  // 切换页面时清掉上一页的选中对象,避免检查器显示陈旧内容
  useEffect(() => {
    clearSelection();
  }, [pathname, clearSelection]);

  // Context writes are owned by AgentConnectionProvider (agentConnection.tsx).
  // Selection changes flow through `useWorkbench().selection` into that single
  // serialized writer — this component never writes directly.

  if (focusRule?.bare) {
    return <>{children}</>;
  }

  if (focusRule?.ownChrome) {
    return (
      <>
        <div className="offeru-focus-shell offeru-viewport-shell flex w-full flex-col overflow-hidden">{children}</div>
        <FocusAgentDrawer open={agentOpen} />
        <ReviewDock />
      </>
    );
  }

  if (focusRule) {
    return (
      <>
        <div className="offeru-focus-shell offeru-viewport-shell flex w-full flex-col overflow-hidden">
          <FocusTopBar rule={focusRule} agentOpen={agentOpen} />
          <main onScroll={revealScrollbar} className="workbench-main relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-4 py-4 md:px-6">
            <DemoModeBar />
            <ExtensionInstallPrompt />
            {children}
          </main>
        </div>
        <FocusAgentDrawer open={agentOpen} belowBar />
        <ReviewDock />
      </>
    );
  }

  return (
    <>
      <div className="offeru-workbench-shell offeru-viewport-shell relative flex w-full overflow-hidden">
        <Sidebar />
        <main onScroll={onMainScroll} className="workbench-main relative h-full min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-4 py-5 pb-[calc(9rem+env(safe-area-inset-bottom,0px))] md:px-6 md:py-6 md:pb-8">
          <div className="mx-auto max-w-[1600px]">
            <DemoModeBar />
            <ExtensionInstallPrompt />
            <SectionTabs />
            <div key={pathname} className="ou-page-enter">{children}</div>
          </div>
        </main>
        {pathname !== "/settings" && pathname !== "/" && <div data-testid="mobile-agent-capsule" data-hidden={capsuleVisible ? undefined : ""} className="offeru-mobile-capsule fixed bottom-[calc(72px+env(safe-area-inset-bottom,0px))] left-4 z-[var(--ou-layer-sticky)] max-w-[calc(100vw-2rem)] md:hidden">
          <AgentConnectionStatus compact />
        </div>}
        <Suspense fallback={null}>
          <ContextRail />
          <CommandPalette />
        </Suspense>
      </div>
      <ReviewDock />
    </>
  );
}

export function WorkbenchShell({ children }: { children: React.ReactNode }) {
  return (
    <WorkbenchProvider>
      <AgentConnectionProvider>
        <WorkbenchFrame>
          {children}
        </WorkbenchFrame>
        <AgentConnectionDialog />
      </AgentConnectionProvider>
    </WorkbenchProvider>
  );
}
