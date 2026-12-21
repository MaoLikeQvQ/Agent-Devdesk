import type { Finding, TextInput } from "./types.js";

const hiddenValue = "[已隐藏]";

type Add = (start: number, end: number, kind: string, action?: Finding["action"]) => void;

// A value is allowed only when both the variable and its complete value are known safe.
function publicEnvironmentValue(key: string, value: string) {
  if (key === "PORT" || key === "APP_PORT") return /^\d{1,5}$/.test(value) && Number(value) <= 65535;
  if (key === "LOG_LEVEL") return /^(?:trace|debug|info|warn|error|fatal|silent)$/i.test(value);
  return key === "NODE_ENV" && /^(?:test|production|development)$/.test(value);
}

function scanEnvironment(text: string, explicit: boolean, add: Add) {
  for (const line of text.matchAll(/[^\n\r]+/g)) {
    const raw = line[0];
    if (!raw.trim()) continue;
    const assignment = /^[ \t]*(?:export[ \t]+)?([a-zA-Z_][\w.-]*)[ \t]*=[ \t]*(.*)$/.exec(raw);
    if (!assignment) {
      if (!explicit) continue;
      if (raw.trimStart().startsWith("#")) add(line.index, line.index + raw.length, "CREDENTIAL", "drop");
      else add(line.index, line.index + raw.length, "INVALID_CONFIG", "block");
      continue;
    }
    const [, key, value] = assignment;
    if (!explicit && (!/^[A-Z_][A-Z0-9_]+$/.test(key) || value.startsWith("="))) continue;
    if (!value || value === hiddenValue || publicEnvironmentValue(key, value)) continue;
    const end = line.index + raw.length;
    const start = end - value.length;
    if ((/^["'\x60]/.test(value) && quotedEnd(text, start) < 0) || value.endsWith("\\")) {
      add(start, end, "INVALID_CONFIG", "block");
    } else {
      add(start, end, "CREDENTIAL", "drop");
    }
  }
}

// Quoted credentials can contain commas, whitespace and escaped quotes.
// Never use a partial match when a line ends before the value is complete.
function quotedEnd(text: string, start: number) {
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i];
    if (c === "\n" || c === "\r") break;
    if (c === "\\") {
      if (text[i + 1] === "\n" || text[i + 1] === "\r") break;
      i++;
    } else if (c === text[start]) return i;
  }
  return -1;
}

export const credentialKey = /(?:auth(?:orization)?|api[_ -]?key|access[_ -]?key(?:[_ -]?id)?|secret(?:[_ -]?key)?|password|passwd|passphrase|pwd|token|cookie|connection[_-]?string|database[_-]?url|db[_-]?url|private[_-]?key|client[_-]?key|密钥|秘钥|密码|口令|令牌|凭据)$/i;
const assignments = /(?<![\w$.-])[\w$][\w$.-]*(?: (?:key|token|secret))?|(?:密钥|秘钥|密码|口令|令牌|凭据)/gi;
const separator = /["']?[ \t]*(?:[：:]|=(?![=>])|是|为|\bis\b)[ \t]*/iy;
const escapedSeparator = /(?:\\+["'][ \t]*[:=]|(?:%22)?(?:%20)*(?:%3d|%3a))/iy;
const continuation = /[ \t]*\+/y;
const restOfLine = /[^\r\n]+/y;
// Keep developer references and TypeScript annotations. An expression with
// a fallback literal is not a bare reference and must still be protected.
const reference = /(?:process\.env\.[A-Za-z_]\w*|null|undefined)[ \t]*(?=[,;}\]\r\n]|$)/y;
const typeOnly = /string[ \t]*(?=[,;}\r\n]|$)/y;
const unquotedValue = /[^\r\n，；。]+/y;
const redacted = /\[已隐藏\][ \t]*(?=[\r\n，；。]|$)/y;

function scanCredentials(text: string, add: Add) {
  let consumed = 0;
  for (const flag of text.matchAll(/(?:^|[ \t])--(?:password|passwd|token|api-key|user|client-secret|access-token)(?:=|[ \t]+)/gim)) {
    if (flag.index < consumed) continue;
    const start = flag.index + flag[0].length;
    if (start >= text.length) continue;
    const end = /^["'\x60]/.test(text[start]) ? quotedEnd(text, start) : undefined;
    if (end === -1) add(start, text.length, "INVALID_CONFIG", "block");
    else {
      restOfLine.lastIndex = start;
      const tail = restOfLine.exec(text)?.[0];
      consumed = restOfLine.lastIndex;
      if (tail && tail !== hiddenValue) add(start, start + tail.length, "CREDENTIAL", "drop");
    }
  }
  consumed = 0;
  for (const key of text.matchAll(assignments)) {
    if (key.index < consumed) continue;
    const name = key[0];
    if (!credentialKey.test(name)) continue;
    escapedSeparator.lastIndex = separator.lastIndex = key.index + name.length;
    if (escapedSeparator.test(text)) {
      add(key.index, escapedSeparator.lastIndex, "INVALID_CONFIG", "block");
      return;
    }
    if (!separator.test(text)) continue;
    const start = separator.lastIndex;
    const first = text[start];
    if (!first || first === " " || first === "\t") continue;
    redacted.lastIndex = start;
    if (redacted.test(text)) continue;
    if (/[\n\r|>{\[]/.test(first)) {
      add(key.index, start, "INVALID_CONFIG", "block");
      continue;
    }
    if (/["'\x60]/.test(first)) {
      const end = quotedEnd(text, start);
      continuation.lastIndex = end + 1;
      if (end < 0 || text[end + 1] === first || continuation.test(text)) {
        add(start, text.length, "INVALID_CONFIG", "block");
        return;
      }
      consumed = end + 1;
      if (end > start + 1 && text.slice(start + 1, end) !== hiddenValue) {
        add(start + 1, end, "CREDENTIAL", "drop");
      }
      continue;
    }
    reference.lastIndex = typeOnly.lastIndex = start;
    if (reference.test(text) || (/:[ \t]*$/.test(text.slice(key.index, start)) && typeOnly.test(text))) continue;
    const valuePattern = /(?:authorization|cookie|x-api-key)$/i.test(name) ? restOfLine : unquotedValue;
    valuePattern.lastIndex = start;
    const value = valuePattern.exec(text)?.[0];
    if (!value) continue;
    consumed = valuePattern.lastIndex;
    add(start, start + value.length, "CREDENTIAL", "drop");
  }
}

const fields: [string, RegExp][] = [
  ["PERSON", /(?:联系人|收款人|经办人|付款人|姓名|负责人|员工姓名|\b(?:payee|reviewer|contact(?:[ _-]?person)?|account[ _-]?manager|(?:full|employee|contact)[ _-]?name|beneficiary))["']?\s*[:：=]\s*["']?([\p{L}·'’-]+(?:[ \t]+[\p{L}'’-]+){0,5})/giu],
  ["ORG", /(?:供应商|客户名称|公司名称|付款单位|收款单位|企业名称|开户银行|\b(?:vendor|company|supplier|organization|payer|employer)(?:[_ -]?name)?)["']?\s*[:：=]\s*["']?([^\n\r\t"'，。;；|}]+)/gi],
  ["ADDRESS", /(?:地址|住址|\baddress)["']?\s*[:：=]\s*["']?([^\n\r\t"'。;；|}]+)/gi],
  ["AMOUNT", /(?:工资|薪资|金额|价税合计|税额|\b(?:salary|amount|payment total))["']?\s*[:：=]\s*["']?(?:(?:RMB|CNY|USD|EUR|GBP|HKD|￥|¥|[$€£])\s*)?([+-]?[\d,]+(?:\.\d+)?)/gi],
  ["ACCOUNT", /(?:卡号|账号|账户号码|流水号|纳税人识别号|统一社会信用代码|\b(?:(?:bank[ _-]?)?account(?:[ _-]?(?:number|no\.?))?|iban|tax[ _-]?id|card[ _-]?number))["']?\s*[:：=]\s*["']?([a-z\d][a-z\d -]*)/gi],
  ["ID_NUMBER", /(?:身份证(?:号码?)?|护照(?:号码?)?|\b(?:passport|ssn|id[ _-]?number))["']?\s*[:：=]\s*["']?([a-z\d-]+)/gi],
  ["PHONE", /(?:手机(?:号码?)?|电话(?:号码?)?|\b(?:phone|mobile|tel))["']?\s*[:：=]\s*["']?(\+?[\d(][\d() .-]{5,}\d)/gi],
];

export function scanRules({ text, source, localOnlyTerms = [] }: TextInput): Finding[] {
  const findings: Finding[] = [];
  const add: Add = (start, end, kind, action = "mask") => {
    findings.push({ start, end, kind, action, detector: "rules" });
  };
  const lower = localOnlyTerms.length ? text.toLowerCase() : "";
  for (const term of localOnlyTerms) {
    if (term.trim() && lower.includes(term.toLowerCase())) {
      add(0, text.length, "POLICY", "block");
      return findings;
    }
  }
  const scan = (pattern: RegExp, kind: string, action: Finding["action"] = "mask") => {
    for (const match of text.matchAll(pattern)) add(match.index, match.index + match[0].length, kind, action);
  };
  scan(/-----\s*(?:BEGIN|END)\s+[^-\n\r]*PRIVATE KEY-----/gi, "PRIVATE_KEY", "block");
  scan(/\[\[[A-Z][A-Z0-9_]*_[\w-]+\]\]/g, "INVALID_REFERENCE", "block");
  if (findings.length) return findings;

  scanEnvironment(text, source === "env", add);
  scanCredentials(text, add);
  scan(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_\w{12,}|glpat-[\w-]{12,}|(?:AKIA|ASIA)[A-Z\d]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+|xox[baprs]-[\w-]{10,})/gi, "CREDENTIAL", "drop");
  scan(/\bBearer[ \t]+\S+/gi, "CREDENTIAL", "drop");
  scan(/\b[a-z][\w+.-]{0,30}:\/\/[^\s/@"'<>]+@[^\s"'<>]+/gi, "CREDENTIAL", "drop");
  scan(/\b(?:mysql|rediss?|mongodb(?:\+srv)?|postgres(?:ql)?|mssql):\/\/[^\s"'<>]+/gi, "CREDENTIAL", "drop");

  if (source === "model" || source === "response") return findings;
  for (const [kind, pattern] of fields) {
    for (const match of text.matchAll(pattern)) {
      const value = match[1].trimEnd();
      const start = match.index + match[0].length - match[1].length;
      if (value) add(start, start + value.length, kind);
    }
  }
  scan(/(?<![\w.+%-])[\w.+%-]+@[\w.-]+\.[a-z]{2,}(?![\w-])/gi, "EMAIL");
  scan(/(?<!\d)(?:(?:\+?86)[ -]?)?1[3-9]\d{9}(?!\d)/g, "PHONE");
  scan(/(?<!\d)\+[\d]{1,3}(?:[ .()-]*\d){7,14}(?!\d)/g, "PHONE");
  scan(/(?<![\da-z])\d{6}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dX](?![\da-z])/gi, "ID_NUMBER");
  scan(/(?<![\da-z])\d(?:[ -]?\d){15,18}(?![\da-z])/gi, "ACCOUNT");
  scan(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "IP_ADDRESS");
  scan(/(?<![\w.-])(?:https?:\/\/)?[\w.-]+\.(?:internal|local|intranet|lan)\b(?:\.[\w-]+)*/gi, "PRIVATE_URL");
  return findings;
}
