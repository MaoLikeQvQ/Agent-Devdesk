import { chromium } from "playwright";
import { expect, it } from "vitest";
import { BrowserActionError, pageAction } from "../src/browser/page-actions.js";
import { browserAvailability } from "../src/verification/browser-runtime.js";

it("observes and operates the same page without returning editable values or touching the clipboard", async () => {
  const browser = await chromium.launch({ channel: browserAvailability().browserRuntime ?? undefined });
  try {
    const page = await browser.newPage();
    await page.setContent(`<main>
      <h1>操作测试</h1><span hidden>private hidden</span>
      <input type=password value="private password">
      <textarea>private note</textarea>
      <div contenteditable>private edit</div>
      <input id="search:term" placeholder="查询">
      <select><option value="one">private label</option><option value="two">第二项</option></select>
      <input type="checkbox">
      <button>取消</button><button onclick="document.querySelector('h1').textContent='已提交'">提交</button>
      <div style="height:2000px"></div>
    </main>`);
    const result = await pageAction(page, { action: "inspect" }) as {
      text: string;
      controls: { label: string; selector: string }[];
    };
    expect(result.text).toContain("操作测试");
    expect(JSON.stringify(result)).not.toContain("private");
    const selector = result.controls.find(c => c.label === "查询")!.selector;
    await pageAction(page, { action: "fill", selector, text: "浏览器" });
    await pageAction(page, { action: "press", key: "End" });
    await pageAction(page, { action: "type", text: "输入" });
    expect(await page.locator(selector).inputValue()).toBe("浏览器输入");
    await pageAction(page, { action: "select", selector: "select", text: "two" });
    expect(await page.locator("select").inputValue()).toBe("two");
    await pageAction(page, { action: "check", selector: "[type=checkbox]" });
    expect(await page.locator("[type=checkbox]").isChecked()).toBe(true);
    await pageAction(page, { action: "uncheck", selector: "[type=checkbox]" });
    expect(await page.locator("[type=checkbox]").isChecked()).toBe(false);
    await pageAction(page, { action: "click", selector: result.controls.find(c => c.label === "提交")!.selector });
    expect(await pageAction(page, { action: "inspect", selector: "h1" })).toMatchObject({ text: "已提交" });
    await expect(pageAction(page, { action: "press", key: "Meta+v" })).rejects.toThrow(BrowserActionError);
    await expect(pageAction(page, { action: "wait", selector: "#absent", timeoutMs: 100 })).rejects.toThrow();
    await pageAction(page, { action: "scroll", deltaY: 300 });
    await page.waitForFunction(() => scrollY > 0, undefined, { timeout: 2000 });
  } finally { await browser.close(); }
});

it("drags from a handle to viewport coordinates and releases the mouse", async () => {
  const browser = await chromium.launch({ channel: browserAvailability().browserRuntime ?? undefined });
  try {
    const page = await browser.newPage();
    await page.setContent(`<div id="handle" style="position:absolute;left:50px;width:20px;height:100vh"
      onpointerdown="this.setPointerCapture(event.pointerId)"
      onpointermove="if(event.buttons) this.style.left = event.clientX+'px'"></div>`);
    await pageAction(page, { action: "drag", selector: "#handle", toX: 432, toY: 123 });
    await pageAction(page, { action: "hover", x: 440, y: 123 });
    expect(await page.locator("#handle").boundingBox()).toMatchObject({ x: 432 });
    await expect(pageAction(page, { action: "drag", x: 440, y: 100 })).rejects.toThrow(BrowserActionError);
  } finally { await browser.close(); }
});
