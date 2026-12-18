import type { ModelPricing } from "../index.js";

// OpenAI Standard API rates in USD per million tokens, 30-minute cache writes.
// https://developers.openai.com/api/docs/pricing
const rates = new Map<string, ModelPricing>([
  ["gpt-6.3-astra", { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 }],
  ["gpt-6.2-astra", { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 }],
  ["gpt-6.2-sol", { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
  ["gpt-6.1-sol", { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
  ["gpt-6.1-terra", { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 }],
  ["gpt-6-luna", { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }],
  ["gpt-6-astra", { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 }],
  ["gpt-6-sol", { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }],
  ["gpt-5.6-sol", { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 }],
  ["gpt-5.6-terra", { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5 }],
  ["gpt-5.6-luna", { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 }],
  ["gpt-5.5", { input: 5, output: 30, cacheRead: 0.5 }],
  ["gpt-5.5-pro", { input: 30, output: 180 }],
  ["gpt-5.4", { input: 2.5, output: 15, cacheRead: 0.25 }],
  ["gpt-5.4-pro", { input: 30, output: 180 }],
]);

export function openAIStandardRate(modelId: string, baseUrl: string) {
  try {
    const url = new URL(baseUrl);
    if (url.origin === "https://api.openai.com" && !url.username && !url.password)
      return rates.get(modelId.replace(/-\d{4}-\d\d-\d\d$/, ""));
  } catch {
    // Missing or unrecognized endpoints cannot establish an official API rate.
  }
}

export function longContextLimit(modelId: string, baseUrl: string) {
  return openAIStandardRate(modelId, baseUrl) ? 272_000 : null;
}
