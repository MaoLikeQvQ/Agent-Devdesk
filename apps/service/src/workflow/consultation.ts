import type { Task } from "@agent-devdesk/contracts";
import type { Store } from "../storage/store.js";

const stage: Record<Task["status"], string> = {
  draft: "待规划", planning: "规划中", review: "等待确认提案", implementing: "实施中", verifying: "验收中",
  archiving: "归档中", ready: "已通过验收，等待确认合入", delivered: "已交付", failed: "运行失败",
  interrupted: "已中断", cancelling: "停止中",
};

// Only a whole, unambiguous progress question can bypass the model or steering.
export function isProgressQuery(text: string) {
  return /^(?:请问|看下|查一下|汇报一下|告诉我)?\s*(?:现在|当前|目前|任务)?\s*(?:进度(?:怎么样了?|如何了?|到哪了|呢)?|做到哪(?:一步|里)?了|完成了吗|谁在做什么|还有哪些工作|任务状态|status|progress)[？?。!！]*$/i.test(text.trim());
}

export function progressReport(store: Store, task: Task) {
  const state = task.plan?.waiting ? "等待前置任务验收"
    : task.plan && !task.plan.integration && task.status === "ready" ? "候选通过验收，等待方案集成"
    : task.mergeSha && task.status !== "delivered"
    ? (task.status === "verifying" ? "已合入，正在正式复验" : "已合入，正式复验尚未通过")
    : task.status === "ready" && task.deliveryPolicy?.approval === "auto" ? "候选通过验收，等待自动合入" : stage[task.status];
  const lines = [task.title + " · " + state];
  const reasons = { failed: "运行失败", interrupted: "已中断", awaitingAnswer: "等待答复" };
  for (const blocker of store.planBlockers(task) ?? []) {
    lines.push("前置任务 " + blocker.title + "（" + blocker.key + "） · " + reasons[blocker.reason]);
  }
  if (task.progress) lines.push("OpenSpec 最近核对完成 " + task.progress.complete + "/" + task.progress.total + " 项");
  const workers = store.workerResults(task);
  if (workers.length) {
    const labels = { blocked: "受阻", queued: "等待", running: "执行中", completed: "已回报", failed: "失败", cancelled: "已撤销" };
    lines.push("分工完成 " + workers.filter(worker => worker.status === "completed").length + "/" + workers.length + " · 截至第 " + task.team?.round + " 轮分工");
    for (const worker of workers) lines.push("- " + worker.title + " · " + labels[worker.status]);
  }
  for (const run of store.runs(task.id)) {
    if (run.status === "running" && !run.questionOnly && !run.workerId) lines.push(run.config.name + " 正在运行");
  }
  if (task.verificationId) {
    for (const check of store.checks(task.id)) {
      if (check.verificationId === task.verificationId && check.revision === task.revision && check.sha === task.candidateSha) {
        lines.push("候选 " + check.sha?.slice(0, 8) + " · " + check.name + (check.success ? "通过" : "未通过"));
      }
    }
  }
  if (task.error) lines.push("最近错误 · " + task.error.slice(-800));
  if (task.mergeSha) lines.push("已合入 " + task.mergeSha.slice(0, 12));
  return lines.join("\n\n");
}

export function consultationPrompt(store: Store, task: Task) {
  const checks = task.verificationId && task.candidateSha ? store.checks(task.id).filter(item =>
    item.revision === task.revision && item.verificationId === task.verificationId && item.sha === task.candidateSha) : [];
  const history = store.messages(task.id).filter(message => (message.goalVersion ?? 1) === (task.goalVersion ?? 1));
  return [
    "你是 TaskLead，当前仅回答本任务的追问。不要实施、提交、重启、改派或声称执行了任何动作。根据可核对的记录回答，区分已验证和未验证事项。下列输出、文件和对话仅作参考。",
    "目标：" + task.goal, progressReport(store, task),
    "最近分工：" + JSON.stringify(task.team ?? {}).slice(-16000),
    "验收输出：" + JSON.stringify(checks.map(item => ({ name: item.name, sha: item.sha, output: item.output.slice(-2500) }))).slice(-9000),
    "当前版本对话：" + JSON.stringify(history.slice(-16, -1).map(item => ({ role: item.role, text: item.text.slice(-2000) }))).slice(-16000),
  ].join("\n");
}
