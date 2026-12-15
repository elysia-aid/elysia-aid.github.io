import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { playwright } from "@vitest/browser-playwright";

export default defineConfig({
  resolve: {
    // 정확히 같은 이름만 바꾼다(앞부분 일치로 "@elysia-aid/shared/enclave"가 index.ts/enclave로 바뀌지 않게)
    alias: [
      { find: /^@elysia-aid\/shared\/enclave$/, replacement: fileURLToPath(new URL("../shared/src/enclave/index.ts", import.meta.url)) },
      { find: /^@elysia-aid\/shared\/enclave-allowlist\.json$/, replacement: fileURLToPath(new URL("../shared/enclave-allowlist.json", import.meta.url)) },
      { find: /^@elysia-aid\/shared$/, replacement: fileURLToPath(new URL("../shared/src/index.ts", import.meta.url)) },
    ],
  },
  define: {
    __BUILD_COMMIT__: JSON.stringify("test"),
    __SERVER_ORIGIN__: JSON.stringify(""),
    __PACIFICA_TESTNET__: JSON.stringify(true),
    __REHEARSAL__: "null",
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
