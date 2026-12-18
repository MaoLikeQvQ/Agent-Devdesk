import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { stopProcess } from "../workspace/commands.js";

export interface ProbeEnvironment {
  home: string;
  bins: string[];
  applications: string[];
  timeout: number;
}

export async function localEnvironment(home = homedir()): Promise<ProbeEnvironment> {
  // Desktop launches do not necessarily inherit the login shell's PATH. Never
  // use a project's node_modules/.bin, shell aliases or a caller-supplied path.
  const nvm = join(home, ".nvm", "versions", "node");
  const versions = (await readdir(nvm).catch(() => [] as string[]))
    .filter(name => /^v\d+\.\d+\.\d+$/.test(name))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  return {
    home,
    bins: [
      join(home, ".local", "bin"), join(home, ".antigravity", "antigravity", "bin"),
      join(home, ".antigravity", "bin"), "/opt/homebrew/bin", "/usr/local/bin",
      ...versions.map(name => join(nvm, name, "bin")), "/usr/bin", "/bin",
    ],
    applications: ["/Applications", join(home, "Applications")],
    timeout: 12_000,
  };
}

export async function findCli(env: ProbeEnvironment, name: string) {
  const paths = env.bins.map(dir => join(dir, name));
  if (name === "codex") for (const dir of env.applications) {
    paths.push(join(dir, "Codex.app/Contents/Resources/codex"),
      join(dir, "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"));
  }
  for (const file of paths) {
    try {
      if (!(await stat(file)).isFile()) continue;
      await access(file, constants.X_OK);
      return file;
    } catch { /* Uninstalled apps may leave broken command links. */ }
  }
}

export async function desktop(env: ProbeEnvironment, name: string) {
  for (const dir of env.applications) {
    const bundle = join(dir, name + ".app", "Contents");
    if (!(await stat(bundle).catch(() => null))?.isDirectory()) continue;
    const plist = await readFile(join(bundle, "Info.plist"), "utf8").catch(() => "");
    const version = plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>(\d+\.\d+\.\d+)<\/string>/)?.[1];
    return { version };
  }
}

export interface RpcSession {
  start(send: (value: object) => void): void;
  receive(line: string): boolean;
}

export function command(env: ProbeEnvironment, file: string, args: string[], signal: AbortSignal, rpc?: RpcSession) {
  signal.throwIfAborted();
  const childEnv: NodeJS.ProcessEnv = {
    HOME: env.home,
    PATH: [dirname(file), ...env.bins].join(delimiter),
    LANG: "en_US.UTF-8", NO_COLOR: "1", DISABLE_AUTOUPDATER: "1",
  };
  for (const key of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"]) {
    const value = process.env[key];
    if (value && isAbsolute(value)) childEnv[key] = value;
  }
  // Avoid loading a project's hooks, credentials and tool configuration. Only
  // the official client itself resolves its login. No prompt is ever submitted.
  const child = spawn(file, args, {
    cwd: "/", env: childEnv, detached: process.platform !== "win32", windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  return new Promise<string>(resolve => {
    let output = "";
    let received = 0;
    let complete = false;
    function finish(result = "") {
      if (complete) return;
      complete = true;
      signal.removeEventListener("abort", abort);
      child.stdin.destroy();
      child.stdout.destroy();
      if (child.exitCode === null && child.signalCode === null) stopProcess(child, "SIGKILL");
      resolve(result);
    }
    const abort = () => finish();
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", abort);
    child.stdin.once("error", abort);
    child.stdout.once("error", abort);
    child.once("close", () => finish(output));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      received += Buffer.byteLength(chunk);
      if (received > 2_000_000) return finish();
      output += chunk;
      if (!rpc) return;
      const lines = output.split("\n");
      output = lines.pop()!;
      for (const line of lines) {
        if (rpc.receive(line)) {
          child.stdin.end();
          return;
        }
      }
    });
    if (rpc) rpc.start(value => child.stdin.write(JSON.stringify(value) + "\n"));
    else child.stdin.end();
  });
}
