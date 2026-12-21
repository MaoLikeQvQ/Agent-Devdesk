// Deterministic binary logistic regression over candidate boundaries.
// All examples are synthetic, authored here. No user, third party, or evaluation corpus.
import { writeFileSync } from "node:fs";
import { candidates } from "../../src/privacy/entity-features.js";

const samples: { features: string[]; target: number }[] = [];
function add(text: string, expected = "") {
  for (const c of candidates(text)) {
    samples.push({ features: c.features, target: Number(text.slice(c.start, c.end) === expected) });
  }
}
for (const name of ["许桂珍", "邓科", "王智超", "张英", "欧阳林", "林小溪", "丁果", "叶落", "刘志新", "陈月", "戴文星", "孔元君", "司马朋", "韩阿若", "宋歌", "江青松"]) {
  for (const lead of ["请通知", "寄给", "经理", "署名：", "员工 ", ""]) {
    for (const end of ["。", "提交了申请", "于九点签收", "先生来访", "说可以", ""]) add(lead + name + end, name);
  }
}
for (const name of ["Adrian Lane", "Nancy Riddle", "Emma Joy Doyle", "Charlie Scott", "Alicia Roberts"]) {
  for (const lead of ["Dear ", "invite ", "contact ", "收件人：", ""]) {
    for (const end of ["", " confirmed the appointment", " sent a letter"]) add(lead + name + end, name);
  }
}
for (const org of ["明远公司", "江北商贸集团", "清泉工作室", "湖滨医院", "南方财务事务所", "Blue Rock LLC", "Union Corp"]) add(org, org);
add("寄至春风大道11号", "春风大道11号");
add("see 52 Hampton Street", "52 Hampton Street");
for (const negative of [
  "文件", "用户", "成功", "请修改配置", "合同", "高质量", "于此处", "项目", "公司", "华东地区", "温度", "常用工具", "请向用户发送账单",
  "请安排高质量工作", "执行程序", "任意", "付款", "项目信息", "高于阈值", "请付款", "由管理员办理", "联系管理员", "地址", "申请", "联系客户",
  "马上传送", "于今日完成", "张开", "林场", "文档内容", "钟表", "易用性", "金钱", "单元格", "处理", "个人信息", "明天", "今天", "金牌", "安静地", "登记",
  "任务完成", "输入", "提交", "程序", "确认", "系统", "开发", "钱款", "页面", "更新", "高温天气", "管理", "付款人", "参数", "请求", "请提交", "执行",
  "Last Name", "Missing Key", "Total Price", "User Name", "Public Access", "Please read First Name", "System Settings", "Application Error", "Order Status",
  "New User Account", "Open File", "Contact Email Address", "Unexpected Input", "Task Failed", "Invalid Token", "Payment Method", "First Name is required",
]) add(negative);

const weights: Record<string, number> = {};
for (let epoch = 0; epoch < 200; epoch++) {
  const gradient: Record<string, number> = {};
  for (const { features, target } of samples) {
    const score = features.reduce((total, key) => total + (weights[key] ?? 0), 0);
    const error = target - 1 / (1 + Math.exp(-score));
    for (const key of features) gradient[key] = (gradient[key] ?? 0) + error;
  }
  for (const [key, change] of Object.entries(gradient)) weights[key] = (weights[key] ?? 0) * 0.999 + change * 0.008;
}
const model = Object.fromEntries(Object.entries(weights).map(([key, value]) => [key, Number(value.toFixed(6))]));
writeFileSync(new URL("../../src/privacy/entity-weights.json", import.meta.url), JSON.stringify(model, null, 2) + "\n");
console.log(samples.length, "training candidates");
