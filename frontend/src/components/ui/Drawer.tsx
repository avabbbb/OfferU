import * as RadixDialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { cx } from "./cx";

// 右侧抽屉：L4 + 遮罩，从右边滑进。窄屏放原本在右栏的内容（如今天页的 Agent 状态）。Esc / 点遮罩关闭，焦点锁定由 Radix 负责。
export function Drawer({ open, onOpenChange, title, children, className }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="ou-scrim" />
        <RadixDialog.Content className={cx("ou-drawer", className)} aria-describedby={undefined}>
          <div className="ou-drawer-head">
            <RadixDialog.Title className="ou-dialog-title">{title}</RadixDialog.Title>
            <RadixDialog.Close className="ou-icon-button ou-drawer-close" aria-label="收起"><X size={16} aria-hidden /></RadixDialog.Close>
          </div>
          {children}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
