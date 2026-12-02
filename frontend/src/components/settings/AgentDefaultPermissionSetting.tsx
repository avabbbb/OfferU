"use client";

import { useState } from "react";
import { Lock, PencilLine, ShieldAlert } from "lucide-react";

import { Button, Dialog, Select, type SelectOption } from "@/components/ui";
import { SettingsItem } from "@/components/settings/SettingsLayout";
import type { AgentPermissionMode } from "@/lib/api";
import { safeClientErrorMessage } from "@/lib/safe-error";

const PERMISSION_OPTIONS: SelectOption[] = [
  {
    value: "read_only",
    label: "只读",
    description: "只查、只给建议，拦截所有修改操作",
    icon: <Lock size={15} aria-hidden />,
  },
  {
    value: "edit",
    label: "可修改",
    description: "常规写入直接生效并可撤销，高风险操作弹确认卡",
    icon: <PencilLine size={15} aria-hidden />,
  },
  {
    value: "full",
    label: "完全权限",
    description: "全部操作直接执行，删除、改状态与覆盖主简历不再确认",
    icon: <ShieldAlert size={15} aria-hidden />,
  },
];

function normalizePermissionMode(value: unknown): AgentPermissionMode {
  return value === "read_only" || value === "edit" || value === "full" ? value : "edit";
}

export function AgentDefaultPermissionSetting({
  value,
  onSave,
}: {
  value?: AgentPermissionMode;
  onSave: (next: AgentPermissionMode) => Promise<void>;
}) {
  const currentValue = normalizePermissionMode(value);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [confirmFullOpen, setConfirmFullOpen] = useState(false);
  const [agreed, setAgreed] = useState(false);

  const persistMode = async (next: AgentPermissionMode): Promise<boolean> => {
    setSaving(true);
    setStatus("");
    setError("");
    try {
      await onSave(next);
      setStatus("已保存，仅对新建对话生效");
      return true;
    } catch (cause) {
      setError(safeClientErrorMessage(cause, "保存失败，请稍后重试"));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const closeConfirmDialog = () => {
    if (saving) return;
    setConfirmFullOpen(false);
    setAgreed(false);
    setError("");
  };

  const handleSelectChange = (nextRaw: string) => {
    const next = normalizePermissionMode(nextRaw);
    if (next === currentValue || saving) return;
    if (next === "full") {
      setAgreed(false);
      setStatus("");
      setError("");
      setConfirmFullOpen(true);
      return;
    }
    void persistMode(next);
  };

  const handleConfirmFull = async () => {
    if (!agreed || saving) return;
    const saved = await persistMode("full");
    if (saved) {
      setConfirmFullOpen(false);
      setAgreed(false);
    }
  };

  return (
    <div data-testid="agent-default-permission-setting">
      <SettingsItem
        label="内置 Agent 默认权限"
        htmlFor="agent-default-permission"
        description="仅对新建对话生效，不影响已有历史对话"
      >
        <Select
          id="agent-default-permission"
          aria-label="内置 Agent 默认权限"
          value={currentValue}
          onValueChange={handleSelectChange}
          options={PERMISSION_OPTIONS}
          disabled={saving}
        />
      </SettingsItem>
      {!confirmFullOpen && error && (
        <p role="alert" className="ou-settings-error px-4 pb-3">
          {error}
        </p>
      )}
      {status && (
        <p role="status" className="ou-settings-status px-4 pb-3">
          {status}
        </p>
      )}

      <Dialog
        open={confirmFullOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) closeConfirmDialog();
        }}
        title="确认将默认权限设为完全权限？"
        description="开启后，所有新建对话默认跳过确认卡；仅对新建对话生效，不影响已有历史对话。"
        footer={
          <>
            <Button variant="secondary" disabled={saving} onClick={closeConfirmDialog}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={!agreed || saving}
              onClick={() => void handleConfirmFull()}
              className="bg-[var(--ou-color-danger)] text-[var(--ou-on-action-primary)] hover:opacity-90"
            >
              {saving ? "保存中…" : "确认设为完全权限"}
            </Button>
          </>
        }
      >
        <div className="mt-3 space-y-2 rounded-lg border border-[var(--ou-tone-red-border)] bg-[var(--ou-tone-red-bg)] px-3 py-2.5 text-sm text-[var(--ou-tone-red-text)]">
          <p className="font-semibold">以下高风险操作将直接执行且不可撤回：</p>
          <ul className="list-disc space-y-1 pl-5 text-xs">
            <li>删除任何记录（档案、记忆、岗位、事项、文档）</li>
            <li>修改岗位投递状态</li>
            <li>覆盖主简历内容</li>
          </ul>
        </div>
        <label className="mt-3 flex cursor-pointer items-start gap-2.5 text-sm text-[var(--ou-text-primary)]">
          <input
            type="checkbox"
            className="mt-1 accent-[var(--ou-action-primary)]"
            checked={agreed}
            disabled={saving}
            onChange={(event) => setAgreed(event.target.checked)}
          />
          <span>我已了解上述高风险操作将直接执行且不再确认，确认将新建对话默认权限设为完全权限。</span>
        </label>
        {confirmFullOpen && error && (
          <p role="alert" className="ou-settings-error mt-2">
            {error}
          </p>
        )}
      </Dialog>
    </div>
  );
}
