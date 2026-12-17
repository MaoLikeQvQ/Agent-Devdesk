import { homedir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

// Keep access to the installed Playwright binaries when the test forks
// replace HOME and XDG_CACHE_HOME. Each launch still gets a fresh profile.
function browserCache() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return process.env.PLAYWRIGHT_BROWSERS_PATH;
  switch (process.platform) {
    case "darwin": return join(homedir(), "Library", "Caches", "ms-playwright");
    case "win32": return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "ms-playwright");
    default: return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "ms-playwright");
  }
}

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    setupFiles: ["tests/isolation.ts"],
    env: { OPENSPEC_TELEMETRY: "0", PLAYWRIGHT_BROWSERS_PATH: browserCache() },
    maxWorkers: 4,
    testTimeout: 90_000,
    hookTimeout: 30_000,
  },
});
