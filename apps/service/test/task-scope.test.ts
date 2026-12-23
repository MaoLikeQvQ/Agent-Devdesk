import assert from "node:assert/strict";
import { test } from "node:test";
import { parseScope, planContext, scopeParameters } from "../src/workflow/task-plan.js";

const parent = { title: "文档", goal: "统一离线文档", criteria: ["无需联网", "保留原链接"], verification: "non_application" as const };
const part = (key: string, dependsOn: string[] = []) => ({
  ...parent, key, title: key, goal: "遵循上述要求", criteria: ["可单独阅读"], independentOutcome: key, dependsOn,
});

test("an explicit empty task list is equivalent to omitting it, never a one-item plan", () => {
  const schema = JSON.parse(JSON.stringify(scopeParameters));
  assert.ok(!schema.required.includes("tasks"));
  assert.equal(schema.properties.tasks.minItems ?? 0, 0);
  assert.match(schema.properties.tasks.description, /\[\]/);
  assert.deepEqual(parseScope(parent), parent);
  assert.deepEqual(parseScope({ ...parent, tasks: [] }), parent);
  for (const tasks of [[part("a")], [part("a"), part("b", ["missing"])],
    [part("a"), part("b", ["a", "a"])], [part("a", ["b"]), part("b", ["a"])]]) {
    assert.throws(() => parseScope({ ...parent, tasks }));
  }
});

test("a dependent proposal receives the parent goal and all acceptance criteria", () => {
  const tasks = [part("api"), part("ui", ["api"])];
  const plan = { id: "plan", ...parseScope({ ...parent, tasks }) };
  assert.deepEqual(plan.tasks, tasks);
  const context = planContext(plan, tasks[1]);
  for (const text of [parent.goal, ...parent.criteria, "仅规划 ui"]) assert.ok(context.includes(text));
});
