import { spawnSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import {
  constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { checkDesktopVersion, config, desktop, dmgName, root, stableVersion } from "./desktop-version.mjs";

const appName = `${config.productName}.app`;
const archive = `${config.productName}_${config.version}_aarch64.app.tar.gz`;
const repository = "https://github.com/MaoLikeQvQ/Agent-Devdesk/releases/download";
const bundle = resolve(desktop, process.env.CARGO_TARGET_DIR ?? "target", "release/bundle");
const localEnv = { PATH: "/usr/bin:/bin", COPYFILE_DISABLE: "1", LANG: "en_US.UTF-8" };

// 不转发签名子进程的输出、命令行、环境或来自文件内容的解析异常。
class ReleaseError extends Error {}
function requireRelease(condition, message) {
  if (!condition) throw new ReleaseError(message);
}
function run(command, args, message, env = localEnv) {
  const result = spawnSync(command, args, {
    cwd: root, env, timeout: 15 * 60_000, maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"], encoding: "utf8",
  });
  requireRelease(!result.error && result.status === 0, message);
  return result.stdout;
}

function decode(text) {
  const bytes = Buffer.from(text, "base64");
  requireRelease(bytes.length && bytes.toString("base64") === text, "签名或公钥不是有效 Base64");
  return bytes;
}
function minisignLines(text, count) {
  requireRelease(typeof text === "string" && text.length <= 8192, "缺少或无效的签名或公钥");
  const lines = decode(text.trim()).toString("utf8").replace(/\r?\n$/, "").split(/\r?\n/);
  requireRelease(lines.length === count && lines[0].startsWith("untrusted comment: "), "无效的 minisign 格式");
  return lines;
}
function readPublicKey(text) {
  const key = decode(minisignLines(text, 2)[1]);
  requireRelease(key.length === 42 && key.toString("latin1", 0, 2) === "Ed", "无效的 Tauri 公钥");
  return key;
}

// Tauri 将 minisign 的文本再次 Base64 编码。用 Node 内置 Ed25519 独立验证文件和受信注释，
// 不依赖 signer 的退出码；ED 为预哈希，Ed 为直接签名。
export function verifySignature(bytes, signature, publicKey) {
  const key = readPublicKey(publicKey);
  const [, encoded, comment, global] = minisignLines(signature, 4);
  const packet = decode(encoded);
  const algorithm = packet.toString("latin1", 0, 2);
  requireRelease(packet.length === 74 && ["ED", "Ed"].includes(algorithm)
    && packet.subarray(2, 10).equals(key.subarray(2, 10)) && comment.startsWith("trusted comment: "),
  "签名格式或密钥标识不匹配");
  const verifier = createPublicKey({ format: "jwk", key: {
    kty: "OKP", crv: "Ed25519", x: key.subarray(10).toString("base64url"),
  } });
  const message = algorithm === "ED" ? createHash("blake2b512").update(bytes).digest() : bytes;
  const raw = packet.subarray(10);
  const trusted = comment.slice("trusted comment: ".length);
  requireRelease(verify(null, message, verifier, raw)
    && verify(null, Buffer.concat([raw, Buffer.from(trusted)]), verifier, decode(global)), "更新包或受信注释验签失败");
  return trusted;
}

// Tauri 安装的归档只包含普通文件和目录。物化运行时内部链接和硬链接，绝不让 tar -L
// 自行跟随链接；使用实际目标和当前递归栈拒绝越界、循环，且不修改原 APP。
export function stageApp(app, destination) {
  requireRelease(lstatSync(app).isDirectory(), "APP 不能是链接");
  const source = realpathSync.native(app);
  const runtime = join(source, "Contents/Resources/runtime") + sep;
  const parents = new Set();
  function copy(path, to) {
    let stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      requireRelease(path.startsWith(runtime) && !isAbsolute(readlinkSync(path)), "仅支持 runtime 内的相对链接");
      path = realpathSync.native(path);
      requireRelease(path.startsWith(runtime), "runtime 链接越界");
      stat = lstatSync(path);
    }
    if (stat.isFile()) {
      copyFileSync(path, to, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
      return;
    }
    requireRelease(stat.isDirectory() && !parents.has(path), "APP 含特殊文件或循环链接");
    parents.add(path);
    mkdirSync(to);
    for (const name of readdirSync(path)) {
      requireRelease(!/[\\\x00-\x1f]/.test(name), "APP 文件名无效");
      copy(join(path, name), join(to, name));
    }
    parents.delete(path);
  }
  copy(source, destination);
}

function info(app) {
  return JSON.parse(run("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(app, "Contents/Info.plist")], "不能读取 APP 信息"));
}
function keyFile(keyPath) {
  requireRelease(typeof keyPath === "string" && isAbsolute(keyPath) && existsSync(keyPath)
    && lstatSync(keyPath).isFile(), "须提供独立签名私钥文件的绝对路径");
  return realpathSync.native(keyPath);
}

export async function signArchive(app, output, keyPath, publicKey) {
  readPublicKey(publicKey);
  const key = keyFile(keyPath);
  requireRelease(isAbsolute(app) && app.endsWith(".app") && isAbsolute(output) && output.endsWith(".tar.gz"),
    "请指定绝对 APP 与 .tar.gz 输出路径");
  const prefix = realpathSync.native(app) + sep;
  const destination = join(realpathSync.native(dirname(output)), basename(output));
  requireRelease(!key.startsWith(prefix) && !destination.startsWith(prefix) && lstatSync(key).nlink === 1
    && key !== destination && key !== destination + ".sig", "密钥须独立存放，不能与 APP 或输出路径重叠");
  const staging = mkdtempSync(join(dirname(output), ".sign-"));
  try {
    const copy = join(staging, appName);
    stageApp(app, copy);
    const version = info(copy).CFBundleShortVersionString;
    requireRelease(stableVersion(version), "APP 版本无效");
    const file = join(staging, basename(output));
    run("/usr/bin/tar", ["--no-xattrs", "--no-acls", "-czf", file, "-C", staging, appName], "打包 APP 失败");
    run(process.execPath, [join(root, "apps/desktop/node_modules/@tauri-apps/cli/tauri.js"),
      "signer", "sign", "--app-version", version, file], "Tauri 签名失败，请检查密钥和口令", {
      ...localEnv, CI: "true", TAURI_SIGNING_PRIVATE_KEY_PATH: key,
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? "",
    });
    const signature = readFileSync(file + ".sig", "utf8").trim();
    verifySignature(readFileSync(file), signature, publicKey);
    renameSync(file, output);
    renameSync(file + ".sig", output + ".sig");
    return signature;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function checkTag(tag) {
  requireRelease(tag === `v${config.version}`, "标签须为 v 加当前桌面版本");
}

export function makeManifest(tag, notes, signature, date = new Date().toISOString()) {
  checkTag(tag);
  requireRelease(typeof notes === "string" && notes.trim() && Buffer.byteLength(notes) <= 32 * 1024,
    "请提供非空的纯文本更新说明（最多 32 KiB）");
  const secrets = ["TAURI_SIGNING_PRIVATE_KEY_PATH", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD", "GITHUB_TOKEN", "GH_TOKEN"];
  requireRelease(!secrets.some(name => process.env[name] && notes.includes(process.env[name]))
    && !/PRIVATE KEY|TAURI_SIGNING_PRIVATE_KEY|github_pat_|gh[pousr]_|[A-Za-z0-9+/]{160}/i.test(notes),
  "更新说明疑似含有凭据或密钥，已停止生成");
  requireRelease(typeof date === "string" && Number.isFinite(Date.parse(date)) && new Date(date).toISOString() === date,
    "发布时间无效");
  return { version: config.version, notes, pub_date: date, platforms: {
    "darwin-aarch64": { url: `${repository}/${tag}/${archive}`, signature },
  } };
}

export function checkManifest(manifest, tag, signature) {
  const expected = makeManifest(tag, manifest?.notes, signature, manifest?.pub_date);
  requireRelease(isDeepStrictEqual(manifest, expected), "清单版本、平台、资源地址或签名不一致");
}

function checkApp(app, publicKey) {
  const plist = info(app);
  requireRelease(plist.CFBundleIdentifier === config.identifier && plist.CFBundleExecutable === "agent-devdesk"
    && plist.CFBundleShortVersionString === config.version && plist.CFBundleVersion === config.version,
  "应用标识、程序或实际版本不一致");
  const executable = join(app, "Contents/MacOS", plist.CFBundleExecutable);
  const runtime = join(app, "Contents/Resources/runtime");
  for (const file of [executable, join(runtime, "node")]) {
    const archs = run("/usr/bin/lipo", ["-archs", file], "不能读取架构").trim().split(/\s+/);
    requireRelease((lstatSync(file).mode & 0o111) && archs.includes("arm64") && (file !== executable || archs.length === 1),
      "主程序必须是 arm64，且内置 Node 须可在 arm64 上运行");
  }
  requireRelease(readFileSync(executable).includes(publicKey), "主程序未嵌入目标更新公钥");
  for (const file of ["service/package.json", "service/node_modules/@agent-devdesk/contracts/package.json"]) {
    const pkg = JSON.parse(readFileSync(join(runtime, file), "utf8"));
    requireRelease(pkg.version === config.version, "包内服务或契约版本不一致");
  }
}

export function checkMembers(paths, types) {
  const seen = new Set();
  requireRelease(paths.length > 0 && types.length === paths.length, "归档条目异常");
  for (const [i, path] of paths.entries()) {
    const name = path.replace(/\/$/, "");
    requireRelease((name === appName || name.startsWith(appName + "/")) && !seen.has(name)
      && name.split("/").every(part => part && part !== "." && part !== "..")
      && (types[i] === "-" || types[i] === "d"), "归档含重复、越界、链接或非 APP 条目");
    seen.add(name);
  }
  requireRelease(seen.has(`${appName}/Contents/Info.plist`), "归档缺少 APP 信息");
}

function verifyArchive(bytes, signature, publicKey) {
  const trusted = verifySignature(bytes, signature, publicKey);
  requireRelease(trusted.split(/[\s:=]+/).includes(config.version), "签名未绑定当前版本");
  const scratch = mkdtempSync(join(tmpdir(), "devdesk-verify-"));
  try {
    // 只解包已验签的同一份字节，避免外部文件在验签与读取之间被替换。
    const file = join(scratch, archive);
    writeFileSync(file, bytes);
    const list = flag => run("/usr/bin/tar", [flag, file], "无法读取更新包").trimEnd().split("\n");
    checkMembers(list("-tzf"), list("-tvzf").map(line => line[0]));
    run("/usr/bin/tar", ["-xzf", file, "-C", scratch], "无法展开更新包");
    checkApp(join(scratch, appName), publicKey);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const assets = [archive, archive + ".sig", "latest.json", dmgName];
export function verifyRelease(directory, tag, publicKey) {
  checkTag(tag);
  readPublicKey(publicKey);
  requireRelease(readdirSync(directory).length === assets.length
    && assets.every(name => lstatSync(join(directory, name), { throwIfNoEntry: false })?.isFile()),
  "发行目录须恰好包含本版 DMG、更新包、签名和 latest.json");
  requireRelease(lstatSync(join(directory, archive + ".sig")).size <= 8192
    && lstatSync(join(directory, "latest.json")).size <= 64 * 1024, "签名或清单过大");
  const signature = readFileSync(join(directory, archive + ".sig"), "utf8").trim();
  const manifest = JSON.parse(readFileSync(join(directory, "latest.json"), "utf8"));
  checkManifest(manifest, tag, signature);
  verifyArchive(readFileSync(join(directory, archive)), signature, publicKey);
  run("/usr/bin/hdiutil", ["verify", "-quiet", join(directory, dmgName)], "磁盘映像校验失败");
}

function build(publicKey) {
  // 构建、部署及前端编译均不需要更新私钥、密码或 GitHub 凭据。
  const allow = ["HOME", "USER", "PATH", "SHELL", "TMPDIR", "LANG", "PNPM_HOME", "CARGO_HOME", "RUSTUP_HOME",
    "CARGO_TARGET_DIR", "DEVELOPER_DIR", "SDKROOT", "AGENT_DEVDESK_NODE_LICENSE", "APPLE_SIGNING_IDENTITY"];
  const env = Object.fromEntries(allow.filter(k => process.env[k]).map(k => [k, process.env[k]]));
  const result = spawnSync(process.execPath, [join(root, "scripts/build-desktop.mjs"), "--ci"], {
    cwd: root, env: { ...env, DEVDESK_UPDATE_PUBLIC_KEY: publicKey }, stdio: "inherit", timeout: 60 * 60_000,
  });
  requireRelease(!result.error && result.status === 0, "桌面构建失败");
}

async function prepare(directory, tag, notesFile, publicKey) {
  const key = keyFile(process.env.TAURI_SIGNING_PRIVATE_KEY_PATH);
  requireRelease(!key.startsWith(root) && !(lstatSync(key).mode & 0o077) && !process.env.TAURI_SIGNING_PRIVATE_KEY,
    "请使用仓库外、仅本人可读的密钥文件，不接受明文私钥环境变量");
  requireRelease(process.platform === "darwin" && process.arch === "arm64", "请在 Apple Silicon macOS 上发行");
  requireRelease(!process.env.CARGO_TARGET_DIR || isAbsolute(process.env.CARGO_TARGET_DIR), "请使用绝对的 CARGO_TARGET_DIR");
  requireRelease(!existsSync(directory), "目标发行目录已存在，请先复核并自行移走旧产物");
  const notes = readFileSync(notesFile, "utf8").trim();
  makeManifest(tag, notes, ""); // 构建前先检查公开文案。
  build(publicKey);
  const app = join(bundle, "macos", appName);
  checkApp(app, publicKey);
  mkdirSync(dirname(directory), { recursive: true });
  const stage = mkdtempSync(join(dirname(directory), ".prepare-"));
  try {
    const signature = await signArchive(app, join(stage, archive), key, publicKey);
    copyFileSync(join(bundle, "dmg", dmgName), join(stage, dmgName), constants.COPYFILE_FICLONE);
    writeFileSync(join(stage, "latest.json"), JSON.stringify(makeManifest(tag, notes, signature), null, 2) + "\n");
    verifyRelease(stage, tag, publicKey);
    renameSync(stage, directory);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function main([command, tag, argument, ...extra]) {
  checkDesktopVersion();
  checkTag(tag);
  const publicKey = process.env.DEVDESK_UPDATE_PUBLIC_KEY?.trim();
  readPublicKey(publicKey);
  const verifyOnly = command === "verify";
  requireRelease(!extra.length && (verifyOnly || (command === "prepare" && argument)),
    "用法：prepare <标签> <说明文件> 或 verify <标签> [发行目录]");
  const directory = verifyOnly && argument ? resolve(argument) : join(bundle, "updater", tag);
  if (verifyOnly) verifyRelease(directory, tag, publicKey);
  else await prepare(directory, tag, argument, publicKey);
  console.log(`本地校验通过，未上传或发布。请复核 ${tag} 稳定版草稿的四个资产：`, directory);
  for (const name of assets) console.log(name);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof ReleaseError ? error.message : "发行准备失败，请检查版本、文件、权限和构建环境");
    process.exitCode = 1;
  });
}
