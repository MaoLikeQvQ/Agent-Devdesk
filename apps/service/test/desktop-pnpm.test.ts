import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { desktopPnpmBin } from "../src/engine/desktop-pnpm.js";
import { run } from "../src/workspace/commands.js";

test("desktop pnpm respects host PATH and nvm default without sourcing profiles", { skip: process.platform === "win32" }, async t => {
  const home = await mkdtemp(join(tmpdir(), "desktop pnpm "));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, ".nvm");
  const bin = (version: string) => join(root, "versions", "node", version, "bin");
  await mkdir(join(root, "alias"), { recursive: true });
  await writeFile(join(root, "alias", "default"), "20\n");
  for (const version of ["v26.1.0", "v20.9.0", "v20.12.0", "v20.13.0"]) {
    await mkdir(bin(version), { recursive: true });
    await writeFile(join(bin(version), "pnpm"), "#!/bin/sh\necho ok\n", { mode: version === "v20.13.0" ? 0o600 : 0o700 });
  }
  const selected = desktopPnpmBin([], home, { PNPM_HOME: "./node_modules/.bin" });
  assert.equal(selected, bin("v20.12.0"));
  assert.equal(desktopPnpmBin([bin("v26.1.0")], home, {}), undefined);
  assert.equal(desktopPnpmBin([], home, { PNPM_HOME: bin("v20.9.0") }), bin("v20.9.0"));
  const options = { cwd: home, replaceEnv: true, env: { PATH: selected } };
  assert.equal((await run("pnpm", ["--version"], options)).output.trim(), "ok");
  await assert.rejects(run("pnpm", [], { ...options, env: { PATH: home } }), { code: "PNPM_NOT_FOUND" });
  await assert.rejects(run("pnpm", [], { ...options, cwd: join(home, "missing") }), { code: "ENOENT" });
});
