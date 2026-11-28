import { tool, type ToolContext, type ToolResult } from '@opencode-ai/plugin';
import type { ResolvedXOptions } from './config.js';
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

const schema = tool.schema;

function ok(value: unknown, title?: string): ToolResult {
  return {
    output: JSON.stringify(value, null, 2),
    metadata: title ? { title } : undefined,
  };
}

function fail(error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  const status = error instanceof XClientError ? error.status : undefined;
  return {
    output: JSON.stringify({ error: message, status }, null, 2),
    metadata: { error: true, title: 'X request failed' },
  };
}

export function createXTools(client: XClient, options: ResolvedXOptions) {
  return {
    x_status: tool({
      description:
        'Show the X agent collaboration node status: local opencode agents, registered capabilities, and connected peer nodes.',
      args: {},
      execute: async () => {
        try {
          return ok(await opStatus(client), 'X status');
        } catch (error) {
          return fail(error);
        }
      },
    }),

    x_agents: tool({
      description:
        'List agents reachable through X with their capability tags and source (local or peer). Call this before x_run when you are unsure which target or tags to use.',
      args: {},
      execute: async () => {
        try {
          return ok(await opAgents(client), 'X agents');
        } catch (error) {
          return fail(error);
        }
      },
    }),

    x_run: tool({
      description:
        'Delegate a task to the X agent network and return its final answer. ' +
        'Use tags to route by capability or target to force local:<agentId> / peer:<peerId>. ' +
        'Blocks until done/waiting/error or timeout; for long tasks set wait=false and poll with x_result.',
      args: {
        text: schema.string().describe('The task or question for the X agent network.'),
        target: schema.string().optional().describe('Optional explicit route: local:<agentId> or peer:<peerId>.'),
        tags: schema.array(schema.string()).optional().describe('Capability tags used for routing.'),
        wait: schema.boolean().optional().describe('Wait for completion. Default true.'),
        timeoutMs: schema.number().optional().describe('Maximum wait time in milliseconds.'),
      },
      execute: async (args, context: ToolContext) => {
        try {
          const result = (await opRun(
            client,
            options,
            {
              text: args.text,
              target: args.target,
              tags: args.tags,
              wait: args.wait,
              timeoutMs: args.timeoutMs,
            },
            context.abort,
          )) as { sessionId?: string; status?: string };
          if (result?.sessionId) {
            context.metadata({ title: `X task ${result.sessionId}${result.status ? ` (${result.status})` : ''}` });
          }
          return ok(result, result?.sessionId ? `X task ${result.sessionId}` : 'X task');
        } catch (error) {
          return fail(error);
        }
      },
    }),

    x_send: tool({
      description:
        'Send a follow-up message to an existing X session without waiting. Use x_result to fetch the answer.',
      args: {
        sessionId: schema.string().describe('The X session id returned by x_run or x_send.'),
        text: schema.string().describe('The message to send.'),
        target: schema.string().optional().describe('Optional explicit route for this turn.'),
        tags: schema.array(schema.string()).optional().describe('Optional capability tags for this turn.'),
      },
      execute: async (args) => {
        try {
          return ok(await opSend(client, options, args), `X message ${args.sessionId}`);
        } catch (error) {
          return fail(error);
        }
      },
    }),

    x_result: tool({
      description:
        'Fetch the current status and latest messages of an X session. Use after x_run wait=false or when a task returned status=waiting.',
      args: {
        sessionId: schema.string().describe('The X session id.'),
        limit: schema.number().optional().describe('How many recent messages to include (default 20).'),
      },
      execute: async (args) => {
        try {
          return ok(await opResult(client, args.sessionId, args.limit), `X result ${args.sessionId}`);
        } catch (error) {
          return fail(error);
        }
      },
    }),

    x_cancel: tool({
      description: 'Cancel a running X session (aborts the local opencode session or notifies the remote X node).',
      args: {
        sessionId: schema.string().describe('The X session id to cancel.'),
      },
      execute: async (args) => {
        try {
          return ok(await opCancel(client, args.sessionId), `X cancelled ${args.sessionId}`);
        } catch (error) {
          return fail(error);
        }
      },
    }),

    x_approve: tool({
      description: 'Answer an X permission request that appeared as a permission event on a session.',
      args: {
        sessionId: schema.string().describe('The X session id.'),
        permissionId: schema.string().describe('The permission id from the permission event.'),
        response: schema.enum(['once', 'always', 'reject']).describe('How to answer the permission request.'),
      },
      execute: async (args) => {
        try {
          return ok(await opApprove(client, args.sessionId, args.permissionId, args.response));
        } catch (error) {
          return fail(error);
        }
      },
    }),

    x_answer: tool({
      description: 'Answer a question raised by an X agent on a waiting session.',
      args: {
        sessionId: schema.string().describe('The X session id.'),
        questionId: schema.string().describe('The question id from the question event.'),
        text: schema.string().describe('The answer text.'),
      },
      execute: async (args) => {
        try {
          return ok(await opAnswer(client, args.sessionId, args.questionId, args.text));
        } catch (error) {
          return fail(error);
        }
      },
    }),

    x_peers: tool({
      description:
        'List X peer connections (url, direction, state) and this node identity. Requires X admin token.',
      args: {},
      execute: async () => {
        try {
          return ok(await opPeers(client), 'X peers');
        } catch (error) {
          return fail(error);
        }
      },
    }),
  };
}

export type XTools = ReturnType<typeof createXTools>;
