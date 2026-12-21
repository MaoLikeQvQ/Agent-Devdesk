export const progressCopy = {
  execution: (title: string) => '查看「' + title + '」的分工和执行记录',
  history: (count: number) => '任务动态 · ' + count,
  otherTasks: (count: number) => '其余 ' + count + ' 个子任务',
  needsAttention: (count: number) => count + ' 项需处理',
  merged: '已合入',
  pending: '正式复验尚未通过',
  checking: '正在复验合入版本',
} as const
