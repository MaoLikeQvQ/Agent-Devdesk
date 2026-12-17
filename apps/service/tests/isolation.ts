import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// Each fork must initialize the SDK only after switching to a disposable home.
const home = realpathSync(mkdtempSync(join(tmpdir(), "devdesk-engine-")));
Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  TMPDIR: home,
  TEMP: home,
  TMP: home,
  XDG_CONFIG_HOME: join(home, ".config"),
  XDG_CACHE_HOME: join(home, ".cache"),
  XDG_DATA_HOME: join(home, ".local", "share"),
  CODEX_HOME: join(home, ".codex"),
  CLAUDE_CONFIG_DIR: join(home, ".claude"),
  PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
  AGENT_DEVDESK_DATA_DIR: join(home, ".agent-devdesk"),
});
for (const name of Object.keys(process.env)) {
  if (/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN)$/.test(name)) delete process.env[name];
}
afterAll(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));

const { initializeAgentProcessEnvironment } = await import("../src/engine/agent-environment.js");
initializeAgentProcessEnvironment();
