import { cpus } from "node:os";
import { defineConfig } from "vitest/config";

const maxWorkers = Math.max(1, Math.min(Number(process.env.VITEST_MAX_WORKERS || 0) || 4, cpus().length));

export default defineConfig({
  test: {
    // Worker threads with isolate:false share a single OS process & module graph (~6x lower RAM, ~3x faster startup).
    pool: "threads",
    isolate: false,
    maxWorkers,
    fileParallelism: true,
  },
});
