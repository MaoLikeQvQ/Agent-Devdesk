export const workText = {
  details: '会话进度', main: '主会话', busy: '处理中', recovery: '查看恢复选项',
  version: (revision: number) => `交付版本 ${revision}`,
  workers: (done: number, total: number) => `分工完成 ${done}/${total}`,
  more: (count: number) => `另有 ${count} 项`,
}
