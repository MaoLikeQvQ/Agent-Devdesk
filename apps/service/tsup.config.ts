import { defineConfig } from "tsup";

// 仅将含原生二进制或运行期按包路径解析资源的模块保留在外部，其余纯 JS 依赖全部打入 server.js。
const external = [
  "better-sqlite3",
  "playwright",
  "playwright-core",
  "@fission-ai/openspec",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-codemode",
  "@earendil-works/pi-mcp",
  "node-pty",
  "sharp",
  "unpdf",
];

const bundledPackages = [
  /^@agent-devdesk\/contracts(?:\/|$)/,
  /^fastify(?:\/|$)/,
  /^zod(?:\/|$)/,
  /^drizzle-orm(?:\/|$)/,
  /^typebox(?:\/|$)/,
  /^cross-spawn(?:\/|$)/,
  /^fflate(?:\/|$)/,
  /^saxes(?:\/|$)/,
  /^undici(?:\/|$)/,
  /^yaml(?:\/|$)/,
];

export default defineConfig({
  noExternal: bundledPackages,
  external,
  splitting: false,
  banner: {
    js: 'import { createRequire as __bundleCreateRequire } from "node:module"; const require = __bundleCreateRequire(import.meta.url);',
  },
});
