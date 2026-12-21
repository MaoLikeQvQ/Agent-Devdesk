import { browserActions } from '@agent-devdesk/contracts/engine/browser.js'
import { z } from 'zod'

const coordinate = z.number().min(0).max(32768)
const distance = z.number().min(-100000).max(100000)
export const browserInput = z.strictObject({
  action: z.enum(browserActions),
  tabId: z.string().max(32).optional().describe('来自 tabs 的标签 ID，省略时使用当前标签'),
  url: z.string().trim().min(1).max(8192).optional().describe('open 新标签或 navigate 当前标签，使用完整 HTTP(S) 地址'),
  selector: z.string().trim().min(1).max(2048).optional().describe('优先使用 inspect 返回的选择器'),
  text: z.string().max(16000).optional().describe('fill 替换、type 输入、select 选择或 dialog 的提示框内容。禁止传入凭据'),
  key: z.string().max(100).optional().describe('press 的单个键或组合键，如 Enter'),
  x: coordinate.optional(), y: coordinate.optional(), toX: coordinate.optional(), toY: coordinate.optional(),
  deltaX: distance.optional(), deltaY: distance.optional(),
  width: z.number().int().min(240).max(3840).optional(),
  height: z.number().int().min(200).max(2160).optional(),
  accept: z.boolean().optional().describe('dialog 预设下一次网页弹窗是否确认，默认取消'),
  timeoutMs: z.number().int().min(100).max(15000).optional(),
})
export type BrowserInput = z.infer<typeof browserInput>
