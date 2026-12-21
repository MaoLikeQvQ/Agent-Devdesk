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
