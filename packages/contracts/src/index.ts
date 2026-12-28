import type { SessionTrace } from "./engine/trace.js";
export type * from "./delivery.js";
import type { Role, RoleId, RoleSources } from "./roles.js";
export type * from "./roles.js";
export type * from "./orchestration.js";
export type * from "./previews.js";
export * from "./resources.js";
export * from "./pi-capabilities.js";
export * from "./media.js";
export * from "./terminal.js";
export * from "./web-access.js";
export type Status = "draft" | "planning" | "review" | "implementing" | "verifying" | "archiving" | "ready" | "delivered" | "failed" | "interrupted" | "cancelling";
export type BrowserRuntime = "chromium" | "chrome" | "msedge";
export type BrowserStep = { kind: "goto" | "click" | "fill" | "text" | "exactText" | "visible"; selector?: string; value?: string };
export type ProjectFolder = { path: string; name: string };
export type ProjectFolderListing = { folder: ProjectFolder; parent: string | null; folders: ProjectFolder[] };
export type Project = { id: string; name: string; path: string; branch: string };
export type DeliveryPolicy = { approval: "auto" | "human"; evidenceRequired: true };
export type Verification = "web" | "non_application";
export type PlanBlocker = {
  id: string; key: string; title: string; reason: "failed" | "interrupted" | "awaitingAnswer";
};
export type Task = {
  workspaceMode?: import("./engine/session-edits.js").WorkspaceMode;
  recoveryState?: "retrying" | "blocked";
  previousWorktree?: string;
  plan?: {
    id: string; title: string; key: string; dependsOn: string[]; integration: boolean; waiting: boolean;
    inputIntent?: string; inputSha?: string; deliveredIn?: string;
  };
  deliveryPolicy?: DeliveryPolicy;
  verification?: Verification;
  mergeApproval?: { source: "policy" | "workbench"; candidateSha: string; verificationId: string; revision: number; goalVersion: number; at: string };
  originMainSessionId?: string;
  team?: import("./orchestration.js").TaskTeam;
  worktreeBranch?: string;
  prototypeContext?: string;
  goalVersion?: number;
  goalHistory?: GoalSnapshot[];
  id: string; projectId: string; title: string; goal: string; status: Status; revision: number; createdAt: string; updatedAt: string;
  testCommand?: string; previewCommand?: string; browserSteps?: BrowserStep[];
  baseSha?: string; targetBranch?: string; worktree?: string; changeId?: string; planHash?: string; candidateSha?: string;
  archivePath?: string; mergeSha?: string; error?: string; resumeAt?: "plan" | "implement" | "verify"; mergeIntent?: string; verificationId?: string;
  reviewHeadSha?: string;
  initialConfigHash?: string; completedTasksHash?: string;
  progress?: { total: number; complete: number; remaining: number };
};
export type ExternalReview = {
  baseSha?: string;
  headSha?: string;
  /** A changed checkout can be eligible for review without permitting edits. */
  blocked?: boolean;
  eligible: boolean;
  reason?: string;
  progress?: Task["progress"];
  snapshot?: string;
  revision: number;
  goalVersion: number;
  updatedAt: string;
};
export type ExternalReviewInput = Pick<ExternalReview, "revision" | "goalVersion" | "updatedAt"> & {
  snapshot: string;
  confirmed: true;
};
export type TrashedTask = Task & { deletedAt: string };
export type TaskTrashRequest = {
  action: "trash" | "restore" | "purge";
  targets: { id: string; goalVersion: number; deletedAt?: string }[];
  confirmed?: boolean;
};
export type GoalSnapshot = Pick<Task, "goal" | "title" | "revision" | "worktree" | "worktreeBranch" | "changeId" | "candidateSha" | "baseSha" | "verificationId" | "archivePath" | "team" | "prototypeContext"> & { version: number; replacedAt: string };
export type ModelProtocol = "openai-completions" | "openai-responses" | "anthropic-messages";
export type ModelPricing = { input: number; output: number; cacheRead?: number; cacheWrite?: number };
export type ModelPriceLookup = {
  match?: { provider: string; modelId: string; pricing: ModelPricing };
  fetchedAt?: number;
  stale: boolean;
};
export type ModelSettings = { protocol: ModelProtocol; baseUrl: string; modelId: string; contextWindow?: number | null; costProtection?: boolean; hasKey: boolean; pricing?: ModelPricing };
export type UsageSummary = {
  totalTokens: number; todayTokens: number; estimatedUsd: number | null; todayEstimatedUsd: number | null; unpricedTokens: number;
};
export type ModelConnection = ModelSettings & { id: string; name: string };
export type Skill = { id: string; name: string; path: string };
export type ExternalSkill = Skill & {
  scope: "global" | "project";
  sources: ("claude" | "codex" | "shared" | "xdg")[];
  description: string;
  loaded: boolean;
  available: boolean;
};
export type SkillDiscovery = { skills: ExternalSkill[]; version: string; partial: boolean };
export type Run = { effectiveThinkingLevel?: Role["thinkingLevel"]; questionOnly?: boolean; actor?: "TaskLead" | "Worker"; workerId?: string; id: string; taskId: string; role: RoleId; status: "running" | "completed" | "blocked" | "failed" | "interrupted"; startedAt: string; endedAt?: string; summary?: string; config: Role; model?: string;
  fieldSources?: RoleSources; connectionName?: string; protocol?: ModelProtocol; sessionId?: string;
  skills?: Skill[]; revision?: number; verificationId?: string;
};
export type Check = { delivery?: import("./delivery.js").DeliveryVersion; id: string; taskId: string; kind: "test" | "browser" | "review"; name: string; success: boolean; output: string; sha?: string; screenshot?: string; revision?: number; verificationId?: string; runId?: string; exitCode?: number };
export type TaskEvent = { seq: number; taskId: string; kind: string; role?: RoleId; text: string; data?: unknown; createdAt: string };
export type FileDiff = { diff: string; truncated?: boolean };
export type FileChange = { path: string; added?: number; deleted?: number; untracked?: boolean; undoVersion?: string };
export type AttachmentUpload = { name: string; data: string };
export type Attachment = {
  id: string; name: string; mimeType: string; size: number; status: "image" | "text" | "excerpt" | "stored";
};
export type TaskMessage = { questionOnly?: boolean; goalVersion?: number; attachments?: Attachment[]; id: string; runId?: string; taskId: string; role: string; text: string; createdAt: string };
export type TaskQuestion = { id: string; taskId: string; runId: string; role: RoleId; text: string; status: "pending" | "answered" | "cancelled"; createdAt: string };
export type Proposal = { revision: number; approvedAt?: string; baseSha?: string; targetBranch?: string; files: { path: string; content: string }[] };
export type SessionPreferences = Pick<Role, "connectionId" | "thinkingLevel">;
export type ChatSession = {
  nameVersion?: number; nameIsManual?: boolean; archived?: boolean;
  id: string; name: string; createdAt: string; updatedAt: string;
} & ({ target: "main"; projectId: string | null; taskId: null; preferences?: SessionPreferences }
  | { target: "task"; projectId: string; taskId: string });
export type MainActivity = { progressText?: string; interrupted?: boolean; retry?: string; trace?: SessionTrace[]; preview?: { action: "start" | "stop" | "restart" | "prototype"; text: string }; stream?: string; startedAt: string; tools: string[]; total?: number };
export type MainMessage = {
  id: string; sessionId: string; role: "user" | "assistant" | "system"; text: string; createdAt: string; taskId?: string;
  activity?: MainActivity; attachments?: Attachment[];
};
export type ScopeItem = { verification?: Verification; title: string; goal: string; criteria: string[] };
export type PlanItem = ScopeItem & { key: string; dependsOn: string[]; independentOutcome?: string };
export type TaskScope = ScopeItem & { id: string; tasks?: PlanItem[] };
export type TaskDraft = Proposal & { workspaceMode?: Task["workspaceMode"]; verification?: Verification; prototypeContext?: string; id: string; summary: string };
export type SessionProposal = TaskDraft & { tasks?: (TaskDraft & { key: string })[] };
export type MainLive = {
  sessionId: string; startedAt: string; delta?: string; offset?: number; truncateTo?: number; trace?: SessionTrace; done?: boolean;
};
export type ChatCandidate = { name: string; path: string; workspace: string } | { id: string; name: string; description: string };
export type QueuedMessage = { id: string; text: string; attachments?: Attachment[]; references?: import("./engine/contracts.js").ChatReference[] };
export type SessionModelContext = {
  modelId: string;
  contextTokens: number;
  peakContextTokens: number;
  contextWindow: number | null;
};
export type SessionStats = {
  turns: number;
  steps: number;
  toolCalls: number;
  totalDurationMs: number;
  lastTurnDurationMs?: number;
  activeTurnStartedAt?: string;
  tokens: {
    total: number;
    uncachedInput: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
    reasoning?: number;
    cacheHitRate: number | null;
    estimatedUsd: number | null;
    cacheSavedUsd: number | null;
  };
  context: {
    modelId: string;
    contextWindow: number;
    threshold?: number | null;
    longContextLimit?: number | null;
    currentTokens: number;
    estimated?: boolean;
    breakdown?: import("./engine/session-context.js").SessionContext["breakdown"];
    compactable?: boolean;
    peakTokens: number;
    lastStep?: {
      cacheRead: number;
      newInput: number;
      output: number;
      outputTokensPerSecond?: number;
      cacheReuseRate: number | null;
    };
    previousModels?: SessionModelContext[];
  };
};
export type MainDetail = {
  browserHandoffId?: string;
  queued?: QueuedMessage[];
  defaults?: Pick<Role, "modelId" | "thinkingLevel">;
  session: ChatSession; messages: MainMessage[]; scope?: TaskScope; proposal?: SessionProposal;
  busy?: "chat" | "plan" | "confirm" | "compact"; activity?: MainActivity; error?: string;
  stats?: SessionStats;
};
export type BoardTask = Task & {
  planBlockers?: PlanBlocker[];
  activity?: {
    workers?: { total: number; completed: number; failed: number; blocked: number; running: number; cancelled: number };
    agents: { runId?: string; role: RoleId; name: string; running: boolean; startedAt: string }[];
    latest?: string; passed: number; failed: boolean;
  };
};
export type RecentEngineSession = {
  id: string; projectId: string; engineProjectId: string; target: "main" | "task"; name: string; lastMessageAt: string;
};
export type RecentSession = { id: string; lastMessageAt: string } | RecentEngineSession;
export type Snapshot = {
  recentSessions?: RecentSession[];
  sessions: ChatSession[]; busySessionIds?: string[]; emptySessionIds?: string[];
  projects: Project[]; tasks: BoardTask[]; skills: Skill[]; roles: Role[]; model: ModelSettings; connections: ModelConnection[];
  usage?: UsageSummary; chromiumInstalled?: boolean; browserRuntime?: BrowserRuntime | null; defaultConnectionId?: string | null; awaitingAnswerTaskIds?: string[];
};
export type DeliveryStage = "queued" | "resolving" | "refreshing" | "merging";
export type TaskDetail = { deliveryStage?: DeliveryStage; planBlockers?: PlanBlocker[]; workerResults?: import("./orchestration.js").WorkerAssignment[]; rechecking?: boolean; task: Task; runs: Run[]; events: TaskEvent[]; messages: TaskMessage[]; proposal?: Proposal; proposalHistory: Proposal[]; checks: Check[]; question?: TaskQuestion; stats?: SessionStats };
export * from './compute.js';

export type { PrivacyScope, PrivacyPreview, PrivacyAnalysis, RequestLogEntry, RequestLogSummary, RequestLogSnapshot } from "./privacy.js";
