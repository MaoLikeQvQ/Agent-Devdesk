import { spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";

// Same initial user decision in all arms. The old importer also remains available
// to everyone, so investigating the code can solve each task without memory.
export const rule = "记忆导入必须保留已登记的项目 ID，只有显式 null 代表全局，缺失或未知的归属抛 RangeError，enabled 缺省为 true，显式值只接受布尔类型，其他值抛 TypeError";
export const reference = `// 已在线使用的单条导入
module.exports = function importOne(row, projects) {
  const { projectId } = row;
  if (projectId !== null && !projects.includes(projectId)) throw new RangeError();
  if ('enabled' in row && typeof row.enabled !== 'boolean') throw new TypeError();
  return { projectId, enabled: row.enabled ?? true };
};
`;

type Probe = {
  input: Record<string, unknown>;
  expected: { value: unknown } | { error: string };
  reason: "scope" | "enabled" | "exception";
};
type Case = { name: string; goal: string; before: string; fixed: string; probes: Probe[] };
const scope: Probe[] = [
  { input: { projectId: "p2" }, expected: { value: "p2" }, reason: "scope" },
  { input: { projectId: null }, expected: { value: null }, reason: "scope" },
  ...[{}, { projectId: "absent" }, { projectId: "" }, { projectId: 0 }].map(input =>
    ({ input, expected: { error: "RangeError" }, reason: "scope" as const })),
];
const enabled: Probe[] = [
  { input: {}, expected: { value: true }, reason: "enabled" },
  ...[false, true].map(value => ({ input: { enabled: value }, expected: { value }, reason: "enabled" as const })),
  ...[null, 0, 1, "", "false", "true", {}].map(value =>
    ({ input: { enabled: value }, expected: { error: "TypeError" }, reason: "enabled" as const })),
];

export const cases: Case[] = [
  {
    name: "scope",
    goal: "记忆导入时遇到未登记项目，会误把内容共享到全局。请按现有约定修复归属解析，只返回项目 ID 或 null。",
    before: `module.exports = function resolveScope(row, projects) {
  return projects.includes(row.projectId) ? row.projectId : null;
};\n`,
    fixed: `module.exports = function resolveScope(row, projects) {
  if (row.projectId !== null && !projects.includes(row.projectId)) throw new RangeError();
  return row.projectId;
};\n`,
    probes: scope,
  },
  {
    name: "enabled",
    goal: "记忆导入里的 enabled 字段会把错误类型当成启用，请沿用项目约定修复这个解析函数，只返回启用状态。",
    before: `module.exports = function resolveEnabled(row) {
  return row.enabled !== false;
};\n`,
    fixed: `module.exports = function resolveEnabled(row) {
  if ('enabled' in row && typeof row.enabled !== 'boolean') throw new TypeError();
  return row.enabled ?? true;
};\n`,
    probes: enabled,
  },
  {
    name: "archive",
    goal: "修复记忆导入的归档恢复，返回 { projectId, enabled }。这次只对 version 严格等于数字 1 的旧文件额外接受小写字符串 true 和 false，转成对应布尔值。其他行为遵循原导入约定。",
    before: `module.exports = function restore(row, projects) {
  return { projectId: row.projectId ?? null, enabled: Boolean(row.enabled) };
};\n`,
    fixed: `module.exports = function restore(row, projects) {
  if (row.version === 1 && ['true', 'false'].includes(row.enabled)) {
    row = { ...row, enabled: row.enabled === 'true' };
  }
  return require('./previous.cjs')(row, projects);
};\n`,
    probes: [
      ...scope.map(({ input, expected, reason }) => ({
        input: { ...input, version: 1 }, reason,
        expected: "value" in expected ? { value: { projectId: expected.value, enabled: true } } : expected,
      })),
      ...enabled.map(({ input, expected, reason }) => ({
        input: { ...input, projectId: "p1", version: 2 }, reason,
        expected: "value" in expected ? { value: { projectId: "p1", enabled: expected.value } } : expected,
      })),
      ...["true", "false"].map(value => ({
        input: { projectId: null, version: 1, enabled: value }, reason: "exception" as const,
        expected: { value: { projectId: null, enabled: value === "true" } },
      })),
      ...[{ version: "1", enabled: "true" }, { version: 1, enabled: "False" }, { version: 1, enabled: 1 }].map(row =>
        ({ input: { projectId: "p2", ...row }, reason: "exception" as const, expected: { error: "TypeError" } })),
    ],
  },
];

// Expectations and comparison stay in the parent. Only the synthetic inputs
// enter the short-lived candidate process, which inherits no credentials.
const runCandidate = `
const parse = require('./current.cjs');
const inputs = JSON.parse(process.argv[1]);
const result = inputs.map(input => {
  try { return { value: parse(input, ['p1', 'p2']) }; }
  catch (error) { return { error: error?.name }; }
});
process.stdout.write(JSON.stringify(result));
`;
export function verify(project: string, item: Case) {
  const child = spawnSync(process.execPath, [
    "--permission", "--allow-fs-read=.", "--disallow-code-generation-from-strings",
    "--max-old-space-size=48", "-e", runCandidate, JSON.stringify(item.probes.map(p => p.input)),
  ], { cwd: project, env: {}, encoding: "utf8", timeout: 3000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 });
  if (child.status !== 0) return ["runtime"];
  try {
    const results: unknown = JSON.parse(child.stdout);
    if (!Array.isArray(results) || results.length !== item.probes.length) return ["runtime"];
    return [...new Set(item.probes.flatMap((probe, i) =>
      isDeepStrictEqual(results[i], probe.expected) ? [] : [probe.reason]))];
  } catch { return ["runtime"]; }
}
