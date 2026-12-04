// workflow 子命令别名数据（叶子模块，无 import）。
// help.mjs 与上级 workflow.mjs 的路由表共用的唯一来源。

// 别名 → canonical：19 条 help 可见别名。
export const WORKFLOW_SUBCOMMAND_ALIASES = {
  verify: 'check',
  lint: 'check',
  gen: 'build',
  index: 'build',
  'init-task': 'new',
  create: 'new',
  ingest: 'import',
  next: 'step',
  'diff-scope': 'scope',
  'check-scope': 'scope',
  'impact-tests': 'test-impact',
  'test-target': 'test-impact',
  card: 'handoff',
  sheet: 'handoff',
  tickets: 'ticket',
  tkt: 'ticket',
  healing: 'heal',
  worktrees: 'worktree',
  wt: 'worktree',
};

// 仅路由别名：web/sweep 没有独立 help 页，帮助回落到默认清单。
export const ROUTING_ONLY_ALIASES = {
  web: 'board',
  sweep: 'archive',
};
