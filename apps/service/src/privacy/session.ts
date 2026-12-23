import { randomBytes } from "node:crypto";
import type { PrivacyAnalysis, PrivacyPreview } from "@agent-devdesk/contracts";
import { credentialFilter } from "../engine/model-credentials.js";
import type { NerWorker } from "./ner-worker.js";
import { detectEntities } from "./entities.js";
import { scanRules } from "./rules.js";
import type { Finding, TextInput } from "./types.js";

export type Prepared = Pick<PrivacyPreview, "action" | "safeText" | "counts" | "reasonCode"> & {
  values: Map<string, string>;
};

const priority = { mask: 1, drop: 2, block: 3 };
const reference = /\[\[[A-Z][A-Z0-9_]*_[\w-]+\]\]/g;
const restorable = new Set(["PERSON", "ORG", "AMOUNT"]);

function merged(found: Finding[], length: number) {
  const result: Finding[] = [];
  for (const item of found.sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (item.start < 0 || item.end > length || item.start >= item.end ||
      !Number.isInteger(item.start) || !Number.isInteger(item.end)) throw new Error("Invalid detection");
    const last = result.at(-1);
    if (!last || last.end <= item.start) {
      result.push({ ...item });
      continue;
    }
    // A partially overlapping phone/account must never become a restorable name.
    if (priority[item.action] > priority[last.action] ||
        (last.action === "mask" && !restorable.has(item.kind))) {
      last.kind = item.kind;
      last.action = item.action;
    }
    last.end = Math.max(last.end, item.end);
  }
  return result;
}

export async function prepare(worker: NerWorker, input: TextInput, keys: readonly string[] = [], signal?: AbortSignal): Promise<Prepared> {
  const values = new Map<string, string>();
  const blocked = (reasonCode: string): Prepared => ({
    action: "block", reasonCode, counts: { [reasonCode]: 1 }, values: new Map(),
  });
  const { text } = input;
  if (!text.trim() || text.length > 32_000 || /[\0\uFFFD\p{Cs}]/u.test(text)) return blocked("INVALID_CONFIG");
  if (credentialFilter(keys).contains(text)) return blocked("CREDENTIAL");
  try {
    const rules = scanRules(input);
    const deny = rules.find(hit => hit.action === "block");
    if (deny) return blocked(deny.kind);
    for (const value of new Set(input.manualMasks)) {
      if (!value.trim() || value.includes("[[") || value.includes("]]") || value.includes("[已隐藏]") ||
          !text.includes(value) || /\p{Cs}/u.test(value)) return blocked("INVALID_REFERENCE");
      for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + value.length)) {
        if (rules.length >= 8192) return blocked("DETECTION_FAILED");
        rules.push({ start: at, end: at + value.length, kind: "MANUAL", action: "drop", detector: "user" });
      }
    }
    const findings = merged([...rules, ...await detectEntities(worker, text, signal)], text.length);
    const counts: Record<string, number> = {};
    const aliases = new Map<string, string>();
    const parts: string[] = [];
    let cursor = 0;
    for (const { kind, start, end, action } of findings) {
      if (action === "block") return blocked(kind);
      counts[kind] = (counts[kind] ?? 0) + 1;
      parts.push(text.slice(cursor, start));
      if (action === "drop") {
        parts.push("[已隐藏]");
      } else {
        const value = text.slice(start, end);
        const identity = kind + ":" + value;
        let token = aliases.get(identity);
        if (!token) {
          token = "[[" + kind + "_" + randomBytes(8).toString("hex") + "]]";
          aliases.set(identity, token);
          if (restorable.has(kind)) values.set(token, value);
        }
        parts.push(token);
      }
      cursor = end;
    }
    parts.push(text.slice(cursor));
    return { action: findings.length ? "mask" : "allow", counts, safeText: parts.join(""), values };
  } catch {
    return blocked("DETECTION_FAILED");
  }
}

// Only the model's already received draft is eligible, never client-supplied text.
export function renderDraft(preview: Prepared, text: string, keys: readonly string[]): PrivacyAnalysis {
  if (!text.trim() || text.length > 32_000 || credentialFilter(keys).contains(text))
    throw new Error("Invalid response");
  const known = new Set(preview.safeText?.match(reference) ?? []);
  const withoutReferences = text.replace(reference, token => {
    if (!known.has(token)) throw new Error("Invalid reference");
    return " ";
  });
  if (scanRules({ source: "response", text: withoutReferences }).some(hit => hit.action !== "mask"))
    throw new Error("Unsafe response");
  return { text, canRestore: draftFields(text, preview).length > 0 };
}

// A reference in prose, code, URLs or the wrong field is never a substitution target.
const fieldLine = /^([ \t]*(?:[-*] )?(姓名|联系人|收款人|Name|Contact|Payee|公司|机构|供应商|Company|Vendor|Organization|金额|Amount)[：:][ \t]*)(\[\[(PERSON|ORG|AMOUNT)_[a-f0-9]{16}\]\])[ \t]*$/gim;

function draftFields(text: string, preview: Prepared) {
  const fields = [];
  for (const match of text.matchAll(fieldLine)) {
    const [, prefix, label, token, kind] = match;
    const value = preview.values.get(token);
    const expected = /^(?:金额|Amount)$/i.test(label) ? "AMOUNT" :
      /^(?:公司|机构|供应商|Company|Vendor|Organization)$/i.test(label) ? "ORG" : "PERSON";
    if (!value || expected !== kind || value.length > 240 || /[\r\n]/.test(value)) continue;
    if (kind === "AMOUNT" && !/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(value)) continue;
    fields.push({ start: match.index + prefix.length, length: token.length, value });
  }
  return fields;
}

export function restoreDraft(preview: Prepared, text: string) {
  const parts = [];
  let cursor = 0;
  for (const field of draftFields(text, preview)) {
    parts.push(text.slice(cursor, field.start), field.value);
    cursor = field.start + field.length;
  }
  return parts.join("") + text.slice(cursor);
}
