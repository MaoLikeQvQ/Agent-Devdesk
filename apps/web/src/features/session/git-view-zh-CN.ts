export const gitText = {
  changes: '查看会话与工作区变更', session: '会话累计', git: 'Git 工作区',
  emptySession: '本会话暂无变更记录。', unavailable: '当前项目目录不是 Git 工作区根目录。',
  description: '按当前仓库状态分组，不含子模块。同路径仅表示本会话曾修改过该文件，不能确定当前改动者。',
  clean: '没有可显示的工作区变更。', omitted: (n: number) => `另有 ${n} 条受保护、不支持或超出上限的记录未展示。`,
  detached: '分离头指针', initial: '尚无提交', refresh: '刷新 Git 工作区',
  staged: '已暂存', unstaged: '未暂存', conflict: '存在冲突', untracked: '未跟踪',
  status: { M: '修改', A: '新增', D: '删除', T: '类型变化' } as Record<string, string>,
  recorded: '会话有记录', unknown: '来源未知', pathOnly: '仅列路径',
}
