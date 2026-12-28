import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { initializeAgentProcessEnvironment } from "../src/engine/agent-environment.js";
import { desktopToolPath } from "../src/engine/desktop-tool-path.js";
import { PtyBackend } from "../src/terminal/backend.js";
import { verificationPath } from "../src/workflow/verification-preflight.js";
import { childEnvironment } from "../src/workspace/command-environment.js";
import { run } from "../src/workspace/commands.js";
import { checkProject } from "../src/workspace/session-policy.js";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "tool discovery "));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = (suffix: string, tool: string) => {
    const dir = join(home, suffix);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, tool), '#!/bin/sh\nprintf "found-%s\\n" "$1"\n', { mode: 0o700 });
    return dir;
  };
  return { home, bin };
}

const mac = { skip: process.platform !== "darwin" };

test("Finder discovers existing user tools, keeps host precedence and does not source profiles", mac, t => {
  const { home, bin } = fixture(t);
  const host = bin("preferred", "cargo");
  const cargo = bin(".cargo/bin", "cargo");
  const local = bin(".local/bin", "custom-cli");
  const go = bin("go/bin", "gopls");
  const python = bin("Library/Python/3.12/bin", "pip");
  const node = bin(".nvm/versions/node/v24.5.0/bin", "node");
  const injected = bin("untrusted", "cargo");
  writeFileSync(join(home, ".zprofile"), 'touch "$HOME/sourced"\n');
  const paths = desktopToolPath([host, ".", "", host, "/usr/bin", "/bin"], home,
    { CARGO_HOME: "relative", GOBIN: injected + ":.", PNPM_HOME: "node_modules/.bin" });
  assert.equal(paths[0], host);
  assert.equal(paths.length, new Set(paths).size);
  for (const dir of [cargo, local, go, python, node]) assert.ok(paths.includes(dir), dir);
  for (const dir of ["", ".", injected, "node_modules/.bin", join(home, ".bun/bin")]) assert.ok(!paths.includes(dir));
  assert.ok(!existsSync(join(home, "sourced")));
});

test("managed PTY, full-access shell, worker and verification share the discovered toolchain", mac, async t => {
  const { home, bin } = fixture(t);
  // Keep Node's native environment object so os.homedir() sees the same test HOME as zsh.
  const original = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
  });
  Object.assign(process.env, { HOME: home, PATH: "/usr/bin:.:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8",
    AGENT_DEVDESK_MANAGED: "1", PI_CODING_AGENT_DIR: join(home, "pi"),
    CARGO_HOME: join(home, "custom rust"), RUSTUP_HOME: join(home, "rustup"), OPENAI_API_KEY: "fixture" });
  bin("Library/pnpm", "pnpm");
  const dir = bin("custom rust/bin", "cargo");
  const fallback = bin(".cargo/bin", "cargo");
  writeFileSync(join(home, ".zshrc"), 'touch "$HOME/sourced"\n');
  initializeAgentProcessEnvironment();
  const path = process.env.PATH!;
  assert.ok(path.split(delimiter).includes(dir));
  assert.ok(path.indexOf(dir) < path.indexOf(fallback));
  assert.ok(!path.split(delimiter).includes("."));
  assert.equal(verificationPath(process.env), path);
  const worker = childEnvironment(process.env);
  assert.equal(worker.PATH, path);
  assert.equal(worker.OPENAI_API_KEY, undefined);
  const command = 'test -z "$OPENAI_API_KEY" && test "$RUSTUP_HOME" = "$HOME/rustup" && test "$(command -v cargo)" = "$CARGO_HOME/bin/cargo" && cargo toolchain';
  const checked = await checkProject(home, command, "full", AbortSignal.timeout(10_000));
  assert.equal(checked.output.trim(), "found-toolchain");
  const result = await run("bash", ["--noprofile", "--norc", "-c", command],
    { cwd: home, env: worker, replaceEnv: true });
  assert.equal(result.output.trim(), "found-toolchain");

  const backend = new PtyBackend();
  t.after(() => backend.dispose());
  const { pty } = backend.spawn(home, "shell", { cols: 100, rows: 24 }, home, "project");
  let output = "";
  const exit = new Promise<number>(resolve => {
    pty.onData(data => { output += data; });
    pty.onExit(event => resolve(event.exitCode));
  });
  const timer = setTimeout(() => pty.kill(), 10_000);
  try {
    pty.write(command + "; exit $?\r");
    assert.equal(await exit, 0);
    assert.match(output, /found-toolchain/);
    assert.ok(!existsSync(join(home, "sourced")));
  } finally { clearTimeout(timer); }
});
