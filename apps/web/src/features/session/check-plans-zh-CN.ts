import type { CheckAttempt, CheckKind, CheckReason, CheckState } from '@agent-devdesk/contracts/engine/check-plans.js'
import { duration } from './trace-zh-CN'

export const checkCopy = {
  kind: {
    typecheck: '类型检查', test: '测试', build: '构建', lint: '代码规范检查', diff: 'Git 差异检查', status: 'Git 状态',
  } satisfies Record<CheckKind, string>,
  state: {
    success: '成功', failed: '失败', timeout: '超时', interrupted: '中断', stopped: '主动停止', waiting: '等待执行',
    approval: '等待授权', starting: '启动中', running: '运行中', unconfirmed: '待核对', skipped: '跳过', notRun: '未执行',
  } satisfies Record<CheckState, string>,
  reason: {
    dependency: '前置步骤尚未有效通过', approval: '等待本次命令授权', paused: '计划已暂停', stopped: '用户已停止检查',
    denied: '用户已拒绝授权', permission: '当前权限不允许运行', workspace: '工作区与原计划不符',
    inputs: '检查依据已变化，请重新验证受影响的步骤', evidence: '记录不完整，不能沿用上次结果', identity: '无法确认原命令是否仍在运行，请先核对',
    restart: '服务已重启，请继续核对进度', busy: '工作区正忙，请稍后再试', manual: '请选择未通过的步骤重试', notGit: '此目录不是 Git 仓库',
    unavailable: '当前无法执行此项检查',
  } satisfies Record<CheckReason, string>,
  validity: { valid: '结果有效', stale: '结果已失效', unknown: '有效性未知' },
  intent: { paused: '已暂停', stopped: '已停止', denied: '已拒绝授权' },
  progress: (done: number, total: number) => `共享检查计划 · 已完成 ${done}/${total}`,
  passed: '全部通过', incomplete: '仍有未通过项', report: '检查报告',
  scope: '仅供共享会话参考，不作为正式交付或验收证据。',
  tests: (count?: number) => '测试数：' + (count ?? '未知'),
  dependency: '依赖：', independent: '无依赖', noReason: '原因未知',
  plan: '计划标识', attempt: (n: number) => `第 ${n} 次尝试`, identity: '执行标识',
  local: '本机详情', exit: (code?: number) => '退出码：' + (code ?? '未知'),
  started: '开始', ended: '结束', progressAt: '最近进度',
  pause: '暂停', resume: '继续', stop: '停止检查', retry: '重试',
  approval: (name: string) => `允许在共享目录运行本次${name}？`,
  retryBlocked: '暂不能重试，请先核对计划状态与权限。',
  busy: '正在处理操作', isolated: '隔离模式下只能查看共享检查历史。',
  syncing: '正在核对当前会话权限',
  readError: '暂时无法更新检查计划，请重新读取。', refresh: '重新读取',
  controlError: '未确认操作是否生效，请核对最新状态后再操作。',
  saved: '仅显示上次记录',
  summary: (done: number, total: number) => `项目检查 ${done}/${total}`,
  needsRetry: (kind: string) => `${kind}需重试`,
  locate: '查看步骤',
}

// 没有结束回执时不能用当前时间补算终态；待核对时最多显示到最后可证进度。
export function attemptTime(attempt: CheckAttempt, now?: number) {
  const { state, startedAt, lastProgressAt, endedAt, timeoutMs } = attempt
  const saved = state === 'unconfirmed' || (state === 'running' && now === undefined)
  const end = saved ? lastProgressAt : state === 'running' ? now : endedAt
  const elapsed = startedAt !== undefined && end !== undefined && end >= startedAt ? duration(end - startedAt) : '未知'
  return (saved ? '截至最近进度已用 ' : '已用 ') + elapsed + ' · 上限 ' + (timeoutMs > 0 ? duration(timeoutMs) : '未知')
}
