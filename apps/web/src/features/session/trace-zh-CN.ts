import { compactionLabels } from '@agent-devdesk/contracts/engine/contracts.js'
import { browserActionLabels } from '@agent-devdesk/contracts/engine/browser.js'
import type { ToolTrace } from '@agent-devdesk/contracts/engine/trace.js'

export const traceCopy = {
  browserAction: browserActionLabels,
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
  command: {
    title: { running: '正在运行命令', completed: '已运行命令', failed: '命令运行失败', cancelled: '命令已中断' },
    prefix: { running: '正在运行', completed: '已运行', failed: '运行失败', cancelled: '已中断' },
    shell: 'Shell',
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
}
