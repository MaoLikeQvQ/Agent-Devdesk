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

// rustup and version managers must see the same roots as the selected executables.
// Keep these separate from secrets, startup scripts and project-controlled overrides.
export function toolHomes(env: NodeJS.ProcessEnv) {
  const roots: Record<string, string> = {};
  if (process.platform !== "darwin" || env.AGENT_DEVDESK_MANAGED !== "1") return roots;
  for (const key of ["CARGO_HOME", "RUSTUP_HOME", "PNPM_HOME", "GOBIN", "GOROOT", "GOPATH", "JAVA_HOME", "PYENV_ROOT"]) {
    const value = env[key];
    if (value && (key === "GOPATH" ? value.split(delimiter) : [value]).every(dir =>
      isAbsolute(dir) && !dir.includes(delimiter) && !/[\r\n]/.test(dir))) roots[key] = value;
  }
  return roots;
}

// Worker and preview processes must not inherit desktop lifecycle flags or tokens.
export function childEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const names = ["HOME", "USER", "SHELL", "LANG", "TMPDIR", "SystemRoot", "TEMP", "TMP", "USERPROFILE"];
  return { ...toolHomes(env), ...Object.fromEntries(names.map(name => [name, env[name]])), PATH: requireCommandPath(env) };
}
