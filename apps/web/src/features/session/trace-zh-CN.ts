import { compactionLabels } from '@agent-devdesk/contracts/engine/contracts.js'
import { browserActionLabels } from '@agent-devdesk/contracts/engine/browser.js'
import type { LocalCommandDetail, ToolTrace } from '@agent-devdesk/contracts/engine/trace.js'

export function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(seconds / 60)
  return minutes ? minutes + ' 分' + (seconds % 60 ? ' ' + seconds % 60 + ' 秒' : '') : seconds + ' 秒'
}

export function commandProgress(progress: NonNullable<LocalCommandDetail['progress']>, now: number) {
  const { startedAt, lastOutputAt, timeoutMs } = progress
  if (startedAt === undefined) return '等待命令启动'
  const output = lastOutputAt === undefined ? '尚无输出' : '距上次输出 ' + duration(now - lastOutputAt)
  return '已用 ' + duration(now - startedAt) + ' · ' + output + (timeoutMs ? ' · 上限 ' + duration(timeoutMs) : '')
}

export const traceCopy = {
  browserAction: browserActionLabels,
  toolOutcome(failed: number, cancelled: number, commandsOnly: boolean) {
    const unit = commandsOnly ? ' 条' : ' 项'
    return [failed && failed + unit + '失败', cancelled && cancelled + unit + '中断'].filter(Boolean).join('，')
  },
  status: { running: '进行中', completed: '已完成', failed: '失败', cancelled: '已中断' },
  compact: {
    running: compactionLabels.compaction_start + ' · 可能需要一些时间',
    completed: compactionLabels.compaction_done,
    failed: compactionLabels.compaction_failed,
    cancelled: '上下文压缩已中断',
  },
  limit: compactionLabels.compaction_limit,
  reasons: { threshold: '达到压缩阈值', overflow: '上下文超限', manual: '手动压缩' },
  before: (n: number) => '压缩前 ' + n.toLocaleString('zh-CN') + ' tokens',
  after: (n: number) => '压缩后估算 ' + n.toLocaleString('zh-CN') + ' tokens',
  elapsed: (ms: number) => ms < 1000 ? ms + ' 毫秒' : (ms / 1000).toFixed(1) + ' 秒',
  matches: (n: number) => '返回 ' + n + ' 条',
  exit: (n: number) => '退出码 ' + n,
  offset: (n: number) => '从第 ' + n + ' 行开始',
  max: (n: number) => '上限 ' + n,
  skill: '读取技能',
  hidden: '参数已隐藏',
  missing: '未记录详情',
  projectRoot: '项目根目录',
  defaultScope: '默认范围',
  scope: '范围',
  filter: '筛选',
  pattern: '匹配',
  search: '搜索词',
  directory: '目录',
  command: {
    title: { running: '正在运行命令', completed: '已运行命令', failed: '命令运行失败', cancelled: '命令已中断' },
    prefix: { running: '正在运行', completed: '已运行', failed: '运行失败', cancelled: '已中断' },
    shell: 'Shell',
    local: '仅本机',
    stopTurn: '停止本轮',
    syncing: '正在同步命令状态',
    disconnected: '状态暂不可用，正在重连',
    ended: '命令已结束，正在同步结果',
    readFailed: '无法读取本机命令记录',
    missing: '这条记录没有保存完整命令',
    truncated: '输出过长，仅显示已保留的部分',
    noOutput: '无输出',
    copy: '复制命令',
    success: '成功',
  },
  investigationProgress: ({ running, completed, failed, cancelled, tokens }: NonNullable<ToolTrace['investigations']>) =>
    [running && running + ' 项进行中', completed && completed + ' 项已完成',
      failed && failed + ' 项失败', cancelled && cancelled + ' 项已取消',
      tokens && tokens.toLocaleString('zh-CN') + ' tokens'].filter(Boolean).join(' · ') || '本轮暂无调查',
  repeated: (label: string, n: number) => label + ' ' + n + ' 次',
  directoryCount: (n: number) => '列出了 ' + n + ' 个目录',
  commandCount: (n: number) => '执行了 ' + n + ' 条命令',
  runningCommands: (n: number) => '正在执行 ' + n + ' 条命令',
  readCount: (n: number) => '读取文件 ' + n + ' 次',
  searchCount: (n: number) => '搜索 ' + n + ' 次',
  editCount: (n: number) => '编辑文件 ' + n + ' 次',
  editedFiles: (n: number) => '编辑了 ' + n + ' 个文件',
}
