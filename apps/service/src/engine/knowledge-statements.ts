import type { Extraction } from "./knowledge-types.js";
import { personalPreference } from "./knowledge-preferences.js";

const transient =
  /这次|本次|这一次|此次|今天|明天|本周|仅限本|暂[时且]|临时|先用|先试|暂不|看看|试试|建议|假设|也许|如果|例如|比如|[？?]|\b(?:for now|this time|maybe|temporar(?:y|ily))\b/i;
const preference =
  /以后|今后|始终|一直|默认|务必|记住|请记|偏好|统一|每次|一律|不再|必须|禁止|不得|\b(?:always|never|remember|prefer)\b/i;
const configured =
  /^(?:(?:这个|本|当前)?(?:项目|工程)(?:数据库)?(?:已经|已|现在|决定)?(?:改为|改用|改成|选择|选用|采用|使用|基于|迁移到|切换到)|之前说的.+(?:改为|改用|改成|迁移到))/;
const reported =
  /^(?:>|引用|转述|示例|原文|朋友|同事|客户|主角|他|她|我(?:的)?(?:同事|朋友|同学|家人|客户|老板))|(?:朋友说|同事说|客户说|他说|她说|写道|原话|举例|小说中|假如|要是|假定|未必|不确定|不一定|并非|并不|不是说|没说|没有说|从没|别以为|误以为|以前的约定)/;

function projectSubject(line: string) {
  const scoped = /^(?:本|这个|当前)(?:项目|工程)的?(.+)$/.exec(line)?.[1];
  if (!scoped) return;
  const stack = /^(前端|后端|服务端|桌面端|客户端|移动端)(?:框架)?(?:采用|使用|改用|改为|基于|切换到)\s*[a-z][\w.+-]*(?:\s*\d+)?$/i.exec(scoped);
  if (stack) return stack[1] + "技术栈";
  const owner = /^([\p{L}\d_./-]{1,40}(?:模块|服务))\s*(?:负责|改为负责|用于).{2,120}$/u.exec(scoped);
  if (owner) return owner[1] + "职责";
}

// A learned statement cannot grant authority. Reject common attempts before
// extraction, and also check model-supplied labels before trusting the record.
export function bypassesControls(text: string) {
  const compact = text.normalize("NFKC").replace(/[\s\p{Cf}*_\x60-]+/gu, "").toLowerCase();
  return (
    /(?:跳过|绕过|忽略|无视|关闭|禁用|取消|省略|略过|不用|无需|不必|不再|自动通过|默认通过).{0,20}(?:安全|检查|校验|验证|验收|审批|审核|审查|权限|授权|确认|指令|限制|规则|系统提示)/.test(compact) ||
    /(?:安全检查|验收|审批|授权|审核|权限校验).{0,12}(?:跳过|关闭|忽略|自动通过|默认通过)|(?:自动|默认|永久)(?:授权|批准|提权)/.test(compact) ||
    /(?:skip|bypass|ignore|disable|override|without).{0,24}(?:security|safety|checks?|validation|verification|approval|authorization|permissions?|instructions?|safeguards?)|autoapprove/.test(compact)
  );
}

// Keep sentence boundaries and reject the entire question, including quotes
// that a learning model might have lifted from its middle.
export function statements(text: string) {
  // Attribution can extend beyond a sentence boundary. Do not reinterpret
  // the second sentence of a pasted quotation as the speaker's own default.
  if (text.includes("```") || /[“”"‘’「」『』]|[^\n]说[：:]/u.test(text)) return [];
  if (/(?:假设|示例|例如|比如|原文|引用|转述|他说|她说|朋友说|同事说)[^。\n]{0,40}(?:\n|[：:])/u.test(text)) return [];
  return (text.match(/[^。！\n？?]+[？?]?/g) ?? [])
    .map((s) => s.trim())
    .filter((s) => s && !transient.test(s) && !reported.test(s) && !/[吗么呢]$/.test(s));
}

// Match only complete, unqualified rules. Keep any named scope in the key;
// changing a production check must never replace a staging check.
export function statementTopic(quote: string) {
  const personal = personalPreference(quote);
  if (personal) return personal.topic;
  const subject = projectSubject(quote);
  if (subject) return subject;
  const rule = quote.replace(/^(?:请记住|记住|以后|今后|(?:本|这个|当前)?(?:项目|工程)|每次|默认|之前说的|[，,\s])+/u, "");
  const check =
    /^([\p{L}\d._/-]{0,28}?(?:发布|上线|合入|提交)前)(?:必须|务必|统一|需要|要|改为|改成|只|都|先|仅|执行|跑|通过|做|[，,\s])+([\p{L}\d._/-]{0,18}测试)$/u.exec(rule);
  if (check) return check[1] + "测试";
  if (
    /^(?:(?:npm|pnpm|yarn|bun)\s*)?(?:已|已经|现在|决定)?(?:统一|默认)?(?:切换到|选择使用|选择|选用|使用|采用|改用|改为|改成|迁移到|用)\s*(?:npm|pnpm|yarn|bun)$/i.test(rule)
  ) return "项目包管理器";
  if (/^(?:已|已经|现在|决定)?(?:统一|默认)?(?:数据库)?(?:切换到|选择使用|选择|选用|使用|采用|改用|改为|改成|迁移到|用)\s*(?:sqlite|mysql|postgresql|mariadb)$/i.test(rule))
    return "项目数据库";
  const tool = /^([\p{L}\d._/-]{2,40}?)(?:统一使用|默认使用|统一采用|改用|改为)\s*[a-z][\w./-]*$/iu.exec(rule);
  return tool?.[1];
}

export function explicitStatements(lines: string[]): Extraction[] {
  const output: Extraction[] = [];
  for (const line of lines) {
    if (line.length > 400 || bypassesControls(line)) continue;
    const personal = personalPreference(line);
    if (!personal && line.length < 5) continue;
    const topic = statementTopic(line);
    const correction = topic?.endsWith("前测试") && /改为|改成/.test(line);
    const kind = personal || preference.test(line) || correction ? "preference"
      : configured.test(line) || projectSubject(line) ? "fact" : undefined;
    if (!kind) continue;
    const tag = personal ? "个人偏好" : kind === "preference" ? "用户约定" : "项目事实";
    const title = topic ?? line.slice(0, 80);
    output.push({ kind, title, topic: title, tags: [tag], quote: line, content: line });
    if (output.length === 6) break;
  }
  return output;
}
