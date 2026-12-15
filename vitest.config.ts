import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["engine/test/**/*.test.ts"],
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
})
