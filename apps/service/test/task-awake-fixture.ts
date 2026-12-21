import { EventEmitter } from "node:events";
import { TaskAwake } from "../src/task-awake.js";

class FakeCaffeinate extends EventEmitter {
  unreferenced = false;
  kills = 0;
  unref() { this.unreferenced = true; }
  kill() { this.kills++; return true; }
}

export function fakeAwake(platform: NodeJS.Platform = "darwin") {
  const warnings: string[] = [];
  const processes: FakeCaffeinate[] = [];
  const awake = new TaskAwake(message => warnings.push(message), platform, () => {
    const child = new FakeCaffeinate();
    processes.push(child);
    return child;
  });
  return { awake, processes, warnings };
}
