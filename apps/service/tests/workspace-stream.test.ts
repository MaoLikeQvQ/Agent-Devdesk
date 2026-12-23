import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { runAgent, type AgentInput } from '../src/agent/agent.js';
import { Store } from '../src/storage/store.js';

async function until(check: () => boolean) {
  for (let i = 0; i < 500 && !check(); i++) await delay(5);
  expect(check()).toBe(true);
}

const event = (type: string, data: object) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, output_index: 0, ...data })}\n\n`;

it.each(['worker', 'taskLead'] as const)('%s closes a stalled Responses body without dispatching or retrying a partial call', async role => {
  const cwd = await mkdtemp(join(tmpdir(), 'workspace-stream-'));
  const store = new Store(':memory:');
  const controller = new AbortController();
  const requests: ServerResponse[] = [];
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain request */ }
    requests.push(res);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(event('response.output_item.added', { item: {
      type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', arguments: '',
    } }));
  }).listen(0, '127.0.0.1');
  let result: Promise<unknown> | undefined;
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing loopback port');
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const events: string[] = [];
    let updates = 0;
    result = runAgent({
      cwd, role, sessionDir: join(cwd, 'sessions'), instructions: 'test', prompt: 'read',
      ...(role === 'worker' ? { writePaths: [] } : {}),
      tools: ['read'], skillPaths: [], extensionPaths: [], onModelProgress: () => updates++,
      model: { ...store.model(), protocol: 'openai-responses', baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: 'fixture' },
    }, controller.signal, kind => events.push(kind)).catch(error => error);
    await until(() => requests.length === 1 && updates > 0);
    const body = requests[0]!;
    await vi.advanceTimersByTimeAsync(60_000);
    const before = updates;
    body.write(event('response.function_call_arguments.delta', { item_id: 'fc_1', delta: '{"path":"unfinished' }));
    await until(() => updates > before);
    await vi.advanceTimersByTimeAsync(89_000);
    expect(body.destroyed).toBe(false);
    body.write(': heartbeat\n\n');
    await delay(20);
    await vi.advanceTimersByTimeAsync(1000);
    await until(() => body.destroyed);
    expect(controller.signal.aborted).toBe(false);
    expect(await Promise.race([result, delay(1500)])).toBeInstanceOf(Error);
    expect(requests).toHaveLength(1);
    expect(events).not.toContain('agent.retry_scheduled');
    expect(events).not.toContain('agent.tool_started');
  } finally {
    vi.useRealTimers();
    controller.abort();
    server.closeAllConnections();
    server.close();
    await result;
    store.db.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it.each([
  ['worker', 'openai-responses', 'no headers'],
  ['taskLead', 'openai-completions', 'no headers'],
  ['worker', 'anthropic-messages', 'late headers'],
  ['taskLead', 'openai-responses', 'queued route'],
  ['main', 'openai-responses', 'no headers'],
] as const)('%s %s: only background time after dispatch counts (%s)', async (role, protocol, phase) => {
  const cwd = await mkdtemp(join(tmpdir(), 'workspace-dispatch-'));
  const store = new Store(':memory:');
  const controller = new AbortController();
  const requests: ServerResponse[] = [];
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* POST fully received, leave headers pending */ }
    requests.push(res);
  }).listen(0, '127.0.0.1');
  const admitted = Promise.withResolvers<void>();
  let queued = false;
  const compute = {
    canUse: () => true,
    fetchFor: (_project: string, _model: unknown, local: typeof fetch = fetch): typeof fetch => async (input, init) => {
      queued = true;
      await admitted.promise;
      return local(input, init);
    },
  } as unknown as AgentInput['compute'];
  let result: Promise<unknown> | undefined;
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing loopback port');
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const events: string[] = [];
    result = runAgent({
      cwd, role, sessionDir: join(cwd, 'sessions'), instructions: 'test', prompt: 'test',
      ...(role === 'worker' ? { writePaths: [] } : {}),
      ...(phase === 'queued route' ? { projectId: 'allowed', compute } : {}),
      tools: [], skillPaths: [], extensionPaths: [],
      model: { ...store.model(), protocol, baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: 'fixture' },
    }, controller.signal, kind => events.push(kind)).catch(error => error);
    if (phase === 'queued route') {
      await until(() => queued);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(requests).toHaveLength(0);
      admitted.resolve();
    }
    await until(() => requests.length === 1);
    const body = requests[0]!;
    await vi.advanceTimersByTimeAsync(89_000);
    expect(body.destroyed).toBe(false);
    if (phase === 'late headers') {
      body.writeHead(200, { 'Content-Type': 'text/event-stream' });
      body.write(': heartbeat\n\n');
      await delay(20);
    }
    await vi.advanceTimersByTimeAsync(1000);
    if (role === 'main') {
      await vi.advanceTimersByTimeAsync(15_000);
      expect(body.destroyed).toBe(false);
      controller.abort();
    }
    await until(() => body.destroyed);
    expect(controller.signal.aborted).toBe(role === 'main');
    const error = await Promise.race([result, delay(1500)]);
    if (role === 'main') expect(error).toMatchObject({ name: 'AbortError' });
    else expect(error).toMatchObject({ message: expect.stringContaining('90 秒无进展') });
    expect(requests).toHaveLength(1);
    expect(events).not.toContain('agent.retry_scheduled');
    expect(events).not.toContain('agent.tool_started');
  } finally {
    vi.useRealTimers();
    controller.abort();
    admitted.resolve();
    server.closeAllConnections();
    server.close();
    await result;
    store.db.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
