import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const desktop = join(root, "apps/desktop/src-tauri");
const config = JSON.parse(readFileSync(join(desktop, "tauri.conf.json"), "utf8"));
const args = process.argv.slice(2);
const run = (command, parameters) => execFileSync(command, parameters, { cwd: root, stdio: "inherit" });

// 显式指定产物或覆盖 Tauri 配置时，保留 CLI 的原始行为。
const custom = args.some(arg => /^(--(?:bundles|no-bundle|config|help)|-[bch])($|=)/.test(arg));
const buildImage = process.platform === "darwin" && !custom && config.bundle.targets.includes("dmg");
const build = spawnSync("pnpm", [
  "--filter", "@agent-devdesk/desktop", "tauri", "build",
  ...(buildImage ? ["--bundles", "app"] : []), ...args,
], { cwd: root, stdio: "inherit" });
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);
if (!buildImage) process.exit(0);

const targetIndex = args.findIndex(arg => arg === "-t" || arg === "--target");
const target = targetIndex >= 0 ? args[targetIndex + 1] : args.find(arg => arg.startsWith("--target="))?.slice(9);
const profile = args.includes("--debug") || args.includes("-d") ? "debug" : "release";
const output = resolve(desktop, process.env.CARGO_TARGET_DIR ?? "target", target ?? "", profile, "bundle");
const { productName, version } = config;
const app = productName + ".app";
const application = join(output, "macos", app);
const runtime = join(application, "Contents/Resources/runtime");
// 校验 Tauri 复制后的命令入口，确保不会借用开发机上的 Node 或 OpenSpec。
const openSpecVersion = execFileSync(join(runtime, "service/node_modules/.bin/openspec"), ["--version"], {
  cwd: runtime,
  env: { ...process.env, PATH: runtime + ":/usr/bin:/bin", OPENSPEC_TELEMETRY: "0" },
  encoding: "utf8",
});
console.log("已校验应用内 OpenSpec", openSpecVersion.trim());
const directory = join(output, "dmg");
const filename = productName + "_" + version + "_aarch64.dmg";
mkdirSync(directory, { recursive: true });
const staging = mkdtempSync(join(directory, ".build-"));
try {
  // 从独立目录直接制作只读镜像，避免 Finder 占用可写卷，也不会混入上次失败的 rw.*.dmg。
  const source = join(staging, "source");
  const image = join(staging, filename);
  mkdirSync(source);
  run("/usr/bin/ditto", [application, join(source, app)]);
  symlinkSync("/Applications", join(source, "Applications"));
  copyFileSync(join(desktop, "icons/icon.icns"), join(source, ".VolumeIcon.icns"));
  run("/usr/bin/SetFile", ["-a", "C", source]);
  const diskutil = "/usr/sbin/diskutil";
  if (spawnSync(diskutil, ["image", "create", "from", "--help"], { stdio: "ignore" }).status === 0) {
    run(diskutil, ["image", "create", "from", "--format", "UDZO", "--volumeName", productName, source, image]);
  } else {
    run("/usr/bin/hdiutil", ["create", "-srcfolder", source, "-volname", productName, "-format", "UDZO", image]);
  }
  run("/usr/bin/hdiutil", ["verify", "-quiet", image]);
  const destination = join(directory, filename);
  renameSync(image, destination);
  console.log("已生成并校验磁盘映像", destination);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
