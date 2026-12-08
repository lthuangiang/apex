import { configDefaults, defineConfig } from "vitest/config";

// Unit test không gọi mạng (CODING_STANDARDS C14): transport giả + fixture theo spec Ondo.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    exclude: [...configDefaults.exclude],
    testTimeout: 5_000,
  },
});
