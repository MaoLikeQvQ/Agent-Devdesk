import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { serviceConfig } from "../src/engine/config.js";
import { prepareServiceRoot, ProjectRegistry } from "../src/engine/project-registry.js";
import { ProjectRuntimeManager } from "../src/engine/project-runtime.js";
import { connectionForImages, mediaSessionAccess } from "../src/media/access.js";
import { PiCapabilities } from "../src/pi/service.js";
import { Store } from "../src/storage/store.js";
import { gitProject, tempDir } from "./helpers.js";

async function fixture() {
  const root = await tempDir();
  const config = prepareServiceRoot(serviceConfig(4310, join(root, "app"), join(root, "pi")));
  const registry = new ProjectRegistry(config);
  const projects = new ProjectRuntimeManager(config, registry);
  const store = new Store(":memory:");
  const access = mediaSessionAccess(store, () => projects);
  return { root, store, projects, access, read: access.imageConnection!, async close() {
    try { await projects.close(); } finally { registry.close(); store.db.close(); }
  } };
}

it("rechecks each workspace Main selection and keeps the original connection private to its media tools", async () => {
  const f = await fixture();
  const { store, read } = f;
  const pi = new PiCapabilities(f.root, f.access);
  try {
    const project = store.saveProject({ id: randomUUID(), name: "project", path: f.root, branch: "main" });
    const main = (projectId: string | null) => ({ projectId, sessionId: store.createSession(projectId).id });
    const first = main(project.id), second = main(project.id), ungrouped = main(null);
    expect(read(ungrouped)).toBeUndefined();
    const save = (name: string) => store.saveConnection({ id: randomUUID(), name, modelId: "chat", protocol: "openai-responses",
      baseUrl: "https://example.invalid/v1", apiKey: "test-only-" + name });
    const fallback = save("default"), local = save("project"), selected = save("session");
    store.setDefaultConnection(fallback.id);
    store.setOverrides(project.id, [{ id: "main", connectionId: local.id }], store.projectRoles(project.id).version);
    store.setSessionPreferences(first.sessionId, { connectionId: selected.id });
    expect(read(second)?.connectionId).toBe(local.id);
    expect(read(ungrouped)?.connectionId).toBe(fallback.id);
    store.setSessionPreferences(ungrouped.sessionId, { connectionId: selected.id });
    expect(read(ungrouped)?.connectionId).toBe(selected.id);
    const original = read(first);
    expect(original).toEqual({ baseUrl: selected.baseUrl, protocol: selected.protocol, apiKey: selected.apiKey, connectionId: selected.id });

    const tools = vi.spyOn(pi.media, "tools");
    const capabilities = pi.prepare(first, "main", original);
    expect(tools).toHaveBeenCalledWith(first, original, expect.any(AbortSignal));
    expect(JSON.stringify([capabilities.scope, capabilities.tools, pi.snapshot(first)])).not.toContain(selected.apiKey);
    store.saveConnection({ ...selected, apiKey: "test-only-rotated" });
    expect(read(first)?.apiKey).not.toBe(original?.apiKey);
    expect(tools.mock.calls[0][1]?.apiKey).toBe(selected.apiKey);
    capabilities.close();
    expect(tools.mock.calls[0][2]?.aborted).toBe(true);
    pi.prepare(first, "worker").close();
    expect(tools).toHaveBeenCalledTimes(1);
    expect(() => read({ ...first, projectId: null })).toThrow();
    store.setSessionArchived(first.sessionId, true);
    expect(() => read(first)).toThrow();
  } finally {
    await pi.media.close();
    pi.web.dispose();
    pi.db.close();
    await f.close();
  }
});

it("uses Git Main's managed connection and refuses a stale runtime or another project's settings", async () => {
  const f = await fixture();
  try {
    f.store.setModel({ baseUrl: "https://workspace.invalid/v1", apiKey: "workspace-only", modelId: "chat", protocol: "openai-completions" });
    const project = await f.projects.add(await gitProject());
    const runtime = await f.projects.start(project.id);
    const scope = { projectId: project.id, runtimeId: runtime.config.runtimeId!, sessionId: runtime.store.sessions()[0].id };
    expect(f.read(scope)).toBeUndefined();
    const settings = runtime.factory.modelSettingsStore;
    const defaults = settings.save({ expectedRevision: 0, modelId: "default", protocol: "openai",
      baseUrl: "https://default.invalid/v1", apiKey: "test-default" });
    expect(f.read(scope)?.connectionId).toBe(defaults.defaultModelId);
    settings.save({ expectedRevision: 1, modelId: "main", protocol: "openai-responses", assignTo: "main",
      baseUrl: "https://main.invalid/v1", apiKey: "test-main" });
    const { connection } = await runtime.factory.resolveModel("main");
    expect(connection?.modelId).toBe("main");
    expect(f.read(scope)).toEqual(connectionForImages(connection, connection?.id));
    settings.assign({ expectedRevision: 2, roles: { main: null } });
    expect(f.read(scope)?.connectionId).toBe(defaults.defaultModelId);
    expect(() => f.read({ ...scope, runtimeId: "stale" })).toThrow();
  } finally { await f.close(); }
});
