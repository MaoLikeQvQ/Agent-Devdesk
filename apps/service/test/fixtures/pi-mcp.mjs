import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const log = process.argv[2];
const record = value => appendFileSync(log, value + "\n");
record("start " + process.pid);
const input = createInterface({ input: process.stdin });
input.on("line", line => {
  const { method, id, params } = JSON.parse(line);
  if (id == null) return;
  record(method);
  let result;
  switch (method) {
    case "initialize":
      result = { protocolVersion: "2025-11-25", capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "fixture", version: "2.0" } };
      break;
    case "tools/list":
      result = { tools: [
        { name: "lookup", description: "查询本地对象", annotations: { readOnlyHint: true }, inputSchema: {
          type: "object", properties: { key: { type: "string" } }, required: ["key"], additionalProperties: false,
        } },
        { name: "write_record", description: "写入对象", inputSchema: { type: "object", properties: {} } },
      ] };
      break;
    case "tools/call":
      record("call " + params.name + " " + JSON.stringify(params.arguments));
      if (params.arguments.key === "wait") return;
      result = { content: [{ type: "text", text: "fixture-value-" + params.arguments.key }] };
      break;
    case "resources/list":
      result = { resources: [{ name: "索引", uri: "fixture://index" }] };
      break;
    case "resources/templates/list":
      result = { resourceTemplates: [{ name: "条目", uriTemplate: "fixture://entry/{id}" }] };
      break;
    case "resources/read":
      result = { contents: [{ uri: params.uri, text: "fixture-resource-" + params.uri }] };
      break;
    default:
      result = {};
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
});
