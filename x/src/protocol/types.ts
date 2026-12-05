export const PROTOCOL_VERSION = 2;
export const SUPPORTED_PROTOCOL_VERSIONS = [1, 2] as const;

export const MESSAGE_TYPES = [
  'hello',
  'challenge',
  'auth',
  'auth_ok',
  'capability.update',
  'peer.describe',
  'peer.describe.request',
  'peer.describe.ack',
  'session.open',
  'session.accept',
  'session.reject',
  'prompt',
  'chunk',
  'chunk.batch',
  'tool',
  'question',
  'permission',
  'answer',
  'permission_reply',
  'interaction_ack',
  'peer.manual_reply',
  'peer.manual_reply_ack',
  'done',
  'error',
  'cancel',
  'ping',
  'pong',
  'session.close',
  'session.closed',
  'prompt_ack',
  'cancel_ack',
  'chunk_ack',
  'resume',
  'resume.state',
  'drain',
  'bye',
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
  epoch?: string;
  origin?: string;
  depth?: number;
  payload: T;
}

export interface CapabilityEntry {
  agentId: string;
  instanceId: string;
  endpointId?: string;
  nodeId?: string;
  tags: string[];
  model?: string;
  maxConcurrency: number;
  status: 'healthy' | 'degraded' | 'down';
  source: 'local' | 'peer';
  peerId?: string;
  version: number;
  kind?: 'x' | 'agentbot' | 'other';
  features?: string[];
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface HelloPayload {
  nodeId: string;
  protocol: number;
  protocols?: number[];
  kind?: string;
  features?: string[];
  pskId?: string;
}

export interface ChallengePayload {
  nonce: string;
  ttlMs: number;
  protocol?: number;
  kind?: string;
  features?: string[];
  pskId?: string;
}

export interface SealedPayload {
  sealed: string;
}

export interface PskSealedPayload {
  v: 1;
  keyId?: string;
  iv: string;
  data: string;
  tag: string;
}

export interface CapabilityUpdatePayload {
  version: number;
  entries: CapabilityEntry[];
}

export interface PeerDomainDescriptor {
  id: string;
  description: string;
  examples?: string[];
}

export interface PeerDescriptorPayload {
  version: string;
  hash: string;
  id: string;
  name: string;
  summary: string;
  tags: string[];
  domains: PeerDomainDescriptor[];
  whenToUse: string[];
  notFor: string[];
  limits?: Record<string, unknown>;
  share: 'summary';
}

export interface PeerDescribeRequestPayload {
  knownHash?: string;
}

export interface PeerDescribeAckPayload {
  hash: string;
  accepted: boolean;
}

export interface SessionOpenPayload {
  sessionId: string;
  bindingId?: string;
  openId?: string;
  title?: string;
  context: ChatMessage[];
  budgetTokens: number;
  tags?: string[];
  agentId?: string;
  origin?: string;
  depth?: number;
  features?: string[];
}

export interface SessionAcceptPayload {
  remoteSessionId: string;
  bindingId?: string;
  profileId?: string;
  agentId?: string;
  instanceId?: string;
  features?: string[];
  epoch?: string;
  openId?: string;
}

export interface SessionRejectPayload {
  reason: string;
  bindingId?: string;
  openId?: string;
}

export interface PromptPayload {
  sessionId: string;
  bindingId?: string;
  text: string;
  promptId?: string;
  turnId?: string;
  mode?: 'append';
  origin?: string;
  depth?: number;
}

export interface ChunkPayload {
  sessionId: string;
  bindingId?: string;
  turnId?: string;
  seq: number;
  kind: 'text' | 'reasoning';
  text: string;
  partId?: string;
}

export interface ChunkBatchSegment {
  kind: 'text' | 'reasoning';
  text: string;
  partId?: string;
}

export interface ChunkBatchPayload {
  sessionId: string;
  bindingId?: string;
  turnId: string;
  seq: number;
  segments: ChunkBatchSegment[];
  bytes: number;
}

export interface ToolPayload {
  sessionId: string;
  bindingId?: string;
  turnId?: string;
  seq: number;
  toolId?: string;
  name: string;
  state: 'running' | 'done' | 'error';
  input?: unknown;
  output?: unknown;
}

export interface QuestionFieldOption {
  label: string;
  value: string;
}

export interface QuestionField {
  key: string;
  type: 'text' | 'textarea' | 'select' | 'multiselect' | 'number' | 'boolean' | string;
  title: string;
  description?: string;
  required?: boolean;
  options?: QuestionFieldOption[];
}

export interface FormSchema {
  formId: string;
  fields: QuestionField[];
}

export interface QuestionPayload {
  sessionId: string;
  bindingId?: string;
  turnId?: string;
  seq?: number;
  questionId: string;
  text: string;
  fields?: QuestionField[];
  schema?: FormSchema;
  options?: string[];
}

export interface PermissionPayload {
  sessionId: string;
  bindingId?: string;
  turnId?: string;
  seq?: number;
  permissionId: string;
  title: string;
  type?: string;
}

export interface AnswerPayload {
  sessionId: string;
  bindingId?: string;
  questionId: string;
  text?: string;
  answers?: Record<string, unknown>;
  interactionId?: string;
}

export interface PermissionReplyPayload {
  sessionId: string;
  bindingId?: string;
  permissionId: string;
  response: 'once' | 'always' | 'reject';
  interactionId?: string;
}

export interface InteractionAckPayload {
  sessionId: string;
  bindingId?: string;
  interactionId: string;
  ok: boolean;
  error?: string;
}

export interface PeerManualReplyPayload {
  sessionId: string;
  bindingId?: string;
  replyId: string;
  text: string;
}

export interface PeerManualReplyAckPayload {
  sessionId: string;
  bindingId?: string;
  replyId: string;
  accepted: boolean;
  reason?: string;
}

export interface DonePayload {
  sessionId: string;
  bindingId?: string;
  turnId?: string;
  seq?: number;
  text: string;
  sourceMessageId?: string;
  textLength?: number;
  textHash?: string;
  partCount?: number;
  sourceMessageIds?: string[];
  reason?: 'completed' | 'cancelled' | 'timeout';
  usage?: { input?: number; output?: number };
}

export interface ErrorPayload {
  sessionId?: string;
  bindingId?: string;
  turnId?: string;
  seq?: number;
  code?: string;
  retryable?: boolean;
  message: string;
}

export interface CancelPayload {
  sessionId: string;
  bindingId?: string;
  cancelId?: string;
  turnId?: string;
  mode?: 'turn' | 'session';
}

export interface SessionClosePayload {
  sessionId: string;
  bindingId?: string;
  reason?: string;
  openId?: string;
}

export interface SessionClosedPayload {
  sessionId: string;
  bindingId?: string;
  reason?: string;
  openId?: string;
}

export interface PromptAckPayload {
  sessionId: string;
  bindingId?: string;
  promptId?: string;
  turnId?: string;
}

export interface CancelAckPayload {
  sessionId: string;
  bindingId?: string;
  cancelId?: string;
  turnId?: string;
  mode?: 'turn' | 'session';
  state: 'cancelled' | 'already-done' | 'unknown';
}

export interface ChunkAckPayload {
  sessionId: string;
  bindingId?: string;
  turnId?: string;
  seq: number;
}

export interface ResumeEntry {
  sessionId: string;
  bindingId?: string;
  turnId?: string;
  lastAckedSeq: number;
}

export interface ResumePayload {
  sessions: ResumeEntry[];
}

export interface ResumeStateEntry {
  sessionId: string;
  bindingId?: string;
  turnId?: string;
  lastSeq: number;
  status: string;
  resumable: boolean;
}

export interface ResumeStatePayload {
  sessions: ResumeStateEntry[];
}

export interface DrainPayload {
  reason?: string;
}

export interface ByePayload {
  reason?: string;
}

export interface HeartbeatPayload {
  t: number;
}

export interface PayloadByType {
  hello: HelloPayload;
  challenge: ChallengePayload;
  auth: SealedPayload | PskSealedPayload;
  auth_ok: SealedPayload | PskSealedPayload;
  'capability.update': CapabilityUpdatePayload;
  'peer.describe': PeerDescriptorPayload;
  'peer.describe.request': PeerDescribeRequestPayload;
  'peer.describe.ack': PeerDescribeAckPayload;
  'session.open': SessionOpenPayload;
  'session.accept': SessionAcceptPayload;
  'session.reject': SessionRejectPayload;
  prompt: PromptPayload;
  chunk: ChunkPayload;
  'chunk.batch': ChunkBatchPayload;
  tool: ToolPayload;
  question: QuestionPayload;
  permission: PermissionPayload;
  answer: AnswerPayload;
  permission_reply: PermissionReplyPayload;
  interaction_ack: InteractionAckPayload;
  'peer.manual_reply': PeerManualReplyPayload;
  'peer.manual_reply_ack': PeerManualReplyAckPayload;
  done: DonePayload;
  error: ErrorPayload;
  cancel: CancelPayload;
  ping: HeartbeatPayload;
  pong: HeartbeatPayload;
  'session.close': SessionClosePayload;
  'session.closed': SessionClosedPayload;
  prompt_ack: PromptAckPayload;
  cancel_ack: CancelAckPayload;
  chunk_ack: ChunkAckPayload;
  resume: ResumePayload;
  'resume.state': ResumeStatePayload;
  drain: DrainPayload;
  bye: ByePayload;
}
