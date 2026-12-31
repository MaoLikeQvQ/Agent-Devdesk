export type ReplyFilePreview =
  | { kind: "text"; text: string }
  | { kind: "image"; mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif"; base64: string };

// Shared by reply link detection and the server's project-scoped preview check.
export const privateReplyFilePart = /^[ .]|[ .]$|^(?:node_modules|(?:secrets?|credentials?)(?:\..*)?|id_(?:rsa|ecdsa|dsa|ed25519))$|\.(?:pem|p12|pfx|key)$/i;

export type PreviewStatus = {
  state: "stopped" | "starting" | "running" | "stopping" | "failed";
  command?: string;
  mainCommand?: string;
  instanceId?: string;
  sha?: string;
  url?: string;
  error?: string;
};
export type PrototypePage = {
  title: string;
  description: string;
  fields: { kind: "input" | "checkbox" | "text"; label: string }[];
  actions: { label: string; page: number }[];
};
export type PrototypeVersion = {
  id: string;
  version: number;
  createdAt: string;
  prompt: string;
  pages: PrototypePage[];
};
export type PrototypeHistory = { versions: PrototypeVersion[]; selected: string | null };
