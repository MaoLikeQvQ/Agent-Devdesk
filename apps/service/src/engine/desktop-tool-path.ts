import { accessSync, constants, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { desktopPnpmBin, hasExecutable, nvmBins } from "./desktop-pnpm.js";

function entries(directory: string) {
  try {
    return readdirSync(directory).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  } catch { return []; }
}

// macOS packages can register their bin directories without editing user profiles.
function registeredPaths() {
  const files = ["/etc/paths", ...entries("/etc/paths.d").map(name => join("/etc/paths.d", name))];
  return files.flatMap(file => {
    try {
      const info = lstatSync(file);
      if (info.isFile() && info.size <= 64 * 1024) return readFileSync(file, "utf8").split(/\r?\n/);
    } catch { /* A removed package must not prevent startup. */ }
    return [];
  });
}

function absolute(value: string | undefined): value is string {
  return !!value && isAbsolute(value) && !value.includes(delimiter) && !/[\r\n\0]/.test(value);
}

/** One ordered search path for the managed service, its interactive PTYs and its commands. */
export function desktopToolPath(inherited: string[], home: string, env: NodeJS.ProcessEnv) {
  const path = new Set(inherited.filter(absolute));
  function add(directory?: string) {
    if (!absolute(directory) || path.has(directory)) return;
    try {
      if (!statSync(directory).isDirectory()) return;
      accessSync(directory, constants.X_OK);
      path.add(directory);
    } catch { /* Optional toolchain not installed or inaccessible. */ }
  }
  const pnpm = desktopPnpmBin([...path], home, env);
  add(pnpm);
  add(env.PNPM_HOME);
  add(env.NVM_BIN);
  add(join(home, "Library", "pnpm"));
  add(join(home, ".volta", "bin"));
  // pnpm may be installed separately from npm/npx. Select just one nvm toolchain.
  if (!env.NVM_BIN || !path.has(env.NVM_BIN)) {
    const versions = nvmBins(env.NVM_DIR || join(home, ".nvm"));
    if (!versions.some(bin => path.has(bin))) {
      add(versions.find(bin => hasExecutable(bin, "node")));
    }
  }
  for (const root of [env.CARGO_HOME, env.GOROOT, env.JAVA_HOME, env.HOMEBREW_PREFIX]) {
    if (absolute(root)) add(join(root, "bin"));
  }
  add(env.GOBIN);
  for (const root of env.GOPATH?.split(delimiter) ?? []) {
    if (absolute(root)) add(join(root, "bin"));
  }
  if (absolute(env.PYENV_ROOT)) add(join(env.PYENV_ROOT, "shims"));
  for (const suffix of [".cargo/bin", ".local/bin", "go/bin", ".bun/bin", ".pyenv/shims",
    ".rbenv/shims", ".asdf/shims", ".local/share/mise/shims", "bin"]) add(join(home, suffix));
  const python = join(home, "Library", "Python");
  for (const version of entries(python).reverse()) {
    if (/^\d+\.\d+$/.test(version)) add(join(python, version, "bin"));
  }
  for (const directory of ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin",
    "/usr/local/sbin", "/usr/local/go/bin", ...registeredPaths()]) add(directory);
  return [...path];
}
