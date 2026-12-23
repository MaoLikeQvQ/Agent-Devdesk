import { expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fsSync, { promises as fs } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { buildServer } from "../src/engine/app.js";
import { serviceConfig } from "../src/engine/config.js";
import { ExternalSkillCache } from "../src/engine/external-skill-cache.js";
import { ExternalSkillsDiscovery, externalRoots } from "../src/engine/external-skills.js";
import { prepareServiceRoot, ProjectRegistry } from "../src/engine/project-registry.js";
import { ProjectRuntimeManager } from "../src/engine/project-runtime.js";
import { tempDir } from "./helpers.js";

async function sample(home: string, name: string, length: number) {
  const dir = join(home, ".agents", "skills", name);
  await fs.mkdir(dir, { recursive: true });
  const prefix = `---\nname: ${name}\ndescription: 示例\n# `;
  const header = prefix + "x".repeat(length - Buffer.byteLength(prefix) - 4) + "\n---";
  const file = join(dir, "SKILL.md");
  await fs.writeFile(file, header + "\nprivate body");
  return file;
}

it("stops at the exact delimiter across a slice boundary, including synchronous reads", async () => {
  const home = await tempDir();
  const file = await sample(home, "boundary", 1025);
  const discovery = new ExternalSkillsDiscovery("global", externalRoots({ scope: "global", home, env: {} }));
  const open = fs.open.bind(fs);
  const sync = vi.spyOn(fsSync, "readSync");
  const asyncOffsets: number[] = [];
  let fd = -1;
  const spy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (args[0] === file) {
      fd = handle.fd;
      const read = handle.read.bind(handle);
      vi.spyOn(handle, "read").mockImplementation(((...a: [Buffer, number, number, number]) => {
        asyncOffsets.push(a[3] + a[2]);
        return read(...a);
      }) as typeof handle.read);
    }
    return handle;
  });
  try {
    const result = await discovery.refresh();
    expect(result.skills.map(s => s.description)).toEqual(["示例"]);
    expect(asyncOffsets).toEqual([1, 513, 1025]);
    // Vitest infers only the options-object overload, not the positional one.
    const reads: unknown[][] = sync.mock.calls.filter(args => args[0] === fd);
    expect(reads).toHaveLength(1022);
    expect(reads.every(([, , , length, position]) => length === 1 && Number(position) < 1025)).toBe(true);
  } finally { spy.mockRestore(); sync.mockRestore(); }
});

it("a stalled catalog warmup neither owns the write queue nor holds shutdown, and cancellation is retryable", async () => {
  const home = await tempDir();
  const file = await sample(home, "slow", 62000);
  const cache = new ExternalSkillCache(new ExternalSkillsDiscovery("global", externalRoots({ scope: "global", home, env: {} })));
  const config = prepareServiceRoot({ ...serviceConfig(4310, await tempDir()), globalSkillCache: cache });
  const registry = new ProjectRegistry(config);
  const app = await buildServer(config, new ProjectRuntimeManager(config, registry), { logger: false, onClose: async () => registry.close() });
  const opened = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const open = fs.open.bind(fs);
  const spy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    if (args[0] === file) { opened.resolve(); await resume.promise; }
    return open(...args);
  });
  const headers = { host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310" };
  try {
    await app.ready();
    await opened.promise;
    const pending = cache.read();
    const created = await app.inject({ method: "POST", url: "/api/skills", headers, payload: { name: "local", description: "Local" } });
    expect(created.statusCode).toBe(200);
    await app.close();
    resume.resolve();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    const result = await cache.read();
    expect(result.scanStatus).toBe("ready");
    expect(result.skills.map(s => s.name)).toEqual(["slow"]);
  } finally { resume.resolve(); spy.mockRestore(); await app.close(); }
}, 10000);

it("managed service releases the PID and listening port during long external discovery", async () => {
  const home = await tempDir(), data = await tempDir();
  for (let i = 0; i < 24; i++) await sample(home, `sample-${i}`, 60000);
  const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    env: { HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home, PATH: dirname(process.execPath),
      AGENT_DEVDESK_DATA_DIR: data, AGENT_DEVDESK_MANAGED: "1", AGENT_DEVDESK_PORT: "0", PI_CODING_AGENT_DIR: join(home, "pi") },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout });
  const exited = once(child, "exit");
  try {
    const [line] = await once(lines, "line", { signal: AbortSignal.timeout(30000) });
    const { ready, port } = JSON.parse(line);
    expect(ready).toBe(true);
    const pid = join(data, "service.pid");
    expect(await fs.readFile(pid, "utf8")).toBe(String(child.pid));
    for (const path of ["/api/health", "/api/snapshot", "/api/v2/projects"]) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(5000) });
      await res.arrayBuffer();
      expect(res.status).toBe(200);
    }
    if (process.platform === "win32") child.stdin.end(); else child.kill("SIGTERM");
    expect(await once(child, "exit", { signal: AbortSignal.timeout(7000) })).toEqual([0, null]);
    await expect(fs.stat(pid)).rejects.toMatchObject({ code: "ENOENT" });
    const probe = createServer().listen(port, "127.0.0.1");
    try { await once(probe, "listening"); } finally { probe.close(); }
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
});
