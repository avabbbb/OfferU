// 沙箱模式：一个 Run 能不能改数据。
//
// - workspace_write（默认）：工具照常执行（写入直接生效、可撤销）。
// - read_only：只放行读类工具；写类工具不执行，直接给模型回一个结构化错误
//   {ok:false, error:{code:"read_only", …}}，让它改用只读的方式回答或告诉用户切到可写。
//
// 用白名单（只列读类工具）而不是黑名单：新加的工具默认算写，只读模式下不会漏放。

import { failureResult, type AgentTool } from "./tools";
import type { ToolFailure } from "../tools/preflight";
import { MAIL_READ_ACTIONS } from "../mail/tool";
import {
  DEFAULT_PERMISSION_MODE,
  isPermissionMode,
  PERMISSION_MODES,
  type PermissionMode,
} from "./permission-mode";

export type SandboxMode = "read_only" | "workspace_write";
export const SANDBOX_MODES: readonly SandboxMode[] = ["read_only", "workspace_write"];
export const DEFAULT_SANDBOX: SandboxMode = "workspace_write";

// 三档权限的定义放在 permission-mode.ts（叶子模块），这里只为既有导入方 re-export。
export { DEFAULT_PERMISSION_MODE, isPermissionMode, PERMISSION_MODES, type PermissionMode } from "./permission-mode";

/** 只读模式下放行的工具：只读数据、查网页、读方法，不改任何东西。 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "overview", "search", "list", "get", "changes",
  "read_file", "find_files",
  "web_search", "fetch_page",
  "reconcile_memory", "export_data",
  "triage_jobs", "discover_opportunities", "prepare_interview", "career_vault",
  "job_acquisition_status",
  "tool_manual", "skill_read",
  "request_user_input",
]);

/** 带 action 的工具：只读模式只放行这些 action（mail 的 list / read，career_goal 的 get，dynamic_panel 的 list，career_specialty 的 list / export）。 */
export const READ_ONLY_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  mail: MAIL_READ_ACTIONS,
  career_goal: new Set(["get"]),
  dynamic_panel: new Set(["list"]),
  career_specialty: new Set(["list", "export"]),
  career_schedule: new Set(["list"]),
  user_skills: new Set(["list", "get", "export", "examples", "preview"]),
};

export function isSandboxMode(value: unknown): value is SandboxMode {
  return value === "read_only" || value === "workspace_write";
}

/** 这次调用在只读模式下能不能做。 */
export function isReadOnlyCall(name: string, args: Record<string, unknown> = {}): boolean {
  return READ_ONLY_TOOLS.has(name) || Boolean(READ_ONLY_ACTIONS[name]?.has(String(args.action)));
}

/** 在只读模式下是否应向模型暴露此工具（纯写工具隐藏，保留只读工具、混合工具及只读子代理）。 */
export function isModelVisibleInReadOnly(name: string): boolean {
  return READ_ONLY_TOOLS.has(name) || Object.prototype.hasOwnProperty.call(READ_ONLY_ACTIONS, name) || name === "delegate_research";
}

export function readOnlyFailure(name: string): ToolFailure {
  return {
    ok: false,
    error: {
      code: "read_only",
      message: `只读模式：不能执行 ${name}（会改动数据）`,
      retryable: false,
      suggestedAction: "不要换别的写入工具绕过。用读类工具给出结果或草拟内容放在回复里，并告诉用户：要真正写入，请在输入框把权限切到「可修改」再说一次。",
    },
  };
}

/** 显式给的模式优先，其次是这个 Run 之前记下的（续跑、回答 Ask 时沿用），都没有就默认可写。 */
export function resolveSandbox(explicit: unknown, stored: unknown): SandboxMode {
  if (isSandboxMode(explicit)) return explicit;
  if (isSandboxMode(stored)) return stored;
  return DEFAULT_SANDBOX;
}

/** 显式给的权限档位优先，其次是已记录档位，都没有就默认 edit（可修改）。 */
export function resolvePermissionMode(explicit: unknown, stored: unknown): PermissionMode {
  if (isPermissionMode(explicit)) return explicit;
  if (isPermissionMode(stored)) return stored;
  return DEFAULT_PERMISSION_MODE;
}

/**
 * 综合 Run 初始化/续跑状态与旧 sandbox 字段定档。
 * 续跑（中断恢复、回答 Ask / 确认卡后继续）以对话当前档位为准：用户在等待期间切了档，
 * 降级立刻拦写入，升级让后续调用按新档走；对话没记过档位（老对话）才退回 Run 记下的档位。
 */
export function resolveRunPermissionMode(input: {
  explicitMode?: unknown;
  storedMode?: unknown;
  explicitSandbox?: unknown;
  storedSandbox?: unknown;
  conversationMode?: unknown;
  isResume?: boolean;
}): PermissionMode {
  if (input.isResume) {
    if (isPermissionMode(input.conversationMode)) return input.conversationMode;
    if (isPermissionMode(input.storedMode)) return input.storedMode;
    return input.storedSandbox === "read_only" ? "read_only" : DEFAULT_PERMISSION_MODE;
  }
  if (isPermissionMode(input.explicitMode)) return input.explicitMode;
  if (input.explicitSandbox === "read_only") return "read_only";
  if (isPermissionMode(input.storedMode)) return input.storedMode;
  if (input.storedSandbox === "read_only") return "read_only";
  return DEFAULT_PERMISSION_MODE;
}

export function sandboxFromPermissionMode(mode: PermissionMode): SandboxMode {
  return mode === "read_only" ? "read_only" : "workspace_write";
}

/** 只读模式：写类工具换成直接回 read_only 错误的版本（描述里也标出来，模型少走弯路）。 */
export function applySandbox(tools: AgentTool[], mode: SandboxMode): AgentTool[] {
  if (mode !== "read_only") return tools;
  return tools.map((tool) => {
    if (READ_ONLY_TOOLS.has(tool.name)) return tool;
    const actions = READ_ONLY_ACTIONS[tool.name];
    if (actions) {
      return {
        ...tool,
        description: `【只读模式下只能 ${[...actions].join(" / ")}】${tool.description}`,
        async execute(args, context) {
          return isReadOnlyCall(tool.name, args) ? tool.execute(args, context) : failureResult(readOnlyFailure(`${tool.name}(action=${String(args.action)})`));
        },
      };
    }
    return {
      ...tool,
      hiddenFromModel: true,
      description: `【只读模式下不可用】${tool.description}`,
      async execute() {
        return failureResult(readOnlyFailure(tool.name));
      },
    };
  });
}

/** 三档权限统一入口：edit / full 共用可写沙箱，read_only 复用双层只读防线。 */
export function applyPermissionMode(tools: AgentTool[], mode: PermissionMode): AgentTool[] {
  return applySandbox(tools, sandboxFromPermissionMode(mode));
}
