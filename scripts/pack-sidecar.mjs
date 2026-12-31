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
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { packPrivacy } from "./pack-privacy.mjs";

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
// The bundled Node runtime keeps the distribution license beside the binary.
const nodeLicense = process.env.AGENT_DEVDESK_NODE_LICENSE ?? [
  join(dirname(node), "Node-LICENSE"), join(dirname(dirname(node)), "LICENSE"),
].find(existsSync);
if (!nodeLicense || !existsSync(nodeLicense)) {
  throw new Error("找不到 Node.js 许可证。请通过 AGENT_DEVDESK_NODE_LICENSE 指定当前 Node.js 发行版的 LICENSE 文件。");
}

function run(executable, args, cwd) {
  const result = spawnSync(executable, args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${executable} 执行失败（${result.signal ?? result.status}）`);
  }
}

function deployService(temporary) {
  // legacy deploy 会绕过共享锁文件重新解析。只复制服务及契约的入口，保留锁定的版本与完整性校验。
  const yaml = createRequire(join(service, "package.json"))("yaml");
  const lock = yaml.parse(readFileSync(join(root, "pnpm-lock.yaml"), "utf8"));
  const workspace = yaml.parse(readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"));
  const projects = [".", "apps/service", "packages/contracts"];
  for (const project of projects) {
    mkdirSync(join(temporary, project), { recursive: true });
    copyFileSync(join(root, project, "package.json"), join(temporary, project, "package.json"));
  }
  lock.importers = Object.fromEntries(projects.map(project => [project, lock.importers[project]]));
  // 保持原脚本白名单。GenAI 的 preinstall 是空操作，protobufjs 的 postinstall 只检查版本声明。
  workspace.ignoredBuiltDependencies = [...(workspace.ignoredBuiltDependencies ?? []), "@google/genai", "protobufjs"];
  writeFileSync(join(temporary, "pnpm-lock.yaml"), yaml.stringify(lock));
  writeFileSync(join(temporary, "pnpm-workspace.yaml"), yaml.stringify(workspace));
  // Tauri 复制资源会展开软链接。用相对路径启动脚本，避免 .bin 下的 CLI 从错误的位置导入模块。
  run("pnpm", [
    "--config.node-linker=hoisted", "--config.prefer-symlinked-executables=false",
    "install", "--prod", "--frozen-lockfile",
  ], temporary);

  const deployment = join(temporary, "service");
  mkdirSync(deployment);
  const modules = join(deployment, "node_modules");
  renameSync(join(temporary, "node_modules"), modules);
  // hoisted 布局无需安装元数据，避免把本机 store 绝对路径带进安装包。
  rmSync(join(modules, ".modules.yaml"), { force: true });
  rmSync(join(modules, ".pnpm", "lock.yaml"), { force: true });
  // 将 workspace 链接物化，确保移动到应用内后仍可独立解析契约包。
  const contracts = join(modules, "@agent-devdesk/contracts");
  mkdirSync(contracts, { recursive: true });
  copyFileSync(join(root, "packages/contracts/package.json"), join(contracts, "package.json"));
  cpSync(join(root, "packages/contracts/src"), join(contracts, "src"), { recursive: true });
  // pnpm may hardlink this prebuild into its shared store. Replace the private
  // deployment copy before fixing the executable bit required by posix_spawn.
  const pty = join(modules, "node-pty");
  const helper = ["build/Release", "prebuilds/darwin-arm64"].map(dir => join(pty, dir, "spawn-helper")).find(existsSync);
  if (!helper) throw new Error("缺少 macOS 终端启动程序");
  copyFileSync(helper, helper + ".private");
  chmodSync(helper + ".private", 0o755);
  renameSync(helper + ".private", helper);
  accessSync(join(modules, "@earendil-works/pi-coding-agent/dist/bundle/cli.js"));
  copyFileSync(join(root, "apps/web/src/features/terminal/NOTICE-Terminal.md"), join(deployment, "NOTICE-Terminal.md"));
  for (const file of ["package.json", "NOTICE-BuiltinSkills.md", "NOTICE-Compute.md", "NOTICE-Pi.md", "NOTICE-Privacy.md"]) {
    copyFileSync(join(service, file), join(deployment, file));
  }
  cpSync(join(service, "dist"), join(deployment, "dist"), { recursive: true });
  packPrivacy(service, temporary, deployment);
  return deployment;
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
  const deployment = deployService(temporary);
  const pruned = pruneNodeModules(join(deployment, "node_modules"));

  run(
    node,
    [
      "--input-type=module",
      "--eval",
      `import Database from 'better-sqlite3';
       import sharp from 'sharp';
       import { loadQuickJSWasm } from '@earendil-works/pi-codemode';
       import { McpClient } from '@earendil-works/pi-mcp';
       import pty from 'node-pty';
       const db = new Database(':memory:'); db.prepare('select 1').get(); db.close();
       await loadQuickJSWasm();
       await sharp({create:{width:1,height:1,channels:4,background:'black'}}).gif().toBuffer();
       const term = pty.spawn('/bin/sh', ['-c', 'exit 0'], {env: {}, cwd: process.cwd()});
       const exit = await new Promise(resolve => term.onExit(resolve));
       if (exit.exitCode) throw Error('终端启动失败');`,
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
