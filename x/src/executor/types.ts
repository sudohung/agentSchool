import type { ChatMessage } from '../protocol/types';

export type ExecutorProviderType = 'opencode' | 'xpeer' | 'mcp' | 'feishu';

export interface ExecutorRef {
  provider: ExecutorProviderType;
  /** opencode: local node id; xpeer: peer id; mcp: endpoint id; feishu: bot id. */
  nodeId?: string;
  /** profile id / peer agent id / role key. */
  agentId: string;
  /** Canonical, stable identifier used as part of the binding key. */
  uri: string;
}

export interface ProviderCapabilities {
  streaming: boolean;
  interactions: boolean;
  cancel: boolean;
  park: boolean;
  resume: boolean;
  snapshot: boolean;
  replay: 'auto' | 'never';
  attachments?: boolean;
}

export type BindingState =
  | 'provisioning'
  | 'active'
  | 'idle'
  | 'parked'
  | 'stale'
  | 'closing'
  | 'closed'
  | 'failed';

export interface Binding {
  id: string;
  sessionId: string;
  executorKey: string;
  executor: ExecutorRef;
  state: BindingState;
  generation: number;
  remoteRef?: string;
  resumeToken?: string;
  profileId?: string;
  replayCursor: number;
  lastError?: string;
  lastUsedAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface OpenInput {
  sessionId: string;
  bindingId: string;
  executor: ExecutorRef;
  context: ChatMessage[];
  budgetTokens: number;
  title?: string;
}

export interface OpenResult {
  remoteRef: string;
  resumeToken?: string;
  features?: string[];
  rebuilt?: boolean;
}

export interface TurnRef {
  sessionId: string;
  bindingId: string;
  turnId: string;
  promptId: string;
  traceId: string;
  /** 目标轮次可覆盖单轮执行超时；不传则用 SessionManager 全局值。 */
  executionTimeoutMs?: number;
}

export interface InteractionRef {
  sessionId: string;
  bindingId: string;
  turnId: string;
  kind: 'question' | 'permission';
  externalId: string;
}

export interface AnswerInput {
  text?: string;
  answers?: Record<string, unknown>;
  response?: 'once' | 'always' | 'reject';
}

export type ExecutorEventType =
  | 'chunk'
  | 'tool'
  | 'question'
  | 'permission'
  | 'done'
  | 'error'
  | 'status';

export interface ExecutorEvent {
  bindingId: string;
  turnId: string;
  seq: number;
  type: ExecutorEventType;
  data: unknown;
  at: number;
}

export interface ExecutorProvider {
  readonly type: ExecutorProviderType;
  readonly capabilities: ProviderCapabilities;

  probe(executor: ExecutorRef): Promise<{ healthy: boolean; detail?: string }>;
  open(binding: Binding, input: OpenInput): Promise<OpenResult>;
  resume(binding: Binding, context: ChatMessage[]): Promise<OpenResult>;
  prompt(binding: Binding, turn: TurnRef, text: string): Promise<void>;
  cancel(binding: Binding, turn: TurnRef, reason: string): Promise<void>;
  answer(binding: Binding, interaction: InteractionRef, input: AnswerInput): Promise<void>;
  park(binding: Binding): Promise<void>;
  close(binding: Binding, reason: string): Promise<void>;
}

/** Narrow host surface SessionManager exposes to providers. */
export interface ExecutorHost {
  prepareLocalBinding(binding: Binding, input: OpenInput): Promise<OpenResult>;
  probeLocalBinding(binding: Binding): Promise<OpenResult>;
  runLocalPrompt(binding: Binding, turn: TurnRef, text: string): Promise<void>;
  abortLocalPrompt(binding: Binding, turn: TurnRef, reason: string): Promise<void>;
  answerLocalInteraction(binding: Binding, interaction: InteractionRef, input: AnswerInput): Promise<void>;
  preparePeerBinding(binding: Binding, input: OpenInput): Promise<OpenResult>;
  resumePeerBinding(binding: Binding, context: ChatMessage[]): Promise<OpenResult>;
  runPeerPrompt(binding: Binding, turn: TurnRef, text: string): Promise<void>;
  abortPeerPrompt(binding: Binding, turn: TurnRef, reason: string): Promise<void>;
  answerPeerInteraction(binding: Binding, interaction: InteractionRef, input: AnswerInput): Promise<void>;
  closePeerBinding(binding: Binding, reason: string): Promise<void>;
}
