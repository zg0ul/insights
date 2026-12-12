import { defineConfig } from "vitest/config";

export default defineConfig({
  // Database tests share one database, so files run one at a time.
  test: { fileParallelism: false },
});
