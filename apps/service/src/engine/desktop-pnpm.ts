import { accessSync, constants, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export function hasExecutable(directory: string, name: string) {
  if (!isAbsolute(directory) || directory.includes(delimiter)) return false;
  const file = join(directory, name);
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

export function nvmBins(root: string) {
  if (!isAbsolute(root) || root.includes(delimiter)) return [];
  const versions = join(root, "versions", "node");
  let installed: string[];
  try {
    installed = readdirSync(versions).filter(version => /^v\d+\.\d+\.\d+$/.test(version));
  } catch {
    return [];
  }
  // Treat aliases as data only. Never source user shell profiles in the desktop service.
  let preferred = "";
  try {
    const file = join(root, "alias", "default");
    const info = lstatSync(file);
    const alias = info.isFile() && info.size < 128 ? readFileSync(file, "utf8").trim() : "";
    if (/^v?\d+(?:\.\d+){0,2}$/.test(alias)) preferred = alias.replace(/^v/, "");
  } catch { /* No default alias. */ }
  const runtimeMajor = process.versions.node.split(".")[0];
  function priority(version: string) {
    if (preferred && (version === "v" + preferred || version.startsWith("v" + preferred + "."))) return 0;
    return version.startsWith("v" + runtimeMajor + ".") ? 1 : 2;
  }
  return installed.sort((a, b) => priority(a) - priority(b) || b.localeCompare(a, "en", { numeric: true }))
    .map(version => join(versions, version, "bin"));
}

/** Finder launches the managed service without the login shell's PATH. */
export function desktopPnpmBin(path: string[], home: string, env: NodeJS.ProcessEnv) {
  const hasPnpm = (directory: string) => hasExecutable(directory, "pnpm");
  if (path.some(hasPnpm)) return;
  const preferred = [env.PNPM_HOME, env.NVM_BIN, join(home, "Library", "pnpm"), join(home, ".volta", "bin")];
  return preferred.find(directory => directory && hasPnpm(directory))
    ?? nvmBins(env.NVM_DIR || join(home, ".nvm")).find(hasPnpm)
    ?? ["/opt/homebrew/bin", "/usr/local/bin"].find(hasPnpm);
}
