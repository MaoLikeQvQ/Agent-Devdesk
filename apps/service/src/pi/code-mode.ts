import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// A VM receives only these capabilities, even when the parent is an implementation Worker.
const safeReads = new Set(["read", "find", "grep", "ls", "search_knowledge", "read_knowledge", "search_memory"]);
let workers = 0;
const maxCalls = 12;
const maxChars = 32_000;

export function codeModeTool(
  grants: ReadonlySet<string>, lifetime: AbortSignal, timeoutMs = 20_000,
): ToolDefinition {
  return {
    name: "codemode", label: "QuickJS", exposure: "model-only", executionMode: "sequential",
    description: "在独立 QuickJS 沙箱中汇总、计算、筛选数据。参数 code 为 JavaScript，可 await tools.工具名(对象)，" +
      "用 text(结果) 输出，ALL_TOOLS 列出本次授权。无 Node、网络、文件系统或模型接口。仅能通过已授权工具调用，最多 12 次。",
    parameters: Type.Object({ code: Type.String({ minLength: 1, maxLength: 24_000 }) }, { additionalProperties: false }),
    async execute(_id, params, signal, _update, ctx) {
      const combined = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
      combined.throwIfAborted();
      let calls = 0;
      const sandbox = new CodemodeSandbox({
        timeoutMs, memoryLimitBytes: 32 * 1024 * 1024,
        acquireWorker() {
          if (workers >= 4) throw new Error("脚本执行数已达上限，请稍后重试");
          workers++;
          return () => { workers--; };
        },
        tools: ctx.tools.filter(tool => safeReads.has(tool.name) || grants.has(tool.name)).map(tool => ({
          name: tool.name, description: tool.description.slice(0, 512), inputSchema: { ...tool.parameters },
          async execute(args, request) {
            const stop = AbortSignal.any([combined, request.signal]);
            stop.throwIfAborted();
            if (++calls > maxCalls) throw new Error("脚本工具调用次数超限");
            if (JSON.stringify(args ?? null).length > 32_000) throw new Error("工具参数过长");
            // SDK re-validates the schema and dispatches tool_call with the parent id.
            const result = await ctx.executeTool(tool.name, args, { signal: stop });
            stop.throwIfAborted();
            const text = result.result.content.flatMap(item => item.type === "text" ? [item.text] : []).join("\n");
            if (result.isError) throw new Error(text.slice(0, 512) || "工具调用被拒绝");
            if (text.length > maxChars) throw new Error("结果过长，请缩小检索范围");
            try { return JSON.parse(text); } catch { return text; }
          },
        })),
      });
      try {
        if (!params || typeof params !== "object" || !("code" in params) || typeof params.code !== "string" || params.code.length > 24_000)
          throw new Error("请输入有效的脚本");
        const result = await sandbox.execute(params.code, { signal: combined });
        combined.throwIfAborted();
        if (!result.ok) {
          if (result.error.kind === "timeout") throw new Error("QuickJS 执行超时，已终止");
          throw new Error("QuickJS 执行失败 · " + result.error.message.slice(0, 512));
        }
        const output = result.output.flatMap(item => item.type === "text" ? [item.text] : []);
        if (result.value !== undefined) output.push(JSON.stringify(result.value));
        const text = output.join("\n");
        return {
          content: [{ type: "text", text: text.length > maxChars ? text.slice(0, maxChars) + "\n（已截断）" : text || "执行完成，无文本输出" }],
          details: { calls: result.calls.slice(0, maxCalls) },
        };
      } finally { await sandbox.close(); }
    },
  };
}
