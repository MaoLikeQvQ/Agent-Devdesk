// Only a complete statement about the speaker can supply a personal default.
// A matching tag, title or a learning model's classification alone cannot.
export const communicationTopics = ["回复长度", "回复语言", "回复顺序"] as const;
type Preference = { topic: string; value: string; communication: boolean };

const length = /简洁|简短|简明|精简|简练|简略|简要|详细|详尽|展开/;
const language = /中文|英文|英语|汉语|日语|日文|法语|法文|德文|德语/;
const change = /改为|改成|改用|换成|切换到/;

export function personalPreference(text: string): Preference | undefined {
  if (text.length > 120) return;
  const line = text.normalize("NFKC").trim().replace(/[。!]$/, "").replace(/\s+/g, "");
  const rule = line.replace(/^(?:请记住|记住|以后|今后|现在|每次|始终|默认|一律|,)+/u, "").replace(/^我(?:现在|以后)/, "我");
  if (/^我(?:更|比较)?(?:喜欢|习惯|偏好|倾向于?)先(?:讨论|确认|设计)(?:好)?(?:架构|方案),?再(?:开发|实施|实现|写代码)$/.test(rule))
    return { topic: "开发流程偏好", value: "方案优先", communication: false };
  if (/^我(?:更|比较)?(?:喜欢|习惯|偏好|倾向于?)(?:优先选择|优先使用)?(?:本地优先|离线优先|本地运行)(?:的)?(?:技术)?方案$/.test(rule))
    return { topic: "技术选型偏好", value: "本地优先", communication: false };
  if (/^(?:我(?:更|比较)?(?:喜欢|习惯|偏好)|我(?:改为|改成)|改为)(?:通过|用|以)?(?:做|动手做|开发)?(?:实际|实战)?项目(?:实践|实战)?(?:来|的方式)?学习$/.test(rule))
    return { topic: "学习方式", value: "项目实践", communication: false };

  const food = /^我(?:已经)?(?:改为|改成|开始)?(不吃|不喜欢吃|喜欢吃|吃)([\p{Script=Han}]{1,6}?)了?$/u.exec(rule);
  if (food && !/[的和或也都但又吗么呢药]|抗生素|激素|维生素|^[亏苦]$/.test(food[2]) &&
      (food[1] !== "吃" || change.test(line) || /现在|开始/.test(line)))
    return { topic: "饮食偏好·" + food[2], value: food[1], communication: false };

  // One-off formatting instructions are not durable preferences.
  if (!/以后|今后|每次|始终|默认|一律|记住|喜欢|偏好|习惯/.test(line) && !change.test(line)) return;
  const style = rule
    .replace(/^(?:我(?:更|比较)?(?:喜欢|偏好|习惯|希望)|请|你|给我|跟我|对我|我|,)+/u, "")
    .replace(/^(回复|回答|答复)(?:我|时)?/, "")
    .replace(/^(?:请|尽量|保持|都|统一|改为|改成|改用|换成|切换到|使用|用|以|,)+/u, "")
    .replace(/(?:一些|一点|点|些)?(?:的)?(?:回复|回答|答复|沟通|交流|作答)?(?:我)?$/, "");
  if (/^先(?:给出|给|看|说|讲)?结论(?:,?再(?:说|给|讲|解释|分析)(?:原因|过程|依据)?)?$/.test(style))
    return { topic: "回复顺序", value: "结论优先", communication: true };
  if (/^先(?:讲|说|解释|分析)(?:过程|原因|依据),?再(?:说|给出|给|讲)结论$/.test(style))
    return { topic: "回复顺序", value: "过程优先", communication: true };
  if (!/回复|回答|答复|沟通|交流|作答/.test(line)) return;
  if (length.exec(style)?.[0] === style)
    return { topic: "回复长度", value: /详细|详尽|展开/.test(style) ? "详细" : "简洁", communication: true };
  if (/^(?:简体中文|繁体中文)$/.test(style) || language.exec(style)?.[0] === style)
    return { topic: "回复语言", value: style.replace("英语", "英文").replace("汉语", "中文"), communication: true };
}

export function isPreferenceCorrection(text: string) {
  return !!personalPreference(text) && (change.test(text) || /现在|开始/.test(text));
}

export function applicablePersonalTopics(q: string): string[] {
  if (!q.trim()) return [];
  const topics: string[] = [];
  if (!length.test(q) && !/长篇|越短越好|一句话|长文|字以内|不超过\d+字/.test(q)) topics.push("回复长度");
  if (!language.test(q) && !/English|Chinese/i.test(q)) topics.push("回复语言");
  if (!/结论|先解释|先分析|先说|先讲|先给/.test(q)) topics.push("回复顺序");
  if (/开发|实施|实现|架构|设计方案|重构/.test(q) && !/直接(?:改|实现|开发|动手)|只讨论/.test(q))
    topics.push("开发流程偏好");
  if (/技术选型|技术方案|架构|选型|选择.*(?:模型|数据库|框架)/.test(q))
    topics.push("技术选型偏好");
  if (/(?:^|想|我|开始|正在|系统|如何|怎么|继续)学(?:习|会)?|教我|入门教程|学习方式|怎么练习/.test(q))
    topics.push("学习方式");
  const food = /我(?:不|喜欢|能|能不能|不喜欢)?吃|吃什么|吃点|吃饭|聚餐|用餐|点菜|餐厅|餐馆|食谱|菜谱|做饭|做菜|饮食|忌口|早饭|午饭|晚饭|早餐|午餐|晚餐/;
  if (food.test(q) && !/开发|需求|代码|接口|项目|系统|页面|模块|菜单|样式|数据|测试|修复|设计|应用|小程序/.test(q))
    topics.push("饮食偏好");
  return topics;
}
