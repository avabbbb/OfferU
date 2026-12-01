import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    pool: "threads",
    isolate: process.env.OFFERU_VITEST_ISOLATE === "1",
    maxWorkers: Number(process.env.VITEST_MAX_WORKERS) || undefined,
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.test.ts"],
  },
});
