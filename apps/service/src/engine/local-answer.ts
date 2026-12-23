import type { KnowledgeHit, LocalAnswer, LocalGroup } from "@agent-devdesk/contracts/engine/knowledge.js";
import { queryTerms, score } from "./knowledge-index.js";
import type { LocalBatch, LocalCandidate, LocalContext } from "./local-types.js";

const fold = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\s。?!]+/g, "");
const stage = /发布|上线|投产|发版|放行|部署|release/i;
const before = /(?:发布|上线|投产|发版|部署|放行|合入|提交|迁移|切换|变更|重启)之?前/;
const action = /通过|核对|测试|校验|验证|扫描|回归|评审|确认|复核|审查|审批|备份|检查|执行|跑|记录|必须|禁止|不得|需要|务必|确保|应当|使用|采用|启用|关闭|配置|切换|保留|删除|添加|安装|更新|同步/;
const advice = /建议|优化|改进|改善|风险|隐患|注意|防范|注意事项|改良|完善/;
// Remove question framing, not arbitrary bigrams. Keep named resources and
// operations (e.g. the endpoint AND retry, not just “接口” or “次数”).
const framing = /详细|说说|介绍|讲讲|请问|帮我|我们|需要|应该|哪些|什么|哪个|哪种|如何|怎样|怎么|是否|可以|必须|哪类|哪几项|执行|进行|事项|要求|流程|规范|步骤|规定|规则|约定|准备|相关|检查|测试|验证|校验|运行|使用|采用|项目|工程|之前|之后|一下|安排|给出|提供|有什么|有没有|能否|有哪些|几点|几次|几秒|次数|多少|最多|至少|上限|下限|最大|最小|[的有要做跑该吗呢了和是？?，,、与]|\s+/g;

// A topic may straddle the subject of a sentence and its heading. Require
// full coverage by two meaningful spans, not a count of disconnected pairs.
function covers(part: string, text: string, header: string) {
  if (text.includes(part) || header.includes(part)) return true;
  if (part.length < 4 || !/^[\p{Script=Han}]+$/u.test(part)) return false;
  for (let i = 2; i <= part.length - 2; i++) {
    const prefix = part.slice(0, i), suffix = part.slice(i);
    if ((text.includes(prefix) && header.includes(suffix)) || (header.includes(prefix) && text.includes(suffix))) return true;
  }
  return false;
}
const trimEnd = (s: string) => s.replace(/[。.!！]+$/, "");
const compactStage = (s: string) => fold(s).replace(stage, "发布").replace("之前", "前");
const unsafePath = /(?:^|[\s:："'（(])(?:[a-z]:[\\/]|\/(?:[^/\s]+\/)+)/i;

// Search supplies candidates, not answers. Require the question's object in
// the sentence itself, or in an explicit subject heading for a short answer.
function question(q: string) {
  const plan = queryTerms(q);
  const advisory = advice.test(q);
  const release = stage.test(q) && !/(?:发布|上线|投产|部署)后/.test(q) && (advisory || /前|检查|测试|验证|要求|放行|准备/.test(q));
  const query = q.normalize("NFKC").toLowerCase();
  const object = release ? query.replace(stage, " ").replace(/之?前/, " ") : query.replace(/(迁移|变更|重启|合入|提交|切换)之?前/, "$1 ");
  const subject = object.replace(new RegExp(advice, "g"), " ").replace(framing, " ")
    .split(/\s+/).filter(x => x.length > 1 || /[a-z0-9]/.test(x));
  const numeric = /几次|多少次|几秒|多少秒|上限|下限|最多|至少/.test(q);
  function matches(hit: KnowledgeHit, sentence: string, short: boolean) {
    const text = fold(sentence);
    const title = fold(hit.title);
    const direct = hit.kind === "qa" && title === fold(q);
    if (numeric && !/(?:\d+|[一二三四五六七八九十百两零]+)(?:次|秒|分钟|个|条|天)|不限|禁止重试|不重试/.test(text)) return false;
    if (direct) return true;
    const header = short ? [title, hit.module, hit.topic].join(" ").toLowerCase() : hit.module ?? "";
    const context = header + " " + text;
    const qualified = subject.every(part => covers(part, text, header) || plan.groups.some(group =>
      group.includes(part) && group.some(term => context.includes(term))));
    if (release) {
      if (!qualified || !stage.test(context) || /发布后|上线后|投产后|发布会|新闻发布|发布说明会/.test(text)) return false;
      if (advisory && /风险|隐患/.test(text)) return true;
      if (!action.test(sentence)) return false;
      return before.test(context) || /放行|发布条件|上线条件|发版要求|发布检查|上线检查|部署要求|发版前|部署前/.test(context);
    }
    // Topic hints broaden retrieval only. A generic database fact cannot
    // answer a question about a migration, a backup or a different system.
    if (!release && before.test(q) && !before.test(context)) return false;
    if (plan.topics.some(topic => context.includes(topic)) && (!subject.length || qualified)) return true;
    if (!subject.length) return fold(q).length > 1 && context.includes(fold(q));
    return qualified;
  }
  return { plan, matches };
}

function conditionOf(hit: KnowledgeHit, quote: string) {
  const when = quote.match(/^.{0,100}?(?:时|情况下|环境下|期间)(?=[，,：:]|$)/)?.[0];
  const step = before.exec(quote);
  const prefix = step && quote.slice(0, step.index + step[0].length);
  const condition = prefix && prefix.length <= 120 ? prefix : when;
  return [hit.module, hit.applicableVersion, condition].filter(Boolean).join(" · ") || undefined;
}

// Turn imperatives into verifiable checklist items. Never promote a reported
// result or a negated instruction to a new obligation.
function suggest(quote: string, hit: KnowledgeHit) {
  if (hit.outcome || /已通过|已完成|曾经|上次|可能|例如|假如|曾使用|失败了/.test(quote)) return;
  const step = before.exec(quote);
  const tail = step ? quote.slice(step.index + step[0].length).replace(/^[，,：:\s]+/, "") : quote;
  if (/(最多|至多|不超过|上限|不得超过|至少).{0,12}(?:\d|[一二三四五六七八九十两]).{0,4}(次|秒|个|条|分钟)/.test(tail))
    return `按“${tail}”核对配置和边界用例，记录实际值是否符合限制。`;
  if (!action.test(tail)) return;
  if (/不得|禁止|不允许|无需|不必|不要|不能|严禁|跳过|免于|除非|例外|否则/.test(quote))
    return `逐项核对是否遵守以下限制并记录例外：“${quote}”`;
  const required = tail.replace(/^(?:必须|务必|需(?:要)?|应(?:当|该)?|先|要|请|统一)+/, "");
  const pass = /^通过(.{2,120})$/.exec(required);
  if (pass) return `把“${pass[1]}”列入${step && stage.test(step[0]) ? "放行" : "检查"}清单，记录通过结果；没有结果时标为待核实。`;
  const verify = /^(.+?)[，,](?:确认|确保|核对|验证)(.+)$/.exec(required);
  if (verify) {
    const [, operation, result] = verify;
    // Express the invariant of a bounded, non-overselling allocation only
    // when both its resource and the intended outcome are stated explicitly.
    const allocation = /(?:修改|变更|调整|更新|涉及)([\p{L}]{2,12}?)(扣减|分配|预占|扣除|划拨|发放)/u.exec(quote);
    const invariant = allocation && /^(?:不超卖|不超额|不透支)$/.test(result)
      ? `（${allocation[2]}总量不超过可用${allocation[1]}）` : "";
    return `将“${operation}”作为核对项，对照实际结果确认“${result}”${invariant}，记录差异。`;
  }
  const order = /(?:先写|先列|先给|先说明)([^，,。]+?)(?:再写|再列|再给|再说明)([^，,。]+)/.exec(required);
  if (order) return `提交前核对内容顺序：先列“${order[1]}”，再列“${order[2]}”。`;
  if (/优先使用|首先使用/.test(required)) return `按“${required}”逐项检查草稿，再交付。`;
  if (/^(?:使用|采用|配置|启用|关闭|保留|安装|更新|同步)|统一使用/.test(required))
    return `对照当前配置核实“${required}”，列出不一致的项再决定是否调整。`;
  if (!step && !/必须|应当|需要|务必|统一|执行|核对|请/.test(tail)) return;
  return `将“${required}”列为核对项，逐项记录实际结果和未完成项。`;
}

type Point = { item: LocalCandidate; quote: string; condition?: string; rank: number };
function incompatible(a: Point, b: Point) {
  const left = a.item.hit, right = b.item.hit;
  if (compactStage(a.condition ?? "") !== compactStage(b.condition ?? "") || left.roles.join() !== right.roles.join() ||
      left.module !== right.module || left.applicableVersion !== right.applicableVersion) return false;
  const topic = (hit: KnowledgeHit) => compactStage(hit.topic || hit.title).replace(/前(?:测试|验证)/, "前检查");
  const sameQA = left.kind === "qa" && right.kind === "qa" && fold(left.title) === fold(right.title);
  const sameSubject = topic(left) === topic(right) || sameQA;
  const x = compactStage(a.quote), y = compactStage(b.quote);
  if (x === y) return false;
  if (sameSubject && (left.status === "conflict" || right.status === "conflict" ||
    (left.outcome === "failure" && right.outcome === "success") || (left.outcome === "success" && right.outcome === "failure"))) return true;
  const negative = /不得|禁止|不能|无需|不必|免于|不需要|不允许|不要|跳过|不用/;
  const subject = (s: string) => s.replace(negative, "").replace(/必须|需要|允许|务必|应当|应该|通过|执行|进行|要|跑|做|先|[,，]/g, "");
  if (negative.test(x) !== negative.test(y) && subject(x) === subject(y)) return true;
  return sameSubject && (sameQA || /只(?:能|需|做|跑|允许)|仅(?:需|做|跑|允许)|唯一/.test(x + y));
}

function units(points: Point[], check: () => void) {
  const pairs: Point[][] = [], facts: Point[][] = [];
  const disputed = new Set<Point>();
  for (const [i, point] of points.entries()) {
    check();
    for (let j = i + 1; j < points.length; j++) {
      const other = points[j];
      if (!incompatible(point, other)) continue;
      if (!disputed.has(point) || !disputed.has(other)) pairs.push([point, other]);
      disputed.add(point);
      disputed.add(other);
    }
  }
  for (const point of points) if (!disputed.has(point) && point.item.hit.status === "active") facts.push([point]);
  return [...pairs, ...facts];
}

/** Select whole evidence units round-robin. A disputed pair is indivisible. */
export function composeLocal(ctx: LocalContext, batch: LocalBatch, max = 20) {
  const { q, check } = ctx;
  // Only an explicitly named owner in the question can narrow the answer.
  // Never infer it from the caller, a saved scope or the first ranked match.
  const normalized = fold(q).replace(/^(?:请问|帮我|关于|详细说说|在)+/, "");
  const named = batch.items.map(({ owner }) => owner.scope === "project" ? fold(owner.name) : "")
    .filter(name => name.length >= 2 && normalized.startsWith(name) && normalized.length > name.length)
    .sort((a, b) => b.length - a.length)[0];
  const focus = named ? normalized.slice(named.length).replace(/^(?:的|项目|工程|中|里|：|:)+/, "") : q;
  const { plan, matches } = question(focus);
  const byOwner = new Map<string, Point[]>();
  const seen = new Set<string>();
  let partial = batch.partial;
  for (const item of batch.items) {
    check();
    if (named && (item.owner.scope !== "project" || fold(item.owner.name) !== named)) continue;
    if (seen.has(item.identity)) continue;
    seen.add(item.identity);
    const { hit } = item;
    const lines = hit.content.split(/(?<=[。！？!?])|\n+/).map(line => line.trim()).filter(Boolean);
    const quote = lines.find(line => !/[?？]$/.test(line) && matches(hit, line, lines.length === 1));
    if (!quote) continue;
    if (quote.length > 500 || hit.id.length > 160 || [hit.id, hit.title, quote, hit.module, hit.applicableVersion]
      .some(field => field && unsafePath.test(field))) { partial = true; continue; }
    const rank = score(hit, focus, plan);
    const points = byOwner.get(item.owner.id) ?? [];
    points.push({ item, rank, quote, condition: conditionOf(hit, quote) });
    byOwner.set(item.owner.id, points);
  }
  const compare = (a: Point, b: Point) => b.rank - a.rank || b.item.hit.updatedAt.localeCompare(a.item.hit.updatedAt) ||
    a.item.identity.localeCompare(b.item.identity);
  const queues = [...byOwner.values()].map(points => units(points.sort(compare), check)).filter(queue => queue.length)
    .sort((a, b) => compare(a[0][0], b[0][0]));
  const groups = new Map<string, LocalGroup>();
  const citations: LocalAnswer["citations"] = [];
  const keys = new Map<string, string>();
  const used: LocalCandidate[] = [];
  // Coalesce only the displayed statement. Each independent source still
  // consumes an evidence slot and must pass the final authoritative read.
  const stated = new Map<string, string[]>();
  const labels = { message: "自动学习 · 主会话", task: "任务记录", manual: "手动知识", document: "项目文档", summary: "案例归纳", memory: "角色记忆" };
  function cite({ item, quote }: Point) {
    const prior = keys.get(item.identity);
    if (prior) return prior;
    const { hit, owner } = item;
    const key = `E${citations.length + 1}`;
    keys.set(item.identity, key);
    const source = hit.source.kind === "memory" ? `${labels.memory} · ${hit.roles.join("、")}` : labels[hit.source.kind];
    citations.push({ key, entryId: hit.id, owner: owner.name, title: hit.title.slice(0, 160), source, version: hit.version, quote });
    used.push(item);
    return key;
  }
  for (let turn = 0; queues.some(queue => queue.length > turn); turn++) {
    for (const queue of queues) {
      const unit = queue[turn];
      if (!unit) continue;
      if (used.length + unit.filter(p => !keys.has(p.item.identity)).length > max) { partial = true; continue; }
      const [one, two] = unit;
      const { item, quote, condition } = one;
      const { id, name, scope } = item.owner;
      const group: LocalGroup = groups.get(id) ?? { owner: name, scope, facts: [], conflicts: [], suggestions: [] };
      groups.set(id, group);
      const links = { condition, citations: unit.map(cite) };
      const metadata = [item.hit.module, item.hit.applicableVersion].filter(v => v && !quote.includes(v)).join(" · ") || undefined;
      const original = { citations: links.citations, condition: metadata };
      if (two) {
        group.conflicts.push({ ...original, text: `“${trimEnd(quote)}”与“${trimEnd(two.quote)}”不一致。` });
        group.suggestions.push({ ...links, text: `先核对这两条依据的版本和适用条件，确认采用哪一条后再执行。` });
      } else {
        const statement = JSON.stringify([id, item.hit.module, item.hit.applicableVersion, condition, quote]);
        const linksForQuote = stated.get(statement);
        if (linksForQuote) {
          linksForQuote.push(...links.citations);
          continue;
        }
        stated.set(statement, links.citations);
        group.facts.push({ ...original, text: quote });
        const suggestion = suggest(trimEnd(quote), item.hit);
        if (suggestion) group.suggestions.push({ ...(condition && suggestion.includes(condition) ? original : links), text: suggestion });
      }
    }
  }
  const answer: LocalAnswer = { coverage: partial ? "partial" : "complete", groups: [...groups.values()], citations };
  return { answer, used };
}
