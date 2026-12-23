import type { KnowledgeHit, LocalGroup } from "@agent-devdesk/contracts/engine/knowledge.js";
import type { Store } from "../storage/store.js";
import type { ProjectRegistry } from "./project-registry.js";

export interface LocalContext {
  store: Store;
  registry: ProjectRegistry;
  q: string;
  limit: number;
  check(): void;
}

export interface LocalOwner {
  scope: LocalGroup["scope"];
  id: string;
  name: string;
}

export interface LocalCandidate {
  owner: LocalOwner;
  /** Storage family, owner, original identity and version; never sent to the client. */
  identity: string;
  hit: KnowledgeHit;
}

export interface LocalBatch {
  items: LocalCandidate[];
  partial: boolean;
  /** Counts successfully read stores, not registrations without existing data. */
  completed: number;
  failed: number;
}
