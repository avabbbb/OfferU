import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

if (typeof globalThis.ResizeObserver === "undefined") {
  class TestResizeObserver implements ResizeObserver {
    constructor(_callback: ResizeObserverCallback) {}
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = TestResizeObserver;
}

// Safe worker reuse (isolate: false): keep one warm jsdom per thread and reset DOM/storage/timers cleanly between tests.
afterEach(() => {
  if (typeof document !== "undefined") {
    cleanup();
    document.head.innerHTML = "";
    document.body.innerHTML = "";
  }
  if (typeof window !== "undefined") {
    try {
      window.getSelection?.()?.removeAllRanges();
      window.localStorage?.clear();
      window.sessionStorage?.clear();
    } catch {
      // ignore storage errors in restricted environments
    }
  }
  vi.useRealTimers();
});
