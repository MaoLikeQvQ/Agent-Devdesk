export interface ModelUsageTotals {
  total: number;
  cacheRead: number;
  cacheWrite: number;
  hitRate: number | null;
  estimatedUsd?: number | null;
  unpricedTokens?: number;
  longContextRequests?: number;
}

export interface ModelUsageRow {
  id: string;
  modelId: string;
  connection: string;
  historical: boolean;
  usage: ModelUsageTotals;
  tasks: { id: string; title: string; usage: ModelUsageTotals }[];
  main: ModelUsageTotals | null;
}

export interface ProjectModelUsage {
  total: number | null;
  models: ModelUsageRow[];
}
