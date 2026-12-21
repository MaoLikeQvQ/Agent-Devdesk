import type { PlanBlocker, Task } from "@agent-devdesk/contracts";
import { activeStates } from "./domain.js";

// Use the complete snapshot, including tasks outside the current board filter.
export function planBlockers(tasks: Task[], pending: string[]) {
  const awaiting = new Set(pending);
  const members = new Map<string, Task>();
  const blockers = new Map<string, PlanBlocker[]>();
  for (const task of tasks) {
    if (task.plan) members.set([task.projectId, task.plan.id, task.plan.key].join("/"), task);
  }
  for (const task of tasks) {
    if (task.status !== "review" || !task.plan?.waiting) continue;
    const found: PlanBlocker[] = [];
    const keys = new Set(task.plan.dependsOn);
    // Set iteration visits newly added ancestors once, including shared dependencies.
    for (const key of keys) {
      const member = members.get([task.projectId, task.plan.id, key].join("/"));
      if (!member) continue;
      const { id, title, status } = member;
      if (status === "failed" || status === "interrupted") {
        found.push({ id, key, title, reason: status });
      } else if (activeStates.has(status) && awaiting.has(id)) {
        found.push({ id, key, title, reason: "awaitingAnswer" });
      } else if (status === "review" && member.plan?.waiting) {
        for (const parent of member.plan.dependsOn) keys.add(parent);
      }
    }
    if (found.length) blockers.set(task.id, found);
  }
  return blockers;
}
