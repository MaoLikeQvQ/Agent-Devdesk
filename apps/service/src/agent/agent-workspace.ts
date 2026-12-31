import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  createEditToolDefinition, createGrepToolDefinition, createReadToolDefinition, createWriteToolDefinition,
  detectSupportedImageMimeTypeFromFile, type ExtensionFactory, type ToolDefinition,
} from '@earendil-works/pi-coding-agent';

const readTools = new Set(['read', 'find', 'grep', 'ls']);
const writeTools = new Set(['write', 'edit']);

export function within(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
}

export function isGitPath(root: string, path: string): boolean {
  return relative(root, path).split(sep).some(part => part.toLowerCase() === '.git');
}

function protectedWrite(root: string, path: string) {
  return isGitPath(root, path) || relative(root, path).split(sep)[0].toLowerCase() === 'openspec';
}

export async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // A dangling link must not be treated as a normal missing file.
    const info = await lstat(path).catch((failure: NodeJS.ErrnoException) => {
      if (failure.code !== 'ENOENT') throw failure;
    });
    if (info?.isSymbolicLink()) throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(await canonicalPath(parent), basename(path));
  }
}

export function workspaceTools(options: {
  cwd: string;
  tools: string[];
  writeRoot?: string;
  sourceProject?: string;
  writePaths?: string[];
  assertWritable?: (path?: string, directory?: boolean) => void;
  onSkillRead?: (path: string) => void;
  skillRoots: Set<string>;
  signal: AbortSignal;
}): ExtensionFactory {
  return pi => {
    pi.on('before_agent_start', () => {
      options.signal.throwIfAborted();
    });
    pi.on('tool_result', event => {
      if (event.toolName === 'read' && !event.isError && typeof event.input.path === 'string') {
        options.onSkillRead?.(resolve(options.cwd, event.input.path));
      }
    });
    pi.on('tool_call', async event => {
      options.signal.throwIfAborted();
      if (!options.tools.includes(event.toolName)) {
        return { block: true, reason: '当前角色未获准使用此工具' };
      }
      const input: Record<string, unknown> = event.input;
      const writable = writeTools.has(event.toolName);
      if (writable || event.toolName === 'bash') {
        try {
          const path = writable && typeof input.path === 'string'
            ? relative(options.cwd, resolve(options.cwd, input.path)).split(sep).join('/')
            : undefined;
          options.assertWritable?.(path);
        }
        catch (error) { return { block: true, reason: error instanceof Error ? error.message : '暂时无法写入' }; }
      }
      if (!writable && !readTools.has(event.toolName)) return;

      if (input.path !== undefined && typeof input.path !== 'string') {
        return { block: true, reason: '工具路径必须是文本' };
      }
      const target = resolve(options.cwd, input.path ?? '.');
      let canonical: string;
      try {
        canonical = writable ? await canonicalPath(target) : await realpath(target);
      } catch {
        return { block: true, reason: '工具路径无法解析' };
      }
      if (/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/.test(canonical)) {
        return { block: true, reason: '路径包含 Pi 会替换的空格字符' };
      }

      const inWorkspace = within(options.cwd, canonical) && !isGitPath(options.cwd, canonical) && !isGitPath(options.cwd, target);
      const inSkill = event.toolName === 'read' && [...options.skillRoots].some(root => within(root, canonical));
      const source = options.sourceProject;
      const inSource = source && within(source, canonical) && within(source, target) &&
        !isGitPath(source, canonical) && !isGitPath(source, target);
      const allowed = writable
        ? inWorkspace && !!options.writeRoot && within(options.writeRoot, canonical)
        : inWorkspace || inSkill || inSource;
      if (!allowed) return { block: true, reason: '路径超出当前角色允许的目录' };
      if (options.writePaths && !writable && !inSkill && canonical !== target) {
        return { block: true, reason: 'Worker 和只读咨询请使用规范路径' };
      }
      if (writable && options.writePaths) {
        if (canonical !== target || protectedWrite(options.cwd, canonical) || !options.writePaths.some(path => within(resolve(options.cwd, path), canonical))) {
          return { block: true, reason: '超出本次 Worker 写入范围' };
        }
        const info = await lstat(canonical).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (info && (!info.isFile() || info.nlink > 1)) return { block: true, reason: '只允许写入独立的普通文件' };
      }
      // Use the checked path so Pi does not re-interpret relative paths or prefixes.
      input.path = canonical;
    });
  };
}

// The extension validates the requested path. Pi may resolve a read fallback or
// queue a mutation after that check, so validate the file actually opened too.
export function scopedFileTools(cwd: string, paths: string[], skillRoots: Set<string>, signal: AbortSignal,
  writer?: ReturnType<typeof import('../workspace/shared-task.js').sharedWriter>): ToolDefinition[] {
  const scopes = paths.map(path => resolve(cwd, path));
  const denied = () => new Error('文件已变化或超出本轮授权范围');
  const check = async (path: string, writable: boolean) => {
    signal.throwIfAborted();
    const inSkill = !writable && [...skillRoots].some(root => within(root, path) && !isGitPath(root, path));
    if (!inSkill && (!within(cwd, path) || isGitPath(cwd, path))) throw denied();
    if (writable && (protectedWrite(cwd, path) || !scopes.some(scope => within(scope, path)))) throw denied();
    if (await canonicalPath(path) !== path) throw denied();
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' || !writable) throw error;
    });
    if (info && (!info.isFile() || info.nlink !== 1)) throw denied();
    return info;
  };
  const openFile = async (path: string, writable: boolean) => {
    const prior = await check(path, writable);
    signal.throwIfAborted();
    const mode = writable ? constants.O_WRONLY : constants.O_RDONLY;
    const create = prior ? 0 : constants.O_CREAT | constants.O_EXCL;
    // Never truncate at open. Check the handle and path still identify the same regular file first.
    const file = await open(path, mode | create | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const current = await check(path, writable);
      const actual = await file.stat();
      if (!current || current.dev !== actual.dev || current.ino !== actual.ino || !actual.isFile() || actual.nlink !== 1 ||
          (prior && (prior.dev !== actual.dev || prior.ino !== actual.ino))) throw denied();
      signal.throwIfAborted();
      return file;
    } catch (error) {
      await file.close();
      throw error;
    }
  };
  // Share only concurrent reads of the same opened file version. Every caller
  // still passes the normal path, link and permission checks.
  const reading = new Map<string, Promise<Buffer>>();
  const readFile = async (path: string) => {
    const file = await openFile(path, false);
    try {
      const stat = await file.stat({ bigint: true });
      const key = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
      let pending = reading.get(key);
      if (!pending) {
        pending = file.readFile().finally(() => reading.delete(key));
        reading.set(key, pending);
      }
      const bytes = await pending;
      signal.throwIfAborted();
      writer?.observed(path, bytes);
      return bytes;
    } finally { await file.close(); }
  };
  const writeFile = async (path: string, content: string) => {
    if (writer) {
      await check(path, true);
      return writer.write(path, content);
    }
    const file = await openFile(path, true);
    try {
      await file.truncate(0);
      await file.writeFile(content);
    } finally { await file.close(); }
  };
  const access = async (path: string) => { await check(path, false); };
  const grep = createGrepToolDefinition(cwd, {
    operations: {
      isDirectory: async path => {
        if (!within(cwd, path) || isGitPath(cwd, path) || await realpath(path) !== path) throw denied();
        return (await lstat(path)).isDirectory();
      },
      readFile: async path => (await readFile(path)).toString('utf8'),
    },
  });
  return [
    createReadToolDefinition(cwd, { operations: { readFile, access, detectImageMimeType: detectSupportedImageMimeTypeFromFile } }),
    createEditToolDefinition(cwd, { operations: { readFile, writeFile, access } }),
    createWriteToolDefinition(cwd, { operations: {
      writeFile,
      mkdir: async dir => {
        signal.throwIfAborted();
        if (!within(cwd, dir) || protectedWrite(cwd, dir) || await canonicalPath(dir) !== dir ||
            !scopes.some(root => within(root, dir) || within(dir, root))) throw denied();
        if (writer) return writer.mkdir(dir);
        await mkdir(dir, { recursive: true });
      },
    } }),
    {
      ...grep,
      execute(...[id, params, child, update, context]: Parameters<typeof grep.execute>) {
        // With context enabled, Pi formats matches from our guarded reader instead of returning raw rg lines.
        return grep.execute(id, { ...params, context: Math.max(1, params.context ?? 1) }, child, update, context);
      },
    },
  ] as ToolDefinition[];
}
