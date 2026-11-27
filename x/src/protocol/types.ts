export const PROTOCOL_VERSION = 1;

export const MESSAGE_TYPES = [
  'hello',
  'challenge',
  'auth',
  'auth_ok',
  'capability.update',
  'session.open',
  'session.accept',
  'session.reject',
  'prompt',
  'chunk',
  'tool',
  'question',
  'permission',
  'answer',
  'permission_reply',
  'done',
  'error',
  'cancel',
  'ping',
  'pong',
] as const;

export type MessageType = (typeof MESSAGE_TYPES)[number];

export interface Envelope<T = unknown> {
  v: number;
  id: string;
  type: MessageType;
  ts: number;
  from: string;
  to?: string;
  traceId: string;
  corrId?: string;
  payload: T;
}

export interface CapabilityEntry {
  agentId: string;
  instanceId: string;
  tags: string[];
  model?: string;
  maxConcurrency: number;
  status: 'healthy' | 'degraded' | 'down';
  source: 'local' | 'peer';
  peerId?: string;
  version: number;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface HelloPayload {
  nodeId: string;
  protocol: number;
}

export interface ChallengePayload {
  nonce: string;
  ttlMs: number;
}

export interface SealedPayload {
  sealed: string;
}

export interface CapabilityUpdatePayload {
  version: number;
  entries: CapabilityEntry[];
}

export interface SessionOpenPayload {
  sessionId: string;
  title?: string;
  context: ChatMessage[];
  budgetTokens: number;
  tags?: string[];
}

export interface SessionAcceptPayload {
  remoteSessionId: string;
}

export interface SessionRejectPayload {
  reason: string;
}

export interface PromptPayload {
  sessionId: string;
  text: string;
}

export interface ChunkPayload {
  sessionId: string;
  seq: number;
  kind: 'text' | 'reasoning';
  text: string;
  partId?: string;
}

export interface ToolPayload {
  sessionId: string;
  seq: number;
  name: string;
  state: 'running' | 'done' | 'error';
  input?: unknown;
  output?: unknown;
}

export interface QuestionPayload {
  sessionId: string;
  questionId: string;
  text: string;
  options?: string[];
}

export interface PermissionPayload {
  sessionId: string;
  permissionId: string;
  title: string;
  type?: string;
}

export interface AnswerPayload {
  sessionId: string;
  questionId: string;
  text: string;
}

export interface PermissionReplyPayload {
  sessionId: string;
  permissionId: string;
  response: 'once' | 'always' | 'reject';
}

export interface DonePayload {
  sessionId: string;
  text: string;
  usage?: { input?: number; output?: number };
}

export interface ErrorPayload {
  sessionId?: string;
  code?: string;
  message: string;
}

export interface CancelPayload {
  sessionId: string;
}

export interface HeartbeatPayload {
  t: number;
}

export interface PayloadByType {
  hello: HelloPayload;
  challenge: ChallengePayload;
  auth: SealedPayload;
  auth_ok: SealedPayload;
  'capability.update': CapabilityUpdatePayload;
  'session.open': SessionOpenPayload;
  'session.accept': SessionAcceptPayload;
  'session.reject': SessionRejectPayload;
  prompt: PromptPayload;
  chunk: ChunkPayload;
  tool: ToolPayload;
  question: QuestionPayload;
  permission: PermissionPayload;
  answer: AnswerPayload;
  permission_reply: PermissionReplyPayload;
  done: DonePayload;
  error: ErrorPayload;
  cancel: CancelPayload;
  ping: HeartbeatPayload;
  pong: HeartbeatPayload;
}
