import { afterEach, vi } from "vitest";

// Safe worker reuse (isolate: false): keep one warm jsdom per thread and reset DOM/storage cleanly between tests.
afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  try {
    window.localStorage?.clear();
    window.sessionStorage?.clear();
  } catch {
    // ignore storage errors
  }
  vi.useRealTimers();
});
