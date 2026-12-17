export type WorkerResult = {
  status: "completed" | "blocked" | "failed";
  summary: string;
};
export type WorkerAssignment = {
  id: string;
  assignmentId?: string;
  goalRevision?: number;
  shell?: boolean;
  title: string;
  goal: string;
  assignment?: string;
  acceptanceCriteria?: string[];
  expectedArtifacts?: string[];
  skillIds?: string[];
  /** Optional on dispatch. Resolved against the Worker role when the worker starts. */
  thinkingLevel?: import("./roles.js").Role["thinkingLevel"];
  dependsOn: string[];
  /** Repository-relative files or subtrees. An empty list is read-only. A single "." means exclusive worktree access. */
  writePaths: string[];
  status: "queued" | "running" | WorkerResult["status"] | "cancelled";
  runId?: string;
  evidence?: string;
};
export type TaskTeam = { round: number; workers: WorkerAssignment[] };
