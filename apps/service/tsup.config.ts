import { defineConfig } from "tsup";

// The shared package exports TypeScript sources. Ship executable JS inside the sidecar.
export default defineConfig({ noExternal: [/^@agent-devdesk\/contracts(?:\/|$)/] });
