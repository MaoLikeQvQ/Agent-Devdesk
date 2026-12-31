import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { MemoryContext } from "../src/engine/memory-context.js";
import { MemoryService } from "../src/engine/memory.js";

it("replaces corrected memory and removes deleted memory from reused context", () => {
  const dir = mkdtempSync(join(tmpdir(), "memory-lifecycle-"));
  const memory = new MemoryService(join(dir, "p.db"), join(dir, "g.db"));
  try {
    const context = new MemoryContext(memory, "main");
    const { signal } = new AbortController();
    const user = { role: "user" as const, content: "继续", timestamp: 1 };
    const pref = { title: "构建", type: "preference" as const, content: "old-build" };
    const entry = memory.create({ ...pref, role: "main", scope: "project" });
    const first = context.prepare({ type: "context", messages: [user] }, signal)!;
    expect(JSON.stringify(first.messages)).toContain("old-build");
    const updated = memory.update(entry.id, { ...pref, content: "new-build", expectedVersion: entry.version });
    const next = context.prepare({ type: "context", messages: first.messages }, signal)!;
    expect(JSON.stringify(next.messages)).not.toContain("old-build");
    expect(JSON.stringify(next.messages)).toContain("new-build");
    memory.delete(entry.id, updated.version);
    expect(context.prepare({ type: "context", messages: next.messages }, signal)?.messages).toEqual([user]);
  } finally {
    memory.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
