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
import type { QuestionField } from '../../../protocol/types';
import { OpencodeHttpError } from '../errors';
import type {
  OpenCodeCredentials,
  OpenCodeProtocol,
  OpenCodeProtocolContext,
} from '../protocol';
import {
  buildFormAnswer,
  catalogAgents,
  catalogModels,
  catalogProjectPaths,
  catalogProjects,
  dedupePaths,
  normalizeField,
  parseModel,
  parseV2Snapshot,
  promptReceipt,
  stringOf,
  unwrapData,
} from '../shared';
import { translateV2Event } from './events';

export class V2Protocol implements OpenCodeProtocol {
  readonly id = 'v2';
  readonly eventPath = '/api/event';

  authHeaders(credentials: OpenCodeCredentials): Record<string, string> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const secret = credentials.password ?? credentials.token;
    if (secret) {
      headers.authorization = `Basic ${Buffer.from(`opencode:${secret}`).toString('base64')}`;
    }
    return headers;
  }

  decodeEvent(raw: unknown): AgentEvent | undefined {
    return translateV2Event(raw);
  }

  async health(ctx: OpenCodeProtocolContext): Promise<boolean> {
    const response = await ctx.request('GET', '/api/info');
    return response.ok;
  }

  async catalog(ctx: OpenCodeProtocolContext): Promise<AgentCatalog> {
    let providersPayload: unknown;
    for (const path of ['/api/model', '/api/config/providers', '/api/config']) {
      const payload = await ctx.getOptionalJson(path);
      if (payload !== undefined && catalogModels(payload).length > 0) {
        providersPayload = payload;
        break;
      }
    }
    let agentsPayload: unknown;
    for (const path of ['/api/agent', '/api/agents', '/api/config/agents']) {
      const payload = await ctx.getOptionalJson(path);
      if (payload !== undefined && catalogAgents(payload).length > 0) {
        agentsPayload = payload;
        break;
      }
    }
    const projectPayload = await ctx.getOptionalJson('/api/project');
    const paths = catalogProjectPaths(projectPayload);
    for (const project of catalogProjects(projectPayload)) {
      if (!project.id) continue;
      const worktreePayload = await ctx.getOptionalJson(
        `/api/worktree?projectID=${encodeURIComponent(project.id)}`,
      );
      if (worktreePayload === undefined) continue;
      const worktreeData = unwrapData(worktreePayload);
      const worktrees = Array.isArray(worktreeData)
        ? worktreeData
        : Array.isArray(worktreeData.worktrees)
          ? worktreeData.worktrees
          : [];
      for (const worktree of worktrees as Record<string, any>[]) {
        const directory = stringOf(worktree?.directory ?? worktree?.path);
        if (directory) paths.push({ value: directory, label: directory, projectID: project.id });
      }
    }
    return {
      models: catalogModels(providersPayload),
      agents: catalogAgents(agentsPayload),
      paths: dedupePaths(paths),
    };
  }

  async createSession(
    ctx: OpenCodeProtocolContext,
    input: AgentCreateSessionInput,
  ): Promise<{ id: AgentSessionId }> {
    const body: Record<string, unknown> = { title: input.title };
    if (input.model) body.model = parseModel(input.model);
    if (input.directory) body.location = { directory: input.directory };
    const data = unwrapData(await ctx.requestJson('POST', '/api/session', body));
    const id = typeof data.id === 'string' ? data.id : undefined;
    if (!id) {
      throw new Error('opencode v2 did not return a session id');
    }
    return { id };
  }

  async prompt(
    ctx: OpenCodeProtocolContext,
    sessionId: AgentSessionId,
    text: string,
    _input: AgentPromptInput,
  ): Promise<PromptReceipt> {
    const raw = await ctx.requestJson(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/prompt`,
      { text },
    );
    return promptReceipt(raw);
  }

  async abort(ctx: OpenCodeProtocolContext, sessionId: AgentSessionId): Promise<void> {
    const response = await ctx.request('POST', `/api/session/${encodeURIComponent(sessionId)}/interrupt`, {});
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
      `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(permissionId)}/reply`,
      { decision: response },
    );
    if (!res.ok) {
      throw await toError(res, 'permission reply failed');
    }
  }

  async answerQuestion(
    ctx: OpenCodeProtocolContext,
    sessionId: AgentSessionId,
    questionId: string,
    input: string | { text?: string; answers?: Record<string, unknown> },
  ): Promise<void> {
    const payload = typeof input === 'string' ? { text: input } : input;
    const detailResponse = await ctx.request(
      'GET',
      `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(questionId)}`,
    );
    if (detailResponse.ok) {
      const detail = unwrapData(await detailResponse.json().catch(() => ({})));
      const fields = (Array.isArray(detail.fields) ? detail.fields : [])
        .filter((field) => !field?.hidden)
        .map((field) => normalizeField(field)) as QuestionField[];
      if (fields.length > 0) {
        const answer = buildFormAnswer(fields, payload);
        if (Object.keys(answer).length > 0) {
          await ctx.requestJson(
            'POST',
            `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(questionId)}/reply`,
            { answer },
          );
          return;
        }
      }
    }
    await this.prompt(ctx, sessionId, payload.text ?? '', {});
  }

  async snapshot(
    ctx: OpenCodeProtocolContext,
    sessionId: AgentSessionId,
    startedAt: number,
    anchor?: AgentSnapshotAnchor,
  ): Promise<AgentSnapshot> {
    const response = await ctx.request(
      'GET',
      `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=30`,
    );
    if (response.status === 404) return { state: 'missing' };
    if (!response.ok) return { state: 'unknown' };
    return parseV2Snapshot(unwrapData(await response.json().catch(() => ({}))), startedAt, anchor);
  }
}

async function toError(response: Response, prefix: string): Promise<OpencodeHttpError> {
  const body = await response.text().catch(() => '');
  return new OpencodeHttpError(`${prefix}: ${response.status}`, response.status, body);
}
