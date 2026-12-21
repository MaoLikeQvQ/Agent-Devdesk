import type { Finding } from "./types.js";
import { candidates } from "./entity-features.js";
import parameters from "./entity-weights.json" with { type: "json" };

const weights: Record<string, number> = parameters;

// Prefer complete organization names to overlapping names in their business name.
export function detectEntities(text: string): Finding[] {
  const predictions = [];
  for (const candidate of candidates(text)) {
    const score = candidate.features.reduce((sum, key) => sum + (weights[key] ?? 0), 0);
    if (score > 0) predictions.push({ ...candidate, score });
  }
  predictions.sort((a, b) => a.start - b.start ||
    Number(a.kind === "PERSON") - Number(b.kind === "PERSON") ||
    b.score - a.score || b.end - a.end);
  const accepted: Finding[] = [];
  for (const { start, end, kind } of predictions) {
    const last = accepted.at(-1);
    if (last && start < last.end) {
      if (kind === "ORG" && end > last.end) {
        last.end = end;
        last.kind = kind;
      }
      continue;
    }
    accepted.push({ start, end, kind, action: "mask", detector: "local-entities-v1" });
  }
  return accepted;
}
