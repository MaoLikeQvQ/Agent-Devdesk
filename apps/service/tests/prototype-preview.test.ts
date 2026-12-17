import { expect, it } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadSettings } from "../src/engine/config.js";
import { Store } from "../src/engine/store.js";
import { PrototypeFiles } from "../src/engine/prototype-files.js";
import { buildFixtureServer, fixtureApi } from "./project-server.js";
import { gitProject, tempDir, testConfig } from "./helpers.js";

it("isolates frozen render URLs from other projects, sessions, files and revisions", async () => {
  const config = testConfig(await gitProject(), await tempDir(), 4310);
  await loadSettings(config);
  const store = new Store(join(config.dataDir, "test.sqlite"));
  const app = await buildFixtureServer(config, store, { logger: false });
  const headers = { host: "127.0.0.1:4310" };
  const post = (url: string, payload = {}) => app.inject({ method: "POST", url, headers, payload });
  let url = "";
  try {
    const session = store.createSession("Main").id;
    const other = store.createSession("Other").id;
    const files = new PrototypeFiles(config.dataDir);
    const { prototype, writeDirectory } = files.prepare(session, "sample", "Sample", [], new Set(), false);
    await writeFile(join(writeDirectory, "index.html"),
      "<!-- Prototype: sample\nTask: none\nChanges: test\nScope: demo\n--><button>Go</button><script src='app.js'></script>");
    await writeFile(join(writeDirectory, "style.css"), "body { margin: 0 }");
    await writeFile(join(writeDirectory, "app.js"), "window.demo = 1");
    const card = await store.publishPreview(session, {
      title: "Sample",
      variants: [
        { id: "sample", label: "Sample", prototype, format: "html" },
        { id: "inline", label: "Inline", content: "<p>Hello</p>", format: "html" },
      ],
    }, undefined, files);
    const render = fixtureApi + "/prototypes/sessions/" + session + "/sample-v1/render";
    expect((await post(render.replace(session, other))).statusCode).toBe(404);
    expect((await post(render.replace(fixtureApi, "/api/projects/P-000000000002"))).statusCode).toBe(404);
    const ticket = await post(render);
    expect(ticket.statusCode).toBe(200);
    url = ticket.json().url;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{48}\/index\.html$/);
    const page = await fetch(url);
    expect(page.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
    expect(page.headers.get("content-security-policy")).toContain("connect-src 'none'");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await page.text()).toContain("pidone-preview-ready");
    await writeFile(join(config.dataDir, prototype.path, "app.js"), "window.demo = 2");
    expect(await (await fetch(new URL("app.js", url))).text()).toBe("window.demo = 1");
    for (const path of ["../app.js", "/api/health", "assets/app.js", "%2e%2e%2fapp.js", "/missing/index.html"]) {
      expect((await fetch(new URL(path, url))).status).toBe(404);
    }
    expect((await fetch(url, { method: "POST" })).status).toBe(404);
    expect((await fetch(url, { headers: { Origin: "https://foreign.example" } })).status).toBe(404);
    const inline = fixtureApi + "/sessions/" + session + "/previews/" + card.messageId + "/render";
    expect((await post(inline, { revision: 2, variantId: "inline" })).statusCode).toBe(409);
    expect((await post(inline, { revision: 1, variantId: "sample" })).statusCode).toBe(404);
    const isolated = await post(inline, { revision: 1, variantId: "inline" });
    expect(await (await fetch(isolated.json().url)).text()).toContain("<p>Hello</p>");
    expect((await fetch(new URL("app.js", isolated.json().url))).status).toBe(404);
  } finally {
    await app.close();
    store.close();
  }
  await expect(fetch(url)).rejects.toThrow();
});
