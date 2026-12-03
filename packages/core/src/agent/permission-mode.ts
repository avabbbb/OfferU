// 三档对话权限的纯类型与校验，无任何 import：run-state 与 sandbox 都要用它，
// 放在叶子模块避免 run-state → sandbox → mail/tool → tools/deps → run-state 的循环。

/** 三档对话权限：只读 / 可修改（默认） / 完全权限。 */
export type PermissionMode = "read_only" | "edit" | "full";
export const PERMISSION_MODES: readonly PermissionMode[] = ["read_only", "edit", "full"];
export const DEFAULT_PERMISSION_MODE: PermissionMode = "edit";

export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "read_only" || value === "edit" || value === "full";
}
