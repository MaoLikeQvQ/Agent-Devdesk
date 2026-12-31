import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../", import.meta.url));
export const desktop = join(root, "apps/desktop/src-tauri");
export const config = JSON.parse(readFileSync(join(desktop, "tauri.conf.json"), "utf8"));
export const dmgName = `${config.productName}_${config.version}_aarch64.dmg`;

export function stableVersion(version) {
  return typeof version === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)
    && version.split(".").every(n => BigInt(n) <= 0xffffffffffffffffn);
}

export function checkDesktopVersion() {
  // 只核对随桌面版一起发行的 workspace 包，不改写锁文件或用户的配置覆盖。
  if (!stableVersion(config.version)) throw new Error("tauri.conf.json 需使用稳定版 x.y.z");
  const versions = new Map();
  for (const dir of ["", "apps/desktop", "apps/service", "apps/web", "packages/contracts"]) {
    const path = join(dir, "package.json");
    versions.set(path, JSON.parse(readFileSync(join(root, path), "utf8")).version);
  }
  const cargo = readFileSync(join(desktop, "Cargo.toml"), "utf8").split(/^\[package\]\s*$/m)[1]?.split(/^\[/m)[0];
  const lock = readFileSync(join(desktop, "Cargo.lock"), "utf8").split("[[package]]")
    .find(section => /^name = "agent-devdesk"$/m.test(section));
  for (const [file, section] of [["Cargo.toml", cargo], ["Cargo.lock", lock]]) {
    versions.set(file, section?.match(/^version\s*=\s*"([^"]+)"/m)?.[1]);
  }
  const drift = [...versions].filter(([, version]) => version !== config.version);
  if (drift.length) throw new Error(`桌面版本与 tauri.conf.json (${config.version}) 不一致：${drift.map(([file]) => file).join("、")}`);
  return config.version;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log("已核对桌面版本", checkDesktopVersion());
