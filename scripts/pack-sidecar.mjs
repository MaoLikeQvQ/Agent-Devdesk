import {
  accessSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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

// 清理运行时不需要的类型声明、SourceMap 与无效符号链接，保留 LICENSE/NOTICE 合规文件。
function pruneNodeModules(rootDir) {
  let removed = 0;
  function walk(dir) {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        if (!existsSync(full)) {
          rmSync(full, { force: true });
          removed++;
        }
        continue;
      }
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile() && /\.(?:d\.[cm]?ts|[cm]?js\.map|ts\.map)$/i.test(entry)) {
        rmSync(full, { force: true });
        removed++;
      }
    }
  }
  walk(rootDir);
  return removed;
}

accessSync(join(service, "dist", "server.js"));
const temporary = mkdtempSync(join(tmpdir(), "agent-devdesk-pack-"));
try {
  const deployment = join(temporary, "service");
  // 使用 hoisted 平铺布局，避免 pnpm 虚拟 store 中大量相对软链接干扰 Tauri 资源打包。
  run("pnpm", ["--config.node-linker=hoisted", "--filter", "@agent-devdesk/service", "--prod", "deploy", "--legacy", deployment], root);
  // The deployment follows the package file list. Explicitly include the current build.
  cpSync(join(service, "dist"), join(deployment, "dist"), { recursive: true });
  const pruned = pruneNodeModules(join(deployment, "node_modules"));

  run(
    node,
    [
      "--input-type=module",
      "--eval",
      "import Database from 'better-sqlite3'; const db = new Database(':memory:'); db.prepare('select 1').get(); db.close();",
    ],
    deployment,
  );

  // 直接以展开目录放入 runtime/service，不再打成 tar.gz 运行期解压，实现首次启动 0 解压。
  mkdirSync(runtime, { recursive: true });
  for (const stale of ["service.tar.gz", "service.sha256", "deps.tar.gz", "deps.sha256", "dist.tar.gz", "dist.sha256", "service"]) {
    rmSync(join(runtime, stale), { recursive: true, force: true });
  }

  copyFileSync(node, join(runtime, "node"));
  chmodSync(join(runtime, "node"), 0o755);
  copyFileSync(nodeLicense, join(runtime, "Node-LICENSE"));
  run("/bin/cp", ["-a", deployment, join(runtime, "service")], root);
  console.log(`已打包 Node.js ${process.version} 与展开式本地服务（已清理 ${pruned} 个类型/映射文件，无 tar.gz 压缩包）。`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
