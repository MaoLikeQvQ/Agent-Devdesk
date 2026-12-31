import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkDesktopVersion, config, dmgName, root, stableVersion } from "./desktop-version.mjs";
import {
  checkManifest, checkMembers, makeManifest, signArchive, stageApp, verifyRelease, verifySignature,
} from "./update-release.mjs";

const tag = `v${config.version}`;
const app = `${config.productName}.app`;
const archive = `${config.productName}_${config.version}_aarch64.app.tar.gz`;
const base64 = value => Buffer.from(value).toString("base64");
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), "devdesk-release-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 每次生成一次性密钥；与生产 signer 无关的协议互操作样本。
function sample(algorithm = "ED") {
  const pair = generateKeyPairSync("ed25519");
  const key = Buffer.from(pair.publicKey.export({ format: "jwk" }).x, "base64url");
  const id = Buffer.from("testonly");
  const publicKey = base64(`untrusted comment: test\n${base64(Buffer.concat([Buffer.from("Ed"), id, key]))}\n`);
  const bytes = Buffer.from("test release");
  const message = algorithm === "ED" ? createHash("blake2b512").update(bytes).digest() : bytes;
  const raw = sign(null, message, pair.privateKey);
  const packet = base64(Buffer.concat([Buffer.from(algorithm), id, raw]));
  const comment = `timestamp:1\tfile:${archive}\tversion:${config.version}`;
  const global = sign(null, Buffer.concat([raw, Buffer.from(comment)]), pair.privateKey);
  const signature = base64(`untrusted comment: test\n${packet}\ntrusted comment: ${comment}\n${base64(global)}\n`);
  return { bytes, publicKey, signature, comment };
}

test("工作区版本、Cargo 清单与锁文件跟随 Tauri，拒绝漂移和预发布", () => {
  const version = checkDesktopVersion();
  assert.equal(version, config.version);
  assert.equal(dmgName, `${config.productName}_${version}_aarch64.dmg`);
  for (const value of ["1.2", "01.2.3", "1.2.3-beta.1", "1.2.3+meta", "v1.2.3", 1]) assert.equal(stableVersion(value), false);
  try {
    config.version = `${version.split(".")[0]}.1048576.99`;
    assert.throws(checkDesktopVersion, /不一致.*package.json.*Cargo.toml.*Cargo.lock/);
  } finally {
    config.version = version;
  }
});

test("独立校验 minisign 文件和受信注释，拒绝损坏、换钥及伪造版本", () => {
  for (const algorithm of ["ED", "Ed"]) {
    const { bytes, publicKey, signature, comment } = sample(algorithm);
    assert.equal(verifySignature(bytes, signature, publicKey), comment);
    assert.throws(() => verifySignature(bytes.subarray(1), signature, publicKey), /验签失败/);
    assert.throws(() => verifySignature(bytes, signature, sample().publicKey), /验签失败/);
    const changed = Buffer.from(signature, "base64").toString().replace(comment, "version:9.9.9");
    assert.throws(() => verifySignature(bytes, base64(changed), publicKey), /验签失败/);
    assert.throws(() => verifySignature(bytes, "!", publicKey), /Base64/);
    assert.throws(() => verifySignature(bytes, signature), /公钥/);
  }
});

test("只允许当前标签、指定仓库及 darwin-aarch64 的同一包和签名", () => {
  const { signature } = sample();
  const manifest = makeManifest(tag, "修正连接超时", signature);
  const target = manifest.platforms["darwin-aarch64"];
  assert.equal(target.url, `https://github.com/MaoLikeQvQ/Agent-Devdesk/releases/download/${tag}/${archive}`);
  checkManifest(manifest, tag, signature);
  assert.throws(() => makeManifest("latest", "更新", signature), /标签/);
  assert.throws(() => checkManifest(manifest, tag, "other"), /签名/);
  for (const patch of [
    { version: "1.0.0-beta" }, { pub_date: "today" }, { notes: "" }, { platforms: { "darwin-x86_64": target } },
    { platforms: { "darwin-aarch64": { ...target, url: target.url.replace("MaoLikeQvQ", "another") } } },
    { platforms: { "darwin-aarch64": { ...target, url: target.url.replace(tag, "latest") } } },
  ]) assert.throws(() => checkManifest({ ...manifest, ...patch }, tag, signature));
});

test("只接受四个普通文件，拒绝额外资产或清单与 .sig 不一致", t => {
  const dir = temporary(t);
  const { publicKey, signature, bytes } = sample();
  writeFileSync(join(dir, archive), bytes);
  writeFileSync(join(dir, "latest.json"), JSON.stringify(makeManifest(tag, "说明", signature)));
  writeFileSync(join(dir, dmgName), "");
  assert.throws(() => verifyRelease(dir, tag, publicKey), /目录/);
  writeFileSync(join(dir, archive + ".sig"), "other");
  assert.throws(() => verifyRelease(dir, tag, publicKey), /签名/);
  writeFileSync(join(dir, "old.dmg"), "");
  assert.throws(() => verifyRelease(dir, tag, publicKey), /目录/);
});

test("缺密钥时构建前退出，诊断和发行说明均不公开凭据", async () => {
  const { publicKey, signature } = sample();
  const marker = "private-test-marker";
  for (const key of [undefined, publicKey]) {
    const result = spawnSync(process.execPath, [join(root, "scripts/update-release.mjs"), "prepare", tag, "notes.txt"], {
      cwd: root, env: { DEVDESK_UPDATE_PUBLIC_KEY: key, GH_TOKEN: marker }, encoding: "utf8", timeout: 10_000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, key ? /私钥/ : /公钥/);
    assert.ok(!`${result.stdout}${result.stderr}`.includes(marker));
  }
  await assert.rejects(signArchive("/missing.app", "/out.tar.gz", undefined, publicKey), /私钥/);
  for (const text of ["ghp_" + marker, "-----BEGIN PRIVATE KEY-----", "A".repeat(300)]) {
    assert.throws(() => makeManifest(tag, text, signature), /疑似含有凭据/);
  }
});

test("物化 runtime 相对链接，拒绝越界、绝对路径和循环", t => {
  const dir = temporary(t);
  const source = join(dir, app);
  const runtime = "Contents/Resources/runtime";
  const bin = join(source, runtime, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(source, runtime, "node"), "node", { mode: 0o755 });
  const link = join(bin, "node");
  symlinkSync("../node", link);
  stageApp(source, join(dir, "stage"));
  const copy = join(dir, "stage", runtime, "bin/node");
  assert.ok(lstatSync(link).isSymbolicLink() && lstatSync(copy).isFile() && (lstatSync(copy).mode & 0o100));
  assert.equal(readFileSync(copy, "utf8"), "node");
  for (const [i, target] of ["../..", join(source, runtime, "node"), ".."].entries()) {
    rmSync(link);
    symlinkSync(target, link);
    assert.throws(() => stageApp(source, join(dir, `bad-${i}`)), /越界|相对链接|循环/);
  }
});

test("只允许单顶层 APP 的普通文件和目录", () => {
  const plist = `${app}/Contents/Info.plist`;
  checkMembers([app + "/", plist], ["d", "-"]);
  for (const [entry, type] of [[plist, "-"], ["other.app", "d"], ["._" + app, "-"], [`${app}/../oops`, "-"],
    [`${app}/link`, "l"], [`${app}/hardlink`, "h"]]) {
    assert.throws(() => checkMembers([plist, entry], ["-", type]), /归档/);
  }
});

test("macOS：实际 Tauri CLI 一次性签名、验签及失败清理", { skip: process.platform !== "darwin" }, async t => {
  const dir = temporary(t);
  const key = join(dir, "fixture.key");
  const generated = spawnSync(process.execPath, [join(root, "apps/desktop/node_modules/@tauri-apps/cli/tauri.js"),
    "signer", "generate", "--ci", "--write-keys", key], {
    env: { PATH: "/usr/bin:/bin", CI: "true" }, stdio: "ignore", timeout: 60_000,
  });
  assert.equal(generated.status, 0, "测试密钥生成失败");
  const publicKey = readFileSync(key + ".pub", "utf8").trim();
  const source = join(dir, app);
  mkdirSync(join(source, "Contents"), { recursive: true });
  writeFileSync(join(source, "Contents/Info.plist"), `<?xml version="1.0"?><plist version="1.0"><dict>
    <key>CFBundleShortVersionString</key><string>${config.version}</string></dict></plist>`);
  const output = join(dir, archive);
  const passwordName = "TAURI_SIGNING_PRIVATE_KEY_PASSWORD";
  const previous = process.env[passwordName];
  delete process.env[passwordName];
  t.after(() => { if (previous !== undefined) process.env[passwordName] = previous; });
  await assert.rejects(signArchive(source, output, key, sample().publicKey), /密钥标识|验签/);
  assert.ok(!existsSync(output) && !existsSync(output + ".sig"));
  await signArchive(source, output, key, publicKey);
  const signature = readFileSync(output + ".sig", "utf8").trim();
  const comment = verifySignature(readFileSync(output), signature, publicKey);
  assert.ok(comment.split(/[\s:=]+/).includes(config.version));
  const list = flag => spawnSync("/usr/bin/tar", [flag, output], { encoding: "utf8" }).stdout.trimEnd().split("\n");
  checkMembers(list("-tzf"), list("-tvzf").map(line => line[0]));
});
