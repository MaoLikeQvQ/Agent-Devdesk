// Run in apps/service with node --import tsx scripts/knowledge-benchmark.ts.
// All writes are confined to a new temporary project. No model or browser is involved.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { AgentFactory } from "../src/engine/agents.js";
import { serverConfig } from "../src/engine/config.js";
import { KnowledgeService } from "../src/engine/knowledge.js";
import { MemoryService } from "../src/engine/memory.js";
import { Store } from "../src/engine/store.js";

const size = 10_000;
const repeats = 20;
const id = (n: number) => "KB" + String(n).padStart(5, "0");

// Synthetic source material independent of the questions and expected evidence below.
const documents = new Map([
  [172, "任务恢复检查\n候选提交或检查配置有变化时，必须重新验证对应检查项。"],
  [2495, "离线模式\n断网时仍可查看本机索引的原文，无法请求远程模型。"],
  [5123, "版本冲突\n两个窗口同时编辑同一条记录时，旧版本的更新被拒绝。"],
  [7321, "工作区删除\n移除工程登记后保留历史数据库，移除登记不会擦除资料。"],
  [9664, "模型用量\n若供应商未报告令牌消耗，应显示未知，不能推断为零。"],
]);
const faq = [
  ["项目备份默认保留多久？", "默认保留七天。"],
  ["默认构建平台是什么？", "默认只构建 Linux。"],
  ["支持同时打开多少个窗口？", "最多四个。"],
  ["测试工件由谁清理？", "由管理员清理。"],
  ["工作区导出采用哪种格式？", "导出为 ZIP 文件。"],
] as const;
const modules = ["任务", "通知", "桌面", "搜索", "工作区", "模型", "会话", "备份", "构建", "版本"];
const actions = ["启动", "取消", "重试", "迁移", "恢复", "合入", "配置", "检查", "导出", "更新"];
function section(n: number) {
  const subject = modules[n % modules.length] + actions[Math.floor(n / 10) % actions.length];
  const fallback = `${subject}记录\n模块 ${n % 73} 的${subject}操作由值班人员复核。检查批次 ${n}，请核对操作前后的状态及来源。\n` +
    `执行说明见 src/features/unit_${n % 73}/entry.ts，环境为${n % 2 ? "测试" : "预览"}环境。仅适用于该批次。`;
  return `# ${id(n)} ${documents.get(n) ?? fallback}\n`;
}

// Freeze the oracle before indexing. Search success requires a specific fragment
// and content, not the mere presence of hits. Empty queries also include distractors.
type Trial = { group: string; q: string; expected?: [number, string] };
const cases: Trial[] = [
  { group: "中文问句", q: "任务恢复后候选提交有变化时要重新验证吗？", expected: [172, "重新验证对应检查项"] },
  { group: "中文问句", q: "断网时能否查看本机索引的原文？", expected: [2495, "无法请求远程模型"] },
  { group: "中文问句", q: "两个窗口同时编辑如何处理版本冲突？", expected: [5123, "旧版本的更新被拒绝"] },
  { group: "中文问句", q: "移除工程登记后历史数据库怎么办？", expected: [7321, "保留历史数据库"] },
  { group: "中文问句", q: "供应商未报告模型用量应该显示什么？", expected: [9664, "显示未知"] },
  { group: "同义改写", q: "暂停后换了代码再继续，旧测试还能算数吗？", expected: [172, "重新验证对应检查项"] },
  { group: "同义改写", q: "没有网络连接，还能读本机文档吗？", expected: [2495, "断网"] },
  { group: "同义改写", q: "多端并发修改会覆盖别人保存的记录吗？", expected: [5123, "更新被拒绝"] },
  { group: "同义改写", q: "从项目列表里删掉后，以往资料还在吗？", expected: [7321, "保留历史数据库"] },
  { group: "同义改写", q: "模型没回传 token 数，可不可以按 0 计算？", expected: [9664, "不能推断为零"] },
  ...["如何计算海拔高度？", "怎么种植向日葵？", "旅行报销需要哪些证明？",
    "构建服务支持冰岛语吗？", "任务通知是否兼容腕表？"].map(q => ({ group: "无依据", q })),
];
const trials: Trial[] = [
  ...cases.slice(0, 5).map(({ expected }) => ({ group: "精确编号", q: id(expected![0]), expected })),
  ...cases,
];

function project(root: string) {
  const config = serverConfig(join(root, "repo"), join(root, "db"), 0);
  const store = new Store(join(config.dataDir, "runtime.sqlite"));
  const memory = new MemoryService(join(config.dataDir, "memory.sqlite"), config.globalMemoryFile!);
  const factory = new AgentFactory(config, store);
  const service = new KnowledgeService(config, store, factory, memory);
  return { service, async close() {
    service.close();
    memory.close();
    store.close();
    factory.modelSettingsStore.close();
    await factory.modelTransport.close();
  } };
}

async function seed(root: string) {
  const dir = join(root, "repo", "docs");
  mkdirSync(dir, { recursive: true });
  const n = size - faq.length;
  for (let start = 1; start <= n; start += 100) {
    const sections = Array.from({ length: Math.min(100, n - start + 1) }, (_, i) => section(start + i));
    writeFileSync(join(dir, `part-${start}.md`), sections.join("\n"));
  }
  const { service, close } = project(root);
  try {
    const start = performance.now();
    service.documents.sync({ path: "docs", action: "sync", roles: ["main"] });
    for (const [title, content] of faq) {
      service.manage({ action: "create", kind: "qa", title, content, topic: "项目问答", roles: ["main"], tags: [] });
    }
    const count = service.index.db.prepare("SELECT count(*) FROM knowledge_fts").pluck().get();
    if (count !== size || service.documents.list()[0]?.indexed !== n) throw new Error("知识片段数量与样本不符");
    return performance.now() - start;
  } finally { await close(); }
}

function stats(times: number[]) {
  const sorted = [...times].sort((a, b) => a - b);
  const quantile = (p: number) => +sorted[Math.ceil(sorted.length * p) - 1].toFixed(2);
  return { samples: times.length, p50Ms: quantile(0.5), p95Ms: quantile(0.95) };
}

async function benchmark(root: string) {
  const indexMs = Math.round(await seed(root));
  const open: number[] = [], first: number[] = [];
  for (const { q } of trials) {
    const start = performance.now();
    const current = project(root);
    try {
      const ready = performance.now();
      current.service.search({ q });
      first.push(performance.now() - ready);
      open.push(ready - start);
    } finally { await current.close(); }
  }
  const { service, close } = project(root);
  try {
    const checks = trials.map(({ q, group, expected }) => {
      const hits = service.search({ q }).hits;
      const rank = expected ? hits.findIndex(h => h.title.startsWith(id(expected[0]) + " ") && h.content.includes(expected[1])) + 1 : null;
      return { group, q, expected: expected ? id(expected[0]) : null, rank: rank || null,
        ok: expected ? !!rank && rank <= 5 : hits.length === 0, firstHit: hits[0]?.title ?? null };
    });
    const timings = new Map<string, number[]>();
    const all: number[] = [];
    for (let round = 0; round < repeats; round++) {
      for (let index = 0; index < trials.length; index++) {
        const { q, group } = trials[(index + round) % trials.length];
        const start = performance.now();
        service.search({ q });
        const ms = performance.now() - start;
        all.push(ms);
        if (!timings.has(group)) timings.set(group, []);
        timings.get(group)!.push(ms);
      }
    }
    const warm = Array.from(timings, ([group, values]) => {
      const tests = checks.filter(item => item.group === group);
      return { group, ...stats(values), passed: tests.filter(item => item.ok).length, total: tests.length };
    });
    // Check direct answers and no-answer behaviour separately from search.
    const references = ["七天", "Linux", "四个", "管理员", "ZIP"];
    const questions = [...faq.map(([q], i) => ({ q, expected: references[i] })),
      ...cases.filter(test => !test.expected).map(test => ({ q: test.q, expected: "" }))];
    const answers = [];
    for (const { q, expected } of questions) {
      const answer = await service.ask({ q }, new AbortController().signal);
      const ok = expected ? answer.mode === "direct" && answer.parts.some(part =>
        part.text.includes(expected) && part.citations.some(ref => answer.hits.some(hit =>
          hit.id === ref && hit.title === q && hit.content.includes(expected))))
        : !answer.parts.length && answer.mode === "empty";
      answers.push({ q, expected: expected || null, mode: answer.mode, ok });
    }
    if (service.status().usage.length) throw new Error("离线基准意外产生模型调用");
    console.log(JSON.stringify({
      runtime: [process.version, process.platform, process.arch], fragments: size, indexMs,
      scope: "KnowledgeService.search 同步调用，不含 HTTP、浏览器绘制、防抖或模型耗时。冷态仅重新打开工程数据库，未清空操作系统缓存。",
      oracle: "核对前五项的目标编号及原文。无依据题严格要求零结果。问答独立核对原文结论、引用与空结果。",
      cold: { reopen: stats(open), firstSearch: stats(first) }, warm, overallWarm: stats(all),
      searchFailures: checks.filter(c => !c.ok), answers,
    }, null, 2));
  } finally { await close(); }
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "devdesk-knowledge-benchmark-")));
try { await benchmark(root); }
finally { rmSync(root, { force: true, recursive: true }); }
