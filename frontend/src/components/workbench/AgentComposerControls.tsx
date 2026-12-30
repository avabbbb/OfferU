"use client";

// 输入框底栏：模型胶囊（服务 › 模型 › 思考强度 三级级联）+ 统一三档权限胶囊（只读 / 可修改 / 完全权限）。
// 级联与强度判定移植自 avabbbb/Flovart@28c79bf:components/agent/AgentModelPicker.tsx（MIT）的
// ThinkingSubmenu / supportedThinkingLevels；OfferU 里强度档位由后端
// GET /api/agent/runtime/models 按服务 / 模型给出（packages/core/src/llm-reasoning.ts），这里不写死。
// 外观沿用 OfferU 的 Menu 与 Dialog（浅色玻璃、Radix 键盘：↑↓ 移动、→/Enter 展开、←/Esc 收回）。

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronDown, Lock, PencilLine, Settings, ShieldAlert, Sparkles } from "lucide-react";
import { Button, Dialog, Menu, type MenuItem } from "@/components/ui";
import { cx } from "@/components/ui/cx";
import { agentRuntimeApi, type AgentModelService, type AgentPermissionMode } from "@/lib/api";
import { MODEL_SETTINGS_ROUTE } from "@/lib/agentRecovery";

export type ReasoningEffort = "" | "minimal" | "low" | "medium" | "high";
export type PermissionMode = AgentPermissionMode;

/** 仅兼容历史 localStorage 解析，不再作为独立 UI 控件。 */
export type ApprovalMode = "auto" | "ask";
export type SandboxMode = "workspace_write" | "read_only";

export interface ComposerOptions {
  llmConfigId: string;
  /** Model id inside the chosen service; "" = the service's configured model. */
  model: string;
  reasoningEffort: ReasoningEffort;
  permissionMode?: PermissionMode;
  /** @deprecated 仅兼容历史 localStorage 迁移 */
  approvalMode?: ApprovalMode;
  /** @deprecated 仅兼容历史 localStorage 迁移 */
  sandbox?: SandboxMode;
}

const STORAGE_KEY = "offeru.agent.composer";
const DEFAULT_OPTIONS: ComposerOptions = {
  llmConfigId: "",
  model: "",
  reasoningEffort: "",
  permissionMode: "edit",
};

export const PERMISSION_MODE_META: Record<PermissionMode, { label: string; shortHint: string; hint: string }> = {
  read_only: {
    label: "只读",
    shortHint: "只查、只给建议；任何修改数据的操作都会被拦下",
    hint: "只查、只给建议；任何修改数据的操作都会被拦下",
  },
  edit: {
    label: "可修改",
    shortHint: "常规写入直接生效并可撤销；高风险操作会先弹卡确认",
    hint: "常规写入和投递状态变更直接生效并可撤销；只有删除记录、覆盖主简历会先弹卡确认",
  },
  full: {
    label: "完全权限",
    shortHint: "除删除外直接执行，删除仍会确认",
    hint: "覆盖主简历也直接执行，删除记录仍会先弹卡确认",
  },
};

const PERMISSION_ORDER: PermissionMode[] = ["read_only", "edit", "full"];

export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "read_only" || value === "edit" || value === "full";
}

/** 归一化持久化选项，将历史 approvalMode + sandbox 安全迁移为三档权限。 */
export function normalizeComposerOptions(raw: unknown): ComposerOptions {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  let permissionMode: PermissionMode = "edit";
  if (isPermissionMode(obj.permissionMode)) {
    permissionMode = obj.permissionMode;
  } else if (obj.sandbox === "read_only") {
    permissionMode = "read_only";
  }
  const effort = obj.reasoningEffort;
  const reasoningEffort: ReasoningEffort =
    effort === "minimal" || effort === "low" || effort === "medium" || effort === "high" ? effort : "";
  return {
    llmConfigId: typeof obj.llmConfigId === "string" ? obj.llmConfigId : "",
    model: typeof obj.model === "string" ? obj.model : "",
    reasoningEffort,
    permissionMode,
  };
}

/** 统一「权限」菜单：只读 / 可修改 / 完全权限。 */
export function modeMenuItems(
  current: ComposerOptions | PermissionMode,
  onSelectMode: (mode: PermissionMode) => void,
): MenuItem[] {
  const activeMode: PermissionMode = typeof current === "string"
    ? (isPermissionMode(current) ? current : "edit")
    : (normalizeComposerOptions(current).permissionMode ?? "edit");
  return [
    { heading: "权限" },
    ...PERMISSION_ORDER.map((id): MenuItem => {
      const meta = PERMISSION_MODE_META[id];
      const Icon = id === "read_only" ? Lock : id === "full" ? ShieldAlert : PencilLine;
      return {
        label: meta.label,
        description: meta.hint,
        icon: <Icon size={16} strokeWidth={1.75} />,
        checked: id === activeMode,
        danger: id === "full",
        onSelect: () => onSelectMode(id),
      };
    }),
  ];
}

/** 每次从其他档位切换到「完全权限」时的强警告确认弹窗（不提供“不再提醒”）。 */
export function FullPermissionConfirmDialog({
  open,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
      title="开启完全权限？"
      description="当前对话切换到完全权限后，Agent 将直接执行写入操作，不再弹出确认卡；删除记录仍会先请你确认。"
      footer={
        <>
          <Button variant="secondary" onClick={onCancel}>
            取消
          </Button>
          <Button
            variant="primary"
            onClick={onConfirm}
            className="bg-[var(--ou-color-danger)] text-[var(--ou-on-action-primary)] hover:opacity-90"
          >
            继续，开启完全权限
          </Button>
        </>
      }
    >
      <div className="mt-3 space-y-2 rounded-lg border border-[var(--ou-tone-red-border)] bg-[var(--ou-tone-red-bg)] px-3 py-2.5 text-sm text-[var(--ou-tone-red-text)]">
        <p className="font-semibold">以下操作将直接执行，只能在「最近改动」里撤销：</p>
        <ul className="list-disc space-y-1 pl-5 text-xs">
          <li>覆盖主简历内容</li>
        </ul>
      </div>
    </Dialog>
  );
}

/** The composer's model / effort / mode choice, kept across reloads. */
export function useComposerOptions() {
  const [options, setOptions] = useState<ComposerOptions>(DEFAULT_OPTIONS);
  useEffect(() => {
    try {
      const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || "null");
      if (stored) setOptions(normalizeComposerOptions(stored));
    } catch {
      // 读不到就用默认值。
    }
  }, []);
  const update = (patch: Partial<ComposerOptions>) => {
    setOptions((current) => {
      const next = normalizeComposerOptions({ ...current, ...patch });
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        // 隐私模式写不进去只影响下次默认值。
      }
      return next;
    });
  };
  return [options, update] as const;
}

/** Services → models → efforts, re-read whenever the menu opens (settings may have changed). */
export function useModelCatalog(refreshKey: unknown) {
  const [services, setServices] = useState<AgentModelService[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    agentRuntimeApi
      .models()
      .then((result) => { if (!cancelled) setServices(result.services || []); })
      .catch(() => { if (!cancelled) setServices([]); });
    return () => { cancelled = true; };
  }, [refreshKey]);
  return services;
}

/** What the next run actually uses: the chosen service / model, and an effort only if that model offers it. */
export function resolveComposerChoice(services: AgentModelService[] | null, options: ComposerOptions) {
  const list = services || [];
  const service = list.find((item) => item.config_id === options.llmConfigId) || list.find((item) => item.active) || list[0];
  const modelId = (service && options.llmConfigId === service.config_id && options.model) || service?.default_model || "";
  const model = service?.models.find((item) => item.id === modelId);
  const effort = model?.efforts.find((item) => item.id === options.reasoningEffort);
  return { service, modelId, model, effort, reasoningEffort: (effort?.id || "") as ReasoningEffort };
}

/** The menu tree: service › model › effort (a model with no efforts is a leaf). */
export function modelMenuItems(
  services: AgentModelService[],
  options: ComposerOptions,
  onChange: (patch: Partial<ComposerOptions>) => void,
  toSettings: () => void,
): MenuItem[] {
  const current = resolveComposerChoice(services, options);
  if (!services.length) {
    return [{ label: "还没有模型", description: "去设置里添加一个", icon: <Settings size={16} strokeWidth={1.75} />, onSelect: toSettings }];
  }
  const pick = (configId: string, model: string, reasoningEffort: ReasoningEffort) => onChange({ llmConfigId: configId, model, reasoningEffort });
  return [
    { heading: "服务" },
    ...services.map((service): MenuItem => {
      const serviceChosen = service.config_id === current.service?.config_id;
      return {
        label: service.service_name,
        description: serviceChosen ? current.model?.name || current.modelId : service.default_model,
        checked: serviceChosen,
        testId: `agent-model-service-${service.config_id}`,
        items: [
          { heading: "模型" },
          ...service.models.map((model): MenuItem => {
            const modelChosen = serviceChosen && model.id === current.modelId;
            const description = model.name !== model.id ? model.id : undefined;
            if (!model.efforts.length) {
              return { label: model.name, description, checked: modelChosen, onSelect: () => pick(service.config_id, model.id, "") };
            }
            return {
              label: model.name,
              description: modelChosen && current.effort ? `思考 · ${current.effort.label}` : description,
              checked: modelChosen,
              testId: `agent-model-${model.id}`,
              items: [
                { heading: "思考强度" },
                { label: "默认", description: "不指定，由服务决定", checked: modelChosen && !current.effort, onSelect: () => pick(service.config_id, model.id, "") },
                ...model.efforts.map((level): MenuItem => ({
                  label: `${level.label} · ${level.hint}`,
                  checked: modelChosen && current.effort?.id === level.id,
                  onSelect: () => pick(service.config_id, model.id, level.id),
                })),
              ],
            };
          }),
        ],
      };
    }),
    "separator",
    { label: "管理模型", icon: <Settings size={16} strokeWidth={1.75} />, onSelect: toSettings },
  ];
}

export function AgentComposerControls({
  options,
  onChange,
  permissionMode: permissionModeProp,
  onPermissionModeChange,
  services,
  modelOpen,
  onModelOpenChange,
}: {
  options: ComposerOptions;
  onChange: (patch: Partial<ComposerOptions>) => void;
  permissionMode?: PermissionMode;
  onPermissionModeChange?: (mode: PermissionMode) => void | Promise<void>;
  services: AgentModelService[] | null;
  modelOpen: boolean;
  onModelOpenChange: (open: boolean) => void;
}) {
  // 模型 / 权限两个胶囊都是 components/ui 的 Menu（浅色玻璃、键盘、Esc、焦点归还交给 Radix），在输入框上方弹出。
  const router = useRouter();
  const toSettings = () => router.push(MODEL_SETTINGS_ROUTE);
  const current = resolveComposerChoice(services, options);
  const activeMode: PermissionMode = permissionModeProp ?? normalizeComposerOptions(options).permissionMode ?? "edit";
  const [confirmFullOpen, setConfirmFullOpen] = useState(false);
  // 权限菜单的说明很长：限制在 Agent 面板里，不再向左伸出面板（原来约 190px）。
  const [menuBoundary, setMenuBoundary] = useState<Element | null>(null);
  const trackMenuBoundary = useCallback((element: HTMLDivElement | null) => {
    if (element) setMenuBoundary(element.closest(".offeru-agent-panel"));
  }, []);

  const commitPermissionMode = (nextMode: PermissionMode) => {
    if (onPermissionModeChange) {
      void onPermissionModeChange(nextMode);
    } else {
      onChange({ permissionMode: nextMode });
    }
  };

  const handleSelectMode = (nextMode: PermissionMode) => {
    if (nextMode === activeMode) return;
    if (nextMode === "full") {
      setConfirmFullOpen(true);
      return;
    }
    commitPermissionMode(nextMode);
  };

  const meta = PERMISSION_MODE_META[activeMode];
  const ModeIcon = activeMode === "read_only" ? Lock : activeMode === "full" ? ShieldAlert : PencilLine;
  const isFull = activeMode === "full";
  const modeItems = modeMenuItems(activeMode, handleSelectMode);

  return (
    <div className="agent-composer-tools" ref={trackMenuBoundary}>
      <Menu
        label="服务、模型和思考强度"
        side="top"
        align="start"
        open={modelOpen}
        onOpenChange={onModelOpenChange}
        items={modelMenuItems(services || [], options, onChange, toSettings)}
        trigger={
          <button type="button" className="agent-composer-tool" title="服务、模型和思考强度" data-testid="agent-model-trigger">
            <Sparkles size={15} strokeWidth={1.75} />
            <span className="truncate">{current.model?.name || current.modelId || "模型"}</span>
            {current.effort && <span className="agent-composer-tool-sub">{current.effort.label}</span>}
            <ChevronDown size={12} strokeWidth={2} />
          </button>
        }
      />
      <Menu
        label="权限"
        side="top"
        align="start"
        collisionBoundary={menuBoundary}
        fitBoundary
        items={modeItems}
        trigger={
          <button
            type="button"
            className={cx(
              "agent-composer-tool",
              isFull && "border-[var(--ou-tone-red-border)] bg-[var(--ou-tone-red-bg)] text-[var(--ou-tone-red-text)]",
            )}
            title={meta.hint}
            data-testid="agent-mode-trigger"
            data-permission-mode={activeMode}
          >
            <ModeIcon size={15} strokeWidth={1.75} />
            <span>{meta.label}</span>
            <ChevronDown size={12} strokeWidth={2} />
          </button>
        }
      />
      <FullPermissionConfirmDialog
        open={confirmFullOpen}
        onCancel={() => setConfirmFullOpen(false)}
        onConfirm={() => {
          setConfirmFullOpen(false);
          commitPermissionMode("full");
        }}
      />
    </div>
  );
}
