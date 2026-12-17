import { resolve } from "node:path";
import type { Options } from "tsup";

// Compile the contracts belonging to the checked-out revision. The dependency
// symlink points at the developer workspace, whose sources may have changed.
export default {
  noExternal: ["@agent-devdesk/contracts"],
  esbuildOptions(options) {
    options.alias = { "@agent-devdesk/contracts": resolve("../../packages/contracts/src") };
  },
} satisfies Options;
