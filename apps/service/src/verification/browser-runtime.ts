import type { BrowserRuntime } from '@agent-devdesk/contracts';
import { accessSync, constants } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
let playwrightCache: typeof import('playwright') | undefined;

// 按需加载 Playwright，避免服务启动时同步载入全部浏览器驱动模块。
function loadPlaywright(): typeof import('playwright') {
  return (playwrightCache ??= require('playwright') as typeof import('playwright'));
}

function executable(path: string) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Match the standard channel locations used by Playwright, never attach to a running profile.
function systemBrowser(channel: 'chrome' | 'msedge') {
  const chrome = channel === 'chrome';
  if (process.platform === 'darwin') {
    const app = chrome ? 'Google Chrome' : 'Microsoft Edge';
    return executable(`/Applications/${app}.app/Contents/MacOS/${app}`);
  }
  if (process.platform === 'linux') {
    return executable(chrome ? '/opt/google/chrome/chrome' : '/opt/microsoft/msedge/msedge');
  }
  if (process.platform !== 'win32') return false;
  const path = chrome ? 'Google/Chrome/Application/chrome.exe' : 'Microsoft/Edge/Application/msedge.exe';
  const { LOCALAPPDATA, PROGRAMFILES, HOMEDRIVE } = process.env;
  const roots = [LOCALAPPDATA, PROGRAMFILES, process.env['PROGRAMFILES(X86)']];
  if (HOMEDRIVE) roots.push(HOMEDRIVE + '/Program Files', HOMEDRIVE + '/Program Files (x86)');
  return roots.some(root => root && executable(join(root, path)));
}

function candidates(): BrowserRuntime[] {
  const result: BrowserRuntime[] = [];
  if (executable(loadPlaywright().chromium.executablePath())) result.push('chromium');
  if (systemBrowser('chrome')) result.push('chrome');
  if (systemBrowser('msedge')) result.push('msedge');
  return result;
}

export function browserAvailability() {
  const browserRuntime = candidates()[0] ?? null;
  return { browserRuntime, chromiumInstalled: browserRuntime === 'chromium' };
}

const names = { chromium: 'Playwright Chromium', chrome: 'Google Chrome', msedge: 'Microsoft Edge' };

export async function launchBrowser(server: string, timeout: number, signal: AbortSignal) {
  const failed: string[] = [];
  for (const channel of candidates()) {
    signal.throwIfAborted();
    try {
      const browser = await loadPlaywright().chromium.launch({
        channel, timeout,
        proxy: { server, bypass: '<-loopback>' },
        args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
      });
      return { browser, name: names[channel], failed };
    } catch {
      signal.throwIfAborted();
      failed.push(names[channel]);
    }
  }
  const reason = failed.length ? failed.join('、') + ' 启动失败' : '未检测到 Chromium、Chrome 或 Edge';
  throw new Error(reason + '。请检查浏览器运行权限，或在设置的运行环境中安装 Chromium。');
}

// 空目录参数让 Playwright 为本次会话创建临时配置，绝不附加到用户的日常浏览器。
export async function launchSessionBrowser(signal: AbortSignal, headless = false, proxy?: string) {
  const failed: string[] = [];
  for (const channel of candidates()) {
    signal.throwIfAborted();
    try {
      const context = await loadPlaywright().chromium.launchPersistentContext('', {
        channel, headless, viewport: null, timeout: 15000, acceptDownloads: false,
        proxy: proxy ? { server: proxy, bypass: '<-loopback>' } : undefined,
        args: ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
      });
      if (signal.aborted) {
        await context.close();
        signal.throwIfAborted();
      }
      return { context, name: names[channel] };
    } catch {
      signal.throwIfAborted();
      failed.push(names[channel]);
    }
  }
  const reason = failed.length ? failed.join('、') + ' 启动失败' : '未检测到 Chromium、Chrome 或 Edge';
  throw new Error(reason + '。请检查浏览器运行权限或在设置的运行环境中安装 Chromium。');
}
