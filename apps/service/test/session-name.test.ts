import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApi } from "../src/http/api.js";
import { Store } from "../src/storage/store.js";
import { Workflow } from "../src/workflow/workflow.js";

test("manual titles survive first message, task updates and restart, rejecting stale writes", async t => {
  const dir = mkdtempSync(join(tmpdir(), "devdesk-name-"));
  const file = join(dir, "store.db");
  const store = new Store(file);
  const workflow = new Workflow(store, dir);
  const app = createApi(workflow);
  t.after(async () => {
    if (store.db.open) {
      await app.close();
      await workflow.close();
      store.db.close();
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const project = store.saveProject({ id: randomUUID(), path: dir, branch: "main", name: "演示" });
  const main = store.ensureMain(project.id);
  const rename = (id: string, name: string, nameVersion = 0) => app.inject({
    method: "PUT", url: "/api/sessions/" + id + "/name", payload: { name, nameVersion },
  });
  for (const invalid of ["  ", "a\nb", "🪴".repeat(101)]) {
    assert.equal((await rename(main.id, invalid)).statusCode, 400);
  }
  assert.equal((await rename(randomUUID(), "测试")).statusCode, 404);
  assert.equal((await rename(main.id, "  规划  ")).statusCode, 200);
  store.chat(main.id, "user", "第一条");
  assert.equal((await rename(main.id, "旧窗口")).statusCode, 409);
  const automatic = store.createSession(project.id);
  store.chat(automatic.id, "user", "首条自动命名");
  assert.equal(store.session(automatic.id).name, "首条自动命名");
  assert.equal((await rename(automatic.id, "旧名称")).statusCode, 409);
  assert.equal((await rename(automatic.id, "🪴".repeat(100), 1)).statusCode, 200);
  const task = workflow.createTask(project, { title: "任务标题", goal: "验收" });
  const linked = store.sessions().find(item => item.taskId === task.id)!;
  assert.equal((await rename(linked.id, "讨论")).statusCode, 200);
  assert.equal(store.task(task.id).title, task.title);
  store.saveTask({ ...task, title: "任务变更" });
  await app.close();
  await workflow.close();
  store.db.close();
  const reopened = new Store(file);
  try {
    assert.equal(reopened.session(main.id).name, "规划");
    assert.equal(reopened.session(linked.id).name, "讨论");
    assert.equal(reopened.task(task.id).title, "任务变更");
  } finally {
    reopened.db.close();
  }
});
