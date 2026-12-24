import type { BrowserStep } from '@agent-devdesk/contracts';
export type { BrowserStep } from '@agent-devdesk/contracts';

import { randomUUID } from 'node:crypto';
import { launchBrowser } from './browser-runtime.js';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright';
import { previewUrl, startPreviewProxy } from './browser-origin.js';

type Emit = (kind: string, text: string, data?: unknown) => void;
const timeout = 10_000;
const descriptions = {
  goto: '打开页面', click: '点击元素', fill: '填写内容', text: '检查元素文字', exactText: '精确检查文字', visible: '检查元素可见性',
};

async function executeStep(page: Page, step: BrowserStep, anchor: URL): Promise<void> {
  if (step.kind === 'goto') {
    const target = previewUrl(step.value?.trim() || anchor.href, anchor);
    const response = await page.goto(target.href, { waitUntil: 'domcontentloaded' });
    if (response && response.status() >= 400) throw new Error(`预览返回 HTTP ${response.status()}`);
    return;
  }
  if (!step.selector?.trim()) throw new Error('此步骤需要填写元素定位条件');
  const element = page.locator(step.selector);
  switch (step.kind) {
    case 'click': {
      // Some rows reveal their actions only when a pointer enters the row.
      // Move there first. The click still has to pass normal hit testing.
      if (await element.evaluate(node => getComputedStyle(node).pointerEvents === 'none')) {
        await element.scrollIntoViewIfNeeded();
        const box = await element.boundingBox();
        if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      }
      await element.click();
      break;
    }
    case 'fill':
      if (step.value === undefined) throw new Error('填写步骤需要提供内容');
      await element.fill(step.value);
      break;
    case 'text':
    case 'exactText': {
      if (!step.value?.trim()) throw new Error('文字断言需要填写预期内容');
      const expected = step.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      await element.filter({ hasText: new RegExp(step.kind === 'exactText' ? '^' + expected + '$' : expected) }).waitFor({ state: 'visible' });
      break;
    }
    case 'visible':
      await element.waitFor({ state: 'visible' });
      break;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type BrowserInput = { url: string; steps: BrowserStep[]; artifactDir: string };

export function runBrowser(input: BrowserInput, signal: AbortSignal, emit: Emit) {
  return visitPreview(input, signal, emit, false);
}

export function inspectPreview(url: string, signal: AbortSignal) {
  return visitPreview({ url, steps: [], artifactDir: '' }, signal, () => {}, true);
}

async function visitPreview(
  input: BrowserInput,
  signal: AbortSignal,
  emit: Emit,
  inspect: boolean,
): Promise<{ success: boolean; output: string; screenshot?: string }> {
  signal.throwIfAborted();
  const lines: string[] = [];
  const record = (text: string, data?: unknown) => {
    lines.push(text);
    emit('check.browser_step', text, data);
  };
  let screenshot: string | undefined;
  let context: BrowserContext | undefined;
  let closeContext: Promise<void> | undefined;
  let browser: Browser | undefined;
  let proxy: Awaited<ReturnType<typeof startPreviewProxy>> | undefined;
  let lastFailure: unknown;
  const abort = () => { closeContext ??= context?.close().catch(() => undefined); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    const anchor = previewUrl(input.url);
    if (!inspect && !input.steps.some(step => step.kind === 'text' || step.kind === 'exactText' || step.kind === 'visible')) {
      throw new Error('浏览器验收至少需要一条文字或可见性断言');
    }
    proxy = await startPreviewProxy(anchor);
    const launched = await launchBrowser(proxy.url, timeout, signal);
    browser = launched.browser;
    signal.throwIfAborted();
    if (launched.failed.length) lines.push(launched.failed.join('、') + ' 启动失败');
    const runtime = launched.name + ' ' + browser.version();
    lines.push(runtime);
    emit('check.browser_started', runtime);
    context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
    signal.throwIfAborted();
    context.setDefaultTimeout(timeout);
    context.setDefaultNavigationTimeout(timeout);
    let blockedNavigation: Error | undefined;
    context.on('request', request => {
      if (!request.isNavigationRequest()) return;
      try {
        previewUrl(request.url(), anchor);
      } catch (error) {
        blockedNavigation ??= new Error(errorText(error));
      }
    });
    await context.route('**/*', async route => {
      try {
        previewUrl(route.request().url(), anchor);
      } catch {
        await route.abort('blockedbyclient');
        return;
      }
      await route.continue();
    });

    const page = await context.newPage();
    const steps: BrowserStep[] = input.steps[0]?.kind === 'goto' ? input.steps : [{ kind: 'goto' }, ...input.steps];
    try {
      for (const [index, step] of steps.entries()) {
        signal.throwIfAborted();
        const target = step.kind === 'goto' ? '' : ' ' + step.selector;
        const label = `${index + 1}. ${descriptions[step.kind]}${target} `;
        emit('check.browser_step', label, { index, kind: step.kind, status: 'running' });
        try {
          signal.throwIfAborted();
          if (blockedNavigation) throw blockedNavigation;
          await executeStep(page, step, anchor);
          signal.throwIfAborted();
          if (blockedNavigation) throw blockedNavigation;
          previewUrl(page.url(), anchor);
          record(`${label}通过`, { index, kind: step.kind, status: 'passed' });
        } catch (error) {
          signal.throwIfAborted();
          const message = errorText(blockedNavigation ?? error);
          record(`${label}失败：${message}`, { index, kind: step.kind, status: 'failed' });
          lastFailure = error;
          break;
        }
      }
    } finally {
      if (inspect && !lastFailure && !signal.aborted) {
        record((await page.locator('body').ariaSnapshot()).slice(0, 12000));
      }
      if (!inspect && !signal.aborted && !page.isClosed()) {
        try {
          await mkdir(input.artifactDir, { recursive: true });
          const path = resolve(input.artifactDir, `preview-${randomUUID()}.png`);
          await page.screenshot({ path, timeout, fullPage: true });
          screenshot = path;
          emit('check.browser_screenshot', '浏览器截图已保存', { screenshot });
        } catch (error) {
          lastFailure ??= error;
          if (!signal.aborted) record(`浏览器截图保存失败：${errorText(error)}`);
        }
      }
    }
    if (blockedNavigation && !lastFailure) {
      lastFailure = blockedNavigation;
      record(blockedNavigation.message);
    }
  } catch (error) {
    signal.throwIfAborted();
    lastFailure = error;
    record(errorText(error), { status: 'failed' });
  } finally {
    signal.removeEventListener('abort', abort);
    try {
      try {
        await (closeContext ?? context?.close());
      } finally {
        await browser?.close();
      }
    } catch (error) {
      lastFailure ??= error;
      if (!signal.aborted) record(`浏览器关闭失败：${errorText(error)}`);
    } finally {
      await proxy?.close();
    }
  }
  signal.throwIfAborted();
  return { success: !lastFailure, output: lines.join('\n'), screenshot };
}
