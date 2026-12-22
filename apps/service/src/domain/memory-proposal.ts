import { memoryCreateSchema } from '@agent-devdesk/contracts/engine/memory.js'
import { z } from 'zod'

export const memoryProposalDescription =
  '新增仅填写 operation 和完整 after，省略 id。修改填写原 id 和完整 after，删除仅填写 operation 和原 id。不能改变原角色或范围。用户须在当前主会话中于 30 分钟内确认。'

// Some providers fill optional text fields with an empty string. Only create
// has no target. Never turn a missing update/delete target into a new entry.
export const memoryProposalInput = z.object({
  operation: z.enum(['create', 'update', 'delete']),
  id: z.string().optional(),
  after: memoryCreateSchema.optional(),
}).strict().refine(
  ({ operation, id }) => operation === 'create' ? !id : !!id?.trim(),
  '新增应省略 id，修改和删除须提供原记忆 id',
).refine(
  ({ operation, after }) => operation === 'delete' ? !after : !!after,
  '新增和修改须提供完整 after，删除应省略 after',
)
