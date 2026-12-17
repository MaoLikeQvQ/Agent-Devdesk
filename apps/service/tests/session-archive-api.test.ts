import { join } from "node:path";
import { expect, it } from "vitest";
import { loadSettings } from "../src/engine/config.js";
import { Store } from "../src/engine/store.js";
import { taskFixture, tempDir, testConfig } from "./helpers.js";
import { buildFixtureServer, fixtureApi } from "./project-server.js";

it("archives and restores project sessions without changing messages, activity time or task state", async () => {
  const config = testConfig(await tempDir(), await tempDir(), 4310);
  await loadSettings(config);
  const file = join(await tempDir(), "sessions.sqlite");
  const legacy = new Store(file);
  const main = legacy.createSession("Main");
  legacy.message(main.id, "user", "Keep this message");
  legacy.raw.exec("ALTER TABLE sessions DROP COLUMN archived");
  legacy.close();

  const store = new Store(file);
  const app = await buildFixtureServer(config, store, { logger: false });
  const headers = { host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310" };
  const update = (id: string, archived: boolean | string) =>
    app.inject({ method: "PUT", url: `${fixtureApi}/sessions/${id}/archive`, headers, payload: { archived } });
  try {
    const before = store.session(main.id);
    expect(before.archived).toBe(false);
    const messages = store.messages(main.id);
    const task = store.insertTask(taskFixture(store, { status: "paused" }));
    const lead = store.createSession(task.title, task.id);
    const beforeTask = store.task(task.id);
    expect((await update(main.id, "false")).statusCode).toBe(400);
    expect((await update("S-missing", true)).statusCode).toBe(404);
    expect((await update(main.id, true)).json()).toEqual({ ...before, archived: true });
    const seq = store.lastSeq;
    expect((await update(main.id, true)).statusCode).toBe(200);
    expect(store.lastSeq).toBe(seq);
    expect((await update(lead.id, true)).json()).toEqual({ ...lead, archived: true });
    const snapshot = await app.inject({ url: fixtureApi + "/snapshot", headers });
    expect(snapshot.json().sessions).toEqual(expect.arrayContaining([
      { ...before, archived: true }, { ...lead, archived: true },
    ]));
    expect((await update(lead.id, false)).json()).toEqual(lead);
    expect(store.task(task.id)).toEqual(beforeTask);
    expect(store.messages(main.id)).toEqual(messages);
    await app.inject({ method: "POST", url: `${fixtureApi}/tasks/${task.id}/delete`, headers });
    expect((await update(lead.id, true)).statusCode).toBe(404);
  } finally {
    await app.close();
    store.close();
  }
  const reopened = new Store(file);
  try {
    expect(reopened.session(main.id).archived).toBe(true);
  } finally { reopened.close(); }
});
