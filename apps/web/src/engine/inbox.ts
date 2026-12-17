import type {
  ChatSession,
  Message,
  TaskEvent,
  MessageCenterItem,
} from "@agent-devdesk/contracts/engine/contracts.js";

export interface AlertTarget {
  message: Message;
  sessionName: string;
}

export type AlertDelivery = (target: AlertTarget) => void;

export function alertSummary(content: string, limit = 180): string {
  const text = content.replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

// Decides which persisted Main messages deserve a browser alert. The instance
// lives for the page lifetime so reconnects, history reads and messages that
// arrive while alerts are off never produce a late notification.
export class MessageAlerts {
  private readonly seen = new Set<string>();
  private initialSeq: number;
  private cursorReady = false;
  private enabled = false;
  constructor(
    private readonly deliver: AlertDelivery,
    initialSeq = 0,
  ) {
    this.initialSeq = initialSeq;
  }
  setInitialCursor(seq: number) {
    if (this.cursorReady) return;
    this.cursorReady = true;
    this.initialSeq = seq;
  }
  setEnabled(enabled: boolean) {
    this.enabled = enabled;
  }
  handle(event: TaskEvent, session: ChatSession | undefined) {
    if (event.kind !== "message" || event.data.logOnly) return;
    const message = event.data.message as Message | undefined;
    if (!message?.id) return;
    if (event.sessionId !== message.sessionId) return;
    // Trust explicit Main provenance, not a bare assistant role. The server
    // includes the name so a session that arrived after the snapshot cache
    // still gets a correctly titled alert; old events fall back to the cache.
    if (event.role !== "main" || message.role !== "assistant") return;
    if (session && session.target !== "main") return;
    const sessionName =
      session?.name ??
      (typeof event.data.sessionName === "string"
        ? event.data.sessionName
        : undefined);
    if (!sessionName) return;
    if (event.seq <= this.initialSeq) return;
    if (this.seen.has(message.id)) return;
    this.seen.add(message.id);
    if (!this.enabled) return;
    if (message.type !== "completion" && message.type !== "attention") return;
    if (message.reviewAttention != null && (message.type !== "attention" || !message.taskId ||
        message.taskId !== event.taskId || message.taskId !== message.reviewAttention.taskId)) return;
    this.deliver({ message, sessionName });
  }
}

export function messageDestination(item: Pick<MessageCenterItem, 'id' | 'sessionId' | 'reviewAttention'>) {
  const attention = item.reviewAttention
  return attention
    ? { kind: 'review' as const, taskId: attention.taskId, revision: attention.revision }
    : { kind: 'message' as const, sessionId: item.sessionId, messageId: item.id }
}

export function projectInbox(projectId: string) {
  const key = 'agent-devdesk:message-read:v1:' + projectId
  const ids = new Set<string>()
  function refresh() {
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
      if (Array.isArray(stored)) for (const id of stored) if (typeof id === 'string') ids.add(id)
    } catch { /* Private windows can deny storage. Keep the in-memory state. */ }
  }
  return {
    destination: messageDestination,
    unread(pending: string[]) {
      refresh()
      return pending.filter(id => !ids.has(id))
    },
    acknowledge(pending: string[]) {
      refresh()
      for (const id of pending) ids.add(id)
      try {
        localStorage.setItem(key, JSON.stringify([...ids]))
        return { saved: true }
      } catch { return { saved: false } }
    },
  }
}
