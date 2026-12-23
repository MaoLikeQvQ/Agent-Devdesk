import { z } from "zod";
import type { Finding } from "./types.js";
import type { NerWorker } from "./ner-worker.js";

const result = z.array(z.tuple([
  z.int().nonnegative(), z.int().positive(), z.enum(["PERSON", "ORG", "ADDRESS"]), z.enum(["zh", "en"]),
])).max(8192);

// NER may identify just the city, street or organization suffix. Keep explicit
// door numbers and registered company names together as a single replacement.
function completeFields(text: string): Finding[] {
  const fields: Finding[] = [];
  const add = (end: number, value: string, kind: string) =>
    fields.push({ start: end - value.length, end, kind, action: "mask", detector: "rules" });
  for (const match of text.matchAll(/[\p{Script=Han}]{2,22}(?:路|街|巷|大道|胡同)\d{1,6}号(?:[\dA-Za-z一二三四五六七八九十]+(?:楼|栋|幢|室|单元))*/gu)) {
    add(match.index + match[0].length, match[0].replace(/^.*(?:住在|寄到|送至|送往|位于|邮寄至|寄至|搬到|前往)/u, ""), "ADDRESS");
  }
  for (const match of text.matchAll(/\b\d{1,6} [A-Za-z]+(?: [A-Za-z]+){0,3} (?:Street|St|Rd|Road|Avenue|Ave|Drive|Dr|Lane|Ln|Blvd|Boulevard)\b/gi)) {
    add(match.index + match[0].length, match[0], "ADDRESS");
  }
  for (const match of text.matchAll(/[\p{Script=Han}]{2,30}?(?:股份有限公司|有限责任公司|有限公司)/gu)) {
    const company = match[0].replace(/^.*(?:任职于|供职于|来自|代表|签约|支付给|联系|就职于|入职|委托|转账至|向|与|给|为|由|在|和)(?=\p{Script=Han}{2,}有限公司)/u, "");
    add(match.index + match[0].length, company, "ORG");
  }
  return fields;
}

const technical = /^(?:UTF-?\d+|\/\/\s*(?:TODO|FIXME)|[A-Z][A-Z0-9]*_[A-Z0-9_]+=?)$/;

export async function detectEntities(worker: NerWorker, text: string, signal?: AbortSignal): Promise<Finding[]> {
  const spans = result.parse(await worker.predict(text, signal));
  const findings = completeFields(text);
  for (const [start, end, kind, lang] of spans) {
    if (end > text.length || start >= end || /[\uDC00-\uDFFF]/.test(text[start] + text.charAt(end)))
      throw new Error("Invalid privacy entity boundary");
    if (lang === "en" && technical.test(text.slice(start, end))) continue;
    findings.push({ start, end, kind, action: "mask", detector: lang + "_core_web_sm@3.8.0" });
  }
  const accepted: Finding[] = [];
  for (const hit of findings.sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = accepted.at(-1);
    if (!last || last.end <= hit.start) accepted.push(hit);
    else if (hit.end > last.end) {
      last.end = hit.end;
      // A partial overlap is ambiguous. Do not make the union restorable.
      last.kind = "ADDRESS";
    }
  }
  return accepted;
}
