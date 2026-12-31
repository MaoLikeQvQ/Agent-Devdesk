import { existsSync } from "node:fs";
import { join } from "node:path";
import { readText } from "../workspace/files.js";

// Only inspect literal project entries. Never import a project's check script
// or evaluate its shell arguments during read_scope.
const nodeEntry = /^node\s+(?:--test\s+)?(?:\.\/)?((?:[\w-]+\/)*[\w.-]+\.[cm]?js)$/;
const packageEntry = /^(?:npm|pnpm)\s+run\s+([\w:-]+)$/;
const pnpmAlias = /^pnpm\s+([\w-]+:[\w:-]+)$/;

export function checkEntries(root: string, command: string) {
  const missing = new Set<string>();
  const script = nodeEntry.exec(command)?.[1];
  const alias = pnpmAlias.exec(command)?.[1];
  const name = packageEntry.exec(command)?.[1] ?? alias;
  if (!script && !name) return;
  if (script && !existsSync(join(root, script))) return { missing: [script], nested: false };
  if (script && !script.startsWith("scripts/check-")) return;
  let scripts: Record<string, unknown> | undefined;
  try {
    scripts = JSON.parse(readText(root, "package.json").content).scripts ?? {};
  } catch {
    // A standalone Node script need not have a package manifest.
  }

  function file(path: string) {
    if (!existsSync(join(root, path))) missing.add(path);
  }

  function packageScript(key: string) {
    if (!scripts) {
      if (!existsSync(join(root, "package.json"))) missing.add("package.json");
      return;
    }
    const value = scripts[key];
    if (typeof value !== "string") missing.add("package.json → " + key);
    else {
      const entry = nodeEntry.exec(value.trim())?.[1];
      if (entry && !scripts["pre" + key]) file(entry);
    }
  }

  if (name) packageScript(name);
  if (missing.size) return { missing: [...missing], nested: !!alias };

  // A wrapper may generate files in earlier steps. Treat inferred dependencies
  // as hints, never as a reason to invalidate formal acceptance.
  if (!script) return;
  let content: string;
  try { content = readText(root, script).content; } catch { return; }
  for (const line of content.split(/\r?\n/)) {
    if (line.length > 512) continue;
    const step = /^run\(['"](node|pnpm)['"],\s*\[['"]([\w:./-]+)['"](?:,\s*['"]--[\w-]+['"])*\]\);?\s*$/.exec(line);
    if (!step) continue;
    const [, program, arg] = step;
    if (program === "pnpm" && pnpmAlias.test("pnpm " + arg)) packageScript(arg);
    if (program === "node" && nodeEntry.test("node " + arg)) file(arg);
    if (missing.size >= 8) break;
  }
  if (missing.size) return { missing: [...missing], nested: true };
}
