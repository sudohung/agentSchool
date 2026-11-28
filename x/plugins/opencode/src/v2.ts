import type { Plugin as V2Plugin } from '@opencode/plugin';
import type { XPluginOptions, ResolvedXOptions } from './config.js';
import { resolveOptions } from './config.js';
import { XClient, XClientError } from './client.js';
import {
  opAgents,
  opAnswer,
  opApprove,
  opCancel,
  opPeers,
  opResult,
  opRun,
  opSend,
  opStatus,
} from './operations.js';

type Context = V2Plugin.Context;
type ToolEditor = Parameters<Parameters<Context['tool']['transform']>[0]>[0];
type ToolReturn = { content: string; metadata?: Record<string, unknown> };

const stringSchema = (description: string) => ({ type: 'string', description });
const tagsSchema = {
  type: 'array',
  items: { type: 'string' },
  description: 'Capability tags used for routing.',
};
const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

function fail(error: unknown): ToolReturn {
  const message = error instanceof Error ? error.message : String(error);
  const status = error instanceof XClientError ? error.status : undefined;
  return {
    content: JSON.stringify({ error: message, status }, null, 2),
    metadata: { error: true, title: 'X request failed' },
  };
}

async function wrap(run: () => Promise<unknown>): Promise<ToolReturn> {
  try {
    return { content: JSON.stringify(await run(), null, 2) };
  } catch (error) {
    return fail(error);
  }
}

function registerXTools(editor: ToolEditor, client: XClient, options: ResolvedXOptions): void {
  editor.namespace({ name: 'x', description: 'X cross-network agent collaboration network' });

  editor.add({
    name: 'status',
    description:
      'Show the X agent collaboration node status: local opencode agents, registered capabilities, and connected peer nodes.',
    input: objectSchema({}),
    execute: async () => wrap(() => opStatus(client)),
  });

  editor.add({
    name: 'agents',
    description:
      'List agents reachable through X with their capability tags and source (local or peer). Call this before run when you are unsure which target or tags to use.',
    input: objectSchema({}),
    execute: async () => wrap(() => opAgents(client)),
  });

  editor.add({
    name: 'run',
    description:
      'Delegate a task to the X agent network and return its final answer. ' +
      'Use tags to route by capability or target to force local:<agentId> / peer:<peerId>. ' +
      'Blocks until done/waiting/error or timeout; for long tasks set wait=false and poll with result.',
    input: objectSchema(
      {
        text: stringSchema('The task or question for the X agent network.'),
        target: stringSchema('Optional explicit route: local:<agentId> or peer:<peerId>.'),
        tags: tagsSchema,
        wait: { type: 'boolean', description: 'Wait for completion. Default true.' },
        timeoutMs: { type: 'number', description: 'Maximum wait time in milliseconds.' },
      },
      ['text'],
    ),
    execute: async (input, context) => {
      const args = input as { text: string; target?: string; tags?: string[]; wait?: boolean; timeoutMs?: number };
      try {
        const result = (await opRun(
          client,
          options,
          { text: args.text, target: args.target, tags: args.tags, wait: args.wait, timeoutMs: args.timeoutMs },
          context.signal,
        )) as { sessionId?: string; status?: string };
        if (result?.sessionId) {
          await context.progress({
            title: `X task ${result.sessionId}${result.status ? ` (${result.status})` : ''}`,
          });
        }
        return { content: JSON.stringify(result, null, 2) };
      } catch (error) {
        return fail(error);
      }
    },
  });

  editor.add({
    name: 'send',
    description: 'Send a follow-up message to an existing X session without waiting. Use result to fetch the answer.',
    input: objectSchema(
      {
        sessionId: stringSchema('The X session id returned by run or send.'),
        text: stringSchema('The message to send.'),
        target: stringSchema('Optional explicit route for this turn.'),
        tags: tagsSchema,
      },
      ['sessionId', 'text'],
    ),
    execute: async (input) => {
      const args = input as { sessionId: string; text: string; target?: string; tags?: string[] };
      return wrap(() => opSend(client, options, args));
    },
  });

  editor.add({
    name: 'result',
    description:
      'Fetch the current status and latest messages of an X session. Use after run wait=false or when a task returned status=waiting.',
    input: objectSchema(
      {
        sessionId: stringSchema('The X session id.'),
        limit: { type: 'number', description: 'How many recent messages to include (default 20).' },
      },
      ['sessionId'],
    ),
    execute: async (input) => {
      const args = input as { sessionId: string; limit?: number };
      return wrap(() => opResult(client, args.sessionId, args.limit));
    },
  });

  editor.add({
    name: 'cancel',
    description: 'Cancel a running X session (aborts the local opencode session or notifies the remote X node).',
    input: objectSchema({ sessionId: stringSchema('The X session id to cancel.') }, ['sessionId']),
    execute: async (input) => {
      const args = input as { sessionId: string };
      return wrap(() => opCancel(client, args.sessionId));
    },
  });

  editor.add({
    name: 'approve',
    description: 'Answer an X permission request that appeared as a permission event on a session.',
    input: objectSchema(
      {
        sessionId: stringSchema('The X session id.'),
        permissionId: stringSchema('The permission id from the permission event.'),
        response: {
          type: 'string',
          enum: ['once', 'always', 'reject'],
          description: 'How to answer the permission request.',
        },
      },
      ['sessionId', 'permissionId', 'response'],
    ),
    execute: async (input) => {
      const args = input as { sessionId: string; permissionId: string; response: 'once' | 'always' | 'reject' };
      return wrap(() => opApprove(client, args.sessionId, args.permissionId, args.response));
    },
  });

  editor.add({
    name: 'answer',
    description: 'Answer a question raised by an X agent on a waiting session.',
    input: objectSchema(
      {
        sessionId: stringSchema('The X session id.'),
        questionId: stringSchema('The question id from the question event.'),
        text: stringSchema('The answer text.'),
      },
      ['sessionId', 'questionId', 'text'],
    ),
    execute: async (input) => {
      const args = input as { sessionId: string; questionId: string; text: string };
      return wrap(() => opAnswer(client, args.sessionId, args.questionId, args.text));
    },
  });

  editor.add({
    name: 'peers',
    description: 'List X peer connections (url, direction, state) and this node identity. Requires X admin token.',
    input: objectSchema({}),
    execute: async () => wrap(() => opPeers(client)),
  });
}

/**
 * OpenCode 2.x entry: `Plugin.define`-compatible setup function.
 * Registered tools are namespaced as `x_status`, `x_agents`, `x_run`, ...
 */
export async function setupX(ctx: Context): Promise<(() => Promise<void>) | void> {
  const options = resolveOptions(ctx.options as XPluginOptions);
  if (!options.enabled) {
    return;
  }
  const client = new XClient({
    baseUrl: options.baseUrl,
    adminBaseUrl: options.adminBaseUrl,
    token: options.token,
  });
  const registration = await ctx.tool.transform((editor) => {
    registerXTools(editor, client, options);
  });
  return async () => {
    await registration.dispose();
  };
}

export type { Context as V2Context, ToolEditor as V2ToolEditor };
