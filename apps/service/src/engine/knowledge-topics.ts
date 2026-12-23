// These are query hints only. Never use them to merge or supersede facts.
// A qualified subject only expands to alternatives with the same prefix.
const checks = ["发布", "上线", "投产"].flatMap(stage => ["测试", "检查", "验证"].map(kind => stage + "前" + kind));
const logs = ["请求日志", "接口日志", "接口调用日志", "接口调用记录", "api调用日志", "api调用记录", "api日志"];
const managers = ["项目包管理器", "包管理器", "依赖管理工具"];

const releaseQuestion = /^(?:需要|要|应该|得|必须|执行|跑|做|进行|通过|有|什么|哪些|哪类|哪种|哪几项|约定|规定|的)*(?:测试|检查|验证|校验)(?:[?。]|$|流程|要求|规范|有哪些|怎么|如何|叫|名称)/u;

export function relatedTopics(query: string): string[] {
  const text = query.normalize("NFKC").toLowerCase().replace(/\s+/g, "")
    .replace(/^(?:请问|帮我查一下|请查一下|我们|本项目|当前项目|这个项目|项目的|项目)+/u, "");
  if (/支持|兼容/.test(text)) return [];

  // Treat a check of a named resource (e.g. 检查磁盘空间) separately from
  // asking which checks the release process requires.
  const release = /^在?([\p{L}\d._/-]{0,24}?)(?:发布|上线|投产|交付)之?前(.*)$/u.exec(text);
  if (release && releaseQuestion.test(release[2])) return checks.map(topic => release[1] + topic);

  // Only expand a scoped tracing question, not arbitrary monitoring or logs.
  const trace = /^(?:给|为)?([\p{L}\d._/-]{2,24}?)(?:添加|增加|接入|加|的)?链路(?:追踪|跟踪|观测)/u.exec(text);
  if (trace) return ["追踪", "链路追踪", "链路观测"].map(topic => trace[1] + topic);

  const log = /^([\p{L}\d._/-]{0,24}?)(?:接口|api|请求)(?:调用日志|调用记录|日志)/u.exec(text);
  if (log) return logs.map(topic => log[1] + topic);

  if (/^(?:包管理器|依赖管理工具|(?:安装|管理)依赖(?:包)?(?:应该|需要|该)?用(?:什么|哪个|哪种)(?:工具|命令))/.test(text))
    return managers;
  if (/^(?:安装|更新|添加|升级)(?:一个|新的?)?(?:依赖|依赖包)(?:$|[?。])/.test(text)) return managers;
  if (/^(?:数据库|用的是什么数据库|使用的数据库|采用的数据库|用什么数据库|数据存储方案)/.test(text))
    return ["项目数据库"];
  return [];
}
