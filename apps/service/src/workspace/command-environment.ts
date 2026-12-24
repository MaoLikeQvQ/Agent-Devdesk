import { delimiter, isAbsolute } from "node:path";
import { AppError } from "../domain/domain.js";

// Empty or relative entries can resolve a tool from the task's writable directory.
export function commandPath(env: NodeJS.ProcessEnv) {
  return (env.PATH ?? "").split(delimiter).filter(entry => isAbsolute(entry)).join(delimiter);
}

export function requireCommandPath(env: NodeJS.ProcessEnv) {
  const path = commandPath(env);
  if (!path) throw new AppError(409, "SESSION_CHECK_PATH", "没有可用的系统命令搜索路径，请检查服务的 PATH");
  return path;
}

// Worker and preview processes must not inherit desktop lifecycle flags or tokens.
export function childEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const names = ["HOME", "USER", "SHELL", "LANG", "TMPDIR", "SystemRoot", "TEMP", "TMP", "USERPROFILE"];
  return { ...Object.fromEntries(names.map(name => [name, env[name]])), PATH: requireCommandPath(env) };
}
