import { RotateCw } from "lucide-react";

import { NaiwaThinking } from "@/components/brand/NaiwaThinking";
import { OfferULogo } from "@/components/brand/OfferULogo";
import { Button } from "@/components/ui";
import { safeClientErrorMessage } from "@/lib/safe-error";

/** Loading placeholder for a page whose data is not here yet: warm notebook sheet with calm skeleton rows, never blank. */
export function PageLoading({ label = "正在翻开这一页…", rows = 3 }: { label?: string; rows?: number }) {
  return (
    <div className="ou-page-default py-8" role="status" aria-live="polite" data-testid="page-loading">
      <span className="sr-only">{label}</span>
      <div className="flex items-center gap-3">
        <NaiwaThinking size={36} bubble={false} />
        <div className="space-y-1.5">
          <div className="ou-skeleton h-5 w-36" aria-hidden="true" />
          <p className="text-[length:var(--ou-type-xs)] text-[var(--ou-text-tertiary)]">{label}</p>
        </div>
      </div>
      <div className="ou-sheet mt-5 space-y-3 p-5" aria-hidden="true">
        {Array.from({ length: rows }, (_, index) => (
          <div
            key={index}
            className="ou-skeleton h-4"
            style={{ width: `${Math.max(36, 88 - index * 14)}%` }}
          />
        ))}
      </div>
    </div>
  );
}

/** Data failed to load: say so on a warm hand-drawn sheet, keep the user's place, offer a retry. */
export function PageError({ title, error, onRetry }: { title: string; error: unknown; onRetry?: () => void }) {
  return (
    <div className="grid min-h-[50vh] place-items-center px-4 py-10">
      <section className="ou-sheet relative w-full max-w-md p-6" role="alert" data-testid="page-error">
        <OfferULogo compact className="mb-3" />
        <h1 className="text-[length:var(--ou-type-section)] font-semibold text-[var(--ou-text-primary)]">{title}</h1>
        <p className="mt-2 text-[length:var(--ou-type-body)] leading-relaxed text-[var(--ou-text-secondary)]">
          {safeClientErrorMessage(error, "读取失败，请稍后重试。")}
        </p>
        {onRetry && (
          <Button variant="primary" className="mt-4" onClick={onRetry}>
            <RotateCw size={14} aria-hidden="true" /> 重试
          </Button>
        )}
      </section>
    </div>
  );
}
