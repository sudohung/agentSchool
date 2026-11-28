import type { ResolvedXOptions } from './config.js';
import { lastAssistantText, XClient } from './client.js';

export function effectiveTags(tags: string[] | undefined, defaults: string[]): string[] | undefined {
  if (tags && tags.length > 0) {
    return tags;
  }
  return defaults.length > 0 ? defaults : undefined;
}

export async function opStatus(client: XClient): Promise<unknown> {
  const [health, capabilities] = await Promise.all([client.health(), client.capabilities()]);
  return {
    node: health,
    local: capabilities.local,
    agents: capabilities.registry.map((entry) => ({
      agentId: entry.agentId,
      peerId: entry.peerId,
      source: entry.source,
      tags: entry.tags,
      status: entry.status,
      model: entry.model,
    })),
    peers: capabilities.peers,
  };
}

export async function opAgents(client: XClient): Promise<unknown> {
  const capabilities = await client.capabilities();
  return {
    agents: capabilities.registry,
    targets: capabilities.registry.map((entry) =>
      entry.source === 'peer' ? `peer:${entry.peerId}` : `local:${entry.agentId}`,
    ),
  };
}

export interface RunOperationInput {
  text: string;
  target?: string;
  tags?: string[];
  wait?: boolean;
  timeoutMs?: number;
}

export async function opRun(
  client: XClient,
  options: ResolvedXOptions,
  input: RunOperationInput,
  signal?: AbortSignal,
): Promise<unknown> {
  const tags = effectiveTags(input.tags, options.defaultTags);
  if (input.wait === false) {
    const created = await client.createSession({ title: input.text.slice(0, 80), tags });
    const sent = await client.send(created.session.id, { text: input.text, target: input.target, tags });
    return {
      sessionId: created.session.id,
      status: 'running',
      decision: sent.decision,
      hint: 'Poll with x_result, or stop with x_cancel.',
    };
  }
  return client.runTask({
    text: input.text,
    target: input.target,
    tags,
    timeoutMs: input.timeoutMs ?? options.timeoutMs,
    pollMs: options.pollMs,
    signal,
  });
}

export interface SendOperationInput {
  sessionId: string;
  text: string;
  target?: string;
  tags?: string[];
}

export async function opSend(
  client: XClient,
  options: ResolvedXOptions,
  input: SendOperationInput,
): Promise<unknown> {
  const sent = await client.send(input.sessionId, {
    text: input.text,
    target: input.target,
    tags: effectiveTags(input.tags, options.defaultTags),
  });
  return { sessionId: input.sessionId, ...sent };
}

export async function opResult(client: XClient, sessionId: string, limit = 20): Promise<unknown> {
  const detail = await client.getSession(sessionId);
  const count = Math.min(Math.max(1, Math.floor(limit)), 100);
  const messages = detail.messages.length > count ? detail.messages.slice(-count) : detail.messages;
  return {
    session: detail.session,
    text: lastAssistantText(detail.messages),
    messages: messages.map((message) => ({
      role: message.role,
      content: message.content,
      seq: message.seq,
    })),
  };
}

export async function opCancel(client: XClient, sessionId: string): Promise<unknown> {
  await client.cancel(sessionId);
  return { sessionId, status: 'cancelled' };
}

export async function opApprove(
  client: XClient,
  sessionId: string,
  permissionId: string,
  response: 'once' | 'always' | 'reject',
): Promise<unknown> {
  await client.approve(sessionId, permissionId, response);
  return { sessionId, permissionId, response };
}

export async function opAnswer(client: XClient, sessionId: string, questionId: string, text: string): Promise<unknown> {
  await client.answer(sessionId, questionId, text);
  return { sessionId, questionId };
}

export async function opPeers(client: XClient): Promise<unknown> {
  return client.peers();
}
