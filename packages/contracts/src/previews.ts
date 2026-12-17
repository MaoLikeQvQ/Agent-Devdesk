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
