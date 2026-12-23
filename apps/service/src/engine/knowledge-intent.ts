// Control messages are handled locally, before either extractor sees their text.
export function refusesLearning(text: string) {
  const compact = text.normalize("NFKC").replace(/[\s\p{Cf}*_]/gu, "");
  return /(?:不要|不必|无需|禁止|别|不用|不许|不能|不想|不需要|不允许|请勿|勿|取消|停止|拒绝)(?:再|长期|自动|被|去|给我|帮我|完成后)*(?:(?:把|将|对)[^。！？!?；;，,]{1,48})?(?:记住|记忆|保存|记录|学习|记下|留存|记到|记入|存入|复盘|(?:形成|存到|存进|写进|加入|保留在|放进|添加到|写入|放入|录入)[^。！？!?；;，,]{0,12}(?:记忆|知识库))/u.test(compact)
    || /不(?:记录|保存|记住|记下|学习)(?:本轮|本次|这段|这条|这次|以下|下面|上述|上面)/u.test(compact)
    || /不(?:记住|记下|记入|记到|存入|加入|保存到|写入|形成)(?:长期|项目)?(?:记忆|知识库)/u.test(compact)
    || /\b(?:do\s+not|don['’]?t|never)\s+(?:\w+\s+){0,3}(?:remember|store|save|memorize|learn|record)\b/i.test(text);
}

// Keep the development goal, excluding the request to remember it later.
export function reviewGoal(text: string) {
  return text.split(/[。！\n]/u).map(sentence => {
    if (reviewIntent(sentence) !== "later") return sentence;
    const parts = sentence.split(/[，,；;]/u);
    const start = parts.findIndex(part => /完成|结束|交付|合入|合并|做完|改完|验收|通过|搞定|记住|记下|复盘|记忆|\b(after|once|when)\b/iu.test(part));
    return start > 0 ? parts.slice(0, start).join("，") : "";
  }).join(" ").trim();
}

export function reviewIntent(text: string) {
  if (refusesLearning(text)) return "deny";
  if (/[“”"「」『』]|```|(?:例如|举例|假设|引用|转述|示例|原话|如果|他说|她说|同事说)|[?？]/u.test(text)) return;
  const compact = text.normalize("NFKC").replace(/[\s\p{Cf}]/gu, "");
  const later = /(?:完成|结束|交付|合入|合并|做完|改完|修复|解决|验收|通过|搞定)(?:了|成功|之后|以后|过|通过|好|时|后){0,3}(?:后|时|再)|等.{0,24}(?:完成|结束|交付|做完|改完|解决)/u;
  const remember = /(?:记住|记下|记到|记入|复盘|形成(?:一条)?(?:项目)?记忆|沉淀.{0,20}(?:经验|记忆)|(?:写入|存入|保存到|存到|加入|添加到|放到|保存为).{0,10}(?:记忆|知识库))/u;
  if ((later.test(compact) && remember.test(compact)) ||
      /\b(?:after|once|when)\b[^.!?\n]{0,80}\b(?:done|completes?|completed|finished|merged|delivered)\b[^.!?\n]{0,80}\b(?:remember|memorize|save|learn)\b/i.test(text)) return "later";
}
