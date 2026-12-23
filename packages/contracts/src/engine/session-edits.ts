import type { FileChange, FileDiff } from "../index.js";

export type EditMode = "ask" | "smart" | "full";
export type EditStatus = "running" | "completed" | "stopped" | "failed" | "proposed" | "interrupted";
export interface EditRun {
  id: string;
  messageId: string;
  startedAt: string;
  endedAt?: string;
  status: EditStatus;
  reason?: string;
  files: (FileChange & { undone?: boolean })[];
  checks: { traceId?: string; command: string; success: boolean; exitCode: number }[];
}
export interface SessionEdits {
  mode: EditMode;
  runs: EditRun[];
  files: FileChange[];
  pending?: { id: string; runId: string; kind: "edit" | "create" | "command"; path?: string; command?: string; preview?: FileDiff; reason?: string };
}
export type EditAction = { action: "mode"; mode: EditMode }
  | { action: "decide"; id: string; allow: boolean }
  | { action: "undo"; runId: string; path?: string };
