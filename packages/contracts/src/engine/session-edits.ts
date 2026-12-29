import type { FileChange, FileDiff } from "../index.js";

export type EditMode = "ask" | "smart" | "full";
export type WorkspaceMode = "shared" | "isolated";
export interface WorkspaceWorker {
  name: string;
  paths: string[];
  status: "running" | "completed" | "failed" | "interrupted";
}
export type EditStatus = "running" | "completed" | "stopped" | "failed" | "proposed" | "interrupted";
export interface EditRun {
  id: string;
  messageId: string;
  startedAt: string;
  endedAt?: string;
  status: EditStatus;
  branch?: string;
  verification?: "current" | "stale" | "unchecked";
  workers?: WorkspaceWorker[];
  reason?: string;
  files: (FileChange & { undone?: boolean })[];
  checks: { traceId?: string; command: string; success: boolean; exitCode: number }[];
}
export interface SessionEdits {
  mode: EditMode;
  workspaceMode?: WorkspaceMode;
  runs: EditRun[];
  files: FileChange[];
  pending?: { id: string; runId: string; kind: "edit" | "create" | "command"; path?: string; command?: string; preview?: FileDiff; reason?: string };
}
export type EditAction = { action: "mode"; mode: EditMode }
  | { action: "workspace"; workspaceMode: WorkspaceMode }
  | { action: "decide"; id: string; allow: boolean }
  | { action: "undo"; runId: string; path?: string };

export type GitLayer = "staged" | "unstaged";
export interface GitWorkspaceFile {
  path: string;
  staged?: string;
  unstaged?: string;
  untracked?: boolean;
  conflict?: boolean;
}
export interface GitWorkspace {
  branch: string | null;
  head: string | null;
  files: GitWorkspaceFile[];
  omitted: number;
}
