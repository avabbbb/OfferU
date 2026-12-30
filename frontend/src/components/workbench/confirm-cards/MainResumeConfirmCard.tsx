"use client";

// 覆盖原版主简历的确认卡：红/绿 Diff + 推荐「改为另存定制副本」。
// 原版母简历永远不是默认选项；覆盖必须由用户显式点次级按钮。

import { Shield } from "lucide-react";

import { Button } from "@/components/ui";
import type { ApprovalCardItem } from "@/lib/agentAsk";
import { ConfirmCardPrimaryButton, ConfirmCardStatusLine, NotebookConfirmCard } from "./NotebookConfirmCard";

export function MainResumeConfirmCard({
  item,
  busy = false,
  submitting = false,
  error = "",
  onChooseCopy,
  onChooseOverwrite,
}: {
  item: ApprovalCardItem;
  busy?: boolean;
  submitting?: boolean;
  error?: string;
  onChooseCopy: () => void;
  onChooseOverwrite: () => void;
}) {
  const changeCount = item.preview_lines.filter((line) => line.startsWith("-")).length;
  return (
    <NotebookConfirmCard
      icon={Shield}
      title="修改主简历"
      isPrimaryActive
      data-testid="main-resume-card"
      footer={(
        <div className="flex flex-wrap items-center justify-end gap-2">
          <ConfirmCardPrimaryButton disabled={busy || submitting} onClick={onChooseCopy} data-testid="main-resume-copy">
            {submitting ? "正在保存…" : "改为另存定制副本"}
          </ConfirmCardPrimaryButton>
          <Button variant="secondary" size="sm" disabled={busy || submitting} onClick={onChooseOverwrite} data-testid="main-resume-overwrite">
            确认覆盖原版
          </Button>
        </div>
      )}
      statusLine={(
        <ConfirmCardStatusLine state={error ? "error" : "done"} testId="main-resume-status">
          {error || "推荐另存副本：原版主简历不会被改动，之后可随时对比或撤销。"}
        </ConfirmCardStatusLine>
      )}
    >
      <p className="ou-confirm-main-resume-title">{item.action_label.replace(/^修改主简历：/, "")}</p>
      {item.reason && <p className="ou-confirm-main-resume-reason">{item.reason}</p>}
      <p className="ou-confirm-main-resume-count">{changeCount ? `共 ${changeCount} 处字段变更` : "暂无字段变更"}</p>
      <ul className="ou-confirm-main-resume-diff" aria-label="主简历变更对比">
        {item.preview_lines.map((line, index) => {
          const kind = line.startsWith("-") ? "remove" : line.startsWith("+") ? "add" : "plain";
          return <li key={`${index}-${line.slice(0, 20)}`} data-kind={kind}>{line}</li>;
        })}
      </ul>
    </NotebookConfirmCard>
  );
}
