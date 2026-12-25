"use client";

/**
 * Iconic OfferU wordmark matching our launch film outro:
 * bold tight-tracked charcoal "OfferU" with the signature warm golden smile arc
 * hugging underneath the "U". Pure semantic CSS tokens — adapts to light & dark modes.
 */
export function OfferULogo({
  subtitle,
  compact = false,
  className = "",
}: {
  subtitle?: string;
  compact?: boolean;
  className?: string;
}) {
  return (
    <span className={`inline-flex max-w-full flex-col leading-none select-none ${className}`}>
      <span className="inline-flex items-baseline font-extrabold tracking-tight text-[var(--ou-text-primary)]">
        <span className={compact ? "text-[length:var(--ou-type-section)]" : "text-[length:var(--ou-type-doc-heading)]"}>
          Offer
        </span>
        <span
          className={`relative inline-flex flex-col items-center ${
            compact ? "text-[length:var(--ou-type-section)]" : "text-[length:var(--ou-type-doc-heading)]"
          }`}
        >
          <span>U</span>
          <svg
            aria-hidden
            viewBox="0 0 28 9"
            className={compact ? "-mt-0.5 h-[6px] w-[16px]" : "-mt-0.5 h-[7px] w-[19px]"}
            fill="none"
          >
            <path
              d="M3 2.2C7.8 7.4 20.2 7.4 25 2.2"
              stroke="var(--ou-brand-smile)"
              strokeWidth="3.6"
              strokeLinecap="round"
            />
          </svg>
        </span>
      </span>
      {subtitle && (
        <span className="mt-1 overflow-hidden text-ellipsis whitespace-nowrap pb-0.5 text-[length:var(--ou-type-xs)] font-normal leading-normal text-[var(--ou-text-tertiary)]">
          {subtitle}
        </span>
      )}
    </span>
  );
}
