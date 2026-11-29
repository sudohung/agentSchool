import type {
  AgentEvent,
  AgentSnapshot,
  AgentSnapshotAnchor,
  PromptReceipt,
} from '../agent/types';
import type { OpencodeClient } from './opencodeClient';
import { translateV2Event } from './opencodeClient';

export interface ProviderSnapshotAnchor extends AgentSnapshotAnchor {}

/**
 * Provider-neutral execution contract. SessionManager/TurnRuntime should only
 * depend on this shape; OpenCode v1/v2 details stay inside the adapter.
 */
export interface AgentProviderAdapter {
  startTurn(sessionId: string, text: string, input?: { agent?: string; model?: string }): Promise<PromptReceipt>;
  normalizeEvent(raw: unknown, version?: 'v1' | 'v2'): AgentEvent | undefined;
  snapshot(sessionId: string, startedAt: number, anchor?: ProviderSnapshotAnchor): Promise<AgentSnapshot>;
  replyPermission(sessionId: string, permissionId: string, response: 'once' | 'always' | 'reject'): Promise<void>;
  answerForm(sessionId: string, formId: string, answers: Record<string, unknown>, text?: string): Promise<void>;
}

export class OpencodeProviderAdapter implements AgentProviderAdapter {
  constructor(private readonly client: OpencodeClient) {}

  startTurn(sessionId: string, text: string, input?: { agent?: string; model?: string }): Promise<PromptReceipt> {
    return this.client.prompt(sessionId, text, input);
  }

  normalizeEvent(raw: unknown, version: 'v1' | 'v2' = 'v2'): AgentEvent | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const record = raw as { type?: unknown; properties?: unknown };
    if (typeof record.type === 'string' && record.properties && typeof record.properties === 'object') {
      return raw as AgentEvent;
    }
    return version === 'v2' ? translateV2Event(raw) : undefined;
  }

  snapshot(sessionId: string, startedAt: number, anchor?: ProviderSnapshotAnchor): Promise<AgentSnapshot> {
    return this.client.getSessionSnapshot(sessionId, startedAt, anchor);
  }

  replyPermission(sessionId: string, permissionId: string, response: 'once' | 'always' | 'reject'): Promise<void> {
    return this.client.replyPermission(sessionId, permissionId, response);
  }

  answerForm(sessionId: string, formId: string, answers: Record<string, unknown>, text?: string): Promise<void> {
    return this.client.answerQuestion(sessionId, formId, { text, answers });
  }
}
