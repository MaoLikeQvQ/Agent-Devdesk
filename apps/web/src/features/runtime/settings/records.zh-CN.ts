export const records = {
  deletedAt: '移入时间', trashScope: '仅显示本项目已删除的任务。恢复后需手动继续执行。',
  emptyTrash: '回收站是空的', purged: '已永久删除任务管理记录', restored: '已恢复任务',
  exportScope: '导出所选任务的执行记录、消息、监控和关联材料。压缩包可能含有敏感信息，分享前请检查。',
  chosen: (count: number, total: number) => '已选 ' + count + ' / ' + total + ' 项任务',
  noMatches: '没有匹配的任务', emptyLog: '暂无服务日志', tail: '最近的服务日志',
  copy: '复制任务 ID', copied: '已复制', copyFailed: '无法复制，请手动选择任务编号',
  initiated: '已发起下载', invalid: '下载内容不完整，请重试', exportFailed: '无法下载完整日志，服务报告采集不完整',
}
