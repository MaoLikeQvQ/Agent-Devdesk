/** One human-operated PTY in a currently visible project conversation. */
export type TerminalScope = { projectId: string; sessionId: string; runtimeId?: string };
export type TerminalProfile = "shell" | "pi";
export type TerminalSize = { cols: number; rows: number };
export type TerminalTarget = {
  taskId: string | null;
  revision: number;
  title: string;
  /** Display only. Clients must never supply this as a working directory. */
  cwd: string;
};
export type TerminalOpen = {
  scope: TerminalScope;
  taskId: string | null;
  revision: number;
  profile: TerminalProfile;
  size: TerminalSize;
  confirmed: true;
};
export type TerminalHandle = {
  id: string;
  program: string;
  target: TerminalTarget;
};
export type TerminalControl = { sequence: number; data?: string; size?: TerminalSize };
export type TerminalOutput = {
  /** Acknowledge the cursor on the next read only after the renderer consumed output. */
  cursor: number;
  output: string;
  exit?: { exitCode: number; signal?: number };
};
