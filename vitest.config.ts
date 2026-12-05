import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 120_000, // first run downloads the mongod binary
    coverage: {
      provider: "v8",
      include: ["src/**"],
      exclude: ["src/main.ts"],
      reporter: ["text", "json-summary"],
      thresholds: { statements: 85, branches: 75, functions: 85, lines: 85 },
    },
  },
});
