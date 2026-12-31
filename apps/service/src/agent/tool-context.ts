import { createHash } from "node:crypto";
import type { ContextEvent, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const paged = new Set(["read", "grep", "find", "ls", "run_targeted_check", "inspect_workspace"]);
const pageSize = 6000;

// The session already persists tool messages. Index only text visible in this
// request, never scan another branch or bring compacted messages back.
export class ToolContext {
  private pages = new Map<string, string>();

  readonly tool: ToolDefinition = {
    name: "read_tool_output", label: "读取历史输出",
    description: "按摘要中的 ref 分段读取本次上下文中已有的历史输出。offset 从 0 开始。确认文件现状时请重新读取文件。",
    parameters: Type.Object({
      ref: Type.String({ pattern: "^[a-f0-9]{24}$" }),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
    }, { additionalProperties: false }),
    execute: async (_, params, signal) => {
      signal?.throwIfAborted();
      const { ref, offset = 0 } = params as { ref: string; offset?: number };
      const text = this.pages.get(ref);
      if (!text || offset >= text.length) throw new Error("历史输出或位置不可用，请核对当前摘要");
      const end = Math.min(text.length, offset + pageSize);
      const page = { ref, offset, next: end < text.length ? end : null, text: text.slice(offset, end) };
      return { content: [{ type: "text", text: JSON.stringify(page) }], details: {} };
    },
  };

  project({ messages }: ContextEvent) {
    this.pages.clear();
    const calls = new Map<string, string>();
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      for (const part of message.content) {
        if (part.type === "toolCall" && part.name === "read") calls.set(part.id, JSON.stringify(part.arguments));
      }
    }
    const seen = new Set<string>();
    const projected = messages.slice();
    let batches = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role === "assistant") batches++;
      if (message.role !== "toolResult" || message.isError || !paged.has(message.toolName) ||
          message.content.length !== 1 || message.content[0].type !== "text") continue;
      const text = message.content[0].text;
      if (text.length < 1024) continue;
      const args = message.toolName === "read" && calls.get(message.toolCallId);
      const key = args && createHash("sha256").update(args).update("\0").update(text).digest("hex");
      const repeated = key && seen.has(key);
      if (key) seen.add(key);
      if (!repeated && (batches < 2 || text.length <= 12000)) continue;
      const ref = createHash("sha256").update(message.toolCallId).update("\0").update(text).digest("hex").slice(0, 24);
      this.pages.set(ref, text);
      const hint = "历史输出共 " + text.length + " 字符，可用 read_tool_output 分段读取，ref=" + ref;
      const preview = repeated ? "后续相同范围的读取内容一致。" + hint
        : text.slice(0, 1000) + "\n…[" + hint + "]…\n" + text.slice(-2000);
      projected[i] = { ...message, content: [{ type: "text", text: preview }] };
    }
    return { messages: projected };
  }
}
