import { afterAll, describe, expect, it } from 'vitest';
import type { ToolResult } from '@opencode-ai/plugin';
import pluginModule, { XPlugin } from '../src/index';
import { resolveOptions } from '../src/config';
import { XClient } from '../src/client';
import { startFakeOpencode } from '../../../tests/helpers/fakeOpencode';
import { createTestNode, waitFor, type TestNode } from '../../../tests/helpers/testNode';

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup().catch(() => undefined);
  }
});

function parse(result: ToolResult): Record<string, unknown> {
  const text = typeof result === 'string' ? result : result.output;
  return JSON.parse(text) as Record<string, unknown>;
}

const toolContext = {
  sessionID: 'test-session',
  messageID: 'test-message',
  agent: 'build',
  directory: process.cwd(),
  worktree: process.cwd(),
  abort: new AbortController().signal,
  metadata: () => {},
  ask: (() => {}) as never,
};

describe('opencode plugin config', () => {
  it('resolves options from env with sane defaults', () => {
    const options = resolveOptions(undefined, {
      X_BASE_URL: 'http://127.0.0.1:9999/',
      X_TOKEN: 'tok',
      X_DEFAULT_TAGS: 'java, backend,java',
      X_TIMEOUT_MS: '5000',
      X_POLL_MS: '10',
    });
    expect(options.baseUrl).toBe('http://127.0.0.1:9999');
    expect(options.token).toBe('tok');
    expect(options.defaultTags).toEqual(['java', 'backend']);
    expect(options.timeoutMs).toBe(5000);
    expect(options.pollMs).toBe(200);
    expect(options.enabled).toBe(true);
  });

  it('rejects an invalid base url and honours disabled', () => {
    expect(() => resolveOptions({ baseUrl: 'ws://x' }, {})).toThrow(/baseUrl/);
    expect(resolveOptions({ enabled: false }, {}).enabled).toBe(false);
    expect(resolveOptions(undefined, { X_DISABLED: '1' }).enabled).toBe(false);
  });
});

describe('X opencode plugin', () => {
  it('registers X tools and talks to a live X node', async () => {
    const fake = await startFakeOpencode({ chunks: ['Hello ', 'local'] });
    cleanups.push(() => fake.close());
    const node: TestNode = await createTestNode({
      nodeId: 'x-plugin',
      authToken: 'plugin-token',
      agents: [{ id: 'oc-1', baseUrl: fake.url, tags: ['local-only'], maxConcurrency: 2 }],
    });
    cleanups.push(() => node.close());
    await waitFor(() => fake.eventClientCount() > 0, 5000, 'opencode event stream');

    const hooks = await XPlugin({} as never, {
      baseUrl: `http://127.0.0.1:${node.port}`,
      adminBaseUrl: `http://127.0.0.1:${node.adminPort}`,
      token: 'plugin-token',
      pollMs: 50,
      timeoutMs: 10000,
    });
    const tools = hooks.tool ?? {};
    expect(Object.keys(tools).sort()).toEqual([
      'x_agents',
      'x_answer',
      'x_approve',
      'x_cancel',
      'x_peers',
      'x_result',
      'x_run',
      'x_send',
      'x_status',
    ]);

    const status = parse(await tools.x_status.execute({}, toolContext));
    expect((status.node as { nodeId: string }).nodeId).toBe('x-plugin');

    const agents = parse(await tools.x_agents.execute({}, toolContext));
    expect((agents.targets as string[])).toContain('local:oc-1');

    const run = parse(await tools.x_run.execute({ text: 'hello from opencode', tags: ['local-only'] }, toolContext));
    expect(run.status).toBe('done');
    expect(run.text).toBe('Hello local');
    const sessionId = run.sessionId as string;
    expect(sessionId).toBeTruthy();

    const detail = parse(await tools.x_result.execute({ sessionId }, toolContext));
    expect((detail.session as { status: string }).status).toBe('done');
    expect(detail.text).toBe('Hello local');

    const start = parse(
      await tools.x_run.execute({ text: 'async task', tags: ['local-only'], wait: false }, toolContext),
    );
    const asyncId = start.sessionId as string;
    expect(start.status).toBe('running');
    await node.sessions.waitForCompletion(asyncId, 10000);
    const asyncResult = parse(await tools.x_result.execute({ sessionId: asyncId }, toolContext));
    expect((asyncResult.session as { status: string }).status).toBe('done');

    const sent = parse(await tools.x_send.execute({ sessionId: asyncId, text: 'follow up' }, toolContext));
    expect(sent.sessionId).toBe(asyncId);
    await node.sessions.waitForCompletion(asyncId, 10000);

    const peers = parse(await tools.x_peers.execute({}, toolContext));
    expect(peers.nodeId).toBe('x-plugin');
    expect(peers.peers).toEqual([]);
  }, 30000);

  it('returns a structured error when X is unreachable', async () => {
    const hooks = await XPlugin({} as never, {
      baseUrl: 'http://127.0.0.1:1',
      token: 'nope',
    });
    const status = parse(await hooks.tool!.x_status.execute({}, toolContext));
    expect(status.error).toBeTruthy();
  });

  it('does not register tools when disabled', async () => {
    const hooks = await XPlugin({} as never, { enabled: false });
    expect(hooks.tool).toBeUndefined();
  });
});

describe('hybrid module for OpenCode 2.x', () => {
  it('exposes a v2-compatible setup default export', () => {
    expect(pluginModule.id).toBe('x.opencode');
    expect(typeof pluginModule.server).toBe('function');
    expect(typeof pluginModule.setup).toBe('function');
  });

  it('registers namespaced tools and runs them against X', async () => {
    const fake = await startFakeOpencode({ chunks: ['v2 ', 'reply'] });
    cleanups.push(() => fake.close());
    const node = await createTestNode({
      nodeId: 'x-v2',
      authToken: 'v2-token',
      agents: [{ id: 'oc-v2', baseUrl: fake.url, tags: ['v2-only'], maxConcurrency: 2 }],
    });
    cleanups.push(() => node.close());
    await waitFor(() => fake.eventClientCount() > 0, 5000, 'opencode event stream');

    const definitions: { name: string; description: string; input: unknown; execute: (input: unknown, context: unknown) => Promise<{ content?: string }> }[] = [];
    let namespaceName = '';
    const context = {
      options: {
        baseUrl: `http://127.0.0.1:${node.port}`,
        adminBaseUrl: `http://127.0.0.1:${node.adminPort}`,
        token: 'v2-token',
        pollMs: 50,
        timeoutMs: 10000,
      },
      tool: {
        transform: async (callback: (editor: unknown) => void) => {
          callback({
            namespace: (ns: { name: string }) => {
              namespaceName = ns.name;
            },
            add: (definition: (typeof definitions)[number]) => definitions.push(definition),
          });
          return { dispose: async () => {} };
        },
      },
    };

    const cleanup = await pluginModule.setup(context as never);
    expect(typeof cleanup).toBe('function');
    expect(namespaceName).toBe('x');
    expect(definitions.map((d) => d.name).sort()).toEqual([
      'agents',
      'answer',
      'approve',
      'cancel',
      'peers',
      'result',
      'run',
      'send',
      'status',
    ]);

    const v2ToolContext = {
      sessionID: 'v2-session',
      messageID: 'v2-message',
      agent: 'build',
      id: 'v2-call',
      signal: new AbortController().signal,
      progress: async () => {},
    };

    const status = definitions.find((d) => d.name === 'status')!;
    const statusResult = JSON.parse((await status.execute({}, v2ToolContext)).content ?? '{}') as {
      node: { nodeId: string };
    };
    expect(statusResult.node.nodeId).toBe('x-v2');

    const run = definitions.find((d) => d.name === 'run')!;
    const runResult = JSON.parse(
      (await run.execute({ text: 'hello v2', tags: ['v2-only'] }, v2ToolContext)).content ?? '{}',
    ) as { status: string; text: string; sessionId: string };
    expect(runResult.status).toBe('done');
    expect(runResult.text).toBe('v2 reply');
    expect(runResult.sessionId).toBeTruthy();

    const result = definitions.find((d) => d.name === 'result')!;
    const detail = JSON.parse(
      (await result.execute({ sessionId: runResult.sessionId }, v2ToolContext)).content ?? '{}',
    ) as { session: { status: string }; text: string };
    expect(detail.session.status).toBe('done');
    expect(detail.text).toBe('v2 reply');

    await cleanup?.();
  }, 30000);

  it('registers nothing when disabled for v2 as well', async () => {
    let transformed = false;
    const cleanup = await pluginModule.setup({
      options: { enabled: false },
      tool: {
        transform: async () => {
          transformed = true;
          return { dispose: async () => {} };
        },
      },
    } as never);
    expect(cleanup).toBeUndefined();
    expect(transformed).toBe(false);
  });
});

describe('XClient', () => {
  it('surfaces HTTP errors with status codes', async () => {
    const client = new XClient({ baseUrl: 'http://127.0.0.1:1', token: 'x', requestTimeoutMs: 1000 });
    await expect(client.health()).rejects.toMatchObject({ name: 'XClientError' });
  });
});
