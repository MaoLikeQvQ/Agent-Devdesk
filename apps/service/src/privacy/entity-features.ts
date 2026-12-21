// Candidate boundaries are offsets in the original JS string, including after astral characters.
export type Candidate = {
  start: number;
  end: number;
  kind: "PERSON" | "ORG" | "ADDRESS";
  features: string[];
};

const surnames = new Set("赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏水窦章云苏潘葛范彭郎鲁韦马苗凤花方俞任袁柳鲍史唐费廉岑薛雷贺倪汤滕殷罗毕郝邬安常乐时傅皮卞齐康伍余卜顾孟平黄穆萧尹姚邵汪祁毛禹狄米贝明臧计伏成戴谈宋庞熊纪舒屈项祝董梁杜阮蓝闵席季麻贾路娄危江童颜郭梅盛林刁钟徐邱骆高夏蔡田樊胡凌霍万柯管卢莫房解应丁邓单洪包左石崔段侯龚程邢翁陆白武刘景龙叶黎乔廖曾谭肖温文易付赖邱樊俞贾巫辛薛杨钟牛");
const givenChars = new Set("一二三四五六七八九小晓文宁琳子明华新兰丽娜洋宇飞芳英强刚伟军平安敏杰涛勇瑞鹏辉蓉雪慧红志远勤昊婷青霞玲磊倩峰梅秀辰雨玉芳强琴超俊浩晨乐轩星欣怡彤睿嘉晓岚光白云帆海伦民淑瑶佳可博文静清铭涵泽林皓东南天燕然思妍亮康宏萍洋扬凡毅曼珊风坤卓畅航宁晶青松虹莹诚荣东萱妍丹妮博钧瀚泉恩馨睿哲萌逸鸿源维昕彬楠航鹏阳若帅恒");
const suffixes = /(?:股份有限公司|有限责任公司|有限公司|公司|集团|研究院|事务所|工作室|大学|医院|银行|基金会)/gu;
const orgLead = /(?:^.*(?:任职于|供职于|来自|代表|签约|支付给|联系|公司为|单位为|就职于|入职|委托|支付至|转账至|向|与|给|为|由|在|和)|^)([\p{Script=Han}]{2,30})$/u;
const enOrg = /\b(?:[A-Z][A-Za-z0-9&'-]*[ \t]+){1,6}(?:LLC|Ltd|Inc|Corp|Corporation|Limited|LLP|GmbH|PLC|Company)\b/g;
const properNames = /(?<![\w.@-])(?:[A-Z][a-z]+(?:[-'’][A-Z]?[a-z]+)?[ \t]+){1,3}[A-Z][a-z]+(?:[-'’][A-Z]?[a-z]+)?(?![\w@-])/g;
const prefix = /^(?:(?:Please|Will|Could|Would|Can|Ask|Contact|Dear|Hi|Hello|Call|To|From|For|Notify|Mr|Ms|Dr|Vendor|At|By|The|Send|Cc)\s+)+/;
const technical = /\b(?:Technical|Release|Notes|Getting|Started|Open|Source|Project|Request|Content|Account|Status|File|Error|Page|Client|Server|Login|Access|Command|Type|Name|Token|Config|Key|Settings|Model|Agent|Response|Data|User|Password|Code|System|Manager|Application|Payment|Order|Address|Invoice|Email|Number|Report|New|Read|Write|Save|Contact|Team|Service|Test|Total|Last|First|Input|Output|Build|Time|Price|Message|Version|Update|Task|Privacy|Filter|Mode|Main|Worker|Bank|Company|Sample|Session|Secret|Example|Public|Private|Internal|Loading|Window|Product|Failed|End|Start|Default|Development|Close|Cancel|Delete|Add|Click|Select|No|Invalid|Not|Found|Sign|Unexpected|Bad|Hello|World|Thank|Thanks|Best|Kind|Regards|Good|Morning|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/;
const nameLead = /(?:联系|通知|收件人|负责人|安排|经办人|顾问|邀请|转交|回复|告知|同事|员工|交给|客户|姓名|联系人|由|给|请|向|和|与|让|找|为|收款人|签字|经理|叫|支付给|我是|本人|问|发给|转给|替|派|咨询|关于|审批人|对接|寄给)[:：\s]*$/;
const nameEnd = /^(?:[请由在的将已为和与要可需于去应把对有给是向转发到说与从跟并让正做被会来及后找也签想帮刚再同]|即可|随后|时再|之后|之前|尽快|先行|什么时候|先生|女士|经理|老师|主管|总监|律师|负责|明天|下周|今天|昨天|计划|参加|审核|办理|确认|付款|支付|同意|收到|处理|提交|联系|安排|申请|正在|周[一二三四五六日]|入职|协助|报销|出差|核对|进行|通过|完成|本人|下月|准备|需要|电话|邮箱)/;
const technicalChinese = /[减加税理解款配置码户据序请变修验测试环境金额更单机统提交标调处务发合应从导返回备案现页址报文档能用改分内接口修管建安流项职功模满理任执模制提条值核计存日传看付位资上要登款协审件关格本端首卡活开查规支目]/;
const compound = /^(欧阳|司马|上官|诸葛|夏侯|皇甫|东方|慕容|尉迟|令狐|宇文|司徒|南宫)/;

export function* candidates(text: string): Generator<Candidate> {
  // matchAll clones each iterator, so simultaneous requests do not share lastIndex.
  for (const match of text.matchAll(/(?:住在|寄到|送至|送往|位于|邮寄至|寄至|搬到|前往|(?<!\p{Script=Han}))([\p{Script=Han}]{2,22}(?:路|街|巷|大道|胡同)\d{1,6}号(?:[\dA-Za-z一二三四五六七八九十]+(?:楼|栋|幢|室|单元))*)/gu)) {
    const end = match.index! + match[0].length;
    const address = match[1].replace(/^.*(?:住在|寄到|送至|送往|位于|邮寄至|寄至|搬到|前往)/u, "");
    yield { start: end - address.length, end, kind: "ADDRESS", features: ["zhStreet"] };
  }
  for (const match of text.matchAll(/\b\d{1,6} [A-Za-z]+(?: [A-Za-z]+){0,3} (?:Street|St|Rd|Road|Avenue|Ave|Drive|Dr|Lane|Ln|Blvd|Boulevard)\b/gi)) {
    yield { start: match.index!, end: match.index! + match[0].length, kind: "ADDRESS", features: ["enStreet"] };
  }
  for (const suffix of text.matchAll(suffixes)) {
    const end = suffix.index! + suffix[0].length;
    const head = text.slice(Math.max(0, suffix.index! - 36), suffix.index!).match(/[\p{Script=Han}]+$/u)?.[0];
    if (!head) continue;
    const left = head.match(orgLead)?.[1];
    if (!left || /^(?:贵方|我们|他们|我方|贵司|所属|原有|目标|创建|查询|当前|合作|客户|供应商|提供|更新|测试|本地|默认|获取|一个)$/.test(left)) continue;
    const start = suffix.index! - left.length;
    yield { start, end, kind: "ORG", features: ["zhOrg", left.length > 3 ? "longOrg" : "shortOrg"] };
  }
  for (const org of text.matchAll(enOrg)) {
    const value = org[0].replace(prefix, "");
    if (!value.includes(" ")) continue;
    const end = org.index! + org[0].length;
    yield { start: end - value.length, end, kind: "ORG", features: ["enOrg"] };
  }
  for (const name of text.matchAll(properNames)) {
    const value = name[0].replace(prefix, "");
    const words = value.split(/[ \t]+/);
    if (words.length < 2 || words.length > 3) continue;
    const end = name.index! + name[0].length;
    const start = end - value.length;
    const features = ["en", "words" + words.length];
    if (technical.test(value)) features.push("technical");
    if (/(?:email|contact|pay|ask|call|signed by|dear|manager|reviewer|notify|to|from|for|姓名|联系|发给|收件人)[:：\s]+$/i.test(text.slice(Math.max(0, start - 32), start))) features.push("enLead");
    if (/^(?:\s+(?:will|has|said|is|at|confirmed|joined|approved|to)\b)/i.test(text.slice(end, end + 20))) features.push("enEnd");
    yield { start, end, kind: "PERSON", features };
  }
  for (let start = 0; start < text.length; start++) {
    if (!surnames.has(text[start]) && !"欧司上诸皇东慕尉令宇南".includes(text[start])) continue;
    const width = compound.test(text.slice(start, start + 2)) ? 2 : 1;
    if (width === 1 && !surnames.has(text[start])) continue;
    const before = text.slice(Math.max(start - 16, 0), start);
    const lead = nameLead.test(before);
    const edge = !/\p{Script=Han}$/u.test(before);
    if (!lead && !edge && width === 1) continue;
    for (const length of [1, 2]) {
      const end = start + width + length;
      const given = text.slice(start + width, end);
      if (given.length !== length || !/^\p{Script=Han}+$/u.test(given)) break;
      const after = text.slice(end, end + 8);
      const features = ["zh", "length" + length];
      if (/^(?:谢谢|文件|文章|文本|文案|文字|安全|安装|安排|管理员|访问|当前|所有|消息|参数|页面|提交|信息|项目|单击|时间|房间|高亮|输入|用户|处理|确认|任务|发布|审核|申请|程序|常规|付款|系统|单位|完成|成品|成功|开发|取消|活动|费用|配置|数据|日志|银行|公司|支持|邮箱|返回|更新|修改|平台|希望|支付|登录|内部|外部|国际|地址|付款人|简体|英文|金额|云端|明天|付费|帮助|中文|项目组|团队|前端|产品|行为|测试|内容|过程|功能|订单|姓名|密码)$/.test(text.slice(start, end))) continue;
      if (lead) features.push("lead");
      if (edge) features.push("edge");
      if (width === 2) features.push("compound");
      const boundary = !/^\p{Script=Han}/u.test(after) || nameEnd.test(after);
      if (boundary) features.push("boundary");
      const known = [...given].filter(c => givenChars.has(c)).length;
      if (known === length) features.push("given");
      else if (known) features.push("partial");
      if (technicalChinese.test(given) && known === 0) features.push("technicalZh");
      if (nameEnd.test(given.slice(-1) + after) && length === 2) features.push("overshoot");
      yield { start, end, kind: "PERSON", features };
    }
  }
}
