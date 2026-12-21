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
  investigationProgress: ({ running, completed, failed, cancelled, tokens }: NonNullable<ToolTrace['investigations']>) =>
    [running && running + ' 项进行中', completed && completed + ' 项已完成',
      failed && failed + ' 项失败', cancelled && cancelled + ' 项已取消',
      tokens && tokens.toLocaleString('zh-CN') + ' tokens'].filter(Boolean).join(' · ') || '本轮暂无调查',
  repeated: (label: string, n: number) => label + ' ' + n + ' 次',
  output: '查看输出',
  summary: (name: string, n: number) => name === 'bash' ? '执行了 ' + n + ' 条命令'
    : name === 'browser' ? '浏览器操作 ' + n + ' 次'
    : name === 'read' ? '读取文件 ' + n + ' 次'
    : name === 'grep' || name === 'find' ? '搜索了 ' + n + ' 次'
    : '调用了 ' + n + ' 次工具',
}
