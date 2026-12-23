import { copyFile, stat, utimes } from "node:fs/promises";

// Git rechecks file contents when the cached mtime is at least as recent as
// the index. A newer copy would hide same-tick rewrites of unchanged size.
export async function copyGitIndex(source: string, destination: string) {
  const { atime, mtimeMs } = await stat(source, { bigint: true });
  await copyFile(source, destination);
  // Integer milliseconds round down so the copy cannot narrow Git's recheck window.
  await utimes(destination, atime, Number(mtimeMs) / 1000);
}
