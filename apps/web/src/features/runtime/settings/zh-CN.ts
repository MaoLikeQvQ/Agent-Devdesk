import { copy } from '../../../shared/i18n/zh-CN'
import { computeCopy } from '../../compute/zh-CN'

export const t = {
  tabs: { models: '模型', compute: computeCopy.title, roles: '角色与技能', skills: '全局技能库', memory: '记忆', knowledge: copy.knowledgeBase, usage: '用量', approval: '审批策略', trash:'任务回收站', records:'执行记录', requestLogs: copy.requestLog.title, logs:'服务日志', alerts:'任务提醒' },
  roles: { main: '主助手 Main', taskLead: '任务负责人 TaskLead', worker: '执行者 Worker' },
  levels: { off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' },
  types: { fact: '事实', preference: '偏好', decision: '决策', procedure: '流程' },
  scopes: { project: '当前项目', global: '全局' },
  approval: '确认新任务时选择审批策略，默认由人工验收。已有任务沿用创建时的策略。', human: '人工验收', automatic: '自动验收',
  worker: '任务负责人在委派时为每位执行者指定思考等级。', harness: 'Harness 配置', path: '工作台数据目录下的项目配置文件',
  how: '在该配置文件中填写本地路径、npm: 或 git: 来源，停止并重新打开项目后生效。相对路径从配置文件所在目录解析。仅使用可信代码，主包会替换内置 Harness。',
  mainPackage: '主包', additional: '补充包列表',
  external: '外部技能', load: '加载到全局', scan: '重新扫描', incomplete: '扫描未完成，请重新扫描。', refreshed: '已刷新',
  section: '设置分类', role: '角色', scope: '范围', type: '类型', save: '保存', done: '已保存', pending: '正在处理…',
  models: '运行时模型 · 所有项目共享', shared: '默认模型和角色的模型分配会影响所有项目。首个连接会成为默认模型。',
  workspace: '工作台连接', choose: '请选择', import: '导入连接及密钥', workspaceDefault: '工作台默认连接',
  connection: '编辑连接', add: '新增连接', test: '测试连接', protocol: '协议', model: '模型 ID', url: 'API 地址',
  key: 'API Key', keep: '留空保留已有密钥', window: '上下文窗口', auto: '自动', defaultModel: '默认模型',
  inherit: '跟随默认模型', roleModel: '角色模型 · 所有项目', thinking: '思考等级 · 当前项目', actual: '当前生效',
  instructions: '角色指令', project: '项目指令', skills: '可用技能', refresh: '刷新技能', bundled: '内置技能',
  install: '导入到全局', empty: '暂无记录', unavailable: '不可用', search: '搜索记忆', title: '标题', content: '内容',
  addMemory: '新增记忆', delete: '删除', confirm: '确认删除这条记忆？', cancel: '取消', total: '项目累计 Token',
  estimatedUsd: '标准费率估算', longContextRequests: '长上下文加价次数', unpricedTokens: '未计价 Token',
  historical: '历史连接', cacheRead: '缓存读取', cacheWrite: '缓存写入', unknown: '未记录', memory: '记忆条目',
  costProtection: '提前压缩以降低长上下文费用',
  costProtectionHint: '部分 OpenAI 官方 API 模型单次输入含缓存超过 272,000 Token 时加价。开启后，按原阈值和 240,000 中较小值尝试压缩，仍可能触发加价。',
  threshold: '压缩阈值（%）', compact: '自动压缩', defaultWindow: '默认上下文窗口', context: '上下文策略',
}
