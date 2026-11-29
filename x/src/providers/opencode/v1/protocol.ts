import type {
  AgentCatalog,
  AgentCreateSessionInput,
  AgentEvent,
  AgentPromptInput,
  AgentSessionId,
  AgentSnapshot,
  AgentSnapshotAnchor,
  PromptReceipt,
} from '../../../agent/types';
import { OpencodeHttpError } from '../errors';
import type {
  OpenCodeCredentials,
  OpenCodeProtocol,
  OpenCodeProtocolContext,
} from '../protocol';
import {
  catalogAgents,
  catalogModels,
  catalogProjectPaths,
  dedupePaths,
  parseV1Snapshot,
  promptReceipt,
} from '../shared';
import { decodeV1Event } from './events';

export class V1Protocol implements OpenCodeProtocol {
  readonly id = 'v1';
  readonly eventPath = '/event';

  authHeaders(credentials: OpenCodeCredentials): Record<string, string> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credentials.password) {
      headers.authorization = `Basic ${Buffer.from(`opencode:${credentials.password}`).toString('base64')}`;
    } else if (credentials.token) {
      headers.authorization = `Bearer ${credentials.token}`;
    }
    return headers;
  }

  decodeEvent(raw: unknown): AgentEvent | undefined {
    return decodeV1Event(raw);
  }

  async health(ctx: OpenCodeProtocolContext): Promise<boolean> {
    const response = await ctx.request('GET', '/session?limit=1');
    return response.ok;
  }

  async catalog(ctx: OpenCodeProtocolContext): Promise<AgentCatalog> {
    let providersPayload: unknown;
    for (const path of ['/model', '/config/providers', '/config']) {
      const payload = await ctx.getOptionalJson(path);
      if (payload !== undefined && catalogModels(payload).length > 0) {
        providersPayload = payload;
        break;
      }
    }
    let agentsPayload: unknown;
    for (const path of ['/agent', '/agents', '/config/agents']) {
      const payload = await ctx.getOptionalJson(path);
      if (payload !== undefined && catalogAgents(payload).length > 0) {
        agentsPayload = payload;
        break;
      }
    }
    const projectPayload = await ctx.getOptionalJson('/project');
    return {
      models: catalogModels(providersPayload),
      agents: catalogAgents(agentsPayload),
      paths: dedupePaths(catalogProjectPaths(projectPayload)),
    };
  }

  async createSession(
    ctx: OpenCodeProtocolContext,
    input: AgentCreateSessionInput,
  ): Promise<{ id: AgentSessionId }> {
    const response = await ctx.request('POST', '/session', {
      title: input.title,
      directory: input.directory,
    });
    if (!response.ok) {
      throw await toError(response, 'create session failed');
    }
    const data = (await response.json()) as { id?: string };
    if (!data.id) {
      throw new Error('opencode did not return a session id');
    }
    return { id: data.id };
  }

  async prompt(
    ctx: OpenCodeProtocolContext,
    sessionId: AgentSessionId,
    text: string,
    input: AgentPromptInput,
  ): Promise<PromptReceipt> {
    const body: Record<string, unknown> = { parts: [{ type: 'text', text }] };
    if (input.agent) body.agent = input.agent;
    if (input.model) body.model = parseV1Model(input.model);
    const response = await ctx.request('POST', `/session/${encodeURIComponent(sessionId)}/message`, body);
    if (!response.ok) {
      throw await toError(response, 'prompt failed');
    }
    return promptReceipt(await response.json().catch(() => ({})));
  }

  async abort(ctx: OpenCodeProtocolContext, sessionId: AgentSessionId): Promise<void> {
    const response = await ctx.request('POST', `/session/${encodeURIComponent(sessionId)}/abort`, {});
    if (!response.ok && response.status !== 404) {
      throw await toError(response, 'abort failed');
    }
  }

  async replyPermission(
    ctx: OpenCodeProtocolContext,
    sessionId: AgentSessionId,
    permissionId: string,
    response: 'once' | 'always' | 'reject',
  ): Promise<void> {
    const res = await ctx.request(
      'POST',
      `/session/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(permissionId)}`,
      { response },
    );
    if (!res.ok) {
      throw await toError(res, 'permission reply failed');
    }
  }

  async answerQuestion(
    ctx: OpenCodeProtocolContext,
    sessionId: AgentSessionId,
    _questionId: string,
    input: string | { text?: string; answers?: Record<string, unknown> },
  ): Promise<void> {
    const payload = typeof input === 'string' ? { text: input } : input;
    await this.prompt(ctx, sessionId, payload.text ?? '', {});
  }

  async snapshot(
    ctx: OpenCodeProtocolContext,
    sessionId: AgentSessionId,
    startedAt: number,
    anchor?: AgentSnapshotAnchor,
  ): Promise<AgentSnapshot> {
    const response = await ctx.request('GET', `/session/${encodeURIComponent(sessionId)}/message`);
    if (!response.ok) return { state: 'unknown' };
    return parseV1Snapshot(await response.json().catch(() => []), startedAt, anchor);
  }
}

function parseV1Model(model: string): Record<string, string> {
  const slash = model.indexOf('/');
  if (slash > 0) {
    return { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) };
  }
  return { modelID: model };
}

async function toError(response: Response, prefix: string): Promise<OpencodeHttpError> {
  const body = await response.text().catch(() => '');
  return new OpencodeHttpError(`${prefix}: ${response.status}`, response.status, body);
}
