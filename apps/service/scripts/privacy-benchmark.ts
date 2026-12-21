// Run from apps/service. Output is aggregate counts only. Inputs are synthetic.
import { cpus } from "node:os";
import { spawnSync } from "node:child_process";
import { detectEntities } from "../src/privacy/entities.js";

const zh = ["杨书恒", "谢珂", "高悦", "王诗月", "钱和平", "孙倩", "吴晓琪", "周婧", "欧阳靖", "徐雨欣"];
const en = ["Molly King", "Anna Ross", "Paula Morris", "Jason Davis", "Robert Hunt", "Lee Evans", "Louis Wright", "Jason Black", "Jenny Fields", "Claire Hill"];
const org = ["山岚软件有限公司", "云港贸易公司", "谷风集团", "天平律师事务所", "青铜教育基金会"];
const corp = ["Newbridge Inc", "Clear Gold Ltd", "Pacific Point LLC", "Silverstream Limited", "Woodford GmbH"];
const cases: { lang: string; text: string; labels: string[] }[] = [];
for (let i = 0; i < 10; i++) {
  const z = zh[i], e = en[i], o = org[i % 5], c = corp[i % 5];
  function sample(lang: string, entries: [string, ...string[]][]) {
    for (const [text, ...labels] of entries) cases.push({ lang, text, labels });
  }
  sample("zh", [
    [`请联系${z}确认收货。`, z], [`附录第${i + 1}份由${o}出具`, o], [`📦 ${z}负责跟进。`, z],
    [`邀请${z}参加培训。`, z], [`昨天向${o}支付${i + 1}元`, o], [`请让${z}协助。`, z], [`收货地：海湾路${i}号`, `海湾路${i}号`],
    [`导出第 ${i} 张表格。`], [`今天有 ${i} 条记录。`], [`订单数量必须超过 ${i}。`],
  ]);
  sample("en", [
    [`Write back to ${e}.`, e], [`Sent by ${c} on day ${i}`, c], [`Assigned to ${e} this week`, e],
    [`I work with ${e}.`, e], [`Department #${i} at ${c}`, c], [`${e} is the lead.`, e], [`Move to ${i + 1} Green Street`, `${i + 1} Green Street`],
    [`HTTP code 40${i}`], [`Chapter ${i} - Technical Notes`], [`Update count: ${i}`],
  ]);
  sample("mixed", [
    [`转给${z} and ${e}.`, z, e], [`${o} signed invoice ${i}.`, o], [`谢谢 ${e} 的合作。`, e],
    [`Review by ${z} `, z], [`请联系 ${c} 核实第 ${i} 笔订单。`, c], [`文件来自 ${e} 和${z}。`, e, z], [`请在${o}注册第 ${i} 个 ID。`, o],
    [`预计 ${i} tokens。`], [`请处理 issue #${i}。`], [`请使用第 ${i} 个 Filter Rule。`],
  ]);
}

// Fresh template families and values kept separate from the development probes above.
if (!process.argv.includes("--development")) {
  cases.length = 0;
  const cn = ["林深", "郑月华", "肖红霞", "吴泊安", "薛维", "马思雨", "宋冬", "许柏舟", "赵云舒", "孙泽宇"];
  const us = ["Sean Cooper", "Natalie Ford", "Rachel Brown", "Andy Green", "Amy Grant", "Oscar Wilson", "Frank Scott", "Julie Hill", "Peter Watt", "Bella Fox"];
  for (let i = 0; i < cn.length; i++) {
    const z = cn[i], e = us[i];
    const orgName = ["金枝集团", "君悦医院", "旭阳信息有限公司", "明泉工作室", "静山大学"][i%5];
    const company = ["Clearwater LLC", "Fox Lake Limited", "Springview Ltd", "April Bay Inc", "Riverbend Corp"][i%5];
    const road = `青叶街${i+8}号`;
    const street = `${i+3} Elm Lane`;
    function group(lang: string, examples: [string,...string[]][]) {
      for (const [text, ...labels] of examples) cases.push({ lang, text, labels });
    }
    group("zh", [
      [`附件来自${orgName}，序号${i}`, orgName], [`${z}先生请查看附件`, z],
      [`直接回复${z}即可。`, z], [`请转交${z}办理相关手续`, z],
      [`委托${orgName}参与第${i}期`, orgName], [`货物寄至${road}。`, road], [`请${z}核对票据`, z],
      [`调整第${i}个参数`], [`${i}次调用失败`], [`第${i}版发布成功`],
    ]);
    group("en", [
      [`Could ${e} attend the meeting?`, e], [`Ref ${i} — ${company}`, company],
      [`Check with ${e} before approving.`, e], [`The office moved to ${street}`, street],
      [`Follow up: ${e}`, e], [`Send documents for ${company} #${i}`, company], [`Owner — ${e}!`, e],
      [`Invoice #${i}`], [`Confirm ${i} new requests`], [`Open API version ${i}`],
    ]);
    group("mixed", [
      [`Please notify ${z}、${e}`, z,e], [`中文文档 for ${company} (#${i})`,company],
      [`🙌 ${e}，请查看最新报告。`,e], [`货物运往 ${street}。`,street],
      [`Office ${i}：${orgName}`,orgName], [`${z} is the owner.`,z], [`${e}与${z}已确认`,e,z],
      [`退款 ${i} USD`], [`修正 ${i} 个 bug`], [`review 第 ${i} 份合同`],
    ]);
  }
}

// New templates for a blind run. Never tune weights or candidate generation from these results.
if (!process.argv.includes("--development") && !process.argv.includes("--regression")) {
  cases.length = 0;
  for (let i = 0; i < 10; i++) {
    const z = ["邱广", "陈一丹", "叶姝", "关志鸿", "赵星河", "张凯", "顾雪", "刘峰", "徐甜", "许佳乐"][i];
    const e = ["Jane Woods", "Tony Ray", "Mandy Young", "Aaron Chen", "Mel Page", "April Turing", "Jack Mellow", "Sue Park", "Nancy Evans", "June Lloyd"][i];
    const co = ["兴诚商贸有限公司","禾园教育集团","典石大学","南海医院","鑫源工作室"][i%5];
    const ltd = ["Brightwater LLC","Vale Press Corp","Kingsville Inc","Waves Consulting Ltd","Arbor Bay Limited"][i%5];
    function add(lang: string, rows: [string,...string[]][]) {
      for (const [text,...labels] of rows) cases.push({lang,text,labels});
    }
    add("zh", [
      [`档案${i}：${z}，请签收。`, z], [`请与${z}核对快递单号。`,z], [`替${z}支付交通费用`,z],
      [`${z}正在申请退税`,z], [`${co}已开具第${i}张发票。`,co], [`寄到安华街${i+10}号`,`安华街${i+10}号`], [`第${i}份函件交给${z}。`,z],
      [`采购清单第${i}项`], [`增加第${i}列小计`], [`退还${i}张票`],
    ]);
    add("en", [
      [`The author was ${e}.`,e], [`${e} called this morning.`,e], [`Meeting with ${e} at noon.`,e],
      [`I spoke to ${e} about the budget.`,e], [`The contractor for job ${i} is ${ltd}.`,ltd], [`Company #${i}: ${ltd}`,ltd], [`Deliver at ${i+2} Berry Road.`,`${i+2} Berry Road`],
      [`Run #${i}: No changes`], [`Server Error ${i}`], [`Pick task ${i}.`],
    ]);
    add("mixed", [
      [`经办人 ${z} / ${e}`,z,e], [`客户${z}已同意 draft。`,z], [`Dear ${e}，请查收。`,e],
      [`甲方${i}：${ltd}。`,ltd], [`供应商 №${i} 为${co}。`,co], [`Fwd: ${e}、${z}。`,e,z], [`见附件${i}: ${e} signed.`,e],
      [`Case ${i} 已处理`], [`新增 API ${i}`], [`邮件编号 ref-${i}`],
    ]);
  }
}

type Range = [number, number];
const started = performance.now();
detectEntities(cases[0].text);
const firstCallMs = performance.now() - started;
const spans = cases.map(({text}) => detectEntities(text).map(hit => [hit.start, hit.end] as Range));
function report(group: string, found: Range[][]) {
  for (const lang of ["zh", "en", "mixed"]) {
    let gold = 0, predicted = 0, exact = 0, covered = 0, negatives = 0, changed = 0;
    cases.forEach(({lang: category,text,labels}, i) => {
      if (lang !== category) return;
      if (!labels.length) {
        negatives++;
        if (found[i].length) changed++;
      }
      predicted += found[i].length;
      for (const label of labels) {
        gold++;
        const start = text.indexOf(label);
        const end = start + label.length;
        if (found[i].some(([left,right]) => left === start && right === end)) exact++;
        if (found[i].some(([left,right]) => left <= start && right >= end)) covered++;
      }
    });
    console.log({ group, lang, gold, predicted, exact, covered, negatives, changed,
      precision: exact / (predicted || 1), recall: exact / gold, coverage: covered / gold, falseAlarm: changed / negatives });
  }
}
report("local-entities-v1", spans);
const baseline = cases.map(({text}) => [...text.matchAll(/\b[A-Z][a-z]+ [A-Z][a-z]+\b/g)].map(m => [m.index!, m.index! + m[0].length] as Range));
report("capitalized-pair", baseline);
if (process.argv.includes("--spacy") || process.argv.includes("--spacy-en")) {
  const english = process.argv.includes("--spacy-en");
  const result = spawnSync("python3", ["-I", "-c", `
import sys, json, spacy
models = [spacy.load(lang+"_core_web_sm", enable=["ner"]) for lang in ${english ? '["en"]' : '["en","zh"]'}]
out=[]
for text in json.load(sys.stdin):
    def index(i): return len(text[:i].encode("utf-16-le"))//2
    out.append(sorted(set((index(e.start_char),index(e.end_char)) for nlp in models for e in nlp(text).ents if e.label_ in ["PERSON","ORG","GPE","LOC"])))
print(json.dumps(out))`], { encoding: "utf8", input: JSON.stringify(cases.map(c=>c.text)) });
  if (result.status !== 0) throw new Error("Local spaCy en/zh models unavailable");
  report(english ? "spacy-en" : "spacy-en-zh", JSON.parse(result.stdout));
}
console.log({ cpu: cpus()[0].model, firstCallMs });
const paragraph = cases.map(c=>c.text).join("\n");
for (const size of [256,1000,32000]) {
  const input = paragraph.repeat(Math.ceil(size/paragraph.length)).slice(0,size);
  for (let i=0;i<10;i++) detectEntities(input);
  const times = Array.from({length:100}, () => {
    const start = performance.now();
    detectEntities(input);
    return performance.now() - start;
  }).sort((a,b)=>a-b);
  console.log({ size, p50: times[49], p95: times[94], processMaxRssKiB: process.resourceUsage().maxRSS });
}
