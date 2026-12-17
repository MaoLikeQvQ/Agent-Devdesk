import {
  accessSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const service = join(root, "apps", "service");
const runtime = join(root, "apps", "desktop", "src-tauri", "runtime");
const target = process.env.TAURI_ENV_TARGET_TRIPLE ?? "aarch64-apple-darwin";
if (target !== "aarch64-apple-darwin" || process.platform !== "darwin" || process.arch !== "arm64") {
  throw new Error("请在 Apple Silicon macOS 上打包 Agent-Devdesk 的 arm64 桌面应用。");
}
if (Number(process.versions.node.split(".")[0]) !== 24) {
  throw new Error(`桌面应用需要用 Node.js 24 构建。当前版本为 ${process.version}。`);
}

const node = realpathSync(process.execPath);
const nodeLicense = process.env.AGENT_DEVDESK_NODE_LICENSE
  ?? join(dirname(dirname(node)), "LICENSE");
if (!existsSync(nodeLicense)) {
  throw new Error("找不到 Node.js 许可证。请通过 AGENT_DEVDESK_NODE_LICENSE 指定当前 Node.js 发行版的 LICENSE 文件。");
}

function run(executable, args, cwd) {
  const result = spawnSync(executable, args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${executable} 执行失败（${result.signal ?? result.status}）`);
  }
}

accessSync(join(service, "dist", "server.js"));
const temporary = mkdtempSync(join(tmpdir(), "agent-devdesk-pack-"));
try {
  const deployment = join(temporary, "service");
  run("pnpm", ["--filter", "@agent-devdesk/service", "--prod", "deploy", "--legacy", deployment], root);
  // The deployment follows the package file list. Explicitly include the current build.
  cpSync(join(service, "dist"), join(deployment, "dist"), { recursive: true });

  run(
    node,
    [
      "--input-type=module",
      "--eval",
      "import Database from 'better-sqlite3'; const db = new Database(':memory:'); db.prepare('select 1').get(); db.close();",
    ],
    deployment,
  );

  const archive = join(temporary, "service.tar.gz");
  // Preserve the relative symlinks in pnpm's portable dependency layout.
  run("/usr/bin/tar", ["-czf", archive, "-C", deployment, "package.json", "dist", "node_modules"], root);
  mkdirSync(runtime, { recursive: true });
  copyFileSync(node, join(runtime, "node"));
  chmodSync(join(runtime, "node"), 0o755);
  copyFileSync(nodeLicense, join(runtime, "Node-LICENSE"));
  copyFileSync(archive, join(runtime, "service.tar.gz"));
  console.log(`已打包 Node.js ${process.version}、本地服务和生产依赖。`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
