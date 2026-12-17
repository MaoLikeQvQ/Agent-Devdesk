import { randomBytes } from "node:crypto";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Command, InvalidArgumentError, Option } from "commander";
import { chromium } from "playwright";
import { browserAvailability } from "../src/verification/browser-runtime.js";
import { suites, tasks, type TaskId } from "../benchmarks/harness/tasks.js";
import { taskGoal } from "../benchmarks/harness/goal.js";
import { initializeAgentProcessEnvironment } from "../src/engine/agent-environment.js";
import { defaultContext } from "@agent-devdesk/contracts/engine/model-settings.js";
import { git, hash, pinCheck, prepareBuild, runtimeForSample, writeJson } from "./harness-benchmark/checkout.js";
import { serviceConfig } from "../src/engine/config.js";
import { modelCatalog, selectModel } from "./harness-benchmark/models.js";
import { publish } from "./harness-benchmark/publish.js";
import { emptySample, fixedThinking, modelLabel, planRuns, runRecord, suiteName, type FixedThinking, type RunRecord } from "./harness-benchmark/records.js";
import { redactError, runSample, sampleDirectory, seedTask, verifyHarnessLoads } from "./harness-benchmark/sample.js";
import { counts, duration, renderReport } from "./harness-benchmark/scores.js";

const repo = fileURLToPath(new URL("..", import.meta.url));
const output = join(serviceConfig(0).root, "harness-benchmark");
const publicRoot = join(repo, "benchmarks", "harness");
const program = new Command().name("pnpm benchmark").description("运行 Agent-Devdesk 角色基准测试，导出本地结果");

function positiveInteger(text: string) {
  const value = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < 1)
    throw new InvalidArgumentError("请输入正整数");
  return value;
}

program.command("models").description("列出内核中已保存的模型连接").action(() => {
  const models = modelCatalog();
  if (!models.length) { console.log("Agent-Devdesk 尚未保存模型连接"); return; }
  console.table(models.map(model => ({ model: model.modelId, protocol: model.protocol, connection: model.id })));
});

program.command("run").description("使用指定连接运行测试套件，会调用真实模型并消耗额度")
  .requiredOption("--model <model-or-connection>", "指定模型 ID 或连接 ID")
  .option("--label <version>", "指定可公开的版本标签，如 1214")
  .option("--baseline <git-ref>", "用同一个运行时比较旧版角色包")
  .addOption(new Option("--fixed-thinking <level>", "固定所有角色的思考强度").choices(fixedThinking.options))
  .option("--baseline-runtime", "基线同时使用旧版运行时和角色包")
  .addOption(new Option("--suite <suite>", "选择测试套件").choices(suiteName.options).default("mvp"))
  .option("--repeats <count>", "指定重复轮数", positiveInteger, 1)
  .option("--timeout-seconds <seconds>", "每个任务的最长等待秒数", positiveInteger, 900)
  .action(run);

program.command("export").description("将指定的实测批次导出为本地文件")
  .requiredOption("--run <run-id>", "本地批次 ID")
  .option("--reference-run <run-id>", "首次导出时固定同组参照批次")
  .action(async ({ run, referenceRun }: { run: string; referenceRun?: string }) => {
    console.log(await publish(output, publicRoot, run, referenceRun));
    console.log(join(publicRoot, "LEADERBOARD.md"));
  });

try { await program.parseAsync(process.argv); }
catch (error) {
  console.error(error instanceof Error ? error.message : "角色基准测试失败");
  process.exitCode = 1;
}

async function run(opts: {
  model: string; label?: string; baseline?: string; baselineRuntime?: boolean;
  fixedThinking?: FixedThinking; suite: keyof typeof suites; repeats: number; timeoutSeconds: number;
}) {
  const { suite, repeats, fixedThinking: thinking } = opts;
  if (opts.baselineRuntime && !opts.baseline) throw new Error("请同时指定 --baseline <git-ref> 和 --baseline-runtime");
  const checkerSource = join(publicRoot, suite === "modules" ? "check-modules.mjs" : "check.mjs");
  if (opts.timeoutSeconds > 4_294_967) throw new Error("等待时间超过计时器上限");
  const selection = selectModel(opts.model);
  const model = { id: selection.modelId, protocol: selection.protocol, label: opts.label ? modelLabel.parse(opts.label) : null };
  const ids = [...suites[suite]];
  const planned = planRuns(ids, repeats, opts.baseline !== undefined);
  const startedAt = new Date().toISOString();
  const id = startedAt.slice(0, 19).replace(/[-:]/g, "") + "Z-" + randomBytes(4).toString("hex");
  const root = join(output, id);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    delete process.env.AGENT_DEVDESK_TOKEN;
    process.env.OPENSPEC_TELEMETRY = "0";
    initializeAgentProcessEnvironment();
    await mkdir(output, { recursive: true, mode: 0o700 });
    await mkdir(root, { mode: 0o700 });
    if (process.platform !== "win32" && !process.env.TMPDIR) {
      const temporary = join(root, "tmp");
      await mkdir(temporary, { mode: 0o700 });
      process.env.TMPDIR = temporary;
    }
    // Pinned verifiers run outside the repository and still need Playwright.
    await symlink(join(repo, "node_modules"), join(root, "node_modules"), "junction");
    const checker = await pinCheck(checkerSource, join(root, "check.mjs"));
    const regressionChecker = suite === "full"
      ? await pinCheck(join(publicRoot, "check-regression.mjs"), join(root, "check-regression.mjs"))
      : undefined;
    console.log(`${id} · ${model.id} · ${suite} · ${planned.length} 个任务`);
    const build = await prepareBuild(repo, root, opts.baseline, opts.baselineRuntime);
    const { candidate, baseline, runtime, teamHarness, soloHarness, baselineHarness } = build;
    const preflight = join(root, "preflight");
    const activeApi = await runtimeForSample(build, join(preflight, "current"), false);
    await verifyHarnessLoads(activeApi, join(preflight, "current"), selection);
    await verifyHarnessLoads(activeApi, join(preflight, "solo"), selection, build.solo);
    if (baseline) {
      const baselineDirectory = join(preflight, "baseline");
      await verifyHarnessLoads(await runtimeForSample(build, baselineDirectory, true), baselineDirectory, selection);
    }
    controller.signal.throwIfAborted();

    // Fail early if required browser tools are unavailable, before using the model.
    const browser = await chromium.launch({ channel: browserAvailability().browserRuntime ?? undefined });
    const browserVersion = browser.version();
    await browser.close();
    const gitVersion = (await git(repo, "--version")).match(/^git version (\S+)/)?.[1];
    if (!gitVersion) throw new Error("无法识别 Git 版本");
    const environment = { node: process.version, platform: process.platform, arch: process.arch, git: gitVersion, browser: browserVersion };
    const digest = hash(JSON.stringify([ids.map(task => [task, tasks[task], taskGoal(task)]), checker.digest,
      ...(regressionChecker ? [regressionChecker.digest] : [])]));
    const batch: RunRecord = runRecord.parse({
      format: 1, id, origin: "live", suite, suiteDigest: digest, tasks: ids, repeats, startedAt,
      state: "running", finishedAt: null, model, environment, settings: { ...defaultContext, thinking: thinking ?? "low" },
      candidate, baseline, runtime, baselineRuntime: build.baselineRuntime, teamHarness, soloHarness, baselineHarness, runs: planned.map(emptySample),
    });
    const reportPath = join(root, "report.md");
    const persist = async () => {
      await writeJson(join(root, "run.json"), runRecord.parse(batch));
      await writeFile(reportPath, renderReport(batch));
    };
    await persist();
    const seeds = new Map<TaskId, Awaited<ReturnType<typeof seedTask>>>();
    try {
      for (const [index, key] of planned.entries()) {
        if (controller.signal.aborted) break;
        const prefix = `[${index + 1}/${planned.length}] ${key.task} ${key.variant} · 第 ${key.repeat} 轮`;
        console.log(prefix);
        const directory = sampleDirectory(root, key);
        await mkdir(directory, { recursive: true });
        try {
          let seed = seeds.get(key.task);
          if (!seed) {
            seed = await seedTask(join(root, "seeds", key.task), key.task, checker);
            seeds.set(key.task, seed);
          }
          const api = await runtimeForSample(build, directory, key.variant === "baseline");
          batch.runs[index] = await runSample({
            api, root: directory, seed, key, model: selection, fixedThinking: thinking, signal: controller.signal,
            timeoutMs: opts.timeoutSeconds * 1000, checker, regressionChecker, soloHarness: build.solo,
            onProgress: elapsedMs => console.log(`${prefix} · 已运行 ${duration(elapsedMs)} 秒`),
          });
        } catch (error) {
          batch.runs[index] = { ...emptySample(key), status: controller.signal.aborted ? "cancelled" : "failed", reason: "driver_error" };
          await writeFile(join(directory, "driver.log"), redactError(error, selection));
        }
        const result = batch.runs[index]!;
        console.log(`${prefix} · ${result.status} · ${duration(result.elapsedMs)} s · ${result.tokens?.total ?? "—"} tokens`);
        await persist();
      }
    } finally {
      batch.state = controller.signal.aborted || batch.runs.some(sample => sample.status === "pending") ? "interrupted" : "finished";
      batch.finishedAt = new Date().toISOString();
      for (const item of batch.runs) if (item.status === "pending") item.status = "not_run";
      await persist();
      console.log(`通过 ${counts(batch.runs)} · ${reportPath}`);
      if (batch.runs.some(item => item.status !== "passed")) process.exitCode = controller.signal.aborted ? 130 : 1;
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
