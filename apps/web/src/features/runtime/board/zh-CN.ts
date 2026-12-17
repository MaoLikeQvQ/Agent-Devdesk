export const boardText = {
  workers: '活跃 Worker', online: '执行中', writing: '最近有输出', unknown: '状态未知',
  count: (shown: number, total: number) => shown === total ? total + ' 项任务' : shown + ' / ' + total + ' 项任务',
  noMatch: '没有匹配的任务', clear: '清除筛选', queued: '待开始', elapsed: '累计执行时间',
  missing: '未记录', notStarted: '尚未计时', show: (n: number) => '展开更早的 ' + n + ' 项任务', less: '收起历史任务',
  review: (revision: number, count: number) => '交付版本 ' + revision + ' · ' + count + ' 项证据',
  delivered: '交付时间',
}
