export const browserActions = [
  "open", "navigate", "tabs", "switch", "back", "forward", "reload", "close_tab", "close",
  "inspect", "click", "dblclick", "hover", "fill", "type", "press", "select", "check", "uncheck",
  "scroll", "drag", "wait", "screenshot", "console", "network", "resize", "dialog", "handoff",
] as const;

export type BrowserAction = typeof browserActions[number];

// Shared by server event summaries and the session activity list. Only known
// actions are public, even when the SDK receives invalid tool arguments.
export const browserActionLabels: Record<BrowserAction, string> = {
  open: "打开新标签页", navigate: "访问网页", tabs: "查看标签页", switch: "切换标签页",
  back: "后退", forward: "前进", reload: "刷新页面", close_tab: "关闭标签页", close: "关闭浏览器",
  inspect: "查看页面内容", click: "点击", dblclick: "双击", hover: "悬停", fill: "填写表单",
  type: "输入文字", press: "按键", select: "选择选项", check: "勾选", uncheck: "取消勾选",
  scroll: "滚动页面", drag: "拖动", wait: "等待页面", screenshot: "截取页面",
  console: "查看控制台", network: "查看网络请求", resize: "调整窗口大小", dialog: "处理网页弹窗", handoff: "交给用户验证",
};

export function isBrowserAction(value: unknown): value is BrowserAction {
  return typeof value === "string" && Object.hasOwn(browserActionLabels, value);
}
