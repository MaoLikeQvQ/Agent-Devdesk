/** Protected text is scoped to one visible Main session. No original spans leave the service. */
export interface PrivacyScope {
  projectId: string | null;
  sessionId: string;
  runtimeId?: string;
}

export interface PrivacyPreview {
  action: "allow" | "mask" | "block";
  counts: Record<string, number>;
  safeText?: string;
  decisionId?: string;
  reasonCode?: string;
  target?: string;
}

export interface PrivacyAnalysis {
  text: string;
  canRestore: boolean;
}

export interface RequestLogEntry {
  id: string;
  createdAt: string;
  model: string;
  status: "pending" | "completed" | "failed" | "cancelled";
  httpStatus?: number;
  request: string;
  /** Present only for a verified continuation of an earlier, still retained request. */
  comparison?: { previousId: string; previousAt: string; skipped: number; request: string };
  requestFiltered: boolean;
  requestTruncated: boolean;
  response?: string;
  responseTruncated: boolean;
}

export type RequestLogSummary = Omit<RequestLogEntry, "request" | "response" | "comparison"> & { preview: string };

export interface RequestLogSnapshot {
  enabled: boolean;
  entries: RequestLogSummary[];
}
