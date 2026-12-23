import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const service = resolve(import.meta.dirname, "../apps/service");
const folder = resolve(process.argv[2] ?? join(homedir(), "Downloads"));
const wheels = {
  en_core_web_sm: "1932429db727d4bff3deed6b34cfc05df17794f4a52eeb26cf8928f7c1a0fb85",
  zh_core_web_sm: "7de3bd267176b9b2a8defb6997c1cd296da16c57b5e712f72ea44a51755421c8",
};
const models = Object.entries(wheels).map(([name, digest]) => {
  const version = name + "-3.8.0";
  const file = version + "-py3-none-any.whl";
  const path = join(folder, file);
  if (!existsSync(path)) {
    return "https://github.com/explosion/spacy-models/releases/download/" + version + "/" + file + "#sha256=" + digest;
  }
  if (createHash("sha256").update(readFileSync(path)).digest("hex") !== digest)
    throw new Error(file + " 文件校验失败");
  return path;
});

const env = join(service, ".privacy-venv");
const python = join(env, "bin/python");
const options = { cwd: service, stdio: "inherit" };
execFileSync("python3.12", ["-m", "venv", env], options);
execFileSync(python, ["-I", "-m", "pip", "install", "--only-binary=:all:",
  "spacy==3.8.2", "spacy-pkuseg==1.0.2", "click==8.1.8", ...models,
  "pyinstaller==6.22.0", "pyinstaller-hooks-contrib==2026.6",
], options);
execFileSync(python, ["-I", "-m", "pip", "check"], options);
execFileSync(python, ["-I", "src/privacy/spacy_ner.py"], {
  cwd: service, input: '"请联系张三。Please ask Eleanor Finch to review the proposal."\n',
});
console.log("已在项目独立环境中加载中英文脱敏模型。");
