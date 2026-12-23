import { execFileSync } from "node:child_process";
import { cpSync, existsSync, globSync } from "node:fs";
import { basename, join } from "node:path";

export function packPrivacy(service, temporary, deployment) {
  const python = join(service, ".privacy-venv/bin/python");
  if (!existsSync(python)) throw new Error("请先在项目根目录运行 pnpm setup:privacy 安装本地识别环境。");
  execFileSync(python, [
    "-I", "-m", "PyInstaller", "--onedir", "--name", "privacy-ner", "--log-level", "WARN",
    "--collect-all", "zh_core_web_sm", "--collect-all", "en_core_web_sm", "--collect-all", "spacy_pkuseg",
    join(service, "src/privacy/spacy_ner.py"),
  ], { cwd: temporary, stdio: "inherit" });

  const destination = join(deployment, "dist/privacy-ner");
  // 展开 _internal/Python 链接供引导程序使用。跳过其原框架的三份重复副本和含本机路径的 pip 元数据。
  cpSync(join(temporary, "dist/privacy-ner"), destination, {
    recursive: true, dereference: true,
    filter: path => basename(path) !== "direct_url.json" && basename(path) !== "Python.framework",
  });
  const [stdlib, packages] = JSON.parse(execFileSync(python, [
    "-I", "-c", "import json, sysconfig; print(json.dumps([sysconfig.get_path(k) for k in ('stdlib', 'purelib')]))",
  ], { encoding: "utf8" }));
  const notices = join(destination, "licenses");
  cpSync(join(stdlib, "LICENSE.txt"), join(notices, "Python.txt"));
  for (const file of globSync("*.dist-info/{LICENSE*,COPYING*,NOTICE*,licenses}", { cwd: packages })) {
    cpSync(join(packages, file), join(notices, file), { recursive: true });
  }
  // Homebrew 的 CPython 会额外链接这些原生库，许可文件不在 Python 的包元数据中。
  const brew = join(process.env.HOMEBREW_PREFIX ?? "/opt/homebrew", "opt");
  for (const file of ["openssl@3/LICENSE.txt", "mpdecimal/COPYRIGHT.txt", "xz/COPYING.0BSD"]) {
    if (existsSync(join(brew, file))) cpSync(join(brew, file), join(notices, file));
  }

  const sample = "请联系张三。Please ask Eleanor Finch to review the proposal.";
  const output = execFileSync(join(destination, "privacy-ner"), [], {
    input: JSON.stringify(sample) + "\n", encoding: "utf8", cwd: deployment,
    env: { LANG: "en_US.UTF-8", OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1" }, timeout: 75_000,
  });
  const hits = JSON.parse(output);
  for (const [language, name] of [["zh", "张三"], ["en", "Eleanor Finch"]]) {
    if (!hits.some(([start, end, kind, lang]) =>
      lang === language && kind === "PERSON" && sample.slice(start, end) === name)) {
      throw new Error(`本地脱敏模型校验失败：${language}_core_web_sm`);
    }
  }
}
