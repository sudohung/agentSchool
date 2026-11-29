import type {
  AgentCatalog,
  AgentCreateSessionInput,
  AgentEvent,
  AgentPromptInput,
  AgentSessionId,
  AgentSnapshot,
  AgentSnapshotAnchor,
  PromptReceipt,
} from '../../agent/types';
import type { Logger } from '../../logger';

export type OpenCodeProtocolId = 'v1' | 'v2' | string;

export interface OpenCodeCredentials {
  token?: string;
  password?: string;
}

export interface OpenCodeProtocolContext {
  request(method: string, path: string, body?: unknown): Promise<Response>;
  requestJson(method: string, path: string, body?: unknown): Promise<unknown>;
  getOptionalJson(path: string): Promise<unknown>;
  logger: Logger;
}

export interface OpenCodeProtocol {
  readonly id: OpenCodeProtocolId;
  readonly eventPath: string;

  authHeaders(credentials: OpenCodeCredentials): Record<string, string>;
  decodeEvent(raw: unknown): AgentEvent | undefined;

  health(ctx: OpenCodeProtocolContext): Promise<boolean>;
  catalog(ctx: OpenCodeProtocolContext): Promise<AgentCatalog>;
  createSession(
    ctx: OpenCodeProtocolContext,
    input: AgentCreateSessionInput,
  ): Promise<{ id: AgentSessionId }>;
  prompt(
    ctx: OpenCodeProtocolContext,
    sessionId: AgentSessionId,
    text: string,
    input: AgentPromptInput,
  ): Promise<PromptReceipt>;
  abort(ctx: OpenCodeProtocolContext, sessionId: AgentSessionId): Promise<void>;
  replyPermission(
    ctx: OpenCodeProtocolContext,
    sessionId: AgentSessionId,
    permissionId: string,
    response: 'once' | 'always' | 'reject',
  ): Promise<void>;
  answerQuestion(
    ctx: OpenCodeProtocolContext,
    sessionId: AgentSessionId,
    questionId: string,
    input: string | { text?: string; answers?: Record<string, unknown> },
  ): Promise<void>;
  snapshot(
    ctx: OpenCodeProtocolContext,
    sessionId: AgentSessionId,
    startedAt: number,
    anchor?: AgentSnapshotAnchor,
  ): Promise<AgentSnapshot>;
}

export interface OpenCodeProtocolDescriptor {
  readonly id: OpenCodeProtocolId;
  readonly major?: number;
  create(): OpenCodeProtocol;
}
