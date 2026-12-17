import { exec } from "./validation-process.js";
import { mkdir, writeFile, readdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { exists } from "../src/engine/engineering.js";

export async function prepareDemo(path = ".demo/project") {
  const root = resolve(path);
  if (await exists(join(root, ".git"))) return root;
  await mkdir(root, { recursive: true });
  if ((await readdir(root)).length)
    throw new Error("验证目录不为空，请选择独立的空目录");
  await exec("git", ["init", "--initial-branch=main", root]);
  await writeFile(
    join(root, "README.md"),
    "# Independent validation project\n\nThis repository has no application implementation. Agent-Devdesk Agents will create the requested application.\n",
  );
  await writeFile(
    join(root, ".gitignore"),
    "node_modules/\ndist/\n.agent-devdesk/\n*.sqlite*\n",
  );
  await writeFile(
    join(root, "package.json"),
    JSON.stringify(
      {
        name: "devdesk-validation-project",
        version: "0.0.0",
        private: true,
        type: "module",
        scripts: { test: "node --test tests/*.test.js" },
      },
      null,
      2,
    ) + "\n",
  );
  await exec("openspec", ["init", "--tools", "none", "--no-animation"], {
    cwd: root,
  });
  await exec("git", ["add", "."], { cwd: root });
  await exec(
    "git",
    [
      "-c",
      "user.name=Agent-Devdesk Validation",
      "-c",
      "user.email=validation@localhost",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "Prepare empty validation environment",
    ],
    { cwd: root },
  );
  return root;
}
