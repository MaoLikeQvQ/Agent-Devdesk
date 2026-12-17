import { cp, mkdir, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";

// Use a minimal independent workspace even if the developer has no HEAD yet.
export async function benchmarkWorkspace(root: string) {
  const service = join(root, "apps/service");
  await mkdir(service, { recursive: true });
  for (const path of ["package.json", "tsconfig.json", "scripts/comparison-runtime.ts",
    "scripts/harness-benchmark/build.config.ts", "src", "benchmarks/harness/solo",
    "../../pnpm-lock.yaml", "../../packages/contracts/src", "../../packages/contracts/package.json"]) {
    await cp(path, join(service, path), { recursive: true });
  }
  await symlink(resolve("node_modules"), join(service, "node_modules"), "junction");
  return service;
}
