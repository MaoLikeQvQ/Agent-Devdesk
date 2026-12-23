import type { Role } from "@agent-devdesk/contracts/engine/contracts.js";
import type { KnowledgeHit, KnowledgeSettings, KnowledgeSource } from "@agent-devdesk/contracts/engine/knowledge.js";

export type Extraction = {
  kind: "preference" | "fact" | "decision" | "procedure" | "case";
  title: string;
  content: string;
  topic: string;
  tags: string[];
  quote: string;
  outcome?: "success" | "failure" | "unknown";
};
export type LearningHooks = {
  settings(): KnowledgeSettings;
  usedTokens(): number;
  extract(text: string, signal: AbortSignal): Promise<Extraction[]>;
  save(item: Extraction, source: KnowledgeSource, roles: Role[]): void;
  delivered(seq: number): void;
  summarize(topic: string, roles: Role[], taskId: string | undefined, signal: AbortSignal): Promise<void>;
};
export type AgentReader = { role: Role; taskId?: string };
export type KnowledgeRow = KnowledgeHit & {
  fingerprint: string;
  evidence?: { id: string; version: number }[];
  // Private pointer, never part of a shared lesson or an Agent entry.
  deliverySeq?: number;
  review?: import("./work-evidence.js").WorkRef;
};
