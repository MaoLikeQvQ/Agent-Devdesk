// Public snapshots carry controlled identifiers and reasons only. Raw output stays in LocalCommands.
export type CheckKind = "typecheck" | "test" | "build" | "lint" | "diff" | "status";
export type CheckDefinition = { key: string; kind: CheckKind; dependsOn: string[] };
export type CheckResult = "success" | "failed" | "timeout" | "interrupted" | "stopped";
export type CheckState = CheckResult | "waiting" | "approval" | "starting" | "running" | "unconfirmed" | "skipped" | "notRun";
export type CheckReason = "dependency" | "approval" | "paused" | "stopped" | "denied" | "permission" | "workspace" | "inputs" | "evidence" | "identity" | "restart" | "busy" | "manual" | "notGit" | "unavailable";
export type CheckAttempt = {
  id: string; sequence: number; state: CheckResult | "starting" | "running" | "unconfirmed";
  startedAt?: number; lastProgressAt?: number; endedAt?: number; timeoutMs: number;
  exitCode?: number; tests?: number; validity: "valid" | "stale" | "unknown"; reason?: CheckReason;
};
export type CheckStep = CheckDefinition & { state: CheckState; reason?: CheckReason; attempts: CheckAttempt[]; retryable: boolean };
export type CheckPlan = {
  id: string; messageId: string; version: number; createdAt: number;
  intent: "active" | "paused" | "stopped" | "denied";
  reason?: CheckReason; steps: CheckStep[];
  report: { completed: number; total: number; passed: boolean; tests?: number; counts: Partial<Record<CheckState, number>> };
};
export type CheckControl = { planId: string; version: number; operationId: string; action: "pause" | "resume" | "stop" | "approve" | "deny" | "retry"; step?: string };
