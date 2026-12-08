import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { playwright } from "@vitest/browser-playwright";

export default defineConfig({
  resolve: {
    alias: { "@elysia-aid/shared": fileURLToPath(new URL("../shared/src/index.ts", import.meta.url)) },
  },
  define: {
    __BUILD_COMMIT__: JSON.stringify("test"),
    __SERVER_ORIGIN__: JSON.stringify(""),
    __PACIFICA_TESTNET__: JSON.stringify(true),
  },
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup-lang.ts"],
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: "chromium" }],
    },
  },
});
