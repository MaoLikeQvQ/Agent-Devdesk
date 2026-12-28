import { execFile } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { IPty } from "node-pty";
import type { TerminalProfile, TerminalSize } from "@agent-devdesk/contracts";
import { toolHomes } from "../workspace/command-environment.js";

const requireModule = createRequire(import.meta.url);
const run = promisify(execFile);

function childEnvironment() {
  // Do not pass service, model, proxy or agent credentials to the user's new shell.
  const env: Record<string, string> = { ...toolHomes(process.env), COLORTERM: "truecolor", TERM_PROGRAM: "Agent-Devdesk" };
  for (const key of ["HOME", "PATH", "USER", "LOGNAME", "LANG", "LC_CTYPE", "TMPDIR", "TEMP", "TMP",
    "SystemRoot", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PATHEXT"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.LANG ||= "en_US.UTF-8";
  if (process.platform !== "win32") env.HISTFILE = "/dev/null";
  return env;
}

function interactiveShell() {
  if (process.platform === "win32") {
    return { file: join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"), args: ["/D"] };
  }
  if (process.platform === "darwin") return { file: "/bin/zsh", args: ["-f", "-i"] };
  if (existsSync("/bin/bash")) return { file: "/bin/bash", args: ["--noprofile", "--norc", "-i"] };
  return { file: "/bin/sh", args: ["-i"] };
}

function interactivePi(dataDir: string, projectId: string) {
  const file = findPackageJSON("@earendil-works/pi-coding-agent", import.meta.url);
  if (!file) throw new Error("Pi CLI missing");
  const pkg = JSON.parse(readFileSync(file, "utf8")) as { bin: { pi: string } };
  let agent = realpathSync.native(dataDir);
  for (const name of ["engine", "terminal-pi", projectId]) {
    agent = join(agent, name);
    mkdirSync(agent, { recursive: true, mode: 0o700 });
    if (realpathSync.native(agent) !== agent) throw new Error("Invalid Pi configuration directory");
  }
  return {
    file: process.execPath,
    args: [
      join(dirname(file), pkg.bin.pi), "--agent-dir", agent, "--offline", "--no-session",
      "--no-approve", "--no-context-files", "--no-tools", "--no-extensions", "--no-mcp",
      "--no-skills", "--no-prompt-templates", "--no-themes",
    ],
  };
}

/** node-pty 1.1.0's npm macOS prebuild can arrive without an executable spawn-helper.
 * Never chmod a pnpm hardlink. A packaged executable helper needs no workaround. */
export class PtyBackend {
  private privateRoot?: string;
  private module?: typeof import("node-pty");

  private load(): typeof import("node-pty") {
    if (this.module) return this.module;
    const entry = requireModule.resolve("node-pty");
    if (process.platform === "darwin") {
      const root = dirname(dirname(entry));
      const directory = ["build/Release", "build/Debug", "prebuilds/darwin-" + process.arch]
        .map(name => join(root, name)).find(path => existsSync(join(path, "pty.node")));
      if (directory && !(statSync(join(directory, "spawn-helper")).mode & 0o100)) {
        const copy = this.privateRoot = mkdtempSync(join(tmpdir(), "devdesk-pty-"));
        try {
          const lib = join(copy, "lib");
          const native = join(copy, "build", "Release");
          mkdirSync(lib);
          mkdirSync(native, { recursive: true });
          for (const name of ["index.js", "utils.js", "unixTerminal.js", "terminal.js", "eventEmitter2.js"])
            copyFileSync(join(root, "lib", name), join(lib, name));
          for (const name of ["pty.node", "spawn-helper"])
            copyFileSync(join(directory, name), join(native, name));
          chmodSync(join(native, "spawn-helper"), 0o700);
          return this.module = requireModule(join(lib, "index.js"));
        } catch (error) {
          this.dispose();
          throw error;
        }
      }
    }
    return this.module = requireModule(entry);
  }

  spawn(cwd: string, profile: TerminalProfile, size: TerminalSize, dataDir: string, projectId: string) {
    const { file, args } = profile === "pi" ? interactivePi(dataDir, projectId) : interactiveShell();
    const pty = this.load().spawn(file, args, {
      ...size, name: "xterm-256color", cwd, env: childEnvironment(),
    });
    return { pty, program: profile === "pi" ? "Pi TUI" : basename(file) };
  }

  dispose() {
    this.module = undefined;
    if (this.privateRoot) rmSync(this.privateRoot, { recursive: true, force: true });
    this.privateRoot = undefined;
  }
}

// Foreground jobs commonly run in a separate group from the shell. Only query
// process identities, never other commands, arguments or environment variables.
async function descendants(pid: number) {
  const { stdout } = await run("/bin/ps", ["-axo", "pid=,ppid="], { timeout: 1000 });
  const children = new Map<number, number[]>();
  for (const row of stdout.trim().split("\n")) {
    const [child, parent] = row.trim().split(/\s+/).map(Number);
    if (child > 1 && parent > 1) children.set(parent, [...(children.get(parent) ?? []), child]);
  }
  const found = new Set<number>();
  const visit = (parent: number) => {
    for (const child of children.get(parent) ?? []) {
      if (found.has(child)) continue;
      found.add(child);
      visit(child);
    }
  };
  visit(pid);
  return found;
}

export async function stopTerminal(pty: IPty, exited: Promise<void>, isRunning: () => boolean) {
  if (!isRunning()) return;
  pty.resume();
  if (process.platform === "win32") {
    pty.kill();
    await Promise.race([exited, delay(1000)]);
    return;
  }
  const jobs = await descendants(pty.pid).catch(() => new Set<number>());
  const signalJobs = (signal: NodeJS.Signals) => {
    for (const pid of jobs) {
      try { process.kill(pid, signal); } catch { jobs.delete(pid); }
    }
  };
  signalJobs("SIGTERM");
  if (isRunning()) pty.kill("SIGHUP");
  if (jobs.size) await delay(250);
  else await Promise.race([exited, delay(250)]);
  signalJobs("SIGKILL");
  if (isRunning()) {
    pty.kill("SIGKILL");
    await Promise.race([exited, delay(1000)]);
  }
}
